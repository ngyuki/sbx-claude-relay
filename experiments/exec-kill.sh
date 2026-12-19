#!/bin/bash
# sbx exec のクライアントプロセスを止めたとき、サンドボックス内のプロセスがどうなるかを確認する
# usage: exec-kill.sh <TERM|KILL|INT|EOF> [sandbox]
sig=${1:?usage: exec-kill.sh <TERM|KILL|INT|EOF> [sandbox]}
sandbox=${2:-sbx-claude-relay}
tag=$((4000 + RANDOM % 1000))

count() {
  sbx exec --no-progress "$sandbox" ps -eo args | grep -cx "sleep $tag"
}

fifo=$(mktemp -u)
mkfifo "$fifo"
sbx exec -i --no-progress "$sandbox" sh -c "exec sleep $tag" < "$fifo" &
pid=$!
exec 3>"$fifo"   # stdin を開いたまま保持する
rm -f "$fifo"

sleep 3
echo "before $sig: inner processes=$(count)"

if [ "$sig" = EOF ]; then
  exec 3>&-
else
  kill -"$sig" "$pid"
fi

start=$(date +%s)
for _ in $(seq 1 15); do
  sleep 2
  alive=$(kill -0 "$pid" 2>/dev/null && echo yes || echo no)
  echo "+$(( $(date +%s) - start ))s: sbx exec alive=$alive inner processes=$(count)"
done

exec 3>&- 2>/dev/null
kill "$pid" 2>/dev/null
sbx exec --no-progress "$sandbox" sh -c "pkill -x -f 'sleep $tag' || true"
