import test from 'node:test'
import assert from 'node:assert/strict'
import {
  mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync,
  utimesSync, existsSync, statSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  appendLog,
  applyRechargeReset,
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
} from '../lib/core.js'
import { createRelay } from '../index.js'
import * as plugin from '../index.js'

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-balance-relay-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function writeState(file, balance, lastCheckAt) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify({ lastBalance: balance, lastCheckAt }), 'utf8')
}

test('resolveConfig fills defaults and expands ~', () => {
  const home = join('/tmp', 'someone-home')
  const cfg = resolveConfig({}, {}, home)
  assert.equal(cfg.stateFile, join(home, '.dsh', 'balance-watch', 'state.json'))
  assert.equal(cfg.watchLog, join(home, '.dsh', 'balance-watch', 'watch.log'))
  assert.equal(cfg.relayDir, join(home, '.dsh', 'balance-relay'))
  assert.equal(cfg.sessionsRoot, join(home, '.dsh', 'sessions'))
  assert.equal(cfg.lowFloor, 5)
  assert.equal(cfg.fastMinutes, 30)
  assert.equal(cfg.cooldownMinutes, 360)
  assert.equal(cfg.rechargeJump, 0.2)
  assert.equal(cfg.staleMinutes, 10)
  assert.equal(cfg.pollSeconds, 30)
  assert.equal(cfg.wakeModel, true)
  assert.equal(cfg.reminderName, '小鲸')
  assert.deepEqual(cfg.excludeSessionGroups, ['dsh-douyin-duty', 'dsh-bili-duty', 'dsh-im'])

  const custom = resolveConfig({
    stateFile: '~/data/state.json',
    lowFloor: 0,
    wakeModel: false,
    excludeSessionGroups: [],
  }, {}, home)
  assert.equal(custom.stateFile, join(home, 'data', 'state.json'))
  assert.equal(custom.watchLog, join(home, 'data', 'watch.log'))
  assert.equal(custom.lowFloor, 0)
  assert.equal(custom.wakeModel, false)
  assert.deepEqual(custom.excludeSessionGroups, [])
})

test('readStateFile rejects bad files and accepts ms / s timestamps', (t) => {
  const dir = tempDir(t)
  const file = join(dir, 'state.json')
  assert.equal(readStateFile(file).reason, 'missing')

  writeFileSync(file, '{not json', 'utf8')
  assert.equal(readStateFile(file).reason, 'invalid')

  writeFileSync(file, JSON.stringify({ lastBalance: 12.5 }), 'utf8')
  const fromMtime = readStateFile(file)
  assert.equal(fromMtime.ok, true)
  assert.ok(Number.isFinite(fromMtime.checkedAt))

  writeState(file, 7.5, 1798722512413)
  const ms = readStateFile(file)
  assert.equal(ms.ok, true)
  assert.equal(ms.balance, 7.5)
  assert.equal(ms.checkedAt, 1798722512413)

  writeState(file, 7.5, 1798722512)
  assert.equal(readStateFile(file).checkedAt, 1798722512000)

  writeFileSync(file, '\ufeff' + JSON.stringify({ lastBalance: 6.5, lastCheckAt: 1798722512413 }), 'utf8')
  assert.equal(readStateFile(file).balance, 6.5)

  writeFileSync(file, JSON.stringify({ lastBalance: 'abc', lastCheckAt: Date.now() }), 'utf8')
  assert.equal(readStateFile(file).reason, 'invalid')
})

test('isStale protects against old and far-future timestamps', () => {
  const now = 100_000_000
  assert.equal(isStale(now - 9 * 60_000, now, 10), false)
  assert.equal(isStale(now - 11 * 60_000, now, 10), true)
  assert.equal(isStale(now + 10 * 60_000, now, 10), true)
  assert.equal(isStale(now + 30_000, now, 10), false)
})

test('estimateBurn reads the watcher log format', () => {
  const now = Date.parse('2026-12-31T12:00:00Z')
  const lines = [
    `${new Date(now - 10 * 60_000).toISOString()} ok balance=10.00`,
    `${new Date(now - 5 * 60_000).toISOString()} ok balance=9.00`,
    `${new Date(now).toISOString()} ok balance=8.00`,
    `${new Date(now).toISOString()} some other line`,
  ].join('\n')
  const burn = estimateBurn(lines, now)
  assert.ok(burn)
  assert.ok(Math.abs(burn.perMin - 0.2) < 1e-9)
  assert.equal(burn.fresh, true)

  const old = [
    `${new Date(now - 20 * 60_000).toISOString()} ok balance=10.00`,
    `${new Date(now - 16 * 60_000).toISOString()} ok balance=9.00`,
  ].join('\n')
  const oldBurn = estimateBurn(old, now)
  assert.ok(oldBurn)
  assert.equal(oldBurn.fresh, false)

  const grows = [
    `${new Date(now - 10 * 60_000).toISOString()} ok balance=10.00`,
    `${new Date(now).toISOString()} ok balance=11.00`,
  ].join('\n')
  assert.equal(estimateBurn(grows, now), null)
  assert.equal(estimateBurn('', now), null)
})

test('evaluateLowBalance: floors, fast burn and cooldown', () => {
  const cfg = { lowFloor: 5, fastMinutes: 30, cooldownMinutes: 360 }
  const now = 1_000_000
  const low = evaluateLowBalance({ balance: 4, now, relayState: { lastDeliveredAt: 0 }, burn: null, cfg })
  assert.equal(low.shouldRemind, true)
  assert.equal(low.reason, 'low-floor')

  const ok = evaluateLowBalance({ balance: 37, now, relayState: { lastDeliveredAt: 0 }, burn: null, cfg })
  assert.equal(ok.shouldRemind, false)
  assert.equal(ok.reason, 'sufficient')

  const cooling = evaluateLowBalance({
    balance: 4, now, relayState: { lastDeliveredAt: now - 1000 }, burn: null, cfg,
  })
  assert.equal(cooling.shouldRemind, false)
  assert.equal(cooling.reason, 'cooldown')

  const afterCooldown = evaluateLowBalance({
    balance: 4, now, relayState: { lastDeliveredAt: now - 361 * 60_000 }, burn: null, cfg,
  })
  assert.equal(afterCooldown.shouldRemind, true)

  const fast = evaluateLowBalance({
    balance: 20, now, relayState: { lastDeliveredAt: 0 }, cfg,
    burn: { perMin: 1, fresh: true },
  })
  assert.equal(fast.shouldRemind, true)
  assert.equal(fast.reason, 'fast-burn')
  assert.equal(Math.round(fast.etaMinutes), 20)

  const staleBurn = evaluateLowBalance({
    balance: 20, now, relayState: { lastDeliveredAt: 0 }, cfg,
    burn: { perMin: 1, fresh: false },
  })
  assert.equal(staleBurn.shouldRemind, false)
})

test('applyRechargeReset resets cooldown only on a real jump', () => {
  const cfg = { rechargeJump: 0.2 }
  const state = { lastSeenBalance: 5, lastDeliveredAt: 12345 }
  assert.equal(applyRechargeReset(state, 25, cfg), true)
  assert.equal(state.lastDeliveredAt, 0)
  assert.equal(state.lastSeenBalance, 25)

  const small = { lastSeenBalance: 5, lastDeliveredAt: 12345 }
  assert.equal(applyRechargeReset(small, 5.1, cfg), false)
  assert.equal(small.lastDeliveredAt, 12345)

  const undelivered = { lastSeenBalance: 5, lastDeliveredAt: 0 }
  assert.equal(applyRechargeReset(undelivered, 25, cfg), false)
  assert.equal(undelivered.lastDeliveredAt, 0)
  assert.equal(undelivered.lastSeenBalance, 25)
})

test('relay state survives missing/corrupt files and atomic writes', (t) => {
  const dir = tempDir(t)
  const file = join(dir, 'nested', 'state.json')
  const missing = readRelayState(file)
  assert.equal(missing.lastDeliveredAt, 0)
  assert.equal(missing.lastSeenBalance, null)

  writeJsonAtomic(file, { lastDeliveredAt: 42, lastSeenBalance: 9.5, lastBalance: 9.5 })
  const back = readRelayState(file)
  assert.equal(back.lastDeliveredAt, 42)
  assert.equal(back.lastSeenBalance, 9.5)

  writeFileSync(file, 'garbage', 'utf8')
  assert.equal(readRelayState(file).lastDeliveredAt, 0)
})

test('reminder text mentions amount, ETA and delivery mode', () => {
  const follow = buildReminderText({ balance: 4.79, etaMinutes: 12, wakeModel: true, reminderName: '小鲸' })
  assert.match(follow, /¥4\.79/)
  assert.match(follow, /还能撑约 12 分钟/)
  assert.match(follow, /请在这里用一两句话告诉老大/)
  const inject = buildReminderText({ balance: 4.79, etaMinutes: Infinity, wakeModel: false, reminderName: '测试' })
  assert.doesNotMatch(inject, /¥4\.79，/)
  assert.match(inject, /【测试·余额提醒】/)
  assert.match(inject, /下次对话时若合适/)

  const msg = makeUserMessage('hi', 123)
  assert.equal(msg.role, 'user')
  assert.equal(msg.content[0].text, 'hi')
  assert.match(msg.source.rpcId, /balance-relay-123/)
})

test('sessionRecency picks the newest file per session and skips excluded groups', (t) => {
  const dir = tempDir(t)
  const root = join(dir, 'sessions')
  const mk = (rel, mtime) => {
    const p = join(root, rel)
    mkdirSync(join(p, '..'), { recursive: true })
    writeFileSync(p, 'x')
    utimesSync(p, new Date(mtime), new Date(mtime))
    return p
  }
  const old = Date.now() - 10_000
  const recent = Date.now()
  mk(join('group-a', 'session-a', 'session.v4.jsonl.zstd'), old)
  mk(join('group-a', 'session-b', 'session.v4.jsonl.zstd'), recent)
  mk(join('--C-Users-.dsh-douyin-duty--', 'session-c', 'session.v4.jsonl.zstd'), recent)
  mkdirSync(join(root, 'empty-group', 'session-d'), { recursive: true })

  const map = sessionRecency(root, ['dsh-douyin-duty'])
  assert.equal(map.has('session-a'), true)
  assert.equal(map.has('session-b'), true)
  assert.equal(map.has('session-c'), false)
  assert.ok(map.get('session-b') > map.get('session-a'))
})

test('pickByRecency ignores subagents and returns null without a match', () => {
  const mkAgent = (id, parentAgent = null) => ({
    id, parentAgent, followup() {}, inject() {},
  })
  const list = [mkAgent('session-a'), mkAgent('session-b'), mkAgent('session-child', { parentAgent: true })]
  const recency = new Map([['session-a', 10], ['session-b', 20], ['session-child', 999]])
  assert.equal(pickByRecency(list, recency).id, 'session-b')
  assert.equal(pickByRecency(list, new Map()), null)
  assert.equal(pickByRecency(list.filter((a) => a.id === 'session-child'), recency), null)
})

test('createRelay delivers once, cools down, resets on recharge, and skips stale state', (t) => {
  const dir = tempDir(t)
  const stateFile = join(dir, 'balance', 'state.json')
  const relayDir = join(dir, 'relay')
  const sessionsRoot = join(dir, 'sessions')
  mkdirSync(join(sessionsRoot, 'group', 'session-a'), { recursive: true })
  writeFileSync(join(sessionsRoot, 'group', 'session-a', 'session.v4.jsonl.zstd'), 'x')

  let now = Date.parse('2026-12-31T12:00:00Z')
  const followups = []
  const injects = []
  const agent = {
    id: 'session-a',
    parentAgent: null,
    followup(msg) { followups.push(msg) },
    inject(msg) { injects.push(msg) },
  }
  const ctx = { get: (name) => (name === 'agents' ? { list: () => [agent] } : null) }
  const raw = {
    stateFile, relayDir, sessionsRoot, watchLog: join(dir, 'no-such-watch.log'),
    lowFloor: 5, fastMinutes: 30, cooldownMinutes: 360, rechargeJump: 0.2,
    staleMinutes: 10, pollSeconds: 30, excludeSessionGroups: [], wakeModel: true, reminderName: '小鲸',
  }
  const relay = createRelay(ctx, raw, { now: () => now })

  writeState(stateFile, 3, now)
  const first = relay.tick()
  assert.equal(first.delivered, true)
  assert.equal(first.sessionId, 'session-a')
  assert.equal(followups.length, 1)
  assert.match(followups[0].content[0].text, /¥3\.00/)
  assert.equal(injects.length, 0)
  assert.ok(relay.state().lastDeliveredAt === now)
  assert.match(readFileSync(join(relayDir, 'relay.log'), 'utf8'), /delivered balance=3\.00/)

  now += 1000
  writeState(stateFile, 3, now)
  const cooling = relay.tick()
  assert.equal(cooling.delivered, false)
  assert.equal(cooling.reason, 'cooldown')
  assert.equal(followups.length, 1)

  now += 1000
  writeState(stateFile, 25, now)
  const recharge = relay.tick()
  assert.equal(recharge.delivered, false)
  assert.equal(recharge.reason, 'sufficient')
  assert.equal(relay.state().lastDeliveredAt, 0)

  now += 1000
  writeState(stateFile, 4, now)
  const second = relay.tick()
  assert.equal(second.delivered, true)
  assert.equal(followups.length, 2)

  now += 1000
  writeState(stateFile, 4, now - 11 * 60_000)
  const stale = relay.tick()
  assert.equal(stale.delivered, false)
  assert.equal(stale.reason, 'stale')
  assert.equal(followups.length, 2)
})

test('createRelay wakeModel=false uses inject and does not followup', (t) => {
  const dir = tempDir(t)
  const stateFile = join(dir, 'state.json')
  const relayDir = join(dir, 'relay')
  const now = Date.parse('2026-12-31T12:00:00Z')
  const followups = []
  const injects = []
  const agent = {
    id: 'session-x', parentAgent: null,
    followup(msg) { followups.push(msg) }, inject(msg) { injects.push(msg) },
  }
  const ctx = { get: (name) => (name === 'agents' ? { list: () => [agent] } : null) }
  writeState(stateFile, 1, now)
  const relay = createRelay(ctx, {
    stateFile, relayDir, sessionsRoot: join(dir, 'sessions'), watchLog: join(dir, 'watch.log'),
    lowFloor: 5, wakeModel: false,
  }, { now: () => now })
  const released = relay.tick()
  assert.equal(released.delivered, true)
  assert.equal(followups.length, 0)
  assert.equal(injects.length, 1)
})

test('createRelay reports no-target and does not mark delivery', (t) => {
  const dir = tempDir(t)
  const stateFile = join(dir, 'state.json')
  const relayDir = join(dir, 'relay')
  const now = Date.parse('2026-12-31T12:00:00Z')
  writeState(stateFile, 1, now)
  const relay = createRelay({ get: () => null }, {
    stateFile, relayDir, sessionsRoot: join(dir, 'sessions'), watchLog: join(dir, 'watch.log'),
    lowFloor: 5,
  }, { now: () => now })
  const res = relay.tick()
  assert.equal(res.delivered, false)
  assert.equal(res.reason, 'no-target')
  assert.equal(relay.state().lastDeliveredAt, 0)
})

test('appendLog rotates at the size limit', (t) => {
  const dir = tempDir(t)
  const file = join(dir, 'relay.log')
  writeFileSync(file, 'x'.repeat(2048), 'utf8')
  appendLog(file, 'hello', 1024)
  assert.equal(existsSync(`${file}.1`), true)
  assert.ok(statSync(file).size < 200)
  assert.match(readFileSync(file, 'utf8'), /hello/)
})

test('plugin module exports name and apply', () => {
  assert.equal(plugin.name, 'dsh-balance-relay')
  assert.equal(typeof plugin.apply, 'function')
})
