// MCP サーバーを依存ごと 1 ファイル（dist/sbx-claude-relay.js）にまとめる（npm run bundle から呼ぶ）
// usage: node scripts/bundle.ts
//
// スキル（skills/sbx-claude-relay/SKILL.md）も、文字列としてバンドルに埋め込む（src/skill.ts）
// 長い文字列を CLI の --define に渡すとシェルでのエスケープが難しいので、esbuild の JS API を使う
// ライセンス文をまとめる scripts/third-party-licenses.ts のために、metafile を dist/meta.json に書く
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("..", import.meta.url));
const { version } = JSON.parse(readFileSync(`${root}/package.json`, "utf8")) as { version: string };
const skill = readFileSync(`${root}/skills/sbx-claude-relay/SKILL.md`, "utf8");

const result = await build({
    absWorkingDir: root,
    entryPoints: ["src/main.ts"],
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    define: {
        SBX_RELAY_VERSION: JSON.stringify(version),
        SBX_RELAY_SKILL: JSON.stringify(skill),
    },
    outfile: "dist/sbx-claude-relay.js",
    metafile: true,
    logLevel: "info",
});
writeFileSync(`${root}/dist/meta.json`, JSON.stringify(result.metafile));
