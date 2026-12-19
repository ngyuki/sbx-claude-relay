// sbx 内で常駐する Claude Code（stream-json モード）とのセッション管理
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";

export type StreamEvent = Record<string, any>;

export interface SessionOptions {
    sandbox: string;
    // claude に追加で渡す引数（--model など）
    claudeArgs?: string[];
    // 受信したすべてのイベントを JSON Lines で追記するファイル
    eventLog?: string;
}

export interface TurnResult {
    text: string;
    sessionId: string | null;
    isError: boolean;
    subtype: string;
    tools: string[];
    durationMs: number;
    wallMs: number;
    usage: Record<string, any> | null;
    result: StreamEvent;
}

interface PendingTurn {
    events: StreamEvent[];
    start: number;
    onEvent?: (ev: StreamEvent) => void;
    resolve: (r: TurnResult) => void;
    reject: (e: Error) => void;
}

export class SubAgentSession {
    readonly options: SessionOptions;
    private child: ChildProcessWithoutNullStreams | null = null;
    private pending: PendingTurn | null = null;
    private queue: Promise<unknown> = Promise.resolve();
    private exitPromise: Promise<void> | null = null;
    sessionId: string | null = null;
    startedAt = 0;
    turns = 0;
    exited = false;
    stderrTail: string[] = [];

    constructor(options: SessionOptions) {
        this.options = options;
    }

    get pid(): number | undefined {
        return this.child?.pid;
    }

    get busy(): boolean {
        return this.pending !== null;
    }

    start(): void {
        if (this.child) throw new Error("session already started");
        const args = [
            "exec", "-i", "--no-progress", this.options.sandbox,
            "claude", "-p",
            "--input-format", "stream-json",
            "--output-format", "stream-json",
            "--verbose",
            // 送った指示もイベントログに残し、watch で表示できるようにする
            "--replay-user-messages",
            ...(this.options.claudeArgs ?? []),
        ];
        const child = spawn("sbx", args, { stdio: ["pipe", "pipe", "pipe"] });
        this.child = child;
        this.startedAt = Date.now();

        createInterface({ input: child.stdout }).on("line", (line) => this.onLine(line));
        createInterface({ input: child.stderr }).on("line", (line) => {
            this.stderrTail.push(line);
            if (this.stderrTail.length > 50) this.stderrTail.shift();
        });

        this.exitPromise = new Promise((resolve) => {
            child.on("exit", (code, signal) => {
                this.exited = true;
                if (this.pending) {
                    const p = this.pending;
                    this.pending = null;
                    p.reject(new Error(`sub agent process exited during a turn (code=${code} signal=${signal}): ${this.stderrTail.slice(-5).join(" | ")}`));
                }
                resolve();
            });
        });
        child.on("error", (err) => {
            this.exited = true;
            this.pending?.reject(err);
            this.pending = null;
        });
    }

    private onLine(line: string): void {
        if (this.options.eventLog) appendFileSync(this.options.eventLog, line + "\n");
        let ev: StreamEvent;
        try {
            ev = JSON.parse(line);
        } catch {
            return; // JSON 以外の行は無視する（サブエージェントの出力は信頼しない）
        }
        if (typeof ev.session_id === "string") this.sessionId = ev.session_id;
        const p = this.pending;
        if (!p) return; // ターン外のイベント（バックグラウンドタスク通知など）は記録のみ
        p.events.push(ev);
        p.onEvent?.(ev);
        if (ev.type === "result") {
            this.pending = null;
            this.turns++;
            p.resolve(summarize(p.events, ev, Date.now() - p.start));
        }
    }

    // ターンは直列化する。前のターンが終わるまで次のメッセージは送らない
    send(text: string, onEvent?: (ev: StreamEvent) => void): Promise<TurnResult> {
        const run = () => this.sendNow(text, onEvent);
        const next = this.queue.then(run, run);
        this.queue = next.catch(() => {});
        return next;
    }

    private sendNow(text: string, onEvent?: (ev: StreamEvent) => void): Promise<TurnResult> {
        if (!this.child || this.exited) return Promise.reject(new Error("sub agent process is not running"));
        return new Promise((resolve, reject) => {
            this.pending = { events: [], start: Date.now(), onEvent, resolve, reject };
            const msg = { type: "user", message: { role: "user", content: text } };
            this.child!.stdin.write(JSON.stringify(msg) + "\n");
        });
    }

    // stdin を閉じて claude を正常終了させる。終わらなければ sbx exec を kill する
    // （sbx exec を kill すると中の stdin に EOF が届くので claude も終了する）
    async close(timeoutMs = 10_000): Promise<void> {
        if (!this.child || this.exited) return;
        this.child.stdin.end();
        const timer = new Promise<"timeout">((r) => setTimeout(() => r("timeout"), timeoutMs).unref());
        if ((await Promise.race([this.exitPromise, timer])) === "timeout") {
            this.child.kill("SIGTERM");
            await this.exitPromise;
        }
    }
}

function summarize(events: StreamEvent[], result: StreamEvent, wallMs: number): TurnResult {
    const contents = events.filter((e) => e.type === "assistant").flatMap((e) => e.message?.content ?? []);
    const text = contents.filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n");
    const tools = contents.filter((c: any) => c.type === "tool_use").map((c: any) => String(c.name));
    return {
        // result.result は最終メッセージのテキスト。途中のテキストも含めたい場合は text を使う
        text: typeof result.result === "string" && result.result !== "" ? result.result : text,
        sessionId: result.session_id ?? null,
        isError: Boolean(result.is_error),
        subtype: String(result.subtype),
        tools,
        durationMs: Number(result.duration_ms ?? 0),
        wallMs,
        usage: result.usage ?? null,
        result,
    };
}

// サブエージェントの出力は信頼できないデータなので、端末制御文字（ANSI エスケープ等）を除去してから表示する
export function sanitize(s: string): string {
    return s.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

// ツール呼び出しの短い要約（REPL の進捗表示用）
export function describeToolUse(ev: StreamEvent): string[] {
    if (ev.type !== "assistant") return [];
    return (ev.message?.content ?? [])
        .filter((c: any) => c.type === "tool_use")
        .map((c: any) => {
            const input = c.input ?? {};
            const hint = input.command ?? input.file_path ?? input.pattern ?? input.description ?? "";
            return sanitize(`${c.name}${hint ? `: ${String(hint).slice(0, 80)}` : ""}`);
        });
}
