// このパッケージのバージョン
//
// バンドルした 1 ファイルでは、scripts/bundle.ts が esbuild の define で埋め込んだ文字列を使う
// src/ から動かすときは、1 つ上にある package.json から読む
import { readFileSync } from "node:fs";

declare const SBX_RELAY_VERSION: string | undefined;

export function readVersion(): string {
    if (typeof SBX_RELAY_VERSION === "string") return SBX_RELAY_VERSION;
    return (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;
}
