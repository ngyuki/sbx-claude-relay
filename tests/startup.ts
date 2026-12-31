// MCP サーバーが起動して応答するかを、サンドボックスと API を使わずに確かめる（CI でも動かす）
// usage: node tests/startup.ts [SERVER_SCRIPT]
// SERVER_SCRIPT を省くと src/main.ts を使う。バンドルした 1 ファイルを確かめるときに渡す
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, STDIO_DEFAULT_MAX_BUFFER_SIZE } from "@modelcontextprotocol/client";
import { SkillsClient } from "@modelcontextprotocol/client/ext/skills";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const serverPath = process.argv[2] ?? fileURLToPath(new URL("../src/main.ts", import.meta.url));
const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
// サンドボックス名の自動判定に頼らないよう、名前を決めておく（status は sbx を呼ばない）
const sandbox = "startup-test";
let failures = 0;
function check(label: string, ok: boolean, detail = ""): void {
    if (!ok) failures++;
    console.log(`${ok ? "PASS" : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`);
}

console.log(`server: ${serverPath} (node ${process.version})`);

// 1. MCP サーバーとして応答する
const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath],
    env: { ...(process.env as Record<string, string>), SBX_RELAY_SANDBOX: sandbox },
    stderr: "inherit",
});
const client = new Client({ name: "startup", version: "0.0.0" });
await client.connect(transport);
const info = client.getServerVersion();
check("server version", info?.name === "sbx-claude-relay" && info?.version === version, `${info?.name} ${info?.version}`);
const tools = (await client.listTools()).tools.map((t) => t.name);
check("tools listed", ["start", "send", "wait", "interrupt", "status", "stop", "watch"].every((n) => tools.includes(n)), tools.join(","));
const res: any = await client.callTool({ name: "status", arguments: {} });
const status = res.isError ? undefined : JSON.parse(res.content?.[0]?.text ?? "{}");
check("status", status?.sandbox === sandbox && Array.isArray(status?.sessions), res.content?.[0]?.text);
await client.close();

// 2. start が sbx の起動までたどり着く（ホスト用の claude 本体を探して失敗しない）
// 本物の sbx を呼ばないよう、偽の sbx を PATH の先頭に置く。claude の起動（exec -i）だけ失敗させ、ほかの呼び出し（残留プロセスの片付けなど）は成功させる
// watch のペインが開かないよう TMUX は外す
const fakeBin = mkdtempSync(join(tmpdir(), "sbx-relay-startup-"));
writeFileSync(join(fakeBin, "sbx"), "#!/bin/sh\nif [ \"$1 $2\" = \"exec -i\" ]; then exit 1; fi\nexit 0\n", { mode: 0o755 });
const { TMUX: _tmux, ...baseEnv } = process.env as Record<string, string>;
const startClient = new Client({ name: "startup", version: "0.0.0" });
await startClient.connect(new StdioClientTransport({
    command: process.execPath,
    args: [serverPath],
    env: { ...baseEnv, SBX_RELAY_SANDBOX: sandbox, PATH: `${fakeBin}:${baseEnv.PATH}` },
    stderr: "ignore",
}));
const started: any = await startClient.callTool({ name: "start", arguments: { name: "startup-test" } });
const startText = String(started.content?.[0]?.text ?? "");
check("start reaches sbx", startText.includes("failed to start claude in sandbox") && !startText.includes("Native CLI binary"), startText.split("\n").slice(0, 3).join(" / "));
await startClient.close();
rmSync(fakeBin, { recursive: true, force: true });

// 3. watch のサブコマンド：イベントログが無くても待ち続ける。引数が足りなければ usage で終わる
const waiting = spawnSync(process.execPath, [serverPath, "watch", sandbox, "no-such-session"], { timeout: 2000, encoding: "utf8" });
check("watch keeps waiting", waiting.signal === "SIGTERM", `status=${waiting.status} signal=${waiting.signal} ${waiting.stderr.trim()}`);
const usage = spawnSync(process.execPath, [serverPath, "watch"], { timeout: 5000, encoding: "utf8" });
check("watch without args prints usage", usage.status === 2 && usage.stderr.includes("usage:"), usage.stderr.trim());

// 4. スキルを配る。2026-07-28 のクライアントから、一覧と SKILL.md の中身が見える。--no-skills では機能を宣言しない
const skillText = readFileSync(new URL("../skills/sbx-claude-relay/SKILL.md", import.meta.url), "utf8");
for (const args of [[], ["--no-skills"]]) {
    const modern = new Client({ name: "startup", version: "0.0.0" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
    await modern.connect(new StdioClientTransport({ command: process.execPath, args: [serverPath, ...args], env: { ...(process.env as Record<string, string>), SBX_RELAY_SANDBOX: sandbox }, stderr: "ignore" }));
    const label = args.join(" ") || "default";
    const declared = Boolean(modern.getServerCapabilities()?.extensions?.["io.modelcontextprotocol/skills"]);
    check(`skills extension (${label})`, declared === (args.length === 0), `declared=${declared}`);
    if (declared) {
        const { skills } = await new SkillsClient(modern).list();
        check("one skill listed", skills.length === 1 && skills[0].frontmatter.name === "sbx-claude-relay", skills.map((s) => s.uri).join(","));
        const content: any = (await modern.readResource({ uri: skills[0].uri })).contents[0];
        check("skill content", content.text === skillText, `${content.text?.length} chars`);
    }
    const r: any = await modern.callTool({ name: "status", arguments: {} });
    check(`status over 2026-07-28 (${label})`, !r.isError);
    await modern.close();
}

// 5. --version はバージョンだけを出す。知らない引数は usage を出して終わる
const ver = spawnSync(process.execPath, [serverPath, "--version"], { timeout: 5000, encoding: "utf8" });
check("--version", ver.status === 0 && ver.stdout === `${version}\n` && ver.stderr === "", JSON.stringify(ver.stdout));
const unknown = spawnSync(process.execPath, [serverPath, "--nope"], { timeout: 5000, encoding: "utf8" });
check("unknown option prints usage", unknown.status === 2 && unknown.stderr.includes("usage:") && unknown.stdout === "", unknown.stderr.split("\n")[0]);

// 6. SDK が接続を閉じたら（ここでは、受信バッファの上限を超えるデータ）、stdin が開いたままでも終わる
const oversized = spawn(process.execPath, [serverPath], { env: { ...process.env, SBX_RELAY_SANDBOX: sandbox }, stdio: ["pipe", "ignore", "ignore"] });
oversized.stdin.on("error", () => {});
oversized.stdin.write("x".repeat(STDIO_DEFAULT_MAX_BUFFER_SIZE + 1));
const exited = await Promise.race([
    new Promise<boolean>((resolve) => oversized.once("exit", () => resolve(true))),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 10_000)),
]);
check("exits when the connection is closed", exited);
oversized.kill("SIGKILL");

console.log(failures ? `${failures} FAILED` : "ALL PASS");
process.exit(failures ? 1 : 0);
