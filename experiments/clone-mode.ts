// clone モードのサンドボックスで、変更の受け取りと、サンドボックスの再起動後の再開を確かめる
//
// usage: node experiments/clone-mode.ts SANDBOX REPO
//
// REPO は clone 元のリポジトリ（ホストの絶対パス）。main ブランチから作ったサンドボックスを使う
// サンドボックスを sbx stop で止めるので、検証専用のものを使う。API の利用料がかかる
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const [sandbox, repo] = process.argv.slice(2);
if (!sandbox || !repo) {
    console.error("usage: node experiments/clone-mode.ts SANDBOX REPO");
    process.exit(2);
}
let failures = 0;
function check(label: string, ok: boolean, detail: unknown = ""): void {
    if (!ok) failures++;
    console.log(`${ok ? "PASS" : "FAIL"} ${label} ${typeof detail === "string" ? detail : JSON.stringify(detail)}`);
}
const host = (cmd: string, ...args: string[]) => execFileSync(cmd, args, { encoding: "utf8" }).trim();

const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL("../src/main.ts", import.meta.url))],
    env: { ...(process.env as Record<string, string>), SBX_RELAY_SANDBOX: sandbox },
    stderr: "inherit",
});
const client = new Client({ name: "clone-mode", version: "0.0.0" });
await client.connect(transport);
async function call(name: string, args: Record<string, unknown> = {}): Promise<any> {
    const r: any = await client.callTool({ name, arguments: { name: "clone-mode", ...args } }, undefined, { timeout: 300_000 });
    const text = r.content[0].text;
    return r.isError ? { error: text } : JSON.parse(text);
}
async function ask(message: string): Promise<string> {
    const r = await call("send", { message, wait_seconds: 180 });
    return r.error ?? String(r.untrusted_sub_agent_output);
}

const file = `clone-mode-relay-${Date.now()}.txt`;
const before = host("git", "-C", repo, "status", "--short");
let r = await call("start", { cwd: repo, watch: false });
check("start with cwd of the clone source", !r.error, r.error ?? r.cwd);
let out = await ask(`合言葉は「ぶどう」です。覚えてください。${file} に hello と書いて、main ブランチのまま git commit してください。終わったら git rev-parse HEAD の結果だけを答えてください。`);
check("commit in the clone", /[0-9a-f]{40}/.test(out), out);
check("host working tree is unchanged", !existsSync(`${repo}/${file}`) && host("git", "-C", repo, "status", "--short") === before);
host("git", "-C", repo, "fetch", `sandbox-${sandbox}`);
const fetched = host("git", "-C", repo, "show", `refs/remotes/sandbox-${sandbox}/main:${file}`);
check("commit is fetched from the host", fetched === "hello", fetched);

await call("stop");
host("sbx", "stop", sandbox);
r = await call("start", { resume_last: true, watch: false });
check("resume after sbx stop", !r.error && r.cwd === repo, r.error ?? r.cwd);
out = await ask(`合言葉と、${file} の中身を答えてください。`);
check("conversation and clone are kept", out.includes("ぶどう") && out.includes("hello"), out);
await call("stop");
await client.close();
console.log(failures ? `${failures} FAILED` : "ALL PASS");
process.exit(failures ? 1 : 0);
