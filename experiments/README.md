# 検証用スクリプト

[notes/verification.md](../notes/verification.md) の各章の根拠になった検証スクリプト。再検証するときに使う。

- どのスクリプトも、第 1 引数などでサンドボックス名を指定できる（既定は `sbx-claude-relay`）
- サンドボックスは、リポジトリのルートで `sbx env create .` を実行して作る
- Node の型ストリップで `.ts` を直接実行する（例：`node experiments/stream-turns.ts`）
- claude を動かすスクリプトは API の利用料がかかる

| ファイル           | 確かめること                                                                    | 章      |
|--------------------|---------------------------------------------------------------------------------|---------|
| `exec-echo.ts`     | `sbx exec -i` の双方向ストリームと往復の遅延                                    | 2 章    |
| `exec-kill.sh`     | `sbx exec` のクライアントを止めたときに、サンドボックス内のプロセスがどうなるか | 2 章    |
| `stream-turns.ts`  | stream-json の常駐プロセスで、複数ターンの文脈が維持されるか                    | 3 章    |
| `eof-behavior.ts`  | ターン中に stdin を閉じたときと、バックグラウンドタスクがあるときの終了の仕方   | 3 章    |
| `interrupt.ts`     | 生の `control_request`（interrupt）でターンを中断できるか                       | 3 章    |
| `poc-daemon/`      | 常駐デーモン + Unix ソケットの PoC。別々の Bash 呼び出しをまたいで対話できるか  | 4、5 章 |
| `bench.ts`         | 都度起動（`--resume`）と常駐のオーバーヘッドの比較                              | 6 章    |
| `sdk/spawn-sbx.ts` | Agent SDK の `spawnClaudeCodeProcess` で、割り込みと `canUseTool` が動くか      | 7 章    |
| `derive-name.sh`   | `sbxenv.yaml` に `name` が無いときのサンドボックス名の導出の規則                | 11 章   |
| `workdir.sh`       | `sbx exec -w` の作業ディレクトリと、別のディレクトリでの `--resume`             | 12 章   |
| `bundle.sh`        | 1 ファイルにまとめた MCP サーバーが、ほかのファイルなしで動くか                 | 13 章   |
| `clone-mode.ts`    | clone モードで、コミットの受け取りと `sbx stop` の後の再開ができるか            | 14 章   |

補足：

- `poc-daemon/` は本実装（`src/`）とは別の構成。使い方は `experiments/poc-daemon/poc --help`
- `sdk/` は独立した npm パッケージ。`experiments/sdk` で `npm install` してから実行する

clone モードを確かめるときは、検証専用の git リポジトリを用意し、その `sbxenv.yaml` で `workspace` を次のように書いてサンドボックスを作る。

```yaml
workspace:
  path: ${{ env.projectDir }}
  clone: true
```

`tests/smoke.ts` も使う。作業ディレクトリの `smoke-cwd/` を、あらかじめコミットしておく（クローンにはコミット済みのものしか入らないため）。

```sh
SBX_RELAY_SANDBOX=<name> SMOKE_WORKSPACE=<repo> node tests/smoke.ts
node experiments/clone-mode.ts <name> <repo>
```
