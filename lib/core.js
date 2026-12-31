/**
 * dsh-balance-relay core helpers.
 *
 * Pure-ish helpers (filesystem + time only, no DSH host dependency) so the
 * plugin behaviour can be unit tested without a running DSH.
 */
import {
  readFileSync, statSync, readdirSync, mkdirSync, writeFileSync,
  renameSync, appendFileSync, unlinkSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join, dirname } from 'node:path'
import { randomUUID } from 'node:crypto'

export const DEFAULTS = Object.freeze({
  lowFloor: 5,
  fastMinutes: 30,
  cooldownMinutes: 360,
  rechargeJump: 0.2,
  staleMinutes: 10,
  pollSeconds: 30,
  wakeModel: true,
  reminderName: '小鲸',
  excludeSessionGroups: ['dsh-douyin-duty', 'dsh-bili-duty', 'dsh-im'],
})

const BURN_WINDOW_MS = 25 * 60 * 1000
const BURN_FRESH_MS = 15 * 60 * 1000
const MAX_LOG_BYTES = 256 * 1024

function pick(value, fallback) {
  return value === undefined || value === null || value === '' ? fallback : value
}

function num(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

export function expandHome(value, home = homedir()) {
  const s = String(value ?? '')
  if (s === '~') return home
  if (s.startsWith('~/') || s.startsWith('~\\')) return join(home, s.slice(2))
  return s
}

/**
 * Turn the raw DSH plugin config into concrete paths and numbers.
 * Empty strings mean "use the default", which keeps the shipped schema simple.
 */
export function resolveConfig(raw = {}, env = process.env, home = homedir()) {
  const cfg = raw && typeof raw === 'object' ? raw : {}
  const dshHome = String(env.DSH_HOME || join(home, '.dsh'))
  const stateFile = expandHome(pick(cfg.stateFile, join(dshHome, 'balance-watch', 'state.json')), home)
  const watchLog = expandHome(pick(cfg.watchLog, join(dirname(stateFile), 'watch.log')), home)
  const relayDir = expandHome(pick(cfg.relayDir, join(dshHome, 'balance-relay')), home)
  const sessionsRoot = expandHome(pick(cfg.sessionsRoot, join(dshHome, 'sessions')), home)
  const excludes = Array.isArray(cfg.excludeSessionGroups)
    ? cfg.excludeSessionGroups.map(String).filter(Boolean)
    : [...DEFAULTS.excludeSessionGroups]
  return {
    stateFile,
    watchLog,
    relayDir,
    sessionsRoot,
    excludeSessionGroups: excludes,
    lowFloor: num(pick(cfg.lowFloor, DEFAULTS.lowFloor), DEFAULTS.lowFloor),
    fastMinutes: num(pick(cfg.fastMinutes, DEFAULTS.fastMinutes), DEFAULTS.fastMinutes),
    cooldownMinutes: num(pick(cfg.cooldownMinutes, DEFAULTS.cooldownMinutes), DEFAULTS.cooldownMinutes),
    rechargeJump: num(pick(cfg.rechargeJump, DEFAULTS.rechargeJump), DEFAULTS.rechargeJump),
    staleMinutes: num(pick(cfg.staleMinutes, DEFAULTS.staleMinutes), DEFAULTS.staleMinutes),
    pollSeconds: Math.max(1, num(pick(cfg.pollSeconds, DEFAULTS.pollSeconds), DEFAULTS.pollSeconds)),
    wakeModel: cfg.wakeModel === undefined || cfg.wakeModel === null ? DEFAULTS.wakeModel : Boolean(cfg.wakeModel),
    reminderName: String(pick(cfg.reminderName, DEFAULTS.reminderName)),
  }
}

/**
 * Read one balance state file.
 * Expected shape: { "lastBalance": number, "lastCheckAt": epoch ms }
 * `lastCheckAt` may also be epoch seconds; a missing timestamp falls back to
 * the file mtime so hand-written state files still work.
 */
export function readStateFile(file) {
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch (e) {
    return { ok: false, reason: e && e.code === 'ENOENT' ? 'missing' : 'unreadable' }
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
  let doc
  try {
    doc = JSON.parse(text)
  } catch {
    return { ok: false, reason: 'invalid' }
  }
  if (!doc || typeof doc !== 'object') return { ok: false, reason: 'invalid' }
  const balance = Number(doc.lastBalance)
  if (!Number.isFinite(balance)) return { ok: false, reason: 'invalid' }
  let checkedAt = Number(doc.lastCheckAt)
  if (!Number.isFinite(checkedAt)) {
    try {
      checkedAt = statSync(file).mtimeMs
    } catch {
      return { ok: false, reason: 'invalid' }
    }
  }
  if (checkedAt > 0 && checkedAt < 1e12) checkedAt *= 1000
  return { ok: true, balance, checkedAt }
}

export function isStale(checkedAt, now, staleMinutes) {
  const age = now - checkedAt
  return age > staleMinutes * 60 * 1000 || age < -60 * 1000
}

/**
 * Estimate spending speed from the watcher log. It understands both the
 * watcher's own `time ok balance=12.34` lines and older logs already on disk.
 */
export function estimateBurn(logText, now) {
  const lines = String(logText || '').split(/\r?\n/).filter(Boolean).slice(-40)
  const points = []
  const re = /^(\S+)\s+ok balance=([\d.]+)/
  for (const line of lines) {
    const m = re.exec(line)
    if (!m) continue
    const t = Date.parse(m[1])
    const b = Number(m[2])
    if (Number.isFinite(t) && Number.isFinite(b)) points.push({ t, b })
  }
  if (points.length < 2) return null
  let recent = points.filter((p) => now - p.t <= BURN_WINDOW_MS)
  if (recent.length < 2) recent = points.slice(-2)
  const first = recent[0]
  const last = recent[recent.length - 1]
  const minutes = (last.t - first.t) / 60000
  if (!(minutes > 0)) return null
  const perMin = (first.b - last.b) / minutes
  if (!(perMin > 0)) return null
  return { perMin, fresh: now - last.t < BURN_FRESH_MS }
}

export function evaluateLowBalance({ balance, now, relayState, burn, cfg }) {
  const minutesLeft = burn && burn.perMin > 0 ? balance / burn.perMin : Infinity
  const fastBurn = Boolean(
    burn && burn.fresh && Number.isFinite(minutesLeft) && minutesLeft <= cfg.fastMinutes,
  )
  const low = balance <= cfg.lowFloor || fastBurn
  const last = Number(relayState && relayState.lastDeliveredAt) || 0
  if (!low) return { shouldRemind: false, reason: 'sufficient', etaMinutes: minutesLeft }
  if (last && now - last < cfg.cooldownMinutes * 60 * 1000) {
    return { shouldRemind: false, reason: 'cooldown', etaMinutes: minutesLeft }
  }
  return {
    shouldRemind: true,
    reason: fastBurn && balance > cfg.lowFloor ? 'fast-burn' : 'low-floor',
    etaMinutes: minutesLeft,
  }
}

/**
 * Recharge detection: balance jumped up by at least `rechargeJump` since the
 * previous reading means a top-up happened, so the current low-balance round
 * ends and a future dip may remind again.
 */
export function applyRechargeReset(relayState, balance, cfg) {
  const prev = relayState.lastSeenBalance
  let reset = false
  if (Number.isFinite(prev) && balance > prev + cfg.rechargeJump) {
    if (Number(relayState.lastDeliveredAt) > 0) reset = true
    relayState.lastDeliveredAt = 0
  }
  relayState.lastSeenBalance = balance
  return reset
}

export function readRelayState(file) {
  let doc = null
  try {
    let text = readFileSync(file, 'utf8')
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
    doc = JSON.parse(text)
  } catch {
    doc = null
  }
  const src = doc && typeof doc === 'object' ? doc : {}
  const seen = Number(src.lastSeenBalance)
  const last = Number(src.lastBalance)
  return {
    ...src,
    lastDeliveredAt: Number(src.lastDeliveredAt) || 0,
    lastSeenBalance: Number.isFinite(seen) ? seen : null,
    lastBalance: Number.isFinite(last) ? last : null,
  }
}

export function writeJsonAtomic(file, value) {
  mkdirSync(dirname(file), { recursive: true })
  const text = JSON.stringify(value, null, 2)
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tmp, text, 'utf8')
  try {
    renameSync(tmp, file)
  } catch {
    writeFileSync(file, text, 'utf8')
    try {
      unlinkSync(tmp)
    } catch {
      /* ignore */
    }
  }
}

/** Append a log line, rotating to `<file>.1` when the file grows past maxBytes. */
export function appendLog(file, message, maxBytes = MAX_LOG_BYTES) {
  try {
    mkdirSync(dirname(file), { recursive: true })
    try {
      const st = statSync(file)
      if (st.size > maxBytes) {
        const old = `${file}.1`
        try {
          unlinkSync(old)
        } catch {
          /* no old file */
        }
        renameSync(file, old)
      }
    } catch {
      /* no log yet */
    }
    appendFileSync(file, `${new Date().toISOString()} ${message}\n`)
  } catch {
    /* logging must never break the relay */
  }
}

export function buildReminderText({ balance, etaMinutes, wakeModel, reminderName = '小鲸' }) {
  const amount = Number(balance).toFixed(2)
  const eta = Number.isFinite(etaMinutes) && etaMinutes >= 0
    ? `，按最近花钱速度估计还能撑约 ${Math.max(0, Math.round(etaMinutes))} 分钟`
    : ''
  const instruction = wakeModel
    ? '请在这里用一两句话告诉老大饭卡快没钱了、提醒他充值，尽量简短，不用做别的事。'
    : '下次对话时若合适，用一两句话提醒老大饭卡快没钱了、记得充值；不必专门展开。'
  return `【${reminderName}·余额提醒】饭卡只剩 ¥${amount}${eta}。`
    + `（这是本地余额监视器自动送进来的提醒，不消耗额度去查询；${instruction}）`
}

export function makeUserMessage(text, now = Date.now()) {
  const id = globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function'
    ? globalThis.crypto.randomUUID()
    : randomUUID()
  return {
    id,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user', rpcId: `balance-relay-${now}`, clientTimeZone: 'Asia/Shanghai' },
  }
}

/**
 * Pick the most recently active top-level live agent from a flat list.
 * Falls back to `null` when recency has no match; callers handle fallbacks.
 */
export function pickByRecency(list, recency) {
  const live = (Array.isArray(list) ? list : [])
    .filter((a) => a && typeof a.followup === 'function' && !a.parentAgent)
  let best = null
  let bestT = 0
  for (const a of live) {
    const t = Number(recency && recency.get ? recency.get(String(a.id)) || 0 : 0)
    if (t > bestT) {
      bestT = t
      best = a
    }
  }
  return best
}

/**
 * Map session id -> most recent file mtime under that session's directory.
 * Does not assume a particular session file name (v4 zstd today, v5 tomorrow).
 */
export function sessionRecency(sessionsRoot, excludeSessionGroups = []) {
  const map = new Map()
  let groups = []
  try {
    groups = readdirSync(sessionsRoot, { withFileTypes: true })
  } catch {
    return map
  }
  for (const group of groups) {
    if (!group.isDirectory()) continue
    if (excludeSessionGroups.some((x) => group.name.includes(x))) continue
    const groupDir = join(sessionsRoot, group.name)
    let children = []
    try {
      children = readdirSync(groupDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const ent of children) {
      if (!ent.isDirectory()) continue
      const sdir = join(groupDir, ent.name)
      let mtime = 0
      try {
        mtime = statSync(sdir).mtimeMs
      } catch {
        mtime = 0
      }
      try {
        for (const f of readdirSync(sdir, { withFileTypes: true })) {
          if (!f.isFile()) continue
          try {
            const mt = statSync(join(sdir, f.name)).mtimeMs
            if (mt > mtime) mtime = mt
          } catch {
            /* ignore */
          }
        }
      } catch {
        /* ignore */
      }
      if (mtime) map.set(ent.name, mtime)
    }
  }
  return map
}
