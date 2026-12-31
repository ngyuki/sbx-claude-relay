# 検証結果

[design.md](design.md) の根拠になった調査と実測の結果です。設計の前提を確かめるときに読みます。

- 数値と挙動は、検証日と「環境」の節に書いたバージョンでのものです
- sbx、Claude Code、Agent SDK のバージョンが上がって前提が変わったおそれがあるときは、該当する章を `experiments/` のスクリプトで再検証します（スクリプトと章の対応は `experiments/README.md`）
- 新しく実測したことは、章を追加して記録します

検証日：2026-12-19

## まとめ

- 標準機能（Cross-session messaging / Agent Teams / Subagents / `--bg`）は同一ホストと同一ファイルシステムが前提で、sbx 内の Claude Code とは直接連携できません（ドキュメントに明記されています）
- `sbx exec -i` と `claude -p --input-format stream-json --output-format stream-json --verbose` の組み合わせで、sbx 内の Claude Code に 1 プロセスのまま多ターンの対話をさせられます（実測で確認しました）
    - プロセス、セッション ID、会話コンテキストが維持され、5 分のアイドル後も対話を続けられました
    - ターンの完了は `type: "result"` のイベントで機械的に判定できます
- ホスト側に常駐デーモンと Unix ドメインソケットの CLI（`experiments/poc-daemon/`）を置くことで、ホスト側の Claude Code が別々の Bash ツール呼び出しをまたいでサブエージェントと議論できました（人間の仲介はありません）
- 常駐方式は都度起動方式（`--resume`）に比べて、1 ターンあたり約 1.5 秒のオーバーヘッドを削減できます
- 通信経路は `sbx exec` の stdin/stdout だけで、ポートの公開、ネットワークポリシーの変更、ホストの認証情報の持ち込みは要りません
- 検証結果をもとにした設計は [design.md](design.md)、背景と要件は [requirements.md](requirements.md) を参照してください

## 環境

| 項目               | 値                 |
|--------------------|--------------------|
| ホスト Claude Code | 2.1.336            |
| sbx 内 Claude Code | 2.1.352            |
| sbx                | v0.56.0            |
| Node               | v26.14.0           |
| サンドボックス     | `sbx-claude-relay` |

- PoC は Node の型ストリップで `.ts` を直接実行します

サンドボックスはプロジェクトの `sbxenv.yaml` から以下のコマンドで作成します。PATH を明示すると `~/.sbxenv.yaml` は読まれません。

```sh
sbx env create .
```

サンドボックスの構成は以下のとおりです。

- `sbxenv.yaml` で `workspace: ${{ env.projectDir }}/workspace` を指定し、ホストで実行するコード（`src/`、`experiments/`）をサンドボックスから書き換えられないようにしました
- sbx 内の claude は `permissionMode=bypassPermissions` で動作します（sbx の既定です）
- `sbx env create .` で作り直したサンドボックスで、3 章（複数ターン）、4 章（PoC の start/send/stop）、7 章（Agent SDK の割り込みと canUseTool）の結果が変わらないことを再確認しました。ホストのユーザー設定（スキルなど）がマウントされていないことも確認しました
- モデルを指定しないと、実行ごとに `claude-sonnet-5-5` と `claude-opus-5-5` のどちらになるかが変わりました。安定させたい場合は `--model` で固定します

## 1. 既存機能の調査

公式ドキュメント（code.claude.com/docs）と CLI のヘルプで調査した結果です。「実測」と書いたもの以外は、ドキュメントの記載にもとづきます。

- Cross-session messaging：不可
    - 同一マシンではセッションごとの Unix ドメインソケット（`CLAUDE_CODE_MESSAGING_SOCKET`）で直接通信し、別マシンとは Remote Control 経由で通信します
    - 「コンテナ内のセッションとホストのセッションは互いに届かない」とドキュメントに明記されています
    - sbx は microVM でホストとカーネルが別なので、ソケットのあるディレクトリを共有しても Unix ドメインソケットはつながりません（普通のコンテナならバインドマウントで届く可能性がありますが、未検証です）
- Agent Teams：不可
    - 通信は `~/.claude/teams/{team}/inboxes/` のメールボックス JSON ファイルで行い、ソケットは使いません
    - teammate の spawn は in-process / tmux / iTerm2 から選べますが、spawn コマンドの差し替えは文書化されていません
- Subagents：不可（親プロセス内で実行されます）
- Background sessions（`--bg`）：不可（ホスト上の supervisor が子プロセスとして管理し、ローカル専用です）
- Remote Control：条件付きで可能性あり（未検証）
    - claude.ai 経由で中継され、別マシンのセッションとの cross-session messaging にも使えます
- stream-json：可能（実測、3 章）
    - `claude -p` の stdin/stdout を JSON Lines でやり取りします
- Agent SDK：可能（実測、7 章）
    - `spawnClaudeCodeProcess` で、VM やコンテナの中の claude を起動できます

補足は以下のとおりです。

- Remote Control には claude.ai のサブスクリプション認証が必要で、`ANTHROPIC_BASE_URL` を変更している環境では使えません。sbx 内でのサインインと中継への到達が必要になり、認証情報をサンドボックスに置くことになるため、今回は試していません
- Agent SDK の `spawnClaudeCodeProcess` は「VM・コンテナ・リモート環境で Claude Code を動かすため」と説明されています。`sbx exec -i` の子プロセスを返せば、今回の PoC と同じ構成を SDK の上で組めます（7 章で実測しました）
- Agent Teams は `-p` や SDK からの実行では teammate を生成しません

## 2. sbx exec の I/O 検証（実測）

スクリプトは `experiments/exec-echo.ts` と `experiments/exec-kill.sh` です。

- 標準入力はサンドボックス内のプロセスに転送されます。`-i` が必要で、`-t` を付けない非 TTY の状態で問題ありません
- stdout と stderr は分けて取得できます。`--no-progress` を付ければ、stdout に進捗表示は混ざりません
- stdin を開いたまま 1 行ずつ往復できます。往復の遅延は 1〜14ms で、行単位のバッファリングによる遅延は見られませんでした
- 10 秒のアイドル後も往復できました
- stdin を閉じると EOF がサンドボックス内に届き、プロセスは正常に終了します
- `sbx exec` 1 回の起動コストは 260〜680ms です（`sbx exec true` で計測しました）

`sbx exec` のクライアントを止めたときに、サンドボックス内のプロセスは以下のようになりました。

- stdin を読まないプロセス（`sleep`）
    - クライアントに SIGTERM / SIGKILL を送っても、34 秒以上残りました（PPID 0）
    - stdin を閉じても残ります（stdin を読まないためです）
- stdin を読むプロセス（`cat`）
    - クライアントに SIGKILL を送ると、EOF を受けて終了しました
- シグナルはサンドボックス内に伝わりません。伝わるのは stdin の EOF だけです
- claude は stdin を読むので、ホスト側のクライアントが止まっても EOF で終了します（ただし 3 章で述べる例外があります）
- 最初の試行で残った `sleep` は後で確認したときには消えていました。sbx 側で何らかの回収が行われた可能性がありますが、条件は特定できていません

## 3. Claude Code の常駐型対話の検証（実測）

スクリプトは `experiments/stream-turns.ts` です。

以下のコマンドで起動しました。

```sh
sbx exec -i --no-progress sbx-claude-relay claude -p \
  --input-format stream-json \
  --output-format stream-json \
  --verbose
```

入力は 1 行に 1 メッセージで、以下の形式です。

```json
{"type":"user","message":{"role":"user","content":"メッセージ"}}
```

4 ターンの識別子のシナリオを実行しました（Turn 3 と 4 の間に 300 秒のアイドルを入れています）。結果は以下のとおりです。

| Turn | answer                        | PID | session_id   | wall ms |
|------|-------------------------------|-----|--------------|---------|
| 1    | `k7Qm2xR9vT4p`                | 687 | 85fad1e5-... | 4938    |
| 2    | `k7Qm2xR9vT4p`                | 687 | 85fad1e5-... | 1129    |
| 3    | `p4Tv9Rx2mQ7k`                | 687 | 85fad1e5-... | 1389    |
| 4    | `k7Qm2xR9vT4p / p4Tv9Rx2mQ7k` | 687 | 85fad1e5-... | 1557    |

- Turn 1 で識別子を生成し、Turn 3 で逆順にしました。Turn 4 では最初の識別子と変更後の識別子を両方答えました
- すべてのターンでプロセス（PID）とセッション ID が同じで、会話コンテキストが維持されました
- 300 秒のアイドル後もプロンプトキャッシュが使われていました（Turn 4 で cache_read 41537 / cache_create 149）
- ターンの完了後もプロセスは終了せず、stdin を閉じると終了しました（exit code 0）
- アイドル中の claude プロセスの RSS は約 170MB です

### イベントの種類と判別方法

イベントの種類は以下のとおりです。

- `system` / `init`：ターンごとに出ます。`session_id`、`model`、`permissionMode`、ツール一覧などを含みます
- `system` / `thinking_tokens`：思考中の進捗です（opus のときに出ました）
- `assistant`：`message.content[]` に `text`（回答本文）と `tool_use`（ツール実行）が入ります
- `user`：`message.content[]` に `tool_result`（ツールの実行結果）が入ります
- `rate_limit_event`：レート制限の状態です
- `result`：ターンの完了です。`subtype`、`is_error`、`result`（最終回答）、`usage`、`duration_ms` などを含みます
- `control_response`：`control_request` への応答です

それぞれの情報は以下のように判別します。

- 回答本文：`result.result`（最終メッセージ）か、`assistant` の `text` を連結したもの
- ツール実行：`assistant` の `tool_use` と、それに続く `user` の `tool_result`
- エラー：`result.is_error` と `result.subtype`（`success` / `error_during_execution` など）
- ターンの完了：`type == "result"`

`total_cost_usd` と `duration_api_ms` はセッションの累計値です（`--resume` をまたいでも累計されます）。

### 停止と割り込みの挙動

スクリプトは `experiments/eof-behavior.ts` と `experiments/interrupt.ts` です。

- ターンの実行中に stdin を閉じても、割り込みにはなりません。実行中のツール（`sleep 45`）とターンを最後まで終えてから終了しました
- `control_request`（`{"type":"control_request","request_id":"<uuid>","request":{"subtype":"interrupt"}}`）を送ると、すぐに `control_response` が返り、ターンは `error_during_execution` で終了しました。その後も同じセッションで対話を続けられました
    - この生のプロトコルは公式には文書化されていません（Agent SDK の `interrupt()` が内部で使う形式です）
- `run_in_background` で起動したバックグラウンドタスク（`sleep 701`）があると、stdin の EOF 後も claude は終了しませんでした。タスクが終わった直後（約 700 秒後）に終了しました
    - 長時間動くバックグラウンドタスク（dev サーバーなど）があると、EOF だけではサブエージェントを止められません。`sbx exec` で明示的に kill する手段が必要です
- `nohup ... &` で起動したプロセスは PPID 1 の孤児になり、claude とは関係なく動き続けます

## 4. PoC の実装

`experiments/poc-daemon/` に TypeScript（外部依存なし）で実装しました。

- `experiments/poc-daemon/session.ts`：`sbx exec` の子プロセスの管理、JSON Lines のパース、ターンの直列化と完了の検知
- `experiments/poc-daemon/cli.ts`：REPL、常駐デーモン、デーモンのクライアント
- `experiments/poc-daemon/watch.ts`：イベントログを追跡して、サブエージェントの動きを人が読める形で表示する
- `experiments/poc-daemon/poc`：起動用のシェルスクリプト

コマンドの一覧は以下のとおりです。

```text
poc repl  [--sandbox NAME] [-- CLAUDE_ARGS...]
poc start NAME [--sandbox NAME] [--no-watch] [--tmux-target TARGET] [-- CLAUDE_ARGS...]
poc watch NAME
poc send  NAME [--json] [MESSAGE...]     # MESSAGE 省略時は stdin から読む
poc last  NAME [--json]
poc status NAME
poc stop  NAME
poc list
```

- デーモンは `$XDG_RUNTIME_DIR/sbx-agents-poc/`（0700）に Unix ドメインソケット（0600）を作ります。ホスト側だけで閉じており、サンドボックスからは見えません
- 受信したすべてのイベントを `<name>.events.jsonl` に記録します
- サブエージェントの出力は表示する前に制御文字を除去します（端末エスケープの注入対策です）。出力をコマンドとして実行することはありません
- `send` は、前のターンが終わるまで次のメッセージを送りません（デーモンの中で直列化します）

### サブエージェントの動きを tmux のペインで見る

- `poc start` は、tmux の中で実行したとき（または `--tmux-target` を指定したとき）に、`poc watch` を動かすペインを開きます
- `poc watch` はイベントログを追跡して、メインエージェントからの指示、ツールの実行と結果、回答、ターンの完了を表示します
    - 指示も表示できるように、claude を `--replay-user-messages` 付きで起動しています
- watch は表示専用で、サブエージェントのプロセスはデーモンが持ちます。ペインを閉じてもサブエージェントには影響せず、開き直すとログの先頭から表示し直します
- デーモンが止まると `poc watch` も終了し、ペインが閉じます
- サブエージェント由来の文字列は制御文字を除去してから表示します。色は watch 側で付けたものだけです
- 対話モードの TUI をペインで動かし、`tmux send-keys` / `capture-pane` で操作する方式は、ターン完了の判定やエスケープの扱いが難しいので採用しませんでした
- サブエージェントのプロセスが落ちると、デーモンも終了します

## 5. Claude Code 同士の対話の検証（実測）

ホスト側の Claude Code（メインエージェント）が、`poc start worker` で起動したデーモンに対して、別々の Bash ツール呼び出しから `poc send worker` を実行しました。

1. メインエージェントが「この PoC を MCP サーバーとして再設計する案」を依頼した
2. サブエージェントが設計案（MCP ツールの一覧、ライフサイクル、長時間のターン、セキュリティ）を回答した（約 20 秒）
3. メインエージェントが設計案を評価し、3 つの問題点を指摘した
    - stdio MCP サーバーのメモリに状態を持つと、ホスト側セッションの寿命に縛られる
    - 回答本文を全文返すと、メインエージェントのコンテキストを圧迫する
    - 2 章の実測結果（シグナルは伝わらず、EOF だけが伝わる）を共有し、孤児対策が要るかを問うた
4. サブエージェントが前の回答を踏まえて再検討した（約 28 秒）
    - 独立したデーモンと薄い MCP クライアントの構成を推す
    - 返却は既定で切り詰め、全文はページングかファイルで渡す
    - 停止は EOF を一次手段とし、確実に kill するためにプロセスグループ ID を記録するラッパーを置く
    - 追加の検証事項として「ターン中の EOF の挙動」と「バックグラウンドの子孫プロセス」を挙げた。3 章の検証はこの提案を受けて実施した
5. メインエージェントが結論をまとめた（[design.md](design.md) の方針のもとになった。独立デーモンの構成は採用していない）

同じ session_id のまま、人間の仲介なしで複数ターンの議論ができました。

### 重複送信の問題

デーモンのログを見ると、最初の依頼が 40 秒の間隔で 2 回（733 文字と 550 文字で、内容はほぼ同じ）届いていました。メインエージェントが受け取ったのは 2 回目の結果です。フックによる書き換えは無く、原因は特定できていません（ツール呼び出しの再実行などが考えられます）。

- デーモンは 2 つの送信を直列化し、それぞれの接続に対応する結果を返していました
- ただし、サブエージェントの会話には同じ依頼が 2 回積まれました
- 本実装ではリクエスト ID（冪等キー）で重複送信を検知する仕組みが必要です

## 6. オーバーヘッドの比較（実測）

スクリプトは `experiments/bench.ts` です。モデルは `claude-sonnet-5-5` に固定し、ツールを使わない短い質問を 5 ターン実行しました。

- A（都度起動）：`sbx exec sbx-claude-relay claude -p --model ... --output-format json [--resume <id>] "..."`
- B（常駐）：stream-json で 1 つのプロセスに 5 ターンを送信

overhead は wall − `duration_ms` で、claude がターンの処理にかけた時間の外側にかかった時間です。

| mode | turn | wall ms | duration_ms | overhead ms | ttft ms | cache_read | cache_create |
|------|------|---------|-------------|-------------|---------|------------|--------------|
| A    | 1    | 3190    | 1445        | 1745        | 1408    | 14371      | 21386        |
| A    | 2    | 2933    | 1373        | 1560        | 1318    | 35756      | 19           |
| A    | 3    | 2903    | 1387        | 1516        | 1370    | 35775      | 19           |
| A    | 4    | 2900    | 1334        | 1566        | 1310    | 35794      | 19           |
| A    | 5    | 2904    | 1404        | 1500        | 1393    | 35813      | 19           |
| B    | 1    | 1993    | 1343        | 650         | 1298    | 14373      | 21393        |
| B    | 2    | 943     | 914         | 29          | 892     | 35765      | 4267         |
| B    | 3    | 650     | 630         | 20          | 610     | 40031      | 1376         |
| B    | 4    | 778     | 754         | 24          | 732     | 41406      | 19           |
| B    | 5    | 832     | 812         | 20          | 788     | 41425      | 19           |

- 都度起動では毎ターン約 1.5 秒のオーバーヘッドがかかります。内訳は `sbx exec` の起動（0.26〜0.68 秒）と、claude の起動とセッションの読み込み（約 1 秒）です
- 常駐方式の 2 ターン目以降のオーバーヘッドは 20〜30ms です
- 都度起動の ttft は常駐より 0.5 秒前後長くなりました。起動直後のリクエストの準備にかかるコストと思われます
- プロンプトキャッシュはどちらの方式でも使われており、トークン使用量に大きな差はありません
- 常駐方式では 2〜3 ターン目に cache_create が出ました。常駐プロセスで会話の前置き部分が変わったためと思われます（詳細は未調査です）
- アイドル時のコストは常駐方式の claude プロセスの RSS 約 170MB です。CPU はほぼ使いません
- MCP サーバー（sbx 内の claude に設定されたもの）は、都度起動では毎回初期化され、常駐方式では 1 回だけ初期化されます。今回のサンドボックスには MCP サーバーが無いため、計測していません

## 7. Agent SDK による駆動の検証（実測）

スクリプトは `experiments/sdk/spawn-sbx.ts` です。`@anthropic-ai/claude-agent-sdk` 0.3.353 を使用しました。

`spawnClaudeCodeProcess` で、SDK が要求した起動を以下のように `sbx exec -i` に置き換えました。

```ts
spawnClaudeCodeProcess: (opts) =>
  spawn("sbx", ["exec", "-i", "--no-progress", sandbox, "claude", ...opts.args], {
    stdio: ["pipe", "pipe", "pipe"],
    signal: opts.signal,
  }),
```

- SDK が渡してきた `command` はホスト側に同梱されたバイナリのパスで、これは使わずにサンドボックス内の `claude` を起動しました
- `args` は `--output-format stream-json --verbose --input-format stream-json --model=... --permission-prompt-tool=stdio --permission-mode=default` で、ホスト固有のパスは含まれていませんでした
- `env` にはホストの環境変数（137 個）が入ってきます。サンドボックスに渡すと認証情報などが漏れるので、渡していません
- `cwd` は指定されていませんでした。サンドボックス内では `sbx exec` の既定の作業ディレクトリ（workspace）で動きます

結果は以下のとおりです。

- 多ターンのコンテキスト維持：ストリーミング入力（`AsyncIterable<SDKUserMessage>`）で 5 ターンを送り、同じ session_id のまま最初の識別子を答えられました
- 割り込み：Bash で `sleep 60` を実行している最中に `q.interrupt()` を呼ぶと、すぐに `{"still_queued":[]}` が返り、ターンは `error_during_execution` で終了しました。サンドボックス内の `sleep` も止まり、その後もセッションを続けられました
- 権限の判断：`permissionMode: "default"` と `canUseTool` を指定すると、サブエージェントが `Write` ツールを実行する前にホスト側のコールバックが呼ばれました。`deny` を返すと書き込みは行われず、サブエージェントは「ホスト側で許可されていない」と報告しました
    - `echo` のような読み取り専用の Bash は claude 側の判断で自動的に許可され、コールバックは呼ばれませんでした
    - 権限の問い合わせは `--permission-prompt-tool=stdio` によって stdin/stdout 経由で届くため、`sbx exec` の境界を越えても動作します
- SDK 0.3.353 とサンドボックス内の CLI 2.1.352 の組み合わせで、問題は起きませんでした。ただし、バージョンのずれは今後も起こりえます
- `q.close()` のあと、サンドボックス内に claude のプロセスは残りませんでした

対応言語についてドキュメントで調べた結果は以下のとおりです。

- Agent SDK の公式版は TypeScript と Python だけです。それ以外の言語からは CLI を `-p` 付きのサブプロセスとして起動するよう案内されています
- stream-json での送受信と `--resume` は文書化された使い方で、どの言語からでも扱えます（3 章と 6 章で実測しました）
- 割り込み（`control_request` の `interrupt`）と権限の問い合わせ（`--permission-prompt-tool=stdio` で流れてくる問い合わせと、その応答）は文書化されていません。SDK を使わずに実装すると、CLI の更新で動かなくなるおそれがあります

## 8. セキュリティ上の考察

- 通信経路は `sbx exec` の stdin/stdout だけです。ポートの公開やネットワークポリシーの変更はしていません
- ホスト側の Unix ソケットは `$XDG_RUNTIME_DIR` の下に 0600 で作成し、サンドボックスにはマウントしていません。サンドボックスからホストを呼び返す経路はありません
- ホストの認証情報とセッション履歴はサンドボックスに渡していません（sbx 内の claude は sbx 標準の認証を使います）
- サブエージェントの出力は制御文字を除去して表示するだけで、シェルコマンドとして実行しません
- ワークスペースを `workspace/` サブディレクトリに限定し、ホストで実行する PoC のコードをサブエージェントが改ざんできないようにしました

注意点は以下のとおりです。

- sbx 内の claude は `bypassPermissions` で動き、隔離は sbx 側に任せています。Agent SDK の `canUseTool` を使えば、ホスト側で許可を判断する運用にもできます（7 章）
- Agent SDK の hooks や in-process の MCP ツールはホスト上で動きます。サブエージェントから呼べるようにするとサンドボックスからホストを呼び返す経路になるので、使う場合は中身を絞ります
- メインエージェントはサブエージェントの回答を読んで判断するため、回答に含まれる指示によるプロンプトインジェクションのリスクがあります。本実装ではデータであることを明示する区切りなどが必要です

## 9. Claude Code の MCP ツール呼び出しの制約（ドキュメント調査）

MCP サーバーとして実装する前に、公式ドキュメント（code.claude.com/docs の `mcp` と `sub-agents`）で確認しました。

- 呼び出し全体の上限は `MCP_TOOL_TIMEOUT` で、未設定なら約 28 時間です。サーバーごとの `timeout` を指定すると、そちらが優先されます
    - サーバーごとの `timeout` は、進捗通知が来ていても呼び出し全体の上限になります
- 応答も進捗もない呼び出しは `CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT` で打ち切られます。既定は stdio のサーバーで 30 分、HTTP などで 5 分です
- 進捗通知で上限が延びるかどうかは、明記されていません
- Esc やタイムアウトで呼び出しが終わったときにサーバーへキャンセルが通知されるかどうかは、通常のツール呼び出しについては明記されていません（MCP タスクについてだけ記載があります）
- 組み込みのサブエージェントはメインの会話で使える MCP ツールを引き継ぎます（`tools` や `disallowedTools` で絞れます）

## 10. 本実装の動作確認（実測）

スクリプトは `tests/smoke.ts` です。[design.md](design.md) の設計で実装した MCP サーバー（`src/`）に MCP クライアントとして接続し、各ツールを呼び出しました。以下はすべて成功しました。

- `send` の待ち時間内にターンが終わる場合は、結果が返ります
- 終わらない場合は `running` が返り、`wait` で結果を取りに行けます
- 同じ `client_message_id` で送り直すと、同じターンが返ります（二重には届きません）
- `interrupt` で `sleep 90` を中断できました（約 10 秒で `error_during_execution`）
- `SBX_RELAY_DENY_TOOLS=Write` で Write を拒否できました
    - `disallowedTools` にも渡すと、`system/init` のツールの一覧から Write が消え、claude は `--disallowedTools=Write` で起動しました。サブエージェントは「Write ツールは使えるツールに含まれていない」と答え、Write を使いませんでした
- ホスト側のファイルは `$XDG_RUNTIME_DIR/sbx-claude-relay/<サンドボックス名>/` に作られました
- `stop` の後に `resume_last` で再開しても、文脈が残っていました。再開後の session_id は元と同じでした
- MCP サーバーを SIGKILL すると、サンドボックスに claude が残ります。次の `start` はそれを止めてから起動しました
- watch ペインが開き、`stop` の後に自動で閉じました
    - `SBX_RELAY_WATCH_SPLIT_ARGS="-v -l 10"` で、ペインは Claude Code のペインの下に開きました。高さは 10 行ではなく均等な大きさになりました。tmux の `after-split-window` フック（`select-layout -E`）が分割後に大きさをそろえ直すためで、`tmux split-window -l 10` を直接実行しても同じでした

## 11. サンドボックス名の導出（実測）

スクリプトは `experiments/derive-name.sh` です。`sbxenv.yaml` に `name` が無いときに `sbx env create` が付ける名前を、`sbx env plan` で確かめました（サンドボックスは作っていません）。MCP サーバーがサンドボックス名を自動で決めるときは、この規則に合わせています。

| ディレクトリ名 | サンドボックス名    |
|----------------|---------------------|
| `My_Repo.v2`   | `claude-my-repo.v2` |
| `A B@c+d`      | `claude-a-b-c-d`    |
| `..x--y__`     | `claude-x--y`       |
| `-lead.`       | `claude-lead`       |
| `ほげ`         | （エラー）          |

- 名前は `<agent>-<ディレクトリ名>` です
- ディレクトリ名は小文字にし、英数字と `.` `-` 以外の文字は 1 文字ずつ `-` に置き換えます。連続した `-` はまとめません
- 先頭と末尾の `.` と `-` は取り除きます。何も残らなければエラーになります
- `sbxenv.yaml` を使わない `sbx create claude .` の既定の名前は、ヘルプに記載が無く、確かめていません

## 12. サブエージェントの作業ディレクトリ（実測）

スクリプトは `experiments/workdir.sh` です。このリポジトリのサンドボックス（ワークスペースは `workspace/`）で、`sbx exec` の作業ディレクトリと、別のディレクトリで `claude --resume` したときの動きを確かめました。claude は `claude-haiku-5-5` で動かしました。

- `sbx exec` の既定の作業ディレクトリは、ワークスペースです。ワークスペースは、サンドボックスの中でもホストと同じ絶対パス（`<repo>/workspace`）にマウントされていました
- `sbx exec -w <workspace>/workdir-test` で、作業ディレクトリをサブディレクトリにできました
- 存在しないディレクトリを `-w` に指定すると、``chdir to `...`: No such file or directory`` を stderr に出して、終了コード 127 で終わりました
    - Agent SDK の `spawnClaudeCodeProcess` で同じことをすると、SDK のエラーは `Claude Code process exited with code 127` だけで、chdir のメッセージは `stderr` のコールバックに届きませんでした
- `--resume` は、会話を始めたディレクトリと違うディレクトリでも同じ会話を再開できました。ワークスペースの直下で始めた会話をサブディレクトリで再開した場合も、その逆も、覚えさせた合言葉を答えました
    - 試したのは、ワークスペースの直下とそのサブディレクトリの組み合わせだけです

## 13. 1 ファイルにまとめた MCP サーバー（実測）

スクリプトは `experiments/bundle.sh` です。`npm run bundle`（esbuild）で依存ごと 1 ファイルにまとめた `dist/sbx-claude-relay.js` を、ほかのファイルが無いディレクトリに写して動かしました。

- 大きさは約 2.9 MB でした。`bun build --compile` でランタイムごと 1 つの実行ファイルにすると 100 MB を超えたので、Node が入っている前提の 1 ファイルにしました
- Node 26 と Node 24 で、`initialize`、`tools/list`、`status` が返りました。`serverInfo.version` には `--define` で埋め込んだ `package.json` のバージョンが入りました
- 依存の CommonJS が `require` を使うことによる「Dynamic require of ... is not supported」のエラーは出ませんでした。`createRequire` のバナーは付けていません
- `watch` のサブコマンドは、イベントログが無いときも待ち続け、引数が足りないときは usage を出して終了コード 2 で終わりました
- tmux の中で `SMOKE_WATCH=1 node tests/smoke.ts dist/sbx-claude-relay.js` を実行し、サブエージェントの起動、送受信、中断、再開、watch のペインまで、すべて通りました。Agent SDK が `claude` の起動を `spawnClaudeCodeProcess` に任せるので、SDK に同梱された CLI のファイルが無くても動きます
    - Node 22 では試していません

## 14. clone モードのサンドボックス（実測）

検証日：2026-12-31

`workspace.clone: true`（`sbx create --clone` と同じ）で作ったサンドボックスでも使えるかを確かめました。スクリプトは `tests/smoke.ts` と `experiments/clone-mode.ts` です。検証専用のリポジトリを clone 元にし、そのルートを `workspace.path` に指定しました。

- 環境：sbx v0.57.0、sbx 内 Claude Code 2.1.358、モデルは `claude-sonnet-5-5`

### clone モードの基本動作

- クローンは、サンドボックスの中でも**ホストと同じ絶対パス**に置かれました。`sbx exec` の既定の作業ディレクトリもここで、`-w` にホストのパスをそのまま渡せました
- clone 元は `/run/sandbox/source` に読み取り専用でマウントされ、書き込みは `Read-only file system` で失敗しました
- クローンに入るのはコミット済みの内容だけでした。未コミットの変更、未追跡のファイル、ignore されたファイルは入りません。ただし `/run/sandbox/source` からはどれも読めました
- サンドボックスの作成後にホストで足したコミット、ディレクトリ、worktree は、クローンには現れませんでした。ホストの worktree のパスを `-w` に渡すと、終了コード 127 で失敗しました
    - 今回の clone 元にはリモートが無く、クローンの `origin` は `/run/sandbox/source` でした。クローンの中で `git fetch origin` をすると、ホストで足したコミットを取り込めました。clone 元にリモートがある場合は確かめていません
- クローンの中で作った worktree は `-w` に使えました
- クローンのコミットの作者名は `agent` でした
- ホストのリポジトリには `sandbox-<サンドボックス名>` の git remote が追加され、`git fetch` でクローンのコミットを受け取れました
    - `sbx stop` をすると remote は外れ、次の起動で戻ります。取得したコミットは `refs/sandboxes/<サンドボックス名>/` にも残りました

### sbx-claude-relay の結果

`src/` を変えずに、すべて成功しました。

- `tests/smoke.ts` の全項目が通りました（`SMOKE_WORKSPACE` に clone 元のパスを指定）。`cwd` の指定、中断、`resume_last`、MCP サーバーを SIGKILL した後の掃除を含みます
- サブエージェントにコミットさせ、ホストで `git fetch` して受け取れました。ホストの作業ツリーは変わりませんでした
- `stop` のあと `sbx stop` でサンドボックスを止めても、`resume_last` で会話を再開でき、クローンのファイルも残っていました

### わかったこと

- `cwd` にはホストのパスを渡せますが、指すのはホストのディレクトリではなくクローンです。クローンに無いディレクトリ（ホストで後から作った worktree など）は `cannot use cwd` のエラーになります
- サブエージェントの変更はホストの作業ツリーに現れません。コミットさせて `git fetch sandbox-<サンドボックス名>` で受け取る必要があります
- リポジトリのサブディレクトリを `workspace` に指定した場合（このリポジトリの `sbxenv.yaml` の形）の clone モードは、確かめていません

## 15. MCP サーバーからのスキル配布（実測）

2026-12-31、Claude Code 2.1.358、`@modelcontextprotocol/server` 2.6.0、Node 26 で確認しました。

- バンドルした 1 ファイルを `--mcp-config` で登録し、対話モードの Claude Code（tmux の中、手動の権限モード）を起動すると、サーバーからスキルが 1 つ見つかりました（デバッグログの `Found 1 skill via skills/list`、`protocolEra` は `modern`）
- `/sbx-claude-relay:sbx-claude-relay` でスキルを呼び出せました。続けて `status`、`start`、`send`、`stop` を呼び、サブエージェントの答えが返りました
- `tests/startup.ts` で、src とバンドルの両方について次を確かめています
    - 2026-07-28 のクライアントから見えるスキルの本文が、`SKILL.md` と一致する
    - `--no-skills` では拡張を宣言しない。ツールは使える
    - 古いプロトコルのクライアントからも、ツールの一覧と呼び出しができる
    - 受信バッファの上限（10 MiB）を超えるデータで SDK が接続を閉じると、プロセスが終わる。`onclose` の処理が無いと、stdin が開いている間は残り続けた
