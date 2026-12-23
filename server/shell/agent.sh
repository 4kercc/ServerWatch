#!/bin/bash
# ServerWatch 监控探针（HTTPS 专用 CA + 受控任务通道版）
# 特性：采集性能指标并通过 HTTPS 专用 CA 上报；心跳下发的任务在隔离子 shell 中执行（关闭 flock fd），不回显凭据；不运行自更新脚本。

PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:$PATH
export LC_ALL=C
AGENT_VERSION=4
AGENT_MODE="task"

# 配置目录可由环境变量指定（测试或自定义部署），默认依次查找安全目录
SW_DIR=""
for cand in "$HOME/.serverwatch" /home/monitor/.serverwatch /etc/serverwatch; do
  if [ -n "$cand" ] && [ -f "$cand/token.log" ]; then SW_DIR="$cand"; break; fi
done
if [ -z "$SW_DIR" ]; then
  SW_DIR="$HOME/.serverwatch"
fi

export SW_DIR
TOKEN_FILE="$SW_DIR/token.log"
CA_FILE="$SW_DIR/serverwatch-ca.pem"
CA_FP_FILE="$SW_DIR/ca.sha256"
ENDPOINT_FILE="$SW_DIR/endpoint"

if [ ! -r "$TOKEN_FILE" ]; then
  echo "ServerWatch agent: 未找到探针凭据 ($TOKEN_FILE)，请先执行安装脚本。" >&2
  exit 1
fi
token=$(cat "$TOKEN_FILE" | tr -d '\r\n[:space:]')
if ! echo "$token" | grep -qE '^[A-Za-z0-9_-]{6,64}$'; then
  echo "ServerWatch agent: 凭据格式非法，已拒绝上报。" >&2
  exit 1
fi

# 严格 TLS：必须具备独立 CA 证书文件；CA 文件完整性校验
if [ ! -r "$CA_FILE" ]; then
  echo "ServerWatch agent: 缺少主控专用 CA 证书 ($CA_FILE)，拒绝连接。" >&2
  exit 1
fi
if [ -r "$CA_FP_FILE" ]; then
  expected_fp=$(awk '{print $1}' "$CA_FP_FILE" 2>/dev/null | tr 'A-Z' 'a-z')
  actual_fp=$(sha256sum "$CA_FILE" 2>/dev/null | awk '{print $1}' | tr 'A-Z' 'a-z')
  if [ -z "$expected_fp" ] || [ "$actual_fp" != "$expected_fp" ]; then
    echo "ServerWatch agent: CA 证书指纹不匹配，已拒绝连接。" >&2
    exit 1
  fi
fi

if [ ! -r "$ENDPOINT_FILE" ]; then
  echo "ServerWatch agent: 缺少主控地址配置 ($ENDPOINT_FILE)。" >&2
  exit 1
fi
update_url=$(head -n 1 "$ENDPOINT_FILE" | tr -d '\r\n')
case "$update_url" in
  https://*) ;;
  *) echo "ServerWatch agent: 仅允许 https:// 主控地址，已拒绝。" >&2; exit 1 ;;
esac

# sudo 任务模式（可选）：存在 sudo.mode 且非空时使用 sudo -n 执行下发任务
SW_SUDO=""
if [ -s "$SW_DIR/sudo.mode" ] && command -v sudo >/dev/null 2>&1; then
  SW_SUDO="sudo -n"
fi
export SW_SUDO

# 单实例锁（后台任务不继承 fd）
exec 9>"$SW_DIR/agent.lock" || exit 1
if command -v flock >/dev/null 2>&1; then
  flock -n 9 || exit 0
fi

li () { echo "$1" | base64 | tr -d '\n'; }

payload() {
  uptime_s=$(cut -d. -f1 /proc/uptime 2>/dev/null || echo 0)
  sessions=$(who 2>/dev/null | wc -l | tr -d ' ')
  proc_line=$(ps -eo comm= --sort=-%cpu 2>/dev/null | head -n 12 | tr '\n' ' ')
  processes=$(ps -e --no-headers 2>/dev/null | wc -l | tr -d ' ')
  fh_info=$(cat /proc/sys/fs/file-nr 2>/dev/null | awk '{print $1" "$3}')
  file_handles=$(echo "$fh_info" | awk '{print $1}')
  file_handles_limit=$(echo "$fh_info" | awk '{print $2}')
  os_kernel=$(uname -r 2>/dev/null)
  os_name=$(uname -s 2>/dev/null)
  os_arch=$(uname -m 2>/dev/null)
  cpu_name=$(awk -F: '/model name/{print $2; exit}' /proc/cpuinfo 2>/dev/null | sed 's/^ //')
  cpu_cores=$(grep -c ^processor /proc/cpuinfo 2>/dev/null || echo 1)
  cpu_freq=$(awk -F: '/cpu MHz/{print $2; exit}' /proc/cpuinfo 2>/dev/null | awk '{printf "%d", $1}')
  [ -z "$cpu_freq" ] && cpu_freq=0

  ram_info=$(free -b 2>/dev/null | awk 'NR==2{print $2" "$3}')
  ram_total=$(echo "$ram_info" | awk '{print $1}')
  ram_usage=$(echo "$ram_info" | awk '{print $2}')
  swap_info=$(free -b 2>/dev/null | awk 'NR==3{print $2" "$3}')
  swap_total=$(echo "$swap_info" | awk '{print $1}')
  swap_usage=$(echo "$swap_info" | awk '{print $2}')

  disk_array=$(df -P -B1 2>/dev/null | awk '$1 ~ /^\// || $1 ~ /^[a-zA-Z]+:/ {printf "%s %s %s; ", $1, $2, $3}' | sed 's/; $//')
  [ -z "$disk_array" ] && disk_array="N/A"
  disk_info=$(df -P -B1 / 2>/dev/null | awk 'NR==2{print $2" "$3}')
  disk_total=$(echo "$disk_info" | awk '{print $1}')
  disk_usage=$(echo "$disk_info" | awk '{print $2}')

  connections=$(ss -s 2>/dev/null | awk '/TCP:/{print $2}' | head -1)
  [ -z "$connections" ] && connections=0

  nic=""
  default_nic=$(ip route 2>/dev/null | awk '/^default/{print $5; exit}')
  [ -n "$default_nic" ] && nic="$default_nic"
  [ -z "$nic" ] && nic=$(ls /sys/class/net 2>/dev/null | grep -v '^lo$' | head -1)
  ipv4=$(ip -o -4 addr show 2>/dev/null | awk '!/ lo /{split($4,a,"/"); print a[1]; exit}')
  ipv6=$(ip -o -6 addr show scope global 2>/dev/null | awk '{split($4,a,"/"); print a[1]; exit}')

  rx_now=$(cat /sys/class/net/"${nic:-eth0}"/statistics/rx_bytes 2>/dev/null || echo 0)
  tx_now=$(cat /sys/class/net/"${nic:-eth0}"/statistics/tx_bytes 2>/dev/null || echo 0)
  now_ts=$(date +%s)
  prev_file="$SW_DIR/.net_prev"
  rx_gap=0; tx_gap=0
  if [ -r "$prev_file" ]; then
    read -r prev_ts prev_rx prev_tx < "$prev_file"
    dt=$(( now_ts - prev_ts ))
    if [ "$dt" -gt 0 ]; then
      rx_gap=$(( (rx_now - prev_rx) / dt )); [ "$rx_gap" -lt 0 ] && rx_gap=0
      tx_gap=$(( (tx_now - prev_tx) / dt )); [ "$tx_gap" -lt 0 ] && tx_gap=0
    fi
  fi
  echo "$now_ts $rx_now $tx_now" > "$prev_file.tmp.$$" 2>/dev/null && mv -f "$prev_file.tmp.$$" "$prev_file" 2>/dev/null

  load_info=$(cat /proc/loadavg 2>/dev/null)
  load=$(echo "$load_info" | awk '{print $1}')
  load_cpu=$(echo "$load_info" | awk '{print $2}')
  load_io=$(echo "$load_info" | awk '{print $3}')
  hostname=$(hostname 2>/dev/null)

  echo "$(li "$uptime_s") $(li "$sessions") $(li "$processes") $(li "$proc_line") $(li "$file_handles") $(li "$file_handles_limit") $(li "$os_kernel") $(li "$os_name") $(li "$os_arch") $(li "$cpu_name") $(li "$cpu_cores") $(li "$cpu_freq") $(li "$ram_total") $(li "$ram_usage") $(li "$swap_total") $(li "$swap_usage") $(li "$disk_array") $(li "$disk_total") $(li "$disk_usage") $(li "$connections") $(li "$nic") $(li "$ipv4") $(li "$ipv6") $(li "$rx_now") $(li "$tx_now") $(li "$rx_gap") $(li "$tx_gap") $(li "$load") $(li "$load_cpu") $(li "$load_io") $(li "$hostname")"
}

data_payload="$(payload)"
sudoflag=0
[ -n "$SW_SUDO" ] && sudoflag=1

# 仅允许 HTTPS 且强制使用专用 CA 验证对端；捕获任务脚本响应但绝不写入日志
resp=""
code="000"
if command -v curl >/dev/null 2>&1; then
  resp=$(curl -s --connect-timeout 3 --max-time 10 --cacert "$CA_FILE" --tlsv1.2 \
    --data-urlencode "token=${token}" --data-urlencode "data=${data_payload}" \
    --data-urlencode "ver=${AGENT_VERSION}" --data-urlencode "sudo=${sudoflag}" "$update_url" 2>/dev/null)
  [ -n "$resp" ] && code=200
elif command -v wget >/dev/null 2>&1; then
  resp=$(wget -qO- -T 10 -t 1 --ca-certificate="$CA_FILE" --https-only \
    --post-data="token=${token}&data=${data_payload}&ver=${AGENT_VERSION}&sudo=${sudoflag}" "$update_url" 2>/dev/null)
  [ -n "$resp" ] && code=200
fi

# 服务端任务通道：响应以 #SERVERWATCH-TASK 开头时，在关闭 flock fd 的隔离子 shell 中执行
# 子 shell 隔离防止任务中的 exit 杀掉探针；9>&- 8>&- 7>&- 防止后台子进程继承文件锁导致后续心跳全部跳过
case "$resp" in
  "#SERVERWATCH-TASK"*)
    (
      SW_TASK_FILE="$SW_DIR/.task-run.$$"
      printf '%s\n' "$resp" > "$SW_TASK_FILE"
      chmod 700 "$SW_TASK_FILE" 2>/dev/null
      bash "$SW_TASK_FILE" </dev/null >/dev/null 2>&1
      rm -f "$SW_TASK_FILE"
    ) 9>&- 8>&- 7>&- || true
    ;;
esac

echo "agent $(date +%s) status=${code}" > "$SW_DIR/agent.log.tmp" 2>/dev/null && mv -f "$SW_DIR/agent.log.tmp" "$SW_DIR/agent.log" 2>/dev/null
exit 0
