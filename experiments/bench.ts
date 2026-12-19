// 都度起動方式（A: sbx exec claude -p --resume）と常駐方式（B: stream-json）のオーバーヘッド比較
// usage: node bench.ts [turns] [sandbox] [model]
import { spawn, execFileSync } from "node:child_process";
import { createInterface } from "node:readline";

const turns = Number(process.argv[2] ?? "5");
const sandbox = process.argv[3] ?? "sbx-claude-relay";
const model = process.argv[4] ?? "claude-sonnet-5-5";

const prompt = (i: number) =>
    i === 0
        ? "これからいくつか質問します。ツールは使わず、数字だけで回答してください。最初の質問: 100 に 1 を足すと？"
        : `直前の回答に 1 を足すと？`;

interface Row {
    mode: string;
    turn: number;
    wallMs: number;
    durationMs: number;
    apiMs: number;
    ttftMs: number;
    answer: string;
    input: number;
    cacheRead: number;
    cacheCreate: number;
    output: number;
}

const rows: Row[] = [];

function row(mode: string, turn: number, wallMs: number, r: any, apiMs: number): Row {
    return {
        mode,
        turn,
        wallMs,
        durationMs: r.duration_ms,
        apiMs,
        ttftMs: r.ttft_ms,
        answer: String(r.result).trim().slice(0, 20),
        input: r.usage?.input_tokens,
        cacheRead: r.usage?.cache_read_input_tokens,
        cacheCreate: r.usage?.cache_creation_input_tokens,
        output: r.usage?.output_tokens,
    };
}

// ---- A: 都度起動 ----
function benchA(): void {
    let sessionId: string | null = null;
    for (let i = 0; i < turns; i++) {
        const args = ["exec", "--no-progress", sandbox, "claude", "-p", "--model", model, "--output-format", "json"];
        if (sessionId) args.push("--resume", sessionId);
        args.push(prompt(i));
        const start = Date.now();
        const out = execFileSync("sbx", args, { encoding: "utf8" });
        const wall = Date.now() - start;
        const r = JSON.parse(out);
        sessionId = r.session_id;
        rows.push(row("A", i + 1, wall, r, r.duration_api_ms));
    }
}

// ---- B: 常駐 ----
async function benchB(): Promise<void> {
    const start0 = Date.now();
    const child = spawn(
        "sbx",
        ["exec", "-i", "--no-progress", sandbox, "claude", "-p", "--model", model, "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"],
        { stdio: ["pipe", "pipe", "inherit"] },
    );
    let waiter: ((ev: any) => void) | null = null;
    let firstInitMs = -1;
    createInterface({ input: child.stdout }).on("line", (line) => {
        const ev = JSON.parse(line);
        if (ev.type === "system" && ev.subtype === "init" && firstInitMs < 0) firstInitMs = Date.now() - start0;
        if (ev.type === "result" && waiter) {
            const w = waiter;
            waiter = null;
            w(ev);
        }
    });
    let prevApi = 0;
    for (let i = 0; i < turns; i++) {
        const start = Date.now();
        const done = new Promise<any>((r) => (waiter = r));
        child.stdin.write(JSON.stringify({ type: "user", message: { role: "user", content: prompt(i) } }) + "\n");
        const r = await done;
        // 常駐方式の duration_api_ms はセッション累計なので差分を取る
        rows.push(row("B", i + 1, Date.now() - start, r, r.duration_api_ms - prevApi));
        prevApi = r.duration_api_ms;
    }
    console.log(`B: time from spawn to first system/init: ${firstInitMs}ms`);
    const exited = new Promise((r) => child.on("exit", r));
    child.stdin.end();
    await exited;
}

// sbx exec 自体の往復オーバーヘッド（true を実行）
function execOverhead(): number[] {
    const xs: number[] = [];
    for (let i = 0; i < 5; i++) {
        const s = Date.now();
        execFileSync("sbx", ["exec", "--no-progress", sandbox, "true"]);
        xs.push(Date.now() - s);
    }
    return xs;
}

console.log(`sbx exec true (ms): ${execOverhead().join(", ")}`);
// claude --version の起動時間（Node ランタイムの起動コストの目安）
{
    const s = Date.now();
    execFileSync("sbx", ["exec", "--no-progress", sandbox, "claude", "--version"]);
    console.log(`sbx exec claude --version: ${Date.now() - s}ms`);
}
benchA();
await benchB();

console.log("\n| mode | turn | wall ms | duration_ms | api ms | wall - api | ttft ms | input | cache_read | cache_create | output | answer |");
console.log("|------|------|---------|-------------|--------|------------|---------|-------|------------|--------------|--------|--------|");
for (const r of rows) {
    console.log(
        `| ${r.mode} | ${r.turn} | ${r.wallMs} | ${r.durationMs} | ${r.apiMs} | ${r.wallMs - r.apiMs} | ${r.ttftMs} | ${r.input} | ${r.cacheRead} | ${r.cacheCreate} | ${r.output} | ${r.answer} |`,
    );
}
