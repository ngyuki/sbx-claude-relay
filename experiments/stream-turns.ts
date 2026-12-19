// sbx 内の Claude Code を stream-json で常駐させ、複数ターンの会話コンテキストが維持されるかを検証する
// usage: node stream-turns.ts [sandbox] [idleSeconds] [eventLogPath]
import { spawn, execFileSync } from "node:child_process";
import { createInterface } from "node:readline";
import { createWriteStream } from "node:fs";

const sandbox = process.argv[2] ?? "sbx-claude-relay";
const idleSeconds = Number(process.argv[3] ?? "300");
const logPath = process.argv[4] ?? "stream-turns.events.jsonl";
const log = createWriteStream(logPath);

const t0 = Date.now();
const elapsed = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`;

const child = spawn(
    "sbx",
    [
        "exec", "-i", "--no-progress", sandbox,
        "claude", "-p",
        "--input-format", "stream-json",
        "--output-format", "stream-json",
        "--verbose",
    ],
    { stdio: ["pipe", "pipe", "pipe"] },
);

type Ev = Record<string, any>;
const eventTypes = new Map<string, number>();
let waiter: ((ev: Ev) => void) | null = null;
let turnEvents: Ev[] = [];

createInterface({ input: child.stdout }).on("line", (line) => {
    log.write(line + "\n");
    let ev: Ev;
    try {
        ev = JSON.parse(line);
    } catch {
        console.log(`[non-json stdout] ${line}`);
        return;
    }
    const key = ev.subtype ? `${ev.type}/${ev.subtype}` : ev.type;
    eventTypes.set(key, (eventTypes.get(key) ?? 0) + 1);
    turnEvents.push(ev);
    if (ev.type === "system" && ev.subtype === "init") {
        console.log(`[${elapsed()}] init session_id=${ev.session_id} model=${ev.model} permissionMode=${ev.permissionMode}`);
    }
    if (ev.type === "result" && waiter) {
        const w = waiter;
        waiter = null;
        w(ev);
    }
});
createInterface({ input: child.stderr }).on("line", (line) => console.log(`[stderr] ${line}`));
child.on("exit", (code, signal) => console.log(`[${elapsed()}] sbx exec exited code=${code} signal=${signal}`));

// サンドボックス内の claude プロセスの PID 一覧（ホスト側から観測する）
function claudePids(): string {
    const out = execFileSync("sbx", ["exec", "--no-progress", sandbox, "ps", "-eo", "pid,etimes,rss,args"], { encoding: "utf8" });
    return out
        .split("\n")
        .filter((l) => /\bclaude\b/.test(l) && !/\bps\b/.test(l))
        .map((l) => l.trim().split(/\s+/).slice(0, 3).join("/"))
        .join(",");
}

async function turn(label: string, text: string) {
    turnEvents = [];
    const start = Date.now();
    const done = new Promise<Ev>((resolve) => (waiter = resolve));
    child.stdin.write(JSON.stringify({ type: "user", message: { role: "user", content: text } }) + "\n");
    const result = await done;
    const wall = Date.now() - start;
    const texts = turnEvents
        .filter((e) => e.type === "assistant")
        .flatMap((e) => e.message.content)
        .filter((c: any) => c.type === "text")
        .map((c: any) => c.text)
        .join("");
    const tools = turnEvents
        .filter((e) => e.type === "assistant")
        .flatMap((e) => e.message.content)
        .filter((c: any) => c.type === "tool_use")
        .map((c: any) => c.name);
    const sessionIds = [...new Set(turnEvents.map((e) => e.session_id).filter(Boolean))];
    console.log(`\n=== ${label} (wall=${wall}ms duration_ms=${result.duration_ms} api=${result.duration_api_ms} ttft=${result.ttft_ms})`);
    console.log(`> ${text}`);
    console.log(`< ${texts}`);
    console.log(`  result.subtype=${result.subtype} is_error=${result.is_error} num_turns=${result.num_turns} tools=[${tools}]`);
    console.log(`  session_ids=${sessionIds.join(",")}`);
    console.log(`  usage: in=${result.usage?.input_tokens} cache_read=${result.usage?.cache_read_input_tokens} cache_create=${result.usage?.cache_creation_input_tokens} out=${result.usage?.output_tokens} cost=$${result.total_cost_usd}`);
    console.log(`  claude processes (pid/etimes/rss): ${claudePids()}`);
    console.log(`  sbx exec pid=${child.pid} alive=${child.exitCode === null}`);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

await turn("Turn 1", "識別子としてランダムな英数字 12 文字の文字列を 1 つ生成して記憶してください。回答はその文字列だけにしてください。");
await turn("Turn 2", "先ほど記憶した識別子を回答してください。回答は識別子だけにしてください。");
await turn("Turn 3", "その識別子の文字列を逆順にしたものを新しい識別子としてください。回答は新しい識別子だけにしてください。");
console.log(`\n[${elapsed()}] idle ${idleSeconds}s ...`);
await sleep(idleSeconds * 1000);
console.log(`  claude processes after idle (pid/etimes/rss): ${claudePids()}`);
await turn("Turn 4", "最初の識別子と変更後の識別子を「最初: xxx / 変更後: yyy」の形式で回答してください。");

console.log(`\nevent types: ${JSON.stringify(Object.fromEntries(eventTypes))}`);

// stdin を閉じて正常終了させる
const exited = new Promise((r) => child.on("exit", r));
child.stdin.end();
await exited;
await sleep(2000);
console.log(`claude processes after exit: [${claudePids()}]`);
log.end();
