#!/bin/bash
# ServerWatch 监控探针安装脚本（HTTPS 专用 CA 验证 + 受控任务通道）
# 安装方式：本地脚本模板 + 主控专用 CA 公证书与 SHA256 指纹核验。

set -u
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:$PATH

RUN_USER="monitor"
CREATE_USER="auto"
ENDPOINT=""
CA_SRC=""
CA_SHA256=""
TOKEN=""
AGENT_LOCAL=""
SUDO_MODE_OPT="no"

usage() {
  cat <<'EOF'
用法: bash install.sh --endpoint https://<主控IP>:<端口> --ca-file <CA公证书路径> --ca-sha256 <64位指纹> --token <节点令牌> [选项]
选项:
  --agent-script <本地 agent.sh 路径>   默认使用同目录 agent.sh
  --user <运行用户>                    默认 monitor
  --no-create-user                     不自动创建 monitor 用户
  --sudo                               开启任务 sudo 模式（非 root 运行时配置 NOPASSWD 并写 sudo.mode）
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --endpoint) ENDPOINT="${2:-}"; shift 2 ;;
    --ca-file) CA_SRC="${2:-}"; shift 2 ;;
    --ca-sha256) CA_SHA256="${2:-}"; shift 2 ;;
    --token) TOKEN="${2:-}"; shift 2 ;;
    --agent-script) AGENT_LOCAL="${2:-}"; shift 2 ;;
    --user) RUN_USER="${2:-}"; shift 2 ;;
    --no-create-user) CREATE_USER="no"; shift ;;
    --sudo) SUDO_MODE_OPT="yes"; shift ;;
    *) echo "未知参数: $1" >&2; usage; exit 2 ;;
  esac
done

if [ "$(id -u)" != "0" ]; then
  echo "安装需要 root 权限执行（仅安装期提权，运行使用专用低权限账户）。" >&2
  exit 1
fi

case "$ENDPOINT" in https://*) ;; *) echo "--endpoint 必须是 https:// 地址" >&2; exit 2 ;; esac
ENDPOINT="${ENDPOINT%/}"
if [ ${#CA_SHA256} -ne 64 ] || ! echo "$CA_SHA256" | grep -qiE '^[0-9a-fA-F]{64}$'; then
  echo "--ca-sha256 必须为 64 位十六进制 SHA256" >&2; exit 2
fi
if [ -z "$CA_SRC" ] || [ ! -r "$CA_SRC" ]; then
  echo "--ca-file 不可读: $CA_SRC" >&2; exit 2
fi

actual_fp=$(sha256sum "$CA_SRC" | awk '{print $1}' | tr 'A-Z' 'a-z')
expected_fp=$(echo "$CA_SHA256" | tr 'A-Z' 'a-z')
if [ "$actual_fp" != "$expected_fp" ]; then
  echo "CA 证书 SHA256 指纹不匹配！安装已终止。" >&2
  echo "期望: $expected_fp" >&2
  echo "实际: $actual_fp" >&2
  exit 1
fi

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -z "$AGENT_LOCAL" ]; then
  if [ -f "$SELF_DIR/agent.sh" ] && grep -q '^AGENT_VERSION=' "$SELF_DIR/agent.sh"; then
    AGENT_LOCAL="$SELF_DIR/agent.sh"
  else
    echo "未找到探针脚本 agent.sh，请通过 --agent-script 指定本地已核验文件。" >&2
    exit 1
  fi
fi
if ! grep -q '^AGENT_VERSION=' "$AGENT_LOCAL"; then
  echo "指定的探针脚本格式无效（缺少 AGENT_VERSION），拒绝安装。" >&2
  exit 1
fi
bash -n "$AGENT_LOCAL" || { echo "agent.sh 语法错误，拒绝安装。" >&2; exit 1; }

if command -v curl >/dev/null 2>&1; then
  code=$(curl -s -o /dev/null -w '%{http_code}' --connect-timeout 5 --max-time 10 --cacert "$CA_SRC" --tlsv1.2 "$ENDPOINT/api/info" 2>/dev/null || echo "000")
  if [ "$code" != "200" ]; then
    echo "主控 HTTPS 连通性验证失败（HTTP 状态 $code），安装终止。" >&2
    exit 1
  fi
fi

if ! id -u "$RUN_USER" >/dev/null 2>&1; then
  if [ "$CREATE_USER" = "no" ]; then
    echo "用户 $RUN_USER 不存在且指定了 --no-create-user。" >&2; exit 1
  fi
  useradd --system --create-home --shell /usr/sbin/nologin "$RUN_USER"
fi
USER_HOME=$(getent passwd "$RUN_USER" | cut -d: -f6)
[ -z "$USER_HOME" ] && USER_HOME="/home/$RUN_USER"
SW_DIR="$USER_HOME/.serverwatch"

mkdir -p "$SW_DIR"
chown "$RUN_USER:$RUN_USER" "$SW_DIR"
chmod 700 "$SW_DIR"
rm -f "$SW_DIR/sudo.mode" 2>/dev/null || true

if [ "$SUDO_MODE_OPT" = "yes" ]; then
  printf '1\n' > "$SW_DIR/sudo.mode"
  chown "$RUN_USER:$RUN_USER" "$SW_DIR/sudo.mode"
  chmod 600 "$SW_DIR/sudo.mode"
  if [ "$RUN_USER" != "root" ]; then
    SUDOERS_FILE="/etc/sudoers.d/90-serverwatch-$RUN_USER"
    echo "$RUN_USER ALL=(root) NOPASSWD: ALL" > "$SUDOERS_FILE.tmp"
    if command -v visudo >/dev/null 2>&1 && ! visudo -cf "$SUDOERS_FILE.tmp" >/dev/null 2>&1; then
      rm -f "$SUDOERS_FILE.tmp"
      echo "sudoers 配置语法校验失败，终止安装。" >&2
      exit 1
    fi
    mv -f "$SUDOERS_FILE.tmp" "$SUDOERS_FILE"
    chmod 0440 "$SUDOERS_FILE"
    chown root:root "$SUDOERS_FILE"
  fi
fi

install -m 0700 -o "$RUN_USER" -g "$RUN_USER" "$AGENT_LOCAL" "$SW_DIR/agent.sh"

TOKEN_TMP="$SW_DIR/token.log.tmp"
printf '%s\n' "$TOKEN" > "$TOKEN_TMP"
install -m 0600 -o "$RUN_USER" -g "$RUN_USER" "$TOKEN_TMP" "$SW_DIR/token.log"
rm -f "$TOKEN_TMP"

CA_TMP="$SW_DIR/ca.pem.tmp"
cp "$CA_SRC" "$CA_TMP"
install -m 0644 -o "$RUN_USER" -g "$RUN_USER" "$CA_TMP" "$SW_DIR/serverwatch-ca.pem"
rm -f "$CA_TMP"

FP_TMP="$SW_DIR/ca.sha256.tmp"
printf '%s\n' "$expected_fp" > "$FP_TMP"
install -m 0644 -o "$RUN_USER" -g "$RUN_USER" "$FP_TMP" "$SW_DIR/ca.sha256"
rm -f "$FP_TMP"

EP_TMP="$SW_DIR/endpoint.tmp"
printf '%s/client/update\n' "$ENDPOINT" > "$EP_TMP"
install -m 0600 -o "$RUN_USER" -g "$RUN_USER" "$EP_TMP" "$SW_DIR/endpoint"
rm -f "$EP_TMP"

CRON_TMP=$(mktemp)
trap 'rm -f "$CRON_TMP"' EXIT
(crontab -u "$RUN_USER" -l 2>/dev/null || true) | grep -v '# serverwatch-readonly-agent' | grep -v '/\.serverwatch/agent\.sh' > "$CRON_TMP" || true
# 每 5 秒交错调度一次（脚本内含 flock 单实例锁，重叠时自动退出），保持监控心跳在线判定一致
for (( i = 0; i < 60; i += 5 )); do
  echo "* * * * * sleep $i; $SW_DIR/agent.sh # serverwatch-readonly-agent" >> "$CRON_TMP"
done
# 同时清理 root crontab 中指向同一探针目录的旧任务（避免 monitor 与 root 双跑）
if [ "$RUN_USER" != "root" ]; then
  (crontab -l 2>/dev/null || true) | grep -v '/\.serverwatch/agent\.sh' | grep -v '/serverwatch/agent\.sh' > "$CRON_TMP.root" || true
  crontab "$CRON_TMP.root" 2>/dev/null || true
  rm -f "$CRON_TMP.root"
fi
crontab -u "$RUN_USER" "$CRON_TMP"

su -s /bin/sh - "$RUN_USER" -c "$SW_DIR/agent.sh" 2>/dev/null || true
sleep 1

echo "[+] ServerWatch 探针安装完成。"
echo "    运行用户: $RUN_USER"
echo "    上报地址: $ENDPOINT/client/update"
echo "    CA 指纹:  $expected_fp"
