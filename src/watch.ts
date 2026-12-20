// MCP サーバーが書き出すイベントログ（JSON Lines）を追跡し、サブエージェントの動きを表示する
// 表示専用で、サブエージェントのプロセスには一切触れない
// main.ts の watch サブコマンドから呼ばれる（usage: sbx-claude-relay watch SANDBOX NAME）
import { openSync, readSync, fstatSync, closeSync, existsSync, statSync, readFileSync } from "node:fs";
import { sessionPaths, isProcessAlive, sanitize } from "./paths.ts";

const c = {
    dim: (s: string) => `\x1b[2m${s}\x1b[0m`,
    cyan: (s: string) => `\x1b[36m${s}\x1b[0m`,
    yellow: (s: string) => `\x1b[33m${s}\x1b[0m`,
    green: (s: string) => `\x1b[32m${s}\x1b[0m`,
    red: (s: string) => `\x1b[31m${s}\x1b[0m`,
    bold: (s: string) => `\x1b[1m${s}\x1b[0m`,
};

const MAX_RESULT_LINES = 6;

function clip(s: string, maxLines: number, maxChars = 2000): string {
    const t = s.length > maxChars ? s.slice(0, maxChars) + "…" : s;
    const lines = t.split("\n");
    return lines.length > maxLines ? [...lines.slice(0, maxLines), `… (${lines.length - maxLines} more lines)`].join("\n") : t;
}

function indent(s: string, prefix: string): string {
    return s.split("\n").map((l) => prefix + l).join("\n");
}

function toolInputSummary(name: string, input: Record<string, any>): string {
    const v = input.command ?? input.file_path ?? input.pattern ?? input.url ?? input.description ?? JSON.stringify(input);
    return `${name} ${String(v)}`;
}

function contentText(content: unknown): string {
    if (typeof content === "string") return content;
    if (Array.isArray(content)) return content.map((x: any) => (x?.type === "text" ? x.text : "")).join("");
    return "";
}

// サブエージェント由来の文字列はすべて sanitize してから、こちらで付けた色だけを使う
function format(ev: any): string[] {
    const out: string[] = [];
    switch (ev.type) {
        case "relay":
            if (ev.subtype === "started") out.push(c.dim(`── session started (model ${sanitize(String(ev.model))}${ev.resume ? `, resume ${sanitize(String(ev.resume)).slice(0, 8)}` : ""})`));
            if (ev.subtype === "permission" && ev.decision === "deny") out.push(c.red(`  ✖ denied by host: ${sanitize(String(ev.tool))}`));
            if (ev.subtype === "ended") out.push(c.dim(`── session ended (${sanitize(String(ev.reason))})`));
            break;
        case "system":
            if (ev.subtype === "init") out.push(c.dim(`── turn start (session ${sanitize(String(ev.session_id)).slice(0, 8)}, ${sanitize(String(ev.model))})`));
            break;
        case "user": {
            const content = ev.message?.content;
            if (typeof content === "string") {
                out.push(c.bold(c.cyan("▶ main agent:")));
                out.push(indent(clip(sanitize(content), 20), "  "));
                break;
            }
            for (const item of Array.isArray(content) ? content : []) {
                if (item?.type !== "tool_result") continue;
                const text = clip(sanitize(contentText(item.content)), MAX_RESULT_LINES);
                out.push(indent(text === "" ? "(no output)" : text, item.is_error ? c.red("  │ ") : c.dim("  │ ")));
            }
            break;
        }
        case "assistant":
            for (const item of ev.message?.content ?? []) {
                if (item.type === "text" && item.text.trim() !== "") out.push(sanitize(item.text));
                if (item.type === "tool_use") out.push(c.yellow(`  ⚙ ${clip(sanitize(toolInputSummary(item.name, item.input ?? {})), 3, 300)}`));
            }
            break;
        case "result": {
            const label = ev.is_error ? c.red(`✖ ${sanitize(String(ev.subtype))}`) : c.green("✔ done");
            out.push(c.dim(`${label} ${ev.duration_ms}ms, session total $${Number(ev.total_cost_usd ?? 0).toFixed(4)}`));
            out.push("");
            break;
        }
    }
    return out;
}

function ownerAlive(ownerPath: string): boolean {
    try {
        return isProcessAlive(Number(readFileSync(ownerPath, "utf8").trim()));
    } catch {
        return false;
    }
}

// ファイル末尾を追跡する。ファイルが作り直されたら（サイズが縮んだら）先頭から読み直す
async function watch(sandbox: string, name: string): Promise<void> {
    const paths = sessionPaths(sandbox, name);
    process.stdout.write(c.dim(`watching sub agent "${name}" (${paths.events})\n`));
    let offset = 0;
    let rest = "";
    let missingSince = 0;
    const buf = Buffer.alloc(64 * 1024);
    for (;;) {
        if (existsSync(paths.events)) {
            if (statSync(paths.events).size < offset) {
                offset = 0;
                rest = "";
                process.stdout.write(c.dim("── log restarted ──\n"));
            }
            const fd = openSync(paths.events, "r");
            try {
                const size = fstatSync(fd).size;
                while (offset < size) {
                    const n = readSync(fd, buf, 0, buf.length, offset);
                    if (n <= 0) break;
                    offset += n;
                    rest += buf.subarray(0, n).toString("utf8");
                    const lines = rest.split("\n");
                    rest = lines.pop() ?? "";
                    for (const line of lines) {
                        let ev: unknown;
                        try {
                            ev = JSON.parse(line);
                        } catch {
                            continue;
                        }
                        for (const l of format(ev)) process.stdout.write(l + "\n");
                    }
                }
            } finally {
                closeSync(fd);
            }
        }
        // セッションが止まったら少し待ってから終了する（ペインが溜まらないように）
        if (!ownerAlive(paths.owner)) {
            if (missingSince === 0) missingSince = Date.now();
            if (Date.now() - missingSince > 3000) {
                process.stdout.write(c.dim("── sub agent stopped ──\n"));
                return;
            }
        } else {
            missingSince = 0;
        }
        await new Promise((r) => setTimeout(r, 300));
    }
}

export async function runWatch(args: string[]): Promise<void> {
    const [sandbox, name] = args;
    if (!sandbox || !name) {
        process.stderr.write("usage: sbx-claude-relay watch SANDBOX NAME\n");
        process.exit(2);
    }
    await watch(sandbox, name);
}
