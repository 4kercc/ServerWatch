const fs = require('fs')
const path = require('path')
const { execSync, execFileSync } = require('child_process')

const SERVICE_NAME = 'serverwatch'
const SERVICE_USER = 'serverwatch'
const INSTALL_DIR = process.env.SERVERWATCH_INSTALL_DIR || '/usr/local/lib/serverwatch'
const DATA_DIR = process.env.SERVERWATCH_DATA_DIR || '/var/lib/serverwatch'
const SECRETS_DIR = process.env.SERVERWATCH_SECRETS_DIR || '/etc/serverwatch'
const SERVICE_FILE = `/etc/systemd/system/${SERVICE_NAME}.service`

function runCmd(cmd) {
  try { return execSync(cmd, { stdio: 'pipe' }).toString().trim() } catch (e) { return null }
}

function getWorkDir() {
  return process.cwd()
}

function generateSystemdService() {
  return `[Unit]
Description=ServerWatch Monitor Service (Hardened)
After=network.target network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${SERVICE_USER}
Group=${SERVICE_USER}
WorkingDirectory=${DATA_DIR}
Environment=SERVERWATCH_DATA_DIR=${DATA_DIR}
Environment=SERVERWATCH_SECRETS_DIR=${SECRETS_DIR}
Environment=SERVERWATCH_MASTER_KEY_FILE=${SECRETS_DIR}/master.key
Environment=SERVERWATCH_PKI_DIR=${SECRETS_DIR}/tls
ExecStart=${INSTALL_DIR}/serverwatch-linux run --daemon
Restart=on-failure
RestartSec=5
KillMode=control-group
TimeoutStopSec=20
UMask=0077
LimitNOFILE=65535
NoNewPrivileges=yes
PrivateTmp=yes
ProtectSystem=strict
ProtectHome=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
RestrictSUIDSGID=yes
LockPersonality=yes
MemoryDenyWriteExecute=no
ReadWritePaths=${DATA_DIR} ${SECRETS_DIR}

[Install]
WantedBy=multi-user.target
`
}

const serviceManager = {
  // 在 root 本地执行：创建专用低权限用户、准备数据与证书权限、安装加固后的 systemd 服务
  installSystemd() {
    if (process.platform === 'win32') {
      console.log('[-] Windows 不支持 systemd 安装，请直接运行二进制。')
      return false
    }
    if (process.getuid && process.getuid() !== 0) {
      console.log('[-] 安装系统服务需要以 root 身份在本地执行。')
      return false
    }

    // 1. 专用无登录用户
    runCmd(`id -u ${SERVICE_USER} >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin ${SERVICE_USER}`)
    if (runCmd(`id -u ${SERVICE_USER} >/dev/null 2>&1 && echo ok`) !== 'ok') {
      // 兼容部分发行版 nologin 路径
      runCmd(`usermod -s /sbin/nologin ${SERVICE_USER}`)
    }

    const binPath = path.resolve(process.cwd(), process.argv[1] || '')
    let execBin = path.join(INSTALL_DIR, 'serverwatch-linux')
    if (fs.existsSync(binPath) && fs.statSync(binPath).isFile()) {
      fs.mkdirSync(INSTALL_DIR, { recursive: true, mode: 0o755 })
      if (path.resolve(binPath) !== path.resolve(execBin)) fs.copyFileSync(binPath, execBin)
      fs.chmodSync(execBin, 0o755)
      // 清除扩展属性
      runCmd(`setcap -r ${execBin} 2>/dev/null || true`)
    } else if (!fs.existsSync(execBin)) {
      console.log('[-] 未找到可执行文件 ' + execBin)
      return false
    }

    // 2. 数据与密钥目录
    fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 })
    fs.mkdirSync(path.join(DATA_DIR, 'reports'), { recursive: true, mode: 0o700 })
    fs.mkdirSync(path.join(DATA_DIR, 'vuln_reports'), { recursive: true, mode: 0o700 })
    fs.mkdirSync(path.join(DATA_DIR, 'task_files'), { recursive: true, mode: 0o700 })
    fs.mkdirSync(path.join(DATA_DIR, 'packages'), { recursive: true, mode: 0o700 })
    fs.mkdirSync(SECRETS_DIR, { recursive: true, mode: 0o750 })
    fs.mkdirSync(path.join(SECRETS_DIR, 'tls'), { recursive: true, mode: 0o750 })

    try { execSync(`chown -R ${SERVICE_USER}:${SERVICE_USER} "${DATA_DIR}"`, { stdio: 'pipe' }) } catch (e) {}
    try {
      if (fs.existsSync(path.join(SECRETS_DIR, 'master.key'))) {
        execSync(`chown root:${SERVICE_USER} "${path.join(SECRETS_DIR, 'master.key')}" && chmod 640 "${path.join(SECRETS_DIR, 'master.key')}"`, { stdio: 'pipe' })
      }
      if (fs.existsSync(path.join(SECRETS_DIR, 'tls/key.pem'))) {
        execSync(`chown root:${SERVICE_USER} "${path.join(SECRETS_DIR, 'tls/key.pem')}" && chmod 640 "${path.join(SECRETS_DIR, 'tls/key.pem')}"`, { stdio: 'pipe' })
      }
      execSync(`chown root:root "${SECRETS_DIR}" "${path.join(SECRETS_DIR, 'tls')}" && chmod 750 "${SECRETS_DIR}" "${path.join(SECRETS_DIR, 'tls')}"`, { stdio: 'pipe' })
      // 注意：配置需在 secrets 目录或数据目录允许服务账号读取（密码哈希与加密存储）
      execSync(`chown root:${SERVICE_USER} "${SECRETS_DIR}" 2>/dev/null || true`, { stdio: 'pipe' })
    } catch (e) {}

    fs.writeFileSync(SERVICE_FILE, generateSystemdService(), { mode: 0o644 })
    runCmd('systemctl daemon-reload')
    runCmd(`systemctl enable ${SERVICE_NAME}`)
    console.log('[+] systemd 加固服务已安装，工作目录: ' + DATA_DIR)
    return true
  },

  start() {
    if (process.platform === 'win32') return runDaemonInBackground()
    if (runCmd('command -v systemctl')) runCmd(`systemctl start ${SERVICE_NAME}`)
  },
  stop() {
    if (runCmd('command -v systemctl')) runCmd(`systemctl stop ${SERVICE_NAME}`)
  },
  restart() {
    if (runCmd('command -v systemctl')) runCmd(`systemctl restart ${SERVICE_NAME}`)
  },
  enable() {
    if (runCmd('command -v systemctl')) runCmd(`systemctl enable ${SERVICE_NAME}`)
  },
  disable() {
    if (runCmd('command -v systemctl')) runCmd(`systemctl disable ${SERVICE_NAME}`)
  },
  status() {
    if (runCmd('command -v systemctl')) runCmd(`systemctl status ${SERVICE_NAME} --no-pager`)
  },
  help() {
    console.log(`ServerWatch 本地管理命令:
  二进制 run                           前台启动 HTTPS 服务
  二进制 install-service              (root) 创建专用 serverwatch 账户与加固 systemd 服务
  二进制 setup-tls <IP> [IP...]       (root) 生成本地私有 CA 与 IP SAN 证书（离线）
  二进制 setup-ca-bundle <输出目录>   导出 CA 公证书与 SHA256 指纹供离线信任分发
  二进制 reset-admin-password         (root) 交互式从标准输入读取新密码（至少12位），轮换密钥
  二进制 rotate-secrets               (root) 轮换 JWT / MCP / 发现密钥，撤销所有会话
  二进制 migrate-data <旧数据目录>    (root) 迁移旧 /root 等目录的 config.json / serverwatch.db`)
  },

  handleSsl(domain, action) {
    // 旧公网 ACME 流程内网不可用，拒绝外联；提供本地私有 CA 提示
    console.log('[-] 第一阶段内网安全模式已禁用公网 ACME 外联与 HTTP 80 验证。')
    console.log('    内网 IP 证书请使用本地私有 CA：./serverwatch-linux setup-tls <访问IP>')
    process.exit(1)
  }
}

function runDaemonInBackground() {
  console.log('Windows 请使用 PowerShell Start-Process 后台运行。')
}

module.exports = serviceManager
