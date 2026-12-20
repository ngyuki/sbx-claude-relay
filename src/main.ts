#!/usr/bin/env node
// sbx-claude-relay の入口
//
// usage:
//   sbx-claude-relay                    stdio の MCP サーバーとして動く
//   sbx-claude-relay watch SANDBOX NAME サブエージェントの動きを表示する（watch のペインから起動される）
//
// 1 ファイルにバンドルしても watch を起動できるよう、同じ入口のサブコマンドにしている
if (process.argv[2] === "watch") {
    const { runWatch } = await import("./watch.ts");
    await runWatch(process.argv.slice(3));
} else {
    await import("./server.ts");
}
