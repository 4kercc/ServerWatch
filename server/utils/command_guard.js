const crypto = require('crypto')
const config = require('../config')

// 高危命令拦截与受范围约束的一次性确认令牌

const BUILTIN_DANGEROUS = [
  { name: '递归强制删除 (rm -rf)', re: /(^|[\s;|&(])rm\s+(-[a-zA-Z]*[rf][a-zA-Z]*\s+){1,}[^\s;&|]*(\s|$|[;&|])/, desc: '强制删除文件/目录可能导致数据丢失' },
  { name: 'rm 删除根目录或关键目录', re: /\brm\s+[^;&|\n]*\s\/(\s|$|[;&|])|\brm\s+-[a-zA-Z]*r[a-zA-Z]*\s+\/(etc|usr|var|boot|bin|sbin|lib|root|home)(\s|$|\/)/, desc: '删除系统根或关键目录' },
  { name: '磁盘格式化 (mkfs)', re: /\bmkfs(\.[a-z0-9]+)?\b/, desc: '格式化文件系统将清空整块磁盘数据' },
  { name: '磁盘分区/写盘 (fdisk/parted/dd)', re: /\b(fdisk|sfdisk|sgdisk|parted)\b|\bdd\s+[^;&|\n]*of=\/dev\/(sd|nvme|vd|hd)/, desc: '分区或裸写磁盘会破坏数据' },
  { name: '关机/重启 (shutdown/reboot/poweroff/halt)', re: /(^|[\s;|&(])(shutdown|reboot|poweroff|halt)\b|(^|[\s;|&(])init\s+[06](\s|$|[;&|])/, desc: '重启或关闭服务器会导致业务中断' },
  { name: '危险批量杀进程 (kill -9 -1 / killall -9 / pkill -9)', re: /\bkill\s+[^;&|\n]*\s-1(\s|$|[;&|])|\b(killall|pkill)\s+-9\b/, desc: '强制终止进程可能影响系统核心服务' },
  { name: '覆盖块设备或系统配置 (> /dev/sd*, > /etc/)', re: />\s*\/dev\/(sd|nvme|vd|hd)|>\s*\/etc\/[a-zA-Z0-9_.-]+/, desc: '重定向覆盖块设备或系统配置会损坏系统' },
  { name: '系统权限全放开 (chmod -R 777 /)', re: /\bchmod\s+[^;&|\n]*-R[^;&|\n]*777\s+\//, desc: '递归修改根目录权限极其危险' },
  { name: '递归修改属主 (chown -R ... /)', re: /\bchown\s+[^;&|\n]*-R[^;&|\n]+\s+\/(\s|$|[;&|])/, desc: '递归修改根目录属主可能破坏系统' },
  { name: '防火墙清空 (iptables -F / nft flush)', re: /\biptables\s+(-[a-zA-Z]*F[a-zA-Z]*|--flush)\b|\bnft\s+flush\s+ruleset\b/, desc: '清空防火墙规则可能暴露内网或中断网络' },
  { name: 'fork 炸弹', re: /:\(\)\s*\{\s*:\|:&\s*\}/, desc: 'fork 炸弹会耗尽服务器资源' },
  { name: '数据库破坏性语句 (DROP / TRUNCATE)', re: /\b(DROP\s+(DATABASE|TABLE|SCHEMA)|TRUNCATE\s+TABLE)\b/i, desc: '删除数据库或表将造成不可逆数据丢失' }
]

function getGuardConfig() {
  const cfg = (config.data() && config.data().command_guard) || {}
  return {
    enabled: cfg.enabled !== false,
    mode: cfg.mode === 'whitelist' ? 'whitelist' : 'blacklist',
    black: Array.isArray(cfg.black) ? cfg.black : [],
    white: Array.isArray(cfg.white) ? cfg.white : [],
    confirm_ttl: 300
  }
}

function testUserPattern(pattern, cmd) {
  const p = String(pattern || '').trim()
  if (!p) return false
  if (p.startsWith('re:')) {
    try { return new RegExp(p.slice(3), 'i').test(cmd) } catch (e) { return false }
  }
  return cmd.toLowerCase().includes(p.toLowerCase())
}

function splitSegments(cmd) {
  return String(cmd || '').split(/[\n;|&]+/).map((s) => s.trim()).filter(Boolean)
}

function inspectCommand(command) {
  const cfg = getGuardConfig()
  const cmd = String(command || '').trim()
  if (!cfg.enabled || !cmd) return { blocked: false, reasons: [], mode: cfg.mode }

  const segments = splitSegments(cmd)
  if (cfg.mode === 'whitelist') {
    if (!cfg.white.length) {
      return { blocked: true, reasons: ['已开启白名单模式，但白名单规则为空（所有命令需确认）'], mode: cfg.mode }
    }
    const miss = segments.filter((seg) => !cfg.white.some((w) => testUserPattern(w, seg)))
    if (miss.length) {
      return {
        blocked: true,
        reasons: miss.slice(0, 5).map((s) => `未命中白名单: ${s.length > 80 ? s.slice(0, 80) + '…' : s}`),
        mode: cfg.mode
      }
    }
    return { blocked: false, reasons: [], mode: cfg.mode }
  }

  const reasons = []
  const hitNames = new Set()
  for (const r of BUILTIN_DANGEROUS) {
    if (r.re.test(cmd) && !hitNames.has(r.name)) {
      hitNames.add(r.name)
      reasons.push(`${r.name}：${r.desc}`)
    }
  }
  for (const seg of segments) {
    for (const rule of cfg.black) {
      if (testUserPattern(rule, seg)) {
        reasons.push(`自定义黑名单命中: ${rule} → ${seg.length > 80 ? seg.slice(0, 80) + '…' : seg}`)
      }
    }
  }
  return { blocked: reasons.length > 0, reasons: [...new Set(reasons)].slice(0, 8), mode: cfg.mode }
}

// 确认挑战池：内存保存（重启即失效，防止跨重启重放）
const confirmChallenges = new Map()

function cleanChallenges() {
  const now = Date.now()
  for (const [k, v] of confirmChallenges) {
    if (!v || v.expires < now) confirmChallenges.delete(k)
  }
}

function hashText(s) {
  return crypto.createHash('sha256').update(String(s || '')).digest('hex')
}

/**
 * 签发一次性确认令牌，绑定：操作者账号、目标范围摘要、动作类型、完整操作内容摘要
 */
function issueChallenge({ account, scopeHash, action, contentHash }) {
  cleanChallenges()
  const token = crypto.randomBytes(24).toString('hex')
  confirmChallenges.set(token, {
    account: String(account || ''),
    scopeHash: String(scopeHash || ''),
    action: String(action || ''),
    contentHash: String(contentHash || ''),
    expires: Date.now() + getGuardConfig().confirm_ttl * 1000
  })
  return { token, expires_in: getGuardConfig().confirm_ttl }
}

function consumeChallenge(token, { account, scopeHash, action, contentHash }) {
  if (!token) return false
  const rec = confirmChallenges.get(String(token))
  if (!rec) return false
  confirmChallenges.delete(token) // 无论成败都原子消费一次
  if (rec.expires < Date.now()) return false
  return rec.account === String(account || '')
    && rec.scopeHash === String(scopeHash || '')
    && rec.action === String(action || '')
    && rec.contentHash === String(contentHash || '')
}

// 兼容旧内部封装：issueConfirmToken 返回 { token } 结构对象信息；batch 与编排统一用带上下文的消费校验
function issueConfirmToken(command, userId, scopeHash = '', action = 'exec') {
  return issueChallenge({
    account: userId,
    scopeHash,
    action,
    contentHash: hashText(command)
  }).token
}

function verifyConfirmToken(token, command, { account = '', scopeHash = '', action = 'exec' } = {}) {
  return consumeChallenge(token, { account, scopeHash, action, contentHash: hashText(command) })
}

function guardOrReject(ctx, command, { scopeHash = '', scopeExtra = '', action = 'exec' } = {}) {
  const result = inspectCommand(command)
  if (!result.blocked) return true
  const body = ctx.request.body || {}
  const token = body.confirm_token || ctx.get('x-confirm-token')
  const account = (ctx.authData && ctx.authData.account) || ''

  if (consumeChallenge(token, { account, scopeHash, action, contentHash: hashText(command) })) {
    return true
  }

  ctx.status = 409
  ctx.body = {
    status: 409,
    message: '检测到高危命令，需二次确认后才能下发',
    data: {
      need_confirm: true,
      mode: result.mode,
      reasons: result.reasons,
      preview: String(command || '').slice(0, 1500),
      content_hash: hashText(command),
      scope_hash: scopeHash,
      scope_extra: typeof scopeExtra === 'string' ? scopeExtra : undefined,
      action
    }
  }
  return false
}

module.exports = {
  inspectCommand,
  guardOrReject,
  issueChallenge,
  consumeChallenge,
  issueConfirmToken,
  verifyConfirmToken,
  getGuardConfig,
  hashText
}
