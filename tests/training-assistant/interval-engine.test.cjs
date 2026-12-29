'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')

const {
  REST_MODES,
  validateIntervalConfig,
  normalizeIntervalConfig
} = require('../../miniprogram/training-assistant/interval/interval-config')
const {
  SESSION_STATUS,
  SWIMMER_PHASE,
  createIntervalEngine,
  restoreFromSnapshot
} = require('../../miniprogram/training-assistant/interval/interval-engine')
const {
  RECORD_STATUS,
  escapeCsvCell,
  summarizeIntervalRecords,
  exportIntervalSummaryText,
  exportIntervalCsv
} = require('../../miniprogram/training-assistant/interval/interval-records')
const { createClock } = require('../../miniprogram/training-assistant/core/clock')

function makeTwoSwimmerConfig(restMode, overrides = {}) {
  return Object.assign({
    laneCount: 1,
    repetitions: 2,
    distanceMeters: 50,
    restMode,
    restSeconds: 20,
    staggerSeconds: 5,
    lanes: [
      {
        laneNo: 1,
        swimmers: [
          { slotId: 'A', swimmerId: 'sw-a', name: '甲', order: 0 },
          { slotId: 'B', swimmerId: 'sw-b', name: '乙', order: 1 }
        ]
      }
    ]
  }, overrides)
}

test('interval-config: normalizes, freezes, converts ms, supports auto swimmers and roster whitelist', () => {
  const cfg = normalizeIntervalConfig({
    laneCount: 2,
    repetitions: 6,
    distanceMeters: 100,
    restMode: REST_MODES.INDIVIDUAL,
    restSeconds: 20,
    staggerSeconds: 5,
    lanes: [
      { laneNo: 2, swimmerCount: 2 },
      {
        laneNo: 1,
        swimmers: [
          { slotId: 'S2', swimmerId: 'ath-2', name: '乙', order: 5, extraNote: 'ignored' },
          { slotId: 'S1', swimmerId: 'ath-1', name: '甲', order: 1, extraFlag: true }
        ]
      }
    ]
  })

  assert.equal(cfg.restMs, 20000)
  assert.equal(cfg.staggerMs, 5000)
  assert.equal(cfg.lanes[0].laneNo, 1)
  assert.equal(cfg.lanes[1].laneNo, 2)
  assert.deepEqual(cfg.lanes[0].swimmers, [
    { slotId: 'S1', swimmerId: 'ath-1', name: '甲', order: 0 },
    { slotId: 'S2', swimmerId: 'ath-2', name: '乙', order: 1 }
  ])
  assert.deepEqual(cfg.lanes[1].swimmers, [
    { slotId: 'L2-S1', swimmerId: null, name: '1号', order: 0 },
    { slotId: 'L2-S2', swimmerId: null, name: '2号', order: 1 }
  ])
  assert.equal(Object.isFrozen(cfg), true)
  assert.equal(Object.isFrozen(cfg.lanes), true)
  assert.equal(Object.isFrozen(cfg.lanes[0].swimmers[0]), true)

  // Idempotent normalization
  const cfg2 = normalizeIntervalConfig(cfg)
  assert.deepEqual(cfg2, cfg)
})

test('interval-config: rejects out-of-range values, invalid enum, empty lanes, duplicates, and sensitive fields', () => {
  const invalidCases = [
    null,
    Object.assign(makeTwoSwimmerConfig('individual'), { laneCount: 0 }),
    Object.assign(makeTwoSwimmerConfig('individual'), { laneCount: 5 }),
    Object.assign(makeTwoSwimmerConfig('individual'), { repetitions: 0 }),
    Object.assign(makeTwoSwimmerConfig('individual'), { distanceMeters: 10 }),
    Object.assign(makeTwoSwimmerConfig('individual'), { restMode: 'mixed' }),
    Object.assign(makeTwoSwimmerConfig('individual'), { restSeconds: 4 }),
    Object.assign(makeTwoSwimmerConfig('individual'), { staggerSeconds: -1 }),
    Object.assign(makeTwoSwimmerConfig('individual'), { lanes: [{ laneNo: 1, swimmers: [] }] }),
    Object.assign(makeTwoSwimmerConfig('individual'), { lanes: [{ laneNo: 1, swimmerCount: 0 }] }),
    Object.assign(makeTwoSwimmerConfig('individual'), {
      lanes: [{ laneNo: 1, swimmers: [{ slotId: 'dup', name: '甲' }, { slotId: 'dup', name: '乙' }] }]
    })
  ]

  for (const raw of invalidCases) {
    const res = validateIntervalConfig(raw)
    assert.equal(res.valid, false)
    assert.ok(res.errors.length > 0)
    assert.throws(() => normalizeIntervalConfig(raw))
  }

  // Sensitive fields rejected anywhere in config
  const sensitivePayloads = [
    Object.assign(makeTwoSwimmerConfig('individual'), { openid: 'o-123' }),
    {
      ...makeTwoSwimmerConfig('individual'),
      lanes: [{
        laneNo: 1,
        swimmers: [{ slotId: 'A', name: '甲', phone: '13800000000' }]
      }]
    },
    {
      ...makeTwoSwimmerConfig('lane'),
      lanes: [{
        laneNo: 1,
        swimmers: [{ slotId: 'A', name: '甲', meta: { avatarUrl: 'https://x.test/a.png' } }]
      }]
    }
  ]

  for (const raw of sensitivePayloads) {
    const res = validateIntervalConfig(raw)
    assert.equal(res.valid, false)
    assert.match(res.errors[0], /敏感字段/)
    assert.throws(() => normalizeIntervalConfig(raw), /敏感字段/)
  }
})

test('interval-engine Config A (individual): deterministic timeline without re-adding stagger', () => {
  const engine = createIntervalEngine(makeTwoSwimmerConfig(REST_MODES.INDIVIDUAL))

  const startRes = engine.start(0)
  assert.equal(startRes.ok, true)
  assert.equal(startRes.scheduleVersion, 1)
  assert.equal(startRes.events.length, 1)
  assert.equal(startRes.events[0].slotId, 'A')
  assert.equal(startRes.events[0].scheduledMs, 0)
  assert.equal(startRes.events[0].actualMs, 0)
  assert.equal(startRes.events[0].scheduleVersion, 1)

  let st = engine.getState()
  assert.equal(st.lanes[0].swimmers[0].phase, SWIMMER_PHASE.SWIMMING)
  assert.equal(st.lanes[0].swimmers[0].startMs, 0)
  assert.equal(st.lanes[0].swimmers[1].phase, SWIMMER_PHASE.WAITING)
  assert.equal(st.lanes[0].swimmers[1].dueMs, 5000)

  // t=5000: B departs
  const t5 = engine.tick(5000)
  assert.equal(t5.ok, true)
  assert.equal(t5.events.length, 1)
  assert.equal(t5.events[0].slotId, 'B')
  assert.equal(t5.events[0].scheduledMs, 5000)
  assert.equal(t5.events[0].actualMs, 5000)

  // t=35000: A touches -> net 35000, rests 20s -> due 55000 (no stagger added)
  const touchA1 = engine.recordTouch({ laneNo: 1, slotId: 'A', activeMs: 35000 })
  assert.equal(touchA1.ok, true)
  assert.equal(touchA1.record.netMs, 35000)
  assert.equal(touchA1.record.distanceMeters, 50)
  st = engine.getState()
  assert.equal(st.lanes[0].swimmers[0].phase, SWIMMER_PHASE.RESTING)
  assert.equal(st.lanes[0].swimmers[0].dueMs, 55000)

  // t=45000: B touches -> net 40000 (45000 - 5000), rests 20s -> due 65000 (no stagger added)
  const touchB1 = engine.recordTouch({ laneNo: 1, slotId: 'B', activeMs: 45000 })
  assert.equal(touchB1.ok, true)
  assert.equal(touchB1.record.netMs, 40000)
  st = engine.getState()
  assert.equal(st.lanes[0].swimmers[1].phase, SWIMMER_PHASE.RESTING)
  assert.equal(st.lanes[0].swimmers[1].dueMs, 65000)

  // t=55000: A starts round 2; B still resting
  const t55 = engine.tick(55000)
  assert.equal(t55.events.length, 1)
  assert.equal(t55.events[0].slotId, 'A')
  assert.equal(t55.events[0].round, 2)
  assert.equal(t55.events[0].scheduledMs, 55000)
  st = engine.getState()
  assert.equal(st.lanes[0].swimmers[0].phase, SWIMMER_PHASE.SWIMMING)
  assert.equal(st.lanes[0].swimmers[0].startMs, 55000)
  assert.equal(st.lanes[0].swimmers[1].phase, SWIMMER_PHASE.RESTING)

  // t=65030 (30ms late tick): B starts round 2 with exact startMs=65000 and lateMs=30
  const t65 = engine.tick(65030)
  assert.equal(t65.events.length, 1)
  assert.equal(t65.events[0].slotId, 'B')
  assert.equal(t65.events[0].round, 2)
  assert.equal(t65.events[0].scheduledMs, 65000)
  assert.equal(t65.events[0].actualMs, 65030)
  assert.equal(t65.events[0].lateMs, 30)
  st = engine.getState()
  assert.equal(st.lanes[0].swimmers[1].startMs, 65000)

  // Final round touches: directly DONE, no extra rest or scheduled events
  const touchA2 = engine.recordTouch({ laneNo: 1, slotId: 'A', activeMs: 91000 })
  assert.equal(touchA2.ok, true)
  assert.equal(touchA2.record.netMs, 36000)
  st = engine.getState()
  assert.equal(st.lanes[0].swimmers[0].phase, SWIMMER_PHASE.DONE)
  assert.equal(st.lanes[0].swimmers[0].dueMs, null)
  assert.equal(engine.getScheduledEvents().length, 0)

  const touchB2 = engine.recordTouch({ laneNo: 1, slotId: 'B', activeMs: 103000 })
  assert.equal(touchB2.ok, true)
  assert.equal(touchB2.record.netMs, 38000)
  assert.equal(touchB2.sessionFinished, true)
  assert.equal(engine.getState().status, SESSION_STATUS.FINISHED)
  assert.equal(touchB2.events.some(e => e.type === 'SESSION_FINISHED'), true)

  // Backward time rejected
  const engine2 = createIntervalEngine(makeTwoSwimmerConfig(REST_MODES.INDIVIDUAL, { staggerSeconds: 0 }))
  const s0 = engine2.start(0)
  assert.equal(s0.events.length, 2) // simultaneous start
  engine2.tick(1000)
  const back = engine2.tick(999)
  assert.equal(back.ok, false)
  assert.equal(back.reason, 'BACKWARD_TIME')
})

test('interval-engine Config B (lane): unified rest and staggered next round; WAITING swimmer prevents early settlement', () => {
  const engine = createIntervalEngine(makeTwoSwimmerConfig(REST_MODES.LANE))
  engine.start(0)
  engine.tick(5000)

  // A touches at 35s -> WAIT_LANE, lane must NOT rest yet
  const touchA1 = engine.recordTouch({ laneNo: 1, slotId: 'A', activeMs: 35000 })
  assert.equal(touchA1.ok, true)
  assert.equal(touchA1.record.netMs, 35000)
  let st = engine.getState()
  assert.equal(st.lanes[0].swimmers[0].phase, SWIMMER_PHASE.WAIT_LANE)
  assert.equal(st.lanes[0].restUntilMs, null)

  // B touches at 45s -> triggers unified rest 20s until 65000
  const touchB1 = engine.recordTouch({ laneNo: 1, slotId: 'B', activeMs: 45000 })
  assert.equal(touchB1.ok, true)
  assert.equal(touchB1.record.netMs, 40000)
  st = engine.getState()
  assert.equal(st.lanes[0].restUntilMs, 65000)
  assert.equal(st.lanes[0].swimmers[0].phase, SWIMMER_PHASE.RESTING)
  assert.equal(st.lanes[0].swimmers[1].phase, SWIMMER_PHASE.RESTING)

  // Before 65000 still resting
  const t64 = engine.tick(64950)
  assert.equal(t64.events.length, 0)

  // At 65000: round 2 starts -> A departs at 65000, B WAITING until 70000
  const t65 = engine.tick(65000)
  assert.equal(t65.events.length, 1)
  assert.equal(t65.events[0].slotId, 'A')
  assert.equal(t65.events[0].round, 2)
  assert.equal(t65.events[0].scheduledMs, 65000)
  st = engine.getState()
  assert.equal(st.lanes[0].round, 2)
  assert.deepEqual(st.lanes[0].expectedIds, ['A', 'B'])
  assert.equal(st.lanes[0].swimmers[0].phase, SWIMMER_PHASE.SWIMMING)
  assert.equal(st.lanes[0].swimmers[0].startMs, 65000)
  assert.equal(st.lanes[0].swimmers[1].phase, SWIMMER_PHASE.WAITING)
  assert.equal(st.lanes[0].swimmers[1].dueMs, 70000)

  // At 70000: B departs
  const t70 = engine.tick(70000)
  assert.equal(t70.events.length, 1)
  assert.equal(t70.events[0].slotId, 'B')
  assert.equal(t70.events[0].round, 2)
  assert.equal(t70.events[0].scheduledMs, 70000)

  // Final round touches finish lane & session without extra rest
  engine.recordTouch({ laneNo: 1, slotId: 'A', activeMs: 100000 })
  const fin = engine.recordTouch({ laneNo: 1, slotId: 'B', activeMs: 112000 })
  assert.equal(fin.sessionFinished, true)
  assert.equal(engine.getState().lanes[0].done, true)
  assert.equal(engine.getState().lanes[0].restUntilMs, null)
  assert.equal(engine.getState().lanes[0].swimmers[0].phase, SWIMMER_PHASE.DONE)
  assert.equal(engine.getState().lanes[0].swimmers[1].phase, SWIMMER_PHASE.DONE)

  // WAITING guard: 3 swimmers with 20s stagger; A and B resolve before C even enters water at 40s
  const guardEngine = createIntervalEngine({
    laneCount: 1,
    repetitions: 2,
    distanceMeters: 25,
    restMode: REST_MODES.LANE,
    restSeconds: 15,
    staggerSeconds: 20,
    lanes: [{
      laneNo: 1,
      swimmers: [
        { slotId: 'S1', name: '甲' },
        { slotId: 'S2', name: '乙' },
        { slotId: 'S3', name: '丙' }
      ]
    }]
  })
  guardEngine.start(0)
  guardEngine.tick(20000)
  guardEngine.recordTouch({ laneNo: 1, slotId: 'S1', activeMs: 22000 })
  guardEngine.recordTouch({ laneNo: 1, slotId: 'S2', activeMs: 35000 })
  const mid = guardEngine.getState()
  assert.equal(mid.lanes[0].swimmers[2].phase, SWIMMER_PHASE.WAITING)
  assert.equal(mid.lanes[0].restUntilMs, null) // Must NOT settle while S3 is still WAITING
  assert.equal(mid.lanes[0].done, false)

  guardEngine.tick(40000)
  assert.equal(guardEngine.getState().lanes[0].swimmers[2].phase, SWIMMER_PHASE.SWIMMING)
  guardEngine.recordTouch({ laneNo: 1, slotId: 'S3', activeMs: 56000 })
  assert.equal(guardEngine.getState().lanes[0].restUntilMs, 71000)
})

function startSync(counts, staggerSeconds = 0) {
  const eng = createIntervalEngine(makeTwoSwimmerConfig(REST_MODES.ALL_LANES_SYNC, {
    laneCount: counts.length, restSeconds: 10, staggerSeconds,
    lanes: counts.map(swimmerCount => ({ swimmerCount }))
  }))
  assert.equal(eng.start(0).ok, true)
  return eng
}

test('interval-engine C：先齐边的道等待游进和待发者，按同一计划时刻错峰，末趟逐人完成', () => {
  assert.equal(REST_MODES.ALL_LANES_SYNC, 'all_lanes_sync')
  const eng = startSync([2, 2], 2)
  eng.finishLaneRound({ laneNo: 1, activeMs: 1000 })
  eng.recordTouch({ laneNo: 2, slotId: 'L2-S1', activeMs: 1500 })
  const waiting = eng.getState().lanes
  assert.ok(waiting.every(l => !l.done && l.restUntilMs === null))
  assert.ok(waiting[0].swimmers.every(s => s.phase === 'WAIT_LANE' && s.dueMs === null && s.startMs === null))
  assert.equal(waiting[1].swimmers[1].phase, 'WAITING')
  assert.deepEqual(eng.getScheduledEvents().map(e => e.scheduledMs), [2000])
  eng.recordTouch({ laneNo: 2, slotId: 'L2-S2', activeMs: 3000 })
  const resting = eng.getState().lanes
  assert.ok(resting.every(l => l.restUntilMs === 13000 && l.round === 1))
  assert.deepEqual(resting.map(l => l.expectedIds), waiting.map(l => l.expectedIds))
  assert.equal(eng.finishLaneRound({ laneNo: 1, activeMs: 4000 }).reason, 'LANE_RESTING')
  const planned = eng.getScheduledEvents().map(e => [e.slotId, e.round, e.scheduledMs])
  assert.deepEqual(planned, [['L1-S1', 2, 13000], ['L2-S1', 2, 13000], ['L1-S2', 2, 15000], ['L2-S2', 2, 15000]])
  assert.deepEqual(eng.tick(12999).events, [])
  const first = eng.tick(13125)
  assert.ok(eng.getState().lanes.every(l => l.round === 2 && l.restUntilMs === null &&
    l.swimmers[0].startMs === 13000 && l.swimmers[1].dueMs === 15000))
  const second = eng.tick(15100)
  assert.deepEqual(first.events.concat(second.events).map(e => [e.slotId, e.round, e.scheduledMs]), planned)
  eng.recordTouch({ laneNo: 1, slotId: 'L1-S1', activeMs: 18000 })
  assert.equal(eng.getState().lanes[0].swimmers[0].phase, 'DONE')
  eng.skipRep({ laneNo: 1, slotId: 'L1-S2' })
  assert.equal(eng.getState().lanes[0].done, true)
  assert.equal(eng.getState().status, 'RUNNING')
  assert.equal(eng.finishLaneRound({ laneNo: 2 }).sessionFinished, true)
  assert.equal(eng.getState().status, 'FINISHED')
  assert.ok(eng.getState().lanes.every(l => l.done && l.restUntilMs === null && l.swimmers.every(s => s.phase === 'DONE')))
  assert.deepEqual(eng.getScheduledEvents(), [])
})

for (const action of ['recordTouch', 'skipRep', 'withdrawSwimmer', 'finishLaneRound']) {
  test(`interval-engine C：${action} 触发全场休息后可跨道原子撤销，空道也校验其他道后续发令`, () => {
    const eng = startSync([2, 1, action === 'finishLaneRound' ? 3 : 1, 1])
    eng.withdrawSwimmer({ laneNo: 4, slotId: 'L4-S1', activeMs: 500 })
    eng.recordTouch({ laneNo: 1, slotId: 'L1-S1', activeMs: 1000 })
    eng.skipRep({ laneNo: 1, slotId: 'L1-S2' })
    eng.finishLaneRound({ laneNo: 2 })
    if (action === 'finishLaneRound') eng.recordTouch({ laneNo: 3, slotId: 'L3-S3' })
    const before = eng.getState()
    const result = eng[action]({ laneNo: 3, slotId: 'L3-S1', activeMs: 2000 })
    assert.ok(result.ok && !result.sessionFinished)
    const snap = eng.exportSnapshot()
    const entry = snap.undoStack.at(-1)
    assert.equal(entry.triggeredLaneSettlement, true)
    assert.deepEqual(entry.otherLaneNos, [1, 2])
    if (action === 'finishLaneRound') {
      assert.deepEqual(entry.affectedSlotIds, ['L3-S1', 'L3-S2'])
      assert.equal(entry.createdRecordIds.length, 2)
    }
    assert.equal(snap.lanes[2].done, action === 'withdrawSwimmer')
    for (const lane of snap.lanes) {
      if (lane.done) {
        assert.deepEqual(lane.expectedIds, [])
        assert.equal(lane.restUntilMs, null)
        continue
      }
      assert.equal(lane.restUntilMs, 12000)
      assert.ok(lane.swimmers.every(s => s.phase === 'RESTING' && s.dueMs === 12000 && s.startMs === null))
    }
    const restored = restoreFromSnapshot(snap)
    restored.tick(11999)
    const undo = restored.undoLastAction()
    assert.equal(undo.ok, true)
    assert.equal(undo.scheduleVersion, snap.scheduleVersion + 1)
    assert.equal(undo.revision, snap.revision + 1)
    assert.deepEqual(restored.getState().lanes, before.lanes)
    assert.deepEqual(restored.getState().records, before.records)
    assert.deepEqual(restored.tick(12000).events, [])
    eng.tick(12000)
    const afterGo = eng.exportSnapshot()
    assert.equal(eng.undoLastAction().reason, 'SUBSEQUENT_DEPARTURE_FIRED')
    assert.deepEqual(eng.exportSnapshot(), afterGo)
  })
}

test('interval-engine C：跳过待发者后原计划已过期，拒绝撤销且一字不改', () => {
  const eng = startSync([1, 2], 5)
  eng.finishLaneRound({ laneNo: 1, activeMs: 1000 })
  eng.recordTouch({ laneNo: 2, slotId: 'L2-S1' })
  eng.skipRep({ laneNo: 2, slotId: 'L2-S2', activeMs: 2000 })
  eng.tick(5000)
  const before = eng.exportSnapshot()
  assert.equal(before.lanes[0].restUntilMs, 12000)
  assert.equal(eng.undoLastAction().reason, 'SCHEDULED_TIME_EXPIRED')
  assert.deepEqual(eng.exportSnapshot(), before)
})

test('interval-engine C：非空道退水齐边，休息中退水按原截止重排，普通撤销保留全场休息', () => {
  const eng = startSync([3, 2], 2)
  eng.finishLaneRound({ laneNo: 1, activeMs: 5000 })
  eng.recordTouch({ laneNo: 2, slotId: 'L2-S1' })
  eng.withdrawSwimmer({ laneNo: 2, slotId: 'L2-S2', activeMs: 6000 })
  const resting = eng.getState().lanes
  assert.ok(resting.every(l => l.restUntilMs === 16000))
  for (const [laneNo, slotId] of [[1, 'L1-S1'], [2, 'L2-S1']]) {
    eng.withdrawSwimmer({ laneNo, slotId, activeMs: 7000 })
    assert.equal(eng.exportSnapshot().undoStack.at(-1).triggeredLaneSettlement, false)
    assert.equal(eng.undoLastAction().ok, true)
    assert.deepEqual(eng.getState().lanes, resting)
  }
  eng.withdrawSwimmer({ laneNo: 1, slotId: 'L1-S1' })
  const plan = eng.getScheduledEvents().map(e => [e.slotId, e.scheduledMs])
  assert.deepEqual(plan, [['L1-S2', 16000], ['L2-S1', 16000], ['L1-S3', 18000]])
  assert.deepEqual(eng.tick(18300).events.map(e => [e.slotId, e.scheduledMs]), plan)
  assert.deepEqual(eng.getState().lanes.map(l => l.expectedIds), [['L1-S2', 'L1-S3'], ['L2-S1']])
})

test('interval-engine C：游进或休息中全部退水均直接完成，不留发令计划', () => {
  for (const resting of [false, true]) {
    const eng = startSync([1, 1])
    if (resting) for (const laneNo of [1, 2]) eng.finishLaneRound({ laneNo, activeMs: 1000 })
    eng.withdrawSwimmer({ laneNo: 1, slotId: 'L1-S1', activeMs: 2000 })
    assert.equal(eng.getState().lanes[1].restUntilMs, resting ? 11000 : null)
    const res = eng.withdrawSwimmer({ laneNo: 2, slotId: 'L2-S1' })
    assert.equal(res.sessionFinished, true)
    assert.deepEqual(res.events.map(e => e.type), ['SESSION_FINISHED'])
    assert.deepEqual(eng.getScheduledEvents(), [])
    assert.equal(restoreFromSnapshot(eng.exportSnapshot()).getState().status, 'FINISHED')
  }
})

test('interval-engine C：暂停冷启冻结 activeMs，拒绝分裂泳道、截止时间与队员计划不一致的快照', () => {
  const eng = startSync([1, 2], 2)
  eng.finishLaneRound({ laneNo: 1, activeMs: 500 })
  const early = eng.exportSnapshot()
  eng.finishLaneRound({ laneNo: 2, activeMs: 1000 })
  eng.pause(2500)
  for (const corrupt of [
    l => { l[1] = early.lanes[1] },
    l => { l[1].restUntilMs++; l[1].swimmers.forEach(s => s.dueMs++) },
    l => { l[1].swimmers[0].dueMs++ },
    l => { l[0].swimmers[0].phase = 'SWIMMING' },
    l => { l[0].round++ }
  ]) {
    const bad = eng.exportSnapshot()
    corrupt(bad.lanes)
    assert.throws(() => restoreFromSnapshot(bad), /全场统一休息/)
  }
  const restored = restoreFromSnapshot(eng.exportSnapshot())
  assert.equal(restored.tick(60000).ok, false)
  assert.equal(restored.resume().activeMs, 2500)
  assert.deepEqual(restored.tick(10999).events, [])
  assert.equal(restored.tick(11000).events.length, 2)
})

test('interval-engine edge cases: same-ms touches, duplicate rejection, skipRep, withdraw, empty-lane guard, finishLaneRound', () => {
  // Same-millisecond touches by two swimmers allowed; duplicate touch by same swimmer rejected
  const eng = createIntervalEngine(makeTwoSwimmerConfig(REST_MODES.INDIVIDUAL, { staggerSeconds: 0 }))
  eng.start(0)
  const rA = eng.recordTouch({ laneNo: 1, slotId: 'A', activeMs: 32000 })
  const rB = eng.recordTouch({ laneNo: 1, slotId: 'B', activeMs: 32000 })
  assert.equal(rA.ok, true)
  assert.equal(rB.ok, true)
  const dupA = eng.recordTouch({ laneNo: 1, slotId: 'A', activeMs: 32000 })
  assert.equal(dupA.ok, false)
  assert.equal(dupA.reason, 'DUPLICATE_TOUCH')

  // skipRep in Config A starts personal fixed rest from activeMs and does not count as valid
  const skipA = createIntervalEngine(makeTwoSwimmerConfig(REST_MODES.INDIVIDUAL))
  skipA.start(0)
  const sk = skipA.skipRep({ laneNo: 1, slotId: 'A', activeMs: 12000 })
  assert.equal(sk.ok, true)
  assert.equal(sk.record.status, RECORD_STATUS.SKIPPED)
  assert.equal(sk.record.distanceMeters, 0)
  assert.equal(sk.record.netMs, null)
  assert.equal(skipA.getState().lanes[0].swimmers[0].phase, SWIMMER_PHASE.RESTING)
  assert.equal(skipA.getState().lanes[0].swimmers[0].dueMs, 32000)

  // skipRep in Config B as last unresolved swimmer triggers unified rest immediately
  const skipB = createIntervalEngine(makeTwoSwimmerConfig(REST_MODES.LANE))
  skipB.start(0)
  skipB.recordTouch({ laneNo: 1, slotId: 'A', activeMs: 30000 })
  const skB = skipB.skipRep({ laneNo: 1, slotId: 'B', activeMs: 33000 })
  assert.equal(skB.ok, true)
  assert.equal(skipB.getState().lanes[0].restUntilMs, 53000)

  // withdrawSwimmer: keeps prior valid records, advances Config B when last waiter, compacts next round stagger, never loops empty lane
  const wdB = createIntervalEngine({
    laneCount: 1,
    repetitions: 3,
    distanceMeters: 50,
    restMode: REST_MODES.LANE,
    restSeconds: 20,
    staggerSeconds: 5,
    lanes: [{
      laneNo: 1,
      swimmers: [
        { slotId: 'A', name: '甲' },
        { slotId: 'B', name: '乙' },
        { slotId: 'C', name: '丙' }
      ]
    }]
  })
  wdB.start(0)
  wdB.recordTouch({ laneNo: 1, slotId: 'A', activeMs: 30000 })
  wdB.recordTouch({ laneNo: 1, slotId: 'B', activeMs: 36000 })
  // C is last unresolved -> withdrawing C immediately triggers unified rest until 58000
  const wdC = wdB.withdrawSwimmer({ laneNo: 1, slotId: 'C', activeMs: 38000 })
  assert.equal(wdC.ok, true)
  assert.equal(wdB.getState().lanes[0].restUntilMs, 58000)

  // Withdraw A during rest, then check B starts at activeOrderIndex=0 (58000)
  wdB.withdrawSwimmer({ laneNo: 1, slotId: 'A', activeMs: 40000 })
  const t58 = wdB.tick(58000)
  assert.equal(t58.events.length, 1)
  assert.equal(t58.events[0].slotId, 'B')
  assert.equal(t58.events[0].scheduledMs, 58000)
  // A's prior round-1 valid record is preserved
  const sumAfterWd = wdB.getSummary()
  assert.equal(sumAfterWd.swimmers[0].validCount, 1)
  assert.equal(sumAfterWd.swimmers[0].withdrawn, true)

  // Withdraw final remaining swimmer B -> lane DONE immediately, session FINISHED, zero empty-lane looping
  const wdLast = wdB.withdrawSwimmer({ laneNo: 1, slotId: 'B', activeMs: 62000 })
  assert.equal(wdLast.laneDone, true)
  assert.equal(wdLast.sessionFinished, true)
  assert.equal(wdB.getState().lanes[0].restUntilMs, null)
  assert.equal(wdB.getScheduledEvents().length, 0)

  // finishLaneRound: marks all remaining WAITING/SWIMMING swimmers as SKIPPED in one batch
  const flr = createIntervalEngine({
    laneCount: 1,
    repetitions: 2,
    distanceMeters: 50,
    restMode: REST_MODES.LANE,
    restSeconds: 15,
    staggerSeconds: 10,
    lanes: [{
      laneNo: 1,
      swimmers: [
        { slotId: 'A', name: '甲' },
        { slotId: 'B', name: '乙' },
        { slotId: 'C', name: '丙' }
      ]
    }]
  })
  flr.start(0)
  flr.tick(12000) // A SWIMMING, B SWIMMING, C WAITING (due 20000)
  flr.recordTouch({ laneNo: 1, slotId: 'A', activeMs: 15000 })
  const svBefore = flr.getState().scheduleVersion
  const batch = flr.finishLaneRound({ laneNo: 1, activeMs: 16000 })
  assert.equal(batch.ok, true)
  assert.deepEqual(batch.skippedSlotIds, ['B', 'C'])
  assert.equal(batch.records.length, 2)
  assert.equal(flr.getState().lanes[0].restUntilMs, 31000)
  assert.ok(flr.getState().scheduleVersion > svBefore) // C's WAITING schedule cancelled
})

test('interval-engine undoLastAction: Config A, Config B, batch finishLaneRound, cross-lane isolation, and post-departure refusal', () => {
  // 1. Config A: undo touch cancels personal rest, bumps scheduleVersion, preserves activeMs, isolates other lane
  const engA = createIntervalEngine({
    laneCount: 2,
    repetitions: 2,
    distanceMeters: 50,
    restMode: REST_MODES.INDIVIDUAL,
    restSeconds: 20,
    staggerSeconds: 5,
    lanes: [
      { laneNo: 1, swimmers: [{ slotId: 'L1A', name: '甲' }, { slotId: 'L1B', name: '乙' }] },
      { laneNo: 2, swimmers: [{ slotId: 'L2A', name: '丙' }] }
    ]
  })
  engA.start(0)
  engA.recordTouch({ laneNo: 1, slotId: 'L1A', activeMs: 35000 })
  engA.recordTouch({ laneNo: 2, slotId: 'L2A', activeMs: 36000 })
  engA.tick(40000)

  const svBeforeUndo = engA.getState().scheduleVersion
  const u1 = engA.undoLastAction() // undoes Lane 2 touch only
  assert.equal(u1.ok, true)
  assert.equal(u1.laneNo, 2)
  assert.equal(u1.activeMs, 40000) // NEVER rewinds activeMs
  assert.equal(u1.scheduleVersion, svBeforeUndo + 1)
  assert.equal(engA.getState().lanes[1].swimmers[0].phase, SWIMMER_PHASE.SWIMMING)
  assert.equal(engA.getState().lanes[1].swimmers[0].dueMs, null)
  assert.equal(engA.getState().lanes[0].swimmers[0].phase, SWIMMER_PHASE.RESTING) // Lane 1 untouched
  assert.equal(engA.getState().records.length, 1)

  // Advance to 55000 -> L1A starts round 2 -> undo L1A's round-1 touch MUST be safely refused!
  engA.tick(55000)
  assert.equal(engA.getState().lanes[0].swimmers[0].round, 2)
  const refusedA = engA.undoLastAction()
  assert.equal(refusedA.ok, false)
  assert.equal(refusedA.reason, 'SUBSEQUENT_DEPARTURE_FIRED')
  assert.equal(engA.getState().records.length, 1)

  // 2. Config B: undo last swimmer's touch exits whole-lane rest; undo refused after round 2 departs
  const engB = createIntervalEngine(makeTwoSwimmerConfig(REST_MODES.LANE))
  engB.start(0)
  engB.recordTouch({ laneNo: 1, slotId: 'A', activeMs: 35000 })
  engB.recordTouch({ laneNo: 1, slotId: 'B', activeMs: 45000 })
  engB.tick(50000)
  assert.equal(engB.getState().lanes[0].restUntilMs, 65000)

  const undoB = engB.undoLastAction()
  assert.equal(undoB.ok, true)
  assert.equal(undoB.activeMs, 50000)
  let stB = engB.getState()
  assert.equal(stB.lanes[0].restUntilMs, null)
  assert.equal(stB.lanes[0].swimmers[0].phase, SWIMMER_PHASE.WAIT_LANE)
  assert.equal(stB.lanes[0].swimmers[1].phase, SWIMMER_PHASE.SWIMMING)
  assert.equal(stB.lanes[0].swimmers[1].startMs, 5000)
  assert.equal(stB.records.length, 1)

  // Re-touch B at 52000 -> unified rest until 72000 -> tick to 72000 -> round 2 departs -> undo refused!
  engB.recordTouch({ laneNo: 1, slotId: 'B', activeMs: 52000 })
  engB.tick(72000)
  const refusedB = engB.undoLastAction()
  assert.equal(refusedB.ok, false)
  assert.equal(refusedB.reason, 'SUBSEQUENT_DEPARTURE_FIRED')

  // 3. Undo batch finishLaneRound removes all batch SKIPPED records atomically
  const engBatch = createIntervalEngine(makeTwoSwimmerConfig(REST_MODES.LANE, { staggerSeconds: 10 }))
  engBatch.start(0)
  engBatch.tick(5000) // A SWIMMING, B WAITING (due 10000)
  engBatch.finishLaneRound({ laneNo: 1, activeMs: 6000 })
  assert.equal(engBatch.getState().records.length, 2)
  assert.equal(engBatch.getState().lanes[0].restUntilMs, 26000)

  engBatch.tick(8000)
  const undoBatch = engBatch.undoLastAction()
  assert.equal(undoBatch.ok, true)
  assert.equal(undoBatch.removedRecordIds.length, 2)
  assert.equal(undoBatch.activeMs, 8000)
  const stBatch = engBatch.getState()
  assert.equal(stBatch.records.length, 0)
  assert.equal(stBatch.lanes[0].restUntilMs, null)
  assert.equal(stBatch.lanes[0].swimmers[0].phase, SWIMMER_PHASE.SWIMMING)
  assert.equal(stBatch.lanes[0].swimmers[1].phase, SWIMMER_PHASE.WAITING)
  assert.equal(stBatch.lanes[0].swimmers[1].dueMs, 10000)

  // 4. Undo withdraw that finished lane/session re-opens lane/session without rewinding activeMs
  const engWdUndo = createIntervalEngine({
    laneCount: 1,
    repetitions: 2,
    distanceMeters: 50,
    restMode: REST_MODES.LANE,
    restSeconds: 15,
    staggerSeconds: 0,
    lanes: [{ laneNo: 1, swimmers: [{ slotId: 'A', name: '甲' }] }]
  })
  engWdUndo.start(0)
  const wRes = engWdUndo.withdrawSwimmer({ laneNo: 1, slotId: 'A', activeMs: 12000 })
  assert.equal(wRes.sessionFinished, true)
  const uWd = engWdUndo.undoLastAction()
  assert.equal(uWd.ok, true)
  assert.equal(uWd.activeMs, 12000)
  assert.equal(engWdUndo.getState().status, SESSION_STATUS.RUNNING)
  assert.equal(engWdUndo.getState().lanes[0].done, false)
  assert.equal(engWdUndo.getState().lanes[0].swimmers[0].phase, SWIMMER_PHASE.SWIMMING)
})

test('interval-engine pause/resume, core/clock fault freezing, and snapshot export/restore', () => {
  // Config B pause/resume freezes unified lane rest & staggered next wave cleanly
  const engB = createIntervalEngine(makeTwoSwimmerConfig(REST_MODES.LANE))
  engB.start(0)
  engB.recordTouch({ laneNo: 1, slotId: 'A', activeMs: 35000 })
  engB.recordTouch({ laneNo: 1, slotId: 'B', activeMs: 45000 }) // unified rest until 65000
  engB.pause(50000, { reason: 'manual' })
  assert.equal(engB.tick(70000).ok, false)
  engB.resume(50000)
  assert.equal(engB.tick(64950).events.length, 0)
  assert.equal(engB.tick(65000).events[0].slotId, 'A')
  assert.equal(engB.getState().lanes[0].swimmers[1].dueMs, 70000)

  const eng = createIntervalEngine(makeTwoSwimmerConfig(REST_MODES.INDIVIDUAL))
  eng.start(0)
  eng.tick(5000)
  eng.recordTouch({ laneNo: 1, slotId: 'A', activeMs: 35000 }) // A resting until 55000

  // Normal pause at 40000 freezes activeMs; tick rejected while paused
  const p = eng.pause(40000, { reason: 'manual' })
  assert.equal(p.ok, true)
  assert.equal(p.activeMs, 40000)
  assert.equal(p.clockFault, null)
  assert.equal(eng.tick(56000).ok, false)

  // Resume seamlessly from frozen 40000 -> A still needs 15000ms (due 55000)
  const res = eng.resume(40000)
  assert.equal(res.ok, true)
  assert.equal(res.activeMs, 40000)
  assert.equal(eng.tick(54950).events.length, 0)
  assert.equal(eng.tick(55000).events[0].slotId, 'A')

  // Clock fault via core/clock.js (clock-gap & unverified-wall-gap) freezes at last trusted activeMs
  let wall = 100000
  let mono = 10000
  const monoClock = createClock({
    wallNow: () => wall,
    monotonicNow: () => mono,
    initialTime: 55000
  })
  wall += 1000
  mono += 1000
  const okSample = monoClock.sample()
  assert.equal(okSample.fault, '')
  assert.equal(eng.handleClockSample(okSample).ok, true)
  assert.equal(eng.getState().activeMs, 56000)

  // Background skew triggers clock-gap
  wall += 60000
  mono += 0
  const gapSample = monoClock.sample({ background: true })
  assert.equal(gapSample.fault, 'clock-gap')
  const faultPause = eng.handleClockSample(gapSample)
  assert.equal(faultPause.ok, true)
  assert.equal(faultPause.status, SESSION_STATUS.PAUSED)
  assert.equal(faultPause.activeMs, 56000) // Unverified background 60s NOT credited
  assert.equal(faultPause.clockFault.code, 'clock-gap')

  // Direct pause with untrusted jumped activeMs + fault must also preserve last trusted activeMs
  eng.resume(56000)
  assert.equal(eng.getState().clockFault, null)
  const wallGapPause = eng.pause(999999, { reason: 'wall-only-bg', fault: 'unverified-wall-gap' })
  assert.equal(wallGapPause.ok, true)
  assert.equal(wallGapPause.activeMs, 56000)
  assert.equal(wallGapPause.clockFault.code, 'unverified-wall-gap')

  // Export snapshot -> JSON roundtrip -> restoreFromSnapshot continues deterministically
  const snapshot = JSON.parse(JSON.stringify(eng.exportSnapshot()))
  const restored = restoreFromSnapshot(snapshot)
  assert.deepEqual(restored.getState(), eng.getState())
  restored.resume(56000)
  const tAfter = restored.recordTouch({ laneNo: 1, slotId: 'B', activeMs: 60000 })
  assert.equal(tAfter.ok, true)
  assert.equal(tAfter.record.netMs, 55000)

  // Reject tampered snapshot carrying forbidden key
  snapshot.openid = 'bad'
  assert.throws(() => restoreFromSnapshot(snapshot), /敏感字段/)
})

test('interval-records: accurate stats excluding skipped/undone/withdrawn and CSV formula injection protection', () => {
  const eng = createIntervalEngine({
    laneCount: 1,
    repetitions: 3,
    distanceMeters: 50,
    restMode: REST_MODES.INDIVIDUAL,
    restSeconds: 10,
    staggerSeconds: 0,
    lanes: [{
      laneNo: 1,
      swimmers: [
        { slotId: 'A', swimmerId: 'sw-1', name: '=CMD("calc")' },
        { slotId: 'B', swimmerId: 'sw-2', name: '+Evil, "Swimmer"' }
      ]
    }]
  })

  eng.start(0)
  eng.recordTouch({ laneNo: 1, slotId: 'A', activeMs: 30000 }) // valid 30000
  eng.skipRep({ laneNo: 1, slotId: 'B', activeMs: 31000 })     // skipped (0m)
  eng.tick(41000) // A R2 starts at 40000, B R2 starts at 41000
  eng.recordTouch({ laneNo: 1, slotId: 'A', activeMs: 74000 }) // valid 34000
  eng.recordTouch({ laneNo: 1, slotId: 'B', activeMs: 80000 }) // valid 39000 -> will be undone
  eng.undoLastAction() // remove B's 39000 touch
  eng.withdrawSwimmer({ laneNo: 1, slotId: 'B', activeMs: 81000 })

  const summary = summarizeIntervalRecords(eng)
  assert.equal(summary.overall.validCount, 2)
  assert.equal(summary.overall.skippedCount, 1)
  assert.equal(summary.overall.totalDistanceMeters, 100)
  assert.equal(summary.overall.totalNetMs, 64000)
  assert.equal(summary.overall.avgNetMs, 32000)
  assert.equal(summary.overall.fastestMs, 30000)
  assert.equal(summary.overall.slowestMs, 34000)

  const swB = summary.swimmers[1]
  assert.equal(swB.validCount, 0)
  assert.equal(swB.skippedCount, 1)
  assert.equal(swB.totalDistanceMeters, 0)
  assert.equal(swB.withdrawn, true)

  // CSV formula injection defense on =, +, -, @, \t, \r
  assert.equal(escapeCsvCell('=1+1'), "'=1+1")
  assert.equal(escapeCsvCell('+2+2'), "'+2+2")
  assert.equal(escapeCsvCell('-3+3'), "'-3+3")
  assert.equal(escapeCsvCell('@SUM(A1:A2)'), "'@SUM(A1:A2)")
  assert.equal(escapeCsvCell('\t=1'), "'\t=1")
  assert.equal(escapeCsvCell('\r=1'), '"\'\r=1"')
  assert.equal(escapeCsvCell('=CMD("calc")'), '"\'=CMD(""calc"")"')

  const csv = exportIntervalCsv(eng)
  assert.match(csv, /"'=CMD\(""calc""\)"/)
  assert.match(csv, /"'\+Evil, ""Swimmer"""/)
  assert.doesNotMatch(csv, /openid|phone|avatarUrl/i)

  const text = exportIntervalSummaryText(eng)
  assert.match(text, /有效2趟/)
  assert.match(text, /跳过1趟/)
  assert.match(text, /有效距离100m/)
})

test('P1-01 regression: undoLastAction rejects expired WAITING/RESTING/lane-rest deadlines and allows unexpired undo', () => {
  const cfg10sStagger = (restMode, overrides = {}) => Object.assign({
    laneCount: 1,
    repetitions: 2,
    distanceMeters: 50,
    restMode,
    restSeconds: 20,
    staggerSeconds: 10,
    lanes: [{
      laneNo: 1,
      swimmers: [
        { slotId: 'A', name: '甲' },
        { slotId: 'B', name: '乙' }
      ]
    }]
  }, overrides)

  // 1. WAITING swimmer (dueMs=10000) withdraws at 5000 -> undo at 20000 MUST be refused with zero side effects
  const engWd = createIntervalEngine(cfg10sStagger(REST_MODES.INDIVIDUAL))
  engWd.start(0)
  engWd.withdrawSwimmer({ laneNo: 1, slotId: 'B', activeMs: 5000 })
  engWd.tick(20000)
  const snapBeforeWd = engWd.exportSnapshot()
  const badWdUndo = engWd.undoLastAction()
  assert.equal(badWdUndo.ok, false)
  assert.equal(badWdUndo.reason, 'SCHEDULED_TIME_EXPIRED')
  assert.match(badWdUndo.message, /已过/)
  assert.deepEqual(engWd.exportSnapshot(), snapBeforeWd)
  assert.equal(engWd.tick(25000).events.length, 0) // No belated expired departure fired

  // 2. WAITING swimmer (dueMs=10000) skipped at 5000 -> undo at 20000 MUST be refused (Config A & B)
  for (const mode of [REST_MODES.INDIVIDUAL, REST_MODES.LANE]) {
    const engSkip = createIntervalEngine(cfg10sStagger(mode))
    engSkip.start(0)
    engSkip.skipRep({ laneNo: 1, slotId: 'B', activeMs: 5000 })
    engSkip.tick(20000)
    const snapBeforeSkip = engSkip.exportSnapshot()
    const badSkipUndo = engSkip.undoLastAction()
    assert.equal(badSkipUndo.ok, false)
    assert.equal(badSkipUndo.reason, 'SCHEDULED_TIME_EXPIRED')
    assert.deepEqual(engSkip.exportSnapshot(), snapBeforeSkip)
    assert.equal(engSkip.tick(24000).events.length, 0)
  }

  // 3. Config B finishLaneRound at 5000 (B WAITING dueMs=10000, lane restUntilMs=25000) -> undo at 20000 refused
  const engFlr = createIntervalEngine(cfg10sStagger(REST_MODES.LANE))
  engFlr.start(0)
  engFlr.finishLaneRound({ laneNo: 1, activeMs: 5000 })
  engFlr.tick(20000)
  const snapBeforeFlr = engFlr.exportSnapshot()
  const badFlrUndo = engFlr.undoLastAction()
  assert.equal(badFlrUndo.ok, false)
  assert.equal(badFlrUndo.reason, 'SCHEDULED_TIME_EXPIRED')
  assert.deepEqual(engFlr.exportSnapshot(), snapBeforeFlr)
  assert.equal(engFlr.tick(24000).events.length, 0)

  // 4. Config A personal RESTING (dueMs=55000) withdraws at 40000 -> undo at 60000 refused
  const engRest = createIntervalEngine(cfg10sStagger(REST_MODES.INDIVIDUAL, { staggerSeconds: 5 }))
  engRest.start(0)
  engRest.recordTouch({ laneNo: 1, slotId: 'A', activeMs: 35000 }) // A RESTING dueMs=55000
  engRest.withdrawSwimmer({ laneNo: 1, slotId: 'A', activeMs: 40000 })
  engRest.tick(60000)
  const snapBeforeRest = engRest.exportSnapshot()
  const badRestUndo = engRest.undoLastAction()
  assert.equal(badRestUndo.ok, false)
  assert.equal(badRestUndo.reason, 'SCHEDULED_TIME_EXPIRED')
  assert.deepEqual(engRest.exportSnapshot(), snapBeforeRest)
  assert.equal(engRest.tick(62000).events.length, 0)

  // 5. Config B unified lane rest (restUntilMs=65000) cleared by all-withdraw -> undo at 70000 refused
  const engLaneRest = createIntervalEngine({
    laneCount: 2,
    repetitions: 2,
    distanceMeters: 50,
    restMode: REST_MODES.LANE,
    restSeconds: 20,
    staggerSeconds: 5,
    lanes: [
      { laneNo: 1, swimmers: [{ slotId: 'L1A', name: '甲' }] },
      { laneNo: 2, swimmers: [{ slotId: 'L2A', name: '乙' }] }
    ]
  })
  engLaneRest.start(0)
  engLaneRest.recordTouch({ laneNo: 1, slotId: 'L1A', activeMs: 45000 }) // Lane 1 restUntilMs=65000
  engLaneRest.withdrawSwimmer({ laneNo: 1, slotId: 'L1A', activeMs: 50000 }) // Lane 1 done
  engLaneRest.tick(70000) // Lane 2 still active -> clock advances past 65000
  const snapBeforeLaneRest = engLaneRest.exportSnapshot()
  const badLaneRestUndo = engLaneRest.undoLastAction()
  assert.equal(badLaneRestUndo.ok, false)
  assert.equal(badLaneRestUndo.reason, 'SCHEDULED_TIME_EXPIRED')
  assert.deepEqual(engLaneRest.exportSnapshot(), snapBeforeLaneRest)

  // 6. Reverse check: B dueMs=10000 withdraws at 5000 -> undo at 8000 (< 10000) succeeds & departs on time at 10000
  const engOk = createIntervalEngine(cfg10sStagger(REST_MODES.INDIVIDUAL))
  engOk.start(0)
  engOk.withdrawSwimmer({ laneNo: 1, slotId: 'B', activeMs: 5000 })
  engOk.tick(8000)
  const svBefore = engOk.getState().scheduleVersion
  const okUndo = engOk.undoLastAction()
  assert.equal(okUndo.ok, true)
  assert.equal(okUndo.activeMs, 8000)
  assert.equal(okUndo.scheduleVersion, svBefore + 1)
  assert.equal(engOk.getState().lanes[0].swimmers[1].phase, SWIMMER_PHASE.WAITING)
  assert.equal(engOk.getState().lanes[0].swimmers[1].dueMs, 10000)

  const t10 = engOk.tick(10000)
  assert.equal(t10.events.length, 1)
  assert.equal(t10.events[0].slotId, 'B')
  assert.equal(t10.events[0].scheduledMs, 10000)
  assert.equal(t10.events[0].actualMs, 10000)
  assert.equal(engOk.getState().lanes[0].swimmers[1].startMs, 10000)
})

test('P1-02 regression: auto-generates unique non-placeholder sessionIds and preserves sessionId on restore', () => {
  const cfg = makeTwoSwimmerConfig(REST_MODES.INDIVIDUAL)
  const e1 = createIntervalEngine(cfg)
  const e2 = createIntervalEngine(cfg)
  const e3 = createIntervalEngine(cfg, { sessionId: 'interval-session' })
  const eExplicit = createIntervalEngine(cfg, { sessionId: 'custom-session-42' })

  const id1 = e1.getState().sessionId
  const id2 = e2.getState().sessionId
  const id3 = e3.getState().sessionId
  assert.ok(id1 && id1 !== 'interval-session')
  assert.ok(id2 && id2 !== 'interval-session')
  assert.ok(id3 && id3 !== 'interval-session')
  assert.notEqual(id1, id2)
  assert.notEqual(id1, id3)
  assert.notEqual(id2, id3)
  assert.equal(eExplicit.getState().sessionId, 'custom-session-42')

  e1.start(0)
  const snap1 = e1.exportSnapshot()
  const restored1 = restoreFromSnapshot(snap1)
  assert.equal(restored1.getState().sessionId, id1)

  const target = createIntervalEngine(cfg)
  target.restoreFromSnapshot(snap1)
  assert.equal(target.getState().sessionId, id1)
})

test('v2.0.26 P1-01 regression: undoLastAction(checkActiveMs) 在 59975ms->60010ms 精确拦截过期发令与已到期后续发令且零副作用，PAUSED 态按冻结时间正常撤销', () => {
  // 1. Restored WAITING deadline (60000ms) with last tick at 59975ms -> undoLastAction(60010) rejects with zero side effects.
  const engWait = createIntervalEngine({
    laneCount: 1,
    repetitions: 2,
    distanceMeters: 50,
    restMode: REST_MODES.INDIVIDUAL,
    restSeconds: 20,
    staggerSeconds: 60,
    lanes: [{ laneNo: 1, swimmers: [{ slotId: 'A', name: '甲' }, { slotId: 'B', name: '乙' }] }]
  })
  engWait.start(0)
  assert.equal(engWait.withdrawSwimmer({ laneNo: 1, slotId: 'B', activeMs: 50000 }).ok, true)
  assert.equal(engWait.tick(59975).ok, true)
  const snapWaitBefore = engWait.exportSnapshot()

  assert.equal(engWait.undoLastAction(-1).reason, 'INVALID_TIME')
  assert.equal(engWait.undoLastAction(59900).reason, 'BACKWARD_TIME')
  const expiredUndo = engWait.undoLastAction(60010)
  assert.equal(expiredUndo.ok, false)
  assert.equal(expiredUndo.reason, 'SCHEDULED_TIME_EXPIRED')
  assert.deepEqual(engWait.exportSnapshot(), snapWaitBefore, 'rejected undoLastAction(60010) MUST mutate zero state')
  assert.equal(engWait.tick(60025).events.length, 0, 'next tick MUST NOT fire expired 60000ms departure')

  // 2. Config A RESTING swimmer (dueMs=60000ms) with last tick at 59975ms -> undoLastAction(60010) rejects as SUBSEQUENT_DEPARTURE_FIRED.
  const engRestA = createIntervalEngine({
    laneCount: 1,
    repetitions: 2,
    distanceMeters: 50,
    restMode: REST_MODES.INDIVIDUAL,
    restSeconds: 20,
    staggerSeconds: 0,
    lanes: [{ laneNo: 1, swimmers: [{ slotId: 'A', name: '甲' }] }]
  })
  engRestA.start(0)
  assert.equal(engRestA.recordTouch({ laneNo: 1, slotId: 'A', activeMs: 40000 }).ok, true)
  assert.equal(engRestA.tick(59975).ok, true)
  const snapRestABefore = engRestA.exportSnapshot()
  const dueUndoA = engRestA.undoLastAction(60010)
  assert.equal(dueUndoA.ok, false)
  assert.equal(dueUndoA.reason, 'SUBSEQUENT_DEPARTURE_FIRED')
  assert.deepEqual(engRestA.exportSnapshot(), snapRestABefore, 'rejected Config A due-departure undo MUST mutate zero state')

  // 3. Config C unified rest (restUntilMs=60000ms) with last tick at 59975ms -> undoLastAction(60010) rejects as SUBSEQUENT_DEPARTURE_FIRED.
  const engRestC = createIntervalEngine({
    laneCount: 2,
    repetitions: 2,
    distanceMeters: 50,
    restMode: REST_MODES.ALL_LANES_SYNC,
    restSeconds: 20,
    staggerSeconds: 0,
    lanes: [
      { laneNo: 1, swimmers: [{ slotId: 'L1-S1', name: '甲' }] },
      { laneNo: 2, swimmers: [{ slotId: 'L2-S1', name: '乙' }] }
    ]
  })
  engRestC.start(0)
  assert.equal(engRestC.recordTouch({ laneNo: 1, slotId: 'L1-S1', activeMs: 30000 }).ok, true)
  assert.equal(engRestC.recordTouch({ laneNo: 2, slotId: 'L2-S1', activeMs: 40000 }).ok, true)
  assert.equal(engRestC.tick(59975).ok, true)
  const snapRestCBefore = engRestC.exportSnapshot()
  const dueUndoC = engRestC.undoLastAction(60010)
  assert.equal(dueUndoC.ok, false)
  assert.equal(dueUndoC.reason, 'SUBSEQUENT_DEPARTURE_FIRED')
  assert.deepEqual(engRestC.exportSnapshot(), snapRestCBefore, 'rejected Config C due-rest undo MUST mutate zero state')

  // 4. Reverse check: PAUSED at 59975ms keeps frozen activeMs (< 60000ms) and allows clean undo without checkActiveMs.
  const engPaused = createIntervalEngine({
    laneCount: 1,
    repetitions: 2,
    distanceMeters: 50,
    restMode: REST_MODES.INDIVIDUAL,
    restSeconds: 20,
    staggerSeconds: 60,
    lanes: [{ laneNo: 1, swimmers: [{ slotId: 'A', name: '甲' }, { slotId: 'B', name: '乙' }] }]
  })
  engPaused.start(0)
  assert.equal(engPaused.withdrawSwimmer({ laneNo: 1, slotId: 'B', activeMs: 50000 }).ok, true)
  assert.equal(engPaused.pause(59975, { reason: 'manual' }).ok, true)
  const pausedUndo = engPaused.undoLastAction()
  assert.equal(pausedUndo.ok, true)
  assert.equal(pausedUndo.activeMs, 59975)
  assert.equal(engPaused.getState().lanes[0].swimmers[1].phase, SWIMMER_PHASE.WAITING)
  assert.equal(engPaused.getState().lanes[0].swimmers[1].dueMs, 60000)
  assert.equal(engPaused.resume(59975).ok, true)
  const t60000 = engPaused.tick(60000)
  assert.equal(t60000.events.length, 1)
  assert.equal(t60000.events[0].slotId, 'B')
  assert.equal(t60000.events[0].scheduledMs, 60000)
})
