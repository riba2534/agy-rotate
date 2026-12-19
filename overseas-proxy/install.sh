#!/usr/bin/env bash
# 安装 antigravity-sg（agy 包装：确保隧道可用后带上海外代理启动 agy）、
# 看护 antigravity-sg-watch（每分钟）和会话复活 agy-session-reviver（每 5 分钟）。
set -euo pipefail

readonly HERE=$(cd "$(dirname "$0")" && pwd)
readonly BIN="$HOME/.local/bin"
readonly UNITS="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"

mkdir -p "$BIN" "$UNITS"
for f in antigravity-sg antigravity-sg-watch agy-session-reviver; do
  install -m 755 "$HERE/$f" "$BIN/$f"
done
install -m 644 "$HERE"/systemd/*.service "$HERE"/systemd/*.timer "$UNITS/"
systemctl --user daemon-reload
systemctl --user enable --now antigravity-sg-watch.timer agy-session-reviver.timer
echo "已安装到 $BIN，定时器已启用。agy 改用 antigravity-sg 启动，例如：antigravity-sg -p 'hi'"
echo "Paseo 的 antigravity provider 命令改成：antigravity-sg acp"
