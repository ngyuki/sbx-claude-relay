// sbx 内の Claude Code をサブエージェントとして扱う PoC の CLI
import { parseArgs } from "node:util";
import { createServer, createConnection, type Socket } from "node:net";
import { createInterface } from "node:readline";
import { spawn, execFileSync } from "node:child_process";
import { mkdirSync, chmodSync, existsSync, unlinkSync, openSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SubAgentSession, sanitize, describeToolUse, type TurnResult } from "./session.ts";
import { watch } from "./watch.ts";

const USAGE = `usage:
    poc repl  [--sandbox NAME] [-- CLAUDE_ARGS...]      interactive session (/exit to quit)
    poc start NAME [--sandbox NAME] [--no-watch] [--tmux-target TARGET] [-- CLAUDE_ARGS...]
                                                        start a persistent sub agent daemon
                                                        (opens a tmux pane running "poc watch" when inside tmux
                                                        or when --tmux-target is given)
    poc watch NAME                                      follow the sub agent's activity (read only)
    poc send  NAME [--json] [MESSAGE...]                send a message and wait for the turn to finish
                                                        (reads MESSAGE from stdin when omitted or "-")
    poc last  NAME [--json]                             show the result of the last finished turn
    poc status NAME                                     show daemon / session status
    poc stop  NAME                                      stop the daemon and the sub agent
    poc list                                            list running daemons

environment:
    SBX_SANDBOX   default sandbox name (default: sbx-claude-relay)`;

const DEFAULT_SANDBOX = process.env.SBX_SANDBOX ?? "sbx-claude-relay";

function runtimeDir(): string {
    const dir = join(process.env.XDG_RUNTIME_DIR ?? tmpdir(), "sbx-agents-poc");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    return dir;
}

function paths(name: string) {
    if (!/^[A-Za-z0-9_-]+$/.test(name)) throw new Error(`invalid name: ${name}`);
    const dir = runtimeDir();
    return {
        sock: join(dir, `${name}.sock`),
        events: join(dir, `${name}.events.jsonl`),
        log: join(dir, `${name}.daemon.log`),
    };
}

function splitPassthrough(argv: string[]): [string[], string[]] {
    const i = argv.indexOf("--");
    return i < 0 ? [argv, []] : [argv.slice(0, i), argv.slice(i + 1)];
}

function fail(msg: string): never {
    process.stderr.write(`error: ${msg}\n`);
    process.exit(1);
}

function printTurn(r: TurnResult, json: boolean): void {
    if (json) {
        const { result, ...rest } = r;
        process.stdout.write(JSON.stringify({ ...rest, text: sanitize(r.text), costUsd: result.total_cost_usd }) + "\n");
        return;
    }
    process.stdout.write(sanitize(r.text) + "\n");
    process.stderr.write(
        `[session=${r.sessionId} subtype=${r.subtype} is_error=${r.isError} wall=${r.wallMs}ms ` +
            `tools=${r.tools.length ? r.tools.join(",") : "-"}]\n`,
    );
}

// ---- RPC（Unix ドメインソケット、1 リクエスト 1 レスポンスの JSON Lines）----

function request(sock: string, req: Record<string, unknown>): Promise<any> {
    return new Promise((resolve, reject) => {
        const conn = createConnection(sock);
        conn.on("error", reject);
        conn.on("connect", () => conn.write(JSON.stringify(req) + "\n"));
        createInterface({ input: conn }).once("line", (line) => {
            conn.end();
            resolve(JSON.parse(line));
        });
    });
}

async function isAlive(sock: string): Promise<boolean> {
    if (!existsSync(sock)) return false;
    try {
        await request(sock, { op: "ping" });
        return true;
    } catch {
        return false;
    }
}

// ---- daemon ----

async function daemon(name: string, sandbox: string, claudeArgs: string[]): Promise<void> {
    const p = paths(name);
    // イベントログはセッションごとに作り直す（watch はサイズの縮小を検知して先頭から読み直す）
    writeFileSync(p.events, "", { mode: 0o600 });
    const session = new SubAgentSession({ sandbox, claudeArgs, eventLog: p.events });
    let last: TurnResult | null = null;
    let lastError: string | null = null;
    session.start();
    log(`started sub agent: sandbox=${sandbox} pid=${session.pid} args=${JSON.stringify(claudeArgs)}`);

    if (existsSync(p.sock)) unlinkSync(p.sock);
    const server = createServer((conn: Socket) => {
        createInterface({ input: conn }).once("line", async (line) => {
            const reply = (obj: unknown) => conn.writable && conn.end(JSON.stringify(obj) + "\n");
            let req: any;
            try {
                req = JSON.parse(line);
            } catch {
                return reply({ ok: false, error: "invalid request" });
            }
            switch (req.op) {
                case "ping":
                    return reply({ ok: true });
                case "status":
                    return reply({
                        ok: true,
                        name,
                        sandbox,
                        sessionId: session.sessionId,
                        sbxExecPid: session.pid,
                        daemonPid: process.pid,
                        uptimeSec: Math.round((Date.now() - session.startedAt) / 1000),
                        turns: session.turns,
                        busy: session.busy,
                        exited: session.exited,
                    });
                case "send": {
                    if (typeof req.text !== "string" || req.text === "") return reply({ ok: false, error: "empty message" });
                    log(`send: ${req.text.length} chars`);
                    try {
                        last = await session.send(req.text);
                        lastError = null;
                        log(`turn done: subtype=${last.subtype} wall=${last.wallMs}ms`);
                        return reply({ ok: true, turn: last });
                    } catch (e) {
                        lastError = (e as Error).message;
                        log(`turn failed: ${lastError}`);
                        return reply({ ok: false, error: lastError });
                    }
                }
                case "last":
                    return last ? reply({ ok: true, turn: last }) : reply({ ok: false, error: lastError ?? "no finished turn yet" });
                case "stop":
                    reply({ ok: true });
                    return shutdown("stop requested");
                default:
                    return reply({ ok: false, error: `unknown op: ${req.op}` });
            }
        });
    });

    let shuttingDown = false;
    async function shutdown(reason: string) {
        if (shuttingDown) return;
        shuttingDown = true;
        log(`shutting down: ${reason}`);
        server.close();
        await session.close();
        if (existsSync(p.sock)) unlinkSync(p.sock);
        log("bye");
        process.exit(0);
    }

    process.on("SIGTERM", () => shutdown("SIGTERM"));
    process.on("SIGINT", () => shutdown("SIGINT"));
    // サブエージェント側が落ちたらデーモンも終了する
    const watch = setInterval(() => {
        if (session.exited) {
            clearInterval(watch);
            log(`sub agent exited unexpectedly: ${session.stderrTail.slice(-5).join(" | ")}`);
            shutdown("sub agent exited");
        }
    }, 1000);

    server.listen(p.sock, () => {
        chmodSync(p.sock, 0o600);
        log(`listening on ${p.sock}`);
    });
}

function log(msg: string): void {
    process.stdout.write(`${new Date().toISOString()} ${msg}\n`);
}

// ---- client commands ----

function shellQuote(s: string): string {
    return `'${s.replace(/'/g, `'\\''`)}'`;
}

// サブエージェントの動きを表示する tmux ペインを開く（表示専用。閉じてもサブエージェントには影響しない）
function openWatchPane(name: string, target: string | undefined): void {
    const self = fileURLToPath(import.meta.url);
    const cmd = [process.execPath, self, "watch", name].map(shellQuote).join(" ");
    const args = ["split-window", "-d", "-h"];
    if (target) args.push("-t", target);
    args.push(cmd);
    try {
        execFileSync("tmux", args, { stdio: ["ignore", "ignore", "pipe"] });
        process.stdout.write(`opened watch pane${target ? ` in ${target}` : ""}\n`);
    } catch (e) {
        process.stderr.write(`warning: could not open tmux pane: ${(e as Error).message}\n`);
    }
}

async function cmdStart(name: string, sandbox: string, claudeArgs: string[], watchPane: boolean, tmuxTarget?: string): Promise<void> {
    const p = paths(name);
    if (await isAlive(p.sock)) fail(`daemon "${name}" is already running`);
    const out = openSync(p.log, "a", 0o600);
    const self = fileURLToPath(import.meta.url);
    const child = spawn(process.execPath, [self, "daemon", name, "--sandbox", sandbox, "--", ...claudeArgs], {
        detached: true,
        stdio: ["ignore", out, out],
    });
    child.unref();
    for (let i = 0; i < 100; i++) {
        await new Promise((r) => setTimeout(r, 200));
        if (await isAlive(p.sock)) {
            process.stdout.write(`started "${name}" (daemon pid=${child.pid}, sandbox=${sandbox})\n`);
            if (watchPane && (process.env.TMUX || tmuxTarget)) openWatchPane(name, tmuxTarget);
            return;
        }
        if (child.exitCode !== null) break;
    }
    fail(`daemon did not start; see ${p.log}`);
}

async function readStdin(): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const c of process.stdin) chunks.push(c as Buffer);
    return Buffer.concat(chunks).toString("utf8");
}

async function cmdSend(name: string, words: string[], json: boolean): Promise<void> {
    const p = paths(name);
    let text = words.join(" ");
    if (text === "" || text === "-") text = await readStdin();
    if (text.trim() === "") fail("empty message");
    const res = await request(p.sock, { op: "send", text }).catch((e) => fail(`cannot reach daemon "${name}": ${e.message}`));
    if (!res.ok) fail(res.error);
    printTurn(res.turn, json);
    if (res.turn.isError) process.exitCode = 2;
}

async function cmdSimple(name: string, op: string, json = false): Promise<void> {
    const p = paths(name);
    const res = await request(p.sock, { op }).catch((e) => fail(`cannot reach daemon "${name}": ${e.message}`));
    if (!res.ok) fail(res.error);
    if (op === "last") return printTurn(res.turn, json);
    if (op === "stop") return void process.stdout.write(`stopped "${name}"\n`);
    const { ok, ...rest } = res;
    process.stdout.write(JSON.stringify(rest, null, 2) + "\n");
}

async function cmdList(): Promise<void> {
    const { readdirSync } = await import("node:fs");
    const dir = runtimeDir();
    for (const f of readdirSync(dir).filter((f) => f.endsWith(".sock"))) {
        const name = f.slice(0, -5);
        const alive = await isAlive(join(dir, f));
        process.stdout.write(`${name}\t${alive ? "running" : "stale"}\n`);
    }
}

async function cmdRepl(sandbox: string, claudeArgs: string[]): Promise<void> {
    const session = new SubAgentSession({ sandbox, claudeArgs });
    session.start();
    process.stderr.write(`sub agent started in sandbox "${sandbox}" (type /exit to quit)\n`);
    const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: "> " });
    rl.prompt();
    for await (const line of rl) {
        const text = line.trim();
        if (text === "/exit" || text === "/quit") break;
        if (text === "") {
            rl.prompt();
            continue;
        }
        rl.pause();
        try {
            const r = await session.send(text, (ev) => {
                for (const t of describeToolUse(ev)) process.stderr.write(`  [tool] ${t}\n`);
            });
            process.stdout.write(`\n${sanitize(r.text)}\n\n`);
            process.stderr.write(`[session=${r.sessionId} wall=${r.wallMs}ms turn=${session.turns}]\n`);
        } catch (e) {
            process.stderr.write(`error: ${(e as Error).message}\n`);
            if (session.exited) break;
        }
        rl.resume();
        rl.prompt();
    }
    rl.close();
    await session.close();
}

// ---- main ----

async function main(): Promise<void> {
    const [cmd, ...rest] = process.argv.slice(2);
    const [argv, claudeArgs] = splitPassthrough(rest);
    const { values, positionals } = parseArgs({
        args: argv,
        allowPositionals: true,
        options: {
            sandbox: { type: "string", default: DEFAULT_SANDBOX },
            json: { type: "boolean", default: false },
            "no-watch": { type: "boolean", default: false },
            "tmux-target": { type: "string" },
            help: { type: "boolean", short: "h", default: false },
        },
    });
    if (values.help || !cmd || cmd === "-h" || cmd === "--help" || cmd === "help") {
        process.stdout.write(USAGE + "\n");
        return;
    }
    const name = () => positionals[0] ?? fail(`"${cmd}" requires NAME\n${USAGE}`);
    switch (cmd) {
        case "repl":
            return cmdRepl(values.sandbox!, claudeArgs);
        case "daemon":
            return daemon(name(), values.sandbox!, claudeArgs);
        case "start":
            return cmdStart(name(), values.sandbox!, claudeArgs, !values["no-watch"], values["tmux-target"]);
        case "watch": {
            const p = paths(name());
            return watch(p.events, () => isAlive(p.sock));
        }
        case "send":
            return cmdSend(name(), positionals.slice(1), values.json!);
        case "last":
            return cmdSimple(name(), "last", values.json!);
        case "status":
            return cmdSimple(name(), "status");
        case "stop":
            return cmdSimple(name(), "stop");
        case "list":
            return cmdList();
        default:
            fail(`unknown command: ${cmd}\n${USAGE}`);
    }
}

main().catch((e) => fail((e as Error).message));
