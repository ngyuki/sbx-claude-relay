// 対象のサンドボックス名を決める
//
// 1. 環境変数 SBX_RELAY_SANDBOX
// 2. プロジェクトの sbxenv.yaml の name
// 3. sbx が導出する名前 <agent>-<ディレクトリ名>（agent は sbxenv.yaml の agent、無ければ claude）
//
// プロジェクトのディレクトリは CLAUDE_PROJECT_DIR、無ければカレントディレクトリ
// （Claude Code はプロジェクトのディレクトリで stdio の MCP サーバーを起動する）
import { existsSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";

export interface ResolvedSandbox {
    name: string;
    // どこから決めたか（ログと status の表示用）
    source: string;
}

// sbxenv.yaml の最上位のキーだけを読む。YAML の全体は解釈しない
function topLevelValue(yaml: string, key: string): string | undefined {
    const m = yaml.match(new RegExp(`^${key}:[ \\t]*(.*?)[ \\t]*(?:#.*)?$`, "m"));
    if (!m || m[1] === "") return undefined;
    return m[1].replace(/^(["'])(.*)\1$/, "$2");
}

// sbx env create が name の無いときに導出する名前に合わせる（sbx v0.56.0 の実測）
// 小文字にし、英数字と . - 以外を - に置き換え、先頭と末尾の . - を取り除く
export function deriveSandboxName(agent: string, dir: string): string | undefined {
    const base = basename(dir).toLowerCase().replace(/[^a-z0-9.-]/g, "-").replace(/^[.-]+|[.-]+$/g, "");
    return base === "" ? undefined : `${agent}-${base}`;
}

export function resolveSandbox(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): ResolvedSandbox {
    if (env.SBX_RELAY_SANDBOX) return { name: env.SBX_RELAY_SANDBOX, source: "SBX_RELAY_SANDBOX" };
    const projectDir = resolve(env.CLAUDE_PROJECT_DIR || cwd);
    const file = join(projectDir, "sbxenv.yaml");
    let agent = "claude";
    if (existsSync(file)) {
        const yaml = readFileSync(file, "utf8");
        const name = topLevelValue(yaml, "name");
        if (name !== undefined) {
            if (name.includes("${{")) throw new Error(`cannot resolve the sandbox name from ${file} (name uses an expression); set SBX_RELAY_SANDBOX`);
            return { name, source: file };
        }
        agent = topLevelValue(yaml, "agent") ?? agent;
    }
    const derived = deriveSandboxName(agent, projectDir);
    if (!derived) throw new Error(`cannot derive a sandbox name from ${projectDir}; set SBX_RELAY_SANDBOX`);
    return { name: derived, source: `derived from ${projectDir}` };
}
