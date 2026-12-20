// バンドルに入った依存パッケージのライセンス文を 1 つのファイルにまとめる（npm run bundle から呼ぶ）
// usage: node scripts/third-party-licenses.ts METAFILE OUTFILE
// METAFILE は esbuild の --metafile の出力。バンドルに実際に入ったファイルから、パッケージを割り出す
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [metafile, outfile] = process.argv.slice(2);
if (!metafile || !outfile) {
    console.error("usage: node scripts/third-party-licenses.ts METAFILE OUTFILE");
    process.exit(2);
}

const meta = JSON.parse(readFileSync(metafile, "utf8")) as { inputs: Record<string, unknown> };
// 入れ子の node_modules にも対応するため、最後の node_modules/<パッケージ名> までをパッケージのディレクトリとする
const dirs = new Set<string>();
for (const input of Object.keys(meta.inputs)) {
    const m = /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(input);
    if (m) dirs.add(m[1]);
}

const sections: string[] = [];
const missing: string[] = [];
for (const dir of [...dirs].sort()) {
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { name: string; version: string; license?: string };
    const file = readdirSync(dir).find((f) => /^(licen[cs]e|copying)(\.|$)/i.test(f));
    if (!file) {
        missing.push(pkg.name);
        continue;
    }
    const rule = "=".repeat(80);
    sections.push(`${rule}\n${pkg.name} ${pkg.version} (${pkg.license ?? "license not specified"})\n${rule}\n\n${readFileSync(join(dir, file), "utf8").trim()}\n`);
}
if (missing.length) {
    console.error(`license file not found: ${missing.join(", ")}`);
    process.exit(1);
}

const header = [
    "sbx-claude-relay bundles the following third-party packages into a single file.",
    "Each package is subject to its own license, reproduced below.",
    "sbx-claude-relay's own code is licensed under the MIT License (see LICENSE).",
    "",
].join("\n");
writeFileSync(outfile, `${header}\n${sections.join("\n")}`);
console.error(`wrote ${outfile} (${sections.length} packages)`);
