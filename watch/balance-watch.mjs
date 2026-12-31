#!/usr/bin/env node
// dsh-balance-relay · optional balance watcher (Windows-friendly, pure Node >= 22).
//
// It checks the DeepSeek account balance, writes state.json for the DSH
// plugin, and can optionally send a toast and/or a message through another
// tool. It never prints or logs the account token.
//
// Usage:
//   node balance-watch.mjs                         # one check, write state, notify if low
//   node balance-watch.mjs --rounds=2               # check, wait 30s, check again (for a 1-minute task)
//   node balance-watch.mjs --dry-run                # print the balance, write/notify nothing
//   node balance-watch.mjs --test-toast             # show a test toast (Windows only)
//   BALANCE_WATCH_CONFIG=/path/config.json ...
//   DEEPSEEK_TOKEN=... node balance-watch.mjs       # token from env instead of credentials file
//
// All personal values (token, recipients, tool paths) belong in config.json
// next to this file (or the file given by --config / BALANCE_WATCH_CONFIG),
// never in this source file.
import {
  readFileSync, writeFileSync, mkdirSync, appendFileSync, statSync,
  existsSync, unlinkSync, renameSync,
} from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'

const __dirname = dirname(fileURLToPath(import.meta.url))
const argv = process.argv.slice(2)
const flag = (name) => argv.includes(`--${name}`)
const opt = (name) => {
  const prefix = `--${name}=`
  const hit = argv.find((a) => a.startsWith(prefix))
  return hit ? hit.slice(prefix.length) : undefined
}

const DRY_RUN = flag('dry-run')
const TEST_TOAST = flag('test-toast') || process.env.BALANCE_WATCH_TEST === '1'
const ROUNDS = Math.max(1, Number(opt('rounds') || process.env.BALANCE_WATCH_ROUNDS || 1) || 1)
const ROUND_INTERVAL_MS = 30 * 1000

function expand(value) {
  const s = String(value ?? '')
  if (!s) return s
  if (s === '~') return homedir()
  if (s.startsWith('~/') || s.startsWith('~\\')) return join(homedir(), s.slice(2))
  return s
}

function loadJson(file) {
  try {
    let text = readFileSync(file, 'utf8')
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
    return JSON.parse(text)
  } catch (e) {
    if (e && e.code !== 'ENOENT') console.error(`config read failed (${file}): ${e.message}`)
    return {}
  }
}

const configFile = expand(opt('config') || process.env.BALANCE_WATCH_CONFIG || join(__dirname, 'config.json'))
const config = loadJson(configFile)
const toastRaw = config.toast && typeof config.toast === 'object' ? config.toast : {}
const dmRaw = config.dm && typeof config.dm === 'object' ? config.dm : {}
const apiRaw = config.api && typeof config.api === 'object' ? config.api : {}
const credRaw = config.credentials && typeof config.credentials === 'object' ? config.credentials : {}

const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')
const stateDir = expand(opt('state-dir') || process.env.BALANCE_WATCH_DIR || config.stateDir || __dirname)
const STATE_FILE = join(stateDir, 'state.json')
const LOG_FILE = join(stateDir, 'watch.log')
const LOCK_FILE = join(stateDir, 'lock')

const TOAST = {
  enabled: toastRaw.enabled !== false,
  threshold: Number(toastRaw.threshold ?? 0.5),
  cooldownMinutes: Number(toastRaw.cooldownMinutes ?? 360),
}
const DM = {
  enabled: dmRaw.enabled === true,
  threshold: Number(dmRaw.threshold ?? 2),
  cooldownMinutes: Number(dmRaw.cooldownMinutes ?? 360),
  retryMinutes: Number(dmRaw.retryMinutes ?? 5),
  tool: expand(dmRaw.tool || ''),
  cwd: expand(dmRaw.cwd || ''),
  to: String(dmRaw.to || ''),
  toId: String(dmRaw.toId || ''),
  textTemplate: String(dmRaw.textTemplate || '饭卡只剩 ¥{balance} 了，记得充就行。'),
  timeoutMs: Number(dmRaw.timeoutMs ?? 240000),
}
const API = {
  url: String(apiRaw.url || 'https://platform.deepseek.com/api/v0/users/get_user_summary'),
  timeoutMs: Number(apiRaw.timeoutMs ?? 20000),
  clientVersion: String(apiRaw.clientVersion || '0.4.0-rc.2'),
}
const CRED = {
  file: expand(credRaw.file || process.env.DEEPSEEK_CREDENTIALS_FILE || join(dshHome, '.credentials.yaml')),
  accountKey: String(credRaw.accountKey || 'deepseek-account-platform/default:'),
}

function log(line) {
  try {
    try {
      if (statSync(LOG_FILE).size > 200 * 1024) {
        try { unlinkSync(`${LOG_FILE}.1`) } catch { /* none */ }
        renameSync(LOG_FILE, `${LOG_FILE}.1`)
      }
    } catch { /* no log yet */ }
    mkdirSync(stateDir, { recursive: true })
    appendFileSync(LOG_FILE, `${new Date().toISOString()} ${line}\n`)
  } catch { /* ignore */ }
}

function writeJsonAtomic(file, value) {
  try {
    mkdirSync(dirname(file), { recursive: true })
    const text = JSON.stringify(value, null, 2)
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
    writeFileSync(tmp, text, 'utf8')
    try {
      renameSync(tmp, file)
    } catch {
      writeFileSync(file, text, 'utf8')
      try { unlinkSync(tmp) } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}

function pickJson(text) {
  const s = String(text || '')
  const a = s.indexOf('{')
  if (a < 0) return null
  let depth = 0
  for (let i = a; i < s.length; i++) {
    if (s[i] === '{') depth++
    else if (s[i] === '}') {
      depth--
      if (depth === 0) {
        try { return JSON.parse(s.slice(a, i + 1)) } catch { return null }
      }
    }
  }
  return null
}

function readToken() {
  const fromEnv = String(process.env.DEEPSEEK_TOKEN || '').trim()
  if (fromEnv) return fromEnv
  const raw = readFileSync(CRED.file, 'utf8')
  const i = raw.indexOf(CRED.accountKey)
  if (i < 0) throw new Error('account record not found in credentials file')
  const seg = raw.slice(i)
  const m = seg.match(/^\s+token:\s*(.+?)\s*$/m)
  if (!m) throw new Error('token not found in credentials file')
  return m[1].trim().replace(/^["']|["']$/g, '')
}

async function getBalance(token) {
  const res = await fetch(API.url, {
    headers: {
      'x-dsh-auth-token': token,
      'x-client-platform': 'desktop-win',
      'x-client-version': API.clientVersion,
      'x-client-bundle-id': '',
      'x-client-locale': 'zh_CN',
      'x-client-timezone-offset': '28800',
    },
    signal: AbortSignal.timeout(API.timeoutMs),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const j = await res.json()
  if (j.code !== 0) throw new Error(`code ${j.code} ${j.msg || ''}`)
  const data = j.data?.biz_data || {}
  const sum = (arr) => (arr || [])
    .filter((w) => w.currency === 'CNY')
    .reduce((a, w) => a + Number(w.balance || 0), 0)
  return sum(data.normal_wallets) + sum(data.bonus_wallets)
}

function sendDm(text) {
  if (!DM.enabled) return { ok: false, skipped: true, error: 'dm disabled' }
  if (!DM.tool || !existsSync(DM.tool)) return { ok: false, error: 'dm.tool is not configured or missing' }
  if (!DM.to || !DM.toId) return { ok: false, error: 'dm.to / dm.toId is not configured' }
  try {
    const r = spawnSync(process.execPath, [DM.tool, '--to', DM.to, '--to-id', DM.toId, '--text', text], {
      cwd: DM.cwd || dirname(DM.tool),
      env: process.env,
      windowsHide: true,
      timeout: DM.timeoutMs,
      encoding: 'utf8',
    })
    const j = pickJson(r.stdout)
    const ok = Boolean(j && j.ok && j.sent)
    return {
      ok,
      error: ok ? '' : String((j && (j.error || j.note)) || r.stderr || 'tool returned no parseable result').slice(0, 200),
    }
  } catch (e) {
    return { ok: false, error: String(e?.message || e).slice(0, 200) }
  }
}

const AUMID = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'

function toast(title, body) {
  if (process.platform !== 'win32') return { ok: false, error: 'toast is Windows-only' }
  if (!TOAST.enabled) return { ok: false, error: 'toast disabled' }
  try {
    const dir = join(stateDir, 'toast')
    mkdirSync(dir, { recursive: true })
    const ps1 = join(dir, 'toast.ps1')
    const json = join(dir, 'msg.json')
    writeFileSync(ps1, String.raw`
param([string]$Json, [string]$Aumid)
$ErrorActionPreference = 'Stop'
try {
  $msg = (Get-Content -LiteralPath $Json -Raw -Encoding UTF8) | ConvertFrom-Json
  [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
  [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom, ContentType = WindowsRuntime] | Out-Null
  $t = [System.Security.SecurityElement]::Escape([string]$msg.title)
  $b = [System.Security.SecurityElement]::Escape([string]$msg.body)
  $xml = New-Object Windows.Data.Xml.Dom.XmlDocument
  $xml.LoadXml('<toast><visual><binding template="ToastGeneric"><text>' + $t + '</text><text>' + $b + '</text></binding></visual><audio src="ms-winsoundevent:Notification.Default"/></toast>')
  $toast = New-Object Windows.UI.Notifications.ToastNotification $xml
  try { $toast.Tag = 'balance-watch'; $toast.Group = 'balance-watch' } catch {}
  [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($Aumid).Show($toast)
  Write-Output 'OK'
} catch {
  Write-Output ('ERR:' + $_.Exception.Message)
}
`, 'utf8')
    writeFileSync(json, JSON.stringify({ title: String(title).slice(0, 64), body: String(body).slice(0, 220) }), 'utf8')
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ps1, '-Json', json, '-Aumid', AUMID], {
      windowsHide: true, timeout: 30000, encoding: 'utf8',
    })
    try { unlinkSync(json) } catch { /* ignore */ }
    const out = String(r.stdout || '') + String(r.stderr || '')
    if (r.error) return { ok: false, error: String(r.error.message || r.error) }
    const ok = /OK/.test(out)
    return { ok, error: ok ? '' : out.trim().slice(0, 300) }
  } catch (e) {
    return { ok: false, error: String(e?.message || e).slice(0, 300) }
  }
}

function readState() {
  try {
    let text = readFileSync(STATE_FILE, 'utf8')
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
    return JSON.parse(text) || {}
  } catch {
    return {}
  }
}

async function runOnce() {
  const state = readState()
  try {
    const token = readToken()
    const balance = await getBalance(token)
    if (DRY_RUN) {
      console.log(`balance=¥${balance.toFixed(2)}`)
      return 0
    }
    if (TEST_TOAST) {
      const r = toast('余额提醒测试', `提醒装好了，现在还剩 ¥${balance.toFixed(2)}。`)
      log(`TEST balance=${balance.toFixed(2)} toast=${r.ok ? 'OK' : r.error}`)
      console.log(`balance=¥${balance.toFixed(2)} testToast=${r.ok ? 'OK' : r.error}`)
      return 0
    }

    const now = Date.now()
    const prevBalance = typeof state.lastBalance === 'number' ? state.lastBalance : null
    if (prevBalance !== null && balance > prevBalance + 0.2) {
      state.lastDmAt = 0
      state.lastDmAttemptAt = 0
      state.lastNotifyAt = 0
    }

    let dmSent = false
    let dmFailed = ''
    if (DM.enabled
      && balance <= DM.threshold
      && now - (state.lastDmAt || 0) > DM.cooldownMinutes * 60 * 1000
      && now - (state.lastDmAttemptAt || 0) > DM.retryMinutes * 60 * 1000) {
      state.lastDmAttemptAt = now
      const text = DM.textTemplate.replaceAll('{balance}', balance.toFixed(2))
      const dm = sendDm(text)
      if (dm.ok) {
        state.lastDmAt = now
        dmSent = true
        log(`dm_sent balance=${balance.toFixed(2)}`)
      } else if (!dm.skipped) {
        dmFailed = dm.error
        log(`dm_fail balance=${balance.toFixed(2)} ${dm.error}`)
      }
    }

    let notified = false
    if (TOAST.enabled
      && balance <= TOAST.threshold
      && now - (state.lastNotifyAt || 0) > TOAST.cooldownMinutes * 60 * 1000) {
      const r = toast('余额快没了', `账号余额只剩 ¥${balance.toFixed(2)}，低于 ¥${TOAST.threshold} 了。`)
      if (r.ok) {
        state.lastNotifyAt = now
        notified = true
      } else if (process.platform === 'win32' && r.error !== 'toast disabled') {
        log(`TOAST_FAIL ${r.error}`)
      }
    }

    state.lastBalance = balance
    state.lastCheckAt = now
    writeJsonAtomic(STATE_FILE, state)
    const flags = [notified ? 'NOTIFIED' : '', dmSent ? 'DM_SENT' : '', dmFailed ? 'DM_FAIL' : ''].filter(Boolean).join(' ')
    log(`ok balance=${balance.toFixed(2)}${flags ? ` ${flags}` : ''}`)
    return 0
  } catch (e) {
    log(`ERR ${e?.message || e}`)
    console.error(String(e?.message || e))
    return 1
  }
}

// Single-instance lock: skip if another check is still running.
try {
  if (!DRY_RUN && existsSync(LOCK_FILE) && Date.now() - statSync(LOCK_FILE).mtimeMs < 5 * 60 * 1000) {
    process.exit(0)
  }
  if (!DRY_RUN) {
    mkdirSync(stateDir, { recursive: true })
    writeFileSync(LOCK_FILE, String(Date.now()))
  }
} catch { /* ignore lock trouble */ }

let exitCode = 0
try {
  for (let i = 0; i < ROUNDS; i++) {
    const code = await runOnce()
    if (DRY_RUN || TEST_TOAST) {
      exitCode = code
      break
    }
    if (code !== 0) exitCode = code
    if (i < ROUNDS - 1) await new Promise((resolve) => setTimeout(resolve, ROUND_INTERVAL_MS))
  }
} finally {
  if (!DRY_RUN) {
    try { unlinkSync(LOCK_FILE) } catch { /* ignore */ }
  }
}
process.exit(exitCode)
