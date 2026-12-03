#!/bin/bash

PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

echo "|   ServerWatch is installing with dedicated non-login security user 'monitor' ... "

# 1. 检查 root 权限 (创建系统用户与初始配置需要 root 权限)
if [ "$(id -u)" -ne 0 ]; then
  echo -e "|\n|  Error: Please run this installation script as root (or via sudo).\n|"
  exit 1
fi

# 2. 解析安装参数
#   --user <name>  指定探针运行用户 (默认 monitor；root 登录被禁用时可指定已有 sudo 用户，如 debian)
#   --sudo         开启 sudo 任务模式：服务端下发的命令/文件操作通过 sudo -n 以 root 执行
MONITOR_USER="monitor"
USE_SUDO=0
SKIP_META=0
while [ $# -gt 0 ]; do
  case "$1" in
    --user)
      [ -n "$2" ] && MONITOR_USER="$2"
      shift 2
      ;;
    --user=*)
      MONITOR_USER="${1#*=}"
      shift
      ;;
    --sudo)
      USE_SUDO=1
      shift
      ;;
    --skip-meta)
      SKIP_META=1
      shift
      ;;
    *)
      shift
      ;;
  esac
done
[ -z "$MONITOR_USER" ] && MONITOR_USER="monitor"

# 3. Base64 编码辅助函数
function base ()
{
  echo "$1" | tr -d '\n' | base64 | tr -d '=' | tr -d '\n' | sed 's/\//%2F/g' | sed 's/\+/%2B/g'
}

# 带超时执行命令：避免内网/离线环境下 apt/yum 等联网操作无限等待
function run_timeout ()
{
  local secs="$1"
  shift
  if command -v timeout >/dev/null 2>&1; then
    timeout "$secs" "$@"
  else
    "$@"
  fi
}

# 4. 依赖安装与检测 (全部设置短超时，内网无外网源时快速失败而不是长时间卡住)
echo "|   [1/6] Checking dependencies (cron / curl) ..."
if [ -n "$(command -v apt-get)" ]; then
  if [ -z "$(command -v crontab)" ]; then
    run_timeout 60 apt-get -y -o Acquire::http::Timeout=5 -o Acquire::https::Timeout=5 -o Acquire::Retries=0 update >/dev/null 2>&1
    run_timeout 60 apt-get -y -o Acquire::http::Timeout=5 -o Acquire::https::Timeout=5 -o Acquire::Retries=0 install cron >/dev/null 2>&1
  fi
  if [ -z "$(command -v curl)" ]; then
    run_timeout 60 apt-get -y -o Acquire::http::Timeout=5 -o Acquire::https::Timeout=5 -o Acquire::Retries=0 install curl >/dev/null 2>&1
  fi
elif [ -n "$(command -v yum)" ]; then
  if [ -z "$(command -v crontab)" ]; then
    run_timeout 60 yum -y --setopt=timeout=5 --setopt=retries=0 install cron vixie-cron >/dev/null 2>&1
  fi
  if [ -z "$(command -v curl)" ]; then
    run_timeout 60 yum -y --setopt=timeout=5 --setopt=retries=0 install curl >/dev/null 2>&1
  fi
elif [ -n "$(command -v pacman)" ]; then
  if [ -z "$(command -v crontab)" ]; then
    run_timeout 60 pacman -S --noconfirm cronie >/dev/null 2>&1
  fi
  if [ -z "$(command -v curl)" ]; then
    run_timeout 60 pacman -S --noconfirm curl >/dev/null 2>&1
  fi
fi

if [ -z "$(command -v crontab)" ]; then
  echo -e "|\n|  Error: Crontab is required but not found (dependency install failed or timed out).\n|  Intranet tip: install cron/curl from a local mirror first, then rerun this script.\n|"
  exit 1
fi

# 确保 cron 服务启动
if [ -z "$(ps -Al 2>/dev/null | grep cron | grep -v grep)" ]; then
  if [ -n "$(command -v systemctl)" ]; then
    systemctl start cron 2>/dev/null || systemctl start crond 2>/dev/null || systemctl start cronie 2>/dev/null
    systemctl enable cron 2>/dev/null || systemctl enable crond 2>/dev/null || systemctl enable cronie 2>/dev/null
  elif [ -n "$(command -v service)" ]; then
    service cron start 2>/dev/null || service crond start 2>/dev/null
  fi
fi

# 5. 准备探针运行用户
#   默认 monitor：创建为无登录权限的隔离用户
#   自定义用户 (如 debian)：保留其现有 Shell 与密码状态，仅复用其身份与家目录
SW_DIR="/home/monitor/.serverwatch"

if id "$MONITOR_USER" >/dev/null 2>&1; then
  if [ "$MONITOR_USER" = "monitor" ]; then
    # 内置 monitor 用户强制禁止交互式登录
    usermod -s /usr/sbin/nologin "$MONITOR_USER" 2>/dev/null || usermod -s /sbin/nologin "$MONITOR_USER" 2>/dev/null || true
  fi
else
  if [ "$USE_SUDO" = "1" ]; then
    # 需要 sudo 的用户保留可用的登录 Shell
    useradd -m -s /bin/bash "$MONITOR_USER" 2>/dev/null || true
  else
    # 创建无登录权限的系统用户
    useradd -m -s /usr/sbin/nologin "$MONITOR_USER" 2>/dev/null || \
    useradd -m -s /sbin/nologin "$MONITOR_USER" 2>/dev/null || \
    useradd -m -s /bin/false "$MONITOR_USER" 2>/dev/null || true
  fi
fi

# 仅内置 monitor 用户执行账号永不过期与密码锁定，避免影响真实用户
if [ "$MONITOR_USER" = "monitor" ]; then
  chage -E -1 -M 99999 -m 0 -W 0 "$MONITOR_USER" 2>/dev/null || true
  passwd -l "$MONITOR_USER" 2>/dev/null || true
fi

# 获取 monitor 用户的实际家目录
USER_HOME=$(getent passwd "$MONITOR_USER" | cut -d: -f6)
if [ -n "$USER_HOME" ] && [ -d "$USER_HOME" ]; then
  SW_DIR="$USER_HOME/.serverwatch"
fi

# 6. 清除旧残留并创建探针目录
rm -Rf "$SW_DIR" 2>/dev/null || true
if [ "$MONITOR_USER" = "monitor" ]; then
  crontab -u "$MONITOR_USER" -r 2>/dev/null || true
else
  # 自定义用户：仅移除本探针的 cron 行，保留该用户已有任务
  crontab -u "$MONITOR_USER" -l 2>/dev/null | grep -v "$SW_DIR" | crontab -u "$MONITOR_USER" - 2>/dev/null || true
fi
crontab -l 2>/dev/null | grep -v "/etc/serverwatch" | grep -v "$SW_DIR" | crontab - 2>/dev/null || true

mkdir -p "$SW_DIR"

# sudo 任务模式标记：agent 检测到该文件后，命令与文件操作均通过 sudo -n 以 root 执行
if [ "$USE_SUDO" = "1" ]; then
  echo "1" > "$SW_DIR/sudo.mode"
  if command -v sudo >/dev/null 2>&1; then
    if ! su -s /bin/bash -c "sudo -n true" "$MONITOR_USER" >/dev/null 2>&1; then
      echo -e "|\n|   [Warning] 用户 $MONITOR_USER 未配置免密 sudo (NOPASSWD)，任务通道将无法获得 root 权限。"
      echo -e "|   请执行: echo '$MONITOR_USER ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/serverwatch && chmod 440 /etc/sudoers.d/serverwatch\n|"
    fi
  else
    echo -e "|\n|   [Warning] 目标机未安装 sudo，任务通道将以普通用户权限执行。\n|"
  fi
fi

# 6. 获取一次地理位置与 IP 基础元数据
#    内网环境可加 --skip-meta 跳过；默认也限制在 4 秒内，失败不影响安装
meta=""
if [ "$SKIP_META" = "1" ]; then
  echo "|   [4/6] Skipping external IP/geo lookup (--skip-meta) ..."
else
  echo "|   [4/6] Fetching IP/geo metadata (max 4s, skip with --skip-meta) ..."
  if [ -n "$(command -v curl)" ]; then
    meta=$(curl -s --connect-timeout 2 --max-time 4 myip.ipip.net -4 2>/dev/null)
    if [ -z "$meta" ]; then
      meta=$(curl -s --connect-timeout 2 --max-time 4 https://ipinfo.io/json 2>/dev/null)
    fi
  elif [ -n "$(command -v wget)" ]; then
    meta=$(wget -qO- -T 4 -t 1 myip.ipip.net 2>/dev/null)
  fi
fi

# 下载 agent 脚本：curl 优先、wget 兜底，均限制 30 秒内完成，避免内网路由异常时长时间卡住
echo "|   [5/6] Downloading agent from ServerWatch server (max 30s) ..."
AGENT_OK=0
if command -v curl >/dev/null 2>&1; then
  if curl -fsS --connect-timeout 5 --max-time 30 --retry 1 --retry-delay 1 -k \
      --data-urlencode "data=$(base "$meta")" "__HOST__" -o "$SW_DIR/agent.sh" >/dev/null 2>&1; then
    AGENT_OK=1
  fi
fi
if [ "$AGENT_OK" != "1" ] && command -v wget >/dev/null 2>&1; then
  if wget -q -O "$SW_DIR/agent.sh" -T 30 -t 1 \
      --post-data="data=$(base "$meta")" --no-check-certificate __HOST__ >/dev/null 2>&1; then
    AGENT_OK=1
  fi
fi
if [ "$AGENT_OK" != "1" ] || [ ! -s "$SW_DIR/agent.sh" ] || ! grep -q "AGENT_VERSION" "$SW_DIR/agent.sh" 2>/dev/null; then
  rm -f "$SW_DIR/agent.sh" 2>/dev/null
  echo -e "|\n|  Error: failed to download agent within 30s.\n|  Please check connectivity from this host to the ServerWatch server, then rerun.\n|"
fi

if [ -s "$SW_DIR/agent.sh" ] && grep -q "AGENT_VERSION" "$SW_DIR/agent.sh" 2>/dev/null; then
  chmod +x "$SW_DIR/agent.sh"
  echo "__TOKEN__" > "$SW_DIR/token.log"

  # 7. 配置运行用户的专属 crontab 调度
  interval=__INTERVAL__

  # 保留用户已有 cron 任务，仅替换本探针相关行后追加新的调度
  CRON_TMP=$(mktemp)
  if [ "$MONITOR_USER" != "monitor" ]; then
    crontab -u "$MONITOR_USER" -l 2>/dev/null | grep -v "$SW_DIR" > "$CRON_TMP" || true
  fi
  for x in "${interval[@]}"
  do
    echo "$x bash $SW_DIR/agent.sh > $SW_DIR/cron.log 2>&1" >> "$CRON_TMP"
  done

  crontab -u "$MONITOR_USER" "$CRON_TMP"
  rm -f "$CRON_TMP"

  # 8. 设置严格的文件所有权与权限 (仅 monitor 用户可读写执行)
  chown -R "$MONITOR_USER": "$SW_DIR"
  chmod 700 "$SW_DIR"
  chmod 600 "$SW_DIR/token.log"
  chmod 700 "$SW_DIR/agent.sh"
  [ -f "$SW_DIR/sudo.mode" ] && chmod 600 "$SW_DIR/sudo.mode"

  echo -e "|\n|   [Success] ServerWatch agent has been installed safely!"
  echo -e "|   [Security] Running under isolated non-login user: '$MONITOR_USER'"
  echo -e "|   [Directory] $SW_DIR\n|"

  ### 删除自身安装脚本
  if [ -f "$0" ]; then
    rm -f "$0"
  fi
else
  echo -e "|\n|   Error: ServerWatch agent could NOT be downloaded.\n|"
  exit 1
fi
