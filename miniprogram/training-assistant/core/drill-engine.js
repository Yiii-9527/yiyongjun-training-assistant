const { normalizeDrillConfig, resolveLaneSetSpec, TOUCH_SCOPES } = require('./drill-config')
const {
  plannedStartMs,
  plannedDeadlineMs,
  computeNetResult,
  lanePlannedEndMs,
  groupPlannedEndMs,
  checkMissedRoundsOverflow,
  missedRoundsAfterLateFinish,
  collectDueAudioEvents,
  isLaneAudible,
  PRIORITY_RANK
} = require('./send-off')
const {
  RECORD_STATUS,
  makeAttemptKey,
  parseAttemptKey,
  materializeOpenAttempt,
  ensureOpenAttempts,
  getOpenAttemptIndex,
  addOpenAttemptRange,
  addOpenAttemptRound,
  removeOpenAttemptRange,
  removeOpenAttemptRound,
  clearOpenAttemptsForLane,
  clearAllOpenAttempts,
  hasOpenAttempt,
  hasOpenAttemptForLane,
  hasOpenAttemptKey,
  findOpenAttemptByKey,
  countOpenAttempts,
  createDrillRecord,
  isTimingStatus,
  getPerformanceStatus,
  getPerformanceOvertimeMs,
  getScheduleLagMs,
  getSessionPaceIndex,
  resolveEffectiveStartMs,
  evaluateLaneSwimmers,
  evaluatePoolCandidates
} = require('./drill-records')

const DRILL_PHASE = Object.freeze({
  IDLE: 'IDLE',
  PREPARING: 'PREPARING',
  RUNNING: 'RUNNING',
  RESTING: 'RESTING',
  PAUSED: 'PAUSED',
  FINISHED: 'FINISHED'
})

const MAX_EXPIRE_SAFETY = 100000
const MAX_CATCHUP_STEPS = 64
const STALE_CUE_MS = 250

function normalizeProtectedAttemptKeys(input = null) {
  if (!input) return null
  const out = new Set()
  const addKey = value => {
    if (typeof value !== 'string') return
    const trimmed = value.trim()
    if (trimmed) out.add(trimmed)
  }
  const addCollection = value => {
    if (!value) return
    if (typeof value === 'string') {
      addKey(value)
    } else if (value instanceof Set || Array.isArray(value)) {
      for (const item of value) addKey(item)
    }
  }
  if (typeof input === 'string' || input instanceof Set || Array.isArray(input)) {
    addCollection(input)
  } else if (typeof input === 'object') {
    addKey(input.protectedAttemptKey)
    addCollection(input.protectedAttemptKeys)
  }
  return out.size ? out : null
}

function isAttemptKeyProtected(protectedKeys, key) {
  return Boolean(protectedKeys && key && protectedKeys.has(key))
}

function hasAnyProtectedOpenAttempt(state, protectedKeys) {
  if (!state || !protectedKeys || !protectedKeys.size) return false
  for (const key of protectedKeys) {
    if (hasOpenAttemptKey(state, key)) return true
  }
  return false
}

function hasProtectedOpenAttemptForLane(state, laneNo, protectedKeys) {
  if (!state || !protectedKeys || !protectedKeys.size) return false
  for (const key of protectedKeys) {
    const parsed = parseAttemptKey(key, state.id, state.config)
    if (!parsed || parsed.laneNo !== laneNo) continue
    if (hasOpenAttemptKey(state, key)) return true
  }
  return false
}

function nextRecordSeq(session) {
  session.state.nextSeq = (session.state.nextSeq || 0) + 1
  return session.state.nextSeq
}

function makeRecordId(session, seq) {
  return `${session.state.id}.r${seq}`
}

function createLaneRuntime(lane, setIndex, setAnchorMs) {
  return {
    laneNo: lane.laneNo,
    setIndex,
    setAnchorMs,
    lanePhase: 'ACTIVE',
    restStartMs: null,
    restEndMs: null,
    nextRoundBySlot: Array(lane.swimmerCount).fill(1),
    endWhistleFiredForSet: -1
  }
}

function createDrillSession({
  id,
  owner,
  config,
  wallNow = Date.now(),
  clockMode = 'monotonic'
} = {}) {
  const normalized = normalizeDrillConfig(config)
  const prepDurationMs = normalized.countdownSec * 1000
  const initialPhase = prepDurationMs > 0 ? DRILL_PHASE.PREPARING : DRILL_PHASE.RUNNING
  const lanes = normalized.lanes.map(lane => createLaneRuntime(lane, 0, prepDurationMs))

  return {
    state: {
      kind: 'drill-send-off',
      schemaVersion: 1,
      id: String(id || ('drill-' + wallNow)),
      owner: { account: owner.account, scope: owner.scope },
      config: normalized,
      phase: initialPhase,
      phaseBeforePause: '',
      pauseReason: '',
      finishReason: '',
      pausedAtWall: null,
      frozenActiveMs: 0,
      focusLaneNo: 1,
      prepDurationMs,
      activeMs: 0,
      cueCursorMs: -1,
      createdAtWall: wallNow,
      startedAtWall: wallNow,
      lastWall: wallNow,
      endedAtWall: null,
      clockMode: clockMode === 'wall' ? 'wall' : 'monotonic',
      allDeparturesCompleted: false,
      nextSeq: 0,
      revision: 1,
      openAttempts: [],
      lanes
    },
    records: []
  }
}

function isTerminal(state) {
  return state?.phase === DRILL_PHASE.FINISHED
}

function isActivePhase(phase) {
  return phase === DRILL_PHASE.PREPARING || phase === DRILL_PHASE.RUNNING || phase === DRILL_PHASE.RESTING
}

function appendRecord(session, fields) {
  const seq = nextRecordSeq(session)
  const rec = createDrillRecord({
    ...fields,
    id: makeRecordId(session, seq),
    seq
  })
  session.records.push(rec)
  return rec
}

function maxDepartedRound(upToMs, baseStart, periodMs, repetitions) {
  const diff = upToMs - baseStart
  if (diff < 0 || periodMs <= 0) return 0
  const raw = Math.floor(diff / periodMs) + 1
  return repetitions !== null ? Math.min(raw, repetitions) : raw
}

function maxExpiredRound(activeMs, graceMs, baseStart, periodMs) {
  if (graceMs === null || periodMs <= 0) return 0
  const diff = activeMs - graceMs - baseStart
  if (diff <= 0) return 0
  return Math.floor((diff - 1) / periodMs)
}

function minNotExpiredRound(sampleMs, graceMs, baseStart, periodMs) {
  if (graceMs === null || periodMs <= 0) return 1
  const diff = sampleMs - graceMs - baseStart
  if (diff <= 0) return 1
  return Math.floor((diff - 1) / periodMs) + 1
}

function collectActiveRecordedRounds(session, setIndex, laneNo, slotNo, minRound, maxRound) {
  const records = session.records || []
  let found = null
  for (let i = 0; i < records.length; i++) {
    const r = records[i]
    if (!r || r.status === RECORD_STATUS.REVOKED) continue
    if (r.setIndex !== setIndex || r.laneNo !== laneNo || r.slotNo !== slotNo) continue
    if (r.round < minRound || r.round > maxRound) continue
    if (!found) found = new Set()
    found.add(r.round)
  }
  return found
}

function addUnrecordedRangeGaps(state, setIndex, laneNo, slotNo, anchorMs, fromRound, toRound, recordedSet) {
  if (toRound < fromRound) return false
  if (!recordedSet || !recordedSet.size) {
    return addOpenAttemptRange(state, setIndex, laneNo, slotNo, anchorMs, fromRound, toRound)
  }
  let changed = false
  let segStart = -1
  for (let rnd = fromRound; rnd <= toRound; rnd++) {
    if (recordedSet.has(rnd)) {
      if (segStart > 0) {
        if (addOpenAttemptRange(state, setIndex, laneNo, slotNo, anchorMs, segStart, rnd - 1)) changed = true
        segStart = -1
      }
    } else if (segStart < 0) {
      segStart = rnd
    }
  }
  if (segStart > 0) {
    if (addOpenAttemptRange(state, setIndex, laneNo, slotNo, anchorMs, segStart, toRound)) changed = true
  }
  return changed
}

function hasActiveRecordForAttempt(session, setIndex, laneNo, slotNo, round) {
  const records = session.records || []
  if (!records.length) return false
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i]
    if (!r || r.status === RECORD_STATUS.REVOKED) continue
    if (r.setIndex === setIndex && r.laneNo === laneNo && r.slotNo === slotNo && r.round === round) {
      return true
    }
  }
  return false
}

function advanceCursorPastRecordedRounds(session, lane, slotIdx) {
  if (!lane || !Array.isArray(lane.nextRoundBySlot)) return false
  const spec = resolveLaneSetSpec(session.state.config, lane.setIndex, lane.laneNo)
  if (!spec) return false
  const slotNo = slotIdx + 1
  let round = lane.nextRoundBySlot[slotIdx]
  let changed = false
  let guard = 0
  while ((spec.repetitions === null || round <= spec.repetitions) && guard < MAX_EXPIRE_SAFETY) {
    guard++
    if (!hasActiveRecordForAttempt(session, lane.setIndex, lane.laneNo, slotNo, round)) break
    removeOpenAttemptRound(session.state, lane.setIndex, lane.laneNo, slotNo, round)
    round++
    changed = true
  }
  if (changed) lane.nextRoundBySlot[slotIdx] = round
  return changed
}

function advanceLaneCursorsPastRecorded(session, lane) {
  if (!lane || !Array.isArray(lane.nextRoundBySlot)) return false
  let changed = false
  for (let i = 0; i < lane.nextRoundBySlot.length; i++) {
    if (advanceCursorPastRecordedRounds(session, lane, i)) changed = true
  }
  return changed
}

function enterFinishedPhase(state, activeMs, wallNow, { allDeparturesCompleted = null, finishReason = null } = {}) {
  const finalMs = Number.isSafeInteger(activeMs)
    ? Math.max(state.activeMs || 0, activeMs)
    : (state.activeMs || 0)
  state.phase = DRILL_PHASE.FINISHED
  state.phaseBeforePause = ''
  state.pauseReason = ''
  if (finishReason !== null) state.finishReason = finishReason
  state.activeMs = finalMs
  state.frozenActiveMs = finalMs
  state.cueCursorMs = Math.max(state.cueCursorMs ?? -1, finalMs)
  if (Number.isSafeInteger(wallNow)) state.endedAtWall = wallNow
  if (allDeparturesCompleted !== null) state.allDeparturesCompleted = allDeparturesCompleted
}

// P1-F2: enforce unique active (non-REVOKED) record per (setIndex, laneNo, slotNo, round).
// Before appending auto_missed_overlap, revoke mutable auto_grace_expired UNRECORDED on the same round;
// if any other active record (or immutable record) exists, skip appending.
function prepareSlotForOverlapMissed(session, setIndex, laneNo, slotNo, round, minMutableIndex = 0) {
  const records = session.records || []
  const startIdx = Math.max(0, minMutableIndex)
  let result = 'ok'
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i]
    if (!r || r.status === RECORD_STATUS.REVOKED) continue
    if (r.setIndex !== setIndex || r.laneNo !== laneNo || r.slotNo !== slotNo || r.round !== round) continue
    if (i >= startIdx && r.status === RECORD_STATUS.UNRECORDED && r.source === 'auto_grace_expired') {
      r.status = RECORD_STATUS.REVOKED
      continue
    }
    result = 'skip'
  }
  return result
}

function recordAnchorMs(rec, spec) {
  return rec.plannedStartMs - (rec.round - 1) * rec.periodMs - (rec.slotNo - 1) * (spec?.staggerMs || 0)
}

function makeOpenAttemptFromRecord(state, rec, spec) {
  const anchorMs = recordAnchorMs(rec, spec)
  const deadlineMs = rec.plannedStartMs + rec.periodMs
  return {
    key: makeAttemptKey(state.id, spec.setId, rec.laneNo, rec.slotNo, rec.round),
    sessionId: state.id,
    setIndex: rec.setIndex,
    setNo: rec.setNo,
    setId: spec.setId,
    laneNo: rec.laneNo,
    slotNo: rec.slotNo,
    round: rec.round,
    anchorMs,
    periodMs: rec.periodMs,
    staggerMs: spec.staggerMs,
    repetitions: spec.repetitions,
    plannedStartMs: rec.plannedStartMs,
    deadlineMs,
    graceExpireMs: state.config.graceMs === null ? null : deadlineMs + state.config.graceMs
  }
}

function syncDepartedOpenAttempts(session, upToMs) {
  const { state } = session
  const { config } = state
  let changed = false
  for (let lIdx = 0; lIdx < state.lanes.length; lIdx++) {
    const lane = state.lanes[lIdx]
    if (lane.lanePhase === 'DONE') continue
    const spec = resolveLaneSetSpec(config, lane.setIndex, lane.laneNo)
    if (!spec) continue
    for (let i = 0; i < spec.swimmerCount; i++) {
      const slotNo = i + 1
      if (advanceCursorPastRecordedRounds(session, lane, i)) changed = true
      const round = lane.nextRoundBySlot[i]
      if (spec.repetitions !== null && round > spec.repetitions) continue
      const startMs = plannedStartMs(lane.setAnchorMs, spec.periodMs, spec.staggerMs, round, slotNo)
      if (startMs <= upToMs && !hasActiveRecordForAttempt(session, lane.setIndex, lane.laneNo, slotNo, round)) {
        if (addOpenAttemptRound(state, lane.setIndex, lane.laneNo, slotNo, lane.setAnchorMs, round)) {
          changed = true
        }
      }
    }
  }
  return changed
}

function hasOpenDepartedAttemptInLane(lane, config, activeMs) {
  const spec = resolveLaneSetSpec(config, lane.setIndex, lane.laneNo)
  if (!spec) return false
  for (let i = 0; i < spec.swimmerCount; i++) {
    const round = lane.nextRoundBySlot[i]
    if (spec.repetitions !== null && round > spec.repetitions) continue
    const startMs = plannedStartMs(lane.setAnchorMs, spec.periodMs, spec.staggerMs, round, i + 1)
    if (activeMs >= startMs) return true
  }
  return false
}

function hasRemainingRoundsInLane(lane, config) {
  const spec = resolveLaneSetSpec(config, lane.setIndex, lane.laneNo)
  if (!spec) return false
  if (spec.repetitions === null) return true
  for (let i = 0; i < spec.swimmerCount; i++) {
    if (lane.nextRoundBySlot[i] <= spec.repetitions) return true
  }
  return false
}

function hasUnresolvedAttemptsInLane(session, lane) {
  return hasRemainingRoundsInLane(lane, session.state.config) ||
    hasOpenAttemptForLane(session.state, lane.laneNo)
}

function expireOverdueAttempts(session, activeMs, wallNow, protectedKeys = null) {
  const { state } = session
  const { config } = state
  if (config.graceMs === null) return false
  const protectedSet = normalizeProtectedAttemptKeys(protectedKeys)
  let changed = false

  // 1. Expire any tracked compact openAttempt ranges (including carryover attempts from previous sets) in deterministic order.
  const openRanges = ensureOpenAttempts(state)
    .slice()
    .sort((a, b) => a.setIndex - b.setIndex || a.laneNo - b.laneNo || a.slotNo - b.slotNo || a.fromRound - b.fromRound)
    .map(r => ({ ...r }))

  for (let i = 0; i < openRanges.length; i++) {
    const rng = openRanges[i]
    const spec = resolveLaneSetSpec(config, rng.setIndex, rng.laneNo)
    const cfgLane = config.lanes[rng.laneNo - 1]
    const slot = cfgLane?.slots?.[rng.slotNo - 1]
    if (!spec || !cfgLane || !slot) continue
    const baseStart = rng.anchorMs + (rng.slotNo - 1) * spec.staggerMs
    const maxExp = maxExpiredRound(activeMs, config.graceMs, baseStart, spec.periodMs)
    if (maxExp < rng.fromRound) continue
    const endExp = Math.min(rng.toRound, maxExp)
    let count = 0
    for (let round = rng.fromRound; round <= endExp && count < MAX_EXPIRE_SAFETY; round++) {
      count++
      const key = makeAttemptKey(state.id, spec.setId, rng.laneNo, rng.slotNo, round)
      if (isAttemptKeyProtected(protectedSet, key)) continue
      removeOpenAttemptRound(state, rng.setIndex, rng.laneNo, rng.slotNo, round)
      if (!hasActiveRecordForAttempt(session, rng.setIndex, rng.laneNo, rng.slotNo, round)) {
        const startMs = plannedStartMs(rng.anchorMs, spec.periodMs, spec.staggerMs, round, rng.slotNo)
        appendRecord(session, {
          setIndex: rng.setIndex,
          setNo: spec.setNo,
          laneNo: rng.laneNo,
          slotNo: rng.slotNo,
          athleteId: slot.athleteId || '',
          athleteName: slot.name || (rng.slotNo + '号'),
          teamId: slot.teamId || '',
          round,
          periodMs: spec.periodMs,
          plannedStartMs: startMs,
          sampleMs: null,
          netMs: null,
          overtimeMs: 0,
          status: RECORD_STATUS.UNRECORDED,
          source: 'auto_grace_expired',
          createdAtWall: wallNow
        })
      }
      const lane = state.lanes[rng.laneNo - 1]
      if (lane && lane.setIndex === rng.setIndex) {
        const slotIdx = rng.slotNo - 1
        if (lane.nextRoundBySlot[slotIdx] <= round) {
          lane.nextRoundBySlot[slotIdx] = round + 1
        }
        advanceCursorPastRecordedRounds(session, lane, slotIdx)
      }
      changed = true
    }
  }

  // 2. Expire any current-set rounds jumped over directly without prior sync.
  for (let lIdx = 0; lIdx < state.lanes.length; lIdx++) {
    const lane = state.lanes[lIdx]
    if (lane.lanePhase === 'DONE') continue
    const spec = resolveLaneSetSpec(config, lane.setIndex, lane.laneNo)
    const cfgLane = config.lanes[lane.laneNo - 1]
    if (!spec || !cfgLane) continue

    for (let i = 0; i < spec.swimmerCount; i++) {
      const slot = cfgLane.slots[i]
      let round = lane.nextRoundBySlot[i]
      let count = 0
      while ((spec.repetitions === null || round <= spec.repetitions) && count < MAX_EXPIRE_SAFETY) {
        count++
        if (hasActiveRecordForAttempt(session, lane.setIndex, lane.laneNo, slot.slotNo, round)) {
          removeOpenAttemptRound(state, lane.setIndex, lane.laneNo, slot.slotNo, round)
          round++
          lane.nextRoundBySlot[i] = round
          changed = true
          continue
        }
        const key = makeAttemptKey(state.id, spec.setId, lane.laneNo, slot.slotNo, round)
        const deadline = plannedDeadlineMs(lane.setAnchorMs, spec.periodMs, spec.staggerMs, round, slot.slotNo)
        if (activeMs <= deadline + config.graceMs) break
        if (isAttemptKeyProtected(protectedSet, key)) {
          addOpenAttemptRound(state, lane.setIndex, lane.laneNo, slot.slotNo, lane.setAnchorMs, round)
          break
        }
        const startMs = plannedStartMs(lane.setAnchorMs, spec.periodMs, spec.staggerMs, round, slot.slotNo)
        appendRecord(session, {
          setIndex: lane.setIndex,
          setNo: spec.setNo,
          laneNo: lane.laneNo,
          slotNo: slot.slotNo,
          athleteId: slot.athleteId,
          athleteName: slot.name,
          teamId: slot.teamId,
          round,
          periodMs: spec.periodMs,
          plannedStartMs: startMs,
          sampleMs: null,
          netMs: null,
          overtimeMs: 0,
          status: RECORD_STATUS.UNRECORDED,
          source: 'auto_grace_expired',
          createdAtWall: wallNow
        })
        removeOpenAttemptRound(state, lane.setIndex, lane.laneNo, slot.slotNo, round)
        round++
        lane.nextRoundBySlot[i] = round
        changed = true
      }
    }
  }
  return changed
}

function finalizeOpenAttemptsForLane(session, lane, activeMs, wallNow, { includeFuture = false, protectedKeys = null } = {}) {
  const { state } = session
  const { config } = state
  const protectedSet = normalizeProtectedAttemptKeys(protectedKeys)
  let changed = false
  // P1-F1: snapshot floor cursors before flushing ranges so restored lower rounds are never skipped.
  const floorBySlot = Array.isArray(lane.nextRoundBySlot) ? lane.nextRoundBySlot.slice() : []
  const blockedSlots = new Set()

  // First finalize any tracked compact openAttempt ranges belonging to this lane (including carryover) in deterministic order.
  const laneRanges = ensureOpenAttempts(state)
    .filter(r => r && r.laneNo === lane.laneNo)
    .sort((a, b) => a.setIndex - b.setIndex || a.slotNo - b.slotNo || a.fromRound - b.fromRound)
    .map(r => ({ ...r }))

  if (laneRanges.length) {
    for (let i = 0; i < laneRanges.length; i++) {
      const rng = laneRanges[i]
      const spec = resolveLaneSetSpec(config, rng.setIndex, rng.laneNo)
      const cfgLane = config.lanes[rng.laneNo - 1]
      const slot = cfgLane?.slots?.[rng.slotNo - 1]
      if (!spec || !slot) {
        removeOpenAttemptRange(state, rng.setIndex, rng.laneNo, rng.slotNo, rng.fromRound, rng.toRound)
        continue
      }
      const recordedSet = collectActiveRecordedRounds(session, rng.setIndex, rng.laneNo, rng.slotNo, rng.fromRound, rng.toRound)
      for (let round = rng.fromRound; round <= rng.toRound; round++) {
        const key = makeAttemptKey(state.id, spec.setId, rng.laneNo, rng.slotNo, round)
        if (isAttemptKeyProtected(protectedSet, key)) {
          if (lane.setIndex === rng.setIndex) blockedSlots.add(rng.slotNo - 1)
          continue
        }
        removeOpenAttemptRound(state, rng.setIndex, rng.laneNo, rng.slotNo, round)
        if (!recordedSet || !recordedSet.has(round)) {
          const startMs = plannedStartMs(rng.anchorMs, spec.periodMs, spec.staggerMs, round, rng.slotNo)
          appendRecord(session, {
            setIndex: rng.setIndex,
            setNo: spec.setNo,
            laneNo: rng.laneNo,
            slotNo: rng.slotNo,
            athleteId: slot.athleteId || '',
            athleteName: slot.name || (rng.slotNo + '号'),
            teamId: slot.teamId || '',
            round,
            periodMs: spec.periodMs,
            plannedStartMs: startMs,
            sampleMs: null,
            netMs: null,
            overtimeMs: 0,
            status: RECORD_STATUS.UNRECORDED,
            source: 'set_finalized',
            createdAtWall: wallNow
          })
        }
        if (lane.setIndex === rng.setIndex && !blockedSlots.has(rng.slotNo - 1) && lane.nextRoundBySlot[rng.slotNo - 1] <= round) {
          lane.nextRoundBySlot[rng.slotNo - 1] = round + 1
        }
        changed = true
      }
    }
  }

  const spec = resolveLaneSetSpec(config, lane.setIndex, lane.laneNo)
  const cfgLane = config.lanes[lane.laneNo - 1]
  if (!spec || !cfgLane) return changed
  for (let i = 0; i < spec.swimmerCount; i++) {
    const slot = cfgLane.slots[i]
    const floorRound = Number.isSafeInteger(floorBySlot[i]) ? floorBySlot[i] : lane.nextRoundBySlot[i]
    let round = Math.min(floorRound, lane.nextRoundBySlot[i])
    const baseStart = lane.setAnchorMs + i * spec.staggerMs
    const maxFinal = spec.repetitions !== null
      ? (includeFuture
        ? spec.repetitions
        : Math.min(spec.repetitions, maxDepartedRound(activeMs, baseStart, spec.periodMs, spec.repetitions)))
      : maxDepartedRound(activeMs, baseStart, spec.periodMs, null)
    if (maxFinal < round) {
      if (!blockedSlots.has(i)) lane.nextRoundBySlot[i] = Math.max(lane.nextRoundBySlot[i], round)
      continue
    }
    const recordedSet = collectActiveRecordedRounds(session, lane.setIndex, lane.laneNo, slot.slotNo, round, maxFinal)
    let count = 0
    while (round <= maxFinal && count < MAX_EXPIRE_SAFETY) {
      count++
      const key = makeAttemptKey(state.id, spec.setId, lane.laneNo, slot.slotNo, round)
      if (isAttemptKeyProtected(protectedSet, key)) {
        addOpenAttemptRound(state, lane.setIndex, lane.laneNo, slot.slotNo, lane.setAnchorMs, round)
        blockedSlots.add(i)
        round++
        continue
      }
      removeOpenAttemptRound(state, lane.setIndex, lane.laneNo, slot.slotNo, round)
      const startMs = plannedStartMs(lane.setAnchorMs, spec.periodMs, spec.staggerMs, round, slot.slotNo)
      if (!recordedSet || !recordedSet.has(round)) {
        appendRecord(session, {
          setIndex: lane.setIndex,
          setNo: spec.setNo,
          laneNo: lane.laneNo,
          slotNo: slot.slotNo,
          athleteId: slot.athleteId,
          athleteName: slot.name,
          teamId: slot.teamId,
          round,
          periodMs: spec.periodMs,
          plannedStartMs: startMs,
          sampleMs: null,
          netMs: null,
          overtimeMs: 0,
          status: RECORD_STATUS.UNRECORDED,
          source: 'set_finalized',
          createdAtWall: wallNow
        })
      }
      round++
      if (!blockedSlots.has(i)) lane.nextRoundBySlot[i] = Math.max(lane.nextRoundBySlot[i], round)
      changed = true
    }
  }
  return changed
}

function captureUnresolvedForTransition(session, lane, transitionMs, wallNow = Date.now(), protectedKeys = null) {
  // P0-06 & P1-F: preserve ALL departed unresolved attempts as compact ranges in O(1) per swimmer (zero 99-object expansion!).
  const { state } = session
  const spec = resolveLaneSetSpec(state.config, lane.setIndex, lane.laneNo)
  const cfgLane = state.config.lanes[lane.laneNo - 1]
  if (!spec || !cfgLane) return false
  const protectedSet = normalizeProtectedAttemptKeys(protectedKeys)
  let changed = false
  for (let i = 0; i < spec.swimmerCount; i++) {
    const slot = cfgLane.slots[i]
    const slotNo = slot.slotNo
    const startRound = lane.nextRoundBySlot[i]
    const baseStart = lane.setAnchorMs + (slotNo - 1) * spec.staggerMs
    const maxDep = maxDepartedRound(transitionMs, baseStart, spec.periodMs, spec.repetitions)
    if (maxDep < startRound) continue

    const recordedSet = session.records.length > 0
      ? collectActiveRecordedRounds(session, lane.setIndex, lane.laneNo, slotNo, startRound, maxDep)
      : null

    if (state.config.graceMs === null) {
      if (addUnrecordedRangeGaps(state, lane.setIndex, lane.laneNo, slotNo, lane.setAnchorMs, startRound, maxDep, recordedSet)) {
        changed = true
      }
      continue
    }

    const maxExp = maxExpiredRound(transitionMs, state.config.graceMs, baseStart, spec.periodMs)
    const expEnd = Math.min(maxDep, maxExp)
    let count = 0
    for (let round = startRound; round <= expEnd && count < MAX_EXPIRE_SAFETY; round++) {
      count++
      if (recordedSet && recordedSet.has(round)) continue
      const key = makeAttemptKey(state.id, spec.setId, lane.laneNo, slotNo, round)
      if (isAttemptKeyProtected(protectedSet, key)) {
        if (addOpenAttemptRound(state, lane.setIndex, lane.laneNo, slotNo, lane.setAnchorMs, round)) changed = true
      } else {
        const startMs = plannedStartMs(lane.setAnchorMs, spec.periodMs, spec.staggerMs, round, slotNo)
        appendRecord(session, {
          setIndex: lane.setIndex,
          setNo: spec.setNo,
          laneNo: lane.laneNo,
          slotNo,
          athleteId: slot.athleteId,
          athleteName: slot.name,
          teamId: slot.teamId,
          round,
          periodMs: spec.periodMs,
          plannedStartMs: startMs,
          sampleMs: null,
          netMs: null,
          overtimeMs: 0,
          status: RECORD_STATUS.UNRECORDED,
          source: 'auto_grace_expired',
          createdAtWall: wallNow
        })
        removeOpenAttemptRound(state, lane.setIndex, lane.laneNo, slotNo, round)
        changed = true
      }
    }

    const stillOpenStart = Math.max(startRound, expEnd + 1)
    if (stillOpenStart <= maxDep) {
      if (addUnrecordedRangeGaps(state, lane.setIndex, lane.laneNo, slotNo, lane.setAnchorMs, stillOpenStart, maxDep, recordedSet)) {
        changed = true
      }
    }
  }
  return changed
}

function startLaneSet(lane, nextSetIndex, anchorMs, swimmerCount) {
  lane.setIndex = nextSetIndex
  lane.setAnchorMs = anchorMs
  lane.lanePhase = 'ACTIVE'
  lane.restStartMs = null
  lane.restEndMs = null
  lane.nextRoundBySlot = Array(swimmerCount).fill(1)
}

function recomputeOverallPhase(state, activeMs) {
  if (state.phase === DRILL_PHASE.PAUSED || state.phase === DRILL_PHASE.FINISHED) return
  if (activeMs < state.prepDurationMs) {
    state.phase = DRILL_PHASE.PREPARING
    return
  }
  if (state.lanes.every(l => l.lanePhase === 'DONE')) {
    enterFinishedPhase(state, activeMs, state.endedAtWall || state.lastWall)
    return
  }
  if (state.lanes.some(l => l.lanePhase === 'ACTIVE')) {
    state.phase = DRILL_PHASE.RUNNING
    return
  }
  state.phase = DRILL_PHASE.RESTING
}

function findNextTransitionMs(state, targetActiveMs) {
  const { config } = state
  let earliest = null
  const consider = ms => {
    if (ms !== null && Number.isFinite(ms) && ms <= targetActiveMs) {
      if (earliest === null || ms < earliest) earliest = ms
    }
  }

  if (state.phase === DRILL_PHASE.PREPARING && state.prepDurationMs > state.activeMs) {
    consider(state.prepDurationMs)
  }

  if (config.setSyncMode === 'synchronized') {
    const curSetIndex = state.lanes[0].setIndex
    const isFinalSet = curSetIndex >= config.sets.length - 1
    const allResting = state.lanes.every(l => l.lanePhase === 'RESTING')
    const allActive = state.lanes.every(l => l.lanePhase === 'ACTIVE')
    if (allActive && !isFinalSet) {
      const groupEnd = groupPlannedEndMs(state, curSetIndex)
      if (groupEnd !== null && groupEnd >= state.activeMs) consider(groupEnd)
    } else if (allResting && !isFinalSet) {
      const restEndMs = state.lanes[0].restEndMs
      if (restEndMs !== null && restEndMs >= state.activeMs) consider(restEndMs)
    }
  } else {
    for (let i = 0; i < state.lanes.length; i++) {
      const lane = state.lanes[i]
      if (lane.lanePhase === 'DONE' || lane.setIndex >= config.sets.length - 1) continue
      const spec = resolveLaneSetSpec(config, lane.setIndex, lane.laneNo)
      if (lane.lanePhase === 'ACTIVE') {
        const endMs = lanePlannedEndMs(lane.setAnchorMs, spec)
        if (endMs !== null && endMs >= state.activeMs) consider(endMs)
      } else if (lane.lanePhase === 'RESTING' && lane.restEndMs !== null && lane.restEndMs >= state.activeMs) {
        consider(lane.restEndMs)
      }
    }
  }
  return earliest
}

function updateTransitions(session, activeMs, wallNow, dueCues, protectedKeys = null, cueFloorMs = -Infinity) {
  const { state } = session
  const { config } = state
  const protectedSet = normalizeProtectedAttemptKeys(protectedKeys)
  let changed = false

  // Track end-whistle cues already emitted in dueCues.
  for (let i = 0; i < dueCues.length; i++) {
    const ev = dueCues[i]
    if (ev.kind === 'set_end' || ev.kind === 'session_end') {
      const l = state.lanes[ev.laneNo - 1]
      if (l && l.endWhistleFiredForSet !== ev.setIndex) {
        l.endWhistleFiredForSet = ev.setIndex
        changed = true
      }
    }
  }

  // Sync departed attempts before expiration / transitions.
  if (syncDepartedOpenAttempts(session, activeMs)) changed = true

  // Expire overdue attempts past finite graceMs (never expires protected keys or graceMs === null).
  if (expireOverdueAttempts(session, activeMs, wallNow, protectedSet)) changed = true

  const hasProtectedOpen = hasAnyProtectedOpenAttempt(state, protectedSet)

  if (config.setSyncMode === 'synchronized') {
    const curSetIndex = state.lanes[0].setIndex
    const curSpec = resolveLaneSetSpec(config, curSetIndex, 1)
    const isFinalSet = curSetIndex >= config.sets.length - 1
    const allResting = state.lanes.every(l => l.lanePhase === 'RESTING')
    const allActive = state.lanes.every(l => l.lanePhase === 'ACTIVE')

    if (allActive) {
      const groupEnd = groupPlannedEndMs(state, curSetIndex)
      if (groupEnd !== null && activeMs >= groupEnd) {
        if (isFinalSet) {
          const anyPending = hasProtectedOpen || state.lanes.some(l => hasUnresolvedAttemptsInLane(session, l))
          if (!anyPending) {
            state.lanes.forEach(l => { l.lanePhase = 'DONE' })
            enterFinishedPhase(state, activeMs, wallNow, { allDeparturesCompleted: true })
            changed = true
          } else if (!state.allDeparturesCompleted) {
            state.allDeparturesCompleted = true
            changed = true
          }
        } else {
          const restMs = curSpec.restMs
          if (restMs === 0) {
            const nextSetIndex = curSetIndex + 1
            for (let i = 0; i < state.lanes.length; i++) {
              const l = state.lanes[i]
              if (captureUnresolvedForTransition(session, l, groupEnd, wallNow, protectedSet)) changed = true
              startLaneSet(l, nextSetIndex, groupEnd, config.lanes[i].swimmerCount)
              if (groupEnd > cueFloorMs) {
                dueCues.push({
                  atMs: groupEnd,
                  kind: 'go',
                  assetKind: 'long',
                  rank: PRIORITY_RANK.P0_GO,
                  audible: isLaneAudible(config, state.focusLaneNo, l.laneNo),
                  laneNo: l.laneNo,
                  setIndex: nextSetIndex,
                  round: 1,
                  waveNo: 1
                })
              }
            }
            changed = true
          } else {
            const restEndMs = restMs === null ? null : groupEnd + restMs
            for (let i = 0; i < state.lanes.length; i++) {
              const l = state.lanes[i]
              l.lanePhase = 'RESTING'
              l.restStartMs = groupEnd
              l.restEndMs = restEndMs
            }
            changed = true
          }
        }
      }
    } else if (allResting && !isFinalSet) {
      const restEndMs = state.lanes[0].restEndMs
      if (restEndMs !== null && activeMs >= restEndMs) {
        const nextSetIndex = curSetIndex + 1
        for (let i = 0; i < state.lanes.length; i++) {
          const l = state.lanes[i]
          if (captureUnresolvedForTransition(session, l, restEndMs, wallNow, protectedSet)) changed = true
          startLaneSet(l, nextSetIndex, restEndMs, config.lanes[i].swimmerCount)
          if (restEndMs > cueFloorMs) {
            dueCues.push({
              atMs: restEndMs,
              kind: 'go',
              assetKind: 'long',
              rank: PRIORITY_RANK.P0_GO,
              audible: isLaneAudible(config, state.focusLaneNo, l.laneNo),
              laneNo: l.laneNo,
              setIndex: nextSetIndex,
              round: 1,
              waveNo: 1
            })
          }
        }
        changed = true
      }
    }
  } else {
    // Independent lane progression.
    for (let i = 0; i < state.lanes.length; i++) {
      const lane = state.lanes[i]
      if (lane.lanePhase === 'DONE') continue
      const spec = resolveLaneSetSpec(config, lane.setIndex, lane.laneNo)
      const isFinalSet = lane.setIndex >= config.sets.length - 1

      if (lane.lanePhase === 'ACTIVE') {
        const endMs = lanePlannedEndMs(lane.setAnchorMs, spec)
        if (endMs !== null && activeMs >= endMs) {
          if (isFinalSet) {
            if (!hasProtectedOpenAttemptForLane(state, lane.laneNo, protectedSet) &&
              !hasUnresolvedAttemptsInLane(session, lane)) {
              lane.lanePhase = 'DONE'
              changed = true
            }
          } else if (spec.restMs === 0) {
            if (captureUnresolvedForTransition(session, lane, endMs, wallNow, protectedSet)) changed = true
            const nextSetIndex = lane.setIndex + 1
            startLaneSet(lane, nextSetIndex, endMs, config.lanes[i].swimmerCount)
            if (endMs > cueFloorMs) {
              dueCues.push({
                atMs: endMs,
                kind: 'go',
                assetKind: 'long',
                rank: PRIORITY_RANK.P0_GO,
                audible: isLaneAudible(config, state.focusLaneNo, lane.laneNo),
                laneNo: lane.laneNo,
                setIndex: nextSetIndex,
                round: 1,
                waveNo: 1
              })
            }
            changed = true
          } else {
            lane.lanePhase = 'RESTING'
            lane.restStartMs = endMs
            lane.restEndMs = spec.restMs === null ? null : endMs + spec.restMs
            changed = true
          }
        }
      } else if (lane.lanePhase === 'RESTING' && !isFinalSet && lane.restEndMs !== null && activeMs >= lane.restEndMs) {
        if (captureUnresolvedForTransition(session, lane, lane.restEndMs, wallNow, protectedSet)) changed = true
        const nextAnchor = lane.restEndMs
        const nextSetIndex = lane.setIndex + 1
        startLaneSet(lane, nextSetIndex, nextAnchor, config.lanes[i].swimmerCount)
        if (nextAnchor > cueFloorMs) {
          dueCues.push({
            atMs: nextAnchor,
            kind: 'go',
            assetKind: 'long',
            rank: PRIORITY_RANK.P0_GO,
            audible: isLaneAudible(config, state.focusLaneNo, lane.laneNo),
            laneNo: lane.laneNo,
            setIndex: nextSetIndex,
            round: 1,
            waveNo: 1
          })
        }
        changed = true
      }
    }
    if (!hasProtectedOpen && state.lanes.every(l => l.lanePhase === 'DONE')) {
      enterFinishedPhase(state, activeMs, wallNow, { allDeparturesCompleted: true })
      changed = true
    } else if (state.lanes.every(l => {
      const spec = resolveLaneSetSpec(config, l.setIndex, l.laneNo)
      const endMs = lanePlannedEndMs(l.setAnchorMs, spec)
      return l.setIndex >= config.sets.length - 1 && endMs !== null && activeMs >= endMs
    })) {
      if (!state.allDeparturesCompleted) {
        state.allDeparturesCompleted = true
        changed = true
      }
    }
  }

  // Ensure any newly launched set attempts at activeMs are immediately reflected in openAttempts.
  if (syncDepartedOpenAttempts(session, activeMs)) changed = true
  return changed
}

function dedupeAndSortCues(dueCues, targetActiveMs) {
  const seen = new Set()
  const unique = []
  for (let i = 0; i < dueCues.length; i++) {
    const ev = dueCues[i]
    if (!ev) continue
    const sig = `${ev.atMs}|${ev.kind}|${ev.laneNo}|${ev.setIndex}|${ev.round}|${ev.waveNo}`
    if (seen.has(sig)) continue
    seen.add(sig)
    unique.push({
      ...ev,
      stale: Number.isFinite(ev.atMs) && Number.isFinite(targetActiveMs)
        ? (targetActiveMs - ev.atMs) > STALE_CUE_MS
        : false
    })
  }
  unique.sort((a, b) => a.atMs - b.atMs || a.rank - b.rank || a.laneNo - b.laneNo || a.waveNo - b.waveNo)
  return unique
}

function advanceClock(session, sample, options = {}) {
  const { state } = session
  if (!state || !isActivePhase(state.phase)) {
    return { ok: false, reason: 'NOT_ACTIVE', dueCues: [], phaseChanged: false }
  }
  if (!sample || sample.fault || !Number.isSafeInteger(sample.time) || sample.time < state.activeMs) {
    return { ok: false, reason: 'INVALID_SAMPLE', dueCues: [], phaseChanged: false }
  }

  const protectedKeys = normalizeProtectedAttemptKeys(options)
  const prevPhase = state.phase
  const initialCueCursorMs = state.cueCursorMs
  const wallNow = Number.isSafeInteger(sample.wall) ? sample.wall : state.lastWall
  const targetActiveMs = sample.time
  const collected = []
  let mutated = false

  // Catch up across every intermediate phase / set boundary up to targetActiveMs (P1-08).
  let steps = 0
  while (steps < MAX_CATCHUP_STEPS && isActivePhase(state.phase)) {
    steps++
    const nextBoundary = findNextTransitionMs(state, targetActiveMs)
    if (nextBoundary === null || nextBoundary >= targetActiveMs) break
    const stepCueFloorMs = state.cueCursorMs
    const stepCues = collectDueAudioEvents(state, stepCueFloorMs, nextBoundary)
    collected.push(...stepCues)
    state.activeMs = nextBoundary
    state.cueCursorMs = Math.max(state.cueCursorMs, nextBoundary)
    if (updateTransitions(session, nextBoundary, wallNow, stepCues, protectedKeys, stepCueFloorMs)) mutated = true
    collected.push(...stepCues.filter(ev => !collected.includes(ev)))
    recomputeOverallPhase(state, nextBoundary)
    if (state.phase === DRILL_PHASE.FINISHED) break
  }

  if (isActivePhase(state.phase)) {
    const stepCueFloorMs = state.cueCursorMs
    const finalCues = collectDueAudioEvents(state, stepCueFloorMs, targetActiveMs)
    collected.push(...finalCues)
    state.activeMs = targetActiveMs
    state.cueCursorMs = Math.max(state.cueCursorMs, targetActiveMs)
    if (updateTransitions(session, targetActiveMs, wallNow, finalCues, protectedKeys, stepCueFloorMs)) mutated = true
    collected.push(...finalCues.filter(ev => !collected.includes(ev)))
    recomputeOverallPhase(state, targetActiveMs)
  }

  state.lastWall = Math.max(state.lastWall || 0, wallNow)
  const phaseChanged = state.phase !== prevPhase
  if (phaseChanged || mutated) state.revision++

  const freshCollected = collected.filter(ev => ev && Number.isFinite(ev.atMs) && ev.atMs > initialCueCursorMs)
  const dueCues = dedupeAndSortCues(freshCollected, targetActiveMs)
  return { ok: true, dueCues, phaseChanged }
}

function checkAutoFinishAfterResolution(session, activeMs, wallNow, protectedKeys = null) {
  const { state } = session
  const { config } = state
  if (state.phase === DRILL_PHASE.FINISHED || state.phase === DRILL_PHASE.PAUSED) return false
  const protectedSet = normalizeProtectedAttemptKeys(protectedKeys)
  if (config.setSyncMode === 'synchronized') {
    if (hasAnyProtectedOpenAttempt(state, protectedSet)) return false
    const curSetIndex = state.lanes[0].setIndex
    if (curSetIndex < config.sets.length - 1) return false
    const groupEnd = groupPlannedEndMs(state, curSetIndex)
    if (groupEnd === null || activeMs < groupEnd) return false
    if (state.lanes.some(l => hasUnresolvedAttemptsInLane(session, l))) return false
    state.lanes.forEach(l => { l.lanePhase = 'DONE' })
    enterFinishedPhase(state, activeMs, wallNow, { allDeparturesCompleted: true })
    return true
  }
  for (let i = 0; i < state.lanes.length; i++) {
    const lane = state.lanes[i]
    if (lane.lanePhase === 'DONE') continue
    const spec = resolveLaneSetSpec(config, lane.setIndex, lane.laneNo)
    const endMs = lanePlannedEndMs(lane.setAnchorMs, spec)
    if (lane.setIndex >= config.sets.length - 1 &&
      endMs !== null &&
      activeMs >= endMs &&
      !hasProtectedOpenAttemptForLane(state, lane.laneNo, protectedSet) &&
      !hasUnresolvedAttemptsInLane(session, lane)) {
      lane.lanePhase = 'DONE'
    }
  }
  if (hasAnyProtectedOpenAttempt(state, protectedSet)) return false
  if (state.lanes.every(l => l.lanePhase === 'DONE')) {
    enterFinishedPhase(state, activeMs, wallNow, { allDeparturesCompleted: true })
    return true
  }
  return false
}

function reconcileLaneAndSessionReopen(session, lane, activeMs, wallNow) {
  const { state } = session
  // P0-C: NEVER reopen a FINISHED (terminal/archived) session or its lanes.
  if (!state || state.phase === DRILL_PHASE.FINISHED) return false
  let changed = false
  if (lane && advanceLaneCursorsPastRecorded(session, lane)) changed = true
  if (lane && lane.lanePhase === 'DONE' && hasUnresolvedAttemptsInLane(session, lane)) {
    lane.lanePhase = 'ACTIVE'
    lane.restStartMs = null
    lane.restEndMs = null
    changed = true
  }
  if (syncDepartedOpenAttempts(session, activeMs)) changed = true
  if (state.phase !== DRILL_PHASE.PAUSED) {
    if (expireOverdueAttempts(session, activeMs, wallNow, null)) changed = true
    if (lane && advanceLaneCursorsPastRecorded(session, lane)) changed = true
    if (checkAutoFinishAfterResolution(session, activeMs, wallNow, null)) changed = true
  }
  return changed
}

function resolveVerifiedSessionPaceIndex(session, paceIndex = null) {
  const currentPaceIndex = getSessionPaceIndex(session)
  return paceIndex === currentPaceIndex ? paceIndex : currentPaceIndex
}

function getAttemptEffectiveStartMs(session, att, paceIndex = null) {
  if (!att) return 0
  const deadlineMs = Number.isSafeInteger(att.deadlineMs)
    ? att.deadlineMs
    : (Number.isSafeInteger(att.plannedStartMs) && Number.isSafeInteger(att.periodMs)
      ? att.plannedStartMs + att.periodMs
      : undefined)
  return resolveEffectiveStartMs({
    records: session?.records || [],
    paceIndex: resolveVerifiedSessionPaceIndex(session, paceIndex),
    setIndex: att.setIndex,
    laneNo: att.laneNo,
    slotNo: att.slotNo,
    round: att.round,
    plannedStartMs: att.plannedStartMs,
    deadlineMs
  })
}

function selectTouchTarget(session, sampleMs, { touchScope = null, laneNo = null, slotNo = null } = {}) {
  const { state } = session
  if (!state || ![DRILL_PHASE.RUNNING, DRILL_PHASE.RESTING].includes(state.phase)) return null
  if (!Number.isSafeInteger(sampleMs) || sampleMs < 0) return null
  const scope = touchScope || state.config.touchScope || 'all_lanes'
  const isEligible = c => {
    const effStart = Number.isSafeInteger(c.effectiveStartMs) ? c.effectiveStartMs : c.startMs
    return sampleMs >= effStart &&
      (state.config.graceMs === null || sampleMs <= c.deadlineMs + state.config.graceMs) &&
      !hasActiveRecordForAttempt(session, c.setIndex, c.laneNo, c.slotNo, c.openRound)
  }
  const openIndex = getOpenAttemptIndex(state)
  const paceIndex = getSessionPaceIndex(session)

  let cand = null
  if (laneNo !== null) {
    const lane = state.lanes[laneNo - 1]
    if (!lane || (lane.lanePhase === 'DONE' && !hasOpenAttemptForLane(state, laneNo))) return null
    const ev = evaluateLaneSwimmers(lane, state.config, session.records, sampleMs, {
      openAttempts: state.openAttempts || [],
      openIndex,
      paceIndex,
      sessionId: state.id
    })
    cand = slotNo !== null
      ? ev.rows.find(r => r.slotNo === slotNo && r.isCandidate && isEligible(r))
      : ev.candidates.find(isEligible)
  } else if (scope === 'all_lanes' && slotNo === null) {
    cand = evaluatePoolCandidates(session, sampleMs).poolCandidates.find(isEligible)
  } else {
    const lane = state.lanes[state.focusLaneNo - 1]
    if (!lane || (lane.lanePhase === 'DONE' && !hasOpenAttemptForLane(state, lane.laneNo))) return null
    const ev = evaluateLaneSwimmers(lane, state.config, session.records, sampleMs, {
      openAttempts: state.openAttempts || [],
      openIndex,
      paceIndex,
      sessionId: state.id
    })
    cand = slotNo !== null
      ? ev.rows.find(r => r.slotNo === slotNo && r.isCandidate && isEligible(r))
      : ev.candidates.find(isEligible)
  }

  if (!cand) return null
  return {
    key: cand.attemptKey || makeAttemptKey(state.id, cand.setId, cand.laneNo, cand.slotNo, cand.openRound),
    sessionId: state.id,
    setId: cand.setId,
    setIndex: cand.setIndex,
    setNo: cand.setNo,
    laneNo: cand.laneNo,
    slotNo: cand.slotNo,
    round: cand.openRound,
    plannedStartMs: cand.startMs,
    effectiveStartMs: Number.isSafeInteger(cand.effectiveStartMs) ? cand.effectiveStartMs : cand.startMs,
    deadlineMs: cand.deadlineMs,
    periodMs: cand.periodMs
  }
}

function resolveLockedTargetCoords(state, lockedTarget) {
  if (!state || lockedTarget === undefined || lockedTarget === null) return null
  if (typeof lockedTarget !== 'object' || Array.isArray(lockedTarget)) return { conflict: true }
  if (Object.prototype.hasOwnProperty.call(lockedTarget, 'sessionId')) {
    if (typeof lockedTarget.sessionId !== 'string' || lockedTarget.sessionId !== state.id) {
      return { conflict: true }
    }
  }
  const config = state.config
  const coordFields = ['setIndex', 'laneNo', 'slotNo', 'round']
  const hasExplicit = field =>
    Object.prototype.hasOwnProperty.call(lockedTarget, field) &&
    lockedTarget[field] !== undefined &&
    lockedTarget[field] !== null

  let setIndex
  let laneNo
  let slotNo
  let round
  let key

  const hasExplicitKey = lockedTarget.key !== undefined && lockedTarget.key !== null
  if (hasExplicitKey) {
    if (typeof lockedTarget.key !== 'string') return { conflict: true }
    const rawKey = lockedTarget.key.trim()
    if (!rawKey) return { conflict: true }
    const parsed = parseAttemptKey(rawKey, state.id, config)
    if (!parsed) return { conflict: true }
    for (let i = 0; i < coordFields.length; i++) {
      const field = coordFields[i]
      if (hasExplicit(field) && (!Number.isSafeInteger(lockedTarget[field]) || lockedTarget[field] !== parsed[field])) {
        return { conflict: true }
      }
    }
    setIndex = parsed.setIndex
    laneNo = parsed.laneNo
    slotNo = parsed.slotNo
    round = parsed.round
    key = rawKey
  } else {
    setIndex = lockedTarget.setIndex
    laneNo = lockedTarget.laneNo
    slotNo = lockedTarget.slotNo
    round = lockedTarget.round
    if (!Number.isSafeInteger(setIndex) || !Number.isSafeInteger(laneNo) ||
      !Number.isSafeInteger(slotNo) || !Number.isSafeInteger(round)) {
      return null
    }
  }

  const spec = resolveLaneSetSpec(config, setIndex, laneNo)
  if (!spec || slotNo < 1 || slotNo > spec.swimmerCount || round < 1) return null
  if (!key) key = makeAttemptKey(state.id, spec.setId, laneNo, slotNo, round)
  const lane = state.lanes[laneNo - 1]
  const hasPlannedStart = Number.isSafeInteger(lockedTarget.plannedStartMs)
  const startMs = hasPlannedStart
    ? lockedTarget.plannedStartMs
    : (lane && lane.setIndex === setIndex
      ? plannedStartMs(lane.setAnchorMs, spec.periodMs, spec.staggerMs, round, slotNo)
      : null)
  const deadlineMs = Number.isSafeInteger(lockedTarget.deadlineMs)
    ? lockedTarget.deadlineMs
    : (startMs !== null ? startMs + spec.periodMs : null)
  const anchorMs = Number.isSafeInteger(lockedTarget.anchorMs)
    ? lockedTarget.anchorMs
    : (startMs !== null
      ? startMs - (round - 1) * spec.periodMs - (slotNo - 1) * spec.staggerMs
      : (lane && lane.setIndex === setIndex ? lane.setAnchorMs : null))
  return {
    conflict: false,
    key,
    setIndex,
    laneNo,
    slotNo,
    round,
    plannedStartMs: startMs,
    deadlineMs,
    anchorMs
  }
}

function inspectAutoExpiredRescue(session, target, sampleMs, minMutableIndex = 0) {
  const { state, records } = session
  const coords = resolveLockedTargetCoords(state, target)
  if (!coords) return null
  if (coords.conflict) return { conflict: true, overflow: false, record: null }
  const startIdx = Math.max(0, minMutableIndex)
  for (let i = records.length - 1; i >= startIdx; i--) {
    const rec = records[i]
    if (!rec || rec.status !== RECORD_STATUS.UNRECORDED || rec.source !== 'auto_grace_expired') continue
    if (rec.setIndex !== coords.setIndex || rec.laneNo !== coords.laneNo ||
      rec.slotNo !== coords.slotNo || rec.round !== coords.round) continue
    const deadlineMs = rec.plannedStartMs + rec.periodMs
    const effectiveStartMs = getAttemptEffectiveStartMs(session, {
      setIndex: rec.setIndex,
      laneNo: rec.laneNo,
      slotNo: rec.slotNo,
      round: rec.round,
      plannedStartMs: rec.plannedStartMs,
      deadlineMs,
      periodMs: rec.periodMs
    })
    const withinGrace = state.config.graceMs === null || sampleMs <= deadlineMs + state.config.graceMs
    if (sampleMs >= effectiveStartMs && withinGrace) {
      if (sampleMs > deadlineMs) {
        const spec = resolveLaneSetSpec(state.config, rec.setIndex, rec.laneNo)
        if (spec && checkMissedRoundsOverflow(recordAnchorMs(rec, spec), spec, rec.round, rec.slotNo, sampleMs).overflow) {
          return { conflict: false, overflow: true, record: null }
        }
      }
      return { conflict: false, overflow: false, record: rec }
    }
    return null
  }
  return null
}

function tryRescueAutoExpired(session, lockedTarget, sampleMs, minMutableIndex = 0) {
  const inspected = inspectAutoExpiredRescue(session, lockedTarget, sampleMs, minMutableIndex)
  if (!inspected) return null
  if (inspected.conflict) return { conflict: true }
  if (inspected.overflow) return { overflow: true }
  inspected.record.status = RECORD_STATUS.REVOKED
  return { overflow: false, record: inspected.record }
}

function checkTouchMissedRoundsOverflowBeforeAdvance(
  session,
  sampleMs,
  { lockedTarget = null, laneNo = null, slotNo = null, touchScope = null, minMutableIndex = 0 } = {}
) {
  const { state } = session
  const { config } = state
  if (!isActivePhase(state.phase) && state.phase !== DRILL_PHASE.FINISHED) return false

  const hasLocked = lockedTarget !== undefined && lockedTarget !== null
  const coords = hasLocked ? resolveLockedTargetCoords(state, lockedTarget) : null
  if (coords?.conflict) return false
  if (state.phase === DRILL_PHASE.FINISHED) {
    const key = coords ? coords.key : ''
    if (!hasLocked || !key || !hasOpenAttemptKey(state, key)) return false
  }

  const withinGrace = att => config.graceMs === null || sampleMs <= att.deadlineMs + config.graceMs
  const isOverflowAttempt = att => {
    if (!att) return false
    const spec = resolveLaneSetSpec(config, att.setIndex, att.laneNo)
    if (!spec) return false
    const startMs = Number.isSafeInteger(att.plannedStartMs) ? att.plannedStartMs : null
    const deadlineMs = Number.isSafeInteger(att.deadlineMs)
      ? att.deadlineMs
      : (startMs !== null ? startMs + spec.periodMs : null)
    if (startMs === null || deadlineMs === null) return false
    const effectiveStartMs = getAttemptEffectiveStartMs(session, { ...att, plannedStartMs: startMs, deadlineMs })
    if (sampleMs < effectiveStartMs || !withinGrace({ deadlineMs }) || sampleMs <= deadlineMs) return false
    const anchorMs = Number.isSafeInteger(att.anchorMs)
      ? att.anchorMs
      : startMs - (att.round - 1) * spec.periodMs - (att.slotNo - 1) * spec.staggerMs
    return checkMissedRoundsOverflow(anchorMs, spec, att.round, att.slotNo, sampleMs).overflow
  }

  if (hasLocked) {
    if (!coords) return false
    const foundOpen = findOpenAttemptByKey(state, coords.key)
    if (foundOpen) {
      if (hasActiveRecordForAttempt(session, foundOpen.setIndex, foundOpen.laneNo, foundOpen.slotNo, foundOpen.round)) {
        const rescue = inspectAutoExpiredRescue(session, foundOpen, sampleMs, minMutableIndex)
        return Boolean(rescue?.overflow)
      }
      return isOverflowAttempt(foundOpen)
    }
    const rescue = inspectAutoExpiredRescue(session, coords, sampleMs, minMutableIndex)
    if (rescue) return Boolean(rescue.overflow)
    const lane = state.lanes[coords.laneNo - 1]
    if (lane && lane.setIndex === coords.setIndex &&
      lane.nextRoundBySlot[coords.slotNo - 1] === coords.round) {
      const spec = resolveLaneSetSpec(config, lane.setIndex, lane.laneNo)
      if (spec && (spec.repetitions === null || coords.round <= spec.repetitions)) {
        const att = materializeOpenAttempt(state.id, config, {
          setIndex: lane.setIndex,
          laneNo: lane.laneNo,
          slotNo: coords.slotNo,
          anchorMs: lane.setAnchorMs,
          fromRound: coords.round,
          toRound: coords.round
        }, coords.round)
        if (att && !hasActiveRecordForAttempt(session, att.setIndex, att.laneNo, att.slotNo, att.round)) {
          return isOverflowAttempt(att)
        }
      }
    }
    return false
  }

  const picked = selectTouchTarget(session, sampleMs, { touchScope, laneNo, slotNo })
  if (!picked) return false
  const foundOpen = findOpenAttemptByKey(state, picked.key)
  if (foundOpen) return isOverflowAttempt(foundOpen)
  const spec = resolveLaneSetSpec(config, picked.setIndex, picked.laneNo)
  if (!spec) return false
  const anchorMs = picked.plannedStartMs - (picked.round - 1) * spec.periodMs - (picked.slotNo - 1) * spec.staggerMs
  return isOverflowAttempt({ ...picked, anchorMs })
}

function resolveTouchAttempt(session, sampleMs, { lockedTarget = null, laneNo = null, slotNo = null, touchScope = null, minMutableIndex = 0 } = {}) {
  const { state } = session
  const { config } = state

  const withinGrace = att => config.graceMs === null || sampleMs <= att.deadlineMs + config.graceMs

  if (lockedTarget !== undefined && lockedTarget !== null) {
    const coords = resolveLockedTargetCoords(state, lockedTarget)
    if (coords?.conflict) return { conflict: true }
    if (!coords) return null
    const foundOpen = findOpenAttemptByKey(state, coords.key)
    if (foundOpen) {
      const effectiveStartMs = getAttemptEffectiveStartMs(session, foundOpen)
      if (sampleMs < effectiveStartMs || !withinGrace(foundOpen)) return null
      if (hasActiveRecordForAttempt(session, foundOpen.setIndex, foundOpen.laneNo, foundOpen.slotNo, foundOpen.round)) {
        const rescue = tryRescueAutoExpired(session, foundOpen, sampleMs, minMutableIndex)
        if (rescue?.conflict) return { conflict: true }
        if (rescue?.overflow) return { overflow: true }
        if (!rescue?.record || hasActiveRecordForAttempt(session, foundOpen.setIndex, foundOpen.laneNo, foundOpen.slotNo, foundOpen.round)) {
          return null
        }
        return { attempt: foundOpen, rescued: true }
      }
      return { attempt: foundOpen, rescued: false }
    }
    // Check if the attempt was auto-expired by a 50ms tick while the finger was held down.
    const rescue = tryRescueAutoExpired(session, coords, sampleMs, minMutableIndex)
    if (rescue?.conflict) return { conflict: true }
    if (rescue?.overflow) return { overflow: true }
    const rescuedRec = rescue?.record || null
    if (rescuedRec) {
      const spec = resolveLaneSetSpec(config, rescuedRec.setIndex, rescuedRec.laneNo)
      const anchorMs = recordAnchorMs(rescuedRec, spec)
      return {
        attempt: {
          key: coords.key,
          sessionId: state.id,
          setIndex: rescuedRec.setIndex,
          setNo: rescuedRec.setNo,
          setId: config.sets[rescuedRec.setIndex]?.setId || ('set-' + rescuedRec.setNo),
          laneNo: rescuedRec.laneNo,
          slotNo: rescuedRec.slotNo,
          round: rescuedRec.round,
          anchorMs,
          periodMs: rescuedRec.periodMs,
          staggerMs: spec?.staggerMs || 0,
          repetitions: spec?.repetitions ?? null,
          plannedStartMs: rescuedRec.plannedStartMs,
          deadlineMs: rescuedRec.plannedStartMs + rescuedRec.periodMs
        },
        rescued: true
      }
    }
    // If still matches current lane round and has not been resolved, construct it.
    const lane = state.lanes[coords.laneNo - 1]
    if (lane && lane.setIndex === coords.setIndex &&
      lane.nextRoundBySlot[coords.slotNo - 1] === coords.round) {
      const spec = resolveLaneSetSpec(config, lane.setIndex, lane.laneNo)
      if (spec && (spec.repetitions === null || coords.round <= spec.repetitions)) {
        const range = {
          setIndex: lane.setIndex,
          laneNo: lane.laneNo,
          slotNo: coords.slotNo,
          anchorMs: lane.setAnchorMs,
          fromRound: coords.round,
          toRound: coords.round
        }
        const att = materializeOpenAttempt(state.id, config, range, coords.round)
        if (att) {
          const effectiveStartMs = getAttemptEffectiveStartMs(session, att)
          if (sampleMs >= effectiveStartMs && withinGrace(att) &&
            !hasActiveRecordForAttempt(session, att.setIndex, att.laneNo, att.slotNo, att.round)) {
            return { attempt: att, rescued: false }
          }
        }
      }
    }
    return null
  }

  // Fallback: pick candidate strictly at sampleMs (never using a newer clock to distort eligibility).
  const picked = selectTouchTarget(session, sampleMs, { touchScope, laneNo, slotNo })
  if (!picked) return null
  if (sampleMs < (Number.isSafeInteger(picked.effectiveStartMs) ? picked.effectiveStartMs : picked.plannedStartMs)) return null
  if (hasActiveRecordForAttempt(session, picked.setIndex, picked.laneNo, picked.slotNo, picked.round)) return null
  const foundOpen = findOpenAttemptByKey(state, picked.key)
  if (foundOpen) return { attempt: foundOpen, rescued: false }
  const lane = state.lanes[picked.laneNo - 1]
  const spec = resolveLaneSetSpec(config, picked.setIndex, picked.laneNo)
  if (!lane || !spec) return null
  const anchorMs = picked.plannedStartMs - (picked.round - 1) * spec.periodMs - (picked.slotNo - 1) * spec.staggerMs
  return {
    attempt: {
      key: picked.key,
      sessionId: state.id,
      setIndex: picked.setIndex,
      setNo: picked.setNo,
      setId: picked.setId,
      laneNo: picked.laneNo,
      slotNo: picked.slotNo,
      round: picked.round,
      anchorMs,
      periodMs: spec.periodMs,
      staggerMs: spec.staggerMs,
      repetitions: spec.repetitions,
      plannedStartMs: picked.plannedStartMs,
      deadlineMs: picked.deadlineMs
    },
    rescued: false
  }
}

function recordTouch(session, touchSample, options = {}) {
  const { state } = session
  if (!state) return { ok: false, reason: 'NO_SESSION', dueCues: [], phaseChanged: false }
  if (!touchSample || touchSample.fault || !Number.isSafeInteger(touchSample.time) || touchSample.time < 0) {
    return { ok: false, reason: 'INVALID_SAMPLE', dueCues: [], phaseChanged: false }
  }

  const sampleMs = touchSample.time
  const lockedTarget = options.lockedTarget === undefined ? null : options.lockedTarget
  const lockedCoords = lockedTarget !== null ? resolveLockedTargetCoords(state, lockedTarget) : null
  if (lockedCoords?.conflict) {
    return { ok: false, reason: 'INVALID_LOCKED_TARGET', dueCues: [], phaseChanged: false }
  }
  // Read-only safety check before advancing clock or mutating state/records (P2-02).
  if (checkTouchMissedRoundsOverflowBeforeAdvance(session, sampleMs, {
    lockedTarget,
    laneNo: options.laneNo !== undefined ? options.laneNo : null,
    slotNo: options.slotNo !== undefined ? options.slotNo : null,
    touchScope: options.touchScope || null,
    minMutableIndex: options.minMutableIndex || 0
  })) {
    return { ok: false, reason: 'MISSED_ROUNDS_OVERFLOW', dueCues: [], phaseChanged: false }
  }
  const protectedKey = lockedCoords ? lockedCoords.key : ''
  const callerProtectedKeys = normalizeProtectedAttemptKeys(options)
  const preCommitProtectedKeys = (() => {
    if (!protectedKey) return callerProtectedKeys
    const merged = callerProtectedKeys ? new Set(callerProtectedKeys) : new Set()
    merged.add(protectedKey)
    return merged
  })()
  const postCommitProtectedKeys = (() => {
    if (!callerProtectedKeys) return null
    if (!protectedKey || !callerProtectedKeys.has(protectedKey)) return callerProtectedKeys
    const next = new Set(callerProtectedKeys)
    next.delete(protectedKey)
    return next.size ? next : null
  })()
  // Decouple scheduler clock from touch sampleMs: NEVER rewind state.activeMs (P0-01).
  const requestedNowMs = Number.isSafeInteger(options.nowMs) ? options.nowMs : sampleMs
  const clockTime = Math.max(state.activeMs, requestedNowMs)
  const clockWall = Math.max(
    state.lastWall || 0,
    Number.isSafeInteger(options.wallNow)
      ? options.wallNow
      : (Number.isSafeInteger(touchSample.wall) ? touchSample.wall : 0)
  )

  let adv = { ok: true, dueCues: [], phaseChanged: false }
  if (isActivePhase(state.phase)) {
    adv = advanceClock(
      session,
      { time: clockTime, wall: clockWall, mode: state.clockMode, fault: '' },
      { protectedAttemptKeys: preCommitProtectedKeys }
    )
    if (!adv.ok) return { ok: false, reason: adv.reason, dueCues: [], phaseChanged: false }
  }

  if (![DRILL_PHASE.RUNNING, DRILL_PHASE.RESTING].includes(state.phase) &&
    !(lockedTarget !== null && state.phase === DRILL_PHASE.FINISHED && protectedKey && hasOpenAttemptKey(state, protectedKey))) {
    return { ok: false, reason: 'NOT_RUNNING', dueCues: adv.dueCues, phaseChanged: adv.phaseChanged }
  }

  const resolved = resolveTouchAttempt(session, sampleMs, {
    lockedTarget,
    laneNo: options.laneNo !== undefined ? options.laneNo : null,
    slotNo: options.slotNo !== undefined ? options.slotNo : null,
    touchScope: options.touchScope || null,
    minMutableIndex: options.minMutableIndex || 0
  })

  if (resolved?.conflict) {
    return { ok: false, reason: 'INVALID_LOCKED_TARGET', dueCues: adv.dueCues, phaseChanged: adv.phaseChanged }
  }

  if (resolved?.overflow) {
    return { ok: false, reason: 'MISSED_ROUNDS_OVERFLOW', dueCues: adv.dueCues, phaseChanged: adv.phaseChanged }
  }

  if (!resolved) {
    const expired = expireOverdueAttempts(session, state.activeMs, clockWall, postCommitProtectedKeys)
    syncDepartedOpenAttempts(session, state.activeMs)
    const fin = checkAutoFinishAfterResolution(session, state.activeMs, clockWall, postCommitProtectedKeys)
    if (expired || fin) state.revision++
    return { ok: false, reason: 'NO_CANDIDATE', dueCues: adv.dueCues, phaseChanged: adv.phaseChanged || fin }
  }

  const att = resolved.attempt
  const cfgLane = state.config.lanes[att.laneNo - 1]
  const lane = state.lanes[att.laneNo - 1]
  const slotIdx = att.slotNo - 1
  const slot = cfgLane?.slots?.[slotIdx]
  if (!cfgLane || !lane || !slot) {
    return { ok: false, reason: 'LANE_INACTIVE', dueCues: adv.dueCues, phaseChanged: adv.phaseChanged }
  }

  if (hasActiveRecordForAttempt(session, att.setIndex, att.laneNo, att.slotNo, att.round)) {
    removeOpenAttemptRound(state, att.setIndex, att.laneNo, att.slotNo, att.round)
    if (lane.setIndex === att.setIndex) {
      advanceCursorPastRecordedRounds(session, lane, slotIdx)
    }
    return { ok: false, reason: 'DUPLICATE_ACTIVE_RECORD', dueCues: adv.dueCues, phaseChanged: adv.phaseChanged }
  }

  const effectiveStartMs = getAttemptEffectiveStartMs(session, att)
  if (sampleMs < effectiveStartMs) {
    return { ok: false, reason: 'NO_CANDIDATE', dueCues: adv.dueCues, phaseChanged: adv.phaseChanged }
  }

  const { netMs, overtimeMs, isLate } = computeNetResult(sampleMs, att.plannedStartMs, att.periodMs, effectiveStartMs)
  const attSpec = {
    periodMs: att.periodMs,
    staggerMs: att.staggerMs,
    repetitions: att.repetitions
  }
  if (isLate && checkMissedRoundsOverflow(att.anchorMs, attSpec, att.round, att.slotNo, sampleMs).overflow) {
    return { ok: false, reason: 'MISSED_ROUNDS_OVERFLOW', dueCues: adv.dueCues, phaseChanged: adv.phaseChanged }
  }

  const record = appendRecord(session, {
    setIndex: att.setIndex,
    setNo: att.setNo,
    laneNo: att.laneNo,
    slotNo: att.slotNo,
    athleteId: slot.athleteId,
    athleteName: slot.name,
    teamId: slot.teamId,
    round: att.round,
    periodMs: att.periodMs,
    plannedStartMs: att.plannedStartMs,
    sampleMs,
    netMs,
    overtimeMs,
    status: isLate ? RECORD_STATUS.LATE : RECORD_STATUS.COMPLETED,
    source: 'screen_touch',
    createdAtWall: clockWall
  })

  removeOpenAttemptRound(state, att.setIndex, att.laneNo, att.slotNo, att.round)

  const missedRecords = []

  if (isLate) {
    const calc = missedRoundsAfterLateFinish(
      att.anchorMs,
      attSpec,
      att.round,
      att.slotNo,
      sampleMs
    )
    const { missedRounds, nextRound } = calc
    if (missedRounds.length) {
      removeOpenAttemptRange(state, att.setIndex, att.laneNo, att.slotNo, missedRounds[0], missedRounds[missedRounds.length - 1])
    }
    for (let i = 0; i < missedRounds.length; i++) {
      const mRound = missedRounds[i]
      // P1-F2: revoke mutable auto_grace_expired UNRECORDED or skip if an active record already occupies this round.
      if (prepareSlotForOverlapMissed(session, att.setIndex, att.laneNo, att.slotNo, mRound, options.minMutableIndex || 0) !== 'ok') {
        continue
      }
      const mStart = plannedStartMs(att.anchorMs, att.periodMs, att.staggerMs, mRound, att.slotNo)
      missedRecords.push(appendRecord(session, {
        setIndex: att.setIndex,
        setNo: att.setNo,
        laneNo: att.laneNo,
        slotNo: att.slotNo,
        athleteId: slot.athleteId,
        athleteName: slot.name,
        teamId: slot.teamId,
        round: mRound,
        periodMs: att.periodMs,
        plannedStartMs: mStart,
        sampleMs: null,
        netMs: null,
        overtimeMs: 0,
        status: RECORD_STATUS.MISSED,
        source: 'auto_missed_overlap',
        createdAtWall: clockWall,
        linkedToRecordId: record.id
      }))
    }
    if (lane.setIndex === att.setIndex) {
      const targetNext = nextRound === null ? att.repetitions + 1 : nextRound
      lane.nextRoundBySlot[slotIdx] = Math.max(lane.nextRoundBySlot[slotIdx], targetNext)
      advanceCursorPastRecordedRounds(session, lane, slotIdx)
    }
  } else if (lane.setIndex === att.setIndex) {
    lane.nextRoundBySlot[slotIdx] = Math.max(lane.nextRoundBySlot[slotIdx], att.round + 1)
    advanceCursorPastRecordedRounds(session, lane, slotIdx)
  }

  // Only expire/sync/check finish using the monotonic scheduler clock (never sampleMs).
  expireOverdueAttempts(session, state.activeMs, clockWall, postCommitProtectedKeys)
  syncDepartedOpenAttempts(session, state.activeMs)
  const finishedNow = checkAutoFinishAfterResolution(session, state.activeMs, clockWall, postCommitProtectedKeys)
  state.revision++
  return { ok: true, record, missedRecords, rescued: resolved.rescued, dueCues: adv.dueCues, phaseChanged: adv.phaseChanged || finishedNow }
}

function skipCandidate(session, activeMs, wallNow = Date.now(), { laneNo = null, slotNo = null, touchScope = null, expectedAttemptKey = null } = {}) {
  const { state } = session
  if (![DRILL_PHASE.RUNNING, DRILL_PHASE.RESTING, DRILL_PHASE.PAUSED].includes(state.phase)) {
    return { ok: false, reason: 'INVALID_PHASE', dueCues: [], phaseChanged: false }
  }

  // P1-E: sync clock & expire overdue attempts first (identical to touch path) so expired rounds become UNRECORDED, never SKIPPED.
  let adv = { ok: true, dueCues: [], phaseChanged: false }
  if (isActivePhase(state.phase)) {
    const clockTime = Number.isSafeInteger(activeMs) ? Math.max(state.activeMs, activeMs) : state.activeMs
    adv = advanceClock(session, { time: clockTime, wall: wallNow, mode: state.clockMode, fault: '' })
    if (!adv.ok) return { ok: false, reason: adv.reason, dueCues: [], phaseChanged: false }
    if (state.phase === DRILL_PHASE.FINISHED) {
      return {
        ok: false,
        reason: expectedAttemptKey ? 'CANDIDATE_EXPIRED_OR_CHANGED' : 'NO_CANDIDATE',
        dueCues: adv.dueCues,
        phaseChanged: adv.phaseChanged
      }
    }
  }

  const timeMs = state.phase === DRILL_PHASE.PAUSED ? state.frozenActiveMs : state.activeMs
  const scope = touchScope || state.config.touchScope || 'all_lanes'
  const isEligible = c => state.config.graceMs === null || timeMs <= c.deadlineMs + state.config.graceMs
  const openIndex = getOpenAttemptIndex(state)
  const paceIndex = getSessionPaceIndex(session)

  let cand = null
  if (laneNo !== null || scope === 'focus_lane') {
    const targetLaneNo = laneNo !== null ? laneNo : state.focusLaneNo
    const lane = state.lanes[targetLaneNo - 1]
    if (!lane || (lane.lanePhase === 'DONE' && !hasOpenAttemptForLane(state, targetLaneNo))) {
      return {
        ok: false,
        reason: expectedAttemptKey ? 'CANDIDATE_EXPIRED_OR_CHANGED' : 'LANE_INACTIVE',
        dueCues: adv.dueCues,
        phaseChanged: adv.phaseChanged
      }
    }
    const ev = evaluateLaneSwimmers(lane, state.config, session.records, timeMs, {
      openAttempts: state.openAttempts || [],
      openIndex,
      paceIndex,
      sessionId: state.id
    })
    cand = slotNo !== null
      ? ev.rows.find(r => r.slotNo === slotNo && r.isCandidate && isEligible(r))
      : ev.candidates.find(isEligible)
  } else {
    cand = evaluatePoolCandidates(session, timeMs).poolCandidates.find(isEligible)
  }

  if (!cand) {
    return {
      ok: false,
      reason: expectedAttemptKey ? 'CANDIDATE_EXPIRED_OR_CHANGED' : 'NO_CANDIDATE',
      dueCues: adv.dueCues,
      phaseChanged: adv.phaseChanged
    }
  }
  if (expectedAttemptKey) {
    const actualKey = cand.attemptKey || makeAttemptKey(state.id, cand.setId, cand.laneNo, cand.slotNo, cand.openRound)
    if (actualKey !== expectedAttemptKey) {
      return { ok: false, reason: 'CANDIDATE_EXPIRED_OR_CHANGED', dueCues: adv.dueCues, phaseChanged: adv.phaseChanged }
    }
  }
  if (hasActiveRecordForAttempt(session, cand.setIndex, cand.laneNo, cand.slotNo, cand.openRound)) {
    return { ok: false, reason: 'CANDIDATE_EXPIRED_OR_CHANGED', dueCues: adv.dueCues, phaseChanged: adv.phaseChanged }
  }

  const cfgLane = state.config.lanes[cand.laneNo - 1]
  const lane = state.lanes[cand.laneNo - 1]
  const slotIdx = cand.slotNo - 1
  const slot = cfgLane.slots[slotIdx]
  const record = appendRecord(session, {
    setIndex: cand.setIndex,
    setNo: cand.setNo,
    laneNo: cand.laneNo,
    slotNo: cand.slotNo,
    athleteId: slot.athleteId,
    athleteName: slot.name,
    teamId: slot.teamId,
    round: cand.openRound,
    periodMs: cand.periodMs,
    plannedStartMs: cand.startMs,
    sampleMs: null,
    netMs: null,
    overtimeMs: 0,
    status: RECORD_STATUS.SKIPPED,
    source: 'manual_skip',
    createdAtWall: wallNow
  })

  removeOpenAttemptRound(state, cand.setIndex, cand.laneNo, cand.slotNo, cand.openRound)
  if (lane.setIndex === cand.setIndex) {
    lane.nextRoundBySlot[slotIdx] = Math.max(lane.nextRoundBySlot[slotIdx], cand.openRound + 1)
    advanceCursorPastRecordedRounds(session, lane, slotIdx)
  }
  let finishedNow = false
  if (state.phase !== DRILL_PHASE.PAUSED) {
    syncDepartedOpenAttempts(session, timeMs)
    finishedNow = checkAutoFinishAfterResolution(session, timeMs, wallNow)
  }
  state.revision++
  return { ok: true, record, dueCues: adv.dueCues, phaseChanged: adv.phaseChanged || finishedNow }
}

function findUndoableRecordIndex(session, { laneNo = null, minMutableIndex = 0 } = {}) {
  const { records, state } = session
  const startIdx = Math.max(0, minMutableIndex)
  for (let i = records.length - 1; i >= startIdx; i--) {
    const rec = records[i]
    if (!rec) continue
    if (laneNo !== null && rec.laneNo !== laneNo) continue
    if (![RECORD_STATUS.COMPLETED, RECORD_STATUS.LATE, RECORD_STATUS.SKIPPED].includes(rec.status)) continue
    const lane = state.lanes[rec.laneNo - 1]
    if (!lane || rec.setIndex > lane.setIndex) continue
    let blockedByLater = false
    for (let j = 0; j < records.length; j++) {
      if (j === i) continue
      const later = records[j]
      if (!later || later.status === RECORD_STATUS.REVOKED) continue
      if (later.linkedToRecordId === rec.id) continue
      if (later.laneNo === rec.laneNo && later.slotNo === rec.slotNo &&
        (later.setIndex > rec.setIndex || (later.setIndex === rec.setIndex && later.round > rec.round))) {
        blockedByLater = true
        break
      }
    }
    if (blockedByLater) {
      return { index: -1, blocked: true }
    }
    return { index: i, blocked: false }
  }
  return { index: -1, blocked: false }
}

function undoLastRecord(session, activeMs, wallNow = Date.now(), { laneNo = null, minMutableIndex = 0 } = {}) {
  const { state, records } = session
  // P0-C: strictly freeze terminal FINISHED sessions.
  if (!state || state.phase === DRILL_PHASE.FINISHED) return { ok: false, reason: 'SESSION_FINISHED' }
  const found = findUndoableRecordIndex(session, { laneNo, minMutableIndex })
  if (found.blocked) return { ok: false, reason: 'UNDO_BLOCKED' }
  if (found.index < 0) return { ok: false, reason: 'NOTHING_TO_UNDO' }
  const rec = records[found.index]
  rec.status = RECORD_STATUS.REVOKED
  const revokedMissed = []
  for (let i = Math.max(0, minMutableIndex); i < records.length; i++) {
    if (records[i].linkedToRecordId === rec.id && records[i].status !== RECORD_STATUS.REVOKED) {
      records[i].status = RECORD_STATUS.REVOKED
      revokedMissed.push(records[i])
    }
  }
  const lane = state.lanes[rec.laneNo - 1]
  const spec = resolveLaneSetSpec(state.config, rec.setIndex, rec.laneNo)
  if (lane && spec) {
    // P1-F1 & P1-01: restore revoked rounds only when no active record exists for the same key.
    if (!hasActiveRecordForAttempt(session, rec.setIndex, rec.laneNo, rec.slotNo, rec.round)) {
      addOpenAttemptRound(state, rec.setIndex, rec.laneNo, rec.slotNo, recordAnchorMs(rec, spec), rec.round)
    }
    let minRound = rec.round
    for (let i = 0; i < revokedMissed.length; i++) {
      const mRec = revokedMissed[i]
      const mSpec = resolveLaneSetSpec(state.config, mRec.setIndex, mRec.laneNo)
      if (mSpec && !hasActiveRecordForAttempt(session, mRec.setIndex, mRec.laneNo, mRec.slotNo, mRec.round)) {
        addOpenAttemptRound(state, mRec.setIndex, mRec.laneNo, mRec.slotNo, recordAnchorMs(mRec, mSpec), mRec.round)
      }
      if (mRec.setIndex === lane.setIndex && mRec.laneNo === lane.laneNo && mRec.slotNo === rec.slotNo) {
        minRound = Math.min(minRound, mRec.round)
      }
    }
    if (lane.setIndex === rec.setIndex) {
      lane.nextRoundBySlot[rec.slotNo - 1] = Math.min(lane.nextRoundBySlot[rec.slotNo - 1], minRound)
      advanceCursorPastRecordedRounds(session, lane, rec.slotNo - 1)
    }
    const timeMs = state.phase === DRILL_PHASE.PAUSED
      ? state.frozenActiveMs
      : (Number.isSafeInteger(activeMs) ? Math.max(state.activeMs, activeMs) : state.activeMs)
    reconcileLaneAndSessionReopen(session, lane, timeMs, wallNow)
  }
  state.lastWall = Math.max(state.lastWall || 0, wallNow)
  state.revision++
  return { ok: true, revoked: rec, revokedMissed }
}

function findLatestReassignableRecord(session, { recordId = null, laneNo = null, minMutableIndex = 0 } = {}) {
  const { records } = session
  const startIdx = Math.max(0, minMutableIndex)
  if (recordId) {
    for (let i = startIdx; i < records.length; i++) {
      const rec = records[i]
      if (rec.id === recordId && [RECORD_STATUS.COMPLETED, RECORD_STATUS.LATE].includes(rec.status)) {
        return rec
      }
    }
    return null
  }
  for (let i = records.length - 1; i >= startIdx; i--) {
    const rec = records[i]
    if (laneNo !== null && rec.laneNo !== laneNo) continue
    if ([RECORD_STATUS.COMPLETED, RECORD_STATUS.LATE].includes(rec.status)) return rec
  }
  return null
}

function resolveReassignTargetAttempt(session, destLaneNo, targetSlotNo, rawSampleMs, minMutableIndex = 0, paceIndex = null) {
  const { state, records } = session
  const { config } = state
  const destLane = state.lanes[destLaneNo - 1]
  const targetIdx = targetSlotNo - 1
  if (!destLane) return { ok: false, reason: 'INVALID_TARGET_LANE' }
  const resolvedPaceIndex = resolveVerifiedSessionPaceIndex(session, paceIndex)

  const candidateMap = new Map()
  const addCandidate = (attempt, rescueRecord = null) => {
    const key = `${attempt.setIndex}:${attempt.round}`
    const existing = candidateMap.get(key)
    if (!existing) {
      candidateMap.set(key, { attempt, rescueRecord })
    } else if (rescueRecord && !existing.rescueRecord) {
      existing.rescueRecord = rescueRecord
    }
  }

  // 1. Tracked compact openAttempts ranges belonging to destination swimmer (O(1) arithmetic lookup per range).
  let sawBeforeStart = false
  let sawAfterGrace = false
  const openIndex = getOpenAttemptIndex(state)
  const swRanges = openIndex.bySwimmer.get(`${destLaneNo}:${targetSlotNo}`) || []
  for (let i = 0; i < swRanges.length; i++) {
    const rng = swRanges[i]
    if (!rng || rng.setIndex > destLane.setIndex) break
    const spec = resolveLaneSetSpec(config, rng.setIndex, destLaneNo)
    if (!spec) continue
    const baseStart = rng.anchorMs + (targetSlotNo - 1) * spec.staggerMs
    const maxStarted = maxDepartedRound(rawSampleMs, baseStart, spec.periodMs, spec.repetitions)
    if (maxStarted < rng.fromRound) {
      sawBeforeStart = true
      continue
    }
    const minNotExp = minNotExpiredRound(rawSampleMs, config.graceMs, baseStart, spec.periodMs)
    if (minNotExp > rng.toRound) {
      sawAfterGrace = true
      continue
    }
    if (rng.fromRound < minNotExp) sawAfterGrace = true
    const candStart = Math.max(rng.fromRound, minNotExp)
    const candEnd = Math.min(rng.toRound, maxStarted)
    if (candStart <= candEnd) {
      const att = materializeOpenAttempt(state.id, config, rng, candStart)
      if (att) addCandidate(att, null)
    }
  }

  // 2. Auto-expired UNRECORDED records eligible for grace rescue (must be >= minMutableIndex).
  for (let i = 0; i < records.length; i++) {
    const r = records[i]
    if (!r || r.laneNo !== destLaneNo || r.slotNo !== targetSlotNo) continue
    if (r.setIndex > destLane.setIndex) continue
    if (r.status === RECORD_STATUS.UNRECORDED && r.source === 'auto_grace_expired') {
      const spec = resolveLaneSetSpec(config, r.setIndex, destLaneNo)
      if (!spec) continue
      const att = makeOpenAttemptFromRecord(state, r, spec)
      if (i < minMutableIndex) {
        const within = config.graceMs === null || rawSampleMs <= att.deadlineMs + config.graceMs
        const effectiveStartMs = getAttemptEffectiveStartMs(session, att, resolvedPaceIndex)
        if (rawSampleMs >= effectiveStartMs && within) {
          return { ok: false, reason: 'IMMUTABLE_RECORD' }
        }
        continue
      }
      addCandidate(att, r)
    }
  }

  // 3. Current-set nextRoundBySlot if not yet tracked or already recorded.
  const destSpec = resolveLaneSetSpec(config, destLane.setIndex, destLaneNo)
  if (destSpec) {
    const targetRound = destLane.nextRoundBySlot[targetIdx]
    if (destSpec.repetitions === null || targetRound <= destSpec.repetitions) {
      if (!hasActiveRecordForAttempt(session, destLane.setIndex, destLaneNo, targetSlotNo, targetRound)) {
        const curAtt = materializeOpenAttempt(state.id, config, {
          setIndex: destLane.setIndex,
          laneNo: destLaneNo,
          slotNo: targetSlotNo,
          anchorMs: destLane.setAnchorMs,
          fromRound: targetRound,
          toRound: targetRound
        }, targetRound)
        if (curAtt) addCandidate(curAtt, null)
      }
    }
  }

  const ordered = Array.from(candidateMap.values()).sort((a, b) =>
    a.attempt.setIndex - b.attempt.setIndex || a.attempt.round - b.attempt.round
  )
  if (!ordered.length) {
    if (sawBeforeStart && !sawAfterGrace) return { ok: false, reason: 'SAMPLE_BEFORE_TARGET_START' }
    if (sawAfterGrace) return { ok: false, reason: 'TARGET_GRACE_EXPIRED' }
    return { ok: false, reason: 'TARGET_SET_DONE' }
  }

  let chosen = null

  for (let i = 0; i < ordered.length; i++) {
    const entry = ordered[i]
    const att = entry.attempt
    const effectiveStartMs = getAttemptEffectiveStartMs(session, att, resolvedPaceIndex)
    if (rawSampleMs < effectiveStartMs) {
      sawBeforeStart = true
      continue
    }
    if (config.graceMs !== null && rawSampleMs > att.deadlineMs + config.graceMs) {
      sawAfterGrace = true
      continue
    }
    // Confirm there is no other active record on this (setIndex, laneNo, slotNo, round).
    let conflict = false
    for (let j = 0; j < records.length; j++) {
      const r = records[j]
      if (!r || r.status === RECORD_STATUS.REVOKED) continue
      if (r.setIndex === att.setIndex && r.laneNo === destLaneNo && r.slotNo === targetSlotNo && r.round === att.round) {
        if (entry.rescueRecord && r.id === entry.rescueRecord.id) continue
        conflict = true
        break
      }
    }
    if (conflict) continue
    chosen = { ...entry, effectiveStartMs }
    break
  }

  if (!chosen) {
    if (sawBeforeStart && !sawAfterGrace) return { ok: false, reason: 'SAMPLE_BEFORE_TARGET_START' }
    if (sawAfterGrace) return { ok: false, reason: 'TARGET_GRACE_EXPIRED' }
    return { ok: false, reason: 'TARGET_SET_DONE' }
  }

  const destAtt = chosen.attempt
  const timing = computeNetResult(rawSampleMs, destAtt.plannedStartMs, destAtt.periodMs, chosen.effectiveStartMs)
  let missedRounds = []
  let nextRound = destAtt.round + 1
  const overlapAutoUnrecordedRecords = []

  if (timing.isLate) {
    const destSpec = { periodMs: destAtt.periodMs, staggerMs: destAtt.staggerMs, repetitions: destAtt.repetitions }
    if (checkMissedRoundsOverflow(destAtt.anchorMs, destSpec, destAtt.round, targetSlotNo, rawSampleMs).overflow) {
      return { ok: false, reason: 'MISSED_ROUNDS_OVERFLOW' }
    }
    const calc = missedRoundsAfterLateFinish(
      destAtt.anchorMs,
      destSpec,
      destAtt.round,
      targetSlotNo,
      rawSampleMs
    )
    missedRounds = calc.missedRounds
    nextRound = calc.nextRound
    for (let i = 0; i < missedRounds.length; i++) {
      const mRound = missedRounds[i]
      for (let j = 0; j < records.length; j++) {
        const r = records[j]
        if (!r || r.status === RECORD_STATUS.REVOKED) continue
        if (r.setIndex === destAtt.setIndex && r.laneNo === destLaneNo && r.slotNo === targetSlotNo && r.round === mRound) {
          if (j >= minMutableIndex && r.status === RECORD_STATUS.UNRECORDED && r.source === 'auto_grace_expired') {
            overlapAutoUnrecordedRecords.push(r)
          } else {
            return { ok: false, reason: 'TARGET_ROUND_CONFLICT' }
          }
        }
      }
    }
    if (nextRound !== null) {
      const nextPlannedStart = plannedStartMs(destAtt.anchorMs, destAtt.periodMs, destAtt.staggerMs, nextRound, targetSlotNo)
      const nextDeadline = nextPlannedStart + destAtt.periodMs
      if (rawSampleMs > nextPlannedStart && rawSampleMs < nextDeadline) {
        for (let j = 0; j < records.length; j++) {
          const r = records[j]
          if (!r || r.status === RECORD_STATUS.REVOKED) continue
          if (r.setIndex === destAtt.setIndex && r.laneNo === destLaneNo && r.slotNo === targetSlotNo &&
            r.round === nextRound && isTimingStatus(r.status)) {
            return { ok: false, reason: 'TARGET_ROUND_CONFLICT' }
          }
        }
      }
    }
  }

  return {
    ok: true,
    destAtt,
    rescueRecord: chosen.rescueRecord,
    timing,
    missedRounds,
    nextRound,
    overlapAutoUnrecordedRecords
  }
}

function resolveMinMutableIndex(minMutableIndex, minMutableRecordIndex) {
  const raw = minMutableIndex !== undefined && minMutableIndex !== null
    ? minMutableIndex
    : (minMutableRecordIndex !== undefined && minMutableRecordIndex !== null ? minMutableRecordIndex : 0)
  return Number.isSafeInteger(raw) && raw > 0 ? raw : 0
}

function validateReassignTouchRecord(session, {
  recordId = null,
  targetLaneNo = null,
  targetSlotNo,
  minMutableIndex = undefined,
  minMutableRecordIndex = undefined,
  paceIndex = null
} = {}) {
  const { state, records = [] } = session || {}
  // P0-C: strictly reject modifying terminal FINISHED or non-editable sessions.
  if (!state || state.phase === DRILL_PHASE.FINISHED) {
    return { ok: false, reason: 'SESSION_FINISHED' }
  }
  if (![DRILL_PHASE.RUNNING, DRILL_PHASE.RESTING, DRILL_PHASE.PAUSED].includes(state.phase)) {
    return { ok: false, reason: 'INVALID_PHASE' }
  }
  const startIdx = resolveMinMutableIndex(minMutableIndex, minMutableRecordIndex)
  const rec = findLatestReassignableRecord(session, { recordId, minMutableIndex: startIdx })
  if (!rec) return { ok: false, reason: 'RECORD_NOT_FOUND' }
  const recIndex = records.indexOf(rec)
  if (recIndex < startIdx) return { ok: false, reason: 'IMMUTABLE_RECORD' }
  if (rec.sampleMs === null) return { ok: false, reason: 'NO_SAMPLE_MS' }

  const srcLane = state.lanes[rec.laneNo - 1]
  const srcSpec = resolveLaneSetSpec(state.config, rec.setIndex, rec.laneNo)
  if (!srcLane || !srcSpec || rec.setIndex > srcLane.setIndex) {
    return { ok: false, reason: 'SET_ALREADY_CLOSED' }
  }

  const destLaneNo = targetLaneNo !== null && targetLaneNo !== undefined ? targetLaneNo : rec.laneNo
  if (!Number.isInteger(destLaneNo) || destLaneNo < 1 || destLaneNo > state.config.lanes.length) {
    return { ok: false, reason: 'INVALID_TARGET_LANE' }
  }
  const destLane = state.lanes[destLaneNo - 1]
  const destCfgLane = state.config.lanes[destLaneNo - 1]
  if (!destLane || !destCfgLane) return { ok: false, reason: 'INVALID_TARGET_LANE' }
  if (!Number.isInteger(targetSlotNo) || targetSlotNo < 1 || targetSlotNo > destCfgLane.swimmerCount) {
    return { ok: false, reason: 'INVALID_TARGET_SLOT' }
  }
  if (destLaneNo === rec.laneNo && targetSlotNo === rec.slotNo) {
    return { ok: false, reason: 'SAME_SWIMMER' }
  }

  // Ensure linked missed records are mutable and original swimmer has no later active non-linked record in this set.
  const srcLinkedMissed = []
  for (let i = 0; i < records.length; i++) {
    const other = records[i]
    if (other.id === rec.id || other.status === RECORD_STATUS.REVOKED) continue
    if (other.linkedToRecordId === rec.id) {
      if (i < startIdx) return { ok: false, reason: 'IMMUTABLE_RECORD' }
      srcLinkedMissed.push(other)
      continue
    }
    if (other.setIndex === rec.setIndex && other.laneNo === rec.laneNo &&
      other.slotNo === rec.slotNo && other.round > rec.round) {
      return { ok: false, reason: 'ORIGINAL_HAS_LATER_RECORD' }
    }
  }

  const resolvedPaceIndex = resolveVerifiedSessionPaceIndex(session, paceIndex)

  // P0-07: Resolve destination attempt strictly from rec.sampleMs BEFORE mutating any record or lane state.
  const destResolution = resolveReassignTargetAttempt(
    session,
    destLaneNo,
    targetSlotNo,
    rec.sampleMs,
    startIdx,
    resolvedPaceIndex
  )
  if (!destResolution.ok) {
    return { ok: false, reason: destResolution.reason }
  }

  return {
    ok: true,
    rec,
    srcLane,
    srcSpec,
    destLaneNo,
    destLane,
    destCfgLane,
    targetSlotNo,
    srcLinkedMissed,
    destResolution
  }
}

function previewReassignTouchRecord(session, options = {}) {
  const validation = validateReassignTouchRecord(session, options)
  if (!validation.ok) {
    return {
      ok: false,
      reason: validation.reason,
      setIndex: null,
      setNo: null,
      round: null,
      netMs: null,
      performanceStatus: '',
      performanceOvertimeMs: 0,
      scheduleLagMs: 0
    }
  }
  const { destAtt, timing } = validation.destResolution
  const { netMs, overtimeMs, isLate } = timing
  const previewRecord = {
    status: isLate ? RECORD_STATUS.LATE : RECORD_STATUS.COMPLETED,
    netMs,
    periodMs: destAtt.periodMs,
    overtimeMs
  }
  return {
    ok: true,
    reason: '',
    setIndex: destAtt.setIndex,
    setNo: destAtt.setNo,
    round: destAtt.round,
    netMs,
    performanceStatus: getPerformanceStatus(previewRecord),
    performanceOvertimeMs: getPerformanceOvertimeMs(previewRecord),
    scheduleLagMs: getScheduleLagMs(previewRecord)
  }
}

function reassignTouchRecord(session, {
  recordId = null,
  targetLaneNo = null,
  targetSlotNo,
  activeMs,
  wallNow = Date.now(),
  minMutableIndex = undefined,
  minMutableRecordIndex = undefined,
  paceIndex = null
} = {}) {
  const validation = validateReassignTouchRecord(session, {
    recordId,
    targetLaneNo,
    targetSlotNo,
    minMutableIndex,
    minMutableRecordIndex,
    paceIndex
  })
  if (!validation.ok) {
    return { ok: false, reason: validation.reason }
  }

  const { state } = session
  const {
    rec,
    srcLane,
    srcSpec,
    destLaneNo,
    destLane,
    destCfgLane,
    srcLinkedMissed,
    destResolution
  } = validation
  const targetIdx = targetSlotNo - 1
  const { destAtt, rescueRecord, timing, missedRounds, nextRound, overlapAutoUnrecordedRecords } = destResolution
  const { netMs, overtimeMs, isLate } = timing

  // --- Atomic state mutation begins ---
  // 1. Revoke original record & its linked missed records.
  const prevRecStatus = rec.status
  rec.status = RECORD_STATUS.REVOKED
  for (let i = 0; i < srcLinkedMissed.length; i++) {
    srcLinkedMissed[i].status = RECORD_STATUS.REVOKED
  }

  // 2. P1-F1 & P1-01: restore original swimmer rounds only when no active record exists for the same key.
  if (!hasActiveRecordForAttempt(session, rec.setIndex, rec.laneNo, rec.slotNo, rec.round)) {
    addOpenAttemptRound(state, rec.setIndex, rec.laneNo, rec.slotNo, recordAnchorMs(rec, srcSpec), rec.round)
  }
  let srcMinRound = rec.round
  for (let i = 0; i < srcLinkedMissed.length; i++) {
    const mRec = srcLinkedMissed[i]
    const mSpec = resolveLaneSetSpec(state.config, mRec.setIndex, mRec.laneNo)
    if (mSpec && !hasActiveRecordForAttempt(session, mRec.setIndex, mRec.laneNo, mRec.slotNo, mRec.round)) {
      addOpenAttemptRound(state, mRec.setIndex, mRec.laneNo, mRec.slotNo, recordAnchorMs(mRec, mSpec), mRec.round)
    }
    if (mRec.setIndex === srcLane.setIndex && mRec.laneNo === srcLane.laneNo && mRec.slotNo === rec.slotNo) {
      srcMinRound = Math.min(srcMinRound, mRec.round)
    }
  }
  if (srcLane.setIndex === rec.setIndex) {
    srcLane.nextRoundBySlot[rec.slotNo - 1] = Math.min(srcLane.nextRoundBySlot[rec.slotNo - 1], srcMinRound)
    advanceCursorPastRecordedRounds(session, srcLane, rec.slotNo - 1)
  }

  // 3. Revoke rescued auto-expired UNRECORDED record(s) for destination target & overlapped auto UNRECORDED rounds.
  if (rescueRecord) rescueRecord.status = RECORD_STATUS.REVOKED
  for (let i = 0; i < overlapAutoUnrecordedRecords.length; i++) {
    overlapAutoUnrecordedRecords[i].status = RECORD_STATUS.REVOKED
  }

  // 4. Append reassigned record and remove target openAttempt (defensive uniqueness guard).
  if (hasActiveRecordForAttempt(session, destAtt.setIndex, destLaneNo, targetSlotNo, destAtt.round)) {
    rec.status = prevRecStatus
    for (let i = 0; i < srcLinkedMissed.length; i++) {
      srcLinkedMissed[i].status = RECORD_STATUS.MISSED
    }
    if (rescueRecord) rescueRecord.status = RECORD_STATUS.UNRECORDED
    for (let i = 0; i < overlapAutoUnrecordedRecords.length; i++) {
      overlapAutoUnrecordedRecords[i].status = RECORD_STATUS.UNRECORDED
    }
    removeOpenAttemptRound(state, rec.setIndex, rec.laneNo, rec.slotNo, rec.round)
    for (let i = 0; i < srcLinkedMissed.length; i++) {
      removeOpenAttemptRound(state, srcLinkedMissed[i].setIndex, srcLinkedMissed[i].laneNo, srcLinkedMissed[i].slotNo, srcLinkedMissed[i].round)
    }
    if (srcLane.setIndex === rec.setIndex) {
      advanceCursorPastRecordedRounds(session, srcLane, rec.slotNo - 1)
    }
    return { ok: false, reason: 'TARGET_ROUND_CONFLICT' }
  }
  const targetSlot = destCfgLane.slots[targetIdx]
  const newRec = appendRecord(session, {
    setIndex: destAtt.setIndex,
    setNo: destAtt.setNo,
    laneNo: destLaneNo,
    slotNo: targetSlotNo,
    athleteId: targetSlot.athleteId,
    athleteName: targetSlot.name,
    teamId: targetSlot.teamId,
    round: destAtt.round,
    periodMs: destAtt.periodMs,
    plannedStartMs: destAtt.plannedStartMs,
    sampleMs: rec.sampleMs,
    netMs,
    overtimeMs,
    status: isLate ? RECORD_STATUS.LATE : RECORD_STATUS.COMPLETED,
    source: 'reassigned',
    createdAtWall: wallNow,
    reassignedFrom: rec.id
  })
  removeOpenAttemptRound(state, destAtt.setIndex, destLaneNo, targetSlotNo, destAtt.round)

  // 5. Append linked MISSED records produced by late reassignment and advance destination cursor.
  const missedRecords = []
  if (isLate) {
    if (missedRounds.length) {
      removeOpenAttemptRange(state, destAtt.setIndex, destLaneNo, targetSlotNo, missedRounds[0], missedRounds[missedRounds.length - 1])
    }
    for (let i = 0; i < missedRounds.length; i++) {
      const mRound = missedRounds[i]
      const mStart = plannedStartMs(destAtt.anchorMs, destAtt.periodMs, destAtt.staggerMs, mRound, targetSlotNo)
      missedRecords.push(appendRecord(session, {
        setIndex: destAtt.setIndex,
        setNo: destAtt.setNo,
        laneNo: destLaneNo,
        slotNo: targetSlotNo,
        athleteId: targetSlot.athleteId,
        athleteName: targetSlot.name,
        teamId: targetSlot.teamId,
        round: mRound,
        periodMs: destAtt.periodMs,
        plannedStartMs: mStart,
        sampleMs: null,
        netMs: null,
        overtimeMs: 0,
        status: RECORD_STATUS.MISSED,
        source: 'auto_missed_overlap',
        createdAtWall: wallNow,
        linkedToRecordId: newRec.id
      }))
    }
    if (destLane.setIndex === destAtt.setIndex) {
      const targetNext = nextRound === null ? destAtt.repetitions + 1 : nextRound
      destLane.nextRoundBySlot[targetIdx] = Math.max(destLane.nextRoundBySlot[targetIdx], targetNext)
      advanceCursorPastRecordedRounds(session, destLane, targetIdx)
    }
  } else if (destLane.setIndex === destAtt.setIndex) {
    destLane.nextRoundBySlot[targetIdx] = Math.max(destLane.nextRoundBySlot[targetIdx], destAtt.round + 1)
    advanceCursorPastRecordedRounds(session, destLane, targetIdx)
  }

  // 6. P1-03: reconcile DONE lanes, reopen session if needed, rebuild openAttempts, and expire overdue attempts.
  const timeMs = state.phase === DRILL_PHASE.PAUSED
    ? state.frozenActiveMs
    : (Number.isSafeInteger(activeMs) ? Math.max(state.activeMs, activeMs) : state.activeMs)
  reconcileLaneAndSessionReopen(session, srcLane, timeMs, wallNow)
  if (destLane !== srcLane) {
    reconcileLaneAndSessionReopen(session, destLane, timeMs, wallNow)
  }

  state.lastWall = Math.max(state.lastWall || 0, wallNow)
  state.revision++
  return { ok: true, revoked: rec, record: newRec, missedRecords, rescued: !!rescueRecord }
}

function advanceToNextSet(session, activeMs, wallNow = Date.now(), { laneNo = null, protectedAttemptKeys = null, protectedAttemptKey = null } = {}) {
  const { state } = session
  const { config } = state
  if (![DRILL_PHASE.RUNNING, DRILL_PHASE.RESTING].includes(state.phase)) {
    return { ok: false, reason: 'INVALID_PHASE', dueCues: [] }
  }
  const protectedSet = normalizeProtectedAttemptKeys({ protectedAttemptKeys, protectedAttemptKey })
  const dueCues = []
  // P1-01: in independent mode, explicitly target only the specified laneNo (defaulting to focusLaneNo).
  const targets = config.setSyncMode === 'synchronized'
    ? state.lanes
    : [state.lanes[(laneNo !== null ? laneNo : state.focusLaneNo) - 1]].filter(Boolean)

  let advanced = false
  for (let i = 0; i < targets.length; i++) {
    const lane = targets[i]
    if (lane.lanePhase === 'DONE' || lane.setIndex >= config.sets.length - 1) continue
    finalizeOpenAttemptsForLane(session, lane, activeMs, wallNow, { includeFuture: false, protectedKeys: protectedSet })
    const nextSetIndex = lane.setIndex + 1
    startLaneSet(lane, nextSetIndex, activeMs, config.lanes[lane.laneNo - 1].swimmerCount)
    dueCues.push({
      atMs: activeMs,
      kind: 'go',
      assetKind: 'long',
      rank: PRIORITY_RANK.P0_GO,
      audible: isLaneAudible(config, state.focusLaneNo, lane.laneNo),
      laneNo: lane.laneNo,
      setIndex: nextSetIndex,
      round: 1,
      waveNo: 1,
      stale: false
    })
    advanced = true
  }
  if (!advanced) return { ok: false, reason: 'NO_NEXT_SET', dueCues: [] }
  state.activeMs = Math.max(state.activeMs, activeMs)
  state.cueCursorMs = Math.max(state.cueCursorMs, activeMs)
  state.lastWall = Math.max(state.lastWall || 0, wallNow)
  state.allDeparturesCompleted = false
  recomputeOverallPhase(state, state.activeMs)
  state.revision++
  return { ok: true, dueCues }
}

function pauseSession(session, { activeMs = null, wallNow = Date.now(), reason = 'manual' } = {}) {
  const { state } = session
  if (!isActivePhase(state.phase)) return { ok: false, reason: 'NOT_ACTIVE' }
  const frozen = Number.isSafeInteger(activeMs) && activeMs >= state.activeMs ? activeMs : state.activeMs
  // P1-02: sync state up to frozen timestamp and silently consume boundary events before freezing.
  advanceClock(session, { time: frozen, wall: wallNow, mode: state.clockMode, fault: '' })
  if (state.phase === DRILL_PHASE.FINISHED) {
    return { ok: false, reason: 'ALREADY_FINISHED', finished: true }
  }
  state.phaseBeforePause = state.phase
  state.phase = DRILL_PHASE.PAUSED
  state.pauseReason = reason
  state.pausedAtWall = wallNow
  state.frozenActiveMs = frozen
  state.activeMs = frozen
  state.cueCursorMs = Math.max(state.cueCursorMs, frozen)
  state.lastWall = Math.max(state.lastWall || 0, wallNow)
  state.revision++
  return { ok: true, frozenActiveMs: frozen }
}

function resumeSession(session, { wallNow = Date.now() } = {}) {
  const { state } = session
  if (state.phase !== DRILL_PHASE.PAUSED) return { ok: false, reason: 'NOT_PAUSED' }
  const frozen = state.frozenActiveMs
  state.phase = state.phaseBeforePause || DRILL_PHASE.RUNNING
  state.phaseBeforePause = ''
  state.pauseReason = ''
  state.pausedAtWall = null
  state.activeMs = frozen
  state.cueCursorMs = Math.max(state.cueCursorMs, frozen)
  state.lastWall = Math.max(state.lastWall || 0, wallNow)
  recomputeOverallPhase(state, frozen)
  state.revision++
  return { ok: true, resumedAtMs: frozen }
}

function recoverColdSession(session, wallNow = Date.now()) {
  if (!session || !session.state) return false
  if (isActivePhase(session.state.phase)) {
    pauseSession(session, { activeMs: session.state.activeMs, wallNow, reason: 'cold-recovery' })
    return true
  }
  return false
}

function finishSession(session, { activeMs = null, wallNow = Date.now(), reason = 'manual' } = {}) {
  const { state } = session
  if (state.phase === DRILL_PHASE.FINISHED) return { ok: false, reason: 'ALREADY_FINISHED' }
  const finalMs = state.phase === DRILL_PHASE.PAUSED
    ? state.frozenActiveMs
    : (Number.isSafeInteger(activeMs) && activeMs >= state.activeMs ? activeMs : state.activeMs)
  for (let i = 0; i < state.lanes.length; i++) {
    const lane = state.lanes[i]
    if (lane.lanePhase !== 'DONE') {
      finalizeOpenAttemptsForLane(session, lane, finalMs, wallNow, { includeFuture: false })
      lane.lanePhase = 'DONE'
    }
  }
  clearAllOpenAttempts(state)
  enterFinishedPhase(state, finalMs, wallNow, { finishReason: reason })
  state.lastWall = Math.max(state.lastWall || 0, wallNow)
  state.revision++
  return { ok: true }
}

function setFocusLane(session, laneNo) {
  const { state } = session
  if (!state || state.phase === DRILL_PHASE.FINISHED) return false
  if (!Number.isInteger(laneNo) || laneNo < 1 || laneNo > state.config.lanes.length) return false
  if (state.focusLaneNo === laneNo) return false
  state.focusLaneNo = laneNo
  state.revision++
  return true
}

function setClockDisplay(session, mode) {
  const { state } = session
  if (!state || state.phase === DRILL_PHASE.FINISHED) return false
  if (mode !== 'elapsed' && mode !== 'remaining') return false
  if (state.config.clockDisplay === mode) return false
  state.config.clockDisplay = mode
  state.revision++
  return true
}

function setAnnounceScore(session, enabled) {
  const { state } = session
  if (!state || state.phase === DRILL_PHASE.FINISHED) return false
  const next = enabled === true
  if (state.config.announceScore === next) return false
  state.config.announceScore = next
  state.revision++
  return true
}

function setTouchScope(session, scope) {
  const { state } = session
  if (!state || state.phase === DRILL_PHASE.FINISHED) return false
  if (!TOUCH_SCOPES.includes(scope)) return false
  if (state.config.touchScope === scope) return false
  state.config.touchScope = scope
  state.revision++
  return true
}

module.exports = {
  DRILL_PHASE,
  STALE_CUE_MS,
  createDrillSession,
  normalizeProtectedAttemptKeys,
  isTerminal,
  isActivePhase,
  advanceClock,
  selectTouchTarget,
  recordTouch,
  skipCandidate,
  undoLastRecord,
  previewReassignTouchRecord,
  reassignTouchRecord,
  advanceToNextSet,
  pauseSession,
  resumeSession,
  recoverColdSession,
  finishSession,
  setFocusLane,
  setClockDisplay,
  setAnnounceScore,
  setTouchScope,
  hasOpenDepartedAttemptInLane,
  hasOpenAttempt,
  countOpenAttempts
}
