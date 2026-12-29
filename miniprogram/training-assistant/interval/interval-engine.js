const {
  REST_MODES,
  hasForbiddenKey,
  normalizeIntervalConfig
} = require('./interval-config')
const {
  RECORD_STATUS,
  createIntervalRecord,
  summarizeIntervalRecords
} = require('./interval-records')

const SESSION_STATUS = Object.freeze({
  IDLE: 'IDLE',
  RUNNING: 'RUNNING',
  PAUSED: 'PAUSED',
  FINISHED: 'FINISHED'
})

const SWIMMER_PHASE = Object.freeze({
  WAITING: 'WAITING',
  SWIMMING: 'SWIMMING',
  RESTING: 'RESTING',
  WAIT_LANE: 'WAIT_LANE',
  DONE: 'DONE',
  WITHDRAWN: 'WITHDRAWN'
})

const ACTION_TYPE = Object.freeze({
  TOUCH: 'TOUCH',
  SKIP: 'SKIP',
  WITHDRAW: 'WITHDRAW',
  FINISH_LANE_ROUND: 'FINISH_LANE_ROUND'
})

const VALID_STATUS_SET = new Set(Object.values(SESSION_STATUS))
const VALID_PHASE_SET = new Set(Object.values(SWIMMER_PHASE))
const PLACEHOLDER_SESSION_ID = 'interval-session'

let nextGeneratedSessionSeq = 0

function generateSessionId() {
  nextGeneratedSessionSeq += 1
  const ts = Date.now().toString(36)
  const seq = nextGeneratedSessionSeq.toString(36)
  const rand = Math.floor(Math.random() * 0x100000).toString(36).padStart(4, '0')
  return `iv-${ts}-${seq}-${rand}`
}

function resolveInitialSessionId(rawSessionId) {
  const cleaned = typeof rawSessionId === 'string' ? rawSessionId.trim() : ''
  if (!cleaned || cleaned === PLACEHOLDER_SESSION_ID) return generateSessionId()
  return cleaned
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value))
}

function cloneSwimmer(sw) {
  return {
    slotId: sw.slotId,
    swimmerId: sw.swimmerId,
    name: sw.name,
    laneNo: sw.laneNo,
    order: sw.order,
    round: sw.round,
    phase: sw.phase,
    dueMs: sw.dueMs,
    startMs: sw.startMs,
    lastTouchMs: sw.lastTouchMs,
    withdrawn: sw.withdrawn,
    departureCount: sw.departureCount
  }
}

function cloneLane(lane) {
  return {
    laneNo: lane.laneNo,
    label: lane.label,
    round: lane.round,
    expectedIds: lane.expectedIds.slice(),
    restUntilMs: lane.restUntilMs,
    done: lane.done,
    swimmers: lane.swimmers.map(cloneSwimmer)
  }
}

function normalizeClockFault(fault, reason, frozenActiveMs) {
  if (!fault) return null
  if (typeof fault === 'string') {
    const code = fault.trim() || 'clock-fault'
    return {
      code,
      reason: typeof reason === 'string' && reason.trim() ? reason.trim() : code,
      frozenActiveMs
    }
  }
  if (typeof fault === 'object') {
    const code = typeof fault.code === 'string' && fault.code.trim() ? fault.code.trim() : 'clock-fault'
    const faultReason = typeof reason === 'string' && reason.trim()
      ? reason.trim()
      : (typeof fault.reason === 'string' && fault.reason.trim() ? fault.reason.trim() : code)
    return { code, reason: faultReason, frozenActiveMs }
  }
  return { code: 'clock-fault', reason: 'clock-fault', frozenActiveMs }
}

function buildInitialLanes(config) {
  return config.lanes.map(cfgLane => ({
    laneNo: cfgLane.laneNo,
    label: cfgLane.label,
    round: 0,
    expectedIds: [],
    restUntilMs: null,
    done: false,
    swimmers: cfgLane.swimmers.map(sw => ({
      slotId: sw.slotId,
      swimmerId: sw.swimmerId,
      name: sw.name,
      laneNo: cfgLane.laneNo,
      order: sw.order,
      round: 0,
      phase: SWIMMER_PHASE.WAITING,
      dueMs: null,
      startMs: null,
      lastTouchMs: null,
      withdrawn: false,
      departureCount: 0
    }))
  }))
}

function createIntervalEngine(rawConfig, options = {}) {
  let config = normalizeIntervalConfig(rawConfig)
  const initialSessionId = resolveInitialSessionId(options.sessionId)

  let state = {
    schemaVersion: 1,
    sessionId: initialSessionId,
    status: SESSION_STATUS.IDLE,
    activeMs: 0,
    revision: 0,
    scheduleVersion: 0,
    clockFault: null,
    pauseReason: '',
    pausedAtMs: null,
    lanes: buildInitialLanes(config),
    records: [],
    undoStack: [],
    nextRecordSeq: 1,
    nextActionSeq: 1
  }

  function nextRecordId() {
    return 'rec-' + (state.nextRecordSeq++)
  }

  function nextActionId() {
    return 'act-' + (state.nextActionSeq++)
  }

  function findLane(laneNo) {
    if (!Number.isSafeInteger(laneNo) || laneNo < 1 || laneNo > state.lanes.length) return null
    return state.lanes[laneNo - 1] || null
  }

  function findSwimmer(lane, slotId) {
    if (!lane || typeof slotId !== 'string' || !slotId) return null
    for (let i = 0; i < lane.swimmers.length; i++) {
      if (lane.swimmers[i].slotId === slotId) return lane.swimmers[i]
    }
    return null
  }

  function hasRecordForRound(laneNo, slotId, round) {
    for (let i = state.records.length - 1; i >= 0; i--) {
      const r = state.records[i]
      if (r.laneNo === laneNo && r.slotId === slotId && r.round === round) return true
    }
    return false
  }

  function makeGoCue(swimmer, scheduledMs, actualMs) {
    return {
      type: 'SWIMMER_GO',
      kind: 'go',
      assetKind: 'start',
      rank: 2,
      audible: true,
      scheduleVersion: state.scheduleVersion,
      laneNo: swimmer.laneNo,
      slotId: swimmer.slotId,
      name: swimmer.name,
      order: swimmer.order,
      round: swimmer.round,
      scheduledMs,
      atMs: scheduledMs,
      actualMs,
      lateMs: Math.max(0, actualMs - scheduledMs)
    }
  }

  function makeFinishCue(actualMs) {
    return {
      type: 'SESSION_FINISHED',
      kind: 'session_end',
      assetKind: 'long',
      rank: 0,
      audible: true,
      scheduleVersion: state.scheduleVersion,
      laneNo: null,
      slotId: null,
      name: '',
      order: null,
      round: null,
      scheduledMs: actualMs,
      atMs: actualMs,
      actualMs,
      lateMs: 0
    }
  }

  function checkSessionFinished(actualMs, events) {
    if (state.status === SESSION_STATUS.FINISHED) return true
    if (state.lanes.length > 0 && state.lanes.every(l => l.done)) {
      state.status = SESSION_STATUS.FINISHED
      events.push(makeFinishCue(actualMs))
      return true
    }
    return false
  }

  function recomputeLaneRoundIndividual(lane) {
    let maxRound = 1
    for (let i = 0; i < lane.swimmers.length; i++) {
      if (lane.swimmers[i].round > maxRound) maxRound = lane.swimmers[i].round
    }
    lane.round = maxRound
  }

  function settleConfigBLane(lane, activeMs) {
    if (config.restMode !== REST_MODES.LANE || lane.done || lane.restUntilMs !== null) {
      return { settled: false, laneDone: lane.done }
    }
    const expected = lane.expectedIds
    for (let i = 0; i < expected.length; i++) {
      const sw = findSwimmer(lane, expected[i])
      if (!sw) continue
      if (sw.phase !== SWIMMER_PHASE.WAIT_LANE && sw.phase !== SWIMMER_PHASE.WITHDRAWN) {
        return { settled: false, laneDone: false }
      }
    }

    const activeSwimmers = lane.swimmers.filter(s => !s.withdrawn)
    if (activeSwimmers.length === 0) {
      lane.done = true
      lane.restUntilMs = null
      lane.expectedIds = []
      return { settled: true, laneDone: true }
    }

    if (lane.round >= config.repetitions) {
      for (let i = 0; i < activeSwimmers.length; i++) {
        activeSwimmers[i].phase = SWIMMER_PHASE.DONE
        activeSwimmers[i].dueMs = null
        activeSwimmers[i].startMs = null
      }
      lane.done = true
      lane.restUntilMs = null
      lane.expectedIds = []
      return { settled: true, laneDone: true }
    }

    lane.restUntilMs = activeMs + config.restMs
    for (let i = 0; i < activeSwimmers.length; i++) {
      activeSwimmers[i].phase = SWIMMER_PHASE.RESTING
      activeSwimmers[i].dueMs = lane.restUntilMs
      activeSwimmers[i].startMs = null
    }
    return { settled: true, laneDone: false }
  }

  // A completed lane can drop out while the other lanes are still swimming or resting.
  // Only the transition from WAIT_LANE to RESTING is a cross-lane undo boundary.
  function settleAllLanes(ts) {
    const activeLanes = state.lanes.filter(l => !l.done)
    if (!activeLanes.length || activeLanes.some(l => l.restUntilMs !== null ||
      l.swimmers.some(s => !s.withdrawn && s.phase !== SWIMMER_PHASE.WAIT_LANE))) {
      return false
    }
    const deadline = ts + config.restMs
    for (const lane of activeLanes) {
      lane.restUntilMs = deadline
      for (const sw of lane.swimmers) {
        if (sw.withdrawn) continue
        sw.phase = SWIMMER_PHASE.RESTING
        sw.dueMs = deadline
      }
    }
    return true
  }

  function otherActiveLanes(laneNo) {
    return state.lanes.filter(l => !l.done && l.laneNo !== laneNo)
  }

  function pushUndo(entry) {
    if (config.restMode === REST_MODES.ALL_LANES_SYNC && entry.triggeredLaneSettlement) {
      entry.otherLaneNos = otherActiveLanes(entry.laneNo).map(l => l.laneNo)
    }
    state.undoStack.push(entry)
  }

  function advancePendingEvents(targetActiveMs) {
    const events = []
    let mutated = false
    state.activeMs = targetActiveMs

    // B and C both rebuild each lane's wave from its planned deadline, never the late tick.
    if (config.restMode !== REST_MODES.INDIVIDUAL) {
      for (let i = 0; i < state.lanes.length; i++) {
        const lane = state.lanes[i]
        if (lane.done || lane.restUntilMs === null || lane.restUntilMs > targetActiveMs) continue
        const waveBaseMs = lane.restUntilMs
        lane.restUntilMs = null
        lane.round += 1
        const activeSwimmers = lane.swimmers.filter(s => !s.withdrawn)
        if (activeSwimmers.length === 0) {
          lane.done = true
          lane.expectedIds = []
        } else {
          lane.expectedIds = activeSwimmers.map(s => s.slotId)
          for (let j = 0; j < activeSwimmers.length; j++) {
            const sw = activeSwimmers[j]
            sw.round = lane.round
            sw.phase = SWIMMER_PHASE.WAITING
            sw.dueMs = waveBaseMs + j * config.staggerMs
            sw.startMs = null
          }
        }
        mutated = true
      }
    }

    // 2. All due swimmer departures (WAITING stagger or Config A RESTING end).
    const dueSwimmers = []
    for (let i = 0; i < state.lanes.length; i++) {
      const lane = state.lanes[i]
      if (lane.done) continue
      for (let j = 0; j < lane.swimmers.length; j++) {
        const sw = lane.swimmers[j]
        if (
          (sw.phase === SWIMMER_PHASE.WAITING || sw.phase === SWIMMER_PHASE.RESTING) &&
          sw.dueMs !== null &&
          sw.dueMs <= targetActiveMs
        ) {
          dueSwimmers.push(sw)
        }
      }
    }

    dueSwimmers.sort((a, b) => a.dueMs - b.dueMs || a.laneNo - b.laneNo || a.order - b.order)

    for (let i = 0; i < dueSwimmers.length; i++) {
      const sw = dueSwimmers[i]
      const scheduledMs = sw.dueMs
      if (sw.phase === SWIMMER_PHASE.RESTING) {
        sw.round += 1
      }
      sw.phase = SWIMMER_PHASE.SWIMMING
      sw.startMs = scheduledMs
      sw.dueMs = null
      sw.departureCount += 1
      events.push(makeGoCue(sw, scheduledMs, targetActiveMs))
      mutated = true
    }

    if (config.restMode === REST_MODES.INDIVIDUAL && mutated) {
      for (let i = 0; i < state.lanes.length; i++) {
        if (!state.lanes[i].done) recomputeLaneRoundIndividual(state.lanes[i])
      }
    }

    if (mutated) {
      checkSessionFinished(targetActiveMs, events)
    }

    return { events, mutated }
  }

  function start(nowActiveMs = 0) {
    if (state.status !== SESSION_STATUS.IDLE) {
      return { ok: false, reason: 'ALREADY_STARTED', message: '训练已启动或已结束。', events: [] }
    }
    if (!Number.isSafeInteger(nowActiveMs) || nowActiveMs < 0) {
      return { ok: false, reason: 'INVALID_TIME', message: '启动时间必须是非负整数毫秒。', events: [] }
    }

    state.status = SESSION_STATUS.RUNNING
    state.activeMs = nowActiveMs
    state.clockFault = null
    state.pauseReason = ''
    state.pausedAtMs = null
    state.scheduleVersion = 1

    for (let i = 0; i < state.lanes.length; i++) {
      const lane = state.lanes[i]
      lane.round = 1
      lane.done = false
      lane.restUntilMs = null
      lane.expectedIds = lane.swimmers.map(s => s.slotId)
      for (let j = 0; j < lane.swimmers.length; j++) {
        const sw = lane.swimmers[j]
        sw.round = 1
        sw.phase = SWIMMER_PHASE.WAITING
        sw.dueMs = nowActiveMs + sw.order * config.staggerMs
        sw.startMs = null
        sw.lastTouchMs = null
        sw.withdrawn = false
        sw.departureCount = 0
      }
    }

    const { events } = advancePendingEvents(nowActiveMs)
    state.revision++

    return {
      ok: true,
      status: state.status,
      activeMs: state.activeMs,
      revision: state.revision,
      scheduleVersion: state.scheduleVersion,
      events
    }
  }

  function tick(nowActiveMs) {
    if (state.status !== SESSION_STATUS.RUNNING) {
      return { ok: false, reason: 'NOT_RUNNING', message: '当前非运行状态，无法推进时钟。', events: [] }
    }
    if (!Number.isSafeInteger(nowActiveMs) || nowActiveMs < 0) {
      return { ok: false, reason: 'INVALID_TIME', message: '推进时间必须是非负整数毫秒。', events: [] }
    }
    if (nowActiveMs < state.activeMs) {
      return { ok: false, reason: 'BACKWARD_TIME', message: '有效时间轴不允许倒流。', events: [] }
    }

    const { events, mutated } = advancePendingEvents(nowActiveMs)
    if (mutated) state.revision++

    return {
      ok: true,
      status: state.status,
      activeMs: state.activeMs,
      revision: state.revision,
      scheduleVersion: state.scheduleVersion,
      events
    }
  }

  function resolveRunningContext(activeMs, laneNo, slotId, actionLabel) {
    if (state.status !== SESSION_STATUS.RUNNING) {
      return { ok: false, reason: 'NOT_RUNNING', message: `训练未在运行状态，无法${actionLabel}。`, events: [] }
    }
    const ts = activeMs === undefined ? state.activeMs : activeMs
    if (!Number.isSafeInteger(ts) || ts < 0) {
      return { ok: false, reason: 'INVALID_TIME', message: '操作时间必须是非负整数毫秒。', events: [] }
    }
    if (ts < state.activeMs) {
      return { ok: false, reason: 'BACKWARD_TIME', message: '操作时间不能早于当前有效时间轴。', events: [] }
    }
    const lane = findLane(laneNo)
    if (!lane) return { ok: false, reason: 'INVALID_LANE', message: '无效泳道编号。', events: [] }
    if (slotId !== undefined) {
      const swimmer = findSwimmer(lane, slotId)
      if (!swimmer) return { ok: false, reason: 'INVALID_SWIMMER', message: '该泳道不存在指定队员。', events: [] }
      return { ok: true, ts, lane, swimmer }
    }
    return { ok: true, ts, lane, swimmer: null }
  }

  function applySwimmerRepOutcome(swimmer, ts) {
    swimmer.startMs = null
    swimmer.dueMs = null
    if (config.restMode !== REST_MODES.LANE && swimmer.round >= config.repetitions) {
      swimmer.phase = SWIMMER_PHASE.DONE
    } else if (config.restMode === REST_MODES.INDIVIDUAL) {
      swimmer.phase = SWIMMER_PHASE.RESTING
      swimmer.dueMs = ts + config.restMs
    } else {
      swimmer.phase = SWIMMER_PHASE.WAIT_LANE
    }
  }

  function settleRepOutcomes(lane, ts) {
    if (config.restMode === REST_MODES.LANE) return settleConfigBLane(lane, ts).settled
    lane.done = lane.swimmers.every(s => s.withdrawn || s.phase === SWIMMER_PHASE.DONE)
    if (config.restMode === REST_MODES.INDIVIDUAL) return false
    if (lane.done) {
      lane.restUntilMs = null
      lane.expectedIds = []
    }
    return settleAllLanes(ts)
  }

  function recordTouch({ laneNo, slotId, activeMs } = {}) {
    const ctx = resolveRunningContext(activeMs, laneNo, slotId, '记录触壁')
    if (!ctx.ok) return ctx
    const { ts, lane, swimmer } = ctx

    // Pre-check before mutating activeMs so rejected touches leave state untouched.
    if (lane.done) {
      return { ok: false, reason: 'LANE_DONE', message: '该泳道已完成全部趟次。', events: [] }
    }
    if (swimmer.withdrawn || swimmer.phase === SWIMMER_PHASE.WITHDRAWN) {
      return { ok: false, reason: 'SWIMMER_WITHDRAWN', message: '该队员已中途上岸退出。', events: [] }
    }
    if (swimmer.phase === SWIMMER_PHASE.DONE) {
      return { ok: false, reason: 'SWIMMER_DONE', message: '该队员已完成全部趟次。', events: [] }
    }
    if (swimmer.phase === SWIMMER_PHASE.WAIT_LANE) {
      return { ok: false, reason: 'DUPLICATE_TOUCH', message: '该队员本趟已触壁或已处理，请勿重复触壁。', events: [] }
    }
    if (swimmer.phase === SWIMMER_PHASE.RESTING && (swimmer.dueMs === null || swimmer.dueMs > ts)) {
      return { ok: false, reason: 'DUPLICATE_TOUCH', message: '该队员当前处于休息阶段，请勿重复触壁。', events: [] }
    }
    if (swimmer.phase === SWIMMER_PHASE.WAITING && (swimmer.dueMs === null || swimmer.dueMs > ts)) {
      return { ok: false, reason: 'SWIMMER_NOT_SWIMMING', message: '该队员尚未发令下水。', events: [] }
    }

    const adv = advancePendingEvents(ts)
    const events = adv.events

    if (swimmer.phase !== SWIMMER_PHASE.SWIMMING || swimmer.startMs === null) {
      if (adv.mutated) state.revision++
      return { ok: false, reason: 'SWIMMER_NOT_SWIMMING', message: '该队员当前非游进状态，无法触壁。', events }
    }
    if (hasRecordForRound(laneNo, slotId, swimmer.round)) {
      if (adv.mutated) state.revision++
      return { ok: false, reason: 'DUPLICATE_TOUCH', message: '同一队员同趟次不允许重复触壁。', events }
    }

    const netMs = ts - swimmer.startMs
    if (netMs < 0) {
      return { ok: false, reason: 'INVALID_NET_TIME', message: '单趟净时不能为负。', events }
    }

    const prevLaneState = cloneLane(lane)
    const prevSessionStatus = state.status
    const departureCounts = { [slotId]: swimmer.departureCount }
    const actionId = nextActionId()

    const record = createIntervalRecord({
      recordId: nextRecordId(),
      actionId,
      laneNo,
      slotId: swimmer.slotId,
      swimmerId: swimmer.swimmerId,
      name: swimmer.name,
      order: swimmer.order,
      round: swimmer.round,
      status: RECORD_STATUS.VALID,
      distanceMeters: config.distanceMeters,
      startMs: swimmer.startMs,
      touchMs: ts,
      netMs,
      recordedAtMs: ts
    })
    state.records.push(record)
    swimmer.lastTouchMs = ts

    applySwimmerRepOutcome(swimmer, ts)
    const triggeredLaneSettlement = settleRepOutcomes(lane, ts)
    checkSessionFinished(ts, events)

    pushUndo({
      actionId,
      type: ACTION_TYPE.TOUCH,
      laneNo,
      affectedSlotIds: [slotId],
      createdRecordIds: [record.recordId],
      triggeredLaneSettlement,
      actionActiveMs: ts,
      laneRoundAtAction: prevLaneState.round,
      swimmerDepartureCounts: departureCounts,
      prevLaneState,
      prevSessionStatus
    })

    state.revision++

    return {
      ok: true,
      actionId,
      record: cloneJson(record),
      activeMs: state.activeMs,
      revision: state.revision,
      scheduleVersion: state.scheduleVersion,
      laneDone: lane.done,
      sessionFinished: state.status === SESSION_STATUS.FINISHED,
      events
    }
  }

  function skipRep({ laneNo, slotId, activeMs } = {}) {
    const ctx = resolveRunningContext(activeMs, laneNo, slotId, '跳过单趟')
    if (!ctx.ok) return ctx
    const { ts, lane, swimmer } = ctx

    if (lane.done) {
      return { ok: false, reason: 'LANE_DONE', message: '该泳道已完成全部趟次。', events: [] }
    }
    if (swimmer.withdrawn || swimmer.phase === SWIMMER_PHASE.WITHDRAWN) {
      return { ok: false, reason: 'SWIMMER_WITHDRAWN', message: '该队员已中途上岸退出。', events: [] }
    }
    if (swimmer.phase === SWIMMER_PHASE.DONE) {
      return { ok: false, reason: 'SWIMMER_DONE', message: '该队员已完成全部趟次。', events: [] }
    }
    if (swimmer.phase === SWIMMER_PHASE.WAIT_LANE) {
      return { ok: false, reason: 'ALREADY_RESOLVED', message: '该队员本趟已结束，无需跳过。', events: [] }
    }
    if (swimmer.phase === SWIMMER_PHASE.RESTING && (swimmer.dueMs === null || swimmer.dueMs > ts)) {
      return { ok: false, reason: 'SWIMMER_RESTING', message: '该队员当前处于休息中，无法跳过。', events: [] }
    }

    const adv = advancePendingEvents(ts)
    const events = adv.events

    if (swimmer.phase !== SWIMMER_PHASE.SWIMMING && swimmer.phase !== SWIMMER_PHASE.WAITING) {
      if (adv.mutated) state.revision++
      return { ok: false, reason: 'SWIMMER_NOT_ELIGIBLE', message: '该队员当前状态不可跳过本趟。', events }
    }
    if (hasRecordForRound(laneNo, slotId, swimmer.round)) {
      if (adv.mutated) state.revision++
      return { ok: false, reason: 'ALREADY_RESOLVED', message: '该队员本趟已有记录。', events }
    }

    const prevLaneState = cloneLane(lane)
    const prevSessionStatus = state.status
    const departureCounts = { [slotId]: swimmer.departureCount }
    const wasWaiting = swimmer.phase === SWIMMER_PHASE.WAITING
    const actionId = nextActionId()

    if (wasWaiting) state.scheduleVersion++

    const record = createIntervalRecord({
      recordId: nextRecordId(),
      actionId,
      laneNo,
      slotId: swimmer.slotId,
      swimmerId: swimmer.swimmerId,
      name: swimmer.name,
      order: swimmer.order,
      round: swimmer.round,
      status: RECORD_STATUS.SKIPPED,
      distanceMeters: 0,
      startMs: swimmer.startMs,
      touchMs: ts,
      netMs: null,
      recordedAtMs: ts
    })
    state.records.push(record)

    applySwimmerRepOutcome(swimmer, ts)
    const triggeredLaneSettlement = settleRepOutcomes(lane, ts)
    checkSessionFinished(ts, events)

    pushUndo({
      actionId,
      type: ACTION_TYPE.SKIP,
      laneNo,
      affectedSlotIds: [slotId],
      createdRecordIds: [record.recordId],
      triggeredLaneSettlement,
      actionActiveMs: ts,
      laneRoundAtAction: prevLaneState.round,
      swimmerDepartureCounts: departureCounts,
      prevLaneState,
      prevSessionStatus
    })

    state.revision++

    return {
      ok: true,
      actionId,
      record: cloneJson(record),
      activeMs: state.activeMs,
      revision: state.revision,
      scheduleVersion: state.scheduleVersion,
      laneDone: lane.done,
      sessionFinished: state.status === SESSION_STATUS.FINISHED,
      events
    }
  }

  function withdrawSwimmer({ laneNo, slotId, activeMs } = {}) {
    const ctx = resolveRunningContext(activeMs, laneNo, slotId, '执行中途退出')
    if (!ctx.ok) return ctx
    const { ts, lane, swimmer } = ctx

    if (lane.done) {
      return { ok: false, reason: 'LANE_DONE', message: '该泳道已完成全部趟次。', events: [] }
    }
    if (swimmer.withdrawn || swimmer.phase === SWIMMER_PHASE.WITHDRAWN) {
      return { ok: false, reason: 'ALREADY_WITHDRAWN', message: '该队员已退出。', events: [] }
    }
    if (swimmer.phase === SWIMMER_PHASE.DONE) {
      return { ok: false, reason: 'SWIMMER_DONE', message: '该队员已完成全部趟次，无法退出。', events: [] }
    }

    const adv = advancePendingEvents(ts)
    const events = adv.events

    if (lane.done || swimmer.withdrawn || swimmer.phase === SWIMMER_PHASE.DONE) {
      if (adv.mutated) state.revision++
      return { ok: false, reason: 'SWIMMER_NOT_ELIGIBLE', message: '该队员当前状态不可退出。', events }
    }

    const prevLaneState = cloneLane(lane)
    const prevSessionStatus = state.status
    const departureCounts = { [slotId]: swimmer.departureCount }
    const hadPendingDue = swimmer.dueMs !== null
    const actionId = nextActionId()

    swimmer.withdrawn = true
    swimmer.phase = SWIMMER_PHASE.WITHDRAWN
    swimmer.dueMs = null
    swimmer.startMs = null

    let scheduleChanged = hadPendingDue
    let triggeredLaneSettlement = false

    const allDoneOrWithdrawn = lane.swimmers.every(
      s => s.withdrawn || s.phase === SWIMMER_PHASE.DONE
    )

    if (config.restMode === REST_MODES.ALL_LANES_SYNC) {
      triggeredLaneSettlement = settleRepOutcomes(lane, ts)
    } else if (allDoneOrWithdrawn) {
      if (lane.restUntilMs !== null) scheduleChanged = true
      lane.done = true
      lane.restUntilMs = null
      lane.expectedIds = []
      triggeredLaneSettlement = true
    } else if (config.restMode === REST_MODES.LANE && lane.restUntilMs === null) {
      triggeredLaneSettlement = settleConfigBLane(lane, ts).settled
    }

    if (scheduleChanged) state.scheduleVersion++

    checkSessionFinished(ts, events)

    pushUndo({
      actionId,
      type: ACTION_TYPE.WITHDRAW,
      laneNo,
      affectedSlotIds: [slotId],
      createdRecordIds: [],
      triggeredLaneSettlement,
      actionActiveMs: ts,
      laneRoundAtAction: prevLaneState.round,
      swimmerDepartureCounts: departureCounts,
      prevLaneState,
      prevSessionStatus
    })

    state.revision++

    return {
      ok: true,
      actionId,
      activeMs: state.activeMs,
      revision: state.revision,
      scheduleVersion: state.scheduleVersion,
      laneDone: lane.done,
      sessionFinished: state.status === SESSION_STATUS.FINISHED,
      events
    }
  }

  function finishLaneRound({ laneNo, activeMs } = {}) {
    const ctx = resolveRunningContext(activeMs, laneNo, undefined, '执行全道收尾')
    if (!ctx.ok) return ctx
    const { ts, lane } = ctx
    if (lane.done) {
      return { ok: false, reason: 'LANE_DONE', message: '该泳道已完成全部趟次。', events: [] }
    }
    if (lane.restUntilMs !== null && lane.restUntilMs > ts) {
      return { ok: false, reason: 'LANE_RESTING', message: '该泳道当前处于统一休息阶段。', events: [] }
    }

    const adv = advancePendingEvents(ts)
    const events = adv.events

    if (lane.done || lane.restUntilMs !== null) {
      if (adv.mutated) state.revision++
      return { ok: false, reason: 'NO_PENDING_SWIMMERS', message: '当前泳道没有待收尾的队员。', events }
    }

    const targets = lane.swimmers.filter(
      s => s.phase === SWIMMER_PHASE.WAITING || s.phase === SWIMMER_PHASE.SWIMMING
    )
    if (targets.length === 0) {
      if (adv.mutated) state.revision++
      return { ok: false, reason: 'NO_PENDING_SWIMMERS', message: '当前泳道本趟没有待完成的队员。', events }
    }

    const prevLaneState = cloneLane(lane)
    const prevSessionStatus = state.status
    const actionId = nextActionId()
    const affectedSlotIds = []
    const createdRecordIds = []
    const createdRecords = []
    const departureCounts = {}
    let hadWaiting = false

    for (let i = 0; i < targets.length; i++) {
      const sw = targets[i]
      if (sw.phase === SWIMMER_PHASE.WAITING) hadWaiting = true
      affectedSlotIds.push(sw.slotId)
      departureCounts[sw.slotId] = sw.departureCount

      const rec = createIntervalRecord({
        recordId: nextRecordId(),
        actionId,
        laneNo,
        slotId: sw.slotId,
        swimmerId: sw.swimmerId,
        name: sw.name,
        order: sw.order,
        round: sw.round,
        status: RECORD_STATUS.SKIPPED,
        distanceMeters: 0,
        startMs: sw.startMs,
        touchMs: ts,
        netMs: null,
        recordedAtMs: ts
      })
      state.records.push(rec)
      createdRecordIds.push(rec.recordId)
      createdRecords.push(cloneJson(rec))

      applySwimmerRepOutcome(sw, ts)
    }

    if (hadWaiting) state.scheduleVersion++

    const triggeredLaneSettlement = settleRepOutcomes(lane, ts)

    checkSessionFinished(ts, events)

    pushUndo({
      actionId,
      type: ACTION_TYPE.FINISH_LANE_ROUND,
      laneNo,
      affectedSlotIds,
      createdRecordIds,
      triggeredLaneSettlement,
      actionActiveMs: ts,
      laneRoundAtAction: prevLaneState.round,
      swimmerDepartureCounts: departureCounts,
      prevLaneState,
      prevSessionStatus
    })

    state.revision++

    return {
      ok: true,
      actionId,
      skippedSlotIds: affectedSlotIds,
      records: createdRecords,
      activeMs: state.activeMs,
      revision: state.revision,
      scheduleVersion: state.scheduleVersion,
      laneDone: lane.done,
      sessionFinished: state.status === SESSION_STATUS.FINISHED,
      events
    }
  }

  function undoLastAction(checkActiveMs) {
    if (state.status === SESSION_STATUS.IDLE) {
      return { ok: false, reason: 'NOT_STARTED', message: '训练尚未开始，无法撤销。' }
    }
    if (state.undoStack.length === 0) {
      return { ok: false, reason: 'NOTHING_TO_UNDO', message: '没有可撤销的操作。' }
    }

    let effectiveCheckMs = state.activeMs
    if (checkActiveMs !== undefined) {
      const rawCheckMs = (checkActiveMs && typeof checkActiveMs === 'object')
        ? checkActiveMs.activeMs
        : checkActiveMs
      if (!Number.isSafeInteger(rawCheckMs) || rawCheckMs < 0) {
        return { ok: false, reason: 'INVALID_TIME', message: '撤销校验时间必须是非负整数毫秒。' }
      }
      if (rawCheckMs < state.activeMs) {
        return { ok: false, reason: 'BACKWARD_TIME', message: '撤销校验时间不能早于当前有效时间轴。' }
      }
      effectiveCheckMs = Math.max(state.activeMs, rawCheckMs)
    }

    const entry = state.undoStack[state.undoStack.length - 1]
    const lane = findLane(entry.laneNo)
    if (!lane) {
      return { ok: false, reason: 'INVALID_LANE', message: '撤销目标泳道不存在。' }
    }

    // The v1 store keeps only known undo fields. Once newer actions are undone, the
    // other unfinished lanes are exactly the participants, even if this lane emptied.
    const undoSync = config.restMode === REST_MODES.ALL_LANES_SYNC && entry.triggeredLaneSettlement
    const otherLanes = undoSync ? otherActiveLanes(entry.laneNo) : []
    const laneRestDue = !lane.done && lane.restUntilMs !== null && lane.restUntilMs <= effectiveCheckMs
    const otherLaneAdvancedOrDue = otherLanes.some(
      l => l.round > entry.laneRoundAtAction || (!l.done && l.restUntilMs !== null && l.restUntilMs <= effectiveCheckMs)
    )
    if (config.restMode !== REST_MODES.INDIVIDUAL &&
      (lane.round > entry.laneRoundAtAction || laneRestDue || otherLaneAdvancedOrDue)) {
      return {
        ok: false,
        reason: 'SUBSEQUENT_DEPARTURE_FIRED',
        message: '受影响泳道已触发后续发令，无法撤销。'
      }
    }
    for (let i = 0; i < entry.affectedSlotIds.length; i++) {
      const slotId = entry.affectedSlotIds[i]
      const currentSw = findSwimmer(lane, slotId)
      const prevDepCount = entry.swimmerDepartureCounts[slotId]
      const pendingDepartureDue = Boolean(
        currentSw &&
        !lane.done &&
        (currentSw.phase === SWIMMER_PHASE.WAITING || currentSw.phase === SWIMMER_PHASE.RESTING) &&
        currentSw.dueMs !== null &&
        currentSw.dueMs <= effectiveCheckMs
      )
      if (currentSw && Number.isSafeInteger(prevDepCount) && (currentSw.departureCount > prevDepCount || pendingDepartureDue)) {
        return {
          ok: false,
          reason: 'SUBSEQUENT_DEPARTURE_FIRED',
          message: '受影响队员已触发后续发令，无法撤销。'
        }
      }
    }

    if (undoSync) {
      const deadline = entry.actionActiveMs + config.restMs
      const participants = entry.otherLaneNos
      if ((participants && (participants.length !== otherLanes.length ||
        otherLanes.some((l, i) => l.laneNo !== participants[i]))) ||
        (!lane.done && lane.restUntilMs !== deadline) || otherLanes.some(l => l.restUntilMs !== deadline)) {
        return { ok: false, reason: 'INVALID_SETTLEMENT', message: '全场休息计划已变更，无法撤销。' }
      }
    }

    // Refuse undo if restoring any expired WAITING/RESTING deadline or unified rest.
    const swimmersToRestore = entry.triggeredLaneSettlement
      ? entry.prevLaneState.swimmers
      : entry.affectedSlotIds
        .map(slotId => findSwimmer(entry.prevLaneState, slotId))
        .filter(Boolean)

    for (let i = 0; i < swimmersToRestore.length; i++) {
      const prevSw = swimmersToRestore[i]
      if (
        (prevSw.phase === SWIMMER_PHASE.WAITING || prevSw.phase === SWIMMER_PHASE.RESTING) &&
        prevSw.dueMs !== null &&
        prevSw.dueMs <= effectiveCheckMs
      ) {
        return {
          ok: false,
          reason: 'SCHEDULED_TIME_EXPIRED',
          message: '原定发令时间已过，无法撤销。'
        }
      }
    }

    if (
      config.restMode !== REST_MODES.INDIVIDUAL &&
      entry.prevLaneState.restUntilMs !== null &&
      entry.prevLaneState.restUntilMs <= effectiveCheckMs
    ) {
      return {
        ok: false,
        reason: 'SCHEDULED_TIME_EXPIRED',
        message: '原定统一休息截止时间已过，无法撤销。'
      }
    }

    state.undoStack.pop()

    if (entry.createdRecordIds.length > 0) {
      const removeSet = new Set(entry.createdRecordIds)
      state.records = state.records.filter(r => !removeSet.has(r.recordId))
    }

    if (entry.triggeredLaneSettlement) {
      state.lanes[entry.laneNo - 1] = cloneLane(entry.prevLaneState)
      for (const other of otherLanes) {
        other.restUntilMs = null
        for (const sw of other.swimmers) {
          if (sw.phase !== SWIMMER_PHASE.RESTING) continue
          sw.phase = SWIMMER_PHASE.WAIT_LANE
          sw.dueMs = null
        }
      }
    } else {
      const affectedSet = new Set(entry.affectedSlotIds)
      for (let i = 0; i < lane.swimmers.length; i++) {
        const slotId = lane.swimmers[i].slotId
        if (!affectedSet.has(slotId)) continue
        const prevSw = findSwimmer(entry.prevLaneState, slotId)
        if (prevSw) lane.swimmers[i] = cloneSwimmer(prevSw)
      }
      lane.done = lane.swimmers.every(
        s => s.phase === SWIMMER_PHASE.DONE || s.phase === SWIMMER_PHASE.WITHDRAWN
      )
      if (config.restMode !== REST_MODES.INDIVIDUAL) {
        lane.expectedIds = entry.prevLaneState.expectedIds.slice()
        if (entry.prevLaneState.restUntilMs !== null && !lane.done) {
          lane.restUntilMs = entry.prevLaneState.restUntilMs
        }
      } else {
        recomputeLaneRoundIndividual(lane)
      }
    }

    if (state.status === SESSION_STATUS.FINISHED && !state.lanes.every(l => l.done)) {
      state.status = SESSION_STATUS.RUNNING
    }

    state.scheduleVersion++
    state.revision++

    return {
      ok: true,
      undoneActionId: entry.actionId,
      undoneType: entry.type,
      laneNo: entry.laneNo,
      removedRecordIds: entry.createdRecordIds.slice(),
      activeMs: state.activeMs,
      revision: state.revision,
      scheduleVersion: state.scheduleVersion
    }
  }

  function pause(activeMs, { reason = 'manual', fault = null } = {}) {
    if (state.status !== SESSION_STATUS.RUNNING) {
      return { ok: false, reason: 'NOT_RUNNING', message: '当前非运行状态，无法暂停。', events: [] }
    }

    let events = []
    if (fault) {
      // Clock fault: freeze at last trusted state.activeMs; never credit untrusted gap time.
      state.clockFault = normalizeClockFault(fault, reason, state.activeMs)
    } else {
      if (activeMs !== undefined && activeMs !== null) {
        if (!Number.isSafeInteger(activeMs) || activeMs < 0) {
          return { ok: false, reason: 'INVALID_TIME', message: '暂停时间必须是非负整数毫秒。', events: [] }
        }
        if (activeMs < state.activeMs) {
          return { ok: false, reason: 'BACKWARD_TIME', message: '暂停时间不能早于当前有效时间轴。', events: [] }
        }
        const adv = advancePendingEvents(activeMs)
        events = adv.events
        if (state.status === SESSION_STATUS.FINISHED) {
          if (adv.mutated) state.revision++
          return {
            ok: false,
            reason: 'ALREADY_FINISHED',
            message: '训练已自然结束。',
            finished: true,
            events
          }
        }
      }
      state.clockFault = null
    }

    state.status = SESSION_STATUS.PAUSED
    state.pauseReason = typeof reason === 'string' && reason.trim()
      ? reason.trim()
      : (fault ? 'clock-fault' : 'manual')
    state.pausedAtMs = state.activeMs
    state.revision++

    return {
      ok: true,
      status: state.status,
      activeMs: state.activeMs,
      clockFault: state.clockFault ? Object.assign({}, state.clockFault) : null,
      revision: state.revision,
      scheduleVersion: state.scheduleVersion,
      events
    }
  }

  function resume(activeMs) {
    if (state.status !== SESSION_STATUS.PAUSED) {
      return { ok: false, reason: 'NOT_PAUSED', message: '当前非暂停状态，无法恢复。', events: [] }
    }

    const targetMs = activeMs === undefined || activeMs === null ? state.activeMs : activeMs
    if (!Number.isSafeInteger(targetMs) || targetMs < 0) {
      return { ok: false, reason: 'INVALID_TIME', message: '恢复时间必须是非负整数毫秒。', events: [] }
    }
    if (targetMs < state.activeMs) {
      return { ok: false, reason: 'BACKWARD_TIME', message: '恢复时间不能早于冻结时间。', events: [] }
    }

    state.status = SESSION_STATUS.RUNNING
    state.clockFault = null
    state.pauseReason = ''
    state.pausedAtMs = null

    let events = []
    if (targetMs > state.activeMs) {
      const adv = advancePendingEvents(targetMs)
      events = adv.events
    }

    state.revision++

    return {
      ok: true,
      status: state.status,
      activeMs: state.activeMs,
      revision: state.revision,
      scheduleVersion: state.scheduleVersion,
      events
    }
  }

  function handleClockSample(sample) {
    if (!sample || typeof sample !== 'object') {
      return { ok: false, reason: 'INVALID_SAMPLE', message: '无效时钟采样数据。', events: [] }
    }
    if (sample.fault) {
      return pause(state.activeMs, { reason: 'clock-fault', fault: sample.fault })
    }
    return tick(sample.time)
  }

  function getScheduledEvents() {
    if (state.status !== SESSION_STATUS.RUNNING && state.status !== SESSION_STATUS.PAUSED) {
      return []
    }
    const planned = []
    for (let i = 0; i < state.lanes.length; i++) {
      const lane = state.lanes[i]
      if (lane.done) continue
      if (config.restMode !== REST_MODES.INDIVIDUAL && lane.restUntilMs !== null) {
        const activeSwimmers = lane.swimmers.filter(s => !s.withdrawn)
        for (let j = 0; j < activeSwimmers.length; j++) {
          const sw = activeSwimmers[j]
          const scheduledMs = lane.restUntilMs + j * config.staggerMs
          planned.push({
            type: 'SWIMMER_GO',
            kind: 'go',
            assetKind: 'start',
            rank: 2,
            audible: true,
            scheduleVersion: state.scheduleVersion,
            laneNo: lane.laneNo,
            slotId: sw.slotId,
            name: sw.name,
            order: sw.order,
            round: lane.round + 1,
            scheduledMs,
            atMs: scheduledMs
          })
        }
        continue
      }

      for (let j = 0; j < lane.swimmers.length; j++) {
        const sw = lane.swimmers[j]
        if (
          (sw.phase === SWIMMER_PHASE.WAITING || sw.phase === SWIMMER_PHASE.RESTING) &&
          sw.dueMs !== null
        ) {
          planned.push({
            type: 'SWIMMER_GO',
            kind: 'go',
            assetKind: 'start',
            rank: 2,
            audible: true,
            scheduleVersion: state.scheduleVersion,
            laneNo: lane.laneNo,
            slotId: sw.slotId,
            name: sw.name,
            order: sw.order,
            round: sw.phase === SWIMMER_PHASE.RESTING ? sw.round + 1 : sw.round,
            scheduledMs: sw.dueMs,
            atMs: sw.dueMs
          })
        }
      }
    }
    planned.sort((a, b) => a.scheduledMs - b.scheduledMs || a.laneNo - b.laneNo || a.order - b.order)
    return planned
  }

  function exportSnapshot() {
    return cloneJson({
      schemaVersion: 1,
      sessionId: state.sessionId,
      status: state.status,
      activeMs: state.activeMs,
      revision: state.revision,
      scheduleVersion: state.scheduleVersion,
      clockFault: state.clockFault,
      pauseReason: state.pauseReason,
      pausedAtMs: state.pausedAtMs,
      config,
      lanes: state.lanes,
      records: state.records,
      undoStack: state.undoStack,
      nextRecordSeq: state.nextRecordSeq,
      nextActionSeq: state.nextActionSeq
    })
  }

  function restoreFromSnapshot(snapshot) {
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
      throw new Error('无效的间歇训练快照。')
    }
    if (hasForbiddenKey(snapshot)) {
      throw new Error('间歇训练快照包含禁止的敏感字段。')
    }
    if (snapshot.schemaVersion !== 1) {
      throw new Error('不支持的间歇训练快照版本。')
    }
    if (!VALID_STATUS_SET.has(snapshot.status)) {
      throw new Error('间歇训练快照状态非法。')
    }
    if (!Number.isSafeInteger(snapshot.activeMs) || snapshot.activeMs < 0) {
      throw new Error('间歇训练快照 activeMs 非法。')
    }
    if (!Number.isSafeInteger(snapshot.revision) || snapshot.revision < 0) {
      throw new Error('间歇训练快照 revision 非法。')
    }
    if (!Number.isSafeInteger(snapshot.scheduleVersion) || snapshot.scheduleVersion < 0) {
      throw new Error('间歇训练快照 scheduleVersion 非法。')
    }

    const restoredConfig = normalizeIntervalConfig(snapshot.config)
    if (!Array.isArray(snapshot.lanes) || snapshot.lanes.length !== restoredConfig.laneCount) {
      throw new Error('间歇训练快照泳道数量与配置不一致。')
    }

    const restoredLanes = []
    for (let i = 0; i < restoredConfig.lanes.length; i++) {
      const cfgLane = restoredConfig.lanes[i]
      const snapLane = snapshot.lanes[i]
      if (!snapLane || typeof snapLane !== 'object' || snapLane.laneNo !== cfgLane.laneNo) {
        throw new Error(`间歇训练快照第${cfgLane.laneNo}道数据损坏。`)
      }
      if (!Array.isArray(snapLane.swimmers) || snapLane.swimmers.length !== cfgLane.swimmers.length) {
        throw new Error(`间歇训练快照第${cfgLane.laneNo}道队员数量不一致。`)
      }
      const swimmers = snapLane.swimmers.map((sw, idx) => {
        if (!sw || typeof sw !== 'object' || !VALID_PHASE_SET.has(sw.phase)) {
          throw new Error(`间歇训练快照第${cfgLane.laneNo}道队员状态损坏。`)
        }
        const cfgSw = cfgLane.swimmers[idx]
        return {
          slotId: cfgSw.slotId,
          swimmerId: cfgSw.swimmerId,
          name: cfgSw.name,
          laneNo: cfgLane.laneNo,
          order: cfgSw.order,
          round: Number.isSafeInteger(sw.round) && sw.round >= 0 ? sw.round : 0,
          phase: sw.phase,
          dueMs: Number.isSafeInteger(sw.dueMs) && sw.dueMs >= 0 ? sw.dueMs : null,
          startMs: Number.isSafeInteger(sw.startMs) && sw.startMs >= 0 ? sw.startMs : null,
          lastTouchMs: Number.isSafeInteger(sw.lastTouchMs) && sw.lastTouchMs >= 0 ? sw.lastTouchMs : null,
          withdrawn: sw.withdrawn === true || sw.phase === SWIMMER_PHASE.WITHDRAWN,
          departureCount: Number.isSafeInteger(sw.departureCount) && sw.departureCount >= 0 ? sw.departureCount : 0
        }
      })
      restoredLanes.push({
        laneNo: cfgLane.laneNo,
        label: cfgLane.label,
        round: Number.isSafeInteger(snapLane.round) && snapLane.round >= 0 ? snapLane.round : 0,
        expectedIds: Array.isArray(snapLane.expectedIds) ? snapLane.expectedIds.filter(id => typeof id === 'string') : [],
        restUntilMs: Number.isSafeInteger(snapLane.restUntilMs) && snapLane.restUntilMs >= 0 ? snapLane.restUntilMs : null,
        done: snapLane.done === true,
        swimmers
      })
    }

    if (restoredConfig.restMode === REST_MODES.ALL_LANES_SYNC) {
      const active = restoredLanes.filter(l => !l.done)
      const first = active[0]
      for (const lane of restoredLanes) {
        const ongoing = lane.swimmers.filter(s => !s.withdrawn && s.phase !== SWIMMER_PHASE.DONE)
        const deadline = lane.restUntilMs
        if (lane.done !== (ongoing.length === 0) || (lane.done && deadline !== null) ||
          (!lane.done && (lane.round !== first.round || deadline !== first.restUntilMs))) {
          throw new Error('全场统一休息快照泳道趟次或截止时间不一致。')
        }
        if (deadline !== null && (deadline <= snapshot.activeMs || lane.round >= restoredConfig.repetitions)) {
          throw new Error('全场统一休息快照截止时间非法。')
        }
        for (const sw of ongoing) {
          const resting = sw.phase === SWIMMER_PHASE.RESTING
          if (sw.round !== lane.round || resting !== (deadline !== null) ||
            (resting && sw.dueMs !== deadline) ||
            ((resting || sw.phase === SWIMMER_PHASE.WAIT_LANE) && sw.startMs !== null) ||
            (sw.phase === SWIMMER_PHASE.WAIT_LANE && sw.dueMs !== null)) {
            throw new Error('全场统一休息快照队员状态与泳道计划不一致。')
          }
        }
      }
      if ((snapshot.status === SESSION_STATUS.FINISHED) !== !first ||
        (first && first.restUntilMs === null && !active.some(l => l.swimmers.some(s =>
          s.phase === SWIMMER_PHASE.SWIMMING || s.phase === SWIMMER_PHASE.WAITING)))) {
        throw new Error('全场统一休息快照训练阶段不一致。')
      }
    }

    const restoredRecords = Array.isArray(snapshot.records)
      ? snapshot.records.map(r => createIntervalRecord(r))
      : []

    config = restoredConfig
    const restoredSessionId = typeof snapshot.sessionId === 'string' && snapshot.sessionId.trim()
      ? snapshot.sessionId.trim()
      : state.sessionId
    state = {
      schemaVersion: 1,
      sessionId: restoredSessionId,
      status: snapshot.status,
      activeMs: snapshot.activeMs,
      revision: snapshot.revision,
      scheduleVersion: snapshot.scheduleVersion,
      clockFault: snapshot.clockFault ? cloneJson(snapshot.clockFault) : null,
      pauseReason: typeof snapshot.pauseReason === 'string' ? snapshot.pauseReason : '',
      pausedAtMs: Number.isSafeInteger(snapshot.pausedAtMs) ? snapshot.pausedAtMs : null,
      lanes: restoredLanes,
      records: restoredRecords,
      undoStack: Array.isArray(snapshot.undoStack) ? cloneJson(snapshot.undoStack) : [],
      nextRecordSeq: Number.isSafeInteger(snapshot.nextRecordSeq) && snapshot.nextRecordSeq >= 1
        ? snapshot.nextRecordSeq
        : restoredRecords.length + 1,
      nextActionSeq: Number.isSafeInteger(snapshot.nextActionSeq) && snapshot.nextActionSeq >= 1
        ? snapshot.nextActionSeq
        : 1
    }

    return getState()
  }

  function getState() {
    return {
      schemaVersion: state.schemaVersion,
      sessionId: state.sessionId,
      status: state.status,
      activeMs: state.activeMs,
      revision: state.revision,
      scheduleVersion: state.scheduleVersion,
      clockFault: state.clockFault ? Object.assign({}, state.clockFault) : null,
      pauseReason: state.pauseReason,
      pausedAtMs: state.pausedAtMs,
      config,
      lanes: state.lanes.map(cloneLane),
      records: cloneJson(state.records),
      canUndo: state.undoStack.length > 0
    }
  }

  function getSummary() {
    return summarizeIntervalRecords(getState())
  }

  return {
    getState,
    getScheduledEvents,
    getSummary,
    start,
    tick,
    handleClockSample,
    recordTouch,
    skipRep,
    withdrawSwimmer,
    finishLaneRound,
    undoLastAction,
    pause,
    resume,
    exportSnapshot,
    restoreFromSnapshot
  }
}

function restoreFromSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== 'object' || !snapshot.config) {
    throw new Error('无效的间歇训练快照。')
  }
  const engine = createIntervalEngine(snapshot.config, { sessionId: snapshot.sessionId })
  engine.restoreFromSnapshot(snapshot)
  return engine
}

module.exports = {
  SESSION_STATUS,
  SWIMMER_PHASE,
  ACTION_TYPE,
  createIntervalEngine,
  restoreFromSnapshot
}
