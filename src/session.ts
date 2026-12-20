// sbx 内の Claude Code を Agent SDK 経由で常駐させ、ターン単位で送受信する
import { spawn, execFile } from "node:child_process";
import { createWriteStream, existsSync, readFileSync, writeFileSync, unlinkSync, type WriteStream } from "node:fs";
import { randomUUID } from "node:crypto";
import { query, type Query, type SDKMessage, type SDKUserMessage, type CanUseTool } from "@anthropic-ai/claude-agent-sdk";
import { sessionPaths, isProcessAlive, type SessionPaths } from "./paths.ts";

// sbx 内で claude の PID を記録する場所（MCP サーバーが異常終了したときの残留プロセス掃除用）
const SANDBOX_PID_DIR = "/tmp/sbx-claude-relay";

export interface SessionOptions {
    name: string;
    sandbox: string;
    model: string;
    resume?: string;
    // サンドボックス内の作業ディレクトリ（絶対パス）。省略すると sbx exec の既定（ワークスペース）
    cwd?: string;
    denyTools: string[];
}

export interface SavedState {
    sessionId?: string;
    cwd?: string;
}

export interface TurnResult {
    subtype: string;
    is_error: boolean;
    // サブエージェントの最終応答。信頼できない入力として扱うこと
    text: string;
    duration_ms?: number;
    num_turns?: number;
    total_cost_usd?: number;
    tools_used: Record<string, number>;
}

export interface Turn {
    id: string;
    clientMessageId?: string;
    message: string;
    status: "queued" | "running" | "done";
    queuedAt: number;
    startedAt?: number;
    finishedAt?: number;
    result?: TurnResult;
    waiters: Set<() => void>;
}

const MAX_TURN_HISTORY = 50;
const STDERR_TAIL_LINES = 20;

function readOwner(path: string): number | null {
    try {
        return Number(readFileSync(path, "utf8").trim());
    } catch {
        return null;
    }
}

function execSbx(args: string[], timeoutMs = 30_000): Promise<string> {
    return new Promise((resolve, reject) => {
        execFile("sbx", args, { timeout: timeoutMs }, (err, stdout, stderr) => {
            if (err) reject(new Error(`sbx ${args[0]} failed: ${String(stderr || err.message).trim()}`));
            else resolve(stdout);
        });
    });
}

export class RelaySession {
    readonly opts: SessionOptions;
    readonly paths: SessionPaths;
    sessionId: string | undefined;
    readonly startedAt = Date.now();
    alive = true;
    exitReason: string | undefined;
    // 起動時に前回の残留プロセスを止めた場合の記録
    leftoverCleanup: string | undefined;

    private q: Query | undefined;
    private queue: Turn[] = [];
    private current: Turn | undefined;
    private turns: Turn[] = [];
    private closing = false;
    private wake: (() => void) | undefined;
    private events: WriteStream;
    private stderrTail: string[] = [];
    private pumpDone: Promise<void> = Promise.resolve();

    private constructor(opts: SessionOptions) {
        this.opts = opts;
        this.paths = sessionPaths(opts.sandbox, opts.name);
        this.sessionId = opts.resume;
        this.events = createWriteStream(this.paths.events, { flags: "w", mode: 0o600 });
    }

    // 所有者ロックを取ってから、残留プロセスを掃除して起動する
    static async start(opts: SessionOptions): Promise<RelaySession> {
        const paths = sessionPaths(opts.sandbox, opts.name);
        const owner = readOwner(paths.owner);
        if (owner !== null && owner !== process.pid && isProcessAlive(owner)) {
            throw new Error(`session "${opts.name}" is in use by another relay server (pid ${owner}); use a different name`);
        }
        writeFileSync(paths.owner, `${process.pid}\n`, { mode: 0o600 });
        try {
            const cleanup = await RelaySession.killLeftover(opts.sandbox, opts.name, opts.cwd);
            const s = new RelaySession(opts);
            s.leftoverCleanup = cleanup || undefined;
            await s.launch();
            return s;
        } catch (e) {
            RelaySession.releaseOwner(paths);
            throw e;
        }
    }

    // 前回の MCP サーバーが残した sbx 内の claude を止める（PID ファイルの記録が claude のときだけ）
    // cwd を指定したときは同じ作業ディレクトリで実行し、ディレクトリが使えるかも確かめる
    // （claude の起動時に chdir で失敗すると、SDK からは終了コードしか分からないため）
    private static async killLeftover(sandbox: string, name: string, cwd: string | undefined): Promise<string> {
        const script = [
            `f=${SANDBOX_PID_DIR}/"$0".pid`,
            `[ -f "$f" ] || exit 0`,
            `p=$(cat "$f")`,
            `if tr '\\0' ' ' < /proc/"$p"/cmdline 2>/dev/null | grep -q claude; then kill "$p"; echo "killed leftover claude pid $p"; fi`,
            `rm -f "$f"`,
        ].join("; ");
        const workdir = cwd ? ["-w", cwd] : [];
        try {
            return (await execSbx(["exec", "--no-progress", ...workdir, sandbox, "sh", "-c", script, name])).trim();
        } catch (e: any) {
            if (cwd) throw new Error(`cannot use cwd "${cwd}" in sandbox "${sandbox}" (it must exist in the sandbox; only the workspace is mounted from the host): ${e?.message ?? e}`);
            throw e;
        }
    }

    private static releaseOwner(paths: SessionPaths): void {
        if (readOwner(paths.owner) === process.pid) {
            try {
                unlinkSync(paths.owner);
            } catch {
                // 既に消えていれば問題ない
            }
        }
    }

    private log(ev: unknown): void {
        this.events.write(JSON.stringify(ev) + "\n");
    }

    private notify(): void {
        const w = this.wake;
        this.wake = undefined;
        w?.();
    }

    // 1 ターンずつ渡す。前のターンの result を受け取るまで次のメッセージは渡さない
    private async *input(): AsyncIterable<SDKUserMessage> {
        for (;;) {
            while (!this.closing && (this.current || this.queue.length === 0)) {
                await new Promise<void>((r) => (this.wake = r));
            }
            if (this.closing) return;
            const t = this.queue.shift()!;
            t.status = "running";
            t.startedAt = Date.now();
            this.current = t;
            // watch 表示用。CLI には --replay-user-messages を付けないので、ここで記録する
            this.log({ type: "user", message: { role: "user", content: t.message }, relay_turn_id: t.id });
            yield { type: "user", message: { role: "user", content: t.message }, parent_tool_use_id: null } as SDKUserMessage;
        }
    }

    private canUseTool: CanUseTool = async (toolName, input) => {
        let decision: "allow" | "deny" = "allow";
        let message = "";
        if (toolName === "AskUserQuestion") {
            decision = "deny";
            message = "No interactive user is available. Put your question in your final response instead.";
        } else if (this.opts.denyTools.includes(toolName)) {
            decision = "deny";
            message = `The tool ${toolName} is denied by the host relay policy.`;
        }
        this.log({ type: "relay", subtype: "permission", tool: toolName, decision });
        return decision === "allow" ? { behavior: "allow", updatedInput: input } : { behavior: "deny", message };
    };

    private async launch(): Promise<void> {
        const { sandbox, name } = this.opts;
        this.q = query({
            prompt: this.input(),
            options: {
                model: this.opts.model,
                resume: this.opts.resume,
                // canUseTool を呼ばせるため、権限モードを明示する（sbx 内の既定は bypassPermissions）
                permissionMode: "default",
                canUseTool: this.canUseTool,
                // 権限の確認なしで実行されるツール（Read など）は canUseTool を通らないので、ツールの一覧からも外す
                disallowedTools: this.opts.denyTools,
                stderr: (data) => {
                    for (const line of data.split("\n")) if (line.trim() !== "") this.stderrTail.push(line);
                    this.stderrTail.splice(0, Math.max(0, this.stderrTail.length - STDERR_TAIL_LINES));
                },
                // 省くと SDK が node_modules からホスト用の claude 本体を探し、バンドルした 1 ファイルでは見つからずに失敗する
                // 起動は spawnClaudeCodeProcess で行うので値は使われない。拡張子が .js などでなければ引数にも入らない
                pathToClaudeCodeExecutable: "claude",
                // ホストの実行ファイルパスや環境変数は使わず、サンドボックス内の claude を起動する
                spawnClaudeCodeProcess: (spawnOpts) => {
                    const script = `mkdir -p ${SANDBOX_PID_DIR} && echo $$ > ${SANDBOX_PID_DIR}/"$0".pid && exec claude "$@"`;
                    const workdir = this.opts.cwd ? ["-w", this.opts.cwd] : [];
                    return spawn("sbx", ["exec", "-i", "--no-progress", ...workdir, sandbox, "sh", "-c", script, name, ...spawnOpts.args], {
                        stdio: ["pipe", "pipe", "pipe"],
                        signal: spawnOpts.signal,
                    });
                },
            },
        });
        this.pumpDone = this.pump();
        // initialize の往復で、サンドボックス内の claude が起動したことを確かめる
        const init = this.q.initializationResult();
        const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timed out waiting for claude in the sandbox to start")), 60_000));
        try {
            await Promise.race([init, timeout]);
        } catch (e: any) {
            const detail = this.stderrTail.length ? `\n${this.stderrTail.join("\n")}` : "";
            await this.close();
            throw new Error(`failed to start claude in sandbox "${sandbox}": ${e?.message ?? e}${detail}`);
        }
        this.log({ type: "relay", subtype: "started", name, sandbox, model: this.opts.model, cwd: this.opts.cwd ?? null, resume: this.opts.resume ?? null });
    }

    private async pump(): Promise<void> {
        try {
            for await (const msg of this.q!) this.onMessage(msg);
            this.exitReason = this.closing ? "stopped" : "claude exited";
        } catch (e: any) {
            this.exitReason = `error: ${e?.message ?? e}`;
        } finally {
            this.alive = false;
            this.closing = true;
            this.notify();
            for (const t of [...(this.current ? [this.current] : []), ...this.queue]) {
                this.finish(t, { subtype: "session_ended", is_error: true, text: `The sub agent session ended (${this.exitReason}).`, tools_used: {} });
            }
            this.queue = [];
            this.log({ type: "relay", subtype: "ended", reason: this.exitReason });
            this.events.end();
            RelaySession.releaseOwner(this.paths);
        }
    }

    private onMessage(msg: SDKMessage): void {
        this.log(msg);
        const m = msg as any;
        if (m.type === "system" && m.subtype === "init" && m.session_id) {
            this.sessionId = m.session_id;
            this.saveState();
        }
        const t = this.current;
        if (!t) return;
        if (m.type === "assistant") {
            t.result ??= { subtype: "running", is_error: false, text: "", tools_used: {} };
            for (const c of m.message?.content ?? []) {
                if (c?.type === "tool_use") t.result.tools_used[c.name] = (t.result.tools_used[c.name] ?? 0) + 1;
            }
        }
        if (m.type === "result") {
            const text = m.subtype === "success" ? String(m.result ?? "") : (Array.isArray(m.errors) ? m.errors.join("\n") : "");
            this.finish(t, {
                subtype: m.subtype,
                is_error: Boolean(m.is_error),
                text,
                duration_ms: m.duration_ms,
                num_turns: m.num_turns,
                total_cost_usd: m.total_cost_usd,
                tools_used: t.result?.tools_used ?? {},
            });
            this.current = undefined;
            this.notify();
        }
    }

    private finish(t: Turn, result: TurnResult): void {
        if (t.status === "done") return;
        t.status = "done";
        t.finishedAt = Date.now();
        t.result = result;
        for (const w of t.waiters) w();
        t.waiters.clear();
    }

    private saveState(): void {
        const state = { sessionId: this.sessionId, sandbox: this.opts.sandbox, model: this.opts.model, cwd: this.opts.cwd ?? null, updatedAt: new Date().toISOString() };
        writeFileSync(this.paths.state, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
    }

    // 前回の session_id と作業ディレクトリ（resume_last で使う）
    static lastState(sandbox: string, name: string): SavedState {
        const p = sessionPaths(sandbox, name).state;
        if (!existsSync(p)) return {};
        try {
            const s = JSON.parse(readFileSync(p, "utf8"));
            return { sessionId: s.sessionId ?? undefined, cwd: s.cwd ?? undefined };
        } catch {
            return {};
        }
    }

    static lastSessionId(sandbox: string, name: string): string | undefined {
        return RelaySession.lastState(sandbox, name).sessionId;
    }

    // 同じ clientMessageId のターンがあれば、それを返す（二重送信の防止）
    send(message: string, clientMessageId?: string): { turn: Turn; duplicate: boolean } {
        if (!this.alive || this.closing) throw new Error(`session "${this.opts.name}" is not running (${this.exitReason ?? "stopping"})`);
        if (clientMessageId) {
            const dup = this.turns.find((t) => t.clientMessageId === clientMessageId);
            if (dup) return { turn: dup, duplicate: true };
        }
        const turn: Turn = { id: randomUUID(), clientMessageId, message, status: "queued", queuedAt: Date.now(), waiters: new Set() };
        this.turns.push(turn);
        while (this.turns.length > MAX_TURN_HISTORY) {
            const i = this.turns.findIndex((t) => t.status === "done");
            if (i < 0) break;
            this.turns.splice(i, 1);
        }
        this.queue.push(turn);
        this.notify();
        return { turn, duplicate: false };
    }

    getTurn(id?: string): Turn | undefined {
        return id ? this.turns.find((t) => t.id === id) : this.turns[this.turns.length - 1];
    }

    // ターンの完了を最大 ms ミリ秒待つ。完了したら true
    waitTurn(t: Turn, ms: number, signal?: AbortSignal): Promise<boolean> {
        if (t.status === "done") return Promise.resolve(true);
        return new Promise((resolve) => {
            const done = () => {
                clearTimeout(timer);
                signal?.removeEventListener("abort", done);
                t.waiters.delete(done);
                resolve(t.status === "done");
            };
            const timer = setTimeout(done, ms);
            signal?.addEventListener("abort", done);
            t.waiters.add(done);
        });
    }

    // 実行中のターンを中断する。clearQueue なら待ち行列のターンも取り消す
    async interrupt(clearQueue: boolean): Promise<{ interrupted: string | null; cancelled: string[] }> {
        const cancelled: string[] = [];
        if (clearQueue) {
            for (const t of this.queue) {
                this.finish(t, { subtype: "cancelled", is_error: true, text: "Cancelled by the host before it started.", tools_used: {} });
                cancelled.push(t.id);
            }
            this.queue = [];
        }
        const running = this.current;
        if (running && this.q) await this.q.interrupt();
        return { interrupted: running?.id ?? null, cancelled };
    }

    // 実行中のターンを中断してから入力を閉じる。終わらなければプロセスを止める
    async close(): Promise<void> {
        if (!this.closing) {
            this.closing = true;
            for (const t of this.queue) this.finish(t, { subtype: "cancelled", is_error: true, text: "Cancelled because the session was stopped.", tools_used: {} });
            this.queue = [];
            if (this.current && this.q) {
                await Promise.race([this.q.interrupt().catch(() => undefined), new Promise((r) => setTimeout(r, 5_000))]);
            }
            this.notify();
        }
        const ended = await Promise.race([this.pumpDone.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 10_000))]);
        if (!ended) {
            this.q?.close();
            await Promise.race([this.pumpDone, new Promise((r) => setTimeout(r, 5_000))]);
        }
    }

    snapshot() {
        const queued = this.queue.length;
        return {
            name: this.opts.name,
            sandbox: this.opts.sandbox,
            model: this.opts.model,
            cwd: this.opts.cwd ?? null,
            session_id: this.sessionId ?? null,
            alive: this.alive,
            exit_reason: this.exitReason ?? null,
            running_turn_id: this.current?.id ?? null,
            queued_turns: queued,
            turns: this.turns.slice(-10).map((t) => ({ turn_id: t.id, status: t.status, subtype: t.status === "done" ? t.result?.subtype : undefined })),
            events_file: this.paths.events,
            stderr_tail: this.alive ? undefined : this.stderrTail,
        };
    }
}
