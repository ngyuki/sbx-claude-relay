#!/bin/bash
# sbxenv.yaml に name が無いとき、sbx env create がサンドボックス名をどう導出するかを確かめる
# sbx env plan で計画を表示するだけで、サンドボックスは作らない
set -euo pipefail

tmp=$(mktemp -d)
trap 'rm -r "$tmp"' EXIT

for d in 'My_Repo.v2' 'A B@c+d' '..x--y__' '-lead.' 'ほげ'; do
  mkdir -p "$tmp/$d"
  printf '%s\n' 'schemaVersion: "1"' 'agent: claude' > "$tmp/$d/sbxenv.yaml"
  name=$(cd "$tmp/$d" && sbx env plan . --no-input 2>&1 | sed -n 's/^ *Name: *//p' | head -1 || true)
  printf '%-12s => %s\n' "$d" "${name:-(error)}"
done
