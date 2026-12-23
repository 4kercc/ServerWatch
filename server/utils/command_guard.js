const crypto = require('crypto')
const config = require('../config')

// 高危命令拦截：支持黑名单模式（命中拦截）与白名单模式（未命中白名单即拦截）
// 所有拦截规则在后端执行，前端弹窗二次确认后携带一次性 confirm_token 放行

const BUILTIN_DANGEROUS = [
  { name: '递归强制删除 (rm -rf)', re: /(^|[\s;|&(])rm\s+(-[a-zA-Z]*[rf][a-zA-Z]*\s+){1,}[^\s;&|]*(\s|$|[;&|])/, desc: '强制删除文件/目录可能导致数据丢失' },
  { name: 'rm 删除根目录或关键目录', re: /\brm\s+[^;&|\n]*\s\/(\s|$|[;&|])|\brm\s+-[a-zA-Z]*r[a-zA-Z]*\s+\/(etc|usr|var|boot|bin|sbin|lib|root|home)(\s|$|\/)/, desc: '删除系统根或关键目录' },
  { name: '磁盘格式化 (mkfs)', re: /\bmkfs(\.[a-z0-9]+)?\b/, desc: '格式化文件系统将清空整块磁盘数据' },
  { name: '磁盘分区操作 (fdisk/parted/sgdisk/dd 写盘)', re: /\b(fdisk|sfdisk|sgdisk|parted)\b|\bdd\s+[^;&|\n]*of=\/dev\/(sd|nvme|vd|hd)/, desc: '分区或裸写磁盘会破坏数据' },
  { name: '关机/重启 (shutdown/reboot/poweroff/halt/init 0|6)', re: /(^|[\s;|&(])(shutdown|reboot|poweroff|halt)\b|(^|[\s;|&(])init\s+[06](\s|$|[;&|])/, desc: '重启或关闭服务器会导致业务中断' },
  { name: '自杀式进程终止 (kill -9 -1 / killall / pkill)', re: /\bkill\s+[^;&|\n]*\s-1(\s|$|[;&|])|\b(killall|pkill)\s+-9\b/, desc: '强制终止进程可能影响系统核心服务' },
  { name: '清空文件系统内容 (> /dev/sd*, > /etc/)', re: />\s*\/dev\/(sd|nvme|vd|hd)|>\s*\/etc\/[a-zA-Z0-9_.-]+/, desc: '重定向覆盖块设备或系统配置会损坏系统' },
  { name: '系统权限全放开 (chmod -R 777 /)', re: /\bchmod\s+[^;&|\n]*-R[^;&|\n]*777\s+\//, desc: '递归修改根目录权限极其危险' },
  { name: '递归修改属主 (chown -R ... /)', re: /\bchown\s+[^;&|\n]*-R[^;&|\n]+\s+\/(\s|$|[;&|])/, desc: '递归修改根目录属主可能破坏系统' },
  { name: '防火墙清空 (iptables -F / nft flush)', re: /\biptables\s+(-[a-zA-Z]*F[a-zA-Z]*|--flush)\b|\bnft\s+flush\s+ruleset\b/, desc: '清空防火墙规则可能暴露内网或中断网络' },
  { name: 'fork 炸弹', re: /:\(\)\s*\{\s*:\|:&\s*\}/, desc: 'fork 炸弹会耗尽服务器资源' },
  { name: '数据库全表/全库删除 (DROP TABLE / DROP DATABASE)', re: /\b(DROP\s+(DATABASE|TABLE|SCHEMA)|TRUNCATE\s+TABLE)\b/i, desc: '删除数据库或表将造成不可逆数据丢失' }
]

function getGuardConfig() {
  const cfg = config.data() || {}
  const g = cfg.command_guard || {}
  return {
    enabled: g.enabled !== false, // 默认开启拦截
    mode: g.mode === 'whitelist' ? 'whitelist' : 'blacklist',
    black: Array.isArray(g.black) ? g.black : [],
    white: Array.isArray(g.white) ? g.white : [],
    confirm_ttl: Math.max(60, Math.min(3600, parseInt(g.confirm_ttl, 10) || 300))
  }
}

function testUserPattern(pattern, cmd) {
  const p = String(pattern || '').trim()
  if (!p) return false
  // 以 re: 开头视为正则
  if (p.startsWith('re:')) {
    try { return new RegExp(p.slice(3), 'i').test(cmd) } catch (e) { return false }
  }
  // 否则按子串包含匹配（不区分大小写）
  return cmd.toLowerCase().includes(p.toLowerCase())
}

// 把一条命令按连接符拆成独立小命令（简单可靠，避免 || 管道误判）
function splitSegments(cmd) {
  return String(cmd || '').split(/[\n;|&]+/).map((s) => s.trim()).filter(Boolean)
}

/**
 * 检查命令是否命中高危规则
 * 返回 { blocked: boolean, reasons: string[], mode: string }
 */
function inspectCommand(command) {
  const cfg = getGuardConfig()
  const cmd = String(command || '').trim()
  if (!cfg.enabled || !cmd) return { blocked: false, reasons: [], mode: cfg.mode }

  const segments = splitSegments(cmd)

  if (cfg.mode === 'whitelist') {
    if (!cfg.white.length) {
      return { blocked: true, reasons: ['已开启白名单模式，但白名单规则为空（任何命令都会被拦截）'], mode: cfg.mode }
    }
    const miss = []
    for (const seg of segments) {
      const inWhite = cfg.white.some((w) => testUserPattern(w, seg))
      if (!inWhite) miss.push(seg)
    }
    if (miss.length) {
      return {
        blocked: true,
        reasons: miss.slice(0, 5).map((s) => `未命中白名单: ${s.length > 80 ? s.slice(0, 80) + '…' : s}`),
        mode: cfg.mode
      }
    }
    return { blocked: false, reasons: [], mode: cfg.mode }
  }

  // 黑名单模式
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

// 一次性确认令牌：确认后同一次批量下发免重复弹窗，过期失效，绑定命令内容防篡改
const confirmTokens = new Map()

function issueConfirmToken(command, userId) {
  const now = Date.now()
  for (const [k, v] of confirmTokens) {
    if (!v || v.expires < now) confirmTokens.delete(k)
  }
  const token = crypto.randomBytes(24).toString('hex')
  confirmTokens.set(token, {
    hash: crypto.createHash('sha256').update(String(command || '')).digest('hex'),
    user: userId || 'admin',
    expires: now + getGuardConfig().confirm_ttl * 1000
  })
  return token
}

function verifyConfirmToken(token, command) {
  if (!token) return false
  const rec = confirmTokens.get(String(token))
  if (!rec) return false
  confirmTokens.delete(token) // 一次性，验证后立即作废
  if (rec.expires < Date.now()) return false
  const hash = crypto.createHash('sha256').update(String(command || '')).digest('hex')
  return rec.hash === hash
}

/**
 * 在控制器中检查并处理二次确认：
 * 命中拦截且未携带有效 confirm_token 时，写入 HTTP 409 + data.need_confirm=true 并返回 false
 */
function guardOrReject(ctx, command, confirmToken) {
  const result = inspectCommand(command)
  if (!result.blocked) return true
  if (verifyConfirmToken(confirmToken, command)) return true

  ctx.status = 409
  ctx.body = {
    status: 409,
    message: '检测到高危命令，需二次确认后才能下发',
    data: {
      need_confirm: true,
      mode: result.mode,
      reasons: result.reasons,
      preview: String(command || '').slice(0, 1500),
      command_full: String(command || '')
    }
  }
  return false
}

module.exports = { inspectCommand, guardOrReject, issueConfirmToken, verifyConfirmToken, getGuardConfig }
