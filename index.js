/**
 * dsh-balance-relay
 * ---------------------------------------------------------------------------
 * 读一份本地的余额状态文件（state.json），余额快没了就把一条提醒递进最近
 * 活跃的 DSH 对话，让小鲸在聊天里主动开口。
 *
 * 插件本身不访问网络、不查余额、不持有凭据；真正查余额的是可选的
 * watch/balance-watch.mjs（或者任何能写出同格式 state.json 的程序）。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  applyRechargeReset,
  appendLog,
  buildReminderText,
  estimateBurn,
  evaluateLowBalance,
  isStale,
  makeUserMessage,
  pickByRecency,
  readRelayState,
  readStateFile,
  resolveConfig,
  sessionRecency,
  writeJsonAtomic,
} from './lib/core.js'

/**
 * schemastery is normally available from the DSH profile tree. When this
 * package is installed as a `link:` from outside node_modules a bare import
 * may not reach it, so fall back to the profile path. If it cannot be loaded
 * the plugin still runs; it only loses the settings schema.
 */
async function loadSchemastery() {
  const tryImport = async (spec) => {
    try {
      const m = await import(spec)
      return m && m.default ? m.default : null
    } catch {
      return null
    }
  }
  const direct = await tryImport('@deepseek-ai/schemastery')
  if (direct) return direct
  const explicit = process.env.DSH_SCHEMASTERY_PATH
  if (explicit && existsSync(explicit)) {
    const z = await tryImport(pathToFileURL(explicit).href)
    if (z) return z
  }
  const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')
  let profiles = []
  try {
    profiles = readdirSync(join(dshHome, 'profiles'), { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
  } catch {
    profiles = []
  }
  for (const profile of profiles) {
    for (const rel of ['lib/index.mjs', 'lib/index.js', 'dist/index.mjs']) {
      const p = join(dshHome, 'profiles', profile, 'node_modules', '@deepseek-ai', 'schemastery', ...rel.split('/'))
      if (!existsSync(p)) continue
      const z = await tryImport(pathToFileURL(p).href)
      if (z) return z
    }
  }
  return null
}

const z = await loadSchemastery()

export const name = 'dsh-balance-relay'
export const inject = []
export const Config = z
  ? z.object({
    stateFile: z.string().default(''),
    watchLog: z.string().default(''),
    relayDir: z.string().default(''),
    sessionsRoot: z.string().default(''),
    lowFloor: z.number().default(5),
    fastMinutes: z.number().default(30),
    cooldownMinutes: z.number().default(360),
    rechargeJump: z.number().default(0.2),
    staleMinutes: z.number().default(10),
    pollSeconds: z.number().default(30),
    excludeSessionGroups: z.array(z.string()).default(['dsh-douyin-duty', 'dsh-bili-duty', 'dsh-im']),
    wakeModel: z.boolean().default(true),
    reminderName: z.string().default('小鲸'),
  })
  : undefined

function readBurn(file, now) {
  try {
    return estimateBurn(readFileSync(file, 'utf8'), now)
  } catch {
    return null
  }
}

function liveAgents(agents) {
  return Array.isArray(agents) ? agents : []
}

/**
 * Build a relay without starting timers. `apply()` uses this; tests call
 * `tick()` directly against a fake ctx.
 */
export function createRelay(ctx, rawConfig = {}, options = {}) {
  const cfg = options.cfg || resolveConfig(rawConfig || {}, options.env, options.home)
  const now = typeof options.now === 'function' ? options.now : () => Date.now()
  const relayStatePath = join(cfg.relayDir, 'state.json')
  const relayLogPath = join(cfg.relayDir, 'relay.log')
  let relayState = readRelayState(relayStatePath)
  let busy = false
  let lastStatus = ''
  let interval = null
  let first = null

  const log = (message) => appendLog(relayLogPath, message)

  const chooseTarget = () => {
    let agentsSvc = null
    try {
      agentsSvc = ctx.get('agents')
    } catch {
      agentsSvc = null
    }
    if (!agentsSvc) return null
    let list = []
    try {
      list = liveAgents(agentsSvc.list())
    } catch {
      list = []
    }
    const recency = sessionRecency(cfg.sessionsRoot, cfg.excludeSessionGroups)
    const byRecency = pickByRecency(list, recency)
    if (byRecency) return byRecency
    try {
      const roots = typeof agentsSvc.roots === 'function' ? (agentsSvc.roots() || []) : []
      for (let i = roots.length - 1; i >= 0; i -= 1) {
        const r = roots[i]
        if (r && typeof r.followup === 'function') return r
      }
    } catch {
      /* optional API */
    }
    const live = list.filter((a) => a && typeof a.followup === 'function' && !a.parentAgent)
    return live.length ? live[live.length - 1] : null
  }

  const tick = () => {
    if (busy) return { delivered: false, reason: 'busy' }
    busy = true
    try {
      const at = now()
      const st = readStateFile(cfg.stateFile)
      if (!st.ok) {
        if (lastStatus !== st.reason) log(`skip: balance state ${st.reason} (${cfg.stateFile})`)
        lastStatus = st.reason
        return { delivered: false, reason: st.reason }
      }
      if (isStale(st.checkedAt, at, cfg.staleMinutes)) {
        if (lastStatus !== 'stale') {
          log(`skip: stale balance state (${Math.max(0, Math.round((at - st.checkedAt) / 1000))}s old; limit ${cfg.staleMinutes}m)`)
        }
        lastStatus = 'stale'
        return { delivered: false, reason: 'stale' }
      }

      const balance = st.balance
      const burn = readBurn(cfg.watchLog, at)
      const reset = applyRechargeReset(relayState, balance, cfg)
      if (reset) log(`recharge detected; cooldown reset (balance=${balance.toFixed(2)})`)

      const decision = evaluateLowBalance({ balance, now: at, relayState, burn, cfg })
      if (!decision.shouldRemind) {
        lastStatus = decision.reason
        if (reset) {
          relayState.lastBalance = balance
          try {
            writeJsonAtomic(relayStatePath, relayState)
          } catch (e) {
            log(`state write failed: ${e && e.message ? e.message : e}`)
          }
        }
        return { delivered: false, reason: decision.reason }
      }

      const target = chooseTarget()
      if (!target) {
        if (lastStatus !== 'no-target') log('no active conversation to deliver the reminder to')
        lastStatus = 'no-target'
        return { delivered: false, reason: 'no-target' }
      }

      const text = buildReminderText({
        balance,
        etaMinutes: decision.etaMinutes,
        wakeModel: cfg.wakeModel,
        reminderName: cfg.reminderName,
      })
      const msg = makeUserMessage(text, at)
      try {
        if (cfg.wakeModel) {
          target.followup(msg)
        } else if (typeof target.inject === 'function') {
          target.inject(msg)
        } else {
          log('deliver failed: wakeModel=false needs agent.inject(), which the selected agent lacks')
          return { delivered: false, reason: 'no-inject' }
        }
      } catch (e) {
        log(`deliver failed: ${e && e.message ? e.message : e}`)
        lastStatus = 'deliver-failed'
        return { delivered: false, reason: 'deliver-failed' }
      }

      relayState.lastDeliveredAt = at
      relayState.lastBalance = balance
      relayState.lastSeenBalance = balance
      relayState.etaMinutes = Number.isFinite(decision.etaMinutes) ? Math.round(decision.etaMinutes) : null
      try {
        writeJsonAtomic(relayStatePath, relayState)
      } catch (e) {
        log(`state write failed: ${e && e.message ? e.message : e}`)
      }
      const eta = Number.isFinite(decision.etaMinutes) ? `${Math.round(decision.etaMinutes)}m` : '?'
      log(`delivered balance=${balance.toFixed(2)} eta=${eta} session=${target.id || ''} mode=${cfg.wakeModel ? 'followup' : 'inject'}`)
      lastStatus = 'delivered'
      return { delivered: true, reason: decision.reason, sessionId: target.id }
    } catch (e) {
      log(`ERR ${e && e.stack ? e.stack : e}`)
      return { delivered: false, reason: 'error' }
    } finally {
      busy = false
    }
  }

  const start = () => {
    if (interval) return
    interval = setInterval(tick, Math.max(1, cfg.pollSeconds) * 1000)
    if (typeof interval.unref === 'function') interval.unref()
    first = setTimeout(tick, options.firstDelayMs ?? 8000)
    if (typeof first.unref === 'function') first.unref()
    log(`balance-relay ready stateFile=${cfg.stateFile} watchLog=${cfg.watchLog} relayDir=${cfg.relayDir} lowFloor=${cfg.lowFloor} wakeModel=${cfg.wakeModel}`)
  }

  const stop = () => {
    if (interval) clearInterval(interval)
    if (first) clearTimeout(first)
    interval = null
    first = null
  }

  return {
    cfg,
    tick,
    start,
    stop,
    log,
    state: () => relayState,
    paths: { relayStatePath, relayLogPath },
  }
}

export function apply(ctx, config = {}) {
  const relay = createRelay(ctx, config || {})
  relay.start()
  ctx.effect(() => () => relay.stop(), 'balance-relay: 余额提醒定时器')
}
