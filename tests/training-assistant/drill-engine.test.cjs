const test = require('node:test')
const assert = require('node:assert/strict')
const Config = require('../../miniprogram/training-assistant/core/drill-config')
const SendOff = require('../../miniprogram/training-assistant/core/send-off')
const Engine = require('../../miniprogram/training-assistant/core/drill-engine')
const { RECORD_STATUS } = require('../../miniprogram/training-assistant/core/drill-records')

const OWNER = { account: 'coach-1', scope: 'club-1' }
const WALL = Date.UTC(2026, 11, 20, 7, 0, 0)
const sample = (time, wall = WALL + time) => ({ time, wall, mode: 'monotonic', fault: '' })

test('route mode guard allows only send-off and rejects interval or unknown modes', () => {
  assert.equal(Config.validateRouteMode(undefined).ok, true)
  assert.equal(Config.validateRouteMode('').ok, true)
  assert.equal(Config.validateRouteMode('send-off').ok, true)
  const interval = Config.validateRouteMode('interval')
  assert.equal(interval.ok, false)
  assert.equal(interval.code, 'UNSUPPORTED_MODE')
  assert.match(interval.message, /v2\.0\.17/)
  const other = Config.validateRouteMode('pyramid')
  assert.equal(other.ok, false)
  assert.equal(other.code, 'UNSUPPORTED_MODE')
})

test('config schema v1 supports lane cloning, 1-12 swimmers, single-swimmer stagger ignore, multi-set overrides, and rejects Infinity', () => {
  let cfg = Config.createDefaultConfig()
  assert.equal(cfg.schemaVersion, 1)
  assert.equal(cfg.mode, 'send-off')
  assert.equal(Config.validateDrillConfig(cfg).ok, true)

  // Configure lane 1 with 6 swimmers and 10s stagger, then clone to lane 2.
  cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 6, staggerMs: 10000 })
  cfg = Config.updateSet(cfg, 0, { periodMs: 90000, repetitions: 8, restMs: 60000, distanceMeters: 100 })
  cfg = Config.addLane(cfg, 1)
  assert.equal(cfg.lanes.length, 2)
  assert.equal(cfg.lanes[1].swimmerCount, 6)
  assert.equal(cfg.lanes[1].staggerMs, 10000)

  // Expand to 4 lanes and cap at 4.
  cfg = Config.setLaneCount(cfg, 5, 1)
  assert.equal(cfg.lanes.length, 4)

  // Single swimmer ignores stagger.
  cfg = Config.updateLaneSettings(cfg, 3, { swimmerCount: 1, staggerMs: 15000 })
  assert.equal(Config.effectiveStaggerMs(cfg.lanes[2]), 0)
  assert.equal(Config.resolveLaneSetSpec(cfg, 0, 3).staggerMs, 0)

  // Swimmer count bounded 1..12.
  cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 12 })
  assert.equal(cfg.lanes[0].swimmerCount, 12)
  cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 99 })
  assert.equal(cfg.lanes[0].swimmerCount, 12)

  // Per-lane overrides: 1道@1:30, 2道@1:45, 3道@2:00.
  cfg = Config.setLaneOverride(cfg, 0, 2, { periodMs: 105000 })
  cfg = Config.setLaneOverride(cfg, 0, 3, { periodMs: 120000 })
  assert.equal(Config.resolveLaneSetSpec(cfg, 0, 1).periodMs, 90000)
  assert.equal(Config.resolveLaneSetSpec(cfg, 0, 2).periodMs, 105000)
  assert.equal(Config.resolveLaneSetSpec(cfg, 0, 3).periodMs, 120000)

  // Duplicate/add/remove sets and infinite repetitions as null.
  cfg = Config.addSet(cfg, 0)
  assert.equal(cfg.sets.length, 2)
  cfg = Config.updateSet(cfg, 1, { repetitions: null, restMs: null })
  assert.equal(Config.validateDrillConfig(cfg).ok, true)
  assert.equal(JSON.parse(JSON.stringify(cfg)).sets[1].repetitions, null)

  // Reject Infinity and NaN explicitly.
  const infCfg = structuredClone(cfg)
  infCfg.sets[0].repetitions = Infinity
  assert.equal(Config.validateDrillConfig(infCfg).ok, false)
  assert.equal(Config.validateDrillConfig(infCfg).code, 'NON_FINITE_NUMBER')
  const infGrace = structuredClone(cfg)
  infGrace.graceMs = Infinity
  assert.equal(Config.validateDrillConfig(infGrace).ok, false)

  // Duplicate athlete across lanes rejected.
  const a1 = Config.assignSwimmerToSlot(cfg, 1, 1, { id: 'sw-1', name: '王磊', teamId: 't-1' })
  assert.equal(a1.ok, true)
  const dup = Config.assignSwimmerToSlot(a1.config, 2, 1, { id: 'sw-1', name: '王磊', teamId: 't-1' })
  assert.equal(dup.ok, false)
  assert.equal(dup.code, 'DUPLICATE_SWIMMER')
})

test('exact personal net time formula matches A + (r - 1)*P + (i - 1)*S', () => {
  assert.equal(SendOff.plannedStartMs(3000, 90000, 5000, 1, 1), 3000)
  assert.equal(SendOff.plannedStartMs(3000, 90000, 5000, 1, 2), 8000)
  assert.equal(SendOff.plannedStartMs(3000, 90000, 5000, 2, 3), 103000)

  let cfg = Config.createDefaultConfig()
  cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 2, staggerMs: 5000 })
  cfg = Config.updateSet(cfg, 0, { periodMs: 60000, repetitions: 2, restMs: 0 })
  cfg.countdownSec = 0
  const session = Engine.createDrillSession({ id: 'net-test', owner: OWNER, config: cfg, wallNow: WALL })
  Engine.advanceClock(session, sample(0))

  // 1号 0:00出发，0:55到达 => 净时 55000ms
  const r1 = Engine.recordTouch(session, sample(55000))
  assert.equal(r1.ok, true)
  assert.equal(r1.record.slotNo, 1)
  assert.equal(r1.record.netMs, 55000)
  assert.equal(r1.record.overtimeMs, 0)
  assert.equal(r1.record.status, RECORD_STATUS.COMPLETED)

  // 2号 0:05出发，总表 1:00 (60000ms) 到达 => 净时仍为 55000ms
  const r2 = Engine.recordTouch(session, sample(60000))
  assert.equal(r2.ok, true)
  assert.equal(r2.record.slotNo, 2)
  assert.equal(r2.record.plannedStartMs, 5000)
  assert.equal(r2.record.netMs, 55000)
  assert.equal(r2.record.overtimeMs, 0)
  assert.equal(r2.record.status, RECORD_STATUS.COMPLETED)
})

test('zero-touch full multi-lane multi-set execution runs all scheduled whistles and ends cleanly', () => {
  let cfg = Config.createDefaultConfig()
  cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 2, staggerMs: 5000 })
  cfg = Config.updateSet(cfg, 0, { periodMs: 30000, repetitions: 2, restMs: 10000 })
  cfg = Config.addLane(cfg, 1)
  cfg = Config.setLaneOverride(cfg, 0, 2, { periodMs: 35000 })
  cfg = Config.addSet(cfg, 0)
  cfg = Config.clearLaneOverride(cfg, 1, 2)
  cfg = Config.updateSet(cfg, 1, { periodMs: 25000, repetitions: 1, restMs: 0 })
  cfg.countdownSec = 0
  cfg.graceMs = 5000
  cfg.setSyncMode = 'synchronized'

  const session = Engine.createDrillSession({ id: 'zero-touch', owner: OWNER, config: cfg, wallNow: WALL })
  // Lane 1 planned end = 2*30000 + 5000 = 65000; Lane 2 planned end = 2*35000 + 5000 = 75000.
  // Synchronized group end = 75000; rest 10000 => Set 2 anchor = 85000.
  const collected = []
  for (let t = 0; t <= 130000; t += 1000) {
    const res = Engine.advanceClock(session, sample(t))
    collected.push(...res.dueCues)
    if (session.state.phase === Engine.DRILL_PHASE.FINISHED) break
  }

  assert.equal(session.state.phase, Engine.DRILL_PHASE.FINISHED)
  assert.ok(collected.some(e => e.kind === 'set_end' && e.atMs === 75000))
  assert.ok(collected.some(e => e.kind === 'go' && e.setIndex === 1 && e.atMs === 85000))
  assert.ok(session.records.length > 0)
  assert.ok(session.records.every(r => r.status === RECORD_STATUS.UNRECORDED))
})

test('finite grace records LATE inside window and marks UNRECORDED past window without blocking next round', () => {
  let cfg = Config.createDefaultConfig()
  cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 1, staggerMs: 0 })
  cfg = Config.updateSet(cfg, 0, { periodMs: 60000, repetitions: 3, restMs: 0 })
  cfg.countdownSec = 0
  cfg.graceMs = 10000

  const session = Engine.createDrillSession({ id: 'grace-finite', owner: OWNER, config: cfg, wallNow: WALL })
  Engine.advanceClock(session, sample(0))

  // Round 1 deadline 60000, touch at 66000 (within 10s grace, < next deadline 120000) => LATE net 66000, overtime 6000, continues R2 from 66000.
  const late = Engine.recordTouch(session, sample(66000))
  assert.equal(late.ok, true)
  assert.equal(late.record.round, 1)
  assert.equal(late.record.status, RECORD_STATUS.LATE)
  assert.equal(late.record.netMs, 66000)
  assert.equal(late.record.overtimeMs, 6000)
  assert.equal(late.missedRecords.length, 0)
  assert.equal(session.state.lanes[0].nextRoundBySlot[0], 2)

  // Now advance past R3 deadline (180000) + 10000 grace = 190001 => R2 & R3 auto UNRECORDED & finishes.
  Engine.advanceClock(session, sample(190001))
  assert.equal(session.state.phase, Engine.DRILL_PHASE.FINISHED)
  assert.equal(session.records.some(r => r.round === 2 && r.status === RECORD_STATUS.UNRECORDED), true)
  assert.equal(session.records.some(r => r.round === 3 && r.status === RECORD_STATUS.UNRECORDED), true)
})

test('unlimited grace (null) allows multi-round overlap, auto-marks MISSED rounds, and rejoins next valid wave', () => {
  let cfg = Config.createDefaultConfig()
  cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 1, staggerMs: 0 })
  cfg = Config.updateSet(cfg, 0, { periodMs: 60000, repetitions: 5, restMs: 0 })
  cfg.countdownSec = 0
  cfg.graceMs = null

  const session = Engine.createDrillSession({ id: 'grace-null', owner: OWNER, config: cfg, wallNow: WALL })
  Engine.advanceClock(session, sample(0))
  // Even at 135000 (past R2 deadline 120000 and R3 start 120000), R1 is NOT auto-expired because graceMs === null.
  Engine.advanceClock(session, sample(135000))
  assert.equal(session.records.length, 0)

  const touch = Engine.recordTouch(session, sample(135000))
  assert.equal(touch.ok, true)
  assert.equal(touch.record.round, 1)
  assert.equal(touch.record.status, RECORD_STATUS.LATE)
  assert.equal(touch.record.netMs, 135000)
  assert.equal(touch.record.overtimeMs, 75000)
  // Only fully passed R2 (deadline 120000 <= 135000) is marked MISSED; R3 continues from 135000.
  assert.deepEqual(touch.missedRecords.map(r => r.round), [2])
  assert.ok(touch.missedRecords.every(r => r.status === RECORD_STATUS.MISSED && r.linkedToRecordId === touch.record.id))
  // Rejoins at R3 with effectiveStartMs = 135000.
  assert.equal(session.state.lanes[0].nextRoundBySlot[0], 3)

  // Before R3 effectiveStartMs (134999), touch yields NO_CANDIDATE.
  assert.equal(Engine.recordTouch(session, sample(134999)).ok, false)
  // Exact on-time touch at R3 deadline (180000) has netMs 45000 and does NOT miss R4.
  const r3 = Engine.recordTouch(session, sample(180000))
  assert.equal(r3.ok, true)
  assert.equal(r3.record.round, 3)
  assert.equal(r3.record.netMs, 45000)
  assert.equal(r3.record.status, RECORD_STATUS.COMPLETED)
  assert.equal(r3.missedRecords.length, 0)
  assert.equal(session.state.lanes[0].nextRoundBySlot[0], 4)
  // Exact on-time touch at R4 deadline (240000) does NOT miss R5.
  const r4 = Engine.recordTouch(session, sample(240000))
  assert.equal(r4.ok, true)
  assert.equal(r4.record.round, 4)
  assert.equal(r4.record.status, RECORD_STATUS.COMPLETED)
  assert.equal(r4.missedRecords.length, 0)
  assert.equal(session.state.lanes[0].nextRoundBySlot[0], 5)
})

test('independent multi-set mode transitions lanes on their own schedules', () => {
  let cfg = Config.createDefaultConfig()
  cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 1, staggerMs: 0 })
  cfg = Config.updateSet(cfg, 0, { periodMs: 20000, repetitions: 1, restMs: 0 })
  cfg = Config.addLane(cfg, 1)
  cfg = Config.setLaneOverride(cfg, 0, 2, { periodMs: 40000 })
  cfg = Config.addSet(cfg, 0)
  cfg = Config.clearLaneOverride(cfg, 1, 2)
  cfg = Config.updateSet(cfg, 1, { periodMs: 20000, repetitions: 1, restMs: 0 })
  cfg.countdownSec = 0
  cfg.setSyncMode = 'independent'

  const session = Engine.createDrillSession({ id: 'indep-sets', owner: OWNER, config: cfg, wallNow: WALL })
  Engine.advanceClock(session, sample(20000))
  assert.equal(session.state.lanes[0].setIndex, 1)
  assert.equal(session.state.lanes[1].setIndex, 0)
  Engine.advanceClock(session, sample(50001))
  assert.equal(session.state.lanes[1].setIndex, 1)
  assert.equal(session.state.lanes[0].lanePhase, 'DONE')
})

test('pause/resume and cold recovery freeze activeMs and never replay expired whistles', () => {
  let cfg = Config.createDefaultConfig()
  cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 1, staggerMs: 0 })
  cfg = Config.updateSet(cfg, 0, { periodMs: 30000, repetitions: 3, restMs: 0 })
  cfg.countdownSec = 3

  const session = Engine.createDrillSession({ id: 'pause-test', owner: OWNER, config: cfg, wallNow: WALL })
  Engine.advanceClock(session, sample(0))
  Engine.advanceClock(session, sample(1500))
  const paused = Engine.pauseSession(session, { activeMs: 1500, wallNow: WALL + 5000, reason: 'background' })
  assert.equal(paused.ok, true)
  assert.equal(session.state.phase, Engine.DRILL_PHASE.PAUSED)
  assert.equal(session.state.frozenActiveMs, 1500)

  Engine.resumeSession(session, { wallNow: WALL + 60000 })
  assert.equal(session.state.phase, Engine.DRILL_PHASE.PREPARING)
  assert.equal(session.state.cueCursorMs, 1500)
  const afterResume = Engine.advanceClock(session, sample(1550, WALL + 60050))
  assert.equal(afterResume.dueCues.length, 0)

  // Cold recovery moves active session safely into PAUSED.
  assert.equal(Engine.recoverColdSession(session, WALL + 90000), true)
  assert.equal(session.state.phase, Engine.DRILL_PHASE.PAUSED)
  assert.equal(session.state.pauseReason, 'cold-recovery')
})

// --- v2.0.16 P0/P1/UI High-Risk Regression Tests ---

test('P0-01: held touch (80ms / 150ms / 300ms) crossing 50ms ticks records exact touchstart sampleMs and never rewinds activeMs', () => {
  for (const holdMs of [80, 150, 300]) {
    let cfg = Config.createDefaultConfig()
    cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 2, staggerMs: 5000 })
    cfg = Config.updateSet(cfg, 0, { periodMs: 60000, repetitions: 2, restMs: 0 })
    cfg.countdownSec = 0
    const s = Engine.createDrillSession({ id: 'hold-' + holdMs, owner: OWNER, config: cfg, wallNow: WALL })
    Engine.advanceClock(s, sample(0))
    const pressMs = 55123
    Engine.advanceClock(s, sample(pressMs))
    const locked = Engine.selectTouchTarget(s, pressMs)
    assert.equal(locked.slotNo, 1)
    assert.equal(locked.round, 1)

    // Simulate multiple 50ms ticks advancing clock while finger stays pressed.
    for (let t = pressMs + 50; t <= pressMs + holdMs; t += 50) {
      Engine.advanceClock(s, sample(t))
    }
    const releaseMs = pressMs + holdMs
    Engine.advanceClock(s, sample(releaseMs))

    const res = Engine.recordTouch(s, sample(pressMs), { nowMs: releaseMs, wallNow: WALL + releaseMs, lockedTarget: locked })
    assert.equal(res.ok, true, `holdMs=${holdMs}`)
    assert.equal(res.record.sampleMs, pressMs)
    assert.equal(res.record.netMs, pressMs)
    assert.equal(s.state.activeMs, releaseMs, 'engine activeMs must never rewind')
  }
})

test('P0-01: held touch crossing cue/set boundary and finite grace expiry rescues the exact locked attempt', () => {
  let cfg = Config.createDefaultConfig()
  cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 1, staggerMs: 0 })
  cfg = Config.updateSet(cfg, 0, { periodMs: 60000, repetitions: 1, restMs: 0 })
  cfg = Config.addSet(cfg, 0)
  cfg = Config.updateSet(cfg, 1, { periodMs: 60000, repetitions: 2, restMs: 0 })
  cfg.countdownSec = 0
  cfg.graceMs = 10000

  const s = Engine.createDrillSession({ id: 'grace-rescue', owner: OWNER, config: cfg, wallNow: WALL })
  Engine.advanceClock(s, sample(0))
  const pressMs = 69950 // 50ms before grace expiry at 70000
  Engine.advanceClock(s, sample(pressMs))
  const locked = Engine.selectTouchTarget(s, pressMs)
  assert.equal(locked.setIndex, 0)
  assert.equal(locked.round, 1)

  // Tick crosses 70000 -> auto-expires Set 1 R1 as UNRECORDED while finger is still down!
  Engine.advanceClock(s, sample(70100))
  assert.equal(s.records.some(r => r.setIndex === 0 && r.status === RECORD_STATUS.UNRECORDED), true)

  const res = Engine.recordTouch(s, sample(pressMs), { nowMs: 70150, wallNow: WALL + 70150, lockedTarget: locked })
  assert.equal(res.ok, true)
  assert.equal(res.rescued, true)
  assert.equal(res.record.setIndex, 0)
  assert.equal(res.record.sampleMs, pressMs)
  assert.equal(res.record.netMs, pressMs)
  assert.equal(res.record.overtimeMs, 9950)
  assert.equal(res.record.status, RECORD_STATUS.LATE)
  assert.equal(s.state.activeMs, 70150)
  assert.equal(s.records.filter(r => r.setIndex === 0 && r.status === RECORD_STATUS.UNRECORDED).length, 0)
})

test('P0-01: held touch with no candidate still consumes due cues and advances clock cleanly', () => {
  let cfg = Config.createDefaultConfig()
  cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 1, staggerMs: 0 })
  cfg = Config.updateSet(cfg, 0, { periodMs: 60000, repetitions: 2, restMs: 0 })
  cfg.countdownSec = 3
  const s = Engine.createDrillSession({ id: 'no-cand-cues', owner: OWNER, config: cfg, wallNow: WALL })
  Engine.advanceClock(s, sample(0))
  const res = Engine.recordTouch(s, sample(2900), { nowMs: 3050, wallNow: WALL + 3050 })
  assert.equal(res.ok, false)
  assert.equal(res.reason, 'NO_CANDIDATE')
  assert.equal(s.state.activeMs, 3050)
  assert.equal(s.state.phase, Engine.DRILL_PHASE.RUNNING)
  assert.ok(res.dueCues.some(c => c.kind === 'go' && c.atMs === 3000))
})

test('P0-06: zero-rest set transition attributes 62s touch to Set 1 LATE (62000ms / +2000ms) and NEVER creates a 2s Set 2 record', () => {
  let cfg = Config.createDefaultConfig()
  cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 1, staggerMs: 0 })
  cfg = Config.updateSet(cfg, 0, { periodMs: 60000, repetitions: 1, restMs: 0 })
  cfg = Config.addSet(cfg, 0)
  cfg = Config.updateSet(cfg, 1, { periodMs: 60000, repetitions: 2, restMs: 0 })
  cfg.countdownSec = 0
  cfg.graceMs = 10000

  const s = Engine.createDrillSession({ id: 'zero-rest-p06', owner: OWNER, config: cfg, wallNow: WALL })
  Engine.advanceClock(s, sample(0))
  // Cross set boundary at 60000 with zero rest -> Set 2 launches automatically!
  const adv = Engine.advanceClock(s, sample(60000))
  assert.equal(s.state.lanes[0].setIndex, 1)
  assert.ok(adv.dueCues.some(c => c.kind === 'go' && c.setIndex === 1 && c.atMs === 60000))
  assert.equal(Engine.countOpenAttempts(s.state), 2) // Set 1 R1 carryover + Set 2 R1

  // Touch at 62000 must attribute to Set 1 R1 LATE, NOT Set 2 R1 2s!
  const late = Engine.recordTouch(s, sample(62000))
  assert.equal(late.ok, true)
  assert.equal(late.record.setIndex, 0)
  assert.equal(late.record.setNo, 1)
  assert.equal(late.record.round, 1)
  assert.equal(late.record.netMs, 62000)
  assert.equal(late.record.overtimeMs, 2000)
  assert.equal(late.record.status, RECORD_STATUS.LATE)
  assert.equal(s.state.lanes[0].nextRoundBySlot[0], 1)

  // Next touch at 110000 belongs cleanly to Set 2 R1 (net 50000ms)!
  const s2r1 = Engine.recordTouch(s, sample(110000))
  assert.equal(s2r1.ok, true)
  assert.equal(s2r1.record.setIndex, 1)
  assert.equal(s2r1.record.round, 1)
  assert.equal(s2r1.record.plannedStartMs, 60000)
  assert.equal(s2r1.record.netMs, 50000)
  assert.equal(s2r1.record.status, RECORD_STATUS.COMPLETED)
})

test('P0-06: unlimited grace (null) preserves carryover across zero-rest boundary and supports undo/skip', () => {
  let cfg = Config.createDefaultConfig()
  cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 1, staggerMs: 0 })
  cfg = Config.updateSet(cfg, 0, { periodMs: 60000, repetitions: 1, restMs: 0 })
  cfg = Config.addSet(cfg, 0)
  cfg = Config.updateSet(cfg, 1, { periodMs: 60000, repetitions: 2, restMs: 0 })
  cfg.countdownSec = 0
  cfg.graceMs = null

  const s = Engine.createDrillSession({ id: 'carry-null', owner: OWNER, config: cfg, wallNow: WALL })
  Engine.advanceClock(s, sample(0))
  Engine.advanceClock(s, sample(80000))
  const late = Engine.recordTouch(s, sample(80000))
  assert.equal(late.record.setIndex, 0)
  assert.equal(late.record.netMs, 80000)
  assert.equal(late.record.overtimeMs, 20000)

  // Undo restores Set 1 carryover attempt cleanly.
  const undone = Engine.undoLastRecord(s, 80500, WALL + 80500)
  assert.equal(undone.ok, true)
  assert.equal(Engine.hasOpenAttempt(s.state, 0, 1, 1, 1), true)

  // Skip skips Set 1 carryover first, leaving Set 2 R1 intact.
  const skipped = Engine.skipCandidate(s, 81000, WALL + 81000)
  assert.equal(skipped.ok, true)
  assert.equal(skipped.record.setIndex, 0)
  assert.equal(skipped.record.status, RECORD_STATUS.SKIPPED)
  assert.equal(s.state.lanes[0].nextRoundBySlot[0], 1)
})

test('P1-01: independent mode manual advanceToNextSet advances ONLY the requested focus lane', () => {
  let cfg = Config.createDefaultConfig()
  cfg = Config.addLane(cfg, 1)
  cfg = Config.addSet(cfg, 0)
  cfg.countdownSec = 0
  cfg.setSyncMode = 'independent'
  const s = Engine.createDrillSession({ id: 'indep-manual', owner: OWNER, config: cfg, wallNow: WALL })
  Engine.advanceClock(s, sample(10000))
  Engine.setFocusLane(s, 2)
  const res = Engine.advanceToNextSet(s, 10000, WALL + 10000, { laneNo: 2 })
  assert.equal(res.ok, true)
  assert.equal(s.state.lanes[0].setIndex, 0, 'lane 1 must stay in set 1')
  assert.equal(s.state.lanes[1].setIndex, 1, 'lane 2 must advance to set 2')
})

test('P1-03: infinite repetitions + unlimited grace produces >250 MISSED rounds without 200-item truncation', () => {
  let cfg = Config.createDefaultConfig()
  cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 1, staggerMs: 0 })
  cfg = Config.updateSet(cfg, 0, { periodMs: 10000, repetitions: null, restMs: 0 })
  cfg.countdownSec = 0
  cfg.graceMs = null

  const s = Engine.createDrillSession({ id: 'inf-missed', owner: OWNER, config: cfg, wallNow: WALL })
  Engine.advanceClock(s, sample(0))
  // Touch at 251 * 10000 + 5000 = 2515000ms -> R1 LATE, R2..R251 (250 fully passed rounds) MISSED, nextRound = 252!
  const touchMs = 2515000
  const res = Engine.recordTouch(s, sample(touchMs))
  assert.equal(res.ok, true)
  assert.equal(res.record.round, 1)
  assert.equal(res.missedRecords.length, 250)
  assert.equal(res.missedRecords[0].round, 2)
  assert.equal(res.missedRecords[249].round, 251)
  assert.equal(s.state.lanes[0].nextRoundBySlot[0], 252)
})

test('P1-08: advanceClock catches up across multiple set boundaries and marks old cues stale (>250ms)', () => {
  let cfg = Config.createDefaultConfig()
  cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 1, staggerMs: 0 })
  cfg = Config.updateSet(cfg, 0, { periodMs: 10000, repetitions: 1, restMs: 0 })
  cfg = Config.addSet(cfg, 0)
  cfg = Config.updateSet(cfg, 1, { periodMs: 10000, repetitions: 1, restMs: 0 })
  cfg = Config.addSet(cfg, 0)
  cfg = Config.updateSet(cfg, 2, { periodMs: 10000, repetitions: 2, restMs: 0 })
  cfg.countdownSec = 0
  cfg.graceMs = 5000

  const s = Engine.createDrillSession({ id: 'catchup-multi', owner: OWNER, config: cfg, wallNow: WALL })
  Engine.advanceClock(s, sample(0))
  const res = Engine.advanceClock(s, sample(25050))
  assert.equal(s.state.lanes[0].setIndex, 2)
  assert.equal(s.state.activeMs, 25050)
  assert.ok(res.dueCues.some(c => c.atMs === 10000 && c.stale === true))
  assert.ok(res.dueCues.some(c => c.atMs === 20000 && c.stale === true))
})

test('UI-6: custom millisecond period (87550ms) and unbounded distance (5000m / 15000m) schedule accurately', () => {
  const p = Config.parsePeriodInputs('01', '27', '550')
  assert.equal(p.ok, true)
  assert.equal(p.periodMs, 87550)
  assert.deepEqual(Config.splitPeriodMs(87550), { minutes: 1, seconds: 27, millis: 550 })
  assert.equal(Config.parsePeriodInputs('00', '04', '999').ok, false)
  assert.equal(SendOff.formatPeriodPrecise(87550), '01:27.550')
  assert.equal(SendOff.formatPeriodShort(87550), '01:27.550')

  let cfg = Config.createDefaultConfig()
  cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 1, staggerMs: 0 })
  cfg = Config.updateSet(cfg, 0, { periodMs: 87550, distanceMeters: 5000, repetitions: 2, restMs: 0 })
  cfg.countdownSec = 0
  assert.equal(Config.validateDrillConfig(cfg).ok, true)
  const bigDist = Config.updateSet(cfg, 0, { distanceMeters: 15000 })
  assert.equal(Config.validateDrillConfig(bigDist).ok, true)

  const s = Engine.createDrillSession({ id: 'ms-period', owner: OWNER, config: cfg, wallNow: WALL })
  Engine.advanceClock(s, sample(0))
  const r1 = Engine.recordTouch(s, sample(85000))
  assert.equal(r1.record.netMs, 85000)
  assert.equal(r1.record.periodMs, 87550)
  assert.equal(r1.record.status, RECORD_STATUS.COMPLETED)
  const r2 = Engine.recordTouch(s, sample(87550 + 86000))
  assert.equal(r2.record.plannedStartMs, 87550)
  assert.equal(r2.record.netMs, 86000)
})

test('10 swimmers x 5s stagger x 30s ultra-wide overlap records all waves with exact personal net times', () => {
  let cfg = Config.createDefaultConfig()
  cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 10, staggerMs: 5000 })
  cfg = Config.updateSet(cfg, 0, { periodMs: 30000, repetitions: 2, restMs: 0 })
  cfg.countdownSec = 0
  cfg.graceMs = 10000
  const s = Engine.createDrillSession({ id: 'overlap-10x5x30', owner: OWNER, config: cfg, wallNow: WALL })
  Engine.advanceClock(s, sample(0))
  // At t=46000, swimmer 1..10 have ALL departed (swimmer 10 started at 45000) and swimmer 1 is in R2 (started 30000)!
  const results = []
  for (let slot = 1; slot <= 10; slot++) {
    const start = (slot - 1) * 5000
    const touchMs = start + 26000
    const r = Engine.recordTouch(s, sample(touchMs), { slotNo: slot })
    assert.equal(r.ok, true)
    assert.equal(r.record.plannedStartMs, start)
    assert.equal(r.record.netMs, 26000)
    results.push(r.record.slotNo)
  }
  assert.deepEqual(results, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
})

// --- v2.0.16 Round-2 High-Risk Counterexample Tests (P0-06, P1-05) ---

const Store = require('../../miniprogram/training-assistant/storage/drill-store')

test('P0-06: 2x5s zero-rest cross-set preserves BOTH G1R1 & G1R2 (including store reload) and 16s touch attributes to G1R2 (11s/+6s)', () => {
  let cfg = Config.createDefaultConfig()
  cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 1, staggerMs: 0 })
  cfg = Config.updateSet(cfg, 0, { periodMs: 5000, repetitions: 2, restMs: 0 })
  cfg = Config.addSet(cfg, 0)
  cfg = Config.updateSet(cfg, 1, { periodMs: 60000, repetitions: 1, restMs: 0 })
  cfg.countdownSec = 0
  cfg.graceMs = 10000

  const s = Engine.createDrillSession({ id: 'multi-carry-2x5', owner: OWNER, config: cfg, wallNow: WALL })
  Engine.advanceClock(s, sample(0))
  // Transition at 10000: G1R1 (start 0, grace 15000), G1R2 (start 5000, grace 20000), G2R1 (start 10000).
  Engine.advanceClock(s, sample(10000))
  assert.equal(s.state.lanes[0].setIndex, 1)
  assert.equal(Engine.countOpenAttempts(s.state, { setIndex: 0 }), 2)
  assert.equal(Engine.hasOpenAttempt(s.state, 0, 1, 1, 1), true)
  assert.equal(Engine.hasOpenAttempt(s.state, 0, 1, 1, 2), true)
  assert.equal(Engine.hasOpenAttempt(s.state, 1, 1, 1, 1), true)
  // P1-F: consecutive G1R1..G1R2 are compressed into a single compact range!
  assert.equal(s.state.openAttempts.filter(r => r.setIndex === 0).length, 1)

  // Persist & reload through drill-store verifying multi-round carryover survives cold reload intact.
  const mem = new Map()
  const storage = {
    getStorageSync: k => mem.get(k) ?? '',
    getStorageInfoSync: () => ({ keys: Array.from(mem.keys()) }),
    setStorageSync: (k, v) => mem.set(k, v),
    removeStorageSync: k => mem.delete(k)
  }
  const writer = Store.openDrillStore(storage, OWNER)
  assert.equal(writer.begin(s).ok, true)
  writer.close()

  const reader = Store.openDrillStore(storage, OWNER)
  const reloaded = reader.session
  assert.equal(Engine.countOpenAttempts(reloaded.state, { setIndex: 0 }), 2)

  // At 15050, G1R1 expires to UNRECORDED; G1R2 (grace 20000) and G2R1 remain open!
  Engine.advanceClock(reloaded, sample(15050))
  assert.equal(reloaded.records.filter(r => r.setIndex === 0 && r.round === 1 && r.status === RECORD_STATUS.UNRECORDED).length, 1)
  assert.equal(Engine.hasOpenAttempt(reloaded.state, 0, 1, 1, 2), true)

  // At 16000, touch attributes accurately to G1R2 (start 5000 -> net 11000ms, overtime 6000ms, LATE).
  const touch = Engine.recordTouch(reloaded, sample(16000))
  assert.equal(touch.ok, true)
  assert.equal(touch.record.setIndex, 0)
  assert.equal(touch.record.setNo, 1)
  assert.equal(touch.record.round, 2)
  assert.equal(touch.record.plannedStartMs, 5000)
  assert.equal(touch.record.netMs, 11000)
  assert.equal(touch.record.overtimeMs, 6000)
  assert.equal(touch.record.status, RECORD_STATUS.LATE)
  // G2R1 stays untouched in openAttempts and nextRoundBySlot stays 1.
  assert.equal(Engine.hasOpenAttempt(reloaded.state, 1, 1, 1, 1), true)
  assert.equal(reloaded.state.lanes[0].nextRoundBySlot[0], 1)
  reader.close()
})

test('P0-06: unlimited-grace carryover skip on G1R1 preserves G1R2 and undo restores linked state cleanly', () => {
  let cfg = Config.createDefaultConfig()
  cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 1, staggerMs: 0 })
  cfg = Config.updateSet(cfg, 0, { periodMs: 5000, repetitions: 2, restMs: 0 })
  cfg = Config.addSet(cfg, 0)
  cfg = Config.updateSet(cfg, 1, { periodMs: 60000, repetitions: 1, restMs: 0 })
  cfg.countdownSec = 0
  cfg.graceMs = null

  const s = Engine.createDrillSession({ id: 'carry-skip-multi', owner: OWNER, config: cfg, wallNow: WALL })
  Engine.advanceClock(s, sample(0))
  Engine.advanceClock(s, sample(16000))
  assert.equal(Engine.countOpenAttempts(s.state, { setIndex: 0 }), 2)

  // Skip resolves ONLY G1R1, leaving G1R2 and G2R1 intact.
  const sk1 = Engine.skipCandidate(s, 16000, WALL + 16000)
  assert.equal(sk1.ok, true)
  assert.equal(sk1.record.setIndex, 0)
  assert.equal(sk1.record.round, 1)
  assert.equal(sk1.record.status, RECORD_STATUS.SKIPPED)
  assert.equal(Engine.hasOpenAttempt(s.state, 0, 1, 1, 2), true)
  assert.equal(Engine.hasOpenAttempt(s.state, 1, 1, 1, 1), true)

  // Undo restores G1R1 back into openAttempts without losing G1R2.
  const undone = Engine.undoLastRecord(s, 16500, WALL + 16500)
  assert.equal(undone.ok, true)
  assert.equal(Engine.hasOpenAttempt(s.state, 0, 1, 1, 1), true)
  assert.equal(Engine.hasOpenAttempt(s.state, 0, 1, 1, 2), true)
  assert.equal(Engine.hasOpenAttempt(s.state, 1, 1, 1, 1), true)
})

test('P1-05: collapsing 2 lanes with lane-1 45s override back to 1 lane merges override, clears laneOverrides, and 120s edit takes effect', () => {
  let cfg = Config.createDefaultConfig()
  cfg = Config.updateSet(cfg, 0, { periodMs: 90000, repetitions: 2, restMs: 0 })
  cfg = Config.addLane(cfg, 1)
  cfg = Config.setLaneOverride(cfg, 0, 1, { periodMs: 45000 })
  assert.equal(Config.resolveLaneSetSpec(cfg, 0, 1).periodMs, 45000)

  // Remove lane 2 -> collapses back to 1 lane, merging 45s into base periodMs and emptying laneOverrides.
  cfg = Config.removeLane(cfg, 2)
  assert.equal(cfg.lanes.length, 1)
  assert.equal(cfg.sets[0].periodMs, 45000)
  assert.deepEqual(cfg.sets[0].laneOverrides, {})
  assert.equal(Config.resolveLaneSetSpec(cfg, 0, 1).periodMs, 45000)

  // Editing base periodMs to 120s now takes real effect in scheduling!
  cfg = Config.updateSet(cfg, 0, { periodMs: 120000 })
  assert.equal(Config.resolveLaneSetSpec(cfg, 0, 1).periodMs, 120000)
  cfg.countdownSec = 0
  const s = Engine.createDrillSession({ id: 'collapse-120s', owner: OWNER, config: cfg, wallNow: WALL })
  Engine.advanceClock(s, sample(0))
  const r = Engine.recordTouch(s, sample(115000))
  assert.equal(r.record.periodMs, 120000)
  assert.equal(r.record.status, RECORD_STATUS.COMPLETED)
})

// --- v2.0.16 Round-3 High-Risk Counterexample Tests (P0-C, P1-E, P1-F) ---

test('P0-C: reassignTouchRecord and undoLastRecord strictly reject FINISHED session and never reopen DONE lanes', () => {
  let cfg = Config.createDefaultConfig()
  cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 2, staggerMs: 5000 })
  cfg = Config.addLane(cfg, 1)
  cfg = Config.updateSet(cfg, 0, { periodMs: 20000, repetitions: 1, restMs: 0 })
  cfg.countdownSec = 0
  cfg.graceMs = 10000
  cfg.setSyncMode = 'independent'

  const s = Engine.createDrillSession({ id: 'terminal-freeze', owner: OWNER, config: cfg, wallNow: WALL })
  Engine.advanceClock(s, sample(0))
  const t1 = Engine.recordTouch(s, sample(18000), { laneNo: 1, slotNo: 1 })
  Engine.finishSession(s, { activeMs: 18500, wallNow: WALL + 18500, reason: 'manual' })
  assert.equal(s.state.phase, Engine.DRILL_PHASE.FINISHED)
  const snapRev = s.state.revision
  const snapRecords = s.records.length

  const moved = Engine.reassignTouchRecord(s, {
    recordId: t1.record.id,
    targetLaneNo: 2,
    targetSlotNo: 1,
    activeMs: 19000,
    wallNow: WALL + 19000
  })
  assert.equal(moved.ok, false)
  assert.equal(moved.reason, 'SESSION_FINISHED')
  assert.equal(s.state.phase, Engine.DRILL_PHASE.FINISHED)
  assert.equal(s.state.lanes.every(l => l.lanePhase === 'DONE'), true)
  assert.equal(s.state.revision, snapRev)
  assert.equal(s.records.length, snapRecords)

  const undone = Engine.undoLastRecord(s, 19000, WALL + 19000)
  assert.equal(undone.ok, false)
  assert.equal(undone.reason, 'SESSION_FINISHED')
  assert.equal(s.state.phase, Engine.DRILL_PHASE.FINISHED)
})

test('P1-E: skipCandidate after grace expiry before next tick syncs clock first and marks UNRECORDED instead of SKIPPED', () => {
  let cfg = Config.createDefaultConfig()
  cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 1, staggerMs: 0 })
  cfg = Config.updateSet(cfg, 0, { periodMs: 60000, repetitions: 1, restMs: 0 })
  cfg.countdownSec = 0
  cfg.graceMs = 10000

  const s = Engine.createDrillSession({ id: 'skip-after-grace', owner: OWNER, config: cfg, wallNow: WALL })
  Engine.advanceClock(s, sample(0))
  Engine.advanceClock(s, sample(69980))
  assert.equal(s.state.phase, Engine.DRILL_PHASE.RUNNING)

  // Jump straight past grace (70000ms) into skipCandidate without ticking first!
  const sk = Engine.skipCandidate(s, 70020, WALL + 70020)
  assert.equal(sk.ok, false)
  assert.equal(sk.reason, 'NO_CANDIDATE')
  assert.equal(s.state.phase, Engine.DRILL_PHASE.FINISHED)
  assert.equal(s.records.filter(r => r.status === RECORD_STATUS.SKIPPED).length, 0)
  assert.equal(s.records.filter(r => r.status === RECORD_STATUS.UNRECORDED).length, 1)
  assert.equal(s.state.activeMs, 70020)
})

test('P1-F: extreme 4 lanes x 10 swimmers x 3 sets x 99 reps with graceMs null keeps compact snapshot << 64 KiB and cold-reloads cleanly', () => {
  let cfg = Config.createDefaultConfig()
  cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 10, staggerMs: 5000 })
  cfg = Config.setLaneCount(cfg, 4, 1)
  cfg = Config.updateSet(cfg, 0, { periodMs: 5000, repetitions: 99, restMs: 0 })
  cfg = Config.addSet(cfg, 0)
  cfg = Config.updateSet(cfg, 1, { periodMs: 5000, repetitions: 99, restMs: 0 })
  cfg = Config.addSet(cfg, 0)
  cfg = Config.updateSet(cfg, 2, { periodMs: 5000, repetitions: 99, restMs: 0 })
  cfg.countdownSec = 0
  cfg.graceMs = null

  const s = Engine.createDrillSession({ id: 'compact-4x10x3x99', owner: OWNER, config: cfg, wallNow: WALL })
  const t0 = Date.now()
  Engine.advanceClock(s, sample(0))
  // Cross all 3 sets with zero touches: Set 1 end = 45000 + 99*5000 = 540000; Set 2 end = 1080000.
  Engine.advanceClock(s, sample(540000))
  Engine.advanceClock(s, sample(1080000))
  const schedMs = Date.now() - t0
  assert.ok(schedMs < 500, `compact range scheduling took ${schedMs}ms`)
  assert.equal(s.state.lanes[0].setIndex, 2)
  assert.ok(s.state.openAttempts.length <= 120, `expected <= 120 compact ranges, got ${s.state.openAttempts.length}`)
  // Every swimmer in sets 0 & 1 has all 99 rounds tracked as compact ranges!
  assert.equal(Engine.countOpenAttempts(s.state, { setIndex: 0 }), 4 * 10 * 99)
  assert.equal(Engine.countOpenAttempts(s.state, { setIndex: 1 }), 4 * 10 * 99)

  const mem = new Map()
  const storage = {
    getStorageSync: k => mem.get(k) ?? '',
    getStorageInfoSync: () => ({ keys: Array.from(mem.keys()) }),
    setStorageSync: (k, v) => mem.set(k, v),
    removeStorageSync: k => mem.delete(k)
  }
  const writer = Store.openDrillStore(storage, OWNER)
  assert.equal(writer.begin(s).ok, true)
  const rawSnap = mem.get(writer.prefix + 'a')
  const snapBytes = Buffer.byteLength(rawSnap, 'utf8')
  assert.ok(snapBytes < 64 * 1024, `expected snapshot << 64 KiB, got ${snapBytes} bytes`)
  assert.ok(snapBytes < 32 * 1024, `expected compact snapshot < 32 KiB, got ${snapBytes} bytes`)
  writer.close()

  const reader = Store.openDrillStore(storage, OWNER)
  const reloaded = reader.session
  assert.equal(Engine.countOpenAttempts(reloaded.state, { setIndex: 0 }), 4 * 10 * 99)
  // Recording a touch splits/trims only the single head round (Set 1 R1) without expanding ranges.
  const touch = Engine.recordTouch(reloaded, sample(1080500), { laneNo: 1, slotNo: 1 })
  assert.equal(touch.ok, true)
  assert.equal(touch.record.setIndex, 0)
  assert.equal(touch.record.round, 1)
  assert.equal(touch.missedRecords.length, 98, 'late touch past Set 1 end marks R2..R99 MISSED')
  assert.equal(Engine.hasOpenAttempt(reloaded.state, 0, 1, 1, 1), false)
  assert.equal(Engine.hasOpenAttempt(reloaded.state, 0, 1, 1, 2), false)
  // Swimmer 2 in Set 1 and swimmer 1 in Set 2 remain completely untouched as compact ranges.
  assert.equal(Engine.countOpenAttempts(reloaded.state, { setIndex: 0, laneNo: 1, slotNo: 2 }), 99)
  assert.equal(Engine.countOpenAttempts(reloaded.state, { setIndex: 1, laneNo: 1, slotNo: 1 }), 99)
  reader.close()
})

test('R4-14: single swimmer 3x5s unlimited grace continues R2 on 6s touch and undo after 10s R1 LATE + R2 MISSED restores all 3 rounds', () => {
  let cfg = Config.createDefaultConfig()
  cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 1, staggerMs: 0 })
  cfg = Config.updateSet(cfg, 0, { periodMs: 5000, repetitions: 3, restMs: 0 })
  cfg.countdownSec = 0
  cfg.graceMs = null

  const s = Engine.createDrillSession({ id: 'r4-14-no-hole', owner: OWNER, config: cfg, wallNow: WALL })
  Engine.advanceClock(s, sample(0))
  const cont = Engine.recordTouch(s, sample(6000))
  assert.equal(cont.ok, true)
  assert.equal(cont.record.status, RECORD_STATUS.LATE)
  assert.equal(cont.record.round, 1)
  assert.equal(cont.missedRecords.length, 0)
  assert.equal(s.state.lanes[0].nextRoundBySlot[0], 2)
  assert.equal(Engine.undoLastRecord(s, 6500, WALL + 6500).ok, true)

  const late = Engine.recordTouch(s, sample(10000))
  assert.equal(late.ok, true)
  assert.equal(late.record.status, RECORD_STATUS.LATE)
  assert.equal(late.record.round, 1)
  assert.equal(late.missedRecords.length, 1)
  assert.equal(late.missedRecords[0].round, 2)

  Engine.advanceClock(s, sample(10000))
  assert.equal(Engine.hasOpenAttempt(s.state, 0, 1, 1, 3), true)

  const undo = Engine.undoLastRecord(s, 11000, WALL + 11000)
  assert.equal(undo.ok, true)
  assert.equal(Engine.hasOpenAttempt(s.state, 0, 1, 1, 1), true)
  assert.equal(Engine.hasOpenAttempt(s.state, 0, 1, 1, 2), true)
  assert.equal(Engine.hasOpenAttempt(s.state, 0, 1, 1, 3), true)
  assert.equal(s.state.openAttempts.length, 1, 'R1..R3 must coalesce back into a single compact range')

  Engine.pauseSession(s, { activeMs: 12000, wallNow: WALL + 12000, reason: 'manual' })
  Engine.finishSession(s, { wallNow: WALL + 12000, reason: 'manual' })
  const active = s.records.filter(r => r.status !== RECORD_STATUS.REVOKED)
  assert.deepEqual(active.map(r => r.round).sort((a, b) => a - b), [1, 2, 3])
  assert.ok(active.every(r => r.status === RECORD_STATUS.UNRECORDED))
})

test('R4-15: holding G1R1 past G1R2 grace expiry revokes auto UNRECORDED before overlap MISSED (unique active record invariant)', () => {
  let cfg = Config.createDefaultConfig()
  cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 1, staggerMs: 0 })
  cfg = Config.updateSet(cfg, 0, { periodMs: 5000, repetitions: 2, restMs: 0 })
  cfg = Config.addSet(cfg, 0)
  cfg = Config.updateSet(cfg, 1, { periodMs: 60000, repetitions: 1, restMs: 0 })
  cfg.countdownSec = 0
  cfg.graceMs = 10000

  const s = Engine.createDrillSession({ id: 'r4-15-unique-active', owner: OWNER, config: cfg, wallNow: WALL })
  Engine.advanceClock(s, sample(14950))
  const locked = Engine.selectTouchTarget(s, 14950)
  assert.ok(locked)
  assert.equal(locked.setIndex, 0)
  assert.equal(locked.round, 1)

  // At 20050ms while G1R1 is protected, G1R2 (grace end 20000ms) auto-expires to UNRECORDED.
  Engine.advanceClock(s, sample(20050), { protectedAttemptKey: locked.key })
  const preActiveR2 = s.records.filter(r => r.setIndex === 0 && r.round === 2 && r.status !== RECORD_STATUS.REVOKED)
  assert.equal(preActiveR2.length, 1)
  assert.equal(preActiveR2[0].status, RECORD_STATUS.UNRECORDED)

  // Release at 20100ms committing G1R1 at sampleMs=14950 (overlaps G1R2).
  const res = Engine.recordTouch(s, sample(14950), { nowMs: 20100, wallNow: WALL + 20100, lockedTarget: locked })
  assert.equal(res.ok, true)
  assert.equal(res.record.setIndex, 0)
  assert.equal(res.record.round, 1)
  assert.equal(res.record.status, RECORD_STATUS.LATE)

  // Verify G1R2 has EXACTLY ONE active (non-REVOKED) record, and global uniqueness invariant holds.
  const active = s.records.filter(r => r.status !== RECORD_STATUS.REVOKED)
  const r2Active = active.filter(r => r.setIndex === 0 && r.laneNo === 1 && r.slotNo === 1 && r.round === 2)
  assert.equal(r2Active.length, 1, 'G1R2 must NOT have both UNRECORDED and MISSED active')
  assert.equal(r2Active[0].status, RECORD_STATUS.MISSED)
  const seenKeys = new Set()
  for (const r of active) {
    const k = `${r.setIndex}:${r.laneNo}:${r.slotNo}:${r.round}`
    assert.equal(seenKeys.has(k), false, `duplicate active record found for ${k}`)
    seenKeys.add(k)
  }
})

test('P1-F extended: 4x10x3x99 (graceMs null) finishes, archives all 11880 records, and cold-reloads readHistory cleanly', () => {
  let cfg = Config.createDefaultConfig()
  cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 10, staggerMs: 5000 })
  cfg = Config.setLaneCount(cfg, 4, 1)
  cfg = Config.updateSet(cfg, 0, { periodMs: 5000, repetitions: 99, restMs: 0 })
  cfg = Config.addSet(cfg, 0)
  cfg = Config.updateSet(cfg, 1, { periodMs: 5000, repetitions: 99, restMs: 0 })
  cfg = Config.addSet(cfg, 0)
  cfg = Config.updateSet(cfg, 2, { periodMs: 5000, repetitions: 99, restMs: 0 })
  cfg.countdownSec = 0
  cfg.graceMs = null

  const s = Engine.createDrillSession({ id: 'compact-4x10x3x99-full', owner: OWNER, config: cfg, wallNow: WALL })
  Engine.advanceClock(s, sample(0))
  Engine.advanceClock(s, sample(540000))
  Engine.advanceClock(s, sample(1080000))
  Engine.advanceClock(s, sample(1620000))
  assert.equal(s.state.lanes[0].setIndex, 2)

  const mem = new Map()
  const storage = {
    getStorageSync: k => mem.get(k) ?? '',
    getStorageInfoSync: () => ({ keys: Array.from(mem.keys()) }),
    setStorageSync: (k, v) => mem.set(k, v),
    removeStorageSync: k => mem.delete(k)
  }
  const writer = Store.openDrillStore(storage, OWNER)
  assert.equal(writer.begin(s).ok, true)
  const runSnapBytes = Buffer.byteLength(mem.get(writer.prefix + 'a'), 'utf8')
  assert.ok(runSnapBytes < 32 * 1024, `expected running snapshot << 64 KiB, got ${runSnapBytes} bytes`)

  assert.equal(Engine.finishSession(s, { activeMs: 1620000, wallNow: WALL + 1620000, reason: 'manual' }).ok, true)
  assert.equal(s.records.length, 4 * 10 * 3 * 99)
  const arch = writer.archive(s)
  assert.equal(arch.ok, true)
  assert.equal(writer.isArchivedConfirmed(s), true)
  writer.close()

  const reader = Store.openDrillStore(storage, OWNER)
  const hist = reader.readHistory('compact-4x10x3x99-full')
  assert.ok(hist)
  assert.equal(hist.records.length, 4 * 10 * 3 * 99)
  assert.equal(hist.state.phase, Engine.DRILL_PHASE.FINISHED)
  reader.close()
})

// --- v2.0.16 Round-6 P1-01 & P1-02 Counterexample Tests ---

test('P1-01: cross-lane rescue of R1 appended after R2 blocks out-of-order undo, keeps R2 unique, and records 126s touch as R3 (6000ms)', () => {
  let cfg = Config.createDefaultConfig()
  cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 1, staggerMs: 0 })
  cfg = Config.addLane(cfg, 1)
  cfg = Config.updateSet(cfg, 0, { periodMs: 60000, repetitions: 3, restMs: 0 })
  cfg.countdownSec = 0
  cfg.graceMs = 10000

  const s = Engine.createDrillSession({ id: 'p1-01-cross-rescue', owner: OWNER, config: cfg, wallNow: WALL })
  Engine.advanceClock(s, sample(0))

  // 50s: mistakenly record Lane 1 R1.
  const wrong = Engine.recordTouch(s, sample(50000), { laneNo: 1, slotNo: 1 })
  assert.equal(wrong.ok, true)
  assert.equal(wrong.record.laneNo, 1)
  assert.equal(wrong.record.round, 1)

  // 70.05s: Lane 2 R1 expires past 10s grace -> UNRECORDED, Lane 2 cursor advances to 2.
  Engine.advanceClock(s, sample(70050))
  assert.equal(s.state.lanes[1].nextRoundBySlot[0], 2)
  assert.equal(s.records.filter(r => r.laneNo === 2 && r.round === 1 && r.status === RECORD_STATUS.UNRECORDED).length, 1)

  // 90s: record Lane 2 R2 (net 30000ms, cursor -> 3).
  const r2 = Engine.recordTouch(s, sample(90000), { laneNo: 2, slotNo: 1 })
  assert.equal(r2.ok, true)
  assert.equal(r2.record.round, 2)
  assert.equal(r2.record.netMs, 30000)
  assert.equal(s.state.lanes[1].nextRoundBySlot[0], 3)

  // 91s: cross-lane reassign Lane 1's 50s record to Lane 2 R1 (appended AFTER R2 in records array!).
  const reassigned = Engine.reassignTouchRecord(s, {
    recordId: wrong.record.id,
    targetLaneNo: 2,
    targetSlotNo: 1,
    activeMs: 91000,
    wallNow: WALL + 91000
  })
  assert.equal(reassigned.ok, true)
  assert.equal(reassigned.rescued, true)
  assert.equal(reassigned.record.laneNo, 2)
  assert.equal(reassigned.record.round, 1)
  assert.equal(reassigned.record.netMs, 50000)
  assert.equal(s.state.lanes[1].nextRoundBySlot[0], 3)
  assert.ok(s.records.indexOf(reassigned.record) > s.records.indexOf(r2.record), 'rescued R1 sits after R2 in array')

  // 92s: attempting to undo Lane 2 R1 MUST detect existing active R2 at index < i and MUST NOT revoke R2!
  const undo = Engine.undoLastRecord(s, 92000, WALL + 92000, { laneNo: 2 })
  assert.equal(undo.ok, false)
  assert.equal(undo.reason, 'UNDO_BLOCKED')
  assert.equal(s.state.lanes[1].nextRoundBySlot[0], 3)
  const r2AfterUndo = s.records.filter(r => r.laneNo === 2 && r.round === 2 && r.status !== RECORD_STATUS.REVOKED)
  assert.equal(r2AfterUndo.length, 1)
  assert.equal(r2AfterUndo[0].netMs, 30000)

  // 120s: R3 departs; 126s: touch records accurately as R3 (net 6000ms).
  Engine.advanceClock(s, sample(120000))
  const r3 = Engine.recordTouch(s, sample(126000), { laneNo: 2, slotNo: 1 })
  assert.equal(r3.ok, true)
  assert.equal(r3.record.laneNo, 2)
  assert.equal(r3.record.round, 3)
  assert.equal(r3.record.netMs, 6000)
  assert.equal(r3.record.status, RECORD_STATUS.COMPLETED)

  // Verify global unique active record invariant per (setIndex, laneNo, slotNo, round).
  const active = s.records.filter(r => r.status !== RECORD_STATUS.REVOKED)
  const seen = new Set()
  for (const r of active) {
    const k = `${r.setIndex}:${r.laneNo}:${r.slotNo}:${r.round}`
    assert.equal(seen.has(k), false, `duplicate active record for ${k}`)
    seen.add(k)
  }
})

test('P1-01: cursor rewind behind existing active R2 auto-advances past R2 without openAttempt pollution, and direct recordTouch blocks duplicate active records', () => {
  let cfg = Config.createDefaultConfig()
  cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 1, staggerMs: 0 })
  cfg = Config.updateSet(cfg, 0, { periodMs: 60000, repetitions: 3, restMs: 0 })
  cfg.countdownSec = 0
  cfg.graceMs = 10000

  const s = Engine.createDrillSession({ id: 'p1-01-dup-guard', owner: OWNER, config: cfg, wallNow: WALL })
  Engine.advanceClock(s, sample(0))
  const r1 = Engine.recordTouch(s, sample(40000))
  const r2 = Engine.recordTouch(s, sample(90000))
  assert.equal(r1.ok, true)
  assert.equal(r2.ok, true)
  assert.equal(s.state.lanes[0].nextRoundBySlot[0], 3)

  // Force a stale rewound cursor pointing at already-recorded R2 and call unlocked recordTouch at 126s.
  s.state.lanes[0].nextRoundBySlot[0] = 2
  Engine.advanceClock(s, sample(120000))
  assert.equal(s.state.lanes[0].nextRoundBySlot[0], 3, 'cursor must skip already-recorded R2')
  assert.equal(Engine.hasOpenAttempt(s.state, 0, 1, 1, 2), false, 'R2 must never re-enter openAttempts')

  // Direct unlocked recordTouch at 126s records R3 (6000ms) and keeps R2 unique.
  const r3 = Engine.recordTouch(s, sample(126000))
  assert.equal(r3.ok, true)
  assert.equal(r3.record.round, 3)
  assert.equal(r3.record.netMs, 6000)

  // Locked recordTouch targeting already-recorded R2 MUST reject without creating a duplicate.
  const lockedDup = Engine.recordTouch(s, sample(90500), {
    nowMs: 126500,
    lockedTarget: {
      key: `${s.state.id}:${cfg.sets[0].setId}:L1:S1:R2`,
      sessionId: s.state.id,
      setIndex: 0,
      laneNo: 1,
      slotNo: 1,
      round: 2
    }
  })
  assert.equal(lockedDup.ok, false)
  const r2Active = s.records.filter(r => r.round === 2 && r.status !== RECORD_STATUS.REVOKED)
  assert.equal(r2Active.length, 1)
  assert.equal(r2Active[0].netMs, 30000)

  // Unlocked recordTouch with injected stale cursor still skips active R2 and returns NO_CANDIDATE once set is done.
  s.state.lanes[0].nextRoundBySlot[0] = 2
  const dupUnlocked = Engine.recordTouch(s, sample(90500), { nowMs: 126600 })
  assert.equal(dupUnlocked.ok, false)
  assert.equal(s.records.filter(r => r.round === 2 && r.status !== RECORD_STATUS.REVOKED).length, 1)
})

test('P1-02: undoLastRecord and reassignTouchRecord triggering FINISHED sync activeMs, frozenActiveMs, and cueCursorMs', () => {
  const makeTwoSwimmer = id => {
    let cfg = Config.createDefaultConfig()
    cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 2, staggerMs: 5000 })
    cfg = Config.updateSet(cfg, 0, { periodMs: 10000, repetitions: 1, restMs: 0 })
    cfg.countdownSec = 0
    cfg.graceMs = 10000
    return Engine.createDrillSession({ id, owner: OWNER, config: cfg, wallNow: WALL })
  }

  const mem1 = new Map()
  const storage1 = {
    getStorageSync: k => mem1.get(k) ?? '',
    getStorageInfoSync: () => ({ keys: Array.from(mem1.keys()) }),
    setStorageSync: (k, v) => mem1.set(k, v),
    removeStorageSync: k => mem1.delete(k)
  }
  const s1 = makeTwoSwimmer('p1-02-reassign')
  const w1 = Store.openDrillStore(storage1, OWNER)
  assert.equal(w1.begin(s1).ok, true)
  Engine.advanceClock(s1, sample(15000))
  const t1 = Engine.recordTouch(s1, sample(15000))
  const moved = Engine.reassignTouchRecord(s1, {
    recordId: t1.record.id,
    targetLaneNo: 1,
    targetSlotNo: 2,
    activeMs: 20050,
    wallNow: WALL + 20050
  })
  assert.equal(moved.ok, true)
  assert.equal(s1.state.phase, Engine.DRILL_PHASE.FINISHED)
  assert.equal(s1.state.activeMs, 20050)
  assert.equal(s1.state.frozenActiveMs, 20050)
  assert.equal(s1.state.cueCursorMs, 20050)
  assert.equal(w1.archive(s1).ok, true)
  w1.close()
  const r1 = Store.openDrillStore(storage1, OWNER)
  const arch1 = r1.readHistory('p1-02-reassign')
  const meta1 = r1.listHistory().find(item => item.id === 'p1-02-reassign')
  assert.equal(arch1.state.activeMs, 20050)
  assert.equal(arch1.state.frozenActiveMs, 20050)
  assert.equal(arch1.state.cueCursorMs, 20050)
  assert.equal(meta1.totalActiveMs, 20050)
  r1.close()

  const mem2 = new Map()
  const storage2 = {
    getStorageSync: k => mem2.get(k) ?? '',
    getStorageInfoSync: () => ({ keys: Array.from(mem2.keys()) }),
    setStorageSync: (k, v) => mem2.set(k, v),
    removeStorageSync: k => mem2.delete(k)
  }
  const s2 = makeTwoSwimmer('p1-02-undo')
  const w2 = Store.openDrillStore(storage2, OWNER)
  assert.equal(w2.begin(s2).ok, true)
  Engine.advanceClock(s2, sample(8000))
  Engine.recordTouch(s2, sample(8000))
  const undone = Engine.undoLastRecord(s2, 25050, WALL + 25050)
  assert.equal(undone.ok, true)
  assert.equal(s2.state.phase, Engine.DRILL_PHASE.FINISHED)
  assert.equal(s2.state.activeMs, 25050)
  assert.equal(s2.state.frozenActiveMs, 25050)
  assert.equal(s2.state.cueCursorMs, 25050)
  assert.equal(w2.archive(s2).ok, true)
  w2.close()
  const r2 = Store.openDrillStore(storage2, OWNER)
  const arch2 = r2.readHistory('p1-02-undo')
  const meta2 = r2.listHistory().find(item => item.id === 'p1-02-undo')
  assert.equal(arch2.state.activeMs, 25050)
  assert.equal(arch2.state.frozenActiveMs, 25050)
  assert.equal(arch2.state.cueCursorMs, 25050)
  assert.equal(meta2.totalActiveMs, 25050)
  r2.close()
})

// --- v2.0.16 Round-7 Final Closure Counterexample Tests ---

test('P1-01 (3-lane all_lanes): blocked latest manual record rejects undo immediately without revoking Lane 3 55s record', () => {
  let cfg = Config.createDefaultConfig()
  cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 1, staggerMs: 0 })
  cfg = Config.addLane(cfg, 1)
  cfg = Config.addLane(cfg, 1)
  cfg = Config.updateSet(cfg, 0, { periodMs: 60000, repetitions: 3, restMs: 0 })
  cfg.countdownSec = 0
  cfg.graceMs = 10000
  cfg.touchScope = 'all_lanes'

  const s = Engine.createDrillSession({ id: 'p1-01-3lane-all', owner: OWNER, config: cfg, wallNow: WALL })
  Engine.advanceClock(s, sample(0))

  // 50s: Lane 1 wrong R1; 55s: Lane 3 normal R1.
  const wrongL1 = Engine.recordTouch(s, sample(50000), { laneNo: 1, slotNo: 1 })
  const goodL3 = Engine.recordTouch(s, sample(55000), { laneNo: 3, slotNo: 1 })
  assert.equal(wrongL1.ok, true)
  assert.equal(goodL3.ok, true)

  // 70.05s: Lane 2 R1 expires past 10s grace -> UNRECORDED.
  Engine.advanceClock(s, sample(70050))
  assert.equal(s.records.filter(r => r.laneNo === 2 && r.round === 1 && r.status === RECORD_STATUS.UNRECORDED).length, 1)

  // 90s: Lane 2 records R2 (30000ms).
  const l2r2 = Engine.recordTouch(s, sample(90000), { laneNo: 2, slotNo: 1 })
  assert.equal(l2r2.ok, true)
  assert.equal(l2r2.record.round, 2)
  assert.equal(l2r2.record.netMs, 30000)

  // 91s: Reassign Lane 1 50s record to Lane 2 R1 (appended at tail after Lane 3 55s and Lane 2 R2).
  const reassigned = Engine.reassignTouchRecord(s, {
    recordId: wrongL1.record.id,
    targetLaneNo: 2,
    targetSlotNo: 1,
    activeMs: 91000,
    wallNow: WALL + 91000
  })
  assert.equal(reassigned.ok, true)
  assert.equal(reassigned.record.laneNo, 2)
  assert.equal(reassigned.record.round, 1)

  // Switch explicitly to all_lanes and snapshot the entire session state + records before undo at 92s.
  Engine.setTouchScope(s, 'all_lanes')
  const beforeUndo = structuredClone({ state: s.state, records: s.records })

  const undo = Engine.undoLastRecord(s, 92000, WALL + 92000, { laneNo: null })
  assert.equal(undo.ok, false)
  assert.equal(undo.reason, 'UNDO_BLOCKED')

  // Entire session state (including Lane 3's 55s record, nextRoundBySlot, revision, lastWall, openAttempts) must be 100% unchanged!
  assert.deepEqual({ state: s.state, records: s.records }, beforeUndo)
  const l3Active = s.records.filter(r => r.laneNo === 3 && r.round === 1 && r.status === RECORD_STATUS.COMPLETED)
  assert.equal(l3Active.length, 1)
  assert.equal(l3Active[0].netMs, 55000)
})

test('P1-01 rollback integrity: invalid reassignTouchRecord leaves entire session state and records deeply identical', () => {
  let cfg = Config.createDefaultConfig()
  cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 2, staggerMs: 5000 })
  cfg = Config.addLane(cfg, 1)
  cfg = Config.updateSet(cfg, 0, { periodMs: 60000, repetitions: 3, restMs: 0 })
  cfg.countdownSec = 0
  cfg.graceMs = 10000

  const s = Engine.createDrillSession({ id: 'reassign-rollback-deep', owner: OWNER, config: cfg, wallNow: WALL })
  Engine.advanceClock(s, sample(0))

  // 1. SAMPLE_BEFORE_TARGET_START: Lane 1 Slot 1 touches at 3000ms (< Slot 2 stagger start 5000ms).
  const early = Engine.recordTouch(s, sample(3000), { laneNo: 1, slotNo: 1 })
  assert.equal(early.ok, true)
  const snap1 = structuredClone({ state: s.state, records: s.records })
  const failBefore = Engine.reassignTouchRecord(s, {
    recordId: early.record.id,
    targetLaneNo: 1,
    targetSlotNo: 2,
    activeMs: 4000,
    wallNow: WALL + 4000
  })
  assert.equal(failBefore.ok, false)
  assert.equal(failBefore.reason, 'SAMPLE_BEFORE_TARGET_START')
  assert.deepEqual({ state: s.state, records: s.records }, snap1)

  // 2. RECORD_NOT_FOUND when minMutableIndex exceeds source record index (filtered out by findLatestReassignableRecord).
  const snap2 = structuredClone({ state: s.state, records: s.records })
  const failNotFound = Engine.reassignTouchRecord(s, {
    recordId: early.record.id,
    targetLaneNo: 2,
    targetSlotNo: 1,
    activeMs: 4500,
    wallNow: WALL + 4500,
    minMutableIndex: s.records.length
  })
  assert.equal(failNotFound.ok, false)
  assert.equal(failNotFound.reason, 'RECORD_NOT_FOUND')
  assert.deepEqual({ state: s.state, records: s.records }, snap2)

  // 3. ORIGINAL_HAS_LATER_RECORD: Lane 1 Slot 1 records R2 -> reassigning R1 must fail with zero mutation.
  Engine.advanceClock(s, sample(75000))
  const r2 = Engine.recordTouch(s, sample(75000), { laneNo: 1, slotNo: 1 })
  assert.equal(r2.ok, true)
  const snap3 = structuredClone({ state: s.state, records: s.records })
  const failLater = Engine.reassignTouchRecord(s, {
    recordId: early.record.id,
    targetLaneNo: 2,
    targetSlotNo: 1,
    activeMs: 76000,
    wallNow: WALL + 76000
  })
  assert.equal(failLater.ok, false)
  assert.equal(failLater.reason, 'ORIGINAL_HAS_LATER_RECORD')
  assert.deepEqual({ state: s.state, records: s.records }, snap3)

  // 4. TARGET_GRACE_EXPIRED: Lane 2 Slot 1 R1 already expired past grace (70s) and R2 is recorded -> reassigning R2 (sampleMs 75000) fails with zero mutation.
  const destR2 = Engine.recordTouch(s, sample(80000), { laneNo: 2, slotNo: 1 })
  assert.equal(destR2.ok, true)
  assert.equal(destR2.record.round, 2)
  const snap4 = structuredClone({ state: s.state, records: s.records })
  const failGrace = Engine.reassignTouchRecord(s, {
    recordId: r2.record.id,
    targetLaneNo: 2,
    targetSlotNo: 1,
    activeMs: 81000,
    wallNow: WALL + 81000
  })
  assert.equal(failGrace.ok, false)
  assert.equal(failGrace.reason, 'TARGET_GRACE_EXPIRED')
  assert.deepEqual({ state: s.state, records: s.records }, snap4)

  // 5. IMMUTABLE_RECORD: target rescue record (auto_grace_expired UNRECORDED) lies below minMutableIndex -> zero mutation.
  let cfgImm = Config.createDefaultConfig()
  cfgImm = Config.updateLaneSettings(cfgImm, 1, { swimmerCount: 1, staggerMs: 0 })
  cfgImm = Config.addLane(cfgImm, 1)
  cfgImm = Config.addLane(cfgImm, 1)
  cfgImm = Config.updateSet(cfgImm, 0, { periodMs: 60000, repetitions: 3, restMs: 0 })
  cfgImm.countdownSec = 0
  cfgImm.graceMs = 10000
  const sImm = Engine.createDrillSession({ id: 'reassign-rollback-immutable', owner: OWNER, config: cfgImm, wallNow: WALL })
  Engine.advanceClock(sImm, sample(0))
  const immL1 = Engine.recordTouch(sImm, sample(50000), { laneNo: 1, slotNo: 1 }) // records[0]
  assert.equal(immL1.ok, true)
  Engine.advanceClock(sImm, sample(70050)) // Lane 2 R1 expires at records[1] (auto_grace_expired)
  const immL2ExpiredIdx = sImm.records.findIndex(r => r.laneNo === 2 && r.round === 1 && r.status === RECORD_STATUS.UNRECORDED)
  assert.equal(immL2ExpiredIdx, 1)
  const movedToL3 = Engine.reassignTouchRecord(sImm, {
    recordId: immL1.record.id,
    targetLaneNo: 3,
    targetSlotNo: 1,
    activeMs: 71000,
    wallNow: WALL + 71000
  }) // appended after Lane 2 & Lane 3 auto_grace_expired records, keeping sampleMs = 50000
  assert.equal(movedToL3.ok, true)
  const movedIdx = sImm.records.indexOf(movedToL3.record)
  assert.ok(movedIdx > immL2ExpiredIdx)
  const snap5 = structuredClone({ state: sImm.state, records: sImm.records })
  const failImmutable = Engine.reassignTouchRecord(sImm, {
    recordId: movedToL3.record.id,
    targetLaneNo: 2,
    targetSlotNo: 1,
    activeMs: 72000,
    wallNow: WALL + 72000,
    minMutableIndex: movedIdx
  })
  assert.equal(failImmutable.ok, false)
  assert.equal(failImmutable.reason, 'IMMUTABLE_RECORD')
  assert.deepEqual({ state: sImm.state, records: sImm.records }, snap5)

  // 6. TARGET_ROUND_CONFLICT: late reassignment overlaps target swimmer's already-recorded R2 -> zero mutation.
  let cfgConf = Config.createDefaultConfig()
  cfgConf = Config.updateLaneSettings(cfgConf, 1, { swimmerCount: 1, staggerMs: 0 })
  cfgConf = Config.addLane(cfgConf, 1)
  cfgConf = Config.updateSet(cfgConf, 0, { periodMs: 60000, repetitions: 3, restMs: 0 })
  cfgConf.countdownSec = 0
  cfgConf.graceMs = 10000
  const sConf = Engine.createDrillSession({ id: 'reassign-rollback-conflict', owner: OWNER, config: cfgConf, wallNow: WALL })
  Engine.advanceClock(sConf, sample(0))
  const lateL1 = Engine.recordTouch(sConf, sample(65000), { laneNo: 1, slotNo: 1 }) // LATE R1 overlapping R2
  assert.equal(lateL1.ok, true)
  assert.equal(lateL1.record.status, RECORD_STATUS.LATE)
  Engine.advanceClock(sConf, sample(70050)) // Lane 2 R1 expires (auto_grace_expired)
  const l2r2 = Engine.recordTouch(sConf, sample(90000), { laneNo: 2, slotNo: 1 }) // Lane 2 R2 recorded
  assert.equal(l2r2.ok, true)
  assert.equal(l2r2.record.round, 2)
  const snap6 = structuredClone({ state: sConf.state, records: sConf.records })
  const failConflict = Engine.reassignTouchRecord(sConf, {
    recordId: lateL1.record.id,
    targetLaneNo: 2,
    targetSlotNo: 1,
    activeMs: 91000,
    wallNow: WALL + 91000
  })
  assert.equal(failConflict.ok, false)
  assert.equal(failConflict.reason, 'TARGET_ROUND_CONFLICT')
  assert.deepEqual({ state: sConf.state, records: sConf.records }, snap6)
})

// --- Plan A: Late Finish Continues Next Round Regression Tests ---

const Records = require('../../miniprogram/training-assistant/core/drill-records')

test('Plan A: 30s period + 10s grace R1@31.18s continues R2 from 31.18s with deadline anchored at 60s and grace at 70s', () => {
  let cfg = Config.createDefaultConfig()
  cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 1, staggerMs: 0 })
  cfg = Config.updateSet(cfg, 0, { periodMs: 30000, repetitions: 3, restMs: 0 })
  cfg.countdownSec = 0
  cfg.graceMs = 10000

  const make = id => {
    const s = Engine.createDrillSession({ id, owner: OWNER, config: cfg, wallNow: WALL })
    Engine.advanceClock(s, sample(0))
    const r1 = Engine.recordTouch(s, sample(31180))
    assert.equal(r1.ok, true)
    assert.equal(r1.record.status, RECORD_STATUS.LATE)
    assert.equal(r1.record.netMs, 31180)
    assert.equal(r1.record.overtimeMs, 1180)
    assert.equal(r1.missedRecords.length, 0)
    assert.equal(s.state.lanes[0].nextRoundBySlot[0], 2)
    return s
  }

  // Case 1: R2 finishes before 60s at 59500 => net 28320ms, COMPLETED.
  const s1 = make('plan-a-ok')
  const ev = Records.evaluateLaneSwimmers(s1.state.lanes[0], s1.state.config, s1.records, 40000, {
    openAttempts: s1.state.openAttempts,
    sessionId: s1.state.id,
    paceIndex: Records.getSessionPaceIndex(s1)
  })
  assert.equal(ev.rows[0].startMs, 30000)
  assert.equal(ev.rows[0].effectiveStartMs, 31180)
  assert.equal(ev.rows[0].deadlineMs, 60000)
  assert.equal(ev.rows[0].liveNetMs, 40000 - 31180)

  const r2Ok = Engine.recordTouch(s1, sample(59500))
  assert.equal(r2Ok.ok, true)
  assert.equal(r2Ok.record.round, 2)
  assert.equal(r2Ok.record.plannedStartMs, 30000)
  assert.equal(r2Ok.record.netMs, 28320)
  assert.equal(r2Ok.record.overtimeMs, 0)
  assert.equal(r2Ok.record.status, RECORD_STATUS.COMPLETED)

  // Case 2: R2 finishes past 60s inside grace at 61000 => net 29820ms, overtime 1000ms, LATE.
  const s2 = make('plan-a-late')
  const r2Late = Engine.recordTouch(s2, sample(61000))
  assert.equal(r2Late.ok, true)
  assert.equal(r2Late.record.round, 2)
  assert.equal(r2Late.record.plannedStartMs, 30000)
  assert.equal(r2Late.record.netMs, 29820)
  assert.equal(r2Late.record.overtimeMs, 1000)
  assert.equal(r2Late.record.status, RECORD_STATUS.LATE)
})

test('Plan A boundaries: 59.999s continues R2, 60.000s skips R2 -> R3@60s, 65.000s skips R2 and traces linkedToRecordId -> R3@65s', () => {
  const makeUnlimited = id => {
    let cfg = Config.createDefaultConfig()
    cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 1, staggerMs: 0 })
    cfg = Config.updateSet(cfg, 0, { periodMs: 30000, repetitions: 4, restMs: 0 })
    cfg.countdownSec = 0
    cfg.graceMs = null
    const s = Engine.createDrillSession({ id, owner: OWNER, config: cfg, wallNow: WALL })
    Engine.advanceClock(s, sample(0))
    return s
  }

  // 59999ms: strictly below R2 deadline 60000 -> does NOT skip R2.
  const s59 = makeUnlimited('plan-a-59999')
  const r1a = Engine.recordTouch(s59, sample(59999))
  assert.equal(r1a.missedRecords.length, 0)
  assert.equal(s59.state.lanes[0].nextRoundBySlot[0], 2)
  assert.equal(Records.resolveEffectiveStartMs({
    records: s59.records,
    paceIndex: Records.getSessionPaceIndex(s59),
    setIndex: 0,
    laneNo: 1,
    slotNo: 1,
    round: 2,
    plannedStartMs: 30000,
    deadlineMs: 60000
  }), 59999)

  // 60000ms: exact R2 deadline -> skips R2, R3 effectiveStartMs = 60000.
  const s60 = makeUnlimited('plan-a-60000')
  const r1b = Engine.recordTouch(s60, sample(60000))
  assert.deepEqual(r1b.missedRecords.map(r => r.round), [2])
  assert.equal(s60.state.lanes[0].nextRoundBySlot[0], 3)
  assert.equal(Records.resolveEffectiveStartMs({
    records: s60.records,
    paceIndex: Records.getSessionPaceIndex(s60),
    setIndex: 0,
    laneNo: 1,
    slotNo: 1,
    round: 3,
    plannedStartMs: 60000,
    deadlineMs: 90000
  }), 60000)

  // 65000ms: skips R2 with auto_missed_overlap + linkedToRecordId -> R3 traces back to 65000!
  const s65 = makeUnlimited('plan-a-65000')
  const r1c = Engine.recordTouch(s65, sample(65000))
  assert.deepEqual(r1c.missedRecords.map(r => r.round), [2])
  assert.equal(r1c.missedRecords[0].linkedToRecordId, r1c.record.id)
  assert.equal(s65.state.lanes[0].nextRoundBySlot[0], 3)
  assert.equal(Records.resolveEffectiveStartMs({
    records: s65.records,
    paceIndex: Records.getSessionPaceIndex(s65),
    setIndex: 0,
    laneNo: 1,
    slotNo: 1,
    round: 3,
    plannedStartMs: 60000,
    deadlineMs: 90000
  }), 65000)
  // Negative-net guard rejects sampleMs < effectiveStartMs (64999 < 65000).
  assert.equal(Engine.selectTouchTarget(s65, 64999), null)
  assert.equal(Engine.recordTouch(s65, sample(64999)).ok, false)
  // R3 touch at 80000 yields net 15000ms (80000 - 65000).
  const r3 = Engine.recordTouch(s65, sample(80000))
  assert.equal(r3.ok, true)
  assert.equal(r3.record.round, 3)
  assert.equal(r3.record.plannedStartMs, 60000)
  assert.equal(r3.record.netMs, 15000)
  assert.equal(r3.record.status, RECORD_STATUS.COMPLETED)
})

test('Plan A undo rollback, cold store reload parity, and reassign next-round effectiveStartMs-shift TARGET_ROUND_CONFLICT', () => {
  let cfg = Config.createDefaultConfig()
  cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 1, staggerMs: 0 })
  cfg = Config.updateSet(cfg, 0, { periodMs: 30000, repetitions: 4, restMs: 0 })
  cfg.countdownSec = 0
  cfg.graceMs = null

  // 1. Undo rolls back R2 effectiveStartMs to plannedStartMs (30000) + cold store reload parity.
  const s = Engine.createDrillSession({ id: 'plan-a-store', owner: OWNER, config: cfg, wallNow: WALL })
  Engine.advanceClock(s, sample(0))
  Engine.recordTouch(s, sample(31180))
  const mem = new Map()
  const storage = {
    getStorageSync: k => mem.get(k) ?? '',
    getStorageInfoSync: () => ({ keys: Array.from(mem.keys()) }),
    setStorageSync: (k, v) => mem.set(k, v),
    removeStorageSync: k => mem.delete(k)
  }
  const writer = Store.openDrillStore(storage, OWNER)
  assert.equal(writer.begin(s).ok, true)
  writer.close()

  const reader = Store.openDrillStore(storage, OWNER)
  const reloaded = reader.session
  assert.equal(Records.resolveEffectiveStartMs({
    records: reloaded.records,
    paceIndex: Records.getSessionPaceIndex(reloaded),
    setIndex: 0,
    laneNo: 1,
    slotNo: 1,
    round: 2,
    plannedStartMs: 30000,
    deadlineMs: 60000
  }), 31180)
  reader.close()

  // Also verify linked MISSED chain survives cold reload for R3.
  const sChain = Engine.createDrillSession({ id: 'plan-a-chain-store', owner: OWNER, config: cfg, wallNow: WALL })
  Engine.advanceClock(sChain, sample(0))
  Engine.recordTouch(sChain, sample(65000))
  const mem2 = new Map()
  const storage2 = {
    getStorageSync: k => mem2.get(k) ?? '',
    getStorageInfoSync: () => ({ keys: Array.from(mem2.keys()) }),
    setStorageSync: (k, v) => mem2.set(k, v),
    removeStorageSync: k => mem2.delete(k)
  }
  const w2 = Store.openDrillStore(storage2, OWNER)
  assert.equal(w2.begin(sChain).ok, true)
  w2.close()
  const r2 = Store.openDrillStore(storage2, OWNER)
  assert.equal(Records.resolveEffectiveStartMs({
    records: r2.session.records,
    paceIndex: Records.getSessionPaceIndex(r2.session),
    setIndex: 0,
    laneNo: 1,
    slotNo: 1,
    round: 3,
    plannedStartMs: 60000,
    deadlineMs: 90000
  }), 65000)
  r2.close()

  // Undo R1@31180 restores R2 effectiveStartMs to 30000.
  assert.equal(Engine.undoLastRecord(s, 32000, WALL + 32000).ok, true)
  assert.equal(Records.resolveEffectiveStartMs({
    records: s.records,
    paceIndex: Records.getSessionPaceIndex(s),
    setIndex: 0,
    laneNo: 1,
    slotNo: 1,
    round: 2,
    plannedStartMs: 30000,
    deadlineMs: 60000
  }), 30000)

  // 2. Reassign skipped late R1 (25s on 10s period, 20s grace) into Lane 2 that already has valid R3 -> TARGET_ROUND_CONFLICT.
  let cfg2 = Config.createDefaultConfig()
  cfg2 = Config.updateLaneSettings(cfg2, 1, { swimmerCount: 1, staggerMs: 0 })
  cfg2 = Config.addLane(cfg2, 1)
  cfg2 = Config.updateSet(cfg2, 0, { periodMs: 10000, repetitions: 4, restMs: 0 })
  cfg2.countdownSec = 0
  cfg2.graceMs = 20000
  const sRe = Engine.createDrillSession({ id: 'plan-a-reassign-r3', owner: OWNER, config: cfg2, wallNow: WALL })
  Engine.advanceClock(sRe, sample(0))
  const late25 = Engine.recordTouch(sRe, sample(25000), { laneNo: 1, slotNo: 1 })
  assert.deepEqual(late25.missedRecords.map(r => r.round), [2])
  // Advance past Lane 2 R1 grace (30000) and R2 grace (40000) so R1 & R2 are auto_grace_expired UNRECORDED, then record Lane 2 R3 at 28000.
  Engine.advanceClock(sRe, sample(40050))
  const l2r3 = Engine.recordTouch(sRe, sample(28000), { nowMs: 41000, laneNo: 2, slotNo: 1 })
  assert.equal(l2r3.ok, true)
  assert.equal(l2r3.record.round, 3)
  const snap = structuredClone({ state: sRe.state, records: sRe.records })
  const rejected = Engine.reassignTouchRecord(sRe, {
    recordId: late25.record.id,
    targetLaneNo: 2,
    targetSlotNo: 1,
    activeMs: 42000,
    wallNow: WALL + 42000
  })
  assert.equal(rejected.ok, false)
  assert.equal(rejected.reason, 'TARGET_ROUND_CONFLICT')
  assert.deepEqual({ state: sRe.state, records: sRe.records }, snap)
})

test('P2-02: missedRounds exceeding MAX_MISSED_SAFETY rejects recordTouch and reassignTouchRecord with zero mutation', () => {
  const spec = { periodMs: 5000, staggerMs: 0, repetitions: null }
  const overflowSampleMs = (SendOff.MAX_MISSED_SAFETY + 2) * 5000 // 100001 missed rounds (R2..R100002)
  assert.equal(SendOff.checkMissedRoundsOverflow(0, spec, 1, 1, overflowSampleMs).overflow, true)
  assert.equal(SendOff.missedRoundsAfterLateFinish(0, spec, 1, 1, overflowSampleMs).overflow, true)
  assert.equal(SendOff.checkMissedRoundsOverflow(0, spec, 1, 1, (SendOff.MAX_MISSED_SAFETY + 1) * 5000).overflow, false)

  // 1. recordTouch overflow rejects BEFORE advanceClock or record append.
  let cfg = Config.createDefaultConfig()
  cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 1, staggerMs: 0 })
  cfg = Config.updateSet(cfg, 0, { periodMs: 5000, repetitions: null, restMs: 0 })
  cfg.countdownSec = 0
  cfg.graceMs = null
  const s = Engine.createDrillSession({ id: 'p2-02-overflow-touch', owner: OWNER, config: cfg, wallNow: WALL })
  Engine.advanceClock(s, sample(0))
  const snapTouch = structuredClone({ state: s.state, records: s.records })
  const resTouch = Engine.recordTouch(s, sample(overflowSampleMs))
  assert.equal(resTouch.ok, false)
  assert.equal(resTouch.reason, 'MISSED_ROUNDS_OVERFLOW')
  assert.deepEqual({ state: s.state, records: s.records }, snapTouch)

  // 2. reassignTouchRecord overflow rejects atomically with zero mutation.
  let cfgRe = Config.createDefaultConfig()
  cfgRe = Config.updateLaneSettings(cfgRe, 1, { swimmerCount: 1, staggerMs: 0 })
  cfgRe = Config.addLane(cfgRe, 1)
  cfgRe = Config.updateSet(cfgRe, 0, { periodMs: 3600000, repetitions: null, restMs: 0 })
  cfgRe = Config.setLaneOverride(cfgRe, 0, 2, { periodMs: 5000 })
  cfgRe.countdownSec = 0
  cfgRe.graceMs = null
  const sRe = Engine.createDrillSession({ id: 'p2-02-overflow-reassign', owner: OWNER, config: cfgRe, wallNow: WALL })
  Engine.advanceClock(sRe, sample(0))
  const srcRec = Engine.recordTouch(sRe, sample(overflowSampleMs), { laneNo: 1, slotNo: 1, nowMs: 100 })
  assert.equal(srcRec.ok, true)
  const snapRe = structuredClone({ state: sRe.state, records: sRe.records })
  const resRe = Engine.reassignTouchRecord(sRe, {
    recordId: srcRec.record.id,
    targetLaneNo: 2,
    targetSlotNo: 1,
    activeMs: overflowSampleMs + 100,
    wallNow: WALL + overflowSampleMs + 100
  })
  assert.equal(resRe.ok, false)
  assert.equal(resRe.reason, 'MISSED_ROUNDS_OVERFLOW')
  assert.deepEqual({ state: sRe.state, records: sRe.records }, snapRe)
})

test('P2-02: key-only lockedTarget and auto_grace_expired rescue overflow reject BEFORE advanceClock with zero mutation', () => {
  const overflowSampleMs = (SendOff.MAX_MISSED_SAFETY + 2) * 5000 // 100001 missed rounds (R2..R100002)

  // 1. Open attempt with key-only and partial lockedTarget (missing coordinates / timestamps).
  let cfg = Config.createDefaultConfig()
  cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 1, staggerMs: 0 })
  cfg = Config.updateSet(cfg, 0, { periodMs: 5000, repetitions: null, restMs: 0 })
  cfg.countdownSec = 0
  cfg.graceMs = null
  const sKey = Engine.createDrillSession({ id: 'p2-02-key-only', owner: OWNER, config: cfg, wallNow: WALL })
  Engine.advanceClock(sKey, sample(0))
  const openTarget = Engine.selectTouchTarget(sKey, 1000)
  assert.ok(openTarget && openTarget.key)
  for (const lockedTarget of [{ key: openTarget.key }, { key: openTarget.key, setIndex: 0 }]) {
    const snap = structuredClone({ state: sKey.state, records: sKey.records })
    const res = Engine.recordTouch(sKey, sample(overflowSampleMs), { lockedTarget, nowMs: overflowSampleMs + 500 })
    assert.equal(res.ok, false)
    assert.equal(res.reason, 'MISSED_ROUNDS_OVERFLOW')
    assert.deepEqual(res.dueCues, [])
    assert.equal(res.phaseChanged, false)
    assert.equal(sKey.state.activeMs, 0)
    assert.deepEqual({ state: sKey.state, records: sKey.records }, snap)
  }

  // 2. Auto-expired rescue path (auto_grace_expired) with overflow sampleMs:
  //    cover both graceMs = null and large finite graceMs, and both key-only and full lockedTarget.
  for (const mode of ['null_grace', 'finite_grace']) {
    let cfgRescue = Config.createDefaultConfig()
    cfgRescue = Config.updateLaneSettings(cfgRescue, 1, { swimmerCount: 1, staggerMs: 0 })
    cfgRescue = Config.updateSet(cfgRescue, 0, { periodMs: 5000, repetitions: null, restMs: 0 })
    cfgRescue.countdownSec = 0
    cfgRescue.graceMs = 10000
    const sRescue = Engine.createDrillSession({ id: `p2-02-rescue-${mode}`, owner: OWNER, config: cfgRescue, wallNow: WALL })
    Engine.advanceClock(sRescue, sample(0))
    const fullTarget = Engine.selectTouchTarget(sRescue, 1000)
    assert.ok(fullTarget && fullTarget.key)
    // Advance past R1 deadline (5000) + grace (10000) = 15000 so R1 becomes auto_grace_expired UNRECORDED.
    Engine.advanceClock(sRescue, sample(15050))
    const expiredRec = sRescue.records.find(r => r.round === 1 && r.source === 'auto_grace_expired')
    assert.ok(expiredRec)
    assert.equal(expiredRec.status, RECORD_STATUS.UNRECORDED)
    // Re-open grace window so rescue eligibility passes and overflow check is hit.
    sRescue.state.config.graceMs = mode === 'null_grace' ? null : overflowSampleMs + 10000
    for (const lockedTarget of [{ key: fullTarget.key }, fullTarget]) {
      const snapRescue = structuredClone({ state: sRescue.state, records: sRescue.records })
      const resRescue = Engine.recordTouch(sRescue, sample(overflowSampleMs), {
        lockedTarget,
        nowMs: overflowSampleMs + 500
      })
      assert.equal(resRescue.ok, false)
      assert.equal(resRescue.reason, 'MISSED_ROUNDS_OVERFLOW')
      assert.deepEqual(resRescue.dueCues, [])
      assert.equal(resRescue.phaseChanged, false)
      assert.equal(expiredRec.status, RECORD_STATUS.UNRECORDED, 'auto_grace_expired record must NOT be revoked on overflow')
      assert.equal(sRescue.state.activeMs, 15050)
      assert.deepEqual({ state: sRescue.state, records: sRescue.records }, snapRescue)
    }
  }

  // 3. Positive control: non-overflow key-only lockedTarget still rescues auto_grace_expired cleanly.
  let cfgOk = Config.createDefaultConfig()
  cfgOk = Config.updateLaneSettings(cfgOk, 1, { swimmerCount: 1, staggerMs: 0 })
  cfgOk = Config.updateSet(cfgOk, 0, { periodMs: 5000, repetitions: 2, restMs: 0 })
  cfgOk.countdownSec = 0
  cfgOk.graceMs = 10000
  const sOk = Engine.createDrillSession({ id: 'p2-02-rescue-ok', owner: OWNER, config: cfgOk, wallNow: WALL })
  Engine.advanceClock(sOk, sample(0))
  const okTarget = Engine.selectTouchTarget(sOk, 1000)
  Engine.advanceClock(sOk, sample(15050))
  assert.equal(sOk.records.find(r => r.round === 1)?.source, 'auto_grace_expired')
  const rescued = Engine.recordTouch(sOk, sample(14500), { lockedTarget: { key: okTarget.key }, nowMs: 15100 })
  assert.equal(rescued.ok, true)
  assert.equal(rescued.rescued, true)
})

test('P2-02: lockedTarget key vs explicit coordinate conflict rejects with zero mutation on open and auto_grace_expired rescue paths', () => {
  let cfg = Config.createDefaultConfig()
  cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 2, staggerMs: 5000 })
  cfg = Config.addLane(cfg, 1)
  cfg = Config.updateSet(cfg, 0, { periodMs: 10000, repetitions: 3, restMs: 0 })
  cfg = Config.addSet(cfg, 0)
  cfg = Config.updateSet(cfg, 1, { periodMs: 10000, repetitions: 3, restMs: 0 })
  cfg.countdownSec = 0
  cfg.graceMs = 10000

  // 1. Open attempt path: key points to A (L1:S1:R1), explicit fields conflict.
  const sOpen = Engine.createDrillSession({ id: 'p2-02-conflict-open', owner: OWNER, config: cfg, wallNow: WALL })
  Engine.advanceClock(sOpen, sample(0))
  const keyA = `${sOpen.state.id}:${cfg.sets[0].setId}:L1:S1:R1`
  const keyB = `${sOpen.state.id}:${cfg.sets[0].setId}:L1:S2:R1`
  const badTargets = [
    { key: keyA, slotNo: 2 },
    { key: keyA, laneNo: 2 },
    { key: keyA, round: 2 },
    { key: keyA, setIndex: 1 },
    { key: keyA, slotNo: '1' },
    { key: keyA, round: Number.NaN },
    { key: 'invalid-key', setIndex: 0, laneNo: 1, slotNo: 1, round: 1 }
  ]
  for (const lockedTarget of badTargets) {
    const snap = structuredClone({ state: sOpen.state, records: sOpen.records })
    const res = Engine.recordTouch(sOpen, sample(8000), { lockedTarget, nowMs: 12000 })
    assert.equal(res.ok, false)
    assert.equal(res.reason, 'INVALID_LOCKED_TARGET')
    assert.deepEqual(res.dueCues, [])
    assert.equal(res.phaseChanged, false)
    assert.equal(sOpen.state.activeMs, 0)
    assert.equal(sOpen.records.length, 0)
    assert.deepEqual({ state: sOpen.state, records: sOpen.records }, snap)
  }

  // 2. auto_grace_expired rescue path: both A R1 and B R1 auto-expired at 25050.
  const sRescue = Engine.createDrillSession({ id: 'p2-02-conflict-rescue', owner: OWNER, config: cfg, wallNow: WALL })
  const rKeyA = `${sRescue.state.id}:${cfg.sets[0].setId}:L1:S1:R1`
  const rKeyB = `${sRescue.state.id}:${cfg.sets[0].setId}:L1:S2:R1`
  Engine.advanceClock(sRescue, sample(0))
  Engine.advanceClock(sRescue, sample(25050))
  const recA = sRescue.records.find(r => r.laneNo === 1 && r.slotNo === 1 && r.round === 1)
  const recB = sRescue.records.find(r => r.laneNo === 1 && r.slotNo === 2 && r.round === 1)
  assert.ok(recA && recA.source === 'auto_grace_expired' && recA.status === RECORD_STATUS.UNRECORDED)
  assert.ok(recB && recB.source === 'auto_grace_expired' && recB.status === RECORD_STATUS.UNRECORDED)

  for (const lockedTarget of [
    { key: rKeyA, slotNo: 2 },
    { key: rKeyB, slotNo: 1 },
    { key: rKeyA, laneNo: 2 },
    { key: rKeyA, round: 2 }
  ]) {
    const snap = structuredClone({ state: sRescue.state, records: sRescue.records })
    const res = Engine.recordTouch(sRescue, sample(19500), { lockedTarget, nowMs: 26000 })
    assert.equal(res.ok, false)
    assert.equal(res.reason, 'INVALID_LOCKED_TARGET')
    assert.deepEqual(res.dueCues, [])
    assert.equal(res.phaseChanged, false)
    assert.equal(recA.status, RECORD_STATUS.UNRECORDED)
    assert.equal(recB.status, RECORD_STATUS.UNRECORDED)
    assert.equal(sRescue.state.activeMs, 25050)
    assert.deepEqual({ state: sRescue.state, records: sRescue.records }, snap)
  }

  // 3. Positive controls: null/undefined optional fields and exact matching coords still rescue cleanly.
  const okA = Engine.recordTouch(sRescue, sample(19500), {
    lockedTarget: { key: rKeyA, slotNo: undefined, round: null },
    nowMs: 25100
  })
  assert.equal(okA.ok, true)
  assert.equal(okA.rescued, true)
  assert.equal(okA.record.slotNo, 1)
  assert.equal(recA.status, RECORD_STATUS.REVOKED)
  assert.equal(recB.status, RECORD_STATUS.UNRECORDED)

  const okB = Engine.recordTouch(sRescue, sample(24500), {
    lockedTarget: { key: rKeyB, setIndex: 0, laneNo: 1, slotNo: 2, round: 1 },
    nowMs: 25200
  })
  assert.equal(okB.ok, true)
  assert.equal(okB.rescued, true)
  assert.equal(okB.record.slotNo, 2)
  assert.equal(recB.status, RECORD_STATUS.REVOKED)

  // Open attempt non-conflict sanity check (keyB still valid in a fresh session).
  const resOpenOk = Engine.recordTouch(sOpen, sample(8000), { lockedTarget: { key: keyB }, nowMs: 8500 })
  assert.equal(resOpenOk.ok, true)
  assert.equal(resOpenOk.record.slotNo, 2)
})

test('P2-02: explicit invalid key or cross-session sessionId rejects with INVALID_LOCKED_TARGET without coordinate or auto-pick fallback', () => {
  let cfg = Config.createDefaultConfig()
  cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 2, staggerMs: 5000 })
  cfg = Config.updateSet(cfg, 0, { periodMs: 10000, repetitions: 3, restMs: 0 })
  cfg.countdownSec = 0
  cfg.graceMs = 10000

  const makeInvalidTargets = validKey => [
    { key: '', setIndex: 0, laneNo: 1, slotNo: 1, round: 1 },
    { key: '   ', setIndex: 0, laneNo: 1, slotNo: 1, round: 1 },
    { key: 123, setIndex: 0, laneNo: 1, slotNo: 1, round: 1 },
    { key: false, setIndex: 0, laneNo: 1, slotNo: 1, round: 1 },
    { key: {}, setIndex: 0, laneNo: 1, slotNo: 1, round: 1 },
    { key: 'unparseable-key-only' },
    { sessionId: 'other-session', key: validKey },
    { sessionId: 'other-session', setIndex: 0, laneNo: 1, slotNo: 1, round: 1 },
    { sessionId: '', key: validKey },
    { sessionId: 999, setIndex: 0, laneNo: 1, slotNo: 1, round: 1 },
    { sessionId: null, key: validKey },
    { sessionId: null, setIndex: 0, laneNo: 1, slotNo: 1, round: 1 },
    { sessionId: undefined, key: validKey },
    { sessionId: undefined, setIndex: 0, laneNo: 1, slotNo: 1, round: 1 }
  ]

  // 1. Open attempt path: none of these may degrade to coord lookup or auto-pick.
  const sOpen = Engine.createDrillSession({ id: 'p2-02-invalid-open', owner: OWNER, config: cfg, wallNow: WALL })
  Engine.advanceClock(sOpen, sample(0))
  const openKey = `${sOpen.state.id}:${cfg.sets[0].setId}:L1:S1:R1`
  for (const lockedTarget of makeInvalidTargets(openKey)) {
    const snap = structuredClone({ state: sOpen.state, records: sOpen.records })
    const res = Engine.recordTouch(sOpen, sample(8000), { lockedTarget, nowMs: 12000 })
    assert.equal(res.ok, false)
    assert.equal(res.reason, 'INVALID_LOCKED_TARGET')
    assert.deepEqual(res.dueCues, [])
    assert.equal(res.phaseChanged, false)
    assert.equal(sOpen.state.activeMs, 0)
    assert.equal(sOpen.records.length, 0)
    assert.deepEqual({ state: sOpen.state, records: sOpen.records }, snap)
  }

  // Positive control: truly absent key (undefined / null) with valid coords still works.
  const okUndef = Engine.recordTouch(sOpen, sample(8000), {
    lockedTarget: { key: undefined, setIndex: 0, laneNo: 1, slotNo: 1, round: 1 },
    nowMs: 8500
  })
  assert.equal(okUndef.ok, true)
  assert.equal(okUndef.record.slotNo, 1)

  const okNull = Engine.recordTouch(sOpen, sample(9000), {
    lockedTarget: { key: null, setIndex: 0, laneNo: 1, slotNo: 2, round: 1 },
    nowMs: 9200
  })
  assert.equal(okNull.ok, true)
  assert.equal(okNull.record.slotNo, 2)

  // 2. auto_grace_expired rescue path: invalid key or mismatched sessionId must NOT revoke or advance clock.
  const sRescue = Engine.createDrillSession({ id: 'p2-02-invalid-rescue', owner: OWNER, config: cfg, wallNow: WALL })
  const rescueKey = `${sRescue.state.id}:${cfg.sets[0].setId}:L1:S1:R1`
  Engine.advanceClock(sRescue, sample(0))
  Engine.advanceClock(sRescue, sample(25050))
  const recA = sRescue.records.find(r => r.laneNo === 1 && r.slotNo === 1 && r.round === 1)
  assert.ok(recA && recA.source === 'auto_grace_expired' && recA.status === RECORD_STATUS.UNRECORDED)
  for (const lockedTarget of makeInvalidTargets(rescueKey)) {
    const snap = structuredClone({ state: sRescue.state, records: sRescue.records })
    const res = Engine.recordTouch(sRescue, sample(19500), { lockedTarget, nowMs: 26000 })
    assert.equal(res.ok, false)
    assert.equal(res.reason, 'INVALID_LOCKED_TARGET')
    assert.deepEqual(res.dueCues, [])
    assert.equal(res.phaseChanged, false)
    assert.equal(recA.status, RECORD_STATUS.UNRECORDED)
    assert.equal(sRescue.state.activeMs, 25050)
    assert.deepEqual({ state: sRescue.state, records: sRescue.records }, snap)
  }

  // Positive control on rescue path with key: null and explicit coords.
  const rescuedNull = Engine.recordTouch(sRescue, sample(19500), {
    lockedTarget: { key: null, setIndex: 0, laneNo: 1, slotNo: 1, round: 1 },
    nowMs: 25100
  })
  assert.equal(rescuedNull.ok, true)
  assert.equal(rescuedNull.rescued, true)
  assert.equal(recA.status, RECORD_STATUS.REVOKED)

  // Positive control on rescue path with explicit valid sessionId: state.id.
  const recB = sRescue.records.find(r => r.laneNo === 1 && r.slotNo === 2 && r.round === 1)
  assert.ok(recB && recB.source === 'auto_grace_expired' && recB.status === RECORD_STATUS.UNRECORDED)
  const rescueKeyB = `${sRescue.state.id}:${cfg.sets[0].setId}:L1:S2:R1`
  const rescuedValidSess = Engine.recordTouch(sRescue, sample(24500), {
    lockedTarget: { sessionId: sRescue.state.id, key: rescueKeyB },
    nowMs: 25200
  })
  assert.equal(rescuedValidSess.ok, true)
  assert.equal(rescuedValidSess.rescued, true)
  assert.equal(recB.status, RECORD_STATUS.REVOKED)
})

test('P2-03: resolveEffectiveStartMs requires safe integer deadlineMs and strict plannedStartMs < prevLate < deadlineMs', () => {
  let cfg = Config.createDefaultConfig()
  cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 1, staggerMs: 0 })
  cfg = Config.updateSet(cfg, 0, { periodMs: 30000, repetitions: 3, restMs: 0 })
  cfg.countdownSec = 0
  cfg.graceMs = 10000
  const s = Engine.createDrillSession({ id: 'p2-03-deadline-check', owner: OWNER, config: cfg, wallNow: WALL })
  Engine.advanceClock(s, sample(0))
  Engine.recordTouch(s, sample(31180)) // R1 LATE at 31180ms
  const paceIndex = Records.getSessionPaceIndex(s)

  for (const badDeadline of [null, undefined, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 60000.5, '60000', 31180, 30000]) {
    assert.equal(
      Records.resolveEffectiveStartMs({
        records: s.records,
        setIndex: 0,
        laneNo: 1,
        slotNo: 1,
        round: 2,
        plannedStartMs: 30000,
        deadlineMs: badDeadline
      }),
      30000,
      `raw records with deadlineMs=${String(badDeadline)} must fall back to plannedStartMs`
    )
    assert.equal(
      Records.resolveEffectiveStartMs({
        records: s.records,
        paceIndex,
        setIndex: 0,
        laneNo: 1,
        slotNo: 1,
        round: 2,
        plannedStartMs: 30000,
        deadlineMs: badDeadline
      }),
      30000,
      `paceIndex with deadlineMs=${String(badDeadline)} must fall back to plannedStartMs`
    )
  }

  // Valid safe integer deadlineMs with plannedStartMs (30000) < prevLate (31180) < deadlineMs (60000) inherits 31180.
  assert.equal(
    Records.resolveEffectiveStartMs({
      records: s.records,
      paceIndex,
      setIndex: 0,
      laneNo: 1,
      slotNo: 1,
      round: 2,
      plannedStartMs: 30000,
      deadlineMs: 60000
    }),
    31180
  )
})

// --- v2.0.17 17-A: Chase Chain Preservation + Performance Status Integration ---

test('17-A: classic 3-round chase chain, repeat overtime, reassign, undo, and cold reload preserve raw LATE chain and new net-time semantics', () => {
  let cfg = Config.createDefaultConfig()
  cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 1, staggerMs: 0 })
  cfg = Config.updateSet(cfg, 0, { periodMs: 30000, repetitions: 5, restMs: 0 })
  cfg.countdownSec = 0
  cfg.graceMs = 10000

  // 1. Classic 3-round chase chain: R1 24.64 -> R2 62.84 (32.84 LATE) -> R3 91.84 (29.00 lag 1.84) -> R4 120.84 (29.00 lag 0.84).
  const s = Engine.createDrillSession({ id: 'chase-17a', owner: OWNER, config: cfg, wallNow: WALL })
  Engine.advanceClock(s, sample(0))
  const r1 = Engine.recordTouch(s, sample(24640))
  const r2 = Engine.recordTouch(s, sample(62840))
  const r3 = Engine.recordTouch(s, sample(91840))
  const r4 = Engine.recordTouch(s, sample(120840))

  // Underlying persisted records keep raw LATE / schedule lag / sampleMs chain intact.
  assert.equal(r1.record.status, RECORD_STATUS.COMPLETED)
  assert.equal(r2.record.status, RECORD_STATUS.LATE)
  assert.equal(r2.record.netMs, 32840)
  assert.equal(r2.record.overtimeMs, 2840)
  assert.equal(r3.record.status, RECORD_STATUS.LATE)
  assert.equal(r3.record.netMs, 29000)
  assert.equal(r3.record.overtimeMs, 1840)
  assert.equal(r4.record.status, RECORD_STATUS.LATE)
  assert.equal(r4.record.netMs, 29000)
  assert.equal(r4.record.overtimeMs, 840)

  // Runtime net-time helpers classify R3 & R4 as COMPLETED with schedule lag preserved.
  assert.equal(Records.getPerformanceStatus(r2.record), RECORD_STATUS.LATE)
  assert.equal(Records.getPerformanceOvertimeMs(r2.record), 2840)
  assert.equal(Records.getPerformanceStatus(r3.record), RECORD_STATUS.COMPLETED)
  assert.equal(Records.getScheduleLagMs(r3.record), 1840)
  assert.equal(Records.getPerformanceStatus(r4.record), RECORD_STATUS.COMPLETED)
  assert.equal(Records.getScheduleLagMs(r4.record), 840)
  assert.deepEqual(Records.computeOverviewStats(s.records), {
    completed: 3, late: 1, missed: 0, skipped: 0, unrecorded: 0, revoked: 0
  })

  // Undo R4 -> R3 remains effectiveStartMs anchor for R4 (91840).
  assert.equal(Engine.undoLastRecord(s, 121000, WALL + 121000).ok, true)
  assert.equal(Records.resolveEffectiveStartMs({
    records: s.records,
    paceIndex: Records.getSessionPaceIndex(s),
    setIndex: 0, laneNo: 1, slotNo: 1, round: 4, plannedStartMs: 90000, deadlineMs: 120000
  }), 91840)

  // Cold reload through drill-store preserves schemaVersion: 1, chase chain, and new performance stats.
  const mem = new Map()
  const storage = {
    getStorageSync: k => mem.get(k) ?? '',
    getStorageInfoSync: () => ({ keys: Array.from(mem.keys()) }),
    setStorageSync: (k, v) => mem.set(k, v),
    removeStorageSync: k => mem.delete(k)
  }
  const writer = Store.openDrillStore(storage, OWNER)
  assert.equal(writer.begin(s).ok, true)
  writer.close()
  const rawStored = Array.from(mem.values()).find(v => typeof v === 'string' && v.includes('"schemaVersion":1'))
  assert.ok(rawStored, 'snapshot must keep schemaVersion: 1')
  const reader = Store.openDrillStore(storage, OWNER)
  const reloaded = reader.session
  assert.equal(Records.resolveEffectiveStartMs({
    records: reloaded.records,
    paceIndex: Records.getSessionPaceIndex(reloaded),
    setIndex: 0, laneNo: 1, slotNo: 1, round: 4, plannedStartMs: 90000, deadlineMs: 120000
  }), 91840)
  const r4Reloaded = Engine.recordTouch(reloaded, sample(120840))
  assert.equal(r4Reloaded.record.netMs, 29000)
  assert.equal(r4Reloaded.record.overtimeMs, 840)
  assert.equal(r4Reloaded.record.status, RECORD_STATUS.LATE)
  assert.equal(Records.getPerformanceStatus(r4Reloaded.record), RECORD_STATUS.COMPLETED)
  assert.deepEqual(Records.computeOverviewStats(reloaded.records), {
    completed: 3, late: 1, missed: 0, skipped: 0, unrecorded: 0, revoked: 1
  })
  reader.close()

  // 2. Repeat net overtime while chasing: R1 24640 -> R2 62840 -> R3 93840 (net 31000, perfOT 1000, lag 3840) -> R4 continues from 93840.
  const sRep = Engine.createDrillSession({ id: 'chase-repeat-late', owner: OWNER, config: cfg, wallNow: WALL })
  Engine.advanceClock(sRep, sample(0))
  Engine.recordTouch(sRep, sample(24640))
  Engine.recordTouch(sRep, sample(62840))
  const r3Late = Engine.recordTouch(sRep, sample(93840))
  assert.equal(r3Late.record.status, RECORD_STATUS.LATE)
  assert.equal(r3Late.record.netMs, 31000)
  assert.equal(r3Late.record.overtimeMs, 3840)
  assert.equal(Records.getPerformanceStatus(r3Late.record), RECORD_STATUS.LATE)
  assert.equal(Records.getPerformanceOvertimeMs(r3Late.record), 1000)
  const r4From93840 = Engine.recordTouch(sRep, sample(122840))
  assert.equal(r4From93840.record.netMs, 29000)
  assert.equal(Records.getPerformanceStatus(r4From93840.record), RECORD_STATUS.COMPLETED)
  assert.equal(Records.getScheduleLagMs(r4From93840.record), 2840)

  // 3. Reassigning a chasing record to another swimmer keeps chase chain on destination and updates stats cleanly.
  let cfg2 = Config.createDefaultConfig()
  cfg2 = Config.updateLaneSettings(cfg2, 1, { swimmerCount: 2, staggerMs: 5000 })
  cfg2 = Config.updateSet(cfg2, 0, { periodMs: 30000, repetitions: 4, restMs: 0 })
  cfg2.countdownSec = 0
  cfg2.graceMs = 10000
  const sRe = Engine.createDrillSession({ id: 'chase-reassign', owner: OWNER, config: cfg2, wallNow: WALL })
  Engine.advanceClock(sRe, sample(0))
  Engine.recordTouch(sRe, sample(24640), { slotNo: 1 })
  Engine.recordTouch(sRe, sample(62840), { slotNo: 1 }) // slot 1 R2 LATE 32840
  const wrongR3 = Engine.recordTouch(sRe, sample(91840), { slotNo: 2 })
  const moved = Engine.reassignTouchRecord(sRe, {
    recordId: wrongR3.record.id,
    targetLaneNo: 1,
    targetSlotNo: 1,
    activeMs: 92000,
    wallNow: WALL + 92000
  })
  assert.equal(moved.ok, true)
  assert.equal(moved.record.status, RECORD_STATUS.LATE)
  assert.equal(moved.record.netMs, 29000)
  assert.equal(moved.record.overtimeMs, 1840)
  assert.equal(Records.getPerformanceStatus(moved.record), RECORD_STATUS.COMPLETED)
  assert.equal(Records.getScheduleLagMs(moved.record), 1840)
})

// --- v2.0.17 17-B: Read-Only Preview Reassignment Regression Tests ---

test('17-B: previewReassignTouchRecord is strictly read-only and matches reassignTouchRecord across all paths', () => {
  const assertPreviewMatchesCommit = (session, opts, expected = {}) => {
    const before = structuredClone({ state: session.state, records: session.records })
    const preview = Engine.previewReassignTouchRecord(session, opts)
    assert.deepEqual({ state: session.state, records: session.records }, before, 'preview MUST NOT mutate state or records')
    if (expected.ok !== undefined) assert.equal(preview.ok, expected.ok)
    if (expected.reason !== undefined) assert.equal(preview.reason, expected.reason)

    const committed = Engine.reassignTouchRecord(session, {
      ...opts,
      activeMs: opts.activeMs ?? session.state.activeMs,
      wallNow: opts.wallNow ?? (WALL + session.state.activeMs)
    })
    assert.equal(preview.ok, committed.ok, 'preview ok must match commit ok')
    if (!preview.ok) {
      assert.equal(preview.reason, committed.reason, 'preview reason must match commit reason')
      assert.equal(preview.setIndex, null)
      assert.equal(preview.setNo, null)
      assert.equal(preview.round, null)
      assert.equal(preview.netMs, null)
      assert.equal(preview.performanceStatus, '')
      assert.equal(preview.performanceOvertimeMs, 0)
      assert.equal(preview.scheduleLagMs, 0)
      assert.deepEqual({ state: session.state, records: session.records }, before, 'rejected commit MUST leave state intact')
    } else {
      assert.equal(preview.reason, '')
      assert.equal(preview.setIndex, committed.record.setIndex)
      assert.equal(preview.setNo, committed.record.setNo)
      assert.equal(preview.round, committed.record.round)
      assert.equal(preview.netMs, committed.record.netMs)
      assert.equal(preview.performanceStatus, Records.getPerformanceStatus(committed.record))
      assert.equal(preview.performanceOvertimeMs, Records.getPerformanceOvertimeMs(committed.record))
      assert.equal(preview.scheduleLagMs, Records.getScheduleLagMs(committed.record))
    }
    return { preview, committed }
  }

  // 1. Normal same-lane & cross-lane reassignment reusing shared paceIndex.
  let cfgNorm = Config.createDefaultConfig()
  cfgNorm = Config.updateLaneSettings(cfgNorm, 1, { swimmerCount: 2, staggerMs: 5000 })
  cfgNorm = Config.addLane(cfgNorm, 1)
  cfgNorm = Config.updateLaneSettings(cfgNorm, 2, { swimmerCount: 2, staggerMs: 5000 })
  cfgNorm = Config.updateSet(cfgNorm, 0, { periodMs: 30000, repetitions: 3, restMs: 0 })
  cfgNorm.countdownSec = 0
  cfgNorm.graceMs = 10000
  const sNorm = Engine.createDrillSession({ id: '17b-normal', owner: OWNER, config: cfgNorm, wallNow: WALL })
  Engine.advanceClock(sNorm, sample(0))
  const tNorm = Engine.recordTouch(sNorm, sample(25000), { laneNo: 1, slotNo: 1 })
  const sharedPaceIndex = Records.getSessionPaceIndex(sNorm)
  // Reject negative net (sampleMs 3000 < slot 2 start 5000).
  const sNeg = Engine.createDrillSession({ id: '17b-neg', owner: OWNER, config: cfgNorm, wallNow: WALL })
  Engine.advanceClock(sNeg, sample(0))
  const tEarly = Engine.recordTouch(sNeg, sample(3000), { laneNo: 1, slotNo: 1 })
  assertPreviewMatchesCommit(sNeg, { recordId: tEarly.record.id, targetLaneNo: 1, targetSlotNo: 2 }, {
    ok: false,
    reason: 'SAMPLE_BEFORE_TARGET_START'
  })
  // Valid cross-lane preview + commit sharing the same paceIndex.
  assertPreviewMatchesCommit(sNorm, {
    recordId: tNorm.record.id,
    targetLaneNo: 2,
    targetSlotNo: 2,
    paceIndex: sharedPaceIndex
  }, { ok: true })

  // 2. Carryover reassignment into unfinished set 1 round.
  let cfgCo = Config.createDefaultConfig()
  cfgCo = Config.updateLaneSettings(cfgCo, 1, { swimmerCount: 2, staggerMs: 5000 })
  cfgCo = Config.updateSet(cfgCo, 0, { periodMs: 20000, repetitions: 1, restMs: 0 })
  cfgCo = Config.addSet(cfgCo, 0)
  cfgCo = Config.updateSet(cfgCo, 1, { periodMs: 20000, repetitions: 2, restMs: 0 })
  cfgCo.countdownSec = 0
  cfgCo.graceMs = 15000
  const sCo = Engine.createDrillSession({ id: '17b-carryover', owner: OWNER, config: cfgCo, wallNow: WALL })
  Engine.advanceClock(sCo, sample(0))
  Engine.advanceClock(sCo, sample(26000)) // lane now in set 2; slot 1 & 2 set 1 R1 carried over
  const srcCo = Engine.recordTouch(sCo, sample(26000), { laneNo: 1, slotNo: 1 })
  assert.equal(srcCo.record.setNo, 1)
  const coRes = assertPreviewMatchesCommit(sCo, { recordId: srcCo.record.id, targetLaneNo: 1, targetSlotNo: 2 }, { ok: true })
  assert.equal(coRes.preview.setNo, 1)
  assert.equal(coRes.preview.round, 1)
  assert.equal(coRes.preview.netMs, 21000)

  // 3. Grace-rescue of auto_grace_expired UNRECORDED record.
  let cfgRes = Config.createDefaultConfig()
  cfgRes = Config.updateLaneSettings(cfgRes, 1, { swimmerCount: 1, staggerMs: 0 })
  cfgRes = Config.addLane(cfgRes, 1)
  cfgRes = Config.updateSet(cfgRes, 0, { periodMs: 20000, repetitions: 2, restMs: 0 })
  cfgRes.countdownSec = 0
  cfgRes.graceMs = 15000
  const sRes = Engine.createDrillSession({ id: '17b-rescue', owner: OWNER, config: cfgRes, wallNow: WALL })
  Engine.advanceClock(sRes, sample(0))
  const l1r1 = Engine.recordTouch(sRes, sample(25000), { laneNo: 1, slotNo: 1 }) // within L2 R1 grace (<=35000)
  Engine.advanceClock(sRes, sample(35050)) // L2 R1 auto_grace_expired UNRECORDED
  const unrec = sRes.records.find(r => r.laneNo === 2 && r.slotNo === 1 && r.round === 1 && r.status === RECORD_STATUS.UNRECORDED)
  assert.ok(unrec && unrec.source === 'auto_grace_expired')
  const rescuedRes = assertPreviewMatchesCommit(sRes, { recordId: l1r1.record.id, targetLaneNo: 2, targetSlotNo: 1 }, { ok: true })
  assert.equal(rescuedRes.committed.rescued, true)
  assert.equal(rescuedRes.preview.round, 1)
  assert.equal(rescuedRes.preview.netMs, 25000)

  // 4. Immutable historical block check (both minMutableRecordIndex & minMutableIndex).
  const sImm = Engine.createDrillSession({ id: '17b-imm', owner: OWNER, config: cfgRes, wallNow: WALL })
  Engine.advanceClock(sImm, sample(0))
  const immSrc = Engine.recordTouch(sImm, sample(25000), { laneNo: 1, slotNo: 1 })
  Engine.advanceClock(sImm, sample(35050))
  const immUnrecIdx = sImm.records.findIndex(r => r.laneNo === 2 && r.round === 1 && r.status === RECORD_STATUS.UNRECORDED)
  const immRec = Engine.recordTouch(sImm, sample(30000), { laneNo: 1, slotNo: 1 }) // R2 after unrecIdx
  assert.equal(immRec.ok, true)
  const beforeImm = structuredClone({ state: sImm.state, records: sImm.records })
  const pImmAlias = Engine.previewReassignTouchRecord(sImm, {
    recordId: immRec.record.id,
    targetLaneNo: 2,
    targetSlotNo: 1,
    minMutableRecordIndex: immUnrecIdx + 1
  })
  assert.equal(pImmAlias.ok, false)
  assert.equal(pImmAlias.reason, 'IMMUTABLE_RECORD')
  assert.deepEqual({ state: sImm.state, records: sImm.records }, beforeImm)
  const cImm = Engine.reassignTouchRecord(sImm, {
    recordId: immRec.record.id,
    targetLaneNo: 2,
    targetSlotNo: 1,
    activeMs: 36000,
    wallNow: WALL + 36000,
    minMutableIndex: immUnrecIdx + 1
  })
  assert.equal(cImm.ok, false)
  assert.equal(cImm.reason, 'IMMUTABLE_RECORD')
  assert.ok(immSrc.record.id)

  // 5. TARGET_ROUND_CONFLICT.
  let cfgConf = Config.createDefaultConfig()
  cfgConf = Config.updateLaneSettings(cfgConf, 1, { swimmerCount: 1, staggerMs: 0 })
  cfgConf = Config.addLane(cfgConf, 1)
  cfgConf = Config.updateSet(cfgConf, 0, { periodMs: 60000, repetitions: 3, restMs: 0 })
  cfgConf.countdownSec = 0
  cfgConf.graceMs = 10000
  const sConf = Engine.createDrillSession({ id: '17b-conflict', owner: OWNER, config: cfgConf, wallNow: WALL })
  Engine.advanceClock(sConf, sample(0))
  const lateL1 = Engine.recordTouch(sConf, sample(65000), { laneNo: 1, slotNo: 1 })
  Engine.advanceClock(sConf, sample(70050))
  Engine.recordTouch(sConf, sample(90000), { laneNo: 2, slotNo: 1 })
  assertPreviewMatchesCommit(sConf, { recordId: lateL1.record.id, targetLaneNo: 2, targetSlotNo: 1 }, {
    ok: false,
    reason: 'TARGET_ROUND_CONFLICT'
  })

  // 6. MISSED_ROUNDS_OVERFLOW.
  let cfgOv = Config.createDefaultConfig()
  cfgOv = Config.updateLaneSettings(cfgOv, 1, { swimmerCount: 2, staggerMs: 0 })
  cfgOv = Config.updateSet(cfgOv, 0, { periodMs: 10000, repetitions: null, restMs: 0 })
  cfgOv.countdownSec = 0
  cfgOv.graceMs = null
  const sOv = Engine.createDrillSession({ id: '17b-overflow', owner: OWNER, config: cfgOv, wallNow: WALL })
  Engine.advanceClock(sOv, sample(0))
  const hugeMs = 10000 * 100005
  const hugeRec = Engine.recordTouch(sOv, sample(hugeMs), { laneNo: 1, slotNo: 1 })
  if (hugeRec.ok) {
    assertPreviewMatchesCommit(sOv, { recordId: hugeRec.record.id, targetLaneNo: 1, targetSlotNo: 2 }, {
      ok: false,
      reason: 'MISSED_ROUNDS_OVERFLOW'
    })
  } else {
    // Seed a valid huge sampleMs directly on an existing record to verify preview & commit both reject overflow.
    const rSeed = Engine.recordTouch(sOv, sample(8000), { laneNo: 1, slotNo: 1 })
    rSeed.record.sampleMs = hugeMs
    assertPreviewMatchesCommit(sOv, { recordId: rSeed.record.id, targetLaneNo: 1, targetSlotNo: 2 }, {
      ok: false,
      reason: 'MISSED_ROUNDS_OVERFLOW'
    })
  }

  // 7. 17-A chasing net-time metrics in preview (net-ok chasing vs repeat net overtime).
  let cfgChase = Config.createDefaultConfig()
  cfgChase = Config.updateLaneSettings(cfgChase, 1, { swimmerCount: 2, staggerMs: 5000 })
  cfgChase = Config.updateSet(cfgChase, 0, { periodMs: 30000, repetitions: 4, restMs: 0 })
  cfgChase.countdownSec = 0
  cfgChase.graceMs = 10000
  const sChaseOk = Engine.createDrillSession({ id: '17b-chase-ok', owner: OWNER, config: cfgChase, wallNow: WALL })
  Engine.advanceClock(sChaseOk, sample(0))
  Engine.recordTouch(sChaseOk, sample(24640), { slotNo: 1 })
  Engine.recordTouch(sChaseOk, sample(62840), { slotNo: 1 }) // R2 LATE 32840 (lag 2840)
  const wrongChaseOk = Engine.recordTouch(sChaseOk, sample(91840), { slotNo: 2 })
  // Also verify negative net relative to chasing effectiveStartMs (62840) rejects cleanly.
  const sChaseNeg = Engine.createDrillSession({ id: '17b-chase-neg', owner: OWNER, config: cfgChase, wallNow: WALL })
  Engine.advanceClock(sChaseNeg, sample(0))
  Engine.recordTouch(sChaseNeg, sample(24640), { slotNo: 1 })
  Engine.recordTouch(sChaseNeg, sample(62840), { slotNo: 1 })
  const wrongChaseNeg = Engine.recordTouch(sChaseNeg, sample(61000), { slotNo: 2 })
  assertPreviewMatchesCommit(sChaseNeg, { recordId: wrongChaseNeg.record.id, targetLaneNo: 1, targetSlotNo: 1 }, {
    ok: false,
    reason: 'SAMPLE_BEFORE_TARGET_START'
  })

  const chaseOk = assertPreviewMatchesCommit(sChaseOk, { recordId: wrongChaseOk.record.id, targetLaneNo: 1, targetSlotNo: 1 }, { ok: true })
  assert.equal(chaseOk.preview.netMs, 29000)
  assert.equal(chaseOk.preview.performanceStatus, RECORD_STATUS.COMPLETED)
  assert.equal(chaseOk.preview.performanceOvertimeMs, 0)
  assert.equal(chaseOk.preview.scheduleLagMs, 1840)

  const sChaseLate = Engine.createDrillSession({ id: '17b-chase-late', owner: OWNER, config: cfgChase, wallNow: WALL })
  Engine.advanceClock(sChaseLate, sample(0))
  Engine.recordTouch(sChaseLate, sample(24640), { slotNo: 1 })
  Engine.recordTouch(sChaseLate, sample(62840), { slotNo: 1 })
  const wrongChaseLate = Engine.recordTouch(sChaseLate, sample(93840), { slotNo: 2 })
  const chaseLate = assertPreviewMatchesCommit(sChaseLate, { recordId: wrongChaseLate.record.id, targetLaneNo: 1, targetSlotNo: 1 }, { ok: true })
  assert.equal(chaseLate.preview.netMs, 31000)
  assert.equal(chaseLate.preview.performanceStatus, RECORD_STATUS.LATE)
  assert.equal(chaseLate.preview.performanceOvertimeMs, 1000)
  assert.equal(chaseLate.preview.scheduleLagMs, 3840)

  // 8. ORIGINAL_HAS_LATER_RECORD: reassigning an older round when the same swimmer has a newer record.
  const sLater = Engine.createDrillSession({ id: '17b-orig-later', owner: OWNER, config: cfgNorm, wallNow: WALL })
  Engine.advanceClock(sLater, sample(0))
  const oldR1 = Engine.recordTouch(sLater, sample(25000), { laneNo: 1, slotNo: 1 })
  Engine.advanceClock(sLater, sample(50000))
  const newerR2 = Engine.recordTouch(sLater, sample(50000), { laneNo: 1, slotNo: 1 })
  assert.equal(oldR1.ok, true)
  assert.equal(newerR2.ok, true)
  assertPreviewMatchesCommit(sLater, { recordId: oldR1.record.id, targetLaneNo: 2, targetSlotNo: 1 }, {
    ok: false,
    reason: 'ORIGINAL_HAS_LATER_RECORD'
  })

  // 9. Forged paceIndex missing revision/recordLen metadata is strictly ignored by identity check.
  const sForged = Engine.createDrillSession({ id: '17b-forged-idx', owner: OWNER, config: cfgChase, wallNow: WALL })
  Engine.advanceClock(sForged, sample(0))
  Engine.recordTouch(sForged, sample(24640), { slotNo: 1 })
  Engine.recordTouch(sForged, sample(62840), { slotNo: 1 }) // R2 LATE 32840 (lag 2840)
  const wrongForged = Engine.recordTouch(sForged, sample(91840), { slotNo: 2 })
  let forgedCalls = 0
  const forgedPaceIndex = {
    getPreviousLateSampleMs: () => {
      forgedCalls++
      return 80000
    }
  }
  const forgedRes = assertPreviewMatchesCommit(sForged, {
    recordId: wrongForged.record.id,
    targetLaneNo: 1,
    targetSlotNo: 1,
    paceIndex: forgedPaceIndex
  }, { ok: true })
  assert.equal(forgedCalls, 0, 'forged paceIndex without matching identity must never be invoked')
  assert.equal(forgedRes.preview.setNo, 1)
  assert.equal(forgedRes.preview.round, 3)
  assert.equal(forgedRes.preview.netMs, 29000)
  assert.equal(forgedRes.preview.performanceStatus, RECORD_STATUS.COMPLETED)
  assert.equal(forgedRes.preview.scheduleLagMs, 1840)

  // 10. Stale same-session paceIndex cached before a later LATE record is strictly ignored.
  const sStaleNeg = Engine.createDrillSession({ id: '17b-stale-neg', owner: OWNER, config: cfgChase, wallNow: WALL })
  Engine.advanceClock(sStaleNeg, sample(0))
  Engine.recordTouch(sStaleNeg, sample(24640), { slotNo: 1 })
  const staleIdxNeg = Records.getSessionPaceIndex(sStaleNeg)
  Engine.recordTouch(sStaleNeg, sample(62840), { slotNo: 1 }) // R2 LATE at 62840
  const wrongStaleNeg = Engine.recordTouch(sStaleNeg, sample(61000), { slotNo: 2 })
  assertPreviewMatchesCommit(sStaleNeg, {
    recordId: wrongStaleNeg.record.id,
    targetLaneNo: 1,
    targetSlotNo: 1,
    paceIndex: staleIdxNeg
  }, {
    ok: false,
    reason: 'SAMPLE_BEFORE_TARGET_START'
  })

  const sStaleOk = Engine.createDrillSession({ id: '17b-stale-ok', owner: OWNER, config: cfgChase, wallNow: WALL })
  Engine.advanceClock(sStaleOk, sample(0))
  Engine.recordTouch(sStaleOk, sample(24640), { slotNo: 1 })
  const staleIdxOk = Records.getSessionPaceIndex(sStaleOk)
  Engine.recordTouch(sStaleOk, sample(62840), { slotNo: 1 }) // R2 LATE at 62840
  const wrongStaleOk = Engine.recordTouch(sStaleOk, sample(91840), { slotNo: 2 })
  const staleOkRes = assertPreviewMatchesCommit(sStaleOk, {
    recordId: wrongStaleOk.record.id,
    targetLaneNo: 1,
    targetSlotNo: 1,
    paceIndex: staleIdxOk
  }, { ok: true })
  assert.equal(staleOkRes.preview.setNo, 1)
  assert.equal(staleOkRes.preview.round, 3)
  assert.equal(staleOkRes.preview.netMs, 29000)
  assert.equal(staleOkRes.preview.performanceStatus, RECORD_STATUS.COMPLETED)
  assert.equal(staleOkRes.preview.scheduleLagMs, 1840)

  // 11. Cross-session paceIndex with identical revision and records.length is strictly rejected by identity.
  const sA = Engine.createDrillSession({ id: '17b-cross-A', owner: OWNER, config: cfgChase, wallNow: WALL })
  const sB = Engine.createDrillSession({ id: '17b-cross-B', owner: OWNER, config: cfgChase, wallNow: WALL })
  Engine.advanceClock(sA, sample(0))
  Engine.advanceClock(sB, sample(0))
  Engine.recordTouch(sA, sample(24640), { slotNo: 1 })
  Engine.recordTouch(sB, sample(24640), { slotNo: 1 })
  Engine.recordTouch(sA, sample(62840), { slotNo: 1 }) // LATE@62840 -> R3 effectiveStart 62840
  Engine.recordTouch(sB, sample(55000), { slotNo: 1 }) // On-time@55000 -> R3 plannedStart 60000
  const wrongA = Engine.recordTouch(sA, sample(91840), { slotNo: 2 })
  Engine.recordTouch(sB, sample(91840), { slotNo: 2 })
  assert.equal(sA.state.revision, sB.state.revision)
  assert.equal(sA.records.length, sB.records.length)
  const crossSessionPaceIndex = Records.getSessionPaceIndex(sB)
  const crossRes = assertPreviewMatchesCommit(sA, {
    recordId: wrongA.record.id,
    targetLaneNo: 1,
    targetSlotNo: 1,
    paceIndex: crossSessionPaceIndex
  }, { ok: true })
  assert.equal(crossRes.preview.netMs, 29000)
  assert.equal(crossRes.preview.performanceStatus, RECORD_STATUS.COMPLETED)
  assert.equal(crossRes.preview.performanceOvertimeMs, 0)
  assert.equal(crossRes.preview.scheduleLagMs, 1840)

  // Verify O(1) cache identity reuse for same session & revision.
  const cachedIdx1 = Records.getSessionPaceIndex(sA)
  const cachedIdx2 = Records.getSessionPaceIndex(sA)
  assert.equal(cachedIdx1, cachedIdx2)
})

// --- v2.0.17 17-C: Multi-Target Protected Attempt Keys Regression Suite ---

test('17-C: normalizeProtectedAttemptKeys merges single key and Set/Array collections cleanly', () => {
  assert.equal(Engine.normalizeProtectedAttemptKeys(null), null)
  assert.equal(Engine.normalizeProtectedAttemptKeys(''), null)
  assert.equal(Engine.normalizeProtectedAttemptKeys('   '), null)
  assert.equal(Engine.normalizeProtectedAttemptKeys([]), null)
  assert.equal(Engine.normalizeProtectedAttemptKeys(new Set()), null)
  assert.equal(Engine.normalizeProtectedAttemptKeys({}), null)

  assert.deepEqual(
    Array.from(Engine.normalizeProtectedAttemptKeys(' s:set1:L1:S1:R1 ')),
    ['s:set1:L1:S1:R1']
  )
  assert.deepEqual(
    Array.from(Engine.normalizeProtectedAttemptKeys(['k1', '', '  ', 'k2', 'k1'])),
    ['k1', 'k2']
  )
  assert.deepEqual(
    Array.from(Engine.normalizeProtectedAttemptKeys(new Set(['k2', 'k3']))),
    ['k2', 'k3']
  )
  assert.deepEqual(
    Array.from(Engine.normalizeProtectedAttemptKeys({
      protectedAttemptKey: 'k1',
      protectedAttemptKeys: new Set(['k2', 'k1', ''])
    })),
    ['k1', 'k2']
  )
  assert.deepEqual(
    Array.from(Engine.normalizeProtectedAttemptKeys({
      protectedAttemptKey: 'k1',
      protectedAttemptKeys: ['k2', 'k3']
    })),
    ['k1', 'k2', 'k3']
  )
})

test('17-C: dual-lane concurrent grace protection across synchronized, independent, carryover, cancel, and persistence', () => {
  for (const syncMode of ['synchronized', 'independent']) {
    let cfg = Config.createDefaultConfig()
    cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 1, staggerMs: 0 })
    cfg = Config.addLane(cfg, 1)
    cfg = Config.updateSet(cfg, 0, { periodMs: 60000, repetitions: 1, restMs: 0 })
    cfg.countdownSec = 0
    cfg.graceMs = 10000
    cfg.setSyncMode = syncMode

    const s = Engine.createDrillSession({ id: `17c-protect-${syncMode}`, owner: OWNER, config: cfg, wallNow: WALL })
    Engine.advanceClock(s, sample(0))
    Engine.advanceClock(s, sample(69950))

    const t1 = Engine.selectTouchTarget(s, 69950, { laneNo: 1 })
    const t2 = Engine.selectTouchTarget(s, 69950, { laneNo: 2 })
    assert.ok(t1 && t2 && t1.key !== t2.key)

    // Cross grace boundary (70000ms) to 70050ms with BOTH keys protected -> zero UNRECORDED, still RUNNING.
    const bothKeys = new Set([t1.key, t2.key])
    Engine.advanceClock(s, sample(70050), { protectedAttemptKeys: bothKeys })
    assert.equal(s.state.phase, 'RUNNING', syncMode)
    assert.equal(s.records.filter(r => r.status === RECORD_STATUS.UNRECORDED).length, 0, syncMode)
    assert.equal(s.state.lanes[0].lanePhase, 'ACTIVE', syncMode)
    assert.equal(s.state.lanes[1].lanePhase, 'ACTIVE', syncMode)

    // At 70100ms commit Lane 1 while passing Lane 2 key as still protected (caller Set must not be mutated).
    const remaining = new Set([t2.key])
    const r1 = Engine.recordTouch(s, sample(69950), {
      nowMs: 70100,
      wallNow: WALL + 70100,
      lockedTarget: t1,
      laneNo: 1,
      protectedAttemptKeys: remaining
    })
    assert.equal(r1.ok, true, syncMode)
    assert.equal(r1.record.laneNo, 1)
    assert.equal(r1.record.sampleMs, 69950)
    assert.equal(r1.record.status, RECORD_STATUS.LATE)
    assert.equal(remaining.has(t2.key), true)
    assert.equal(s.state.phase, 'RUNNING', syncMode)
    assert.equal(s.records.filter(r => r.status === RECORD_STATUS.UNRECORDED).length, 0, syncMode)

    // At 70150ms commit Lane 2 with empty protection set -> both LATE, 0 UNRECORDED, FINISHED.
    const r2 = Engine.recordTouch(s, sample(69950), {
      nowMs: 70150,
      wallNow: WALL + 70150,
      lockedTarget: t2,
      laneNo: 2,
      protectedAttemptKeys: new Set()
    })
    assert.equal(r2.ok, true, syncMode)
    assert.equal(r2.record.laneNo, 2)
    assert.equal(r2.record.sampleMs, 69950)
    assert.equal(r2.record.status, RECORD_STATUS.LATE)
    assert.equal(s.records.filter(r => r.status === RECORD_STATUS.UNRECORDED).length, 0, syncMode)
    assert.equal(s.state.phase, 'FINISHED', syncMode)
  }

  // Cancel Lane 1 past grace while keeping Lane 2 protected -> only Lane 1 settles UNRECORDED.
  let cfgCancel = Config.createDefaultConfig()
  cfgCancel = Config.updateLaneSettings(cfgCancel, 1, { swimmerCount: 1, staggerMs: 0 })
  cfgCancel = Config.addLane(cfgCancel, 1)
  cfgCancel = Config.updateSet(cfgCancel, 0, { periodMs: 60000, repetitions: 1, restMs: 0 })
  cfgCancel.countdownSec = 0
  cfgCancel.graceMs = 10000
  const sCancel = Engine.createDrillSession({ id: '17c-cancel-one', owner: OWNER, config: cfgCancel, wallNow: WALL })
  Engine.advanceClock(sCancel, sample(0))
  Engine.advanceClock(sCancel, sample(69950))
  const c1 = Engine.selectTouchTarget(sCancel, 69950, { laneNo: 1 })
  const c2 = Engine.selectTouchTarget(sCancel, 69950, { laneNo: 2 })
  Engine.advanceClock(sCancel, sample(70050), { protectedAttemptKeys: new Set([c1.key, c2.key]) })
  assert.equal(sCancel.records.length, 0)

  // Release Lane 1 only -> advance with [c2.key].
  Engine.advanceClock(sCancel, sample(70080), { protectedAttemptKeys: [c2.key] })
  assert.equal(sCancel.state.phase, 'RUNNING')
  const unrec = sCancel.records.filter(r => r.status === RECORD_STATUS.UNRECORDED)
  assert.equal(unrec.length, 1)
  assert.equal(unrec[0].laneNo, 1)

  const c2Done = Engine.recordTouch(sCancel, sample(69950), {
    nowMs: 70120,
    wallNow: WALL + 70120,
    lockedTarget: c2,
    laneNo: 2
  })
  assert.equal(c2Done.ok, true)
  assert.equal(c2Done.record.laneNo, 2)
  assert.equal(sCancel.state.phase, 'FINISHED')

  // Cross-set carryover: both lanes protected across set 1 -> set 2 transition (restMs: 0).
  let cfgCo = Config.createDefaultConfig()
  cfgCo = Config.updateLaneSettings(cfgCo, 1, { swimmerCount: 1, staggerMs: 0 })
  cfgCo = Config.addLane(cfgCo, 1)
  cfgCo = Config.updateSet(cfgCo, 0, { periodMs: 20000, repetitions: 1, restMs: 0 })
  cfgCo = Config.addSet(cfgCo, 0)
  cfgCo = Config.updateSet(cfgCo, 1, { periodMs: 20000, repetitions: 1, restMs: 0 })
  cfgCo.countdownSec = 0
  cfgCo.graceMs = 5000
  const sCo = Engine.createDrillSession({ id: '17c-carryover', owner: OWNER, config: cfgCo, wallNow: WALL })
  Engine.advanceClock(sCo, sample(0))
  Engine.advanceClock(sCo, sample(24950))
  const co1 = Engine.selectTouchTarget(sCo, 24950, { laneNo: 1 })
  const co2 = Engine.selectTouchTarget(sCo, 24950, { laneNo: 2 })
  assert.equal(co1.setNo, 1)
  assert.equal(co2.setNo, 1)
  Engine.advanceClock(sCo, sample(25050), { protectedAttemptKeys: new Set([co1.key, co2.key]) })
  assert.equal(sCo.records.filter(r => r.status === RECORD_STATUS.UNRECORDED).length, 0)
  assert.equal(sCo.state.phase, 'RUNNING')
  const co1Done = Engine.recordTouch(sCo, sample(24950), {
    nowMs: 25100,
    wallNow: WALL + 25100,
    lockedTarget: co1,
    laneNo: 1,
    protectedAttemptKeys: new Set([co2.key])
  })
  assert.equal(co1Done.ok, true)
  assert.equal(co1Done.record.setNo, 1)
  assert.equal(sCo.records.filter(r => r.status === RECORD_STATUS.UNRECORDED).length, 0)

  // Persistence check: snapshot keeps schemaVersion: 1 and NEVER persists protectedAttemptKeys / protectedAttemptKey.
  const mem = new Map()
  const storage = {
    getStorageSync: k => mem.get(k) ?? '',
    getStorageInfoSync: () => ({ keys: Array.from(mem.keys()) }),
    setStorageSync: (k, v) => mem.set(k, v),
    removeStorageSync: k => mem.delete(k)
  }
  const store = Store.openDrillStore(storage, OWNER)
  assert.equal(store.begin(sCo).ok, true)
  for (const val of mem.values()) {
    if (typeof val === 'string') {
      assert.equal(val.includes('protectedAttemptKey'), false)
      assert.equal(val.includes('protectedAttemptKeys'), false)
    }
  }
  assert.equal(sCo.state.schemaVersion, 1)
  assert.equal(Object.prototype.hasOwnProperty.call(sCo.state, 'protectedAttemptKey'), false)
  assert.equal(Object.prototype.hasOwnProperty.call(sCo.state, 'protectedAttemptKeys'), false)
  store.close()
})

test('17-C Round 2 (P2-04): hold-across-rest set boundary, unmutated full caller Set, NO_CANDIDATE settle, immediate independent DONE, and independent advanceToNextSet', () => {
  const sample = time => ({ time, wall: WALL + time, mode: 'mono', fault: '' })

  // 1. True hold-across-set-boundary with restMs: 5000 and valid graceMs: 10000
  //    (Set 1 depart 0, period 20000, rest 5000 -> Set 2 starts 25000, grace expires 30000).
  let cfgRest = Config.createDefaultConfig()
  cfgRest = Config.updateLaneSettings(cfgRest, 1, { swimmerCount: 1, staggerMs: 0 })
  cfgRest = Config.addLane(cfgRest, 1)
  cfgRest = Config.updateSet(cfgRest, 0, { periodMs: 20000, repetitions: 1, restMs: 5000 })
  cfgRest = Config.addSet(cfgRest, 0)
  cfgRest = Config.updateSet(cfgRest, 1, { periodMs: 20000, repetitions: 1, restMs: 0 })
  cfgRest.countdownSec = 0
  cfgRest.graceMs = 10000

  // Unprotected control: advancing to 30500 (> deadline 20000 + grace 10000 = 30000) expires both lanes UNRECORDED.
  const sRestCtrl = Engine.createDrillSession({ id: '17c-r2-rest-ctrl', owner: OWNER, config: cfgRest, wallNow: WALL })
  assert.equal(sRestCtrl.state.config.graceMs, 10000)
  assert.equal(sRestCtrl.state.config.sets[0].restMs, 5000)
  Engine.advanceClock(sRestCtrl, sample(0))
  Engine.advanceClock(sRestCtrl, sample(24000))
  assert.equal(sRestCtrl.state.phase, 'RESTING')
  const ctrlT1 = Engine.selectTouchTarget(sRestCtrl, 24000, { laneNo: 1 })
  const ctrlT2 = Engine.selectTouchTarget(sRestCtrl, 24000, { laneNo: 2 })
  assert.ok(ctrlT1 && ctrlT2 && ctrlT1.setNo === 1 && ctrlT2.setNo === 1)
  assert.equal(ctrlT1.deadlineMs + sRestCtrl.state.config.graceMs, 30000)
  assert.equal(ctrlT2.deadlineMs + sRestCtrl.state.config.graceMs, 30000)
  Engine.advanceClock(sRestCtrl, sample(30500))
  assert.ok(sRestCtrl.state.activeMs > 30000)
  const ctrlExpired = sRestCtrl.records.filter(r => r.status === RECORD_STATUS.UNRECORDED && r.source === 'auto_grace_expired')
  assert.equal(ctrlExpired.length, 2, 'unprotected control must expire both lanes past deadline + graceMs')

  // Protected run: holding both keys across rest end (25000) and grace expiry (30000) keeps both alive and committable in Set 1.
  const sRest = Engine.createDrillSession({ id: '17c-r2-rest', owner: OWNER, config: cfgRest, wallNow: WALL })
  assert.equal(sRest.state.config.graceMs, 10000)
  assert.equal(sRest.state.config.sets[0].restMs, 5000)
  Engine.advanceClock(sRest, sample(0))
  Engine.advanceClock(sRest, sample(24000)) // inside rest, before rest end (25000) and grace expiry (30000)
  assert.equal(sRest.state.phase, 'RESTING')
  const rt1 = Engine.selectTouchTarget(sRest, 24000, { laneNo: 1 })
  const rt2 = Engine.selectTouchTarget(sRest, 24000, { laneNo: 2 })
  assert.ok(rt1 && rt2 && rt1.setNo === 1 && rt2.setNo === 1)
  assert.equal(rt1.deadlineMs + sRest.state.config.graceMs, 30000)
  assert.equal(rt2.deadlineMs + sRest.state.config.graceMs, 30000)
  Engine.advanceClock(sRest, sample(30500), { protectedAttemptKeys: new Set([rt1.key, rt2.key]) })
  assert.ok(sRest.state.activeMs > 30000)
  assert.equal(sRest.state.lanes[0].setIndex, 1)
  assert.equal(sRest.state.lanes[1].setIndex, 1)
  assert.equal(sRest.records.filter(r => r.status === RECORD_STATUS.UNRECORDED).length, 0)
  assert.equal(sRest.state.phase, 'RUNNING')
  const rr1 = Engine.recordTouch(sRest, sample(24000), {
    nowMs: 30600,
    wallNow: WALL + 30600,
    lockedTarget: rt1,
    laneNo: 1,
    protectedAttemptKeys: new Set([rt2.key])
  })
  assert.equal(rr1.ok, true)
  assert.equal(rr1.record.setNo, 1)
  assert.equal(rr1.record.status, RECORD_STATUS.LATE)
  assert.equal(sRest.records.filter(r => r.status === RECORD_STATUS.UNRECORDED).length, 0)
  const rr2 = Engine.recordTouch(sRest, sample(24000), {
    nowMs: 30650,
    wallNow: WALL + 30650,
    lockedTarget: rt2,
    laneNo: 2,
    protectedAttemptKeys: new Set()
  })
  assert.equal(rr2.ok, true)
  assert.equal(rr2.record.setNo, 1)
  assert.equal(rr2.record.status, RECORD_STATUS.LATE)
  assert.equal(sRest.records.filter(r => r.status === RECORD_STATUS.UNRECORDED).length, 0)

  // 2. Full caller Set (releasing key + remaining key) stays completely unmutated on recordTouch.
  let cfgSet = Config.createDefaultConfig()
  cfgSet = Config.updateLaneSettings(cfgSet, 1, { swimmerCount: 1, staggerMs: 0 })
  cfgSet = Config.addLane(cfgSet, 1)
  cfgSet = Config.updateSet(cfgSet, 0, { periodMs: 60000, repetitions: 1, restMs: 0 })
  cfgSet.countdownSec = 0
  cfgSet.graceMs = 10000
  const sSet = Engine.createDrillSession({ id: '17c-r2-set', owner: OWNER, config: cfgSet, wallNow: WALL })
  Engine.advanceClock(sSet, sample(0))
  Engine.advanceClock(sSet, sample(69950))
  const st1 = Engine.selectTouchTarget(sSet, 69950, { laneNo: 1 })
  const st2 = Engine.selectTouchTarget(sSet, 69950, { laneNo: 2 })
  const callerSet = new Set([st1.key, st2.key])
  Engine.advanceClock(sSet, sample(70050), { protectedAttemptKeys: callerSet })
  const resSet1 = Engine.recordTouch(sSet, sample(69950), {
    nowMs: 70100,
    wallNow: WALL + 70100,
    lockedTarget: st1,
    laneNo: 1,
    protectedAttemptKeys: callerSet
  })
  assert.equal(resSet1.ok, true)
  assert.equal(callerSet.size, 2)
  assert.equal(callerSet.has(st1.key), true)
  assert.equal(callerSet.has(st2.key), true)
  assert.equal(sSet.records.filter(r => r.status === RECORD_STATUS.UNRECORDED).length, 0)
  assert.equal(sSet.state.phase, 'RUNNING')

  // 3. NO_CANDIDATE failure settlement on Lane 1 keeps Lane 2 protected and committable.
  let cfgNc = Config.createDefaultConfig()
  cfgNc = Config.updateLaneSettings(cfgNc, 1, { swimmerCount: 1, staggerMs: 0 })
  cfgNc = Config.addLane(cfgNc, 1)
  cfgNc = Config.updateSet(cfgNc, 0, { periodMs: 60000, repetitions: 1, restMs: 0 })
  cfgNc.countdownSec = 0
  cfgNc.graceMs = 10000
  const sNc = Engine.createDrillSession({ id: '17c-r2-nc', owner: OWNER, config: cfgNc, wallNow: WALL })
  Engine.advanceClock(sNc, sample(0))
  Engine.advanceClock(sNc, sample(69950))
  const nc2 = Engine.selectTouchTarget(sNc, 69950, { laneNo: 2 })
  // Record Lane 1 early so Lane 1 has no remaining candidate, then trigger NO_CANDIDATE past grace.
  const nc1 = Engine.selectTouchTarget(sNc, 69950, { laneNo: 1 })
  Engine.recordTouch(sNc, sample(69950), { nowMs: 69950, wallNow: WALL + 69950, lockedTarget: nc1, laneNo: 1, protectedAttemptKeys: new Set([nc2.key]) })
  const failNc = Engine.recordTouch(sNc, sample(70050), {
    nowMs: 70050,
    wallNow: WALL + 70050,
    laneNo: 1,
    protectedAttemptKeys: new Set([nc2.key])
  })
  assert.equal(failNc.ok, false)
  assert.equal(failNc.reason, 'NO_CANDIDATE')
  assert.equal(sNc.records.filter(r => r.status === RECORD_STATUS.UNRECORDED).length, 0)
  assert.equal(sNc.state.phase, 'RUNNING')
  const nc2Ok = Engine.recordTouch(sNc, sample(69950), { nowMs: 70100, wallNow: WALL + 70100, lockedTarget: nc2, laneNo: 2 })
  assert.equal(nc2Ok.ok, true)
  assert.equal(sNc.state.phase, 'FINISHED')

  // 4. Independent mode marks Lane 1 DONE immediately upon commit while session stays RUNNING until Lane 2 commits.
  let cfgInd = Config.createDefaultConfig()
  cfgInd.setSyncMode = 'independent'
  cfgInd = Config.updateLaneSettings(cfgInd, 1, { swimmerCount: 1, staggerMs: 0 })
  cfgInd = Config.addLane(cfgInd, 1)
  cfgInd = Config.updateSet(cfgInd, 0, { periodMs: 60000, repetitions: 1, restMs: 0 })
  cfgInd.countdownSec = 0
  cfgInd.graceMs = 10000
  const sInd = Engine.createDrillSession({ id: '17c-r2-ind', owner: OWNER, config: cfgInd, wallNow: WALL })
  Engine.advanceClock(sInd, sample(0))
  Engine.advanceClock(sInd, sample(69950))
  const it1 = Engine.selectTouchTarget(sInd, 69950, { laneNo: 1 })
  const it2 = Engine.selectTouchTarget(sInd, 69950, { laneNo: 2 })
  Engine.advanceClock(sInd, sample(70050), { protectedAttemptKeys: new Set([it1.key, it2.key]) })
  const ir1 = Engine.recordTouch(sInd, sample(69950), {
    nowMs: 70100,
    wallNow: WALL + 70100,
    lockedTarget: it1,
    laneNo: 1,
    protectedAttemptKeys: new Set([it2.key])
  })
  assert.equal(ir1.ok, true)
  assert.equal(sInd.state.lanes[0].lanePhase, 'DONE', 'Lane 1 must become DONE immediately without waiting 1 tick')
  assert.equal(sInd.state.lanes[1].lanePhase, 'ACTIVE')
  assert.equal(sInd.state.phase, 'RUNNING')
  const ir2 = Engine.recordTouch(sInd, sample(69950), {
    nowMs: 70150,
    wallNow: WALL + 70150,
    lockedTarget: it2,
    laneNo: 2,
    protectedAttemptKeys: new Set()
  })
  assert.equal(ir2.ok, true)
  assert.equal(sInd.state.lanes[1].lanePhase, 'DONE')
  assert.equal(sInd.state.phase, 'FINISHED')

  // 5. Independent advanceToNextSet on Lane 1 preserves Lane 2 protected open attempt without blocking Lane 1.
  let cfgAdv = Config.createDefaultConfig()
  cfgAdv.setSyncMode = 'independent'
  cfgAdv = Config.updateLaneSettings(cfgAdv, 1, { swimmerCount: 1, staggerMs: 0 })
  cfgAdv = Config.addLane(cfgAdv, 1)
  cfgAdv = Config.updateSet(cfgAdv, 0, { periodMs: 60000, repetitions: 1, restMs: 0 })
  cfgAdv = Config.addSet(cfgAdv, 0)
  cfgAdv = Config.updateSet(cfgAdv, 1, { periodMs: 60000, repetitions: 1, restMs: 0 })
  cfgAdv.countdownSec = 0
  cfgAdv.graceMs = 10000
  const sAdv = Engine.createDrillSession({ id: '17c-r2-adv', owner: OWNER, config: cfgAdv, wallNow: WALL })
  Engine.advanceClock(sAdv, sample(0))
  Engine.advanceClock(sAdv, sample(30000))
  const at2 = Engine.selectTouchTarget(sAdv, 30000, { laneNo: 2 })
  const advRes = Engine.advanceToNextSet(sAdv, 30000, WALL + 30000, {
    laneNo: 1,
    protectedAttemptKeys: new Set([at2.key])
  })
  assert.equal(advRes.ok, true)
  assert.equal(sAdv.state.lanes[0].setIndex, 1)
  assert.equal(sAdv.state.lanes[1].setIndex, 0)
  const at2Done = Engine.recordTouch(sAdv, sample(30000), { nowMs: 30050, wallNow: WALL + 30050, lockedTarget: at2, laneNo: 2 })
  assert.equal(at2Done.ok, true)
  assert.equal(at2Done.record.laneNo, 2)
  assert.equal(at2Done.record.setNo, 1)
})
