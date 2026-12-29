const test = require('node:test')
const assert = require('node:assert/strict')
const Config = require('../../miniprogram/training-assistant/core/drill-config')
const Engine = require('../../miniprogram/training-assistant/core/drill-engine')
const Records = require('../../miniprogram/training-assistant/core/drill-records')

const OWNER = { account: 'coach-1', scope: 'club-1' }
const WALL = Date.UTC(2026, 11, 20, 8, 0, 0)
const sample = (time, wall = WALL + time) => ({ time, wall, mode: 'monotonic', fault: '' })

function makeSession(swimmerCount = 3, staggerMs = 5000, periodMs = 60000, reps = 6, graceMs = 10000) {
  let cfg = Config.createDefaultConfig()
  cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount, staggerMs })
  cfg = Config.updateSet(cfg, 0, { periodMs, repetitions: reps, restMs: 0 })
  cfg.countdownSec = 0
  cfg.graceMs = graceMs
  return Engine.createDrillSession({ id: 'rec-test', owner: OWNER, config: cfg, wallNow: WALL })
}

test('candidate ranking places OVERDUE swimmers first and uses departure order when no history exists', () => {
  const session = makeSession(3, 5000, 60000, 5, 10000)
  Engine.advanceClock(session, sample(20000))
  const e1 = Records.evaluateLaneSwimmers(session.state.lanes[0], session.state.config, session.records, 20000)
  assert.equal(e1.defaultCandidate.slotNo, 1)
  assert.deepEqual(e1.candidates.map(c => c.slotNo), [1, 2, 3])

  // Record swimmer 2 fast and advance past swimmer 1 deadline (60000).
  Engine.recordTouch(session, sample(40000), { slotNo: 2 }) // net 35000
  Engine.advanceClock(session, sample(62000))
  const e2 = Records.evaluateLaneSwimmers(session.state.lanes[0], session.state.config, session.records, 62000)
  assert.equal(e2.defaultCandidate.slotNo, 1)
  assert.equal(e2.defaultCandidate.isOverdue, true)
  assert.equal(e2.defaultCandidate.overtimeMs, 2000)
})

test('dynamic pace median (last 3-5 valid rounds) prioritizes faster overtaking swimmer', () => {
  const session = makeSession(2, 5000, 60000, 6, 10000)
  Engine.advanceClock(session, sample(0))

  // Build 4 rounds of history: slot 1 swims ~52s, slot 2 swims ~38s (starts 5s later, arrives ~9s earlier!).
  for (let r = 1; r <= 4; r++) {
    const base = (r - 1) * 60000
    Engine.recordTouch(session, sample(base + 5000 + 38000), { slotNo: 2 }) // net 38000
    Engine.recordTouch(session, sample(base + 52000), { slotNo: 1 }) // net 52000
  }

  assert.equal(Records.computeSwimmerPaceMedian(session.records, { setIndex: 0, laneNo: 1, slotNo: 1 }), 52000)
  assert.equal(Records.computeSwimmerPaceMedian(session.records, { setIndex: 0, laneNo: 1, slotNo: 2 }), 38000)

  // In round 5 (base 240000), at t=260000 both are swimming; slot 2 ETA (245000+38000=283000) < slot 1 ETA (292000).
  const evalR5 = Records.evaluateLaneSwimmers(session.state.lanes[0], session.state.config, session.records, 260000)
  assert.equal(evalR5.defaultCandidate.slotNo, 2)
})

test('skip, undo (including linked MISSED rollback), and same-lane overtaking reassignment recalculate netMs from target start', () => {
  const session = makeSession(3, 5000, 60000, 5, null)
  Engine.advanceClock(session, sample(0))

  // Skip swimmer 1 round 1.
  const skipped = Engine.skipCandidate(session, 10000, WALL + 10000)
  assert.equal(skipped.ok, true)
  assert.equal(skipped.record.status, RECORD_STATUS_SKIPPED())
  assert.equal(session.state.lanes[0].nextRoundBySlot[0], 2)

  // Undo skip restores swimmer 1 back to round 1.
  const undoneSkip = Engine.undoLastRecord(session, 11000, WALL + 11000)
  assert.equal(undoneSkip.ok, true)
  assert.equal(undoneSkip.revoked.status, Records.RECORD_STATUS.REVOKED)
  assert.equal(session.state.lanes[0].nextRoundBySlot[0], 1)

  // Late touch for swimmer 1 at 75000 (< next deadline 120000) continues R2 without skipping.
  const lateCont = Engine.recordTouch(session, sample(75000), { slotNo: 1 })
  assert.equal(lateCont.missedRecords.length, 0)
  assert.equal(session.state.lanes[0].nextRoundBySlot[0], 2)
  assert.equal(Engine.undoLastRecord(session, 76000, WALL + 76000).ok, true)
  assert.equal(session.state.lanes[0].nextRoundBySlot[0], 1)

  // Late touch for swimmer 1 at 125000 (>= next deadline 120000) triggers R2 MISSED.
  const late = Engine.recordTouch(session, sample(125000), { slotNo: 1 })
  assert.equal(late.missedRecords.length, 1)
  assert.equal(session.state.lanes[0].nextRoundBySlot[0], 3)

  // Undo revokes BOTH the late record AND linked missed record, restoring round 1.
  const undoneLate = Engine.undoLastRecord(session, 126000, WALL + 126000)
  assert.equal(undoneLate.ok, true)
  assert.equal(undoneLate.revokedMissed.length, 1)
  assert.equal(undoneLate.revokedMissed[0].status, Records.RECORD_STATUS.REVOKED)
  assert.equal(session.state.lanes[0].nextRoundBySlot[0], 1)

  // Overtaking correction in a fresh session (monotonic activeMs).
  const ovSession = makeSession(3, 5000, 60000, 5, null)
  Engine.advanceClock(ovSession, sample(0))
  const wrong = Engine.recordTouch(ovSession, sample(50000), { slotNo: 1 })
  assert.equal(wrong.record.netMs, 50000)
  const reassigned = Engine.reassignTouchRecord(ovSession, {
    recordId: wrong.record.id,
    targetSlotNo: 2,
    activeMs: 51000,
    wallNow: WALL + 51000
  })
  assert.equal(reassigned.ok, true)
  assert.equal(reassigned.revoked.status, Records.RECORD_STATUS.REVOKED)
  assert.equal(reassigned.record.slotNo, 2)
  assert.equal(reassigned.record.sampleMs, 50000)
  assert.equal(reassigned.record.plannedStartMs, 5000)
  assert.equal(reassigned.record.netMs, 45000)
  assert.equal(reassigned.record.overtimeMs, 0)
  assert.equal(ovSession.state.lanes[0].nextRoundBySlot[0], 1)
  assert.equal(ovSession.state.lanes[0].nextRoundBySlot[1], 2)

  // Cannot reassign if sampleMs is earlier than target swimmer's start (slot 3 starts at 10000, sampleMs=8000).
  const earlySession = makeSession(3, 5000, 60000, 5, null)
  Engine.advanceClock(earlySession, sample(0))
  const early = Engine.recordTouch(earlySession, sample(8000), { slotNo: 1 })
  const invalidReassign = Engine.reassignTouchRecord(earlySession, {
    recordId: early.record.id,
    targetSlotNo: 3,
    activeMs: 9000,
    wallNow: WALL + 9000
  })
  assert.equal(invalidReassign.ok, false)
  assert.equal(invalidReassign.reason, 'SAMPLE_BEFORE_TARGET_START')
})

function RECORD_STATUS_SKIPPED() {
  return Records.RECORD_STATUS.SKIPPED
}

test('computeSwimmerSetStats calculates average, best, worst, and spread accurately', () => {
  const session = makeSession(1, 0, 60000, 5, 10000)
  Engine.advanceClock(session, sample(0))
  Engine.recordTouch(session, sample(50000))
  Engine.recordTouch(session, sample(60000 + 54000))
  Engine.recordTouch(session, sample(120000 + 52000))

  const stats = Records.computeSwimmerSetStats(session.records, 0, 1, 1)
  assert.equal(stats.validCount, 3)
  assert.equal(stats.bestNetMs, 50000)
  assert.equal(stats.worstNetMs, 54000)
  assert.equal(stats.avgNetMs, 52000)
  assert.equal(stats.spreadMs, 4000)
})

// --- v2.0.16 P1/P2/UI High-Risk Regression Tests ---

const SendOff = require('../../miniprogram/training-assistant/core/send-off')
const { scoreWords } = require('../../miniprogram/training-assistant/audio/cues')

test('UI-8: all_lanes smart tracking lets single-button taps record lane 1 / 2 / 3 alternating without switching focus lane', () => {
  let cfg = Config.createDefaultConfig()
  cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 1, staggerMs: 0 })
  cfg = Config.setLaneCount(cfg, 3, 1)
  cfg = Config.updateSet(cfg, 0, { periodMs: 60000, repetitions: 2, restMs: 0 })
  cfg = Config.setLaneOverride(cfg, 0, 2, { periodMs: 70000 })
  cfg = Config.setLaneOverride(cfg, 0, 3, { periodMs: 80000 })
  cfg.countdownSec = 0
  cfg.touchScope = 'all_lanes'

  const s = Engine.createDrillSession({ id: 'pool-smart', owner: OWNER, config: cfg, wallNow: WALL })
  Engine.advanceClock(s, sample(0))
  // Without history, ETA = 0.8 * periodMs -> Lane 1 (48s), Lane 2 (56s), Lane 3 (64s).
  assert.equal(s.state.focusLaneNo, 1)
  const t1 = Engine.recordTouch(s, sample(46000))
  assert.equal(t1.record.laneNo, 1)
  assert.equal(t1.record.netMs, 46000)

  const t2 = Engine.recordTouch(s, sample(55000))
  assert.equal(t2.record.laneNo, 2)
  assert.equal(t2.record.netMs, 55000)

  const t3 = Engine.recordTouch(s, sample(63000))
  assert.equal(t3.record.laneNo, 3)
  assert.equal(t3.record.netMs, 63000)
  assert.equal(s.state.focusLaneNo, 1, 'focus lane stayed 1 with zero manual lane switching')
})

test('UI-8: pool candidate ranking puts OVERDUE first, then faster dynamic ETA, then deadline/lane/slot', () => {
  let cfg = Config.createDefaultConfig()
  cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 1, staggerMs: 0 })
  cfg = Config.addLane(cfg, 1)
  cfg = Config.updateSet(cfg, 0, { periodMs: 60000, repetitions: 4, restMs: 0 })
  cfg.countdownSec = 0
  const s = Engine.createDrillSession({ id: 'pool-rank', owner: OWNER, config: cfg, wallNow: WALL })
  Engine.advanceClock(s, sample(0))
  // Round 1: lane 2 is much faster (35s) than lane 1 (55s).
  Engine.recordTouch(s, sample(35000), { laneNo: 2, slotNo: 1 })
  Engine.recordTouch(s, sample(55000), { laneNo: 1, slotNo: 1 })

  // Round 2 at 70000: lane 2 ETA = 95000 < lane 1 ETA = 115000 -> lane 2 picked first!
  Engine.advanceClock(s, sample(70000))
  assert.equal(Records.evaluatePoolCandidates(s, 70000).poolDefaultCandidate.laneNo, 2)

  // At 121000, lane 2 already finished R2 at 95000, so lane 1 is overdue -> lane 1 picked first.
  Engine.recordTouch(s, sample(95000), { laneNo: 2, slotNo: 1 })
  Engine.advanceClock(s, sample(121000))
  const poolLate = Records.evaluatePoolCandidates(s, 121000).poolDefaultCandidate
  assert.equal(poolLate.laneNo, 1)
  assert.equal(poolLate.isOverdue, true)
})

test('UI-8: cross-lane reassignment keeps original sampleMs and recomputes netMs/overtimeMs from destination lane start and period', () => {
  let cfg = Config.createDefaultConfig()
  cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 2, staggerMs: 5000 })
  cfg = Config.addLane(cfg, 1)
  cfg = Config.updateSet(cfg, 0, { periodMs: 60000, repetitions: 2, restMs: 0 })
  cfg = Config.setLaneOverride(cfg, 0, 2, { periodMs: 50000 })
  cfg.countdownSec = 0
  cfg.graceMs = null

  const s = Engine.createDrillSession({ id: 'cross-reassign', owner: OWNER, config: cfg, wallNow: WALL })
  Engine.advanceClock(s, sample(0))
  const wrong = Engine.recordTouch(s, sample(56000), { laneNo: 1, slotNo: 1 })
  assert.equal(wrong.record.netMs, 56000)

  // Reassign to lane 2 slot 2 (starts at 5000, period 50000 => net 51000, overtime 1000, LATE!).
  const reassigned = Engine.reassignTouchRecord(s, {
    recordId: wrong.record.id,
    targetLaneNo: 2,
    targetSlotNo: 2,
    activeMs: 57000,
    wallNow: WALL + 57000
  })
  assert.equal(reassigned.ok, true)
  assert.equal(reassigned.revoked.status, Records.RECORD_STATUS.REVOKED)
  assert.equal(reassigned.record.laneNo, 2)
  assert.equal(reassigned.record.slotNo, 2)
  assert.equal(reassigned.record.sampleMs, 56000)
  assert.equal(reassigned.record.plannedStartMs, 5000)
  assert.equal(reassigned.record.netMs, 51000)
  assert.equal(reassigned.record.overtimeMs, 1000)
  assert.equal(reassigned.record.status, Records.RECORD_STATUS.LATE)
  assert.deepEqual(reassigned.missedRecords.map(r => r.round), [], '56000 < R2 deadline 105000 continues R2 without MISSED')
  assert.equal(s.state.lanes[0].nextRoundBySlot[0], 1)
  assert.equal(s.state.lanes[1].nextRoundBySlot[1], 2)
})

test('P1-10: non-enumerable _paceCache provides O(1) lookups matching full scan and invalidates on revision change', () => {
  const s = makeSession(2, 5000, 60000, 8, 10000)
  Engine.advanceClock(s, sample(0))
  for (let r = 1; r <= 6; r++) {
    const base = (r - 1) * 60000
    Engine.recordTouch(s, sample(base + 40000 + r * 1000), { slotNo: 1 })
  }
  const idx1 = Records.getSessionPaceIndex(s)
  const idx2 = Records.getSessionPaceIndex(s)
  assert.equal(idx1, idx2, 'same revision reuses cached index')
  // Verify cache is non-enumerable so JSON serialization never leaks it.
  assert.equal(Object.keys(s).includes('_paceCache'), false)
  const expected = Records.computeSwimmerPaceMedian(s.records, { setIndex: 0, laneNo: 1, slotNo: 1 })
  assert.equal(idx1.getPaceMedian(0, 1, 1), expected)

  Engine.recordTouch(s, sample(6 * 60000 + 30000), { slotNo: 1 })
  const idx3 = Records.getSessionPaceIndex(s)
  assert.notEqual(idx3, idx1, 'revision change rebuilds index')
  assert.equal(idx3.getPaceMedian(0, 1, 1), Records.computeSwimmerPaceMedian(s.records, { setIndex: 0, laneNo: 1, slotNo: 1 }))
})

test('P1-11: formatScoreMs matches frozen scoreWords Math.round(ms/10) across rounding & carry boundaries', () => {
  const samples = [0, 4, 5, 9, 10, 994, 995, 59994, 59995, 59996, 87554, 87555, 3600005]
  for (const ms of samples) {
    const formatted = SendOff.formatScoreMs(ms, true)
    const hundredths = Math.round(ms / 10)
    const expectedCs = String(hundredths % 100).padStart(2, '0')
    assert.ok(formatted.endsWith('.' + expectedCs), `ms=${ms} formatted=${formatted} expectedCs=${expectedCs}`)
    // Ensure scoreWords ends with the exact same centisecond digits.
    const words = scoreWords(ms)
    const wordCs = words.slice(-2).join('')
    assert.equal(wordCs, expectedCs, `ms=${ms} scoreWords cs=${wordCs}`)
  }
  assert.equal(SendOff.formatScoreMs(59996, true), '01:00.00')
  assert.equal(SendOff.formatTenthsMs(17490, { round: false }), '00:17.4')
  assert.equal(SendOff.formatTenthsMs(86440, { round: true }), '01:26.4')
  assert.equal(SendOff.formatTenthsMs(86460, { round: true }), '01:26.5')
})

test('P2-03: toPreferencesPayload persists masked minimal bindings and drops missing teamId', () => {
  let cfg = Config.createDefaultConfig()
  cfg = Config.assignSwimmerToSlot(cfg, 1, 1, { id: 'a1', name: '张明', teamId: 't1' }).config
  cfg = Config.assignSwimmerToSlot(cfg, 1, 2, { id: 'a2', name: '欧阳修', teamId: 't1' }).config
  cfg = Config.assignSwimmerToSlot(cfg, 1, 3, { id: 'a3', name: '王五', teamId: '' }).config
  const payload = Config.toPreferencesPayload(cfg, 't1')
  assert.deepEqual(payload.config.lanes[0].slots[0], { slotNo: 1, athleteId: 'a1', teamId: 't1', name: '张*' })
  assert.deepEqual(payload.config.lanes[0].slots[1], { slotNo: 2, athleteId: 'a2', teamId: 't1', name: '欧*修' })
  assert.deepEqual(payload.config.lanes[0].slots[2], { slotNo: 3, athleteId: '', teamId: '', name: '3号' })

  const sanitized = Config.sanitizeConfigSlotsForAuth(cfg, teamId => teamId === 'other')
  assert.equal(sanitized.changed, true)
  assert.equal(sanitized.config.lanes[0].slots[0].athleteId, '')
  assert.equal(sanitized.config.lanes[0].slots[0].name, '1号')
})

// --- v2.0.16 Round-2 High-Risk Counterexample Tests (P0-07, P1-03) ---

test('P0-07: cross-lane reassign after grace expiry rescues lane 2 R1 (65s/+5s LATE) with zero duplicate UNRECORDED and continues R2', () => {
  let cfg = Config.createDefaultConfig()
  cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 1, staggerMs: 0 })
  cfg = Config.addLane(cfg, 1)
  cfg = Config.updateSet(cfg, 0, { periodMs: 60000, repetitions: 3, restMs: 0 })
  cfg.countdownSec = 0
  cfg.graceMs = 10000

  const s = Engine.createDrillSession({ id: 'p07-rescue', owner: OWNER, config: cfg, wallNow: WALL })
  Engine.advanceClock(s, sample(0))

  // Mistakenly record 65000ms touch on Lane 1 R1 (< next deadline 120000, continues R2).
  const wrong = Engine.recordTouch(s, sample(65000), { laneNo: 1, slotNo: 1 })
  assert.equal(wrong.ok, true)
  assert.equal(wrong.record.laneNo, 1)
  assert.equal(wrong.record.round, 1)
  assert.equal(wrong.missedRecords.length, 0)

  // At 70050ms, Lane 2 R1 expires past grace (70000ms) -> auto UNRECORDED, Lane 2 cursor advances to R2.
  Engine.advanceClock(s, sample(70050))
  assert.equal(s.state.lanes[1].nextRoundBySlot[0], 2)
  assert.equal(s.records.filter(r => r.laneNo === 2 && r.round === 1 && r.status === Records.RECORD_STATUS.UNRECORDED).length, 1)

  // At 71000ms, coach reassigns Lane 1's 65000ms record back to Lane 2!
  const reassigned = Engine.reassignTouchRecord(s, {
    recordId: wrong.record.id,
    targetLaneNo: 2,
    targetSlotNo: 1,
    activeMs: 71000,
    wallNow: WALL + 71000
  })
  assert.equal(reassigned.ok, true)
  assert.equal(reassigned.rescued, true)
  assert.equal(reassigned.revoked.status, Records.RECORD_STATUS.REVOKED)
  assert.equal(reassigned.record.laneNo, 2)
  assert.equal(reassigned.record.round, 1)
  assert.equal(reassigned.record.sampleMs, 65000)
  assert.equal(reassigned.record.netMs, 65000)
  assert.equal(reassigned.record.overtimeMs, 5000)
  assert.equal(reassigned.record.status, Records.RECORD_STATUS.LATE)
  assert.deepEqual(reassigned.missedRecords.map(r => r.round), [])
  assert.equal(s.state.lanes[1].nextRoundBySlot[0], 2)

  // Zero active UNRECORDED for Lane 2 R1 alongside valid LATE score.
  const activeLane2R1 = s.records.filter(r => r.laneNo === 2 && r.round === 1 && r.status !== Records.RECORD_STATUS.REVOKED)
  assert.equal(activeLane2R1.length, 1)
  assert.equal(activeLane2R1[0].status, Records.RECORD_STATUS.LATE)

  // Lane 1 R1 was revoked cleanly (settled to UNRECORDED at 71000 > grace 70000) with zero linked MISSED records.
  assert.equal(s.state.lanes[0].nextRoundBySlot[0], 2)
  assert.equal(s.records.some(r => r.laneNo === 1 && r.round === 1 && r.status === Records.RECORD_STATUS.UNRECORDED), true)
  assert.equal(s.records.filter(r => r.linkedToRecordId === wrong.record.id).length, 0)
})

test('P1-03: independent mode undo and reassign on DONE lane reopen lane to ACTIVE and restore candidate', () => {
  let cfg = Config.createDefaultConfig()
  cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 1, staggerMs: 0 })
  cfg = Config.addLane(cfg, 1)
  cfg = Config.updateSet(cfg, 0, { periodMs: 20000, repetitions: 1, restMs: 0 })
  cfg = Config.setLaneOverride(cfg, 0, 2, { periodMs: 60000 })
  cfg.countdownSec = 0
  cfg.graceMs = 10000
  cfg.setSyncMode = 'independent'

  const s = Engine.createDrillSession({ id: 'p103-reopen', owner: OWNER, config: cfg, wallNow: WALL })
  Engine.advanceClock(s, sample(0))
  // Finish lane 1 at 18000ms; at 20000ms lane 1 enters DONE while lane 2 is still ACTIVE.
  const t1 = Engine.recordTouch(s, sample(18000), { laneNo: 1, slotNo: 1 })
  Engine.advanceClock(s, sample(20000))
  assert.equal(s.state.lanes[0].lanePhase, 'DONE')
  assert.equal(s.state.lanes[1].lanePhase, 'ACTIVE')

  // Undo lane 1 record while lane 1 is DONE (still within grace 30000ms) -> lane 1 MUST reopen to ACTIVE!
  const undone = Engine.undoLastRecord(s, 21000, WALL + 21000, { laneNo: 1 })
  assert.equal(undone.ok, true)
  assert.equal(s.state.lanes[0].lanePhase, 'ACTIVE')
  assert.equal(s.state.lanes[0].nextRoundBySlot[0], 1)
  const cand = Engine.selectTouchTarget(s, 21000, { laneNo: 1 })
  assert.ok(cand && cand.laneNo === 1 && cand.round === 1)

  // Re-record lane 1 at 22000ms -> back to DONE; then reassign lane 1's record to lane 2 -> lane 1 reopens again!
  const t1Again = Engine.recordTouch(s, sample(22000), { laneNo: 1, slotNo: 1 })
  assert.equal(s.state.lanes[0].lanePhase, 'DONE')
  const moved = Engine.reassignTouchRecord(s, {
    recordId: t1Again.record.id,
    targetLaneNo: 2,
    targetSlotNo: 1,
    activeMs: 23000,
    wallNow: WALL + 23000
  })
  assert.equal(moved.ok, true)
  assert.equal(s.state.lanes[0].lanePhase, 'ACTIVE')
  assert.ok(Engine.selectTouchTarget(s, 23000, { laneNo: 1 }))
  assert.ok(t1.ok)
})

// --- v2.0.17 17-A: Net-Time Performance Status & Live Chasing Semantics ---

test('17-A: getPerformanceStatus / getPerformanceOvertimeMs / getScheduleLagMs handle chase chain, boundary, repeat overtime, non-timing, and malformed fields', () => {
  const RS = Records.RECORD_STATUS
  // Classic 3-round chase chain on 30s period:
  const r2Late = Records.createDrillRecord({ status: RS.LATE, periodMs: 30000, netMs: 32840, overtimeMs: 2840 })
  const r3ChaseOk = Records.createDrillRecord({ status: RS.LATE, periodMs: 30000, netMs: 29000, overtimeMs: 1840 })
  const r4ChaseOk = Records.createDrillRecord({ status: RS.LATE, periodMs: 30000, netMs: 29000, overtimeMs: 840 })
  assert.equal(Records.getPerformanceStatus(r2Late), RS.LATE)
  assert.equal(Records.getPerformanceOvertimeMs(r2Late), 2840)
  assert.equal(Records.getScheduleLagMs(r2Late), 2840)
  assert.equal(Records.getPerformanceStatus(r3ChaseOk), RS.COMPLETED)
  assert.equal(Records.getPerformanceOvertimeMs(r3ChaseOk), 0)
  assert.equal(Records.getScheduleLagMs(r3ChaseOk), 1840)
  assert.equal(Records.getPerformanceStatus(r4ChaseOk), RS.COMPLETED)
  assert.equal(Records.getPerformanceOvertimeMs(r4ChaseOk), 0)
  assert.equal(Records.getScheduleLagMs(r4ChaseOk), 840)

  // Exact period boundary (netMs === periodMs) is COMPLETED with zero performance overtime.
  const rExact = Records.createDrillRecord({ status: RS.LATE, periodMs: 30000, netMs: 30000, overtimeMs: 1840 })
  assert.equal(Records.getPerformanceStatus(rExact), RS.COMPLETED)
  assert.equal(Records.getPerformanceOvertimeMs(rExact), 0)
  assert.equal(Records.getScheduleLagMs(rExact), 1840)

  // Repeat net overtime while chasing reports net excess (1000ms), NOT schedule lag (3840ms).
  const rRepeatLate = Records.createDrillRecord({ status: RS.LATE, periodMs: 30000, netMs: 31000, overtimeMs: 3840 })
  assert.equal(Records.getPerformanceStatus(rRepeatLate), RS.LATE)
  assert.equal(Records.getPerformanceOvertimeMs(rRepeatLate), 1000)
  assert.equal(Records.getScheduleLagMs(rRepeatLate), 3840)

  // Non-timing statuses pass through untouched with 0 overtime/lag.
  for (const st of [RS.REVOKED, RS.MISSED, RS.SKIPPED, RS.UNRECORDED]) {
    const rec = Records.createDrillRecord({ status: st, periodMs: 30000, netMs: 29000, overtimeMs: 1840 })
    assert.equal(Records.getPerformanceStatus(rec), st)
    assert.equal(Records.getPerformanceOvertimeMs(rec), 0)
    assert.equal(Records.getScheduleLagMs(rec), 0)
  }

  // Malformed netMs/periodMs fall back to raw status and 0 overtime.
  assert.equal(Records.getPerformanceStatus({ status: RS.LATE, netMs: null, periodMs: 30000, overtimeMs: 500 }), RS.LATE)
  assert.equal(Records.getPerformanceStatus({ status: RS.LATE, netMs: -1, periodMs: 30000, overtimeMs: 500 }), RS.LATE)
  assert.equal(Records.getPerformanceStatus({ status: RS.LATE, netMs: 29000, periodMs: 0, overtimeMs: 500 }), RS.LATE)
  assert.equal(Records.getPerformanceOvertimeMs({ status: RS.LATE, netMs: null, periodMs: 30000 }), 0)
  assert.equal(Records.getScheduleLagMs({ status: RS.LATE, overtimeMs: -5 }), 0)
  assert.equal(Records.getPerformanceStatus(null), undefined)
  assert.equal(Records.getPerformanceOvertimeMs(null), 0)
  assert.equal(Records.getScheduleLagMs(null), 0)
})

test('17-A: computeOverviewStats and computeSwimmerSetStats classify chasing net-ok rounds as completed and preserve non-timing counts', () => {
  const RS = Records.RECORD_STATUS
  const records = [
    Records.createDrillRecord({ id: 'r1', setIndex: 0, laneNo: 1, slotNo: 1, round: 1, status: RS.COMPLETED, periodMs: 30000, netMs: 24640, overtimeMs: 0 }),
    Records.createDrillRecord({ id: 'r2', setIndex: 0, laneNo: 1, slotNo: 1, round: 2, status: RS.LATE, periodMs: 30000, netMs: 32840, overtimeMs: 2840 }),
    Records.createDrillRecord({ id: 'r3', setIndex: 0, laneNo: 1, slotNo: 1, round: 3, status: RS.LATE, periodMs: 30000, netMs: 29000, overtimeMs: 1840 }),
    Records.createDrillRecord({ id: 'r4', setIndex: 0, laneNo: 1, slotNo: 1, round: 4, status: RS.LATE, periodMs: 30000, netMs: 30000, overtimeMs: 840 }),
    Records.createDrillRecord({ id: 'r5', setIndex: 0, laneNo: 1, slotNo: 1, round: 5, status: RS.MISSED, periodMs: 30000, netMs: null, overtimeMs: 0 }),
    Records.createDrillRecord({ id: 'r6', setIndex: 0, laneNo: 1, slotNo: 1, round: 6, status: RS.SKIPPED, periodMs: 30000, netMs: null, overtimeMs: 0 }),
    Records.createDrillRecord({ id: 'r7', setIndex: 0, laneNo: 1, slotNo: 1, round: 7, status: RS.UNRECORDED, periodMs: 30000, netMs: null, overtimeMs: 0 }),
    Records.createDrillRecord({ id: 'r8', setIndex: 0, laneNo: 1, slotNo: 1, round: 8, status: RS.REVOKED, periodMs: 30000, netMs: 35000, overtimeMs: 5000 })
  ]
  assert.deepEqual(Records.computeOverviewStats(records), {
    completed: 3,
    late: 1,
    missed: 1,
    skipped: 1,
    unrecorded: 1,
    revoked: 1
  })
  const stats = Records.computeSwimmerSetStats(records, 0, 1, 1)
  assert.equal(stats.validCount, 4)
  assert.equal(stats.lateCount, 1)
  assert.equal(stats.missedCount, 1)
  assert.equal(stats.skippedCount, 1)
  assert.equal(stats.unrecordedCount, 1)
})

test('17-A: evaluateLaneSwimmers keeps isOverdue for ranking while separating isNetOverdue and netOvertimeMs (including carryover)', () => {
  const s = makeSession(2, 5000, 30000, 4, 10000)
  Engine.advanceClock(s, sample(0))
  Engine.recordTouch(s, sample(24640), { slotNo: 1 })
  Engine.recordTouch(s, sample(62840), { slotNo: 1 }) // R2 LATE, net 32840, overtime 2840
  Engine.recordTouch(s, sample(31000), { slotNo: 2 }) // slot 2 R1 completed (start 5000, net 26000)
  Engine.recordTouch(s, sample(61000), { slotNo: 2 }) // slot 2 R2 completed (start 35000, net 26000)

  // At 90500ms: slot 1 R3 deadline 90000 passed (isOverdue=true), liveNet=90500-62840=27660 <= 30000 (isNetOverdue=false).
  // slot 2 R3 starts 65000, deadline 95000 -> slot 1 still ranks first because isOverdue=true!
  const evChase = Records.evaluateLaneSwimmers(s.state.lanes[0], s.state.config, s.records, 90500, {
    openAttempts: s.state.openAttempts,
    sessionId: s.state.id,
    paceIndex: Records.getSessionPaceIndex(s)
  })
  const slot1Chase = evChase.rows.find(r => r.slotNo === 1)
  assert.equal(evChase.defaultCandidate.slotNo, 1)
  assert.equal(slot1Chase.isOverdue, true)
  assert.equal(slot1Chase.overtimeMs, 500)
  assert.equal(slot1Chase.liveNetMs, 27660)
  assert.equal(slot1Chase.isNetOverdue, false)
  assert.equal(slot1Chase.netOvertimeMs, 0)

  // Exact boundary 92840ms: liveNet === periodMs (30000) -> isNetOverdue=false.
  const evEq = Records.evaluateLaneSwimmers(s.state.lanes[0], s.state.config, s.records, 92840, {
    openAttempts: s.state.openAttempts,
    sessionId: s.state.id,
    paceIndex: Records.getSessionPaceIndex(s)
  })
  const slot1Eq = evEq.rows.find(r => r.slotNo === 1)
  assert.equal(slot1Eq.isOverdue, true)
  assert.equal(slot1Eq.liveNetMs, 30000)
  assert.equal(slot1Eq.isNetOverdue, false)
  assert.equal(slot1Eq.netOvertimeMs, 0)

  // At 93100ms: liveNet=30260 > 30000 -> isNetOverdue=true, netOvertimeMs=260 (overtimeMs=3100).
  const evLate = Records.evaluateLaneSwimmers(s.state.lanes[0], s.state.config, s.records, 93100, {
    openAttempts: s.state.openAttempts,
    sessionId: s.state.id,
    paceIndex: Records.getSessionPaceIndex(s)
  })
  const slot1Late = evLate.rows.find(r => r.slotNo === 1)
  assert.equal(slot1Late.isOverdue, true)
  assert.equal(slot1Late.overtimeMs, 3100)
  assert.equal(slot1Late.liveNetMs, 30260)
  assert.equal(slot1Late.isNetOverdue, true)
  assert.equal(slot1Late.netOvertimeMs, 260)

  // Carryover branch: single-swimmer set 1 R2 chasing into set 2.
  let cfgCo = Config.createDefaultConfig()
  cfgCo = Config.updateLaneSettings(cfgCo, 1, { swimmerCount: 1, staggerMs: 0 })
  cfgCo = Config.updateSet(cfgCo, 0, { periodMs: 30000, repetitions: 2, restMs: 0 })
  cfgCo = Config.addSet(cfgCo, 0)
  cfgCo = Config.updateSet(cfgCo, 1, { periodMs: 30000, repetitions: 1, restMs: 0 })
  cfgCo.countdownSec = 0
  cfgCo.graceMs = 10000
  const sCo = Engine.createDrillSession({ id: 'carryover-chase', owner: OWNER, config: cfgCo, wallNow: WALL })
  Engine.advanceClock(sCo, sample(0))
  Engine.recordTouch(sCo, sample(32840))
  sCo.state.lanes[0].setIndex = 1
  sCo.state.lanes[0].lanePhase = 'RESTING'
  sCo.state.lanes[0].restStartMs = 60000
  sCo.state.lanes[0].restEndMs = 90000
  const evCoChase = Records.evaluateLaneSwimmers(sCo.state.lanes[0], sCo.state.config, sCo.records, 60500, {
    openAttempts: sCo.state.openAttempts,
    sessionId: sCo.state.id,
    paceIndex: Records.getSessionPaceIndex(sCo)
  })
  assert.equal(evCoChase.rows[0].isCarryover, true)
  assert.equal(evCoChase.rows[0].isOverdue, true)
  assert.equal(evCoChase.rows[0].isNetOverdue, false)
  assert.equal(evCoChase.rows[0].netOvertimeMs, 0)
  const evCoLate = Records.evaluateLaneSwimmers(sCo.state.lanes[0], sCo.state.config, sCo.records, 63100, {
    openAttempts: sCo.state.openAttempts,
    sessionId: sCo.state.id,
    paceIndex: Records.getSessionPaceIndex(sCo)
  })
  assert.equal(evCoLate.rows[0].isCarryover, true)
  assert.equal(evCoLate.rows[0].isNetOverdue, true)
  assert.equal(evCoLate.rows[0].netOvertimeMs, 260)
})
