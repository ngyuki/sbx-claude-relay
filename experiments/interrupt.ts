// stream-json の control_request（interrupt）で実行中のターンを中断できるか検証する
// 注意: 生の control_request は公式に文書化されたプロトコルではない（Agent SDK 内部で使われている形式）
// usage: node interrupt.ts [sandbox]
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";

const sandbox = process.argv[2] ?? "sbx-claude-relay";
const t0 = Date.now();
const el = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`;
const child = spawn("sbx", ["exec", "-i", "--no-progress", sandbox, "claude", "-p", "--model", "claude-sonnet-5-5", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"], { stdio: ["pipe", "pipe", "pipe"] });

let onResult: ((ev: any) => void) | null = null;
createInterface({ input: child.stdout }).on("line", (line) => {
    const ev = JSON.parse(line);
    if (ev.type === "control_response" || ev.type === "control_request") console.log(`[${el()}] ${line.slice(0, 300)}`);
    if (ev.type === "assistant") for (const c of ev.message.content) if (c.type === "tool_use") console.log(`[${el()}] tool_use ${c.name} ${JSON.stringify(c.input).slice(0, 80)}`);
    if (ev.type === "user") for (const c of ev.message.content ?? []) if (c.type === "tool_result") console.log(`[${el()}] tool_result ${JSON.stringify(c.content).slice(0, 120)}`);
    if (ev.type === "result") {
        console.log(`[${el()}] result subtype=${ev.subtype} is_error=${ev.is_error} text=${JSON.stringify(String(ev.result ?? "")).slice(0, 120)}`);
        onResult?.(ev);
    }
});
createInterface({ input: child.stderr }).on("line", (l) => console.log(`[${el()}] stderr: ${l}`));
const write = (obj: unknown) => child.stdin.write(JSON.stringify(obj) + "\n");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const nextResult = () => new Promise<any>((r) => (onResult = r));

let res = nextResult();
write({ type: "user", message: { role: "user", content: "Bash ツールで `sleep 60 && echo finished` をフォアグラウンドで実行し、その出力を回答してください。" } });
await sleep(10000);
console.log(`[${el()}] sending interrupt`);
write({ type: "control_request", request_id: randomUUID(), request: { subtype: "interrupt" } });
await Promise.race([res, sleep(70000)]);

// 中断後もセッションが使えるか
res = nextResult();
write({ type: "user", message: { role: "user", content: "直前のコマンドは完了しましたか？一言で答えてください。" } });
await res;
const exited = new Promise((r) => child.on("exit", r));
child.stdin.end();
await exited;
console.log(`[${el()}] exited`);
