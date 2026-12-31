# sbx-claude-relay

[English](README.md) | 日本語

Docker Sandboxes（`sbx`）の中で動く Claude Code を、ホスト側の Claude Code から常駐型のサブエージェントとして使うための stdio MCP サーバーです。

ホスト側の Claude Code（メインエージェント）は、MCP ツールを呼ぶだけでサンドボックス内の Claude Code（サブエージェント）に作業を任せられます。サブエージェントは会話の文脈を保ったまま待機するので、追加の指示、質問、レビュー、議論など、複数ターンのやり取りができます。

## 仕組み

```text
Host
  Claude Code (Main Agent)
      |
      | MCP (stdio)
      v
  sbx-claude-relay (MCP server, Node + Claude Agent SDK)
      |
      | sbx exec -i ... claude -p --input-format stream-json --output-format stream-json
      | (stdin / stdout only)
      v
  Docker Sandbox (sbx)
    Claude Code (Sub Agent, persistent process)
```

- ホスト側の Claude Code が、この MCP サーバーを子プロセスとして起動します
- MCP サーバーは、Claude Agent SDK を使ってサブエージェントを動かします。SDK が claude を起動する処理を `spawnClaudeCodeProcess` で差し替え、`sbx exec -i` の先でサンドボックス内の claude を起動します
- サブエージェントの claude は stream-json モードで常駐し、1 つのプロセスのまま複数のターンを処理します
- ホストとサンドボックスの間の通信は、`sbx exec` の stdin/stdout だけです

## セキュリティ

sbx による隔離を保つことを優先しています。

- ホストとサンドボックスの通信は `sbx exec` の stdin/stdout だけです。ポートの公開や、sbx のネットワーク制限の緩和はしていません
- サンドボックスからホストのコマンドを呼び返す経路はありません。Agent SDK の hooks や in-process の MCP ツールはホスト上で動くので、使っていません
- ホストの環境変数、認証情報、`~/.claude/` は、サンドボックスに渡しません。サンドボックス内の claude は sbx 標準の認証を使います
- サンドボックスにマウントしたディレクトリは、サブエージェントが書き換えられます。マウント先にホストで実行されるものがあるときの注意は「サンドボックスの作成」を参照してください
- サブエージェントの出力は信頼できないデータとして扱います
    - MCP の応答では `untrusted_sub_agent_output` に入れて返し、MCP ツールの説明にもそう書いています
    - ホストのコマンドとして実行することはありません
    - watch のペインでは、制御文字を取り除いてから表示します
- サブエージェントのツール実行は、MCP サーバーの `canUseTool` で判断します。既定ではすべて許可し（隔離は sbx に任せています）、`SBX_RELAY_DENY_TOOLS` に指定したツールだけを拒否します
    - 指定したツールは、サブエージェントのツールの一覧からも外します
    - ツールを拒否しても、`Bash` など別のツールで同じことはできます。書き込みを確実に防ぐには、sbx のマウントの設定を使います
- メインエージェントはサブエージェントの回答を読んで判断します。回答に含まれる指示によるプロンプトインジェクションのリスクは残ります

## インストール

Node.js 22.18 以降が必要です。[mise](https://mise.jdx.dev/) を使うと、GitHub のリリースからインストールできます。

```sh
mise use -g github:ngyuki/sbx-claude-relay
```

手動でインストールするときは、[リリースのページ](https://github.com/ngyuki/sbx-claude-relay/releases)から `sbx-claude-relay-<タグ>.tar.gz` をダウンロードして展開し、中の `sbx-claude-relay` を `PATH` の通ったディレクトリに置きます。

```sh
tar -xzf sbx-claude-relay-v0.0.1.tar.gz -C ~/.local/bin sbx-claude-relay
```

どちらの方法でも `sbx-claude-relay` コマンドが入ります。1 ファイルの JavaScript で、`PATH` にある `node` で動きます。このファイルには、Anthropic の Claude Agent SDK を含む依存パッケージが入っています。依存のコードにはそれぞれのライセンスが適用され、そのライセンス文はアーカイブの `THIRD_PARTY_LICENSES` に入っています。

## サンドボックスの作成

サブエージェントを動かしたいリポジトリに `sbxenv.yaml` を置き、そのリポジトリのルートで以下のコマンドを実行します。

```sh
sbx env create
```

`sbxenv.yaml` の例は以下のとおりです。

```yaml
schemaVersion: "1"
agent: claude
workspace: ${{ env.projectDir }}
additionalWorkspaces:
  # ホストで実行されるものは、読み取り専用で重ねてマウントする
  - path: ${{ env.projectDir }}/.mcp.json
    readOnly: true
  - path: ${{ env.projectDir }}/.claude
    readOnly: true
  - path: ${{ env.projectDir }}/.git/hooks
    readOnly: true
```

- サンドボックス内の claude には、初回にログインしておきます

`sbxenv.yaml` を書くときは、以下の点に注意します。

- `agent: claude` を指定します。サブエージェントは、サンドボックスの中の `claude` コマンドで起動します
- `name` は省いてかまいません。省くと、サンドボックス名は `<agent>-<ディレクトリ名>`（例：`claude-myrepo`）になります。MCP サーバーは、同じ規則でサンドボックス名を決めます（「登録」を参照）
- マウントしたディレクトリは、サブエージェントが書き換えられます。ホストで実行されるもの（sbx-claude-relay 本体、`.mcp.json`、`.claude/`、git の hooks、npm scripts など）がマウント先にあると、サブエージェントの変更がホストで実行されるおそれがあります
    - sbx-claude-relay 本体は、必ずマウント先の外に置きます。MCP サーバーとしてホストで直接実行されるためです。mise で入れれば、mise のインストール先に置かれます
    - リポジトリ全体をマウントすると、`.mcp.json`、`.claude/`、git の hooks、npm scripts もサブエージェントが書き換えられます。上の例のように `additionalWorkspaces` に `readOnly: true` で重ねてマウントするか、ホストで使う前に変更を確認します。書き換えが必要なディレクトリだけを書き込み可能でマウントする方法もあります
    - `additionalWorkspaces` に書くパスは、ホストに存在している必要があります。リポジトリに無いものは例から外します
    - サブエージェントに読ませるだけでよいディレクトリは、`additionalWorkspaces` に `readOnly: true` を付けてマウントします

### clone モード

`workspace` を以下のように書くと（`sbx env create --clone` でも同じです）、サブエージェントはホストのファイルではなく、サンドボックスの中の専用のクローンで作業します。

```yaml
workspace:
  path: ${{ env.projectDir }}
  clone: true
```

- クローンはホストと同じパスに置かれるので、`start` の `cwd` にはホストのパスを渡せます
- クローンに入るのは、サンドボックスを作ったときにコミット済みの内容だけです。未コミットの変更や、ホストで後から作った worktree は入りません
- サブエージェントの変更は、ホストの作業ツリーには現れません。コミットさせてから、ホストで `git fetch sandbox-<サンドボックス名>` を実行して受け取ります。取り込む前に変更を確認します
- ホストのリポジトリは、`/run/sandbox/source` に読み取り専用でマウントされます。未追跡のファイルや `.gitignore` に書いたファイル（`.env` など）も、サブエージェントから読めます
- クローンの中に重なるパスは `additionalWorkspaces` に指定できません
- リポジトリのルート以外を `path` に指定したときの動作は確かめていません

## 登録

サブエージェントを使いたいリポジトリの `.mcp.json` に、MCP サーバーを登録します。

```json
{
  "mcpServers": {
    "sbx-claude-relay": {
      "type": "stdio",
      "command": "sbx-claude-relay",
      "env": {
        "SBX_RELAY_SANDBOX": "example-project"
      }
    }
  }
}
```

- Claude Code が `PATH` から `sbx-claude-relay` コマンドを見つけられる必要があります。mise で入れたときは、mise を有効にしたシェルから Claude Code を起動するか、mise の shims のディレクトリを `PATH` に入れます
- 例では、対象のサンドボックス名を `SBX_RELAY_SANDBOX` で指定しています。`SBX_RELAY_SANDBOX` が未設定か空なら、Claude Code を起動したディレクトリ（環境変数 `CLAUDE_PROJECT_DIR` が空でなければそのディレクトリ）の `sbxenv.yaml` の `name` を使います。`name` や `sbxenv.yaml` が無いときは、`sbx env create` と同じ規則で `<agent>-<ディレクトリ名>` にします
    - `sbx env create --name` で名前を変えたときや、`name` に式（`${{ ... }}`）を使っているときは、`SBX_RELAY_SANDBOX` で指定します
    - 決まった名前は、`status` MCP ツールの `sandbox` と `sandbox_source` で確認できます

設定は環境変数で変えられます。未設定か空の値のときは、既定値を使います。

| 環境変数                     | 既定値              | 説明                                                                           |
|------------------------------|---------------------|--------------------------------------------------------------------------------|
| `SBX_RELAY_SANDBOX`          | （自動）            | 対象のサンドボックス名                                                         |
| `SBX_RELAY_MODEL`            | `claude-sonnet-5-5` | サブエージェントの既定のモデル                                                 |
| `SBX_RELAY_DENY_TOOLS`       | （なし）            | サブエージェントに使わせないツール名（カンマ区切り。例：`WebFetch,WebSearch`） |
| `SBX_RELAY_MAX_WAIT_SECONDS` | `600`               | `send` と `wait` で待つ時間の上限（秒）                                        |
| `SBX_RELAY_WATCH_SPLIT_ARGS` | `-d -v -l 30% -b`   | watch のペインを開く `tmux split-window` のオプション（例：`-d -h -l 40%`）    |

コマンドライン引数もあります。

| 引数          | 説明                                                  |
|---------------|-------------------------------------------------------|
| `--no-skills` | MCP サーバーから[スキル](#スキル)を配らないようにする |
| `--version`   | バージョンを表示して終わる                            |

## スキル

メインエージェントが MCP ツールを正しく使えるように、スキル（`skills/sbx-claude-relay/SKILL.md`）を用意しています。待ち方、結果の扱い、エラーのときの対応などを書いています。

スキルは MCP サーバーが配るので、別にインストールする必要はありません。Claude Code では `/sbx-claude-relay:sbx-claude-relay` として見えます（コロンの前は、登録したサーバーの名前です）。

- Claude Code v2.1.331 以降が必要です
- `claude -p`、Agent SDK、`ANTHROPIC_BASE_URL` を変えた環境では使えません。Team と Enterprise のプランでは、既定で無効になっています
- 権限モードによっては、Claude がスキルを読み込むときに確認が出ます
- 無効にするときは、引数に `--no-skills` を付けます（`"args": ["--no-skills"]`）

MCP のスキルを使えない環境では、`npx skills` または `gh skill` でインストールします。Claude Code でこの方法も使うと同じスキルが 2 つ見えるので、`--no-skills` を付けてください。

```sh
npx skills add ngyuki/sbx-claude-relay -g
# or
gh skill install ngyuki/sbx-claude-relay --all --scope user --agent claude-code
```

## MCP ツール

| MCP ツール  | 説明                                                                                                                        |
|-------------|-----------------------------------------------------------------------------------------------------------------------------|
| `start`     | サブエージェントを起動します。`cwd` で作業ディレクトリを指定し、`resume_session_id` か `resume_last` で前の会話を再開します |
| `send`      | メッセージを送り、最大 `wait_seconds` 秒だけ結果を待ちます                                                                  |
| `wait`      | ターンの完了を最大 `wait_seconds` 秒だけ待ち、結果を返します                                                                |
| `interrupt` | 実行中のターンを中断します。`clear_queue` で待ち行列も取り消します                                                          |
| `status`    | サブエージェントの状態を返します                                                                                            |
| `stop`      | サブエージェントを止めます                                                                                                  |
| `watch`     | サブエージェントの動きを表示する tmux ペインを開きます                                                                      |

- MCP の呼び出しがキャンセルされても、サブエージェントのターンは止まりません。止めるときは `interrupt` を使います

## watch のペイン

tmux の中で Claude Code を動かしていれば、`start` のときに、サブエージェントの動きを表示する watch のペインが自動で開きます。ペインを閉じても、サブエージェントには影響しません。閉じたペインは `watch` MCP ツールで開き直せます。ペインの開き方は `SBX_RELAY_WATCH_SPLIT_ARGS` で変えられます。

## 後片付けと再開

- ホスト側のセッションが終わる（MCP サーバーの stdin が閉じる）と、サブエージェントも止めます
- MCP サーバーが強制終了した場合は、次に `start` したときに、サンドボックス内に残った claude を止めてから起動します
- 同じサブエージェントを別の Claude Code のセッションが使っている間は、`start` はエラーになります
- 最後の session_id はサンドボックスごとに `$XDG_RUNTIME_DIR/sbx-claude-relay/<サンドボックス名>/` に保存し、`start` の `resume_last` で使います。`XDG_RUNTIME_DIR` が未設定か空のときは、`$XDG_RUNTIME_DIR/sbx-claude-relay/` の代わりに OS の一時ディレクトリ（通常は `/tmp`）の `sbx-claude-relay-<UID>/` を使います

## 標準機能では実現できない理由

Claude Code には、セッション同士やエージェント同士を連携させる機能がいくつかあります。ただし、どれもホストとファイルシステムを共有していることが前提で、microVM の中で動く sbx 内の Claude Code とは連携できません。

| 機能                          | 実現できない理由                                                                                                            |
|-------------------------------|-----------------------------------------------------------------------------------------------------------------------------|
| Cross-session messaging       | ホストの Unix ドメインソケットで通信します。sbx は microVM でカーネルが別なので、ソケットはサンドボックスの中から届きません |
| Agent Teams                   | ホストの `~/.claude/teams/` にあるファイルで通信します。teammate の起動方法も差し替えられません                             |
| Subagents                     | 親の Claude Code のプロセスの中で動きます                                                                                   |
| Background sessions（`--bg`） | ホスト上のプロセスが子プロセスとして管理する、ローカル専用の機能です                                                        |
| Remote Control                | claude.ai 経由で中継できますが、サンドボックス内でのサインインが必要で、認証情報を中に置くことになります                    |

そこで、`sbx exec -i` で claude を stream-json モードで起動し、その stdin/stdout をホスト側から読み書きする方式にしています。

## この方式を選んだ理由

- **常駐させる**：指示のたびに `claude -p --resume` で起動し直すと、1 ターンあたり約 1.5 秒余計にかかります。常駐させれば 20〜30ms で済みます
- **MCP サーバーにする**：プロセスの保持、ターンの順番の管理、結果の受け渡しを MCP サーバーが受け持つので、メインエージェントは MCP ツールを呼ぶだけで済みます。独立したデーモンは置かず、ホスト側のセッションが終わればサブエージェントも止まります
- **Agent SDK を使う**：実行中のターンの割り込みと、サブエージェントのツール実行の許可・拒否を、SDK の公式の API で扱えます。この 2 つは CLI のプロトコルとしては文書化されていません

検討して採用しなかった案（独立デーモン、Bash のバックグラウンド実行、tmux の操作、Go での実装など）とその理由は、[notes/design.md](notes/design.md) にまとめています。

## 制約

- Claude Code 専用です。Codex などほかのエージェントには対応していません
- サブエージェントは、それを起動したホスト側のセッション専用です。複数のホスト側セッションで 1 つのサブエージェントを共有することはできません
- ホスト側のセッションが終わると、サブエージェントも止まります。続きは `start` の `resume_last`（または `resume_session_id`）で、会話履歴から再開します
    - 会話履歴はサンドボックスの中に残ります。サンドボックスを作り直すと再開できません
- メッセージは 1 ターンずつ順番に処理します。実行中に送ったメッセージは待ち行列に入ります
- `send` と `wait` が 1 回の呼び出しで待つのは最大 `SBX_RELAY_MAX_WAIT_SECONDS` 秒（既定 600 秒）です。それより長いターンは、`wait` を繰り返して結果を取りに行きます
- Agent SDK のバージョンと、サンドボックス内の Claude Code のバージョンがずれると、動かなくなるおそれがあります

## 開発

このリポジトリにも `sbxenv.yaml`（サンドボックス名 `sbx-claude-relay`、`workspace/` だけをマウント）と `.mcp.json` があります。リポジトリのルートで `npm install` と `sbx env create` を実行すれば、このディレクトリで Claude Code から使えます。

開発中は `src/*.ts` を Node の型ストリップで直接実行します（`.mcp.json` も入口の `src/main.ts` を指しています）。

`npm run bundle` は、依存も含めて 1 ファイル（`dist/sbx-claude-relay.js`）にまとめます。Node があれば、このファイルだけで動きます。

### テスト

`tests/startup.ts` は、サンドボックスと API を使わずに、MCP サーバーが起動して応答するかを確認します。GitHub Actions でもブランチへのプッシュのたびに実行します。

```sh
node tests/startup.ts                            # src/main.ts
node tests/startup.ts dist/sbx-claude-relay.js   # バンドルしたファイル
```

`tests/smoke.ts` は、実際にサンドボックス内の Claude Code を動かして、各 MCP ツールを確認します。API の利用料がかかります。sbx が要るので GitHub Actions では動かせず、手元で実行します。

```sh
node tests/smoke.ts
SMOKE_WATCH=1 node tests/smoke.ts   # tmux の中で watch ペインも確認する
```

### リリース

`package.json` の `version` を上げてコミットし、同じバージョンのタグ（例：`v0.0.2`）をプッシュすると、GitHub Actions が `sbx-claude-relay-<タグ>.tar.gz` をリリースに添付します。アーカイブには、バンドルしたファイル（`sbx-claude-relay` コマンド）、`LICENSE`、`THIRD_PARTY_LICENSES` が入ります。タグと `version` が違うときは失敗します。
