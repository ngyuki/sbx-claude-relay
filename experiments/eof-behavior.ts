// stdin EOF 時の claude -p の挙動を検証する
//   mode=midturn : ターン実行中（Bash で sleep 中）に stdin を閉じたとき、即終了するか・ターン完了まで走るか
//   mode=bgchild : バックグラウンドで起動した子孫プロセスが claude 終了後に残るか
// usage: node eof-behavior.ts <midturn|bgchild> [sandbox]
import { spawn, execFileSync } from "node:child_process";
import { createInterface } from "node:readline";

const mode = process.argv[2] ?? "midturn";
const sandbox = process.argv[3] ?? "sbx-claude-relay";
const t0 = Date.now();
const el = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`;

function inner(): string {
    const out = execFileSync("sbx", ["exec", "--no-progress", sandbox, "ps", "-eo", "pid,ppid,pgid,args"], { encoding: "utf8" });
    return out.split("\n").filter((l) => /claude|sleep 7[0-9]{2}/.test(l) && !/\bps -eo\b/.test(l)).map((l) => l.trim()).join("\n    ");
}

const child = spawn("sbx", ["exec", "-i", "--no-progress", sandbox, "claude", "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"], { stdio: ["pipe", "pipe", "pipe"] });
let gotResult: () => void;
const resultSeen = new Promise<void>((r) => (gotResult = r));
createInterface({ input: child.stdout }).on("line", (line) => {
    const ev = JSON.parse(line);
    if (ev.type === "assistant") {
        for (const c of ev.message.content) if (c.type === "tool_use") console.log(`[${el()}] tool_use ${c.name} ${JSON.stringify(c.input).slice(0, 120)}`);
    }
    if (ev.type === "result") {
        console.log(`[${el()}] result subtype=${ev.subtype} is_error=${ev.is_error} text=${String(ev.result).slice(0, 80)}`);
        gotResult();
    }
});
createInterface({ input: child.stderr }).on("line", (l) => console.log(`[${el()}] stderr: ${l}`));
const exited = new Promise<void>((r) => child.on("exit", (code, sig) => { console.log(`[${el()}] sbx exec exited code=${code} signal=${sig}`); r(); }));
const send = (text: string) => child.stdin.write(JSON.stringify({ type: "user", message: { role: "user", content: text } }) + "\n");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

if (mode === "midturn") {
    send("Bash ツールで `sleep 45 && echo slept` をフォアグラウンドで実行し、その出力をそのまま回答してください。");
    // ツール実行が始まるまで待ってから stdin を閉じる
    await sleep(15000);
    console.log(`[${el()}] processes before EOF:\n    ${inner()}`);
    console.log(`[${el()}] closing stdin`);
    child.stdin.end();
    await Promise.race([exited, sleep(90000)]);
    console.log(`[${el()}] processes after:\n    ${inner()}`);
} else {
    send("Bash ツールで `nohup sleep 700 >/dev/null 2>&1 &` を実行してバックグラウンドプロセスを起動し、さらに Bash ツールの run_in_background を使って `sleep 701` を起動してください。終わったら「started」とだけ回答してください。");
    await resultSeen;
    console.log(`[${el()}] processes before EOF:\n    ${inner()}`);
    child.stdin.end();
    await exited;
    await sleep(5000);
    console.log(`[${el()}] processes 5s after exit:\n    ${inner()}`);
}
