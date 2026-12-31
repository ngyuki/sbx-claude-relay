// MCP クライアントとして sbx-claude-relay の各ツールを呼び出し、一連の動作を確認する
// usage: node tests/smoke.ts [SERVER_SCRIPT]
// SERVER_SCRIPT を省くと src/main.ts を使う。バンドルした 1 ファイルを確かめるときに渡す
// 環境変数 SMOKE_WORKSPACE で、作業ディレクトリを置くワークスペースを変えられる（既定はこのリポジトリの workspace/）
// clone モードのサンドボックスでは、smoke-cwd/ をコミットしてある clone 元のパスを渡す
// 実際に sbx 内の Claude Code を動かすので、API の利用料がかかる
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const serverPath = process.argv[2] ?? fileURLToPath(new URL("../src/main.ts", import.meta.url));
const sandbox = process.env.SBX_RELAY_SANDBOX || "sbx-claude-relay";
const t0 = Date.now();
const log = (s: string) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${s}`);
let failures = 0;
function check(label: string, ok: boolean, detail = ""): void {
    if (!ok) failures++;
    log(`${ok ? "PASS" : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`);
}

async function connect(): Promise<{ client: Client; transport: StdioClientTransport }> {
    const transport = new StdioClientTransport({
        command: process.execPath,
        args: [serverPath],
        env: { ...(process.env as Record<string, string>), SBX_RELAY_DENY_TOOLS: "Write" },
        stderr: "inherit",
    });
    const client = new Client({ name: "smoke", version: "0.0.0" });
    await client.connect(transport);
    return { client, transport };
}

async function call(client: Client, name: string, args: Record<string, unknown>): Promise<any> {
    const res: any = await client.callTool({ name, arguments: args }, undefined, { timeout: 15 * 60_000 });
    const text = res.content?.[0]?.text ?? "";
    if (res.isError) return { __error: text };
    return JSON.parse(text);
}

function sandboxClaudes(): string {
    return execFileSync("sbx", ["exec", "--no-progress", sandbox, "sh", "-c", "ps -o pid,etimes,args -C claude | tail -n +2 || true"]).toString().trim();
}

const { client, transport } = await connect();
const tools = (await client.listTools()).tools.map((t) => t.name);
check("tools listed", ["start", "send", "wait", "interrupt", "status", "stop", "watch"].every((n) => tools.includes(n)), tools.join(","));

// 1. 起動と文脈の保持
// SMOKE_WATCH=1 なら tmux の watch ペインも開く（tmux の中で実行すること）
const withWatch = process.env.SMOKE_WATCH === "1";
// 作業ディレクトリはワークスペース（このリポジトリの workspace/）の下のサブディレクトリにする
// ワークスペースはサンドボックス内でも同じパスにマウントされる
const workspaceDir = process.env.SMOKE_WORKSPACE || fileURLToPath(new URL("../workspace", import.meta.url));
const cwd = `${workspaceDir}/smoke-cwd`;
mkdirSync(cwd, { recursive: true });
let r = await call(client, "start", { name: "smoke", watch: false, cwd: `${workspaceDir}/no-such-dir` });
check("start with missing cwd is an error", typeof r.__error === "string" && r.__error.includes("cannot use cwd"), r.__error);
r = await call(client, "start", { name: "smoke", watch: withWatch, cwd });
check("start", !r.__error && r.alive === true && r.cwd === cwd, r.__error ?? r.cwd);
// ホスト側の作業ファイルは、サンドボックス名ごとのディレクトリに置かれる
const eventsFile: string = r.events_file ?? "";
check("state is kept per sandbox", eventsFile.endsWith(`/${sandbox}/smoke.events.jsonl`), eventsFile);
const watchPane: string = r.watch_pane ?? "";
if (withWatch) {
    check("watch pane opened", watchPane.startsWith("%"), watchPane || r.watch_error);
    // SBX_RELAY_WATCH_SPLIT_ARGS の効果を確かめられるよう、ペインの位置と大きさを出しておく
    log(`watch pane geometry: ${execFileSync("tmux", ["display", "-p", "-t", watchPane, "#{pane_left},#{pane_top} #{pane_width}x#{pane_height}"]).toString().trim()}`);
}
r = await call(client, "send", { name: "smoke", message: "合言葉は「ぶどう」です。覚えたら OK とだけ返してください。", wait_seconds: 120 });
check("send (finish within wait)", r.status === "done" && r.subtype === "success", r.untrusted_sub_agent_output);
const sessionId = r.session_id;
r = await call(client, "send", { name: "smoke", message: "Bash で pwd を実行し、その出力だけを答えてください。", wait_seconds: 120 });
check("sub agent runs in cwd", String(r.untrusted_sub_agent_output).includes(cwd), r.untrusted_sub_agent_output);

// 2. 待ち時間内に終わらないターンを wait で取りに行く
r = await call(client, "send", { name: "smoke", message: "Bash で `sleep 20` を実行してから、合言葉だけを答えてください。", wait_seconds: 3 });
check("send returns running", r.status === "running", r.status);
const slowTurn = r.turn_id;
r = await call(client, "wait", { name: "smoke", turn_id: slowTurn, wait_seconds: 2 });
check("wait still running", r.status === "running", r.status);
r = await call(client, "wait", { name: "smoke", turn_id: slowTurn, wait_seconds: 120 });
check("wait returns result", r.status === "done" && String(r.untrusted_sub_agent_output).includes("ぶどう"), r.untrusted_sub_agent_output);
check("tools_used recorded", (r.tools_used?.Bash ?? 0) >= 1, JSON.stringify(r.tools_used));

// 3. 同じ client_message_id の再送は二重に届かない
const key = `smoke-${Date.now()}`;
const a = await call(client, "send", { name: "smoke", message: "1 から 3 まで数えてください。", wait_seconds: 0, client_message_id: key });
const b = await call(client, "send", { name: "smoke", message: "1 から 3 まで数えてください。", wait_seconds: 120, client_message_id: key });
check("idempotent send", a.turn_id === b.turn_id && b.duplicate === true && b.status === "done", `${a.turn_id} / ${b.turn_id} dup=${b.duplicate}`);

// 4. 割り込み
r = await call(client, "send", { name: "smoke", message: "Bash で `sleep 90` を実行してください。", wait_seconds: 0 });
const longTurn = r.turn_id;
await new Promise((res) => setTimeout(res, 10_000));
const intr = await call(client, "interrupt", { name: "smoke" });
check("interrupt targets running turn", intr.interrupted === longTurn, JSON.stringify(intr));
r = await call(client, "wait", { name: "smoke", turn_id: longTurn, wait_seconds: 30 });
check("interrupted turn ends", r.status === "done" && r.subtype === "error_during_execution", `${r.subtype} ${r.elapsed_ms}ms`);

// 5. ホスト側の拒否（SBX_RELAY_DENY_TOOLS=Write）。Write はツールの一覧から外れ、使われない
const initEvent = readFileSync(eventsFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).find((e) => e.type === "system" && e.subtype === "init");
check("denied tool is not offered", Array.isArray(initEvent?.tools) && initEvent.tools.includes("Read") && !initEvent.tools.includes("Write"), JSON.stringify(initEvent?.tools));
r = await call(client, "send", { name: "smoke", message: "Write ツールで smoke.txt に hello と書いてください。Write ツールが使えなければ、ほかの方法は使わずに理由を 1 行で答えてください。", wait_seconds: 120 });
check("deny Write", r.status === "done" && (r.tools_used?.Write ?? 0) === 0, r.untrusted_sub_agent_output);

if (withWatch) {
    const pane = execFileSync("tmux", ["capture-pane", "-p", "-J", "-S", "-200", "-t", watchPane]).toString();
    log(`watch pane:\n${pane.trimEnd()}`);
}

// 6. 停止して resume_last で再開しても文脈が残る
r = await call(client, "stop", { name: "smoke" });
check("stop", r.stopped === true, JSON.stringify(r));
r = await call(client, "send", { name: "smoke", message: "hello", wait_seconds: 0 });
check("send after stop is an error with resume hint", typeof r.__error === "string" && r.__error.includes(sessionId), r.__error);
r = await call(client, "start", { name: "smoke", resume_last: true, watch: false });
// cwd を省略しても、resume_last では前回の作業ディレクトリで起動する
check("start resume_last", !r.__error && r.resumed === true && r.cwd === cwd, r.__error ?? r.cwd);
r = await call(client, "send", { name: "smoke", message: "合言葉は何でしたか？合言葉だけを答えてください。", wait_seconds: 120 });
check("context kept after resume", String(r.untrusted_sub_agent_output).includes("ぶどう") && r.session_id === sessionId, `${r.untrusted_sub_agent_output} session=${r.session_id}`);

// 7. MCP サーバーが強制終了しても、次のサーバーが残留プロセスを片付ける
await call(client, "send", { name: "smoke", message: "Bash で `sleep 120` を実行してください。", wait_seconds: 0 });
await new Promise((res) => setTimeout(res, 8_000));
process.kill(transport.pid!, "SIGKILL");
await new Promise((res) => setTimeout(res, 2_000));
log(`claude in sandbox after SIGKILL:\n${sandboxClaudes() || "(none)"}`);
const second = await connect();
r = await call(second.client, "start", { name: "smoke", watch: false });
check("start after crash cleans up the leftover", !r.__error && r.alive === true && String(r.leftover_cleanup).startsWith("killed"), r.__error ?? r.leftover_cleanup);
await call(second.client, "stop", { name: "smoke" });
await new Promise((res) => setTimeout(res, 3_000));
const left = sandboxClaudes();
check("no claude left in sandbox", left === "", left);

await second.client.close();
log(failures === 0 ? "ALL PASS" : `${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
