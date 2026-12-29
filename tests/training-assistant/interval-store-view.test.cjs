'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')

const {
  REST_MODES,
  FORBIDDEN_KEYS
} = require('../../miniprogram/training-assistant/interval/interval-config')
const {
  createIntervalEngine,
  restoreFromSnapshot
} = require('../../miniprogram/training-assistant/interval/interval-engine')
const {
  INTERVAL_STORAGE_PREFIX,
  buildIntervalScopeKey,
  buildIntervalScopePrefix,
  createIntervalStore
} = require('../../miniprogram/training-assistant/interval/interval-store')
const {
  projectIntervalView,
  diffView,
  createViewDiffer,
  measurePatchBytes
} = require('../../miniprogram/training-assistant/interval/interval-view')

function createMemoryStorage() {
  const map = new Map()
  return {
    map,
    getStorageSync(key) {
      return map.has(key) ? map.get(key) : ''
    },
    setStorageSync(key, value) {
      map.set(key, value)
    },
    removeStorageSync(key) {
      map.delete(key)
    }
  }
}

function makeSampleEngine(overrides = {}) {
  const engine = createIntervalEngine(Object.assign({
    laneCount: 2,
    repetitions: 4,
    distanceMeters: 50,
    restMode: REST_MODES.INDIVIDUAL,
    restSeconds: 20,
    staggerSeconds: 5,
    lanes: [
      { laneNo: 1, swimmers: [{ slotId: 'L1-S1', name: '甲' }, { slotId: 'L1-S2', name: '乙' }] },
      { laneNo: 2, swimmers: [{ slotId: 'L2-S1', name: '丙' }, { slotId: 'L2-S2', name: '丁' }] }
    ]
  }, overrides), { sessionId: overrides.sessionId || 'sess-1' })
  return engine
}

test('interval-store: strict account + clubId + canonicalTeamScope isolation and role/scope guards', () => {
  const storage = createMemoryStorage()

  // Unordered / duplicated teamScope produces identical canonical scope key
  const idA1 = { account: 'coach-1', clubId: 'club-1', role: 'coach', teamScope: ['team-b', 'team-a', 'team-a'] }
  const idA2 = { account: 'coach-1', clubId: 'club-1', role: 'clubAdmin', teamScope: ['team-a', 'team-b'] }
  assert.equal(buildIntervalScopeKey(idA1), buildIntervalScopeKey(idA2))
  assert.ok(buildIntervalScopePrefix(idA1).startsWith(INTERVAL_STORAGE_PREFIX))

  // Delimiter collision resistance: ['a,b', 'c'] !== ['a', 'b,c']
  const k1 = buildIntervalScopeKey({ account: 'u', clubId: 'c', role: 'coach', teamScope: ['a,b', 'c'] })
  const k2 = buildIntervalScopeKey({ account: 'u', clubId: 'c', role: 'coach', teamScope: ['a', 'b,c'] })
  assert.notEqual(k1, k2)

  // Save in storeA1, read from storeA2 (same canonical scope), isolated from different team/club/account
  const storeA1 = createIntervalStore({ storage, identity: idA1, now: () => 1700000000000 })
  const storeA2 = createIntervalStore({ storage, identity: idA2, now: () => 1700000000000 })
  const storeOtherTeam = createIntervalStore({
    storage,
    identity: { account: 'coach-1', clubId: 'club-1', role: 'coach', teamScope: ['team-a'] }
  })
  const storeOtherClub = createIntervalStore({
    storage,
    identity: { account: 'coach-1', clubId: 'club-2', role: 'coach', teamScope: ['team-a', 'team-b'] }
  })
  const storeOtherAccount = createIntervalStore({
    storage,
    identity: { account: 'coach-2', clubId: 'club-1', role: 'coach', teamScope: ['team-a', 'team-b'] }
  })

  const eng = makeSampleEngine()
  eng.start(0)
  const saveRes = storeA1.saveActiveSnapshot(eng.exportSnapshot())
  assert.equal(saveRes.ok, true)

  assert.equal(storeA2.loadActiveSnapshot().snapshot.sessionId, 'sess-1')
  assert.equal(storeOtherTeam.loadActiveSnapshot().snapshot, null)
  assert.equal(storeOtherClub.loadActiveSnapshot().snapshot, null)
  assert.equal(storeOtherAccount.loadActiveSnapshot().snapshot, null)

  // Reject empty/invalid teamScope, unauthorized roles, missing account/clubId, missing storage adapter
  const badIdentities = [
    null,
    { account: '', clubId: 'c1', role: 'coach', teamScope: ['t1'] },
    { account: 'u1', clubId: '', role: 'coach', teamScope: ['t1'] },
    { account: 'u1', clubId: 'c1', role: 'coach', teamScope: [] },
    { account: 'u1', clubId: 'c1', role: 'coach', teamScope: ['  '] },
    { account: 'u1', clubId: 'c1', role: 'coach', teamScope: null },
    { account: 'u1', clubId: 'c1', role: 'athlete', teamScope: ['t1'] },
    { account: 'u1', clubId: 'c1', role: 'parent', teamScope: ['t1'] },
    { account: 'u1', clubId: 'c1', role: 'guest', teamScope: ['t1'] },
    { account: 'u1', clubId: 'c1', role: '', teamScope: ['t1'] }
  ]
  for (const bad of badIdentities) {
    assert.throws(() => createIntervalStore({ storage, identity: bad }))
  }
  assert.throws(() => createIntervalStore({ identity: idA1 })) // missing storage adapter
})

test('interval-store: dual-slot a/b rotation, readback verification, and automatic fallback on single-slot corruption', () => {
  const storage = createMemoryStorage()
  let clockNow = 1000
  const store = createIntervalStore({
    storage,
    identity: { account: 'coach-1', clubId: 'club-1', role: 'coach', teamScope: ['t1'] },
    now: () => (clockNow += 1000)
  })

  const eng = makeSampleEngine()
  eng.start(0) // rev 1
  const s1 = store.saveActiveSnapshot(eng.exportSnapshot())
  assert.equal(s1.ok, true)
  assert.equal(s1.slot, 'a')

  eng.tick(5000) // rev 2
  const s2 = store.saveActiveSnapshot(eng.exportSnapshot())
  assert.equal(s2.ok, true)
  assert.equal(s2.slot, 'b')

  eng.recordTouch({ laneNo: 1, slotId: 'L1-S1', activeMs: 35000 }) // rev 3
  const s3 = store.saveActiveSnapshot(eng.exportSnapshot())
  assert.equal(s3.ok, true)
  assert.equal(s3.slot, 'a') // Overwrites older slot a, preserving valid slot b (rev 2)

  // Normal load picks highest revision (slot a, rev 3)
  const loaded = store.loadActiveSnapshot()
  assert.equal(loaded.ok, true)
  assert.equal(loaded.slot, 'a')
  assert.equal(loaded.revision, 3)
  assert.equal(loaded.fallback, false)

  // Corrupt slot a -> automatically falls back to valid slot b (rev 2)
  storage.setStorageSync(store.keys.slotA, '{corrupted-json')
  const fb1 = store.loadActiveSnapshot()
  assert.equal(fb1.ok, true)
  assert.equal(fb1.slot, 'b')
  assert.equal(fb1.fallback, true)
  assert.equal(fb1.corruptedSlot, 'a')
  assert.equal(fb1.revision, 2)

  // Tamper checksum on slot b too -> both corrupted
  const parsedB = JSON.parse(storage.getStorageSync(store.keys.slotB))
  parsedB.payload.activeMs = 999999
  storage.setStorageSync(store.keys.slotB, JSON.stringify(parsedB))
  const bothBad = store.loadActiveSnapshot()
  assert.equal(bothBad.ok, false)
  assert.equal(bothBad.reason, 'ALL_SLOTS_CORRUPTED')

  // Read-back mismatch detection
  const flakyStorage = {
    data: new Map(),
    getStorageSync(k) { return this.data.get(k) || '' },
    setStorageSync(k) { this.data.set(k, '{"tampered":true}') },
    removeStorageSync(k) { this.data.delete(k) }
  }
  const flakyStore = createIntervalStore({
    storage: flakyStorage,
    identity: { account: 'coach-1', clubId: 'club-1', role: 'coach', teamScope: ['t1'] }
  })
  const badWrite = flakyStore.saveActiveSnapshot(eng.exportSnapshot())
  assert.equal(badWrite.ok, false)
  assert.equal(badWrite.reason, 'READBACK_MISMATCH')
})

test('interval-store: recursively rejects all 15 forbidden sensitive keys, handles preferences/archives, zero prefix clash', () => {
  const storage = createMemoryStorage()
  let t = 10000
  const store = createIntervalStore({
    storage,
    identity: { account: 'coach-1', clubId: 'club-1', role: 'clubAdmin', teamScope: ['t1'] },
    now: () => (t += 1000),
    maxHistory: 2
  })

  const eng = makeSampleEngine({ sessionId: 's-1' })
  eng.start(0)
  const baseSnap = eng.exportSnapshot()

  // Every forbidden key rejected both top-level and deeply nested
  for (const key of FORBIDDEN_KEYS) {
    const topPoison = Object.assign({}, baseSnap, { [key]: 'secret' })
    assert.throws(() => store.saveActiveSnapshot(topPoison), /敏感字段/)

    const nestedPoison = JSON.parse(JSON.stringify(baseSnap))
    nestedPoison.lanes[0].swimmers[0][key] = 'secret'
    assert.throws(() => store.saveActiveSnapshot(nestedPoison), /敏感字段/)

    assert.throws(() => store.savePreferences({ restSeconds: 20, [key]: 'secret' }), /敏感字段/)
    assert.throws(() => store.archiveSession(baseSnap, { [key]: 'secret' }), /敏感字段/)
  }

  // Preferences whitelist
  const prefRes = store.savePreferences({
    laneCount: 3,
    repetitions: 8,
    distanceMeters: 100,
    restMode: REST_MODES.LANE,
    restSeconds: 30,
    staggerSeconds: 5,
    announceScore: true,
    unknownExtra: 'stripped'
  })
  assert.equal(prefRes.ok, true)
  const loadedPrefs = store.loadPreferences()
  assert.equal(loadedPrefs.ok, true)
  assert.equal(loadedPrefs.preferences.restMode, REST_MODES.LANE)
  assert.equal(loadedPrefs.preferences.unknownExtra, undefined)
  assert.equal(store.savePreferences({ restMode: REST_MODES.ALL_LANES_SYNC }).ok, true)
  assert.equal(store.loadPreferences().preferences.restMode, 'all_lanes_sync')

  // Archive, list, load, eviction at maxHistory=2
  eng.recordTouch({ laneNo: 1, slotId: 'L1-S1', activeMs: 32000 })
  assert.equal(store.archiveSession(eng.exportSnapshot(), { sessionId: 'arch-1', title: '一' }).ok, true)
  assert.equal(store.archiveSession(eng.exportSnapshot(), { sessionId: 'arch-2', title: '二' }).ok, true)
  assert.equal(store.archiveSession(eng.exportSnapshot(), { sessionId: 'arch-3', title: '三' }).ok, true)

  const hist = store.listHistory()
  assert.equal(hist.length, 2)
  assert.deepEqual(hist.map(h => h.sessionId), ['arch-3', 'arch-2'])
  assert.equal(store.loadArchive('arch-1').archive, null) // Evicted
  const arch3 = store.loadArchive('arch-3')
  assert.equal(arch3.ok, true)
  assert.equal(arch3.archive.entry.validCount, 1)
  assert.equal(restoreFromSnapshot(arch3.archive.snapshot).getState().records.length, 1)

  // Zero prefix clash with send-off drill-store & legacy session-store
  const legacySessionKey = 'yyj:training-assistant:session:v1:coach-1:club-1:a'
  const sendOffKey = 'yyj:training-assistant:send-off:v1:coach-1:club-1:a'
  storage.setStorageSync(legacySessionKey, '{"mode":"test"}')
  storage.setStorageSync(sendOffKey, '{"mode":"send-off"}')

  store.saveActiveSnapshot(eng.exportSnapshot())
  store.clearActiveSnapshot()

  assert.equal(storage.getStorageSync(legacySessionKey), '{"mode":"test"}')
  assert.equal(storage.getStorageSync(sendOffKey), '{"mode":"send-off"}')
  for (const k of storage.map.keys()) {
    if (k !== legacySessionKey && k !== sendOffKey) {
      assert.ok(k.startsWith(INTERVAL_STORAGE_PREFIX))
    }
  }
})

test('interval-view: steady state 0B, normal <= 256B, 4-lane dense <= 512B, extreme multi-lane strictly < 1024B', () => {
  // 1. Steady state returns null (0B) & regular swimmer countdown only changes on whole seconds
  const eng1 = createIntervalEngine({
    laneCount: 1,
    repetitions: 3,
    distanceMeters: 50,
    restMode: REST_MODES.INDIVIDUAL,
    restSeconds: 20,
    staggerSeconds: 5,
    lanes: [{ laneNo: 1, swimmers: [{ slotId: 'A', name: '甲' }, { slotId: 'B', name: '乙' }] }]
  })
  eng1.start(0)
  eng1.tick(5000)
  eng1.recordTouch({ laneNo: 1, slotId: 'A', activeMs: 35000 }) // A resting 20s -> due 55000

  const v35000 = projectIntervalView(eng1)
  const v35000Again = projectIntervalView(eng1)
  assert.equal(diffView(v35000, v35000Again), null)
  assert.equal(measurePatchBytes(diffView(v35000, v35000Again)), 0)

  // 50ms normal tick (35000 -> 35050): A's integer-second countdown stays '20s' (no sw[0].c diff!)
  eng1.tick(35050)
  const v35050 = projectIntervalView(eng1)
  const normalPatch = diffView(v35000, v35050)
  assert.ok(normalPatch)
  assert.equal(normalPatch['ln[0].s[0].c'], undefined)
  assert.equal(normalPatch.ln, undefined) // Never dumps full lanes tree
  const normalBytes = Buffer.byteLength(JSON.stringify(normalPatch), 'utf8')
  assert.ok(normalBytes <= 256, `Normal high-freq patch ${normalBytes}B exceeded 256B`)

  // Sweep 20 consecutive 50ms ticks across whole-second boundary (35050..36050)
  let maxNormalBytes = normalBytes
  let prev = v35050
  for (let ms = 35100; ms <= 36050; ms += 50) {
    eng1.tick(ms)
    const cur = projectIntervalView(eng1)
    const patch = diffView(prev, cur)
    if (patch) {
      const b = Buffer.byteLength(JSON.stringify(patch), 'utf8')
      if (b > maxNormalBytes) maxNormalBytes = b
      assert.ok(b <= 256, `Tick ${ms} patch ${b}B exceeded 256B`)
    }
    prev = cur
  }
  // Confirm whole-second countdown did update from 20s -> 19s at 36000
  assert.equal(prev.ln[0].s[0].c, '19s')

  // 2. Four-lane dense frame (4 lanes × 4 swimmers = 16 swimmers, all 4 lanes active & resting/waiting simultaneously)
  const eng4 = createIntervalEngine({
    laneCount: 4,
    repetitions: 4,
    distanceMeters: 50,
    restMode: REST_MODES.INDIVIDUAL,
    restSeconds: 20,
    staggerSeconds: 5,
    lanes: [
      { laneNo: 1, swimmerCount: 4 },
      { laneNo: 2, swimmerCount: 4 },
      { laneNo: 3, swimmerCount: 4 },
      { laneNo: 4, swimmerCount: 4 }
    ]
  })
  eng4.start(0)
  eng4.tick(15000) // all 16 swimmers now SWIMMING
  // Touch swimmers across all 4 lanes so all 4 lanes have active countdowns (ln[0..3].r) AND swimmer rest seconds
  for (let laneNo = 1; laneNo <= 4; laneNo++) {
    for (let s = 1; s <= 4; s++) {
      if (laneNo === 1 && s === 4) continue // keep 1 swimmer swimming as focus timer f
      eng4.recordTouch({ laneNo, slotId: `L${laneNo}-S${s}`, activeMs: 35000 })
    }
  }
  const differ4 = createViewDiffer()
  differ4.next(eng4) // initial full render

  let maxFourLaneBytes = 0
  for (let ms = 35050; ms <= 37050; ms += 50) {
    eng4.tick(ms)
    const patch = differ4.next(eng4)
    assert.ok(patch)
    assert.equal(patch.ln, undefined)
    const bytes = Buffer.byteLength(JSON.stringify(patch), 'utf8')
    if (bytes > maxFourLaneBytes) maxFourLaneBytes = bytes
    assert.ok(bytes <= 512, `4-lane dense patch at ${ms}ms was ${bytes}B > 512B`)
  }
  // Steady-state call on same timestamp returns null (0B)
  assert.equal(differ4.next(eng4), null)

  // 3. Extreme multi-lane stress scenario: 4 lanes × 20 swimmers = 80 swimmers all crossing whole-second together
  const engExtreme = createIntervalEngine({
    laneCount: 4,
    repetitions: 3,
    distanceMeters: 50,
    restMode: REST_MODES.INDIVIDUAL,
    restSeconds: 20,
    staggerSeconds: 0,
    lanes: [
      { laneNo: 1, swimmerCount: 20 },
      { laneNo: 2, swimmerCount: 20 },
      { laneNo: 3, swimmerCount: 20 },
      { laneNo: 4, swimmerCount: 20 }
    ]
  })
  engExtreme.start(0)
  for (let laneNo = 1; laneNo <= 4; laneNo++) {
    for (let s = 1; s <= 20; s++) {
      if (laneNo === 1 && s === 20) continue // keep 1 focus swimmer swimming
      engExtreme.recordTouch({ laneNo, slotId: `L${laneNo}-S${s}`, activeMs: 30000 })
    }
  }
  const differExtreme = createViewDiffer()
  differExtreme.next(engExtreme)

  let maxExtremeBytes = 0
  for (let ms = 30050; ms <= 32100; ms += 50) {
    engExtreme.tick(ms)
    const patch = differExtreme.next(engExtreme)
    if (patch) {
      const bytes = Buffer.byteLength(JSON.stringify(patch), 'utf8')
      if (bytes > maxExtremeBytes) maxExtremeBytes = bytes
      assert.ok(bytes < 1024, `Extreme high-freq patch at ${ms}ms was ${bytes}B >= 1024B`)
    }
  }
  // Verify deferred countdowns flushed completely so committed view matches actual view
  const finalActual = projectIntervalView(engExtreme)
  assert.equal(diffView(differExtreme.getLastView(), finalActual), null)

  // 4. Config B 4-lane × 20 swimmers simultaneous unified rest tick via direct diffView is also strictly < 1024B
  const engExtremeB = createIntervalEngine({
    laneCount: 4,
    repetitions: 3,
    distanceMeters: 50,
    restMode: REST_MODES.LANE,
    restSeconds: 20,
    staggerSeconds: 0,
    lanes: [
      { laneNo: 1, swimmerCount: 20 },
      { laneNo: 2, swimmerCount: 20 },
      { laneNo: 3, swimmerCount: 20 },
      { laneNo: 4, swimmerCount: 20 }
    ]
  })
  engExtremeB.start(0)
  for (let laneNo = 1; laneNo <= 4; laneNo++) {
    for (let s = 1; s <= 20; s++) {
      engExtremeB.recordTouch({ laneNo, slotId: `L${laneNo}-S${s}`, activeMs: 30000 })
    }
  }
  const vB0 = projectIntervalView(engExtremeB)
  engExtremeB.tick(31000)
  const vB1 = projectIntervalView(engExtremeB)
  const patchB = diffView(vB0, vB1)
  const bytesB = Buffer.byteLength(JSON.stringify(patchB), 'utf8')
  assert.ok(bytesB <= 256, `Config B 4x20 unified rest tick was ${bytesB}B`)
  assert.ok(maxNormalBytes <= 256)
  assert.ok(maxFourLaneBytes <= 512)
  assert.ok(maxExtremeBytes < 1024)
})

test('P1-02 regression: default engines archive independently without overwrite and placeholder/empty sessionIds are rejected', () => {
  const storage = createMemoryStorage()
  let nowTick = 50000
  const store = createIntervalStore({
    storage,
    identity: { account: 'coach-1', clubId: 'club-1', role: 'coach', teamScope: ['t1'] },
    now: () => (nowTick += 1000)
  })

  const cfg = {
    laneCount: 1,
    repetitions: 2,
    distanceMeters: 50,
    restMode: REST_MODES.INDIVIDUAL,
    restSeconds: 15,
    staggerSeconds: 0,
    lanes: [{ laneNo: 1, swimmers: [{ slotId: 'A', name: '甲' }] }]
  }

  // Two consecutive sessions without explicit sessionId
  const eng1 = createIntervalEngine(cfg)
  eng1.start(0)
  eng1.recordTouch({ laneNo: 1, slotId: 'A', activeMs: 31000 })

  const eng2 = createIntervalEngine(cfg)
  eng2.start(0)
  eng2.recordTouch({ laneNo: 1, slotId: 'A', activeMs: 29000 })
  eng2.tick(44000)
  eng2.recordTouch({ laneNo: 1, slotId: 'A', activeMs: 74000 })

  const a1 = store.archiveSession(eng1.exportSnapshot())
  const a2 = store.archiveSession(eng2.exportSnapshot())
  assert.equal(a1.ok, true)
  assert.equal(a2.ok, true)
  assert.notEqual(a1.sessionId, a2.sessionId)

  const history = store.listHistory()
  assert.equal(history.length, 2)
  assert.deepEqual(history.map(h => h.sessionId), [a2.sessionId, a1.sessionId])
  assert.equal(store.loadArchive(a1.sessionId).archive.entry.validCount, 1)
  assert.equal(store.loadArchive(a2.sessionId).archive.entry.validCount, 2)

  // Missing, blank, or placeholder 'interval-session' rejected without damaging existing archives
  const snapNoId = eng1.exportSnapshot()
  delete snapNoId.sessionId
  assert.throws(() => store.archiveSession(snapNoId), /sessionId/)

  const snapEmptyId = Object.assign(eng1.exportSnapshot(), { sessionId: '   ' })
  assert.throws(() => store.archiveSession(snapEmptyId), /sessionId/)

  const snapPlaceholder = Object.assign(eng1.exportSnapshot(), { sessionId: 'interval-session' })
  assert.throws(() => store.archiveSession(snapPlaceholder), /interval-session/)

  assert.throws(() => store.archiveSession(eng1.exportSnapshot(), { sessionId: 'interval-session' }), /interval-session/)
  assert.throws(() => store.archiveSession(eng1.exportSnapshot(), { sessionId: '' }), /sessionId/)

  // Existing history archives remain completely intact
  const historyAfter = store.listHistory()
  assert.equal(historyAfter.length, 2)
  assert.deepEqual(historyAfter.map(h => h.sessionId), [a2.sessionId, a1.sessionId])
  assert.equal(store.loadArchive(a1.sessionId).archive.entry.validCount, 1)
  assert.equal(store.loadArchive(a2.sessionId).archive.entry.validCount, 2)
})

test('interval-view: P1-04 显式焦点不可触壁时不回退他人，顶部紧急提示优先级与 WAIT_LANE 不伪造倒计时', () => {
  // 1. Explicit focus on non-swimming swimmer MUST NOT fall back to another swimming swimmer.
  const eng = createIntervalEngine({
    laneCount: 2,
    repetitions: 2,
    distanceMeters: 50,
    restMode: REST_MODES.INDIVIDUAL,
    restSeconds: 15,
    staggerSeconds: 5,
    lanes: [
      { laneNo: 1, swimmers: [{ slotId: 'L1-S1', name: '甲' }, { slotId: 'L1-S2', name: '乙' }] },
      { laneNo: 2, swimmers: [{ slotId: 'L2-S1', name: '丙' }, { slotId: 'L2-S2', name: '丁' }] }
    ]
  })
  eng.start(0)
  eng.tick(1000) // L1-S1 & L2-S1 SWIMMING; L1-S2 & L2-S2 WAITING

  const vLockedWait = projectIntervalView(eng, { focusLaneNo: 1, focusSlotId: 'L1-S2' })
  assert.equal(vLockedWait.exF, true)
  assert.equal(vLockedWait.fid, 'L1-S2')
  assert.equal(vLockedWait.fp.ok, false)
  assert.equal(vLockedWait.fp.id, 'L1-S2')
  assert.match(vLockedWait.fp.ti, /乙.*尚未出发/)
  assert.equal(vLockedWait.pads[0].ok, false)
  assert.equal(vLockedWait.pads[0].id, 'L1-S2')
  assert.match(vLockedWait.pads[0].sub, /乙.*尚未出发/)
  // Lane 2 pad independently tracks its own swimming swimmer (丙).
  assert.equal(vLockedWait.pads[1].ok, true)
  assert.equal(vLockedWait.pads[1].id, 'L2-S1')

  // Explicit nonexistent slot MUST also NOT fall back to swimming swimmer!
  const vInvalid = projectIntervalView(eng, { focusLaneNo: 1, focusSlotId: 'L1-S99' })
  assert.equal(vInvalid.exF, true)
  assert.equal(vInvalid.fp.ok, false)
  assert.equal(vInvalid.fp.id, '')
  assert.equal(vInvalid.pads[0].ok, false)

  // 2. Urgent prompt priority hierarchy:
  // Priority 1: actual departure within 500ms (RUNNING only).
  const vGo = projectIntervalView(eng.getState())
  // At 1000ms (>500ms after 0ms start), L1-S2/L2-S2 due at 5000ms (rem=4000ms > 3000ms) -> non-urgent info!
  assert.equal(vGo.u.k, 'info')
  // Advance to 2500ms -> rem = 2500ms <= 3000ms -> Priority 3 ('depart') with concurrent count!
  eng.tick(2500)
  const vDepartUrgent = projectIntervalView(eng)
  assert.equal(vDepartUrgent.u.k, 'depart')
  assert.equal(vDepartUrgent.u.l, 1)
  assert.match(vDepartUrgent.u.tx, /1道 · 乙 即将出发 2\.5s 等2人/)

  // Advance to 5200ms (200ms after 5000ms departure) -> Priority 1 ('go')!
  eng.tick(5200)
  const vJustDeparted = projectIntervalView(eng)
  assert.equal(vJustDeparted.u.k, 'go')
  assert.match(vJustDeparted.u.tx, /出发！/)

  // Pause during GO window -> Highest priority ('paused'), MUST NOT flash 'go'!
  eng.pause(5200, { reason: 'manual' })
  const vPausedInGo = projectIntervalView(eng)
  assert.equal(vPausedInGo.u.k, 'paused')
  assert.doesNotMatch(vPausedInGo.u.tx, /出发！/)

  // 3. Config B WAIT_LANE never fabricates a unified rest countdown before all swimmers finish;
  // once unified rest starts and <= 3s remains, Priority 2 ('lane_rest') activates.
  const engB = createIntervalEngine({
    laneCount: 2,
    repetitions: 2,
    distanceMeters: 50,
    restMode: REST_MODES.LANE,
    restSeconds: 10,
    staggerSeconds: 2,
    lanes: [
      { laneNo: 1, swimmers: [{ slotId: 'L1-S1', name: '甲' }, { slotId: 'L1-S2', name: '乙' }] },
      { laneNo: 2, swimmers: [{ slotId: 'L2-S1', name: '丙' }] }
    ]
  })
  engB.start(0)
  engB.tick(3000)
  engB.recordTouch({ laneNo: 1, slotId: 'L1-S1', activeMs: 10000 }) // L1-S1 enters WAIT_LANE; L1-S2 still swimming!
  const vWaitLane = projectIntervalView(engB)
  assert.equal(vWaitLane.u.k, 'info')
  assert.match(vWaitLane.u.tx, /等待同道/)
  assert.equal(vWaitLane.ln[0].rs, '')
  assert.equal(vWaitLane.ln[0].r, '')

  // Touch L1-S2 at 12000ms -> Lane 1 enters unified rest until 22000ms!
  engB.recordTouch({ laneNo: 1, slotId: 'L1-S2', activeMs: 12000 })
  engB.tick(19500) // 2.5s left on unified rest!
  const vLaneRestUrgent = projectIntervalView(engB)
  assert.equal(vLaneRestUrgent.u.k, 'lane_rest')
  assert.equal(vLaneRestUrgent.u.l, 1)
  assert.match(vLaneRestUrgent.u.tx, /1道 单道休息即将结束 2\.5s/)
})

test('interval-store C：v1 双槽回读后先撤销休息中退水，再撤销触发全场休息的空道退水', () => {
  const store = createIntervalStore({
    storage: createMemoryStorage(),
    identity: { account: 'coach-1', clubId: 'club-1', role: 'coach', teamScope: ['t1'] }
  })
  const eng = makeSampleEngine({
    restMode: REST_MODES.ALL_LANES_SYNC, laneCount: 3, staggerSeconds: 0,
    lanes: [{ swimmerCount: 1 }, { swimmerCount: 1 }, { swimmerCount: 1 }]
  })
  eng.start(0)
  eng.finishLaneRound({ laneNo: 1, activeMs: 1000 })
  eng.finishLaneRound({ laneNo: 2 })
  const before = eng.getState()
  eng.withdrawSwimmer({ laneNo: 3, slotId: 'L3-S1', activeMs: 2000 })
  const resting = eng.getState()
  assert.equal(store.saveActiveSnapshot(eng.exportSnapshot()).ok, true)
  eng.withdrawSwimmer({ laneNo: 1, slotId: 'L1-S1', activeMs: 3000 })
  assert.equal(store.saveActiveSnapshot(eng.exportSnapshot()).ok, true)
  const { snapshot } = store.loadActiveSnapshot()
  assert.equal(snapshot.schemaVersion, 1)
  const restored = restoreFromSnapshot(snapshot)
  assert.equal(restored.undoLastAction().ok, true)
  assert.deepEqual(restored.getState().lanes, resting.lanes)
  assert.equal(restored.undoLastAction().ok, true)
  assert.deepEqual(restored.getState().lanes, before.lanes)
  assert.deepEqual(restored.getState().records, before.records)
})

test('interval-view C：同号跨道候选、等待全场齐边、全场休息提示与暂停冻结', () => {
  const eng = makeSampleEngine({
    restMode: REST_MODES.ALL_LANES_SYNC, staggerSeconds: 0,
    lanes: [{ swimmers: [{ slotId: 'A', name: '甲' }] }, { swimmers: [{ slotId: 'A', name: '乙' }] }]
  })
  eng.start()
  eng.recordTouch({ laneNo: 1, slotId: 'A', activeMs: 3000 })
  const v = projectIntervalView(eng, { focusLaneNo: 1 })
  assert.equal(v.fl, 1)
  assert.equal(v.fp.l, 2)
  assert.equal(v.fp.id, 'A')
  assert.equal(v.ln[0].s[0].el, '')
  assert.equal(v.ln[0].s[0].c, '')
  assert.equal(v.ln[0].r, '')
  assert.equal(v.ln[0].rs, '')
  assert.equal(v.ln[0].stLb, '等待全场齐边')
  assert.equal(v.u.tx, '等待全场齐边')
  assert.deepEqual(v.e, ['', '3s'])
  const locked = projectIntervalView(eng, { focusLaneNo: 1, focusSlotId: 'A' })
  assert.equal(locked.f, '')
  assert.match(locked.fp.ti, /本趟已处理，等待全场齐边/)
  eng.recordTouch({ laneNo: 2, slotId: 'A', activeMs: 4000 })
  const rest = projectIntervalView(eng)
  assert.equal(rest.modeLb, '全场统一休息')
  assert.equal(rest.u.tx, '全场休息中')
  assert.equal(rest.u.l, 0)
  assert.ok(rest.ln.every(l => l.stLb === '全场休息中' && l.rs === '20s'))
  eng.tick(21500)
  assert.deepEqual(projectIntervalView(eng).u, { k: 'lane_rest', l: 0, tx: '全场休息即将结束 2.5s' })
  eng.pause(21500)
  assert.equal(projectIntervalView(eng).u.k, 'paused')
  eng.resume()
  eng.tick(24000)
  assert.equal(projectIntervalView(eng).u.k, 'go')
  eng.pause(24000, { fault: 'clock-gap' })
  const frozen = projectIntervalView(eng)
  assert.equal(frozen.u.k, 'fault')
  assert.ok(frozen.ln.every(l => l.r !== 'GO' && l.rk !== 'go'))
})

test('interval-view：显式锁定待发、休息或游进队员时，其余可见秒表始终为 MM:SS.cc', () => {
  const eng = makeSampleEngine({ laneCount: 1, lanes: [{ swimmerCount: 4 }] })
  eng.start()
  eng.tick(14420)
  const auto = projectIntervalView(eng)
  assert.equal(auto.f, '00:14.42')
  assert.deepEqual(auto.ln[0].s.map(s => s.el), ['', '00:09.42', '00:04.42', ''])
  const focus = n => projectIntervalView(eng, { focusLaneNo: 1, focusSlotId: 'L1-S' + n })
  assert.deepEqual(focus(2).ln[0].s.map(s => s.el), ['00:14.42', '', '00:04.42', ''])
  assert.deepEqual(focus(4).ln[0].s.map(s => s.el), ['00:14.42', '00:09.42', '00:04.42', ''])
  eng.recordTouch({ laneNo: 1, slotId: 'L1-S1' })
  const resting = focus(1)
  assert.equal(resting.fp.ok, false)
  assert.equal(resting.f, '20.0s')
  assert.match(resting.fp.ti, /个人休息中/)
  assert.deepEqual(resting.ln[0].s.map(s => s.el), ['', '00:09.42', '00:04.42', ''])
})

test('interval-view：2/4/6/20 人游进 50ms UTF-8 实测、焦点不重发、隐藏道静止、切道首帧补齐', t => {
  for (const [laneCount, count, limit] of [[1, 2, 256], [1, 4, 256], [1, 6, 256], [4, 4, 512], [4, 20, 960]]) {
    const eng = makeSampleEngine({
      laneCount, staggerSeconds: 0, restMode: REST_MODES.ALL_LANES_SYNC,
      lanes: Array.from({ length: laneCount }, () => ({ swimmerCount: count }))
    })
    eng.start()
    eng.tick(14000)
    const d = createViewDiffer()
    d.next(eng)
    const frames = []
    for (let ms = 14050; ms <= 15000; ms += 50) {
      eng.tick(ms)
      const p = d.next(eng)
      const bytes = Buffer.byteLength(JSON.stringify(p), 'utf8')
      assert.ok(bytes <= limit && bytes < 1024)
      assert.equal(bytes, measurePatchBytes(p))
      frames.push(bytes)
      assert.equal('access' in p, false)
      const timers = Object.keys(p).filter(k => k.endsWith('.el'))
      assert.equal(timers.length, count - 1)
      assert.equal(p['ln[0].s[0].el'], undefined)
      assert.match(p.f, /^\d{2}:\d{2}\.\d{2}$/)
      assert.ok(timers.every(k => k.startsWith('ln[0].') && p[k] === p.f))
    }
    t.diagnostic(`${laneCount}×${count} 普通帧 ${frames[0]}B，含整秒峰值 ${Math.max(...frames)}B`)
    assert.equal(d.next(eng), null)
    if (laneCount > 1) {
      const p = d.next(eng, { focusLaneNo: 4 })
      assert.ok(measurePatchBytes(p) <= 960)
      assert.equal(p.fl, 4)
      assert.equal(p['fp.l'], 4)
      assert.ok(d.getLastView().ln[3].s.every((s, i) => s.el === (i ? '00:15.00' : '')))
      eng.tick(15050)
      const next = d.next(eng, { focusLaneNo: 4 })
      assert.ok(Object.keys(next).filter(k => k.endsWith('.el')).every(k => k.startsWith('ln[3].')))
    }
  }
})

test('interval-view：缩小预算强制轮转，焦点时钟每帧发送，其他 19 人在 250ms 内均获刷新', () => {
  const eng = makeSampleEngine({ laneCount: 1, staggerSeconds: 0, lanes: [{ swimmerCount: 20 }] })
  eng.start()
  eng.tick(1000)
  const d = createViewDiffer({ maxHighFreqBytes: 160 })
  d.next(eng)
  const seen = new Set()
  for (let ms = 1050; ms <= 1250; ms += 50) {
    eng.tick(ms)
    const p = d.next(eng)
    assert.ok(measurePatchBytes(p) <= 160)
    assert.equal(p.f, p.t)
    for (const k of Object.keys(p).filter(k => k.endsWith('.el'))) {
      assert.equal(p[k], p.f)
      seen.add(k)
    }
  }
  assert.equal(seen.size, 19)
})

test('interval-view C：4 道 × 20 人 × 32 字姓名同步发令，首帧 P0/P1 完整且全量 250ms 内追平', t => {
  for (const staggerSeconds of [0, 2, 120]) {
    const name = '泳'.repeat(32)
    const eng = makeSampleEngine({
      laneCount: 4, staggerSeconds, restMode: REST_MODES.ALL_LANES_SYNC, restSeconds: 10,
      lanes: Array.from({ length: 4 }, () => ({ swimmers: Array.from({ length: 20 }, () => ({ name })) }))
    })
    eng.start()
    for (let laneNo = 1; laneNo <= 4; laneNo++) eng.finishLaneRound({ laneNo, activeMs: 50000 })
    eng.tick(59950)
    const d = createViewDiffer()
    const before = d.next(eng)
    assert.ok(before.pads.every(p => !p.ok))
    let converged = -1
    const frames = []
    for (let ms = 60000; ms <= 60250; ms += 50) {
      eng.tick(ms)
      const p = d.next(eng)
      const bytes = Buffer.byteLength(JSON.stringify(p), 'utf8')
      assert.ok(bytes <= 960 && bytes < 1024)
      assert.equal('access' in p, false)
      frames.push(bytes)
      const actual = projectIntervalView(eng)
      const view = d.getLastView()
      if (ms === 60000) {
        assert.equal(p.t, '01:00.00')
        assert.equal(p.f, '00:00.00')
        assert.equal(p['u.k'], 'go')
        for (const key of ['u', 'fp', 'pads', 'e']) assert.deepEqual(view[key], actual[key])
        for (let i = 0; i < 4; i++) {
          assert.equal(p[`pads[${i}].ok`], true)
          assert.equal(p[`pads[${i}].id`], `L${i + 1}-S1`)
          assert.equal(p[`pads[${i}].rd`], 2)
          assert.equal(p[`e[${i}]`], '0s')
          assert.match(p[`pads[${i}].sub`], /…/)
          assert.equal(p[`ln[${i}].r`], staggerSeconds ? staggerSeconds.toFixed(1) : 'GO')
          assert.equal(p[`ln[${i}].rs`], '')
          assert.equal(p[`ln[${i}].rk`], staggerSeconds ? 'wait' : 'go')
        }
      }
      for (const s of view.ln[0].s) {
        if (s.ph === 'SWIMMING' && s.id !== view.fp.id) assert.match(s.el, /^\d{2}:\d{2}\.\d{2}$/)
      }
      if (!d.hasDeferred() && converged < 0) converged = ms - 60000
    }
    t.diagnostic(`错峰 ${staggerSeconds}s，逐帧字节 ${frames.join('/')}，${converged}ms 追平`)
    assert.ok(converged >= 0 && converged <= 250)
    assert.equal(diffView(d.getLastView(), projectIntervalView(eng)), null)
    assert.equal(d.next(eng), null)
    assert.equal(eng.getState().records[0].name, name)
    assert.equal(d.getLastView().ln[0].s[0].nm, name)
  }
})

test('interval-view C：第 200 趟、最大错峰和需 JSON 转义的姓名仍同帧发布按钮与四道提醒', () => {
  const name = '泳"\\\u0001'.repeat(8)
  const eng = makeSampleEngine({
    laneCount: 4, repetitions: 200, staggerSeconds: 120, restMode: REST_MODES.ALL_LANES_SYNC,
    lanes: Array.from({ length: 4 }, () => ({ swimmers: [{ name }, { name }] }))
  })
  eng.start()
  for (const laneNo of [1, 2, 3, 4]) eng.finishLaneRound({ laneNo, activeMs: 43200000 })
  const snap = eng.exportSnapshot()
  snap.revision = 15999
  for (const lane of snap.lanes) {
    lane.round = 199
    for (const sw of lane.swimmers) sw.round = 199
  }
  const restored = restoreFromSnapshot(snap)
  const d = createViewDiffer()
  restored.tick(43219950)
  d.next(restored)
  restored.tick(43220000)
  const p = d.next(restored)
  assert.ok(Buffer.byteLength(JSON.stringify(p), 'utf8') <= 960)
  assert.equal(p['fp.rd'], 200)
  assert.equal(p['fp.ok'], true)
  for (let i = 0; i < 4; i++) {
    assert.equal(p[`pads[${i}].rd`], 200)
    assert.equal(p[`pads[${i}].ok`], true)
    assert.equal(p[`pads[${i}].id`], `L${i + 1}-S1`)
    assert.equal(p[`ln[${i}].r`], '120.0')
  }
})

test('interval-view: 统一字节预算修复集中发令 revision 变化旁路（4道×20人突发发令+80人同秒倒计时严格 <1024B 且 <=250ms 追平）', () => {
  const eng = createIntervalEngine({
    laneCount: 4,
    repetitions: 3,
    distanceMeters: 50,
    restMode: REST_MODES.INDIVIDUAL,
    restSeconds: 20,
    staggerSeconds: 1,
    lanes: [
      { laneNo: 1, swimmerCount: 20 },
      { laneNo: 2, swimmerCount: 20 },
      { laneNo: 3, swimmerCount: 20 },
      { laneNo: 4, swimmerCount: 20 }
    ]
  })
  eng.start(0)

  const differ = createViewDiffer()
  differ.next(eng, { focusLaneNo: 1, focusSlotId: '' }) // initial full frame

  let maxBurstBytes = 0
  let revisionBumpFrames = 0

  // Run 4 seconds of 50ms ticks covering 4 simultaneous 4-lane burst departures (rev bumps at 1000, 2000, 3000, 4000ms)
  // while ~70+ waiting swimmers simultaneously cross whole-second boundaries!
  for (let ms = 50; ms <= 4300; ms += 50) {
    const prevRev = eng.getState().revision
    eng.tick(ms)
    const curRev = eng.getState().revision
    const patch = differ.next(eng, { focusLaneNo: 1, focusSlotId: '' })
    if (patch) {
      const bytes = Buffer.byteLength(JSON.stringify(patch), 'utf8')
      if (bytes > maxBurstBytes) maxBurstBytes = bytes
      assert.ok(bytes < 1024, `Frame at ${ms}ms (rev ${prevRev}->${curRev}) exceeded 1024B: ${bytes}B`)
      if (curRev !== prevRev) {
        revisionBumpFrames++
        // Critical clock, focus, urgent prompt & pads must be emitted consistently even on burst frames.
        assert.equal(patch.t, eng.getState().activeMs >= 0 ? differ.getLastView().t : '')
        assert.equal(patch.rev, curRev)
      }
    }
    // Check that 250ms after each 1000ms burst wave (at 1250, 2250, 3250, 4250ms), deferred queue has completely drained!
    if (ms === 1250 || ms === 2250 || ms === 3250 || ms === 4250) {
      assert.equal(differ.hasDeferred(), false, `Deferred queue must drain within 250ms after burst at ${ms}ms`)
      assert.equal(
        diffView(differ.getLastView(), projectIntervalView(eng, { focusLaneNo: 1, focusSlotId: '' })),
        null,
        `Committed view must fully match actual view by ${ms}ms`
      )
    }
  }
  assert.ok(revisionBumpFrames >= 4, 'must have exercised multiple revision-bumping burst departure frames')
  assert.ok(maxBurstBytes < 1024)
})

test('interval-view: v2.0.24 补强A 4道统一休息同时发令核心原子组单帧同步落齐、<1024B 且 <=250ms 追平并稳态 0B', () => {
  const eng = createIntervalEngine({
    laneCount: 4,
    repetitions: 4,
    distanceMeters: 50,
    restMode: REST_MODES.LANE,
    restSeconds: 10,
    staggerSeconds: 2,
    lanes: [
      { laneNo: 1, swimmers: [{ slotId: 'L1-S1', name: '选手一甲' }, { slotId: 'L1-S2', name: '选手一乙' }, { slotId: 'L1-S3', name: '选手一丙' }, { slotId: 'L1-S4', name: '选手一丁' }] },
      { laneNo: 2, swimmers: [{ slotId: 'L2-S1', name: '选手二甲' }, { slotId: 'L2-S2', name: '选手二乙' }, { slotId: 'L2-S3', name: '选手二丙' }, { slotId: 'L2-S4', name: '选手二丁' }] },
      { laneNo: 3, swimmers: [{ slotId: 'L3-S1', name: '选手三甲' }, { slotId: 'L3-S2', name: '选手三乙' }, { slotId: 'L3-S3', name: '选手三丙' }, { slotId: 'L3-S4', name: '选手三丁' }] },
      { laneNo: 4, swimmers: [{ slotId: 'L4-S1', name: '选手四甲' }, { slotId: 'L4-S2', name: '选手四乙' }, { slotId: 'L4-S3', name: '选手四丙' }, { slotId: 'L4-S4', name: '选手四丁' }] }
    ]
  })
  eng.start(0)
  eng.tick(10000) // all 16 swimmers SWIMMING

  // All 4 lanes finish round 1 simultaneously at 30000ms -> unified rest until 40000ms.
  for (let laneNo = 1; laneNo <= 4; laneNo++) {
    for (let s = 1; s <= 4; s++) {
      assert.equal(eng.recordTouch({ laneNo, slotId: `L${laneNo}-S${s}`, activeMs: 30000 }).ok, true)
    }
  }

  const differ = createViewDiffer()
  differ.next(eng, { focusLaneNo: 1, focusSlotId: '' })
  eng.tick(39950)
  differ.next(eng, { focusLaneNo: 1, focusSlotId: '' })

  // Pre-departure sanity: all 4 lanes in unified rest with 0.1s countdown and disabled touch pads.
  const preView = differ.getLastView()
  for (let i = 0; i < 4; i++) {
    assert.equal(preView.ln[i].st, 'REST')
    assert.equal(preView.ln[i].r, '0.1')
    assert.equal(preView.pads[i].ok, false)
  }

  // Simultaneous 4-lane departure at 40000ms!
  eng.tick(40000)
  const fullUnbudgeted = diffView(preView, projectIntervalView(eng, { focusLaneNo: 1, focusSlotId: '' }))
  assert.ok(measurePatchBytes(fullUnbudgeted) > 1024, '4-lane simultaneous unified-rest departure diff must exceed 1024B unbudgeted')

  const frame1 = differ.next(eng, { focusLaneNo: 1, focusSlotId: '' })
  assert.ok(frame1)
  const frame1Bytes = measurePatchBytes(frame1)
  assert.ok(frame1Bytes < 1024, `4-lane simultaneous departure frame 1 was ${frame1Bytes}B >= 1024B`)

  // Core atomic group (clock + urgent prompt + focus pad + all 4 lane touch pads) MUST land atomically in Frame 1!
  assert.equal(frame1.t, '00:40.00')
  assert.equal(frame1.f, '00:00.00')
  assert.equal(frame1.fid, 'L1-S1')
  assert.equal(frame1['u.k'], 'go')
  assert.match(frame1['u.tx'], /出发！/)
  assert.equal(frame1['fp.ok'], true)
  assert.equal(frame1['fp.id'], 'L1-S1')
  assert.equal(frame1['fp.rd'], 2)
  assert.equal(frame1['fp.tl'], '已游')
  for (let i = 0; i < 4; i++) {
    assert.equal(frame1[`pads[${i}].ok`], true, `lane ${i + 1} pad ok must land atomically in frame 1`)
    assert.equal(frame1[`pads[${i}].id`], `L${i + 1}-S1`, `lane ${i + 1} pad id must land atomically in frame 1`)
    assert.equal(frame1[`pads[${i}].rd`], 2, `lane ${i + 1} pad round must land atomically in frame 1`)
    assert.equal(frame1[`pads[${i}].tl`], '已游', `lane ${i + 1} pad timer label must land atomically in frame 1`)
    assert.equal(frame1[`e[${i}]`], '0s', `lane ${i + 1} pad elapsed must land atomically in frame 1`)
    // All 4 lanes' strip countdown reminders also flip atomically in Frame 1 from rest '0.1' to next stagger '2.0' (no stale '0.1' left behind)!
    assert.equal(frame1[`ln[${i}].r`], '2.0', `lane ${i + 1} reminder must flip from rest 0.1 to stagger 2.0 atomically in frame 1`)
    assert.equal(frame1[`ln[${i}].rk`], 'wait')
    assert.equal(frame1[`ln[${i}].rs`], '')
  }

  // Subsequent 50ms ticks drain all deferred secondary headers & swimmer list rows within <= 250ms, each frame < 1024B.
  let maxFrameBytes = frame1Bytes
  for (let ms = 40050; ms <= 40250; ms += 50) {
    eng.tick(ms)
    const p = differ.next(eng, { focusLaneNo: 1, focusSlotId: '' })
    if (p) {
      const b = measurePatchBytes(p)
      if (b > maxFrameBytes) maxFrameBytes = b
      assert.ok(b < 1024, `Deferred drain frame at ${ms}ms was ${b}B >= 1024B`)
    }
  }
  assert.ok(maxFrameBytes < 1024)
  assert.equal(differ.hasDeferred(), false, 'all deferred secondary fields must drain within <= 250ms')
  assert.equal(
    diffView(differ.getLastView(), projectIntervalView(eng, { focusLaneNo: 1, focusSlotId: '' })),
    null,
    'committed view must fully converge within 250ms'
  )
  // Steady state returns null (0B).
  assert.equal(differ.next(eng, { focusLaneNo: 1, focusSlotId: '' }), null)
})

test('interval-view: v2.0.24 二轮P1 长姓名6条最近到达全量滚动（>960B）在50ms时钟并发下防饥饿追平且不改引擎原名', () => {
  const mkLongSwimmers = (laneNo, tag) => Array.from({ length: 6 }, (_, i) => ({
    slotId: `L${laneNo}-S${i + 1}`,
    // First 5: 32-char mixed Chinese/Latin (~70B, unclipped in recent); 6th: 32-char Chinese (~92B, clipped in recent UI only)
    name: i === 5
      ? (`长姓名极值测试泳将${tag}${laneNo}${i + 1}甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午未申酉戌亥`).slice(0, 32)
      : (`长姓名测试泳将${tag}${laneNo}${i + 1}-Alexander-甲乙丙丁戊己庚辛壬癸子丑寅卯`).slice(0, 32)
  }))
  const lane1Swimmers = mkLongSwimmers(1, '甲')
  const lane2Swimmers = mkLongSwimmers(2, '乙')
  assert.ok(Buffer.byteLength(lane1Swimmers[0].name, 'utf8') >= 64)
  assert.ok(Buffer.byteLength(lane2Swimmers[5].name, 'utf8') > 72)

  const eng = createIntervalEngine({
    laneCount: 2,
    repetitions: 3,
    distanceMeters: 50,
    restMode: REST_MODES.INDIVIDUAL,
    restSeconds: 10,
    staggerSeconds: 0,
    lanes: [
      { laneNo: 1, swimmers: lane1Swimmers },
      { laneNo: 2, swimmers: lane2Swimmers }
    ]
  })
  eng.start(0)

  // Complete round 1 for lane 2 at 10000ms -> lane 2 rests until 20000ms and starts round 2 at 20000ms.
  for (let i = 0; i < 6; i++) {
    assert.equal(eng.recordTouch({ laneNo: 2, slotId: `L2-S${i + 1}`, activeMs: 10000 + i * 5 }).ok, true)
  }
  eng.tick(20000)

  const differ = createViewDiffer()
  differ.next(eng, { focusLaneNo: 1, focusSlotId: '' })

  // Touch all 6 swimmers on lane 1 (round 1, valid) so recent[0..5] holds 6 valid lane-1 rows.
  for (let i = 0; i < 6; i++) {
    assert.equal(eng.recordTouch({ laneNo: 1, slotId: `L1-S${i + 1}`, activeMs: 25000 + i * 5 }).ok, true)
  }
  for (let ms = 25050; ms <= 25400; ms += 50) {
    eng.tick(ms)
    const p = differ.next(eng, { focusLaneNo: 1, focusSlotId: '' })
    if (p) {
      assert.ok(measurePatchBytes(p) <= 960)
      assert.equal(Object.prototype.hasOwnProperty.call(p, 'access'), false)
    }
  }
  assert.equal(differ.hasDeferred(), false)
  assert.equal(differ.getLastView().recent.length, 6)

  // Trigger 6 skips on lane 2 (round 2) so ALL 6 recent rows (all 36 fields) roll over simultaneously (> 960B alone!).
  const preRollView = differ.getLastView()
  for (let i = 0; i < 6; i++) {
    assert.equal(eng.skipRep({ laneNo: 2, slotId: `L2-S${i + 1}`, activeMs: 26000 + i * 5 }).ok, true)
  }
  const fullRollDiff = diffView(preRollView, projectIntervalView(eng, { focusLaneNo: 1, focusSlotId: '' }))
  const recentOnlyDiff = {}
  for (const [k, v] of Object.entries(fullRollDiff)) {
    if (/^recent/.test(k)) recentOnlyDiff[k] = v
  }
  assert.ok(
    measurePatchBytes(recentOnlyDiff) > 960,
    `unbudgeted 6-row recent rollover must exceed 960B to exercise anti-starvation (got ${measurePatchBytes(recentOnlyDiff)}B)`
  )

  // Continuously advance 50ms clock ticks while RUNNING (Priority 0 emits clock on EVERY frame -> emittedCount > 0).
  let peakBytes = 0
  let recentConvergedMs = -1
  let fullConvergedMs = -1
  let frameCount = 0
  for (let ms = 26050; ms <= 26400; ms += 50) {
    eng.tick(ms)
    const p = differ.next(eng, { focusLaneNo: 1, focusSlotId: '' })
    if (p) {
      frameCount++
      const b = measurePatchBytes(p)
      if (b > peakBytes) peakBytes = b
      assert.ok(b <= 960 && b < 1024, `Frame at ${ms}ms exceeded budget: ${b}B`)
      assert.equal(Object.prototype.hasOwnProperty.call(p, 'access'), false)
      assert.ok(typeof p.t === 'string', `Priority 0 clock must emit at ${ms}ms`)
      if (ms === 26050) {
        // Core touch-target state lands atomically on the first frame alongside initial recent rows.
        assert.equal(p['pads[1].ok'], false)
        assert.equal(p['pads[1].id'], '')
        assert.equal(p.rev, eng.getState().revision)
      }
    }
    const actual = projectIntervalView(eng, { focusLaneNo: 1, focusSlotId: '' })
    if (recentConvergedMs === -1 && JSON.stringify(differ.getLastView().recent) === JSON.stringify(actual.recent)) {
      recentConvergedMs = ms - 26050
    }
    if (!differ.hasDeferred() && fullConvergedMs === -1) {
      fullConvergedMs = ms - 26050
    }
  }

  assert.ok(frameCount > 0)
  assert.ok(peakBytes <= 960 && peakBytes < 1024)
  assert.ok(recentConvergedMs >= 0 && recentConvergedMs <= 250, `recent starved or drained too slowly: ${recentConvergedMs}ms`)
  assert.ok(fullConvergedMs >= 0 && fullConvergedMs <= 250, `full view drained too slowly: ${fullConvergedMs}ms`)
  assert.equal(differ.hasDeferred(), false)
  assert.equal(
    diffView(differ.getLastView(), projectIntervalView(eng, { focusLaneNo: 1, focusSlotId: '' })),
    null,
    'committed view must fully match actual view after rollover drain'
  )
  // Steady state returns null (0B).
  assert.equal(differ.next(eng, { focusLaneNo: 1, focusSlotId: '' }), null)

  // Raw engine swimmer & record names remain 100% unmodified while recent UI projection stays bounded.
  const latestRecords = eng.getState().records.slice(-6)
  for (let i = 0; i < 6; i++) {
    assert.equal(latestRecords[i].name, lane2Swimmers[i].name, 'engine raw record name must never be mutated')
    assert.equal(eng.getState().lanes[1].swimmers[i].name, lane2Swimmers[i].name, 'engine raw swimmer name must never be mutated')
  }
  for (let i = 0; i < 6; i++) {
    assert.ok(Buffer.byteLength(differ.getLastView().recent[i].n, 'utf8') <= 72)
  }
  assert.equal(differ.getLastView().recent[0].n.endsWith('…'), true, '92B extreme name should be display-clipped in recent')
  assert.equal(differ.getLastView().recent[1].n, lane2Swimmers[4].name, '70B long name stays intact in recent display')

  // General anti-starvation fallback: oversized (>960B) non-core atomic unit degrades safely even when emittedCount > 0.
  const { packPatchWithinBudget } = require('../../miniprogram/training-assistant/interval/interval-view')
  const oversizedArrival = {
    t: '00:26.40',
    f: '00:10.00',
    'sum.vc': 12,
    'sum.sc': 6,
    'sum.dist': 600,
    'fp.la': '上位 ' + '长姓名测试泳将甲乙丙丁戊己庚辛壬癸子丑寅卯'.repeat(3) + ' 00:30.00',
    'pads[0].la': '上位 ' + '长姓名测试泳将甲乙丙丁戊己庚辛壬癸子丑寅卯'.repeat(3) + ' 00:30.00',
    'pads[1].la': '上位 ' + '长姓名测试泳将甲乙丙丁戊己庚辛壬癸子丑寅卯'.repeat(3) + ' 00:30.00',
    'pads[2].la': '上位 ' + '长姓名测试泳将甲乙丙丁戊己庚辛壬癸子丑寅卯'.repeat(3) + ' 00:30.00',
    'pads[3].la': '上位 ' + '长姓名测试泳将甲乙丙丁戊己庚辛壬癸子丑寅卯'.repeat(3) + ' 00:30.00'
  }
  assert.ok(measurePatchBytes(oversizedArrival) > 960)
  const degraded = packPatchWithinBudget(oversizedArrival, 960, 0)
  assert.ok(measurePatchBytes(degraded.budgeted) <= 960)
  assert.ok(Object.keys(degraded.budgeted).length > 2, 'oversized non-core atomic unit must degrade instead of starving')
  assert.ok(degraded.deferredCount > 0)
})

test('interval-view: v2.0.26 P1-02 C模式2×2(休30s)全场结算首帧焦点切换同步落齐，消除游进中+空秒表与游进中+30.0s错位', t => {
  for (const explicit of [false, true]) {
    const eng = makeSampleEngine({
      laneCount: 2,
      repetitions: 2,
      distanceMeters: 50,
      restMode: REST_MODES.ALL_LANES_SYNC,
      restSeconds: 30,
      staggerSeconds: 0,
      lanes: [{ swimmerCount: 2 }, { swimmerCount: 2 }]
    })
    eng.start(0)
    assert.equal(eng.recordTouch({ laneNo: 1, slotId: 'L1-S1', activeMs: 20000 }).ok, true)
    assert.equal(eng.recordTouch({ laneNo: 1, slotId: 'L1-S2', activeMs: 21000 }).ok, true)
    assert.equal(eng.recordTouch({ laneNo: 2, slotId: 'L2-S1', activeMs: 22000 }).ok, true)

    const opts = explicit ? { focusLaneNo: 2, focusSlotId: 'L2-S2' } : { focusLaneNo: 2, focusSlotId: '' }
    const differ = createViewDiffer()
    differ.next(eng, opts)
    const preView = differ.getLastView()
    assert.equal(preView.ln[1].s[1].ph, 'SWIMMING')
    assert.equal(preView.ln[1].s[1].el, '')
    assert.equal(preView.fp.id, 'L2-S2')

    // Last swimmer touches at 25000ms -> triggers 30s all-lanes unified rest!
    assert.equal(eng.recordTouch({ laneNo: 2, slotId: 'L2-S2', activeMs: 25000 }).ok, true)
    const unbudgeted = diffView(preView, projectIntervalView(eng, opts))
    assert.ok(measurePatchBytes(unbudgeted) > 960, 'settlement diff must exceed 960B unbudgeted to exercise P1-02')

    const frame1 = differ.next(eng, opts)
    assert.ok(frame1)
    const frame1Bytes = measurePatchBytes(frame1)
    assert.ok(frame1Bytes <= 960 && frame1Bytes < 1024, `P1-02 frame1 (explicit=${explicit}) was ${frame1Bytes}B`)
    assert.equal(Object.prototype.hasOwnProperty.call(frame1, 'access'), false)

    const v1 = differ.getLastView()
    assert.deepEqual(v1.vp, ['R', 'R'], 'visible compact phases must atomically flip to resting on frame 1')
    assert.equal(v1.ln[1].s[0].ph, 'RESTING', 'L2-S1 must be RESTING on frame 1')
    assert.equal(v1.ln[1].s[1].ph, 'RESTING', 'last swimmer L2-S2 MUST NOT remain SWIMMING on frame 1')
    assert.equal(v1.ln[1].rs, '30s', 'unified rest countdown 30s must be present on frame 1')
    assert.equal(v1.ln[1].st, 'REST')
    assert.equal(v1.ln[1].stLb, '全场休息中')

    if (!explicit) {
      assert.equal(v1.fp.ok, false)
      assert.equal(v1.fp.id, '')
      assert.equal(v1.f, '')
    } else {
      assert.equal(v1.exF, true)
      assert.equal(v1.fp.ok, false)
      assert.equal(v1.fp.id, 'L2-S2')
      assert.equal(v1.fp.tl, '休余')
      assert.equal(v1.f, '30.0s')
    }
    t.diagnostic(`P1-02 explicit=${explicit} 首帧 ${frame1Bytes}B, vp=${JSON.stringify(v1.vp)}, L2-S2.ph=${v1.ln[1].s[1].ph}, rs=${v1.ln[1].rs}`)

    // Drain any deferred secondary fields within 250ms & verify steady state 0B.
    for (let ms = 25050; ms <= 25250; ms += 50) {
      eng.tick(ms)
      const p = differ.next(eng, opts)
      if (p) assert.ok(measurePatchBytes(p) <= 960)
    }
    assert.equal(differ.hasDeferred(), false)
    assert.equal(diffView(differ.getLastView(), projectIntervalView(eng, opts)), null)
    assert.equal(differ.next(eng, opts), null)
  }
})

test('interval-view: v2.0.26 P1-03 C模式4×20同步发令后50ms切至第2道首帧<=960B且20/20全员游进态与完整秒表（含32字长姓名）', t => {
  for (const longName of [false, true]) {
    for (const directSwitch of [false, true]) {
      const eng = makeSampleEngine({
        laneCount: 4,
        repetitions: 4,
        distanceMeters: 50,
        restMode: REST_MODES.ALL_LANES_SYNC,
        restSeconds: 10,
        staggerSeconds: 0,
        lanes: Array.from({ length: 4 }, () => ({
          swimmers: Array.from({ length: 20 }, (_, idx) => ({
            name: longName ? '泳'.repeat(32) : `${idx + 1}号`
          }))
        }))
      })
      eng.start(0)
      for (let laneNo = 1; laneNo <= 4; laneNo++) {
        assert.equal(eng.finishLaneRound({ laneNo, activeMs: 50000 }).ok, true)
      }
      eng.tick(59950)
      const differ = createViewDiffer()
      differ.next(eng, { focusLaneNo: 1 })

      // Simultaneous 4-lane × 20-swimmer departure at 60000ms while viewing Lane 1.
      eng.tick(60000)
      const p60000 = differ.next(eng, { focusLaneNo: 1 })
      assert.ok(measurePatchBytes(p60000) <= 960 && measurePatchBytes(p60000) < 1024)

      // 50ms later (60050ms), switch focus lane to Lane 2!
      eng.tick(60050)
      if (!directSwitch) {
        const pL1 = differ.next(eng, { focusLaneNo: 1 })
        assert.ok(measurePatchBytes(pL1) <= 960)
      }
      const pSwitch = differ.next(eng, { focusLaneNo: 2 })
      assert.ok(pSwitch)
      const switchBytes = measurePatchBytes(pSwitch)
      assert.ok(switchBytes <= 960 && switchBytes < 1024, `P1-03 switch frame exceeded budget: ${switchBytes}B`)
      assert.equal(Object.prototype.hasOwnProperty.call(pSwitch, 'access'), false)

      const view = differ.getLastView()
      assert.equal(view.fl, 2)
      assert.equal(view.fp.l, 2)
      assert.equal(view.fp.id, 'L2-S1')
      assert.equal(view.fp.ok, true)
      assert.equal(view.fp.tl, '已游')
      assert.equal(view.f, '00:00.05')
      assert.equal(view.ln[1].st, 'ACTIVE')
      assert.equal(view.ln[1].rd, '2/4')
      assert.equal(view.vp.length, 20)
      for (let i = 0; i < 20; i++) {
        assert.equal(view.vp[i], 'S', `Lane 2 swimmer #${i + 1} MUST be SWIMMING ('S') on first switch frame`)
        assert.equal(view.phaseLabels[view.vp[i]], '游进中')
        const displayedTimer = i === 0 ? view.f : view.ln[1].s[i].el
        assert.equal(displayedTimer, '00:00.05', `Lane 2 swimmer #${i + 1} MUST have complete MM:SS.cc stopwatch on first switch frame`)
      }

      // Subsequent 50ms ticks drain all remaining mirror fields within <= 250ms & steady-state is 0B.
      let convergedMs = -1
      let maxPostBytes = switchBytes
      for (let ms = 60100; ms <= 60300; ms += 50) {
        eng.tick(ms)
        const p = differ.next(eng, { focusLaneNo: 2 })
        if (p) {
          const b = measurePatchBytes(p)
          if (b > maxPostBytes) maxPostBytes = b
          assert.ok(b <= 960 && b < 1024)
        }
        if (!differ.hasDeferred() && convergedMs < 0) convergedMs = ms - 60050
      }
      assert.ok(convergedMs >= 0 && convergedMs <= 250, `post-switch drain exceeded 250ms: ${convergedMs}ms`)
      assert.equal(diffView(differ.getLastView(), projectIntervalView(eng, { focusLaneNo: 2 })), null)
      assert.ok(differ.getLastView().ln[1].s.every(s => s.ph === 'SWIMMING'))
      assert.equal(differ.next(eng, { focusLaneNo: 2 }), null)
      t.diagnostic(`P1-03 longName=${longName} direct=${directSwitch} 切道首帧 ${switchBytes}B, 峰值 ${maxPostBytes}B, ${convergedMs}ms 全追平`)
    }
  }
})
