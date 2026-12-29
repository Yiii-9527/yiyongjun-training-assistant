const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const Config = require('../../miniprogram/training-assistant/core/drill-config')
const Engine = require('../../miniprogram/training-assistant/core/drill-engine')
const Store = require('../../miniprogram/training-assistant/storage/drill-store')

const OWNER_A = { account: 'coach/A', scope: 'club:A' }
const OWNER_B = { account: 'coach-B', scope: 'club-B' }
const WALL = Date.UTC(2026, 11, 20, 9, 0, 0)

function mockStorage(memory = new Map()) {
  let clearCalls = 0
  return {
    memory,
    get clearCalls() { return clearCalls },
    quotaExceeded: false,
    failNextReadback: false,
    getStorageSync(key) { return memory.get(key) ?? '' },
    getStorageInfoSync() { return { keys: Array.from(memory.keys()) } },
    setStorageSync(key, value) {
      if (this.quotaExceeded) throw new Error('storage quota exceeded')
      if (this.failNextReadback) {
        this.failNextReadback = false
        memory.set(key, value.slice(0, 10))
        return
      }
      memory.set(key, value)
    },
    removeStorageSync(key) { memory.delete(key) },
    clearStorageSync() { clearCalls++; memory.clear() }
  }
}

function makeFinishedSession(id, owner, startWall, recordCount = 3) {
  let cfg = Config.createDefaultConfig()
  cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 1, staggerMs: 0 })
  cfg = Config.updateSet(cfg, 0, { periodMs: 60000, repetitions: recordCount > 99 ? null : Math.max(recordCount, 1), restMs: 0 })
  cfg.countdownSec = 0
  const s = Engine.createDrillSession({ id, owner, config: cfg, wallNow: startWall })
  Engine.advanceClock(s, { time: 0, wall: startWall })
  for (let i = 0; i < recordCount; i++) {
    const t = i * 60000 + 50000
    Engine.recordTouch(s, { time: t, wall: startWall + t })
  }
  const endMs = recordCount > 0 ? (recordCount - 1) * 60000 + 55000 : 0
  Engine.finishSession(s, { activeMs: endMs, wallNow: startWall + endMs })
  return s
}

test('drill-store is physically isolated from session-store and uses independent prefixes', () => {
  const src = fs.readFileSync(path.join(__dirname, '../../miniprogram/training-assistant/storage/drill-store.js'), 'utf8')
  assert.doesNotMatch(src, /session-store/)
  assert.doesNotMatch(src, /clearStorageSync/)
  assert.equal(Store.DRILL_PREFIXES['send-off'], 'yyj:training-assistant:send-off:v1:')
  assert.equal(Store.DRILL_PREFIXES.interval, 'yyj:training-assistant:interval:v1:')
  assert.throws(() => Store.openDrillStore(mockStorage(), OWNER_A, { mode: 'interval' }))

  const prefix = Store.buildScopePrefix(OWNER_A, 'send-off')
  assert.equal(prefix, 'yyj:training-assistant:send-off:v1:coach%2FA:club%3AA:')
})

test('WeakMap single-writer lock blocks concurrent writers for same scope and allows after close', () => {
  const storage = mockStorage()
  const w1 = Store.openDrillStore(storage, OWNER_A)
  assert.throws(() => Store.openDrillStore(storage, OWNER_A))
  const wOther = Store.openDrillStore(storage, OWNER_B)
  w1.close()
  const w2 = Store.openDrillStore(storage, OWNER_A)
  w2.close()
  wOther.close()
})

test('128-record immutable block chunking persists 300 records across blocks and keeps tail buffer mutable', () => {
  const storage = mockStorage()
  const store = Store.openDrillStore(storage, OWNER_A)
  const s = makeFinishedSession('big-300', OWNER_A, WALL, 300)
  // Reopen as running to test save() mutable buffer.
  s.state.phase = Engine.DRILL_PHASE.RUNNING
  assert.equal(store.begin(s).ok, true)
  // 300 records with TAIL_MUTABLE_BUFFER=24 => flushes blocks 0 (0..127) and 1 (128..255).
  assert.equal(store.minMutableRecordIndex, 256)
  assert.ok(storage.memory.has(store.prefix + 'records:big-300:0'))
  assert.ok(storage.memory.has(store.prefix + 'records:big-300:1'))
  assert.equal(storage.memory.has(store.prefix + 'records:big-300:2'), false)

  // Archive forces full check & keeps integrity on cold reload.
  s.state.phase = Engine.DRILL_PHASE.FINISHED
  assert.equal(store.archive(s).ok, true)
  const loaded = store.readHistory('big-300')
  assert.equal(loaded.records.length, 300)
  assert.equal(loaded.records[0].netMs, 50000)
  assert.equal(loaded.records[299].netMs, 50000)
  store.close()
})

test('A/B dual-slot falls back to older healthy snapshot when newer slot is corrupted', () => {
  const storage = mockStorage()
  const w = Store.openDrillStore(storage, OWNER_A)
  const s = makeFinishedSession('fallback-s', OWNER_A, WALL, 2)
  s.state.phase = Engine.DRILL_PHASE.RUNNING
  assert.equal(w.begin(s).ok, true) // slot a, seq 1
  s.state.revision++
  s.state.activeMs = 5000
  assert.equal(w.save(s).ok, true) // slot b, seq 2
  w.close()

  // Corrupt slot b.
  storage.memory.set(Store.buildScopePrefix(OWNER_A) + 'b', '{bad-json')
  const reader = Store.openDrillStore(storage, OWNER_A)
  assert.equal(reader.recoveredOlder, true)
  assert.equal(reader.session.state.id, 'fallback-s')
  assert.equal(reader.session.records.length, 2)
  reader.close()
})

test('10-session ring retention evicts oldest completed archives while protecting foreign prefixes and live sessions', () => {
  const storage = mockStorage()
  storage.memory.set('yyj:training-assistant:test:v1:foreign', 'keep-me')
  storage.memory.set(Store.buildScopePrefix(OWNER_B) + 'preferences', '{"keep":true}')

  const store = Store.openDrillStore(storage, OWNER_A)
  for (let i = 1; i <= 12; i++) {
    const s = makeFinishedSession('hist-' + String(i).padStart(2, '0'), OWNER_A, WALL + i * 100000, 2)
    assert.equal(store.begin(s).ok, true)
    assert.equal(store.archive(s).ok, true)
  }

  const list = store.listHistory()
  assert.equal(list.length, 10)
  assert.equal(list.some(x => x.id === 'hist-01'), false)
  assert.equal(list.some(x => x.id === 'hist-02'), false)
  assert.equal(list.some(x => x.id === 'hist-12'), true)
  assert.equal(storage.memory.get('yyj:training-assistant:test:v1:foreign'), 'keep-me')
  assert.equal(storage.memory.get(Store.buildScopePrefix(OWNER_B) + 'preferences'), '{"keep":true}')
  assert.equal(storage.clearCalls, 0)
  store.close()
})

test('sensitive fields are stripped on write and capacity errors surface cleanly', () => {
  const storage = mockStorage()
  const store = Store.openDrillStore(storage, OWNER_A)
  const dirtyCfg = Config.createDefaultConfig()
  dirtyCfg.openid = 'secret-openid'
  dirtyCfg.phone = '13800138000'
  dirtyCfg.token = 'secret-token'
  dirtyCfg.user = { _id: 'u1' }
  dirtyCfg.member = { role: 'coach' }
  assert.equal(store.savePreferences({ config: dirtyCfg, lastTeamId: 'team-1' }).ok, true)

  const rawPref = storage.memory.get(store.prefix + 'preferences')
  assert.equal(Store.hasForbiddenKey(JSON.parse(rawPref)), false)
  assert.doesNotMatch(rawPref, /secret-openid|13800138000|secret-token/)

  const s = makeFinishedSession('cap-test', OWNER_A, WALL, 1)
  s.state.owner.openid = 'leak'
  s.state.config.avatarUrl = 'https://bad'
  s.records[0].mobile = '139'
  s.state.phase = Engine.DRILL_PHASE.RUNNING
  assert.equal(store.begin(s).ok, true)
  const rawSnap = storage.memory.get(store.prefix + 'a')
  assert.equal(Store.hasForbiddenKey(JSON.parse(rawSnap)), false)

  storage.quotaExceeded = true
  s.state.revision++
  const failed = store.save(s)
  assert.equal(failed.ok, false)
  assert.equal(failed.error, 'capacity')
  store.close()
})

// --- v2.0.16 P0-02 / P0-03 / P0-04 High-Risk Regression Tests ---

test('P0-02: slot B continuous read_error degrades to slot A in write-protected mode and NEVER blindly overwrites slot B', () => {
  const storage = mockStorage()
  const w = Store.openDrillStore(storage, OWNER_A)
  const s = makeFinishedSession('prot-b', OWNER_A, WALL, 2)
  s.state.phase = Engine.DRILL_PHASE.RUNNING
  assert.equal(w.begin(s).ok, true) // slot a seq 1
  s.state.revision++
  s.state.activeMs = 5000
  assert.equal(w.save(s).ok, true) // slot b seq 2
  const rawB = storage.memory.get(w.prefix + 'b')
  w.close()

  const bKey = Store.buildScopePrefix(OWNER_A) + 'b'
  const origGet = storage.getStorageSync.bind(storage)
  let bReadsFail = true
  storage.getStorageSync = key => {
    if (bReadsFail && key === bKey) throw new Error('IO read error on B')
    return origGet(key)
  }

  const reader = Store.openDrillStore(storage, OWNER_A)
  assert.equal(reader.writeProtected, true)
  assert.equal(reader.recoveredOlder, true)
  assert.equal(reader.session.state.id, 'prot-b')
  const dual = reader.inspectDualSlots()
  assert.equal(dual.slots[0].status, 'valid')
  assert.equal(dual.slots[1].status, 'read_error')

  // Attempting to save (e.g. cold recovery pause persist) MUST be rejected and leave B untouched.
  reader.session.state.revision++
  const res = reader.save(reader.session)
  assert.equal(res.ok, false)
  assert.equal(res.error, 'protected')
  assert.equal(storage.memory.get(bKey), rawB)

  // Even after B becomes readable again with newer seq=2, older A session must NOT overwrite newer B!
  bReadsFail = false
  const res2 = reader.save(reader.session)
  assert.equal(res2.ok, false)
  assert.equal(res2.error, 'conflict')
  assert.equal(storage.memory.get(bKey), rawB)
  reader.close()
})

test('P0-02: both slots read_error, foreign_owner, and same-sequence conflict block all destructive writes', () => {
  // 1. Both slots read_error.
  const s1 = mockStorage()
  const prefix = Store.buildScopePrefix(OWNER_A)
  s1.memory.set(prefix + 'a', '{"x":1}')
  s1.memory.set(prefix + 'b', '{"x":2}')
  const origGet1 = s1.getStorageSync.bind(s1)
  s1.getStorageSync = k => {
    if (k === prefix + 'a' || k === prefix + 'b') throw new Error('disk io error')
    return origGet1(k)
  }
  const st1 = Store.openDrillStore(s1, OWNER_A)
  assert.equal(st1.readFailed, true)
  assert.equal(st1.writeProtected, true)
  assert.equal(st1.begin(makeFinishedSession('new-1', OWNER_A, WALL, 1)).ok, false)
  st1.close()

  // 2. Foreign owner in slot B.
  const s2 = mockStorage()
  const foreignSession = makeFinishedSession('foreign-s', OWNER_B, WALL, 1)
  s2.memory.set(prefix + 'b', JSON.stringify({ schemaVersion: 1, sequence: 9, state: foreignSession.state, blockCount: 0, tail: foreignSession.records }))
  const st2 = Store.openDrillStore(s2, OWNER_A)
  assert.equal(st2.review, true)
  assert.equal(st2.writeProtected, true)
  assert.equal(st2.begin(makeFinishedSession('new-2', OWNER_A, WALL, 1)).ok, false)
  st2.close()

  // 3. Same sequence conflict between A and B (valid snapshots with real hashes).
  const s3 = mockStorage()
  const tmpA = mockStorage()
  const wTmpA = Store.openDrillStore(tmpA, OWNER_A)
  const docA = makeFinishedSession('seq-a', OWNER_A, WALL, 1)
  wTmpA.begin(docA)
  const snapA = JSON.parse(tmpA.memory.get(prefix + 'a'))
  snapA.sequence = 5
  wTmpA.close()
  const tmpB = mockStorage()
  const wTmpB = Store.openDrillStore(tmpB, OWNER_A)
  const docB = makeFinishedSession('seq-b', OWNER_A, WALL + 1000, 1)
  wTmpB.begin(docB)
  const snapB = JSON.parse(tmpB.memory.get(prefix + 'a'))
  snapB.sequence = 5
  wTmpB.close()
  s3.memory.set(prefix + 'a', JSON.stringify(snapA))
  s3.memory.set(prefix + 'b', JSON.stringify(snapB))
  const st3 = Store.openDrillStore(s3, OWNER_A)
  assert.equal(st3.writeProtected, true)
  assert.equal(st3.inspectDualSlots().conflict, true)
  assert.equal(st3.save(st3.session).ok, false)
  st3.close()
})

test('P0-02: post-write truncated readback keeps unconfirmed flag, leaves alternate slot untouched, and heals exact payload', () => {
  const storage = mockStorage()
  const store = Store.openDrillStore(storage, OWNER_A)
  const s = makeFinishedSession('rb-heal', OWNER_A, WALL, 1)
  s.state.phase = Engine.DRILL_PHASE.RUNNING
  assert.equal(store.begin(s).ok, true)
  const rawA = storage.memory.get(store.prefix + 'a')

  // True truncated write (prefix of serialized payload), NOT a getStorageSync exception.
  storage.failNextReadback = true
  s.state.revision++
  s.state.activeMs = 2000
  const bad = store.save(s)
  assert.equal(bad.ok, false)
  assert.equal(bad.error, 'readback')
  assert.equal(store.unconfirmed, true)
  assert.equal(storage.memory.get(store.prefix + 'a'), rawA, 'alternate slot bytes must stay 100% unchanged')
  // Auto prune is blocked while unconfirmed.
  assert.deepEqual(store.pruneHistory({ forceAtLeastOne: true }), [])

  // Exact same payload retry heals the exact same torn slot cleanly while keeping slot A intact.
  const healed = store.save(s)
  assert.equal(healed.ok, true)
  assert.equal(store.unconfirmed, false)
  assert.equal(store.writeProtected, false)
  assert.equal(storage.memory.get(store.prefix + 'a'), rawA)
  store.close()
})

test('P0-03: begin() refuses to start a new session until previous session is confirmed archived and retired', () => {
  const storage = mockStorage()
  const store = Store.openDrillStore(storage, OWNER_A)
  const s1 = makeFinishedSession('prev-unarch', OWNER_A, WALL, 2)
  assert.equal(store.begin(s1).ok, true)
  assert.equal(store.isArchivedConfirmed(s1), false)
  // Cannot retire unarchived session!
  assert.equal(store.retireSession(s1.state.id), false)
  assert.equal(store.session.state.id, 'prev-unarch')

  // Cannot begin a new session over unarchived previous!
  const s2 = makeFinishedSession('next-s', OWNER_A, WALL + 50000, 1)
  const blocked = store.begin(s2)
  assert.equal(blocked.ok, false)
  assert.equal(blocked.error, 'unarchived_previous')

  // Once archived & confirmed, begin() retires s1 cleanly and starts s2!
  assert.equal(store.archive(s1).ok, true)
  assert.equal(store.isArchivedConfirmed(s1), true)
  assert.equal(store.begin(s2).ok, true)
  assert.equal(store.session.state.id, 'next-s')
  store.close()
})

test('P0-04: referencedSessionIds includes FINISHED chunked snapshots and blocks eviction; unhealthy slot blocks prune', () => {
  const storage = mockStorage()
  const store = Store.openDrillStore(storage, OWNER_A)
  // Create a large (>128 records) FINISHED session sitting in the live slot.
  const big = makeFinishedSession('fin-big-ref', OWNER_A, WALL, 150)
  assert.equal(store.begin(big).ok, true)
  assert.equal(store.archive(big).ok, true)
  // referencedSessionIds MUST include FINISHED session still held in A/B slot!
  assert.equal(store.referencedSessionIds().has('fin-big-ref'), true)

  // Fill up budget with forceAtLeastOne: fin-big-ref MUST NOT be evicted!
  const evicted = store.pruneHistory({ forceAtLeastOne: true })
  assert.equal(evicted.includes('fin-big-ref'), false)
  assert.ok(storage.memory.has(store.prefix + 'records:fin-big-ref:0'))

  // Corrupt slot B -> pruneHistory MUST return [] immediately.
  const bKey = store.prefix + 'b'
  const origB = storage.memory.get(bKey)
  storage.memory.set(bKey, '{broken')
  assert.deepEqual(store.pruneHistory({ forceAtLeastOne: true }), [])
  storage.memory.set(bKey, origB)
  store.close()
})

test('P0-04: removeHistory follows 4-step order (retire slot BEFORE deleting blocks) and catches secondary index capacity errors', () => {
  const storage = mockStorage()
  const store = Store.openDrillStore(storage, OWNER_A)
  const big = makeFinishedSession('del-tx', OWNER_A, WALL, 140)
  assert.equal(store.begin(big).ok, true)
  assert.equal(store.archive(big).ok, true)

  const block0Key = store.prefix + 'records:del-tx:0'
  const archKey = store.prefix + 'archive:del-tx'
  const idxKey = store.prefix + 'history-index'
  const origSet = storage.setStorageSync.bind(storage)

  // Failure during step 2 (slot retire) MUST leave blocks and archive intact!
  storage.setStorageSync = (k, v) => {
    if (k === store.prefix + 'a' || k === store.prefix + 'b') throw new Error('storage quota exceeded on retire')
    return origSet(k, v)
  }
  assert.equal(store.removeHistory('del-tx', OWNER_A), false)
  assert.equal(store.lastError.error, 'capacity')
  assert.ok(storage.memory.has(block0Key))
  assert.ok(storage.memory.has(archKey))

  // Step 2 succeeds, step 3 deletes blocks/archive, step 4 (history-index) hits quota -> caught cleanly, retryable!
  storage.setStorageSync = (k, v) => {
    if (k === idxKey) throw new Error('storage quota exceeded on index')
    return origSet(k, v)
  }
  assert.equal(store.removeHistory('del-tx', OWNER_A), false)
  assert.equal(store.lastError.error, 'capacity')
  assert.equal(storage.memory.has(block0Key), false)
  assert.equal(storage.memory.has(archKey), false)

  // Idempotent retry completes step 4 index rewrite cleanly once quota clears.
  storage.setStorageSync = origSet
  assert.equal(store.removeHistory('del-tx', OWNER_A), true)
  assert.equal(store.lastError, null)
  assert.equal(store.listHistory().some(x => x.id === 'del-tx'), false)
  store.close()
})

test('P0-04: real multi-session multi-block 2MiB budget prunes oldest unreferenced archive while keeping remaining archives intact', () => {
  const storage = mockStorage()
  const store = Store.openDrillStore(storage, OWNER_A)
  // Build 8 real finished sessions (each > 128 records so multiple blocks exist) totaling > 2MiB with count < 10.
  const sessions = []
  for (let i = 1; i <= 8; i++) {
    const s = makeFinishedSession('real-big-' + i, OWNER_A, WALL + i * 100000000, 900)
    sessions.push(s)
    assert.equal(store.begin(s).ok, true)
    assert.equal(store.archive(s).ok, true)
    assert.equal(store.retireSession(s.state.id), true)
    if (store.computeScopeUsageBytes() > Store.SOFT_BUDGET_BYTES) break
  }
  assert.ok(sessions.length <= 8, 'should trigger budget before hitting 10-session count limit')
  // Verify usage dropped back within 2MiB budget and oldest session was evicted while newest remained intact.
  const remaining = store.listHistory()
  assert.ok(remaining.length < sessions.length, '2MiB soft budget must have evicted at least one real multi-block archive')
  assert.equal(remaining.some(x => x.id === 'real-big-1'), false)
  assert.ok(store.computeScopeUsageBytes() <= Store.SOFT_BUDGET_BYTES)
  // Every remaining archive MUST read back complete and intact with 900 records.
  for (const item of remaining) {
    const loaded = store.readHistory(item.id)
    assert.ok(loaded && loaded.records.length === 900, `archive ${item.id} must be intact`)
  }
  store.close()
})

test('P0-06 & P2-03: store persists openAttempts across reload and masks bound swimmer names in preferences', () => {
  const storage = mockStorage()
  const store = Store.openDrillStore(storage, OWNER_A)
  let cfg = Config.createDefaultConfig()
  cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 1, staggerMs: 0 })
  cfg = Config.updateSet(cfg, 0, { periodMs: 60000, repetitions: 1, restMs: 0 })
  cfg = Config.addSet(cfg, 0)
  cfg = Config.updateSet(cfg, 1, { periodMs: 60000, repetitions: 1, restMs: 0 })
  cfg = Config.assignSwimmerToSlot(cfg, 1, 1, { id: 'sw-9', name: '张明', teamId: 't-9' }).config
  cfg.countdownSec = 0
  cfg.graceMs = 10000
  assert.equal(store.savePreferences({ config: cfg, lastTeamId: 't-9' }).ok, true)
  const rawPref = storage.memory.get(store.prefix + 'preferences')
  assert.equal(rawPref.includes('张明'), false, 'plaintext full name must NOT be written to preferences')
  assert.equal(rawPref.includes('张*'), true)

  const s = Engine.createDrillSession({ id: 'open-att-persist', owner: OWNER_A, config: cfg, wallNow: WALL })
  Engine.advanceClock(s, { time: 0, wall: WALL })
  Engine.advanceClock(s, { time: 60000, wall: WALL + 60000 }) // Set 1 R1 carried over into Set 2!
  assert.equal(Engine.countOpenAttempts(s.state), 2)
  assert.equal(store.begin(s).ok, true)
  store.close()

  const reader = Store.openDrillStore(storage, OWNER_A)
  assert.equal(Engine.countOpenAttempts(reader.session.state), 2)
  assert.equal(Engine.hasOpenAttempt(reader.session.state, 0, 1, 1, 1), true)
  reader.close()
})

// --- v2.0.16 Round-2 High-Risk Counterexample Tests (P0-02, P0-04) ---

test('P0-02: getStorageSync readback throw keeps alternate slot intact, blocks blind write, and never auto-heals as torn', () => {
  const storage = mockStorage()
  const store = Store.openDrillStore(storage, OWNER_A)
  const s = makeFinishedSession('rb-throw', OWNER_A, WALL, 1)
  s.state.phase = Engine.DRILL_PHASE.RUNNING
  assert.equal(store.begin(s).ok, true) // slot a seq 1
  const rawA = storage.memory.get(store.prefix + 'a')
  const bKey = store.prefix + 'b'

  const origGet = storage.getStorageSync.bind(storage)
  const origSet = storage.setStorageSync.bind(storage)
  let bWritten = false
  let throwOnB = true
  storage.setStorageSync = (key, val) => {
    origSet(key, val)
    if (key === bKey) bWritten = true
  }
  storage.getStorageSync = key => {
    if (bWritten && throwOnB && key === bKey) throw new Error('IO readback error on B')
    return origGet(key)
  }
  s.state.revision++
  s.state.activeMs = 3000
  const failed = store.save(s)
  assert.equal(failed.ok, false)
  assert.equal(failed.error, 'readback')
  assert.equal(store.unconfirmed, true)
  assert.equal(store.writeProtected, true)
  assert.equal(storage.memory.get(store.prefix + 'a'), rawA)

  // Retry while readback on B still fails -> MUST reject and keep slot A untouched.
  const blocked = store.save(s)
  assert.equal(blocked.ok, false)
  assert.equal(storage.memory.get(store.prefix + 'a'), rawA)
  throwOnB = false
  store.close()
})

test('P0-02: unknown corrupt string and mutated-payload retry are both rejected from auto-healing', () => {
  const storage = mockStorage()
  const store = Store.openDrillStore(storage, OWNER_A)
  const s = makeFinishedSession('no-heal-mut', OWNER_A, WALL, 1)
  s.state.phase = Engine.DRILL_PHASE.RUNNING
  assert.equal(store.begin(s).ok, true)
  const rawA = storage.memory.get(store.prefix + 'a')
  const bKey = store.prefix + 'b'

  // Case 1: truncated write followed by MUTATED payload retry -> rejected!
  storage.failNextReadback = true
  s.state.revision++
  s.state.activeMs = 1500
  assert.equal(store.save(s).ok, false)
  assert.equal(store.unconfirmed, true)
  s.state.activeMs = 9999 // mutate payload!
  const mutRetry = store.save(s)
  assert.equal(mutRetry.ok, false)
  assert.equal(mutRetry.error, 'unconfirmed')
  assert.equal(mutRetry.reason, 'payload_mismatch')
  assert.equal(storage.memory.get(store.prefix + 'a'), rawA)

  // Case 2: unrelated unknown garbage string in slot B on fresh store -> rejected!
  storage.memory.set(bKey, '<<<UNKNOWN_GARBAGE>>>')
  store.close()
  const reader = Store.openDrillStore(storage, OWNER_A)
  assert.equal(reader.writeProtected, true)
  const saveAttempt = reader.save(reader.session)
  assert.equal(saveAttempt.ok, false)
  assert.equal(saveAttempt.error, 'protected')
  assert.equal(storage.memory.get(bKey), '<<<UNKNOWN_GARBAGE>>>')
  reader.close()
})

test('P0-02: alternate slot advancing to newer sequence refuses overwrite during torn-slot retry', () => {
  const storage = mockStorage()
  const store = Store.openDrillStore(storage, OWNER_A)
  const s = makeFinishedSession('alt-seq-bump', OWNER_A, WALL, 1)
  s.state.phase = Engine.DRILL_PHASE.RUNNING
  assert.equal(store.begin(s).ok, true) // slot a seq 1

  storage.failNextReadback = true
  s.state.revision++
  s.state.activeMs = 2000
  assert.equal(store.save(s).ok, false) // slot b torn
  const tornB = storage.memory.get(store.prefix + 'b')

  // Simulate another writer advancing slot A to sequence 9.
  const otherDoc = JSON.parse(storage.memory.get(store.prefix + 'a'))
  otherDoc.sequence = 9
  const bumpedA = JSON.stringify(otherDoc)
  storage.memory.set(store.prefix + 'a', bumpedA)

  const retry = store.save(s)
  assert.equal(retry.ok, false)
  assert.equal(storage.memory.get(store.prefix + 'a'), bumpedA)
  assert.equal(storage.memory.get(store.prefix + 'b'), tornB)
  store.close()
})

test('P0-02: same-revision tampered archive fails isArchivedConfirmed and foreign archive blocks overwrite', () => {
  const storage = mockStorage()
  const store = Store.openDrillStore(storage, OWNER_A)
  const s = makeFinishedSession('tamper-arch', OWNER_A, WALL, 2)
  assert.equal(store.begin(s).ok, true)
  assert.equal(store.archive(s).ok, true)
  assert.equal(store.isArchivedConfirmed(s), true)

  // Tamper record netMs while keeping SAME revision and record count!
  const aKey = store.prefix + 'archive:tamper-arch'
  const doc = JSON.parse(storage.memory.get(aKey))
  doc.tail[0].netMs = 12345
  storage.memory.set(aKey, JSON.stringify(doc))
  assert.equal(store.isArchivedConfirmed(s), false)

  // Foreign-owner archive at same ID blocks archive overwrite and triggers review.
  const foreignDoc = JSON.parse(storage.memory.get(aKey))
  foreignDoc.state.owner = OWNER_B
  storage.memory.set(aKey, JSON.stringify(foreignDoc))
  const blocked = store.archive(s)
  assert.equal(blocked.ok, false)
  assert.equal(blocked.error, 'review')
  assert.equal(store.review, true)
  store.close()
})

test('P0-04: second slot read failure throws in referencedSessionIds and blocks eviction; validated single-pass inspect triggers zero extra reads', () => {
  const storage = mockStorage()
  const store = Store.openDrillStore(storage, OWNER_A)
  const s1 = makeFinishedSession('evict-guard-1', OWNER_A, WALL + 1000, 140)
  assert.equal(store.begin(s1).ok, true)
  assert.equal(store.archive(s1).ok, true)
  assert.equal(store.retireSession(s1.state.id), true)

  const s2 = makeFinishedSession('evict-guard-2', OWNER_A, WALL + 50000, 1)
  assert.equal(store.begin(s2).ok, true)
  const aKey = store.prefix + 'a'
  const bKey = store.prefix + 'b'
  const origGet = storage.getStorageSync.bind(storage)

  // Phase 1: 1st inspectDualSlots() reads A & B once and succeeds; ANY subsequent slot read throws.
  let slotReads = 0
  let failAfterFirstPass = true
  storage.getStorageSync = key => {
    if (key === aKey || key === bKey) {
      slotReads++
      if (failAfterFirstPass && slotReads > 2) throw new Error('unexpected second slot read')
    }
    return origGet(key)
  }
  const dual = store.inspectDualSlots()
  assert.equal(dual.healthy, true)
  assert.equal(slotReads, 2)
  const refs = store.referencedSessionIds(dual)
  assert.equal(refs.has('evict-guard-2'), true)
  assert.equal(slotReads, 2, 'reference computation must perform zero extra slot reads')

  // Phase 2: pruneHistory() reads dual slots once; if second-pass read fails, throws UNHEALTHY_SLOTS and evicts nothing.
  slotReads = 0
  failAfterFirstPass = false
  storage.getStorageSync = key => {
    if (key === bKey) {
      slotReads++
      throw new Error('slot b IO failure')
    }
    return origGet(key)
  }
  assert.throws(() => store.referencedSessionIds(), { code: 'UNHEALTHY_SLOTS' })
  assert.deepEqual(store.pruneHistory({ forceAtLeastOne: true }), [])
  assert.ok(storage.memory.has(store.prefix + 'archive:evict-guard-1'))
  assert.ok(storage.memory.has(store.prefix + 'records:evict-guard-1:0'))
  assert.ok(slotReads >= 1)
  storage.getStorageSync = origGet
  store.close()
})

test('P0-04: removeHistory blocks when writeProtected and protects active sessions', () => {
  const storage = mockStorage()
  const store = Store.openDrillStore(storage, OWNER_A)
  const s1 = makeFinishedSession('prot-del-1', OWNER_A, WALL + 1000, 1)
  assert.equal(store.begin(s1).ok, true)
  assert.equal(store.archive(s1).ok, true)
  assert.equal(store.retireSession(s1.state.id), true)

  // Corrupt slot B to put store in writeProtected state.
  storage.memory.set(store.prefix + 'b', '{bad')
  assert.equal(store.removeHistory('prot-del-1', OWNER_A), false)
  assert.equal(store.writeProtected, true)
  assert.ok(storage.memory.has(store.prefix + 'archive:prot-del-1'))
  store.close()
})

test('P0-04: history-index quota error after confirmed archive does NOT trigger extra archive evictions', () => {
  const storage = mockStorage()
  const store = Store.openDrillStore(storage, OWNER_A)
  for (let i = 1; i <= 3; i++) {
    const old = makeFinishedSession('keep-old-' + i, OWNER_A, WALL + i * 10000, 2)
    assert.equal(store.begin(old).ok, true)
    assert.equal(store.archive(old).ok, true)
    assert.equal(store.retireSession(old.state.id), true)
  }

  const fresh = makeFinishedSession('idx-quota-new', OWNER_A, WALL + 90000, 2)
  assert.equal(store.begin(fresh).ok, true)
  const idxKey = store.prefix + 'history-index'
  const origSet = storage.setStorageSync.bind(storage)
  storage.setStorageSync = (k, v) => {
    if (k === idxKey) throw new Error('storage quota exceeded on index')
    return origSet(k, v)
  }
  const archRes = store.archive(fresh)
  assert.equal(archRes.ok, false)
  assert.equal(archRes.archiveConfirmed, true)
  assert.equal(archRes.stage, 'history_index')
  assert.equal(archRes.error, 'capacity')
  // ALL 3 previous archives MUST remain untouched!
  for (let i = 1; i <= 3; i++) {
    assert.ok(storage.memory.has(store.prefix + 'archive:keep-old-' + i), `keep-old-${i} must not be evicted on index quota error`)
  }
  storage.setStorageSync = origSet
  store.close()
})

// --- v2.0.16 Round-3 High-Risk Counterexample Tests (P0-A, P1-A, P1-B) ---

test('P0-A: cold-recovered old slot A finishing again refuses overwriting newer complete archive', () => {
  const storage = mockStorage()
  const w1 = Store.openDrillStore(storage, OWNER_A)
  const s = makeFinishedSession('no-overwrite-newer', OWNER_A, WALL, 130)
  s.state.phase = Engine.DRILL_PHASE.RUNNING
  assert.equal(w1.begin(s).ok, true) // slot a: 130 records, rev X
  const oldRev = s.state.revision
  const rawSlotA = storage.memory.get(w1.prefix + 'a')

  // Advance to 132 records & archive completely (slot b + archive doc).
  s.state.revision = oldRev + 5
  s.records.push({ ...s.records[129], id: 'no-overwrite-newer.r131', seq: 131, round: 131, plannedStartMs: 130 * 60000, sampleMs: 130 * 60000 + 50000 })
  s.records.push({ ...s.records[129], id: 'no-overwrite-newer.r132', seq: 132, round: 132, plannedStartMs: 131 * 60000, sampleMs: 131 * 60000 + 50000 })
  s.state.nextSeq = 132
  s.state.phase = Engine.DRILL_PHASE.FINISHED
  assert.equal(w1.archive(s).ok, true)
  const archKey = w1.prefix + 'archive:no-overwrite-newer'
  const origArchRaw = storage.memory.get(archKey)
  const origBlock0Raw = storage.memory.get(w1.prefix + 'records:no-overwrite-newer:0')
  w1.close()

  // Corrupt slot b so cold recovery loads older slot a; finish old slot a and try archive().
  storage.memory.set(w1.prefix + 'b', '{corrupt')
  const w2 = Store.openDrillStore(storage, OWNER_A)
  assert.equal(w2.recoveredOlder, true)
  assert.equal(w2.session.records.length, 130)
  w2.session.state.phase = Engine.DRILL_PHASE.FINISHED
  w2.session.state.revision = oldRev + 1
  const blocked = w2.archive(w2.session)
  assert.equal(blocked.ok, false)
  assert.equal(blocked.error, 'conflict')
  assert.equal(blocked.reason, 'newer_archive_exists')
  assert.equal(w2.writeProtected, true)
  assert.equal(storage.memory.get(archKey), origArchRaw, 'newer complete archive must stay intact')
  assert.equal(storage.memory.get(w1.prefix + 'records:no-overwrite-newer:0'), origBlock0Raw, 'shared block must stay intact')
  assert.equal(storage.memory.get(w1.prefix + 'a'), rawSlotA)
  w2.close()
})

test('P0-A: same-ID foreign-owner archive blocks archive() BEFORE writing any shared blocks or live slots', () => {
  const storage = mockStorage()
  const store = Store.openDrillStore(storage, OWNER_A)
  const s = makeFinishedSession('foreign-arch-pre', OWNER_A, WALL, 160)
  s.state.phase = Engine.DRILL_PHASE.RUNNING
  assert.equal(store.begin(s).ok, true)
  s.state.phase = Engine.DRILL_PHASE.FINISHED

  // Plant a foreign-owner archive under the same sessionId before archive() runs.
  const foreign = makeFinishedSession('foreign-arch-pre', OWNER_B, WALL, 1)
  const archKey = store.prefix + 'archive:foreign-arch-pre'
  storage.memory.set(archKey, JSON.stringify({
    schemaVersion: 1,
    sequence: 1,
    state: foreign.state,
    blockCount: 0,
    tail: foreign.records
  }))

  let writesDuringArchive = 0
  const origSet = storage.setStorageSync.bind(storage)
  storage.setStorageSync = (k, v) => {
    writesDuringArchive++
    return origSet(k, v)
  }
  const res = store.archive(s)
  storage.setStorageSync = origSet

  assert.equal(res.ok, false)
  assert.equal(res.error, 'review')
  assert.equal(store.review, true)
  assert.equal(writesDuringArchive, 0, 'MUST NOT write any shared block or A/B slot before pre-write archive check')
  store.close()
})

test('P0-A: persisted immutable block contentHash and manifest blockHashes detect silent block tampering on cold recovery and readHistory', () => {
  function hashText(str) {
    let h1 = 0x811c9dc5
    let h2 = 0x01000193
    for (let i = 0; i < str.length; i++) {
      const c = str.charCodeAt(i)
      h1 ^= c
      h1 = Math.imul(h1, 0x01000193)
      h2 ^= (c + (i & 0xff))
      h2 = Math.imul(h2, 0x85ebca6b)
    }
    return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0')
  }

  const storage = mockStorage()
  const store = Store.openDrillStore(storage, OWNER_A)
  // 160 records (>= 128 + 24) ensures BOTH live slot A and archived slot B reference block 0.
  const s = makeFinishedSession('block-hash-check', OWNER_A, WALL, 160)
  assert.equal(store.begin(s).ok, true)
  assert.equal(store.archive(s).ok, true)
  assert.equal(store.isArchivedConfirmed(s), true)

  const b0Key = store.prefix + 'records:block-hash-check:0'
  const origBlock0 = storage.memory.get(b0Key)
  const parsedBlock = JSON.parse(origBlock0)
  assert.equal(typeof parsedBlock.contentHash, 'string')
  assert.ok(parsedBlock.contentHash.length >= 16)
  const archDoc = JSON.parse(storage.memory.get(store.prefix + 'archive:block-hash-check'))
  assert.equal(archDoc.blockHashes.length, 1)
  assert.equal(archDoc.blockHashes[0], parsedBlock.contentHash)
  store.close()

  // Tamper block record netMs WITHOUT updating contentHash -> caught by readHistory, isArchivedConfirmed, and cold open.
  const tampered = JSON.parse(origBlock0)
  tampered.records[0].netMs = 99999
  storage.memory.set(b0Key, JSON.stringify(tampered))

  const reader1 = Store.openDrillStore(storage, OWNER_A)
  assert.equal(reader1.readFailed, true)
  assert.equal(reader1.writeProtected, true)
  assert.equal(reader1.readHistory('block-hash-check'), null)
  assert.equal(reader1.isArchivedConfirmed(s), false)
  reader1.close()

  // Even if attacker FORGES block.contentHash to match the tampered records, manifest blockHashes catches it!
  tampered.contentHash = hashText(JSON.stringify(tampered.records))
  assert.notEqual(tampered.contentHash, parsedBlock.contentHash)
  storage.memory.set(b0Key, JSON.stringify(tampered))
  const reader2 = Store.openDrillStore(storage, OWNER_A)
  assert.equal(reader2.readFailed, true)
  assert.equal(reader2.writeProtected, true)
  assert.equal(reader2.readHistory('block-hash-check'), null)
  assert.equal(reader2.isArchivedConfirmed(s), false)
  reader2.close()
})

test('P1-B: first begin() real prefix truncation heals via retryUnconfirmed() restoring store.session cleanly', () => {
  const storage = mockStorage()
  const store = Store.openDrillStore(storage, OWNER_A)
  const s = makeFinishedSession('begin-torn-heal', OWNER_A, WALL, 1)
  s.state.phase = Engine.DRILL_PHASE.RUNNING

  storage.failNextReadback = true
  const failed = store.begin(s)
  assert.equal(failed.ok, false)
  assert.equal(failed.error, 'readback')
  assert.equal(store.unconfirmed, true)
  assert.equal(store.writeProtected, true)
  assert.equal(store.session, null)

  // Retry via retryUnconfirmed() replays exact original payload and restores session!
  const healed = store.retryUnconfirmed()
  assert.equal(healed.ok, true)
  assert.equal(healed.isBegin, true)
  assert.equal(store.unconfirmed, false)
  assert.equal(store.writeProtected, false)
  assert.equal(store.session, s)

  // Follow-up save writes cleanly to alternate slot b with sequence 2!
  s.state.revision++
  s.state.activeMs = 4500
  const next = store.save(s)
  assert.equal(next.ok, true)
  assert.equal(next.sequence, 2)
  store.close()
})

test('P1-B: running snapshot real prefix truncation + activeMs advance rejects mutated save(), heals via retryUnconfirmed(), then saves latest state', () => {
  const storage = mockStorage()
  const store = Store.openDrillStore(storage, OWNER_A)
  const s = makeFinishedSession('run-torn-advance', OWNER_A, WALL, 1)
  s.state.phase = Engine.DRILL_PHASE.RUNNING
  assert.equal(store.begin(s).ok, true)
  const rawA = storage.memory.get(store.prefix + 'a')

  storage.failNextReadback = true
  s.state.revision++
  s.state.activeMs = 2000
  assert.equal(store.save(s).ok, false)
  assert.equal(store.unconfirmed, true)

  // Advance activeMs further (mutating session).
  s.state.revision++
  s.state.activeMs = 6500
  const directMutated = store.save(s)
  assert.equal(directMutated.ok, false)
  assert.equal(directMutated.reason, 'payload_mismatch')
  assert.equal(storage.memory.get(store.prefix + 'a'), rawA)

  // retryUnconfirmed() replays exact seq=2/activeMs=2000 payload safely, then save() writes latest seq=3/activeMs=6500!
  const healed = store.retryUnconfirmed()
  assert.equal(healed.ok, true)
  assert.equal(store.unconfirmed, false)
  assert.equal(store.writeProtected, false)
  assert.equal(JSON.parse(storage.memory.get(store.prefix + 'b')).state.activeMs, 2000)

  const latestSaved = store.save(s)
  assert.equal(latestSaved.ok, true)
  assert.equal(latestSaved.sequence, 3)
  assert.equal(JSON.parse(storage.memory.get(store.prefix + 'a')).state.activeMs, 6500)
  store.close()
})

test('P1-A: post-archive pruneHistory throwing error in collectArchivesMeta/listScopeKeys hits outer catch and returns warning', () => {
  const storage = mockStorage()
  const store = Store.openDrillStore(storage, OWNER_A)
  const s = makeFinishedSession('prune-throw-safe', OWNER_A, WALL, 2)
  assert.equal(store.begin(s).ok, true)

  const origInfo = storage.getStorageInfoSync.bind(storage)
  const origSet = storage.setStorageSync.bind(storage)
  let indexWritten = false
  let infoCallsAfterIndex = 0
  storage.setStorageSync = (k, v) => {
    origSet(k, v)
    if (k === store.prefix + 'history-index') indexWritten = true
  }
  storage.getStorageInfoSync = () => {
    if (indexWritten) {
      infoCallsAfterIndex++
      // Let pruneHistory()'s 1st call (inspectDualSlots) succeed; throw on 2nd call (collectArchivesMeta -> listScopeKeys).
      if (infoCallsAfterIndex === 2) throw new Error('storage info failed during auto prune')
    }
    return origInfo()
  }

  const res = store.archive(s)
  storage.getStorageInfoSync = origInfo
  storage.setStorageSync = origSet

  assert.equal(infoCallsAfterIndex, 2)
  assert.equal(res.ok, true)
  assert.equal(res.id, 'prune-throw-safe')
  assert.ok(typeof res.warning === 'string' && res.warning.includes('auto prune'), 'expected non-empty warning from archive outer catch')
  assert.equal(store.isArchivedConfirmed(s), true)
  assert.ok(store.readHistory('prune-throw-safe'))
  store.close()
})

test('R4-01: old A slot recovery (127 recs) advancing to 152 recs is blocked by same-ID archive and immutable block conflict', () => {
  const storage = mockStorage()
  const w1 = Store.openDrillStore(storage, OWNER_A)
  const sOld = makeFinishedSession('r4-01-id', OWNER_A, WALL, 127)
  sOld.state.phase = Engine.DRILL_PHASE.RUNNING
  assert.equal(w1.begin(sOld).ok, true)
  const rawSlotA = storage.memory.get(w1.prefix + 'a')
  const prefix = w1.prefix
  w1.close()

  // Seed a newer complete 152-record FINISHED archive (+ block 0) in a separate store, then plant into storage.
  const archMem = new Map()
  const archStorage = mockStorage(archMem)
  const wArch = Store.openDrillStore(archStorage, OWNER_A)
  const sFull = makeFinishedSession('r4-01-id', OWNER_A, WALL, 152)
  assert.equal(wArch.begin(sFull).ok, true)
  assert.equal(wArch.archive(sFull).ok, true)
  const archKey = prefix + 'archive:r4-01-id'
  const block0Key = prefix + 'records:r4-01-id:0'
  const origArchRaw = archMem.get(archKey)
  const origBlock0Raw = archMem.get(block0Key)
  wArch.close()

  storage.memory.set(archKey, origArchRaw)
  storage.memory.set(block0Key, origBlock0Raw)
  storage.memory.delete(prefix + 'b')

  // 1. Cold open from old A slot (127 recs) immediately detects conflict & protects archive/block 0.
  const w2 = Store.openDrillStore(storage, OWNER_A)
  assert.equal(w2.archiveConflict, true)
  assert.equal(w2.writeProtected, true)

  // Advance recovered session to 152 recs (would normally trigger block 0 flush) and call save().
  w2.session.records = sFull.records.slice(0, 152).map(r => ({ ...r }))
  w2.session.state.revision += 5
  const saveRes = w2.save(w2.session)
  assert.equal(saveRes.ok, false)
  assert.equal(saveRes.error, 'conflict')
  assert.equal(storage.memory.get(archKey), origArchRaw)
  assert.equal(storage.memory.get(block0Key), origBlock0Raw)
  assert.equal(storage.memory.get(prefix + 'a'), rawSlotA)
  assert.equal(storage.memory.has(prefix + 'b'), false)
  w2.close()

  // 2. Even without an archive entry, conflicting immutable block 0 blocks flushImmutableBlocks() cleanly.
  const storageNoArch = mockStorage()
  storageNoArch.memory.set(prefix + 'a', rawSlotA)
  const w3 = Store.openDrillStore(storageNoArch, OWNER_A)
  assert.equal(w3.archiveConflict, false)
  const tamperedBlock = JSON.parse(origBlock0Raw)
  tamperedBlock.records[0].netMs = 12345
  storageNoArch.memory.set(block0Key, JSON.stringify(tamperedBlock))
  const tamperedBlockRaw = storageNoArch.memory.get(block0Key)
  w3.session.records = sFull.records.slice(0, 152).map(r => ({ ...r }))
  w3.session.state.revision += 5
  const blkRes = w3.save(w3.session)
  assert.equal(blkRes.ok, false)
  assert.equal(blkRes.error, 'conflict')
  assert.equal(blkRes.reason, 'immutable_block_conflict')
  assert.equal(w3.writeProtected, true)
  assert.equal(w3.archiveConflict, false)
  assert.equal(w3.protectionReason, 'immutable_block_conflict')
  assert.equal(storageNoArch.memory.get(block0Key), tamperedBlockRaw)
  w3.close()
})

test('R4-02: deleting stateHash or recordsHash from snapshot or archive rejects read even when data is tampered', () => {
  const storage = mockStorage()
  const store = Store.openDrillStore(storage, OWNER_A)
  const s = makeFinishedSession('r4-02-hashes', OWNER_A, WALL, 2)
  assert.equal(store.begin(s).ok, true)
  assert.equal(store.archive(s).ok, true)
  const prefix = store.prefix
  const origSlotA = storage.memory.get(prefix + 'a')
  const origArch = storage.memory.get(prefix + 'archive:r4-02-hashes')
  store.close()

  for (const field of ['stateHash', 'recordsHash']) {
    // Snapshot missing hash
    const snapMem = new Map(storage.memory)
    const snapDoc = JSON.parse(origSlotA)
    delete snapDoc[field]
    snapDoc.tail[0].netMs = 88888
    snapMem.set(prefix + 'a', JSON.stringify(snapDoc))
    snapMem.delete(prefix + 'b')
    const snapReader = Store.openDrillStore(mockStorage(snapMem), OWNER_A)
    assert.equal(snapReader.readFailed, true, `snapshot missing ${field} must be rejected`)
    assert.equal(snapReader.session, null)
    snapReader.close()

    // Archive missing hash
    const archMem = new Map(storage.memory)
    const archDoc = JSON.parse(origArch)
    delete archDoc[field]
    archDoc.tail[0].netMs = 88888
    archMem.set(prefix + 'archive:r4-02-hashes', JSON.stringify(archDoc))
    const archReader = Store.openDrillStore(mockStorage(archMem), OWNER_A)
    assert.equal(archReader.readHistory('r4-02-hashes'), null, `archive missing ${field} must be rejected`)
    assert.equal(archReader.isArchivedConfirmed(s), false, `isArchivedConfirmed missing ${field} must return false`)
    archReader.close()
  }

  // R4-02 strengthened: keeping ALL record/state/block content 100% untouched, independently delete
  // ONLY stateHash, ONLY recordsHash, or ONLY blockHashes on a chunked 152-record snapshot and archive.
  const blkStorage = mockStorage()
  const blkStore = Store.openDrillStore(blkStorage, OWNER_A)
  const sBlk = makeFinishedSession('r4-02-untampered', OWNER_A, WALL, 152)
  assert.equal(blkStore.begin(sBlk).ok, true)
  assert.equal(blkStore.archive(sBlk).ok, true)
  const blkPrefix = blkStore.prefix
  const origBlkSlot = blkStorage.memory.get(blkPrefix + 'b')
  const origBlkArch = blkStorage.memory.get(blkPrefix + 'archive:r4-02-untampered')
  assert.equal(JSON.parse(origBlkSlot).blockCount, 1)
  assert.equal(JSON.parse(origBlkArch).blockHashes.length, 1)
  blkStore.close()

  for (const field of ['stateHash', 'recordsHash', 'blockHashes']) {
    const snapMem = new Map(blkStorage.memory)
    const snapDoc = JSON.parse(origBlkSlot)
    delete snapDoc[field]
    snapMem.set(blkPrefix + 'a', JSON.stringify(snapDoc))
    snapMem.delete(blkPrefix + 'b')
    const snapReader = Store.openDrillStore(mockStorage(snapMem), OWNER_A)
    assert.equal(snapReader.readFailed, true, `untampered snapshot missing ${field} must be rejected`)
    assert.equal(snapReader.writeProtected, true)
    assert.equal(snapReader.session, null)
    snapReader.close()

    const archMem = new Map(blkStorage.memory)
    const archDoc = JSON.parse(origBlkArch)
    delete archDoc[field]
    archMem.set(blkPrefix + 'archive:r4-02-untampered', JSON.stringify(archDoc))
    const archReader = Store.openDrillStore(mockStorage(archMem), OWNER_A)
    assert.equal(archReader.readHistory('r4-02-untampered'), null, `untampered archive missing ${field} must be rejected`)
    assert.equal(archReader.isArchivedConfirmed(sBlk), false, `untampered isArchivedConfirmed missing ${field} must return false`)
    archReader.close()
  }
})

test('R4-09: retryUnconfirmed() rejects replay with zero slot writes if referenced immutable block corrupted', () => {
  const storage = mockStorage()
  const store = Store.openDrillStore(storage, OWNER_A)
  const s = makeFinishedSession('r4-09-blk-corrupt', OWNER_A, WALL, 152)
  s.state.phase = Engine.DRILL_PHASE.RUNNING
  assert.equal(store.begin(s).ok, true)

  // Save with an added record so next write references block 0 and gets truncated into unconfirmed.
  s.records.push({ ...s.records[151], id: 'r4-09-blk-corrupt.r153', seq: 153, round: 153 })
  s.state.revision++
  storage.failNextReadback = true
  const bad = store.save(s)
  assert.equal(bad.ok, false)
  assert.equal(store.unconfirmed, true)

  const b0Key = store.prefix + 'records:r4-09-blk-corrupt:0'
  const slotBKey = store.prefix + 'b'
  const tornRawB = storage.memory.get(slotBKey)
  assert.ok(storage.memory.has(b0Key))
  // Corrupt block 0 referenced by pending.snapshot.blockHashes.
  storage.memory.set(b0Key, '{corrupt-block')

  let writes = 0
  const origSet = storage.setStorageSync.bind(storage)
  storage.setStorageSync = (k, v) => { writes++; return origSet(k, v) }
  const retry = store.retryUnconfirmed()
  storage.setStorageSync = origSet

  assert.equal(retry.ok, false)
  assert.equal(retry.reason, 'pending_block_corrupt')
  assert.equal(writes, 0, 'MUST NOT write any slot when referenced immutable block is corrupted')
  assert.equal(store.unconfirmed, true)
  assert.equal(store.writeProtected, true)
  assert.equal(storage.memory.get(slotBKey), tornRawB)
  store.close()
})

// --- v2.0.16 Round-6 P1-04 & P1-05 Counterexample Tests ---

test('P1-04: cold recovery distinguishes transient read_error (recoverable via reverify), corrupt archive, and real archive_conflict (safe discard)', () => {
  const storage = mockStorage()
  const w1 = Store.openDrillStore(storage, OWNER_A)
  const s = makeFinishedSession('p1-04-classes', OWNER_A, WALL, 130)
  s.state.phase = Engine.DRILL_PHASE.RUNNING
  assert.equal(w1.begin(s).ok, true)
  const prefix = w1.prefix
  const rawOldSlotA = storage.memory.get(prefix + 'a')
  w1.close()

  // Seed a newer complete archive in disk storage.
  const archMem = new Map()
  const archTmp = Store.openDrillStore(mockStorage(archMem), OWNER_A)
  const sFull = makeFinishedSession('p1-04-classes', OWNER_A, WALL, 152)
  assert.equal(archTmp.begin(sFull).ok, true)
  assert.equal(archTmp.archive(sFull).ok, true)
  const archKey = prefix + 'archive:p1-04-classes'
  const block0Key = prefix + 'records:p1-04-classes:0'
  const origArchRaw = archMem.get(archKey)
  const origBlock0Raw = archMem.get(block0Key)
  archTmp.close()

  // 1. Transient read_error when reading archive during cold recovery: MUST be recoverable, NOT archiveConflict!
  const transientMem = new Map(storage.memory)
  transientMem.set(archKey, origArchRaw)
  transientMem.set(block0Key, origBlock0Raw)
  const transientStorage = mockStorage(transientMem)
  const origGet = transientStorage.getStorageSync.bind(transientStorage)
  let throwOnArch = true
  transientStorage.getStorageSync = key => {
    if (throwOnArch && key === archKey) throw new Error('transient disk io')
    return origGet(key)
  }
  const sTransient = Store.openDrillStore(transientStorage, OWNER_A)
  assert.equal(sTransient.writeProtected, true)
  assert.equal(sTransient.archiveReadError, true)
  assert.equal(sTransient.archiveConflict, false, 'transient read_error must NOT be misclassified as archiveConflict')
  // Wait: remove conflicting archive to prove reverify recovers cleanly when storage comes back without conflict.
  transientMem.delete(archKey)
  throwOnArch = false
  const revOk = sTransient.reverify()
  assert.equal(revOk.ok, true)
  assert.equal(sTransient.writeProtected, false)
  assert.equal(sTransient.archiveReadError, false)
  sTransient.session.state.revision++
  assert.equal(sTransient.save(sTransient.session).ok, true)
  sTransient.close()

  // 2. Corrupt archive on cold recovery: strictly writeProtected, NOT archiveConflict.
  const corruptMem = new Map()
  corruptMem.set(prefix + 'a', rawOldSlotA)
  corruptMem.set(archKey, '{bad-archive')
  const sCorrupt = Store.openDrillStore(mockStorage(corruptMem), OWNER_A)
  assert.equal(sCorrupt.writeProtected, true)
  assert.equal(sCorrupt.archiveConflict, false)
  assert.equal(sCorrupt.archiveReadError, false)
  assert.equal(sCorrupt.reverify().ok, false)
  assert.equal(sCorrupt.save(sCorrupt.session).ok, false)
  sCorrupt.close()

  // 3. Real archive_conflict: strictly rejects overwrite, discardConflictedSession safely clears old slot without touching archive/blocks.
  const conflictMem = new Map()
  conflictMem.set(prefix + 'a', rawOldSlotA)
  conflictMem.set(archKey, origArchRaw)
  conflictMem.set(block0Key, origBlock0Raw)
  const conflictStorage = mockStorage(conflictMem)
  const sConflict = Store.openDrillStore(conflictStorage, OWNER_A)
  assert.equal(sConflict.writeProtected, true)
  assert.equal(sConflict.archiveConflict, true)
  assert.equal(sConflict.archiveReadError, false)
  assert.equal(sConflict.reverify().ok, false)
  sConflict.session.state.revision++
  assert.equal(sConflict.save(sConflict.session).ok, false)
  assert.equal(conflictMem.get(archKey), origArchRaw)
  assert.equal(conflictMem.get(block0Key), origBlock0Raw)

  const discarded = sConflict.discardConflictedSession()
  assert.equal(discarded.ok, true)
  assert.equal(discarded.slotsCleared, true)
  assert.equal(sConflict.session, null)
  assert.equal(sConflict.archiveConflict, false)
  assert.equal(conflictMem.get(archKey), origArchRaw, 'disk archive must stay byte-identical')
  assert.equal(conflictMem.get(block0Key), origBlock0Raw, 'disk block 0 must stay byte-identical')
  assert.equal(sConflict.readHistory('p1-04-classes').records.length, 152)
  sConflict.close()
})

test('P1-05: after block 0 flushes and slot B hits quota (unconfirmed cleared), ordinary save() retry MUST re-verify block 0 before writing slot B', () => {
  const runCase = mutateBlock => {
    const storage = mockStorage()
    const store = Store.openDrillStore(storage, OWNER_A)
    const s = makeFinishedSession('p1-05-' + mutateBlock, OWNER_A, WALL, 151)
    s.state.phase = Engine.DRILL_PHASE.RUNNING
    assert.equal(store.begin(s).ok, true) // 151 recs in Slot A, blockCount === 0 (< 128 + 24)
    const prefix = store.prefix
    const b0Key = prefix + 'records:' + s.state.id + ':0'
    const slotBKey = prefix + 'b'
    assert.equal(storage.memory.has(b0Key), false)

    // Add 152nd record -> flushImmutableBlocks writes block 0, then Slot B hits quota (untouched -> unconfirmed cleared!).
    s.records.push({ ...s.records[150], id: s.state.id + '.r152', seq: 152, round: 152, plannedStartMs: 151 * 60000, sampleMs: 151 * 60000 + 50000 })
    s.state.nextSeq = 152
    s.state.revision++
    const origSet = storage.setStorageSync.bind(storage)
    storage.setStorageSync = (k, v) => {
      if (k === slotBKey) throw new Error('storage quota exceeded')
      return origSet(k, v)
    }
    const failRes = store.save(s)
    storage.setStorageSync = origSet
    assert.equal(failRes.ok, false)
    assert.equal(failRes.error, 'capacity')
    assert.equal(store.unconfirmed, false, 'untouched quota failure clears unconfirmed')
    assert.ok(storage.memory.has(b0Key), 'block 0 was written to disk')
    assert.equal(storage.memory.has(slotBKey), false, 'slot B was not written')

    if (mutateBlock === 'corrupt') {
      const doc = JSON.parse(storage.memory.get(b0Key))
      doc.records[0].netMs = 77777
      storage.memory.set(b0Key, JSON.stringify(doc))
    } else if (mutateBlock === 'missing') {
      storage.memory.delete(b0Key)
    }

    const retry = store.save(s)
    if (mutateBlock === 'intact') {
      assert.equal(retry.ok, true)
      assert.equal(retry.blockCount, 1)
      assert.ok(storage.memory.has(slotBKey))
      store.close()
      const reader = Store.openDrillStore(storage, OWNER_A)
      assert.equal(reader.session.records.length, 152)
      reader.close()
    } else {
      assert.equal(retry.ok, false, `ordinary save retry must reject when block 0 is ${mutateBlock}`)
      assert.equal(retry.error, 'corrupt')
      assert.equal(retry.reason, mutateBlock === 'corrupt' ? 'unconfirmed_block_corrupt' : 'unconfirmed_block_missing')
      assert.equal(store.writeProtected, true)
      assert.equal(storage.memory.has(slotBKey), false, 'slot B must NEVER reference bad or missing block 0')
      store.close()
    }
  }

  runCase('corrupt')
  runCase('missing')
  runCase('intact')
})

// --- v2.0.16 Round-7 Final Closure Counterexample Tests ---

test('P1-02: top slot B and block 0 disappearing after transient read_error forces sequence_rollback rejection in reverify() and save()', () => {
  const storage = mockStorage()
  const w1 = Store.openDrillStore(storage, OWNER_A)
  const s = makeFinishedSession('p1-02-rollback', OWNER_A, WALL, 151)
  s.state.phase = Engine.DRILL_PHASE.RUNNING
  assert.equal(w1.begin(s).ok, true) // Slot A seq=1, 151 recs, blockCount=0
  s.records.push({ ...s.records[150], id: s.state.id + '.r152', seq: 152, round: 152, plannedStartMs: 151 * 60000, sampleMs: 151 * 60000 + 50000 })
  s.state.nextSeq = 152
  s.state.revision++
  assert.equal(w1.save(s).ok, true) // Slot B seq=2, 152 recs, blockCount=1 ref block 0
  const prefix = w1.prefix
  const aKey = prefix + 'a'
  const bKey = prefix + 'b'
  const b0Key = prefix + 'records:' + s.state.id + ':0'
  const origA = storage.memory.get(aKey)
  assert.equal(JSON.parse(origA).blockCount, 0)
  assert.equal(JSON.parse(storage.memory.get(bKey)).blockCount, 1)
  assert.ok(storage.memory.has(b0Key))
  w1.close()

  // Cold open B (seq=2) while Slot A hits transient read_error.
  const origGet = storage.getStorageSync.bind(storage)
  let failSlotA = true
  storage.getStorageSync = k => {
    if (failSlotA && k === aKey) throw new Error('transient IO on slot A')
    return origGet(k)
  }
  const w2 = Store.openDrillStore(storage, OWNER_A)
  assert.equal(w2.writeProtected, true)
  assert.equal(w2.protectionReason, 'read_error')
  assert.equal(w2.session.records.length, 152)

  // Now B and block 0 vanish, leaving only A (seq=1), and transient read_error clears.
  storage.memory.delete(bKey)
  storage.memory.delete(b0Key)
  failSlotA = false
  storage.getStorageSync = origGet

  let writes = 0
  const origSet = storage.setStorageSync.bind(storage)
  storage.setStorageSync = (k, v) => { writes++; return origSet(k, v) }

  const rev1 = w2.reverify()
  assert.equal(rev1.ok, false)
  assert.equal(rev1.error, 'conflict')
  assert.equal(rev1.reason, 'top_slot_missing')
  assert.equal(w2.writeProtected, true)
  assert.equal(w2.protectionReason, 'sequence_rollback')

  // Second reverify() must STAY rejected (hard fault cannot downgrade or self-clear).
  const rev2 = w2.reverify()
  assert.equal(rev2.ok, false)
  assert.equal(rev2.reason, 'sequence_rollback')
  assert.equal(w2.writeProtected, true)

  // Subsequent save() MUST be rejected with zero writes and never emit a snapshot referencing missing block 0.
  w2.session.state.revision++
  const saveRes = w2.save(w2.session)
  assert.equal(saveRes.ok, false)
  assert.equal(saveRes.error, 'conflict')
  assert.equal(saveRes.reason, 'sequence_rollback')
  assert.equal(writes, 0)
  assert.equal(storage.memory.get(aKey), origA)
  assert.equal(storage.memory.has(bKey), false)
  assert.equal(storage.memory.has(b0Key), false)
  storage.setStorageSync = origSet
  w2.close()

  // Same-sequence slot content change on disk must also be rejected by reverify() and save().
  const storage2 = mockStorage()
  const w3 = Store.openDrillStore(storage2, OWNER_A)
  const s3 = makeFinishedSession('p1-02-same-seq', OWNER_A, WALL, 2)
  s3.state.phase = Engine.DRILL_PHASE.RUNNING
  assert.equal(w3.begin(s3).ok, true)
  const altKey = w3.prefix + 'b'
  const origGet2 = storage2.getStorageSync.bind(storage2)
  let failAlt = true
  storage2.getStorageSync = k => {
    if (failAlt && k === altKey) throw new Error('transient alt IO')
    return origGet2(k)
  }
  storage2.memory.set(altKey, '{"temp":1}')
  w3.close()
  const w4 = Store.openDrillStore(storage2, OWNER_A)
  assert.equal(w4.protectionReason, 'read_error')
  // Replace Slot A with another valid snapshot holding the exact SAME sequence=1!
  const altMem = new Map()
  const tmpStore = Store.openDrillStore(mockStorage(altMem), OWNER_A)
  const sDiff = makeFinishedSession('p1-02-same-seq', OWNER_A, WALL + 5000, 2)
  sDiff.state.phase = Engine.DRILL_PHASE.RUNNING
  assert.equal(tmpStore.begin(sDiff).ok, true)
  const sameSeqDifferentRaw = altMem.get(tmpStore.prefix + 'a')
  tmpStore.close()
  storage2.memory.set(w4.prefix + 'a', sameSeqDifferentRaw)
  storage2.memory.delete(altKey)
  failAlt = false
  storage2.getStorageSync = origGet2

  const revMut = w4.reverify()
  assert.equal(revMut.ok, false)
  assert.equal(revMut.reason, 'slot_content_changed')
  assert.equal(w4.protectionReason, 'sequence_rollback')
  assert.equal(w4.save(w4.session).ok, false)
  w4.close()
})

test('P1-03: discardConflictedSession aborts with zero overwrites when unobserved higher-sequence slot suddenly appears', () => {
  const storage = mockStorage()
  const w1 = Store.openDrillStore(storage, OWNER_A)
  const s = makeFinishedSession('p1-03-unobserved', OWNER_A, WALL, 130)
  s.state.phase = Engine.DRILL_PHASE.RUNNING
  assert.equal(w1.begin(s).ok, true) // Slot A seq=1
  const prefix = w1.prefix
  const aKey = prefix + 'a'
  const bKey = prefix + 'b'
  const archKey = prefix + 'archive:' + s.state.id
  const b0Key = prefix + 'records:' + s.state.id + ':0'
  const idxKey = prefix + 'history-index'
  const origA = storage.memory.get(aKey)

  // Archive seq=2 (152 recs) onto disk.
  const archFull = makeFinishedSession('p1-03-unobserved', OWNER_A, WALL, 152)
  s.records = archFull.records.map(r => ({ ...r }))
  s.state.nextSeq = 152
  s.state.revision = archFull.state.revision
  s.state.phase = Engine.DRILL_PHASE.FINISHED
  assert.equal(w1.archive(s).ok, true)
  const origArchRaw = storage.memory.get(archKey)
  const origBlock0Raw = storage.memory.get(b0Key)
  const origIdxRaw = storage.memory.get(idxKey)

  // Build seq=3 (155 recs, RUNNING) in a separate temp store using the exact same session & block 0 records.
  const newerMem = new Map()
  const wNewer = Store.openDrillStore(mockStorage(newerMem), OWNER_A)
  const sSeq = makeFinishedSession('p1-03-unobserved', OWNER_A, WALL, 130)
  sSeq.state.phase = Engine.DRILL_PHASE.RUNNING
  assert.equal(wNewer.begin(sSeq).ok, true) // seq=1 (slot a)
  const s155 = makeFinishedSession('p1-03-unobserved', OWNER_A, WALL, 155)
  sSeq.records = s155.records.slice(0, 152).map(r => ({ ...r }))
  sSeq.state.nextSeq = 152
  sSeq.state.revision++
  assert.equal(wNewer.save(sSeq).ok, true) // seq=2 (slot b)
  sSeq.records = s155.records.slice(0, 155).map(r => ({ ...r }))
  sSeq.state.nextSeq = 155
  sSeq.state.revision++
  assert.equal(wNewer.save(sSeq).ok, true) // seq=3 (slot a)
  const origB = newerMem.get(prefix + 'a')
  wNewer.close()
  assert.equal(JSON.parse(origB).sequence, 3)
  assert.equal(JSON.parse(origB).blockHashes[0], JSON.parse(origArchRaw).blockHashes[0])
  storage.memory.set(bKey, origB)
  w1.close()

  // Cold open with Slot A (seq=1) valid, Slot B (seq=3) throwing transient read_error, and Archive (seq=2) causing archive_conflict.
  const origGet = storage.getStorageSync.bind(storage)
  let failSlotB = true
  storage.getStorageSync = k => {
    if (failSlotB && k === bKey) throw new Error('transient read error on B')
    return origGet(k)
  }
  const w2 = Store.openDrillStore(storage, OWNER_A)
  assert.equal(w2.archiveConflict, true)
  assert.equal(w2.protectionReason, 'archive_conflict')
  assert.equal(w2.session.records.length, 130)

  // Slot B (seq=3) suddenly becomes readable!
  failSlotB = false
  storage.getStorageSync = origGet
  let writes = 0
  const origSet = storage.setStorageSync.bind(storage)
  storage.setStorageSync = (k, v) => { writes++; return origSet(k, v) }

  const res = w2.discardConflictedSession()
  storage.setStorageSync = origSet
  assert.equal(res.ok, false)
  assert.equal(res.reloadRequired, true)
  assert.equal(res.slotsCleared, false)
  assert.equal(w2.reloadRequired, true)
  assert.equal(w2.archiveConflict, false)
  assert.equal(w2.protectionReason, 'newer_slot_detected')
  assert.equal(writes, 0, 'MUST NOT write closed-drill-slot over unobserved newer snapshot')
  assert.equal(storage.memory.get(aKey), origA)
  assert.equal(storage.memory.get(bKey), origB)
  assert.equal(storage.memory.get(archKey), origArchRaw)
  assert.equal(storage.memory.get(b0Key), origBlock0Raw)
  assert.equal(storage.memory.get(idxKey), origIdxRaw)
  w2.close()
})

test('P1-04 & P1-05: immutable_block_conflict stays separate from archiveConflict; hard faults refuse reverify() clearing', () => {
  // 1. Unarchived immutable_block_conflict.
  const s1 = mockStorage()
  const w1 = Store.openDrillStore(s1, OWNER_A)
  const sess = makeFinishedSession('p1-04-blk-only', OWNER_A, WALL, 127)
  sess.state.phase = Engine.DRILL_PHASE.RUNNING
  assert.equal(w1.begin(sess).ok, true)
  const b0Key = w1.prefix + 'records:' + sess.state.id + ':0'
  const archMem = new Map()
  const tmp = Store.openDrillStore(mockStorage(archMem), OWNER_A)
  const full = makeFinishedSession('p1-04-blk-only', OWNER_A, WALL, 152)
  assert.equal(tmp.begin(full).ok, true)
  const badBlk = JSON.parse(archMem.get(b0Key))
  badBlk.records[0].netMs = 99999
  tmp.close()
  s1.memory.set(b0Key, JSON.stringify(badBlk))

  w1.session.records = full.records.map(r => ({ ...r }))
  w1.session.state.nextSeq = 152
  w1.session.state.revision += 3
  const failSave = w1.save(w1.session)
  assert.equal(failSave.ok, false)
  assert.equal(failSave.reason, 'immutable_block_conflict')
  assert.equal(w1.archiveConflict, false)
  assert.equal(w1.protectionReason, 'immutable_block_conflict')
  assert.equal(w1.discardConflictedSession().ok, false)
  // Even after removing conflicting block, reverify() MUST NOT clear hard fault.
  s1.memory.delete(b0Key)
  assert.equal(w1.reverify().ok, false)
  assert.equal(w1.writeProtected, true)
  w1.close()

  // 2. foreign_owner escalated during reverify() cannot be cleared even after foreign slot removed.
  const s2 = mockStorage()
  const w2 = Store.openDrillStore(s2, OWNER_A)
  const sess2 = makeFinishedSession('p1-05-foreign', OWNER_A, WALL, 1)
  sess2.state.phase = Engine.DRILL_PHASE.RUNNING
  assert.equal(w2.begin(sess2).ok, true)
  const bKey2 = w2.prefix + 'b'
  const foreignDoc = makeFinishedSession('foreign-x', OWNER_B, WALL, 1)
  s2.memory.set(bKey2, JSON.stringify({ schemaVersion: 1, sequence: 9, state: foreignDoc.state, blockCount: 0, tail: foreignDoc.records }))
  w2.close()
  const w2r = Store.openDrillStore(s2, OWNER_A)
  assert.equal(w2r.review, true)
  assert.equal(w2r.protectionReason, 'foreign_owner')
  s2.memory.delete(bKey2)
  assert.equal(w2r.reverify().ok, false)
  assert.equal(w2r.writeProtected, true)
  w2r.close()

  // 3. corrupt hard fault cannot be cleared by reverify() even after corrupt slot removed.
  const s3 = mockStorage()
  const w3 = Store.openDrillStore(s3, OWNER_A)
  const sess3 = makeFinishedSession('p1-05-corrupt', OWNER_A, WALL, 1)
  sess3.state.phase = Engine.DRILL_PHASE.RUNNING
  assert.equal(w3.begin(sess3).ok, true)
  const bKey3 = w3.prefix + 'b'
  s3.memory.set(bKey3, '{not-json')
  w3.close()
  const w3r = Store.openDrillStore(s3, OWNER_A)
  assert.equal(w3r.protectionReason, 'corrupt')
  s3.memory.delete(bKey3)
  assert.equal(w3r.reverify().ok, false)
  assert.equal(w3r.writeProtected, true)
  w3r.close()
})

test('P1-05 / P2-02 / P2-03: reused block advances writtenFlushedBlocks, block read error refuses write, and schemaVersion !== 1 rejected everywhere', () => {
  // 1. Reuse existing valid block 0 -> advances writtenFlushedBlocks -> subsequent quota + missing block 0 rejects save()!
  const sReuse = mockStorage()
  const tmpMem = new Map()
  const tmpStore = Store.openDrillStore(mockStorage(tmpMem), OWNER_A)
  const full = makeFinishedSession('p2-02-reuse', OWNER_A, WALL, 152)
  full.state.phase = Engine.DRILL_PHASE.RUNNING
  assert.equal(tmpStore.begin(full).ok, true)
  const b0Key = tmpStore.prefix + 'records:' + full.state.id + ':0'
  const validBlock0 = tmpMem.get(b0Key)
  tmpStore.close()

  const w1 = Store.openDrillStore(sReuse, OWNER_A)
  const sess1 = makeFinishedSession('p2-02-reuse', OWNER_A, WALL, 151)
  sess1.state.phase = Engine.DRILL_PHASE.RUNNING
  assert.equal(w1.begin(sess1).ok, true) // Slot A, blockCount=0
  sReuse.memory.set(b0Key, validBlock0) // Pre-seed identical valid block 0 (schemaVersion: 1)

  w1.session.records = full.records.map(r => ({ ...r }))
  w1.session.state.nextSeq = 152
  w1.session.state.revision++
  const origSet = sReuse.setStorageSync.bind(sReuse)
  sReuse.setStorageSync = (k, v) => {
    if (k === w1.prefix + 'b') throw new Error('storage quota exceeded')
    return origSet(k, v)
  }
  const quotaFail = w1.save(w1.session)
  sReuse.setStorageSync = origSet
  assert.equal(quotaFail.ok, false)
  assert.equal(quotaFail.error, 'capacity')
  assert.equal(w1.minMutableRecordIndex, 128, 'reusing valid block 0 must advance writtenFlushedBlocks')
  // Delete reused block 0 -> retry save() MUST reject as unconfirmed_block_missing!
  sReuse.memory.delete(b0Key)
  const missRetry = w1.save(w1.session)
  assert.equal(missRetry.ok, false)
  assert.equal(missRetry.reason, 'unconfirmed_block_missing')
  assert.equal(sReuse.memory.has(w1.prefix + 'b'), false)
  w1.close()

  // 2. Block read throwing IO error inside flushImmutableBlocks() rejects save() with zero slot writes.
  const sReadErr = mockStorage()
  const w2 = Store.openDrillStore(sReadErr, OWNER_A)
  const sess2 = makeFinishedSession('p1-05-blk-io', OWNER_A, WALL, 151)
  sess2.state.phase = Engine.DRILL_PHASE.RUNNING
  assert.equal(w2.begin(sess2).ok, true)
  const b0Key2 = w2.prefix + 'records:' + sess2.state.id + ':0'
  sReadErr.memory.set(b0Key2, validBlock0.replaceAll('p2-02-reuse', 'p1-05-blk-io'))
  w2.session.records = makeFinishedSession('p1-05-blk-io', OWNER_A, WALL, 152).records
  w2.session.state.nextSeq = 152
  w2.session.state.revision++
  const origGet2 = sReadErr.getStorageSync.bind(sReadErr)
  sReadErr.getStorageSync = k => {
    if (k === b0Key2) throw new Error('disk io error reading block 0')
    return origGet2(k)
  }
  const ioRes = w2.save(w2.session)
  sReadErr.getStorageSync = origGet2
  assert.equal(ioRes.ok, false)
  assert.equal(ioRes.error, 'read_error')
  assert.equal(ioRes.reason, 'unconfirmed_block_read_error')
  assert.equal(sReadErr.memory.has(w2.prefix + 'b'), false)
  w2.close()

  // 3. P2-03: deleting or changing ONLY schemaVersion (records & contentHash untouched) rejected by BOTH cold read and ordinary save() retry.
  for (const mutate of ['delete', 'v2']) {
    const sVer = mockStorage()
    const wv = Store.openDrillStore(sVer, OWNER_A)
    const sv = makeFinishedSession('p2-03-' + mutate, OWNER_A, WALL, 152)
    assert.equal(wv.begin(sv).ok, true)
    assert.equal(wv.archive(sv).ok, true)
    const blkKey = wv.prefix + 'records:' + sv.state.id + ':0'
    const blkDoc = JSON.parse(sVer.memory.get(blkKey))
    if (mutate === 'delete') delete blkDoc.schemaVersion
    else blkDoc.schemaVersion = 2
    sVer.memory.set(blkKey, JSON.stringify(blkDoc))
    wv.close()

    // Cold read & archive read & isArchivedConfirmed all reject.
    const reader = Store.openDrillStore(sVer, OWNER_A)
    assert.equal(reader.readFailed, true, `cold open must reject schemaVersion ${mutate}`)
    assert.equal(reader.writeProtected, true)
    assert.equal(reader.readHistory(sv.state.id), null)
    assert.equal(reader.isArchivedConfirmed(sv), false)
    reader.close()

    // Ordinary save() retry in flushImmutableBlocks also rejects.
    const sRetry = mockStorage()
    const wr = Store.openDrillStore(sRetry, OWNER_A)
    const sr = makeFinishedSession('p2-03-retry-' + mutate, OWNER_A, WALL, 151)
    sr.state.phase = Engine.DRILL_PHASE.RUNNING
    assert.equal(wr.begin(sr).ok, true)
    const srFull = makeFinishedSession('p2-03-retry-' + mutate, OWNER_A, WALL, 152)
    wr.session.records = srFull.records.map(r => ({ ...r }))
    wr.session.state.nextSeq = 152
    wr.session.state.revision++
    const origSetR = sRetry.setStorageSync.bind(sRetry)
    const rBlkKey = wr.prefix + 'records:' + sr.state.id + ':0'
    sRetry.setStorageSync = (k, v) => {
      if (k === wr.prefix + 'b') throw new Error('storage quota exceeded')
      return origSetR(k, v)
    }
    assert.equal(wr.save(wr.session).error, 'capacity')
    sRetry.setStorageSync = origSetR
    const badDoc = JSON.parse(sRetry.memory.get(rBlkKey))
    if (mutate === 'delete') delete badDoc.schemaVersion
    else badDoc.schemaVersion = 2
    sRetry.memory.set(rBlkKey, JSON.stringify(badDoc))

    const retryBad = wr.save(wr.session)
    assert.equal(retryBad.ok, false, `ordinary save retry must reject schemaVersion ${mutate}`)
    assert.equal(retryBad.error, 'corrupt')
    assert.equal(retryBad.reason, 'unconfirmed_block_corrupt')
    assert.equal(sRetry.memory.has(wr.prefix + 'b'), false)
    wr.close()
  }
})

// --- v2.0.16 Round-8 Final Closure Counterexample Tests ---

test('P1-02 R8: independent reverify() and save() fixtures reject read_error slot B disappearing and always reset confirmedFlushedBlocks without shrinking writtenFlushedBlocks', () => {
  const buildFixture = id => {
    const storage = mockStorage()
    const w1 = Store.openDrillStore(storage, OWNER_A)
    const s = makeFinishedSession(id, OWNER_A, WALL, 151)
    s.state.phase = Engine.DRILL_PHASE.RUNNING
    assert.equal(w1.begin(s).ok, true) // Slot A seq=1, 151 recs, blockCount=0
    s.records.push({ ...s.records[150], id: s.state.id + '.r152', seq: 152, round: 152, plannedStartMs: 151 * 60000, sampleMs: 151 * 60000 + 50000 })
    s.state.nextSeq = 152
    s.state.revision++
    assert.equal(w1.save(s).ok, true) // Slot B seq=2, 152 recs, blockCount=1 ref block 0
    const prefix = w1.prefix
    const aKey = prefix + 'a'
    const bKey = prefix + 'b'
    const b0Key = prefix + 'records:' + s.state.id + ':0'
    const origA = storage.memory.get(aKey)
    assert.equal(JSON.parse(origA).sequence, 1)
    assert.equal(JSON.parse(storage.memory.get(bKey)).sequence, 2)
    assert.ok(storage.memory.has(b0Key))
    w1.close()

    // Cold open with A=seq1 valid, B=seq2 key present in storage info but throwing read_error.
    const origGet = storage.getStorageSync.bind(storage)
    let failSlotB = true
    storage.getStorageSync = k => {
      if (failSlotB && k === bKey) throw new Error('transient IO on B')
      return origGet(k)
    }
    const w2 = Store.openDrillStore(storage, OWNER_A)
    assert.equal(w2.writeProtected, true)
    assert.equal(w2.protectionReason, 'read_error')
    assert.equal(w2.session.records.length, 151)

    // B and block 0 vanish, leaving only old A (seq=1), then IO error stops throwing.
    storage.memory.delete(bKey)
    storage.memory.delete(b0Key)
    failSlotB = false
    storage.getStorageSync = origGet
    return { storage, w2, aKey, bKey, b0Key, origA }
  }

  // Fixture 1: independent reverify() path.
  const f1 = buildFixture('p1-02-r8-reverify')
  let writes1 = 0
  const origSet1 = f1.storage.setStorageSync.bind(f1.storage)
  f1.storage.setStorageSync = (k, v) => { writes1++; return origSet1(k, v) }
  const rev = f1.w2.reverify()
  assert.equal(rev.ok, false)
  assert.equal(rev.error, 'conflict')
  assert.equal(rev.reason, 'observed_slot_missing')
  assert.equal(f1.w2.writeProtected, true)
  assert.equal(f1.w2.protectionReason, 'sequence_rollback')
  assert.equal(f1.w2.confirmedBlockCount, 0)
  assert.equal(writes1, 0)
  assert.equal(f1.storage.memory.get(f1.aKey), f1.origA)
  assert.equal(f1.storage.memory.has(f1.bKey), false)
  f1.w2.session.state.revision++
  const afterRevSave = f1.w2.save(f1.w2.session)
  assert.equal(afterRevSave.ok, false)
  assert.equal(writes1, 0)
  f1.storage.setStorageSync = origSet1
  f1.w2.close()

  // Fixture 2: completely independent direct save() path (without calling reverify()).
  const f2 = buildFixture('p1-02-r8-save')
  let writes2 = 0
  const origSet2 = f2.storage.setStorageSync.bind(f2.storage)
  f2.storage.setStorageSync = (k, v) => { writes2++; return origSet2(k, v) }
  f2.w2.session.state.revision++
  const sv = f2.w2.save(f2.w2.session)
  assert.equal(sv.ok, false)
  assert.equal(sv.error, 'conflict')
  assert.equal(sv.reason, 'observed_slot_missing')
  assert.equal(f2.w2.writeProtected, true)
  assert.equal(f2.w2.protectionReason, 'sequence_rollback')
  assert.equal(f2.w2.confirmedBlockCount, 0)
  assert.equal(writes2, 0)
  assert.equal(f2.storage.memory.get(f2.aKey), f2.origA)
  assert.equal(f2.storage.memory.has(f2.bKey), false)
  f2.storage.setStorageSync = origSet2
  f2.w2.close()

  // Fixture 3: newer_slot_detected continuity failure ALSO resets confirmedBlockCount=0 while keeping writtenBlockCount=1.
  const buildNewerSlotFixture = id => {
    const storage = mockStorage()
    const w1 = Store.openDrillStore(storage, OWNER_A)
    const s = makeFinishedSession(id, OWNER_A, WALL, 152)
    s.state.phase = Engine.DRILL_PHASE.RUNNING
    assert.equal(w1.begin(s).ok, true) // Slot A seq=1, blockCount=1
    const prefix = w1.prefix
    const aKey = prefix + 'a'
    const bKey = prefix + 'b'
    const b0Key = prefix + 'records:' + s.state.id + ':0'
    const validBlock0 = storage.memory.get(b0Key)
    assert.ok(validBlock0)
    // Create a valid seq=2 doc on a temp store sharing the exact same block 0.
    const tmpMem = new Map()
    const tmpW = Store.openDrillStore(mockStorage(tmpMem), OWNER_A)
    const sTmp = makeFinishedSession(id, OWNER_A, WALL, 152)
    sTmp.state.phase = Engine.DRILL_PHASE.RUNNING
    assert.equal(tmpW.begin(sTmp).ok, true)
    sTmp.state.revision++
    assert.equal(tmpW.save(sTmp).ok, true)
    const newerB = tmpMem.get(bKey)
    tmpW.close()
    assert.equal(JSON.parse(newerB).sequence, 2)
    storage.memory.set(bKey, newerB)
    w1.close()

    // Cold open with A=seq1 valid, B=seq2 throwing transient read_error.
    const origGet = storage.getStorageSync.bind(storage)
    let failB = true
    storage.getStorageSync = k => {
      if (failB && k === bKey) throw new Error('transient IO on B')
      return origGet(k)
    }
    const w2 = Store.openDrillStore(storage, OWNER_A)
    assert.equal(w2.confirmedBlockCount, 1)
    assert.equal(w2.writtenBlockCount, 1)
    failB = false
    storage.getStorageSync = origGet
    return { storage, w2, aKey, bKey }
  }

  const fn1 = buildNewerSlotFixture('p1-02-r8-newer-rev')
  const rNew = fn1.w2.reverify()
  assert.equal(rNew.ok, false)
  assert.equal(rNew.reason, 'newer_slot_detected')
  assert.equal(fn1.w2.confirmedBlockCount, 0, 'confirmedFlushedBlocks MUST reset on any continuity failure')
  assert.equal(fn1.w2.writtenBlockCount, 1, 'writtenFlushedBlocks MUST NOT shrink')
  assert.equal(fn1.w2.minMutableRecordIndex, 128)
  fn1.w2.close()

  const fn2 = buildNewerSlotFixture('p1-02-r8-newer-save')
  fn2.w2.session.state.revision++
  const sNew = fn2.w2.save(fn2.w2.session)
  assert.equal(sNew.ok, false)
  assert.equal(sNew.reason, 'newer_slot_detected')
  assert.equal(fn2.w2.confirmedBlockCount, 0, 'confirmedFlushedBlocks MUST reset on any continuity failure')
  assert.equal(fn2.w2.writtenBlockCount, 1, 'writtenFlushedBlocks MUST NOT shrink')
  assert.equal(fn2.w2.minMutableRecordIndex, 128)
  fn2.w2.close()
})

test('P1-03 R8: discardConflictedSession aborts zero-write when observed corrupt slot vanishes or mutates', () => {
  const runCase = mutateMode => {
    const storage = mockStorage()
    const w1 = Store.openDrillStore(storage, OWNER_A)
    const s = makeFinishedSession('p1-03-r8-' + mutateMode, OWNER_A, WALL, 130)
    s.state.phase = Engine.DRILL_PHASE.RUNNING
    assert.equal(w1.begin(s).ok, true)
    const prefix = w1.prefix
    const aKey = prefix + 'a'
    const bKey = prefix + 'b'
    const archKey = prefix + 'archive:' + s.state.id
    const b0Key = prefix + 'records:' + s.state.id + ':0'
    const idxKey = prefix + 'history-index'
    const origA = storage.memory.get(aKey)

    // Write newer complete archive (152 recs) onto disk.
    const archFull = makeFinishedSession(s.state.id, OWNER_A, WALL, 152)
    s.records = archFull.records.map(r => ({ ...r }))
    s.state.nextSeq = 152
    s.state.revision = archFull.state.revision
    s.state.phase = Engine.DRILL_PHASE.FINISHED
    assert.equal(w1.archive(s).ok, true)
    const origArch = storage.memory.get(archKey)
    const origB0 = storage.memory.get(b0Key)
    const origIdx = storage.memory.get(idxKey)
    w1.close()

    // Reset Slot A to older seq=1 snapshot and plant corrupt Slot B before cold open.
    storage.memory.set(aKey, origA)
    storage.memory.set(bKey, '{corrupt-orig')

    const w2 = Store.openDrillStore(storage, OWNER_A)
    assert.equal(w2.archiveConflict, true)
    assert.equal(w2.protectionReason, 'archive_conflict')
    assert.equal(w2.session.records.length, 130)

    // Mutate observed corrupt Slot B right before discardConflictedSession().
    if (mutateMode === 'absent') storage.memory.delete(bKey)
    else storage.memory.set(bKey, '{corrupt-mutated')

    let writes = 0
    const origSet = storage.setStorageSync.bind(storage)
    storage.setStorageSync = (k, v) => { writes++; return origSet(k, v) }
    const res = w2.discardConflictedSession()
    storage.setStorageSync = origSet

    assert.equal(res.ok, false)
    assert.equal(res.error, 'reload_required')
    assert.equal(res.reloadRequired, true)
    assert.equal(res.slotsCleared, false)
    assert.equal(w2.reloadRequired, true)
    assert.equal(w2.archiveConflict, false)
    assert.equal(w2.protectionReason, 'newer_slot_detected')
    assert.equal(writes, 0)
    assert.equal(storage.memory.get(aKey), origA)
    assert.equal(storage.memory.get(archKey), origArch)
    assert.equal(storage.memory.get(b0Key), origB0)
    assert.equal(storage.memory.get(idxKey), origIdx)
    w2.close()
  }

  runCase('absent')
  runCase('mutated')
})

test('P1-04 R8: begin non-prefix corrupt escalates to corrupt, higher-seq overwrite escalates to newer_slot_detected, and archive() preserves reloadRequired', () => {
  // 1. First begin() non-prefix corrupt string -> immediately protectionReason === 'corrupt'.
  const s1 = mockStorage()
  const w1 = Store.openDrillStore(s1, OWNER_A)
  const sess1 = makeFinishedSession('p1-04-r8-begin-corrupt', OWNER_A, WALL, 1)
  sess1.state.phase = Engine.DRILL_PHASE.RUNNING
  const origSet1 = s1.setStorageSync.bind(s1)
  s1.setStorageSync = k => {
    origSet1(k, '<<<NON_PREFIX_GARBAGE>>>')
  }
  const beginRes = w1.begin(sess1)
  s1.setStorageSync = origSet1
  assert.equal(beginRes.ok, false)
  assert.equal(beginRes.error, 'corrupt')
  assert.equal(beginRes.reason, 'corrupt')
  assert.equal(w1.protectionReason, 'corrupt')
  assert.equal(w1.writeProtected, true)
  assert.equal(w1.unconfirmed, true)
  assert.equal(w1.session, null)
  let w1Writes = 0
  s1.setStorageSync = (k, v) => { w1Writes++; return origSet1(k, v) }
  const retryCorrupt = w1.retryUnconfirmed()
  s1.setStorageSync = origSet1
  assert.equal(retryCorrupt.ok, false)
  assert.equal(retryCorrupt.reason, 'corrupt')
  assert.equal(w1Writes, 0)
  w1.close()

  // 2. Pending unconfirmed target slot replaced by valid higher-sequence snapshot -> newer_slot_detected + reloadRequired.
  const s2 = mockStorage()
  const w2 = Store.openDrillStore(s2, OWNER_A)
  const sess2 = makeFinishedSession('p1-04-r8-higher', OWNER_A, WALL, 1)
  sess2.state.phase = Engine.DRILL_PHASE.RUNNING
  assert.equal(w2.begin(sess2).ok, true) // Slot A seq=1
  const bKey2 = w2.prefix + 'b'
  s2.failNextReadback = true
  sess2.state.revision++
  sess2.state.activeMs = 2000
  assert.equal(w2.save(sess2).ok, false) // Slot B seq=2 torn
  assert.equal(w2.unconfirmed, true)

  // Replace Slot B with a valid higher-sequence (seq=5) snapshot.
  const tmpMem = new Map()
  const tmpW = Store.openDrillStore(mockStorage(tmpMem), OWNER_A)
  const sHigh = makeFinishedSession('p1-04-r8-higher', OWNER_A, WALL + 1000, 1)
  sHigh.state.phase = Engine.DRILL_PHASE.RUNNING
  for (let i = 1; i <= 5; i++) {
    sHigh.state.revision = i
    sHigh.state.activeMs = i * 1000
    if (i === 1) assert.equal(tmpW.begin(sHigh).ok, true)
    else assert.equal(tmpW.save(sHigh).ok, true)
  }
  const highRaw = tmpMem.get(w2.prefix + 'a')
  tmpW.close()
  assert.equal(JSON.parse(highRaw).sequence, 5)
  s2.memory.set(bKey2, highRaw)

  let w2Writes = 0
  const origSet2 = s2.setStorageSync.bind(s2)
  s2.setStorageSync = (k, v) => { w2Writes++; return origSet2(k, v) }
  const retryHigh = w2.retryUnconfirmed()
  assert.equal(retryHigh.ok, false)
  assert.equal(retryHigh.reason, 'newer_slot_detected')
  assert.equal(retryHigh.reloadRequired, true)
  assert.equal(w2.reloadRequired, true)
  assert.equal(w2.protectionReason, 'newer_slot_detected')
  assert.equal(w2Writes, 0)
  assert.equal(s2.memory.get(bKey2), highRaw)

  // 3. archive() after reloadRequired === true MUST preserve reloadRequired / newer_slot_detected and NEVER downgrade to archive_conflict.
  w2.session.state.phase = Engine.DRILL_PHASE.FINISHED
  const archAfterReload = w2.archive(w2.session)
  assert.equal(archAfterReload.ok, false)
  assert.equal(archAfterReload.error, 'reload_required')
  assert.equal(archAfterReload.reloadRequired, true)
  assert.equal(archAfterReload.reason, 'newer_slot_detected')
  assert.equal(w2.reloadRequired, true)
  assert.equal(w2.archiveConflict, false)
  assert.equal(w2.protectionReason, 'newer_slot_detected')
  assert.equal(w2Writes, 0)
  s2.setStorageSync = origSet2
  w2.close()
})

test('P1-02 R9: full-block archive conflict discard baseline change and sequence_conflict reset confirmedBlockCount while keeping writtenBlockCount', () => {
  // 1. Full block 0 fixture: old A (152 recs, blockCount=1) + corrupt B + real same-ID archive conflict -> corrupt B vanishes -> discardConflictedSession() returns reload_required.
  const storage = mockStorage()
  const w1 = Store.openDrillStore(storage, OWNER_A)
  const s = makeFinishedSession('p1-02-r9-full-block', OWNER_A, WALL, 152)
  s.state.phase = Engine.DRILL_PHASE.RUNNING
  assert.equal(w1.begin(s).ok, true)
  const prefix = w1.prefix
  const aKey = prefix + 'a'
  const bKey = prefix + 'b'
  const archKey = prefix + 'archive:' + s.state.id
  const b0Key = prefix + 'records:' + s.state.id + ':0'
  const idxKey = prefix + 'history-index'
  const origA = storage.memory.get(aKey)
  assert.equal(JSON.parse(origA).blockCount, 1)

  const fullArch = makeFinishedSession(s.state.id, OWNER_A, WALL, 155)
  s.records = fullArch.records.map(r => ({ ...r }))
  s.state.nextSeq = 155
  s.state.revision = fullArch.state.revision
  s.state.phase = Engine.DRILL_PHASE.FINISHED
  assert.equal(w1.archive(s).ok, true)
  const origArch = storage.memory.get(archKey)
  const origB0 = storage.memory.get(b0Key)
  const origIdx = storage.memory.get(idxKey)
  w1.close()

  storage.memory.set(aKey, origA)
  storage.memory.set(bKey, '{corrupt-b-r9')

  const w2 = Store.openDrillStore(storage, OWNER_A)
  assert.equal(w2.archiveConflict, true)
  assert.equal(w2.protectionReason, 'archive_conflict')
  assert.equal(w2.confirmedBlockCount, 1)
  assert.equal(w2.writtenBlockCount, 1)
  assert.equal(w2.minMutableRecordIndex, 128)

  storage.memory.delete(bKey)
  const beforeEntries = Array.from(storage.memory.entries())
  let writes = 0
  let deletes = 0
  const origSet = storage.setStorageSync.bind(storage)
  const origRemove = storage.removeStorageSync.bind(storage)
  storage.setStorageSync = (k, v) => { writes++; return origSet(k, v) }
  storage.removeStorageSync = k => { deletes++; return origRemove(k) }
  const res = w2.discardConflictedSession()
  storage.setStorageSync = origSet
  storage.removeStorageSync = origRemove

  assert.equal(res.ok, false)
  assert.equal(res.error, 'reload_required')
  assert.equal(res.reloadRequired, true)
  assert.equal(res.slotsCleared, false)
  assert.equal(w2.reloadRequired, true)
  assert.equal(w2.archiveConflict, false)
  assert.equal(w2.protectionReason, 'newer_slot_detected')
  assert.equal(w2.confirmedBlockCount, 0)
  assert.equal(w2.writtenBlockCount, 1)
  assert.equal(w2.minMutableRecordIndex, 128)
  assert.equal(writes, 0)
  assert.equal(deletes, 0)
  assert.equal(storage.memory.get(aKey), origA)
  assert.equal(storage.memory.has(bKey), false)
  assert.equal(storage.memory.get(archKey), origArch)
  assert.equal(storage.memory.get(b0Key), origB0)
  assert.equal(storage.memory.get(idxKey), origIdx)
  assert.deepEqual(Array.from(storage.memory.entries()), beforeEntries)
  w2.close()

  // 2. Same-sequence conflict (sequence_conflict) also clears confirmedBlockCount while preserving writtenBlockCount & minMutableRecordIndex.
  const sSeq = mockStorage()
  const ws1 = Store.openDrillStore(sSeq, OWNER_A)
  const sessSeq = makeFinishedSession('p1-02-r9-seq-conflict', OWNER_A, WALL, 152)
  sessSeq.state.phase = Engine.DRILL_PHASE.RUNNING
  assert.equal(ws1.begin(sessSeq).ok, true)
  const seqAKey = ws1.prefix + 'a'
  const seqBKey = ws1.prefix + 'b'
  const seqARaw = sSeq.memory.get(seqAKey)
  ws1.close()

  sSeq.memory.set(seqBKey, seqARaw) // Same sequence=1 in both slots -> sequence_conflict on cold open.
  const ws2 = Store.openDrillStore(sSeq, OWNER_A)
  assert.equal(ws2.protectionReason, 'sequence_conflict')
  assert.equal(ws2.confirmedBlockCount, 0)
  assert.equal(ws2.writtenBlockCount, 1)
  assert.equal(ws2.minMutableRecordIndex, 128)
  ws2.close()

  // 3. Running healthy store hitting sudden sequence_conflict via save() clears confirmedBlockCount without shrinking writtenBlockCount.
  const sLive = mockStorage()
  const wl = Store.openDrillStore(sLive, OWNER_A)
  const sessLive = makeFinishedSession('p1-02-r9-live-seq-conflict', OWNER_A, WALL, 152)
  sessLive.state.phase = Engine.DRILL_PHASE.RUNNING
  assert.equal(wl.begin(sessLive).ok, true)
  assert.equal(wl.confirmedBlockCount, 1)
  assert.equal(wl.writtenBlockCount, 1)
  sLive.memory.set(wl.prefix + 'b', sLive.memory.get(wl.prefix + 'a'))
  let liveWrites = 0
  const origLiveSet = sLive.setStorageSync.bind(sLive)
  sLive.setStorageSync = (k, v) => { liveWrites++; return origLiveSet(k, v) }
  sessLive.state.revision++
  const saveRes = wl.save(sessLive)
  sLive.setStorageSync = origLiveSet
  assert.equal(saveRes.ok, false)
  assert.equal(wl.protectionReason, 'sequence_conflict')
  assert.equal(wl.confirmedBlockCount, 0)
  assert.equal(wl.writtenBlockCount, 1)
  assert.equal(wl.minMutableRecordIndex, 128)
  assert.equal(liveWrites, 0)
  wl.close()
})

test('P1-04 R10: first begin() empty-string or non-string target slot enters non-replayable invalid_slot_value protection without losing torn replay', () => {
  const runInvalidSlotCase = (label, plantedValue) => {
    const storage = mockStorage()
    const w = Store.openDrillStore(storage, OWNER_A)
    const aKey = w.prefix + 'a'
    const sess = makeFinishedSession('p1-04-r10-' + label, OWNER_A, WALL, 1)
    sess.state.phase = Engine.DRILL_PHASE.RUNNING

    const origSet = storage.setStorageSync.bind(storage)
    storage.setStorageSync = k => {
      origSet(k, plantedValue)
    }
    const beginRes = w.begin(sess)
    storage.setStorageSync = origSet

    assert.equal(beginRes.ok, false, label)
    assert.equal(beginRes.error, 'corrupt', label)
    assert.equal(beginRes.reason, 'invalid_slot_value', label)
    assert.equal(w.session, null, label)
    assert.equal(w.writeProtected, true, label)
    assert.equal(w.protectionReason, 'invalid_slot_value', label)
    assert.equal(w.unconfirmed, true, label)
    assert.equal(w.unconfirmedNonReplayable, true, label)

    const dual = w.inspectDualSlots()
    assert.equal(dual.slots[0].existed, true, `${label} must keep existed=true, never absent`)
    assert.equal(dual.slots[0].status, 'read_error', label)
    assert.equal(dual.slots[0].invalidSlotValue, true, label)
    assert.equal(dual.hasInvalidSlotValue, true, label)

    let writes = 0
    let deletes = 0
    const origRemove = storage.removeStorageSync.bind(storage)
    storage.setStorageSync = (k, v) => { writes++; return origSet(k, v) }
    storage.removeStorageSync = k => { deletes++; return origRemove(k) }

    const health = w.checkDiskHealth()
    assert.equal(health.ok, false, label)
    assert.equal(health.reason, 'invalid_slot_value', label)

    const retry = w.retryUnconfirmed()
    assert.equal(retry.ok, false, label)
    assert.equal(retry.reason, 'invalid_slot_value', label)
    assert.equal(writes, 0, label)
    assert.equal(deletes, 0, label)
    assert.equal(storage.memory.has(aKey), true, label)
    assert.equal(storage.memory.get(aKey), plantedValue, label)

    storage.setStorageSync = origSet
    storage.removeStorageSync = origRemove
    w.close()
  }

  runInvalidSlotCase('empty-string', '')
  runInvalidSlotCase('non-string-object', { bad: 1 })

  // Readback exception keeps invalidSlotValue=false, then escalates cleanly to invalid_slot_value when slot becomes '' or {}.
  for (const [label, laterValue] of [['later-empty', ''], ['later-object', { bad: 2 }]]) {
    const storage = mockStorage()
    const w = Store.openDrillStore(storage, OWNER_A)
    const aKey = w.prefix + 'a'
    const sess = makeFinishedSession('p1-04-r10-' + label, OWNER_A, WALL, 1)
    sess.state.phase = Engine.DRILL_PHASE.RUNNING

    const origSet = storage.setStorageSync.bind(storage)
    const origGet = storage.getStorageSync.bind(storage)
    let failReadback = false
    storage.setStorageSync = (k, v) => {
      origSet(k, v)
      if (k === aKey) failReadback = true
    }
    storage.getStorageSync = k => {
      if (failReadback && k === aKey) {
        failReadback = false
        throw new Error('simulated readback throw')
      }
      return origGet(k)
    }
    const res = w.begin(sess)
    assert.equal(res.ok, false, label)
    assert.equal(res.error, 'readback', label)
    assert.equal(w.unconfirmed, true, label)
    assert.equal(w.unconfirmedNonReplayable, false, label)

    // Verify throwing getStorageSync reports invalidSlotValue: false.
    storage.getStorageSync = k => {
      if (k === aKey) throw new Error('persistent IO throw')
      return origGet(k)
    }
    const throwDual = w.inspectDualSlots()
    assert.equal(throwDual.slots[0].status, 'read_error', label)
    assert.equal(throwDual.slots[0].existed, true, label)
    assert.equal(throwDual.slots[0].invalidSlotValue, false, label)
    assert.equal(throwDual.hasInvalidSlotValue, false, label)

    // Slot stops throwing and returns '' or non-string object -> checkDiskHealth() escalates to invalid_slot_value with zero writes.
    storage.getStorageSync = origGet
    storage.setStorageSync = origSet
    storage.memory.set(aKey, laterValue)
    let writes = 0
    storage.setStorageSync = (k, v) => { writes++; return origSet(k, v) }
    const escalated = w.checkDiskHealth()
    assert.equal(escalated.ok, false, label)
    assert.equal(escalated.reason, 'invalid_slot_value', label)
    assert.equal(w.protectionReason, 'invalid_slot_value', label)
    assert.equal(w.unconfirmedNonReplayable, true, label)
    const retryAfter = w.retryUnconfirmed()
    assert.equal(retryAfter.ok, false, label)
    assert.equal(retryAfter.reason, 'invalid_slot_value', label)
    assert.equal(writes, 0, label)
    assert.equal(storage.memory.get(aKey), laterValue, label)
    storage.setStorageSync = origSet
    w.close()
  }

  // Control: normal non-empty prefix truncation remains replayable and recovers store.session cleanly.
  const sTorn = mockStorage()
  const wt = Store.openDrillStore(sTorn, OWNER_A)
  const sessTorn = makeFinishedSession('p1-04-r10-torn-ok', OWNER_A, WALL, 1)
  sessTorn.state.phase = Engine.DRILL_PHASE.RUNNING
  const origSetTorn = sTorn.setStorageSync.bind(sTorn)
  let truncateOnce = true
  sTorn.setStorageSync = (k, v) => {
    if (truncateOnce && k === wt.prefix + 'a') {
      truncateOnce = false
      origSetTorn(k, v.slice(0, 16))
      return
    }
    origSetTorn(k, v)
  }
  const tornBegin = wt.begin(sessTorn)
  sTorn.setStorageSync = origSetTorn
  assert.equal(tornBegin.ok, false)
  assert.equal(tornBegin.error, 'readback')
  assert.equal(wt.protectionReason, 'unconfirmed_slot')
  assert.equal(wt.unconfirmed, true)
  assert.equal(wt.unconfirmedNonReplayable, false)
  const healed = wt.retryUnconfirmed()
  assert.equal(healed.ok, true)
  assert.equal(wt.unconfirmed, false)
  assert.equal(wt.unconfirmedNonReplayable, false)
  assert.ok(wt.session !== null)
  assert.equal(wt.session.state.id, 'p1-04-r10-torn-ok')
  wt.close()
})

// --- v2.0.16 Round-11 Final Closure Counterexample Tests ---

test('P2-R10-01: transient empty readback recovering to exact serialized snapshot confirms with zero writes and zero deletes', () => {
  // 1. First begin() (seq=1, slot A): initial readback transiently returns '' (key exists), subsequent reads return exact payload.
  const storage = mockStorage()
  const w = Store.openDrillStore(storage, OWNER_A)
  const aKey = w.prefix + 'a'
  const bKey = w.prefix + 'b'
  const sess = makeFinishedSession('p2-r10-01-begin', OWNER_A, WALL, 1)
  sess.state.phase = Engine.DRILL_PHASE.RUNNING

  const origGet = storage.getStorageSync.bind(storage)
  let transientEmptyOnce = true
  storage.getStorageSync = k => {
    if (transientEmptyOnce && k === aKey && storage.memory.has(aKey)) {
      transientEmptyOnce = false
      return ''
    }
    return origGet(k)
  }

  const beginRes = w.begin(sess)
  storage.getStorageSync = origGet
  assert.equal(transientEmptyOnce, false, 'first readback must have returned transient empty string')
  assert.equal(beginRes.ok, false)
  assert.equal(beginRes.error, 'readback')
  assert.equal(beginRes.reason, 'unconfirmed_slot')
  assert.equal(beginRes.reloadRequired, undefined)
  assert.equal(w.reloadRequired, false)
  assert.equal(w.protectionReason, 'unconfirmed_slot')
  assert.equal(w.unconfirmed, true)
  assert.equal(w.unconfirmedNonReplayable, false)
  assert.equal(w.session, null)

  const expectedRaw = storage.memory.get(aKey)
  assert.equal(JSON.parse(expectedRaw).sequence, 1)

  let writes = 0
  let deletes = 0
  const origSet = storage.setStorageSync.bind(storage)
  const origRemove = storage.removeStorageSync.bind(storage)
  storage.setStorageSync = (k, v) => { writes++; return origSet(k, v) }
  storage.removeStorageSync = k => { deletes++; return origRemove(k) }

  const healed = w.retryUnconfirmed()
  storage.setStorageSync = origSet
  storage.removeStorageSync = origRemove

  assert.equal(healed.ok, true)
  assert.equal(healed.isBegin, true)
  assert.equal(healed.slot, 0)
  assert.equal(healed.sequence, 1)
  assert.equal(writes, 0, 'retryUnconfirmed must perform zero writes when exact payload is already on disk')
  assert.equal(deletes, 0, 'retryUnconfirmed must perform zero deletes when exact payload is already on disk')
  assert.equal(w.unconfirmed, false)
  assert.equal(w.writeProtected, false)
  assert.equal(w.protectionReason, '')
  assert.equal(w.reloadRequired, false)
  assert.equal(w.session.state.id, sess.state.id)
  assert.equal(storage.memory.get(aKey), expectedRaw)

  // Cold-reopen verifies the confirmed snapshot is healthy and completely readable.
  w.close()
  const cold = Store.openDrillStore(storage, OWNER_A)
  assert.equal(cold.writeProtected, false)
  assert.equal(cold.readFailed, false)
  assert.equal(cold.session.state.id, sess.state.id)
  assert.equal(cold.session.records.length, sess.records.length)

  // 2. Running save() (seq=2, slot B): transient empty readback with unchanged alt slot A also confirms zero-write/zero-delete.
  const origGet2 = storage.getStorageSync.bind(storage)
  let transientEmptyB = true
  storage.getStorageSync = k => {
    if (transientEmptyB && k === bKey && storage.memory.has(bKey)) {
      transientEmptyB = false
      return ''
    }
    return origGet2(k)
  }
  cold.session.state.revision++
  cold.session.state.activeMs = 2000
  const saveRes = cold.save(cold.session)
  storage.getStorageSync = origGet2
  assert.equal(transientEmptyB, false)
  assert.equal(saveRes.ok, false)
  assert.equal(saveRes.error, 'readback')
  assert.equal(saveRes.reason, 'unconfirmed_slot')
  assert.equal(cold.reloadRequired, false)
  assert.equal(cold.protectionReason, 'unconfirmed_slot')
  assert.equal(cold.unconfirmed, true)

  let writesB = 0
  let deletesB = 0
  storage.setStorageSync = (k, v) => { writesB++; return origSet(k, v) }
  storage.removeStorageSync = k => { deletesB++; return origRemove(k) }
  const healedB = cold.retryUnconfirmed()
  storage.setStorageSync = origSet
  storage.removeStorageSync = origRemove
  assert.equal(healedB.ok, true)
  assert.equal(healedB.slot, 1)
  assert.equal(healedB.sequence, 2)
  assert.equal(writesB, 0)
  assert.equal(deletesB, 0)
  assert.equal(cold.unconfirmed, false)
  assert.equal(cold.writeProtected, false)
  cold.close()

  // 3. Negative control: same-sequence (seq=1) different content MUST still hard-protect as newer_slot_detected + reloadRequired.
  const sDiff = mockStorage()
  const wd = Store.openDrillStore(sDiff, OWNER_A)
  const sdAKey = wd.prefix + 'a'
  const sTarget = makeFinishedSession('p2-r10-01-diff-seq1', OWNER_A, WALL, 1)
  sTarget.state.phase = Engine.DRILL_PHASE.RUNNING
  const tmpDiffMem = new Map()
  const tmpDiff = Store.openDrillStore(mockStorage(tmpDiffMem), OWNER_A)
  const sOther = makeFinishedSession('p2-r10-01-diff-seq1-other', OWNER_A, WALL + 500, 1)
  sOther.state.phase = Engine.DRILL_PHASE.RUNNING
  assert.equal(tmpDiff.begin(sOther).ok, true)
  const diffSeq1Raw = tmpDiffMem.get(sdAKey)
  tmpDiff.close()
  assert.equal(JSON.parse(diffSeq1Raw).sequence, 1)

  const origSetDiff = sDiff.setStorageSync.bind(sDiff)
  sDiff.setStorageSync = k => origSetDiff(k, diffSeq1Raw)
  const diffRes = wd.begin(sTarget)
  sDiff.setStorageSync = origSetDiff
  assert.equal(diffRes.ok, false)
  assert.equal(diffRes.reason, 'newer_slot_detected')
  assert.equal(diffRes.reloadRequired, true)
  assert.equal(wd.reloadRequired, true)
  assert.equal(wd.protectionReason, 'newer_slot_detected')
  wd.close()

  // 4. Negative control: external higher-sequence (seq=2) snapshot MUST still hard-protect as newer_slot_detected + reloadRequired.
  const sHigh = mockStorage()
  const wh = Store.openDrillStore(sHigh, OWNER_A)
  const shAKey = wh.prefix + 'a'
  const sLowTarget = makeFinishedSession('p2-r10-01-high', OWNER_A, WALL, 1)
  sLowTarget.state.phase = Engine.DRILL_PHASE.RUNNING
  const tmpHighMem = new Map()
  const tmpHigh = Store.openDrillStore(mockStorage(tmpHighMem), OWNER_A)
  const sExt = makeFinishedSession('p2-r10-01-high-ext', OWNER_A, WALL + 500, 1)
  sExt.state.phase = Engine.DRILL_PHASE.RUNNING
  assert.equal(tmpHigh.begin(sExt).ok, true)
  sExt.state.revision++
  assert.equal(tmpHigh.save(sExt).ok, true)
  const highSeq2Raw = tmpHighMem.get(wh.prefix + 'b')
  tmpHigh.close()
  assert.equal(JSON.parse(highSeq2Raw).sequence, 2)

  const origSetHigh = sHigh.setStorageSync.bind(sHigh)
  sHigh.setStorageSync = k => origSetHigh(k, highSeq2Raw)
  const highRes = wh.begin(sLowTarget)
  sHigh.setStorageSync = origSetHigh
  assert.equal(highRes.ok, false)
  assert.equal(highRes.reason, 'newer_slot_detected')
  assert.equal(highRes.reloadRequired, true)
  assert.equal(wh.reloadRequired, true)
  assert.equal(wh.protectionReason, 'newer_slot_detected')
  assert.equal(sHigh.memory.get(shAKey), highSeq2Raw)
  wh.close()

  // 5. Negative control: exact target payload on slot B when alt slot A mutated MUST still hard-protect.
  const sAlt = mockStorage()
  const wa = Store.openDrillStore(sAlt, OWNER_A)
  const saAKey = wa.prefix + 'a'
  const saBKey = wa.prefix + 'b'
  const sAltSess = makeFinishedSession('p2-r10-01-alt-mutated', OWNER_A, WALL, 1)
  sAltSess.state.phase = Engine.DRILL_PHASE.RUNNING
  assert.equal(wa.begin(sAltSess).ok, true)
  const origAltGet = sAlt.getStorageSync.bind(sAlt)
  let altMutatedOnce = true
  sAlt.getStorageSync = k => {
    if (altMutatedOnce && k === saBKey && sAlt.memory.has(saBKey)) {
      altMutatedOnce = false
      sAlt.memory.set(saAKey, '{corrupt-alt-slot')
      return ''
    }
    return origAltGet(k)
  }
  wa.session.state.revision++
  const altRes = wa.save(wa.session)
  sAlt.getStorageSync = origAltGet
  assert.equal(altRes.ok, false)
  assert.equal(wa.protectionReason, 'corrupt')
  assert.equal(wa.unconfirmedNonReplayable, true)
  wa.close()
})

// --- v2.0.16 Round-12 Final Closure Counterexample Tests ---

test('P2-R11-01: after exact raw snapshot is observed on disk, slot deletion or rollback refuses neverLanded rewrite with zero writes and deletes', async t => {
  // Subtest 1: first begin() seq=1 transiently reads '', re-read observes exact raw, then slot A is deleted -> sequence_rollback + reloadRequired.
  await t.test('observed_exact_then_slot_absent', () => {
    const storage = mockStorage()
    const w = Store.openDrillStore(storage, OWNER_A)
    const aKey = w.prefix + 'a'
    const sess = makeFinishedSession('p2-r11-01-absent', OWNER_A, WALL, 152)
    sess.state.phase = Engine.DRILL_PHASE.RUNNING

    const origGet = storage.getStorageSync.bind(storage)
    let transientEmptyOnce = true
    storage.getStorageSync = k => {
      if (transientEmptyOnce && k === aKey && storage.memory.has(aKey)) {
        transientEmptyOnce = false
        return ''
      }
      return origGet(k)
    }
    const beginRes = w.begin(sess)
    storage.getStorageSync = origGet
    assert.equal(transientEmptyOnce, false)
    assert.equal(beginRes.ok, false)
    assert.equal(beginRes.error, 'readback')
    assert.equal(beginRes.reason, 'unconfirmed_slot')
    assert.equal(w.protectionReason, 'unconfirmed_slot')
    assert.equal(w.reloadRequired, false)
    assert.equal(w.unconfirmed, true)
    assert.equal(w.session, null)

    // External deletion turns slot A into absent after exact raw was already observed.
    storage.memory.delete(aKey)
    assert.equal(storage.memory.has(aKey), false)

    let writes = 0
    let deletes = 0
    const origSet = storage.setStorageSync.bind(storage)
    const origRemove = storage.removeStorageSync.bind(storage)
    storage.setStorageSync = (k, v) => { writes++; return origSet(k, v) }
    storage.removeStorageSync = k => { deletes++; return origRemove(k) }

    const retryRes = w.retryUnconfirmed()
    storage.setStorageSync = origSet
    storage.removeStorageSync = origRemove

    assert.equal(retryRes.ok, false)
    assert.equal(retryRes.error, 'conflict')
    assert.equal(retryRes.reason, 'sequence_rollback')
    assert.equal(retryRes.reloadRequired, true)
    assert.equal(w.protectionReason, 'sequence_rollback')
    assert.equal(w.writeProtected, true)
    assert.equal(w.reloadRequired, true)
    assert.equal(w.confirmedBlockCount, 0)
    assert.equal(w.unconfirmedNonReplayable, true)
    assert.equal(w.session, null)
    assert.equal(writes, 0)
    assert.equal(deletes, 0)
    assert.equal(storage.memory.has(aKey), false)
    w.close()
  })

  // Subtest 2: seq=1(A) & seq=2(B) -> rotating write seq=3(A) transiently reads '', re-read observes exact seq=3, then A rolls back to seq=1 -> sequence_rollback + reloadRequired.
  await t.test('observed_exact_seq3_then_rolled_back_to_seq1', () => {
    const storage = mockStorage()
    const w = Store.openDrillStore(storage, OWNER_A)
    const aKey = w.prefix + 'a'
    const bKey = w.prefix + 'b'
    const sess = makeFinishedSession('p2-r11-01-rollback', OWNER_A, WALL, 152)
    sess.state.phase = Engine.DRILL_PHASE.RUNNING
    assert.equal(w.begin(sess).ok, true) // seq=1 on slot A, blockCount=1
    const origA = storage.memory.get(aKey)
    assert.equal(JSON.parse(origA).sequence, 1)
    assert.equal(w.confirmedBlockCount, 1)
    assert.equal(w.writtenBlockCount, 1)

    sess.state.revision++
    sess.state.activeMs = 2000
    assert.equal(w.save(sess).ok, true) // seq=2 on slot B
    const origB = storage.memory.get(bKey)
    assert.equal(JSON.parse(origB).sequence, 2)

    const origGet = storage.getStorageSync.bind(storage)
    let transientEmptyA = true
    storage.getStorageSync = k => {
      if (transientEmptyA && k === aKey && storage.memory.get(aKey) !== origA) {
        transientEmptyA = false
        return ''
      }
      return origGet(k)
    }
    sess.state.revision++
    sess.state.activeMs = 3000
    const save3 = w.save(sess) // seq=3 rotating back to slot A
    storage.getStorageSync = origGet
    assert.equal(transientEmptyA, false)
    assert.equal(save3.ok, false)
    assert.equal(save3.error, 'readback')
    assert.equal(save3.reason, 'unconfirmed_slot')
    assert.equal(JSON.parse(storage.memory.get(aKey)).sequence, 3)
    assert.equal(w.protectionReason, 'unconfirmed_slot')
    assert.equal(w.reloadRequired, false)

    // External rollback restores old seq=1 raw bytes into slot A.
    storage.memory.set(aKey, origA)

    let writes = 0
    let deletes = 0
    const origSet = storage.setStorageSync.bind(storage)
    const origRemove = storage.removeStorageSync.bind(storage)
    storage.setStorageSync = (k, v) => { writes++; return origSet(k, v) }
    storage.removeStorageSync = k => { deletes++; return origRemove(k) }

    const retryRes = w.retryUnconfirmed()
    storage.setStorageSync = origSet
    storage.removeStorageSync = origRemove

    assert.equal(retryRes.ok, false)
    assert.equal(retryRes.error, 'conflict')
    assert.equal(retryRes.reason, 'sequence_rollback')
    assert.equal(retryRes.reloadRequired, true)
    assert.equal(w.protectionReason, 'sequence_rollback')
    assert.equal(w.writeProtected, true)
    assert.equal(w.reloadRequired, true)
    assert.equal(w.confirmedBlockCount, 0)
    assert.equal(w.writtenBlockCount, 1)
    assert.equal(w.minMutableRecordIndex, 128)
    assert.equal(writes, 0)
    assert.equal(deletes, 0)
    assert.equal(storage.memory.get(aKey), origA)
    assert.equal(storage.memory.get(bKey), origB)
    w.close()
  })

  // Subtest 3: positive control - exact raw stays intact -> zero-write zero-delete lossless confirmation.
  await t.test('observed_exact_remains_intact_zero_write_confirm', () => {
    const storage = mockStorage()
    const w = Store.openDrillStore(storage, OWNER_A)
    const aKey = w.prefix + 'a'
    const sess = makeFinishedSession('p2-r11-01-intact', OWNER_A, WALL, 1)
    sess.state.phase = Engine.DRILL_PHASE.RUNNING

    const origGet = storage.getStorageSync.bind(storage)
    let transientEmptyOnce = true
    storage.getStorageSync = k => {
      if (transientEmptyOnce && k === aKey && storage.memory.has(aKey)) {
        transientEmptyOnce = false
        return ''
      }
      return origGet(k)
    }
    const beginRes = w.begin(sess)
    storage.getStorageSync = origGet
    assert.equal(beginRes.ok, false)
    assert.equal(beginRes.reason, 'unconfirmed_slot')
    assert.equal(w.reloadRequired, false)

    const expectedRaw = storage.memory.get(aKey)
    let writes = 0
    let deletes = 0
    const origSet = storage.setStorageSync.bind(storage)
    const origRemove = storage.removeStorageSync.bind(storage)
    storage.setStorageSync = (k, v) => { writes++; return origSet(k, v) }
    storage.removeStorageSync = k => { deletes++; return origRemove(k) }

    const healed = w.retryUnconfirmed()
    storage.setStorageSync = origSet
    storage.removeStorageSync = origRemove

    assert.equal(healed.ok, true)
    assert.equal(healed.isBegin, true)
    assert.equal(healed.sequence, 1)
    assert.equal(writes, 0)
    assert.equal(deletes, 0)
    assert.equal(w.unconfirmed, false)
    assert.equal(w.writeProtected, false)
    assert.equal(w.protectionReason, '')
    assert.equal(w.reloadRequired, false)
    assert.equal(w.session.state.id, sess.state.id)
    assert.equal(storage.memory.get(aKey), expectedRaw)
    w.close()

    const cold = Store.openDrillStore(storage, OWNER_A)
    assert.equal(cold.writeProtected, false)
    assert.equal(cold.readFailed, false)
    assert.equal(cold.session.state.id, sess.state.id)
    cold.close()
  })
})
