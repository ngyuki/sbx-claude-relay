// Agent SDK の spawnClaudeCodeProcess で sbx 内の claude を駆動できるか検証する
//   1. 多ターンのコンテキスト維持（ストリーミング入力）
//   2. interrupt() による割り込み
//   3. canUseTool によるホスト側での権限判断
// usage: node spawn-sbx.ts [sandbox]
import { spawn } from "node:child_process";
import { query, type SDKUserMessage, type SDKMessage } from "@anthropic-ai/claude-agent-sdk";

const sandbox = process.argv[2] ?? "sbx-claude-relay";
const t0 = Date.now();
const el = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`;
const log = (s: string) => console.log(`[${el()}] ${s}`);

// ---- ストリーミング入力（push 型の AsyncIterable）----
const queue: SDKUserMessage[] = [];
let wake: (() => void) | null = null;
let closed = false;
function push(text: string): void {
    queue.push({ type: "user", message: { role: "user", content: text }, parent_tool_use_id: null });
    wake?.();
}
async function* input(): AsyncIterable<SDKUserMessage> {
    for (;;) {
        while (queue.length) yield queue.shift()!;
        if (closed) return;
        await new Promise<void>((r) => (wake = r));
        wake = null;
    }
}

// ---- 権限判断の記録 ----
const decisions: string[] = [];

const q = query({
    prompt: input(),
    options: {
        model: "claude-sonnet-5-5",
        // canUseTool を呼ばせるため、権限モードを明示する（sbx 内の既定は bypassPermissions）
        permissionMode: "default",
        canUseTool: async (toolName, toolInput) => {
            const summary = `${toolName} ${JSON.stringify(toolInput).slice(0, 100)}`;
            if (toolName === "Write" || toolName === "Edit") {
                decisions.push(`deny  ${summary}`);
                log(`canUseTool: DENY ${summary}`);
                return { behavior: "deny", message: "File writes are not allowed by the host." };
            }
            decisions.push(`allow ${summary}`);
            log(`canUseTool: allow ${summary}`);
            return { behavior: "allow", updatedInput: toolInput };
        },
        stderr: (data) => process.stderr.write(`[claude stderr] ${data}`),
        spawnClaudeCodeProcess: (opts) => {
            // SDK が渡してくる起動内容を確認する（env は値を出さず、キーの数だけ）
            log(`spawn requested: command=${opts.command}`);
            log(`spawn args: ${JSON.stringify(opts.args)}`);
            log(`spawn cwd=${opts.cwd} env keys=${Object.keys(opts.env).length}`);
            // ホストの実行ファイルパスや環境変数は使わず、サンドボックス内の claude を起動する
            const child = spawn("sbx", ["exec", "-i", "--no-progress", sandbox, "claude", ...opts.args], {
                stdio: ["pipe", "pipe", "pipe"],
                signal: opts.signal,
            });
            child.stderr.on("data", (d) => process.stderr.write(`[sbx stderr] ${d}`));
            return child;
        },
    },
});

// ---- 出力の読み取り ----
let onResult: ((m: SDKMessage) => void) | null = null;
const nextResult = () => new Promise<SDKMessage>((r) => (onResult = r));
let sessionId = "";
let toolStarted: (() => void) | null = null;

(async () => {
    for await (const m of q) {
        if (m.type === "system" && m.subtype === "init") {
            if (m.session_id !== sessionId) log(`init session_id=${m.session_id} model=${m.model} cli=${(m as any).claude_code_version} permissionMode=${m.permissionMode}`);
            sessionId = m.session_id;
        }
        if (m.type === "assistant") {
            for (const c of m.message.content) {
                if (c.type === "text") log(`assistant: ${c.text.replace(/\n/g, " ").slice(0, 160)}`);
                if (c.type === "tool_use") {
                    log(`tool_use: ${c.name} ${JSON.stringify(c.input).slice(0, 100)}`);
                    toolStarted?.();
                }
            }
        }
        if (m.type === "result") {
            log(`result: subtype=${m.subtype} is_error=${m.is_error} duration=${m.duration_ms}ms`);
            onResult?.(m);
        }
    }
    log("output stream ended");
})().catch((e) => log(`stream error: ${e.message}`));

async function turn(label: string, text: string): Promise<void> {
    console.log(`\n=== ${label}`);
    const r = nextResult();
    push(text);
    await r;
}

await turn("Turn 1 (context)", "ランダムな英数字 8 文字の識別子を 1 つ決めて、その識別子だけを回答してください。ツールは使わないで。");
await turn("Turn 2 (context)", "先ほどの識別子を逆順にしたものだけを回答してください。ツールは使わないで。");

console.log("\n=== Turn 3 (interrupt)");
{
    const r = nextResult();
    const started = new Promise<void>((res) => (toolStarted = res));
    push("Bash ツールで `sleep 60 && echo finished` をフォアグラウンドで実行して、その出力を回答してください。");
    await started;
    toolStarted = null;
    await new Promise((res) => setTimeout(res, 5000));
    log("calling interrupt()");
    const ir = await q.interrupt();
    log(`interrupt() returned: ${JSON.stringify(ir)}`);
    await r;
}

await turn("Turn 4 (canUseTool)", "Bash で `echo hello-from-sandbox` を実行し、そのあと Write ツールで test.txt に hello と書いてください。結果を一言で報告して。");
await turn("Turn 5 (context after interrupt)", "最初に決めた識別子をもう一度答えてください。ツールは使わないで。");

console.log(`\npermission decisions:\n  ${decisions.join("\n  ")}`);
closed = true;
wake?.();
q.close();
log("closed");
