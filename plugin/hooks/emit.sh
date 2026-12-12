#!/bin/sh
# Orbery: Claude Code のフック入力(JSON, stdin)をアプリのスプールに置く。
# - アプリ（~/.orbery/app.pid のプロセス）が起動していなければ何もしない
# - 何も標準出力しない（SessionStart / UserPromptSubmit の出力は会話に入るため）
# - 常に exit 0（Claude Code の動作を止めない）
DIR="${ORBERY_DIR:-$HOME/.orbery}"

PID=$(cat "$DIR/app.pid" 2>/dev/null)
if [ -z "$PID" ] || ! kill -0 "$PID" 2>/dev/null; then
  cat >/dev/null
  exit 0
fi

mkdir -p "$DIR/tmp" "$DIR/spool" 2>/dev/null
NAME="$(date +%s)-$$.json"
# 書き終えてから spool へ移す（アプリが書きかけを読まないように）
if cat > "$DIR/tmp/$NAME" 2>/dev/null; then
  mv "$DIR/tmp/$NAME" "$DIR/spool/$NAME" 2>/dev/null
fi
exit 0
