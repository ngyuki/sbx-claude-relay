// sbx exec の双方向ストリーム検証
// stdin を開いたまま 1 行ずつ送り、サンドボックス内の行エコーから応答が返るまでの遅延を測る
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

const sandbox = process.argv[2] ?? "sbx-claude-relay";
const script = 'while IFS= read -r line; do echo "echo:$$:$line"; echo "stderr:$line" >&2; done; echo "eof" >&2';

const t0 = Date.now();
const child = spawn("sbx", ["exec", "-i", "--no-progress", sandbox, "sh", "-c", script], {
    stdio: ["pipe", "pipe", "pipe"],
});

const out = createInterface({ input: child.stdout });
const err = createInterface({ input: child.stderr });

let pending: ((line: string) => void) | null = null;
out.on("line", (line) => {
    if (pending) {
        const p = pending;
        pending = null;
        p(line);
    } else {
        console.log(`[unexpected stdout] ${line}`);
    }
});
err.on("line", (line) => console.log(`[stderr +${Date.now() - t0}ms] ${line}`));

function roundtrip(msg: string): Promise<{ line: string; ms: number }> {
    return new Promise((resolve) => {
        const start = Date.now();
        pending = (line) => resolve({ line, ms: Date.now() - start });
        child.stdin.write(msg + "\n");
    });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const first = await roundtrip(JSON.stringify({ n: 0 }));
console.log(`first roundtrip (includes exec startup): ${Date.now() - t0}ms -> ${first.line}`);
for (let i = 1; i <= 5; i++) {
    const r = await roundtrip(JSON.stringify({ n: i }));
    console.log(`roundtrip ${i}: ${r.ms}ms -> ${r.line}`);
}
const idle = Number(process.argv[3] ?? "10");
console.log(`idle ${idle}s ...`);
await sleep(idle * 1000);
const after = await roundtrip(JSON.stringify({ n: "after-idle" }));
console.log(`after idle: ${after.ms}ms -> ${after.line}`);

child.stdin.end();
child.on("exit", (code, signal) => {
    console.log(`exit code=${code} signal=${signal} total=${Date.now() - t0}ms`);
});
