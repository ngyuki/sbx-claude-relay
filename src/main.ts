#!/usr/bin/env node
// sbx-claude-relay の入口
//
// watch は MCP サーバーが tmux のペインで起動する。1 ファイルにバンドルしても動くよう、同じ入口のサブコマンドにしている
import { parseArgs } from "node:util";
import { readVersion } from "./version.ts";

const USAGE = [
    "usage: sbx-claude-relay [--no-skills]        run as a stdio MCP server",
    "       sbx-claude-relay watch SANDBOX NAME   show the activity of a sub agent",
    "       sbx-claude-relay --version            print the version",
    "",
    "options:",
    "  --no-skills   do not serve the skill for the main agent over MCP",
    "",
].join("\n");

if (process.argv[2] === "watch") {
    const { runWatch } = await import("./watch.ts");
    await runWatch(process.argv.slice(3));
} else {
    let args;
    try {
        args = parseArgs({ options: { version: { type: "boolean" }, "no-skills": { type: "boolean" } } }).values;
    } catch (e: any) {
        process.stderr.write(`${e.message}\n${USAGE}`);
        process.exit(2);
    }
    if (args.version) {
        console.log(readVersion());
    } else {
        const { runServer } = await import("./server.ts");
        await runServer({ skills: !args["no-skills"] });
    }
}
