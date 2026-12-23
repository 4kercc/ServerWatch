#!/bin/bash
# ServerWatch 只读探针卸载脚本：仅清理本探针专属调度，不删除系统账户、不发送远程自删请求
set -u
TARGET_USER="${1:-monitor}"

if [ "$(id -u)" = "0" ]; then
  HOME_DIR=$(getent passwd "$TARGET_USER" 2>/dev/null | cut -d: -f6)
  [ -z "$HOME_DIR" ] && HOME_DIR="/home/$TARGET_USER"
  TMP=$(mktemp)
  (crontab -u "$TARGET_USER" -l 2>/dev/null || true) | grep -v '# serverwatch-readonly-agent' | grep -v '/\.serverwatch/agent\.sh' > "$TMP" || true
  crontab -u "$TARGET_USER" "$TMP" 2>/dev/null || true
  rm -f "$TMP"
  rm -rf "$HOME_DIR/.serverwatch" 2>/dev/null || true
else
  HOME_DIR="${HOME}"
  TMP=$(mktemp)
  (crontab -l 2>/dev/null || true) | grep -v '# serverwatch-readonly-agent' | grep -v '/\.serverwatch/agent\.sh' > "$TMP" || true
  crontab "$TMP" 2>/dev/null || true
  rm -f "$TMP"
  rm -rf "$HOME_DIR/.serverwatch" 2>/dev/null || true
fi

echo "ServerWatch 只读探针已卸载（系统账户已保留）。"
