#!/bin/bash
# sbx exec の作業ディレクトリと、別のディレクトリで claude --resume したときの動きを確かめる
# 使い方: experiments/workdir.sh [SANDBOX]
# サンドボックスのワークスペースは、このリポジトリの workspace/ とする（sbxenv.yaml の既定）
# claude を 5 回動かすので、API の利用料がかかる
set -uo pipefail

sandbox=${1:-sbx-claude-relay}
ws=$(cd "$(dirname "$0")/../workspace" && pwd)
sub="$ws/workdir-test"
mkdir -p "$sub"
trap 'rmdir "$sub"' EXIT
model=claude-haiku-5-5

echo "== sbx exec の既定の作業ディレクトリ"
sbx exec --no-progress "$sandbox" pwd

echo "== -w でサブディレクトリを指定"
sbx exec --no-progress -w "$sub" "$sandbox" pwd

echo "== -w で存在しないディレクトリを指定"
sbx exec --no-progress -w "$ws/no-such-dir" "$sandbox" pwd
echo "exit=$?"

ask() {
  # $1: 作業ディレクトリ、残り: claude の引数
  local dir=$1
  shift
  sbx exec --no-progress -w "$dir" "$sandbox" claude -p --model "$model" --output-format json "$@" |
    jq -c '{session_id, is_error, subtype, result}'
}

echo "== ワークスペースの直下で会話を始める"
first=$(ask "$ws" "Remember the code word: PLUM-42. Reply with just OK.")
echo "$first"
sid=$(jq -r .session_id <<<"$first")

echo "== 同じディレクトリで --resume"
ask "$ws" --resume "$sid" "What is the code word? Reply with just the word."

echo "== 別のディレクトリ（サブディレクトリ）で --resume"
ask "$sub" --resume "$sid" "What is the code word? Reply with just the word."

echo "== サブディレクトリで会話を始め、ワークスペースの直下で --resume"
first=$(ask "$sub" "Remember the code word: PEAR-17. Reply with just OK.")
echo "$first"
sid=$(jq -r .session_id <<<"$first")
ask "$ws" --resume "$sid" "What is the code word? Reply with just the word."
