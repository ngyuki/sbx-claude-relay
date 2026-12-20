#!/bin/bash
# esbuild で 1 ファイルにまとめた MCP サーバーが、ほかのファイルなしで動くかを確かめる
# 使い方: experiments/bundle.sh [NODE]
# NODE を省くと PATH の node を使う。claude は動かさないので、API の利用料はかからない
# サブエージェントの起動と watch のペインまで確かめるときは、tmux の中で
#   SMOKE_WATCH=1 node tests/smoke.ts dist/sbx-claude-relay.js
# を実行する（API の利用料がかかる）
set -uo pipefail

node=${1:-node}
root=$(cd "$(dirname "$0")/.." && pwd)
tmp=$(mktemp -d)
trap 'rm -r "$tmp"' EXIT

(cd "$root" && npm run --silent bundle) || exit 1
cp "$root/dist/sbx-claude-relay.js" "$tmp/"
ls -l "$tmp/sbx-claude-relay.js"
"$node" --version

echo "== initialize、tools/list、status（バンドルだけを別のディレクトリに置いて実行）"
{
    echo '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"t","version":"0"}}}'
    echo '{"jsonrpc":"2.0","method":"notifications/initialized"}'
    echo '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'
    echo '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"status","arguments":{}}}'
    sleep 2
} | (cd "$root" && timeout 10 "$node" "$tmp/sbx-claude-relay.js") | cut -c1-160

echo "== watch のサブコマンド（イベントログが無くても待ち続ければよい。2 秒で止める）"
timeout 2 "$node" "$tmp/sbx-claude-relay.js" watch sbx-claude-relay no-such-session
echo "exit=$? (124 なら待ち続けていた)"

echo "== watch の引数が足りないとき"
"$node" "$tmp/sbx-claude-relay.js" watch
echo "exit=$?"
