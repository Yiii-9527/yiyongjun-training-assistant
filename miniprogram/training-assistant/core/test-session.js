const { DISTANCES, RESULT_STROKES, POOL_TYPES } = require('../../utils/constants')
const { secondsToSwimTime } = require('../../utils/time')

const PHASE = Object.freeze({ IDLE: 'IDLE', PREPARING: 'PREPARING', RUNNING: 'RUNNING', FINISHED: 'FINISHED' })
const SOURCE = Object.freeze({ SCREEN: 'screen_touch', BLUETOOTH: 'bluetooth_single' })
const DEFAULT_CONFIG = Object.freeze({ poolLength: 25, distanceMeters: 50, stroke: '自由泳', startMode: 'manual', announce: true })
const MAX_RESULT_CENTISECONDS = 359999

function normalizeConfig(value = {}) {
  return {
    poolLength: [25, 50].includes(value?.poolLength) ? value.poolLength : DEFAULT_CONFIG.poolLength,
    distanceMeters: DISTANCES.includes(value?.distanceMeters) ? value.distanceMeters : DEFAULT_CONFIG.distanceMeters,
    stroke: typeof value?.stroke === 'string' && RESULT_STROKES.includes(value.stroke) ? value.stroke : DEFAULT_CONFIG.stroke,
    startMode: ['manual', 'voice'].includes(value?.startMode) ? value.startMode : DEFAULT_CONFIG.startMode,
    announce: typeof value?.announce === 'boolean' ? value.announce : DEFAULT_CONFIG.announce
  }
}

function poolType(config) {
  return POOL_TYPES[config.poolLength === 50 ? 1 : 0]
}

function chinaTimestamp(wall) {
  return new Date(wall + 8 * 60 * 60 * 1000).toISOString().slice(0, 19).replace('T', ' ')
}

function centiseconds(elapsedMs) {
  return Math.round(elapsedMs / 10)
}

function formatScore(elapsedMs) {
  return secondsToSwimTime(centiseconds(elapsedMs) / 100)
}

function createSession(id, owner, config) {
  return {
    state: {
      kind: 'swim-test', id, owner, config: normalizeConfig(config), phase: PHASE.IDLE,
      at: 0, revision: 1, startedAt: null, startTimestamp: null, endTimestamp: null, lastWall: null,
      clockMode: '', interruption: ''
    },
    records: []
  }
}

function prepare(session) {
  if (session.state.phase !== PHASE.IDLE || session.state.config.startMode !== 'voice') return false
  session.state.phase = PHASE.PREPARING
  return true
}

function validTime(value) {
  return Number.isSafeInteger(value) && value >= 0
}

function validWall(value) {
  return validTime(value) && value <= 8640000000000000 - 8 * 60 * 60 * 1000
}

function validSample(sample) {
  return !!sample && !sample.fault && validTime(sample.time) && validWall(sample.wall) &&
    ['wall', 'monotonic'].includes(sample.mode)
}

function start(session, sample) {
  const { state } = session
  const expected = state.config.startMode === 'voice' ? PHASE.PREPARING : PHASE.IDLE
  if (state.phase !== expected || !validSample(sample)) return false
  Object.assign(state, {
    phase: PHASE.RUNNING, startedAt: sample.time, startTimestamp: sample.wall,
    at: sample.time, lastWall: sample.wall, clockMode: sample.mode, revision: state.revision + 1
  })
  return true
}

function acceptsSample(state, sample) {
  return state.phase === PHASE.RUNNING && validSample(sample) && sample.mode === state.clockMode &&
    sample.time >= state.at && sample.wall >= state.lastWall
}

function checkpoint(session, sample) {
  const { state } = session
  if (!acceptsSample(state, sample)) return false
  if (state.at !== sample.time || state.lastWall !== sample.wall) {
    Object.assign(state, { at: sample.time, lastWall: sample.wall, revision: state.revision + 1 })
  }
  return true
}

function arrive(session, sample, source) {
  const { state, records } = session
  if (source !== SOURCE.SCREEN || !checkpoint(session, sample)) return null
  const arrivalOrder = records.length + 1
  const recordId = state.id + '.' + arrivalOrder
  const record = {
    recordId, arrivalOrder, elapsedMs: sample.time - state.startedAt, source, createdAt: sample.wall,
    status: 'valid', archiveStatus: 'unsubmitted', requestId: recordId, amendments: []
  }
  records.push(record)
  state.revision++
  return record
}

function finish(session, sample, interruption = '') {
  const { state } = session
  if (state.phase !== PHASE.RUNNING || (!interruption && !checkpoint(session, sample))) return false
  Object.assign(state, {
    phase: PHASE.FINISHED, endTimestamp: state.lastWall, interruption, revision: state.revision + 1
  })
  return true
}

function terminal(state) {
  return state.phase === PHASE.FINISHED
}

function changeRecord(session, record, patch, action, wall) {
  Object.assign(record, patch)
  record.amendments.push({ action, at: wall })
  session.state.revision++
  return record
}

function undo(session, wall) {
  if (session.state.phase !== PHASE.RUNNING) return null
  for (let i = session.records.length - 1; i >= 0; i--) {
    const record = session.records[i]
    if (record.status === 'valid') return changeRecord(session, record, { status: 'revoked' }, 'revoke', wall)
  }
  return null
}

function restore(session, recordId, wall) {
  if (!terminal(session.state)) return null
  const record = session.records.find(item => item.recordId === recordId && item.status === 'revoked')
  return record ? changeRecord(session, record, { status: 'valid' }, 'restore', wall) : null
}

function bind(session, recordId, athlete, wall) {
  if (!terminal(session.state)) return null
  const record = session.records.find(item => item.recordId === recordId && item.status === 'valid')
  if (!record || record.submission || session.records.some(item => item !== record && item.athleteId === athlete.id)) return null
  return changeRecord(session, record, { athleteId: athlete.id, athleteName: athlete.name, teamId: athlete.teamId }, 'match', wall)
}

function buildResultRequest(state, record) {
  const { config, startTimestamp } = state
  return {
    swimmerId: record.athleteId, resultDate: chinaTimestamp(startTimestamp).slice(0, 10), stroke: config.stroke,
    distance: config.distanceMeters, poolType: poolType(config), sourceType: '测试',
    timeSeconds: centiseconds(record.elapsedMs) / 100, timeText: formatScore(record.elapsedMs), remark: '', requestId: record.requestId
  }
}

function resultRequest(session, record) {
  const time = centiseconds(record.elapsedMs)
  if (!terminal(session.state) || record.status !== 'valid' || !record.athleteId ||
    time < 1 || time > MAX_RESULT_CENTISECONDS || record.archiveStatus === 'submitted') return null
  return record.submission || buildResultRequest(session.state, record)
}

function markPending(session, record, wall) {
  const submission = resultRequest(session, record)
  return submission && changeRecord(session, record, { submission, archiveStatus: 'pending', archiveError: '' }, 'submit', wall)
}

function markSaved(session, record, receipt, wall) {
  if (record.archiveStatus !== 'pending') return
  changeRecord(session, record, {
    archiveStatus: 'submitted', archiveError: '', resultId: receipt.resultId, isPersonalBest: receipt.isPersonalBest === true
  }, 'saved', wall)
}

function markFailed(session, record, reason, wall) {
  if (record.archiveStatus !== 'submitted') {
    const submission = resultRequest(session, record)
    changeRecord(session, record, {
      ...(submission ? { submission } : {}), archiveStatus: 'failed', archiveError: reason
    }, 'saveFailed', wall)
  }
}

function needsConfirmation(record) {
  if (record.archiveStatus === 'submitted') return !record.submission || typeof record.resultId !== 'string' || !record.resultId.trim()
  return record.archiveStatus === 'pending' || record.archiveStatus === 'failed' || !!record.submission ||
    !!record.resultId || record.amendments.some(entry => ['submit', 'saved', 'saveFailed'].includes(entry?.action))
}

function placing(timeCs, index, first, previous) {
  return {
    timeCs, rank: previous && timeCs === previous.timeCs ? previous.rank : index + 1,
    leaderGapCs: first ? timeCs - first.timeCs : 0
  }
}

function rankedRecords(session) {
  let previousArrival
  const ranked = session.records.filter(record => record.status === 'valid').map(record => {
    const timeCs = centiseconds(record.elapsedMs)
    const adjacentCs = previousArrival === undefined ? null : timeCs - previousArrival
    previousArrival = timeCs
    return { ...record, timeCs, adjacentCs }
  }).sort((a, b) => a.timeCs - b.timeCs || a.arrivalOrder - b.arrivalOrder)
  ranked.forEach((row, i) => Object.assign(row, placing(row.timeCs, i, ranked[0], ranked[i - 1])))
  return ranked
}

function validState(state) {
  if (!state || state.kind !== 'swim-test' || ![PHASE.RUNNING, PHASE.FINISHED].includes(state.phase) ||
    typeof state.id !== 'string' || !/^[A-Za-z0-9._~-]{8,110}$/.test(state.id) ||
    !validTime(state.startedAt) || !validWall(state.startTimestamp) || !validTime(state.at) ||
    !validWall(state.lastWall) || state.at < state.startedAt || state.lastWall < state.startTimestamp ||
    !Number.isSafeInteger(state.revision) || state.revision < 1 || !['wall', 'monotonic'].includes(state.clockMode) ||
    (terminal(state) ? state.endTimestamp !== state.lastWall : state.endTimestamp !== null)) return false
  const config = normalizeConfig(state.config)
  return Object.keys(config).every(key => state.config?.[key] === config[key])
}

function validRecords(records, state) {
  const athleteIds = new Set()
  return records.every((record, index) => {
    const expectedId = state.id + '.' + (index + 1)
    if (!record || record.recordId !== expectedId || record.requestId !== expectedId || record.arrivalOrder !== index + 1 ||
      !validTime(record.elapsedMs) || record.elapsedMs > state.at - state.startedAt || !validWall(record.createdAt) ||
      record.createdAt < state.startTimestamp || record.createdAt > state.lastWall ||
      record.source !== SOURCE.SCREEN || !['valid', 'revoked'].includes(record.status) ||
      !['unsubmitted', 'pending', 'failed', 'submitted'].includes(record.archiveStatus) || !Array.isArray(record.amendments)) return false
    if (record.athleteId) {
      if (typeof record.athleteId !== 'string' || typeof record.athleteName !== 'string' ||
        typeof record.teamId !== 'string' || !record.teamId || athleteIds.has(record.athleteId)) return false
      athleteIds.add(record.athleteId)
    }
    if (record.submission) {
      if (record.status !== 'valid' || !record.athleteId || !terminal(state)) return false
      const expected = buildResultRequest(state, record)
      if (Object.keys(record.submission).length !== Object.keys(expected).length ||
        Object.keys(expected).some(key => record.submission[key] !== expected[key])) return false
    }
    if (record.archiveStatus === 'pending' || record.archiveStatus === 'submitted') {
      if (!record.submission || (record.archiveStatus === 'submitted' && !record.resultId)) return false
    }
    return true
  })
}

module.exports = {
  PHASE, SOURCE, DEFAULT_CONFIG, normalizeConfig, poolType, chinaTimestamp, centiseconds, formatScore,
  createSession, prepare, start, checkpoint, arrive, finish, terminal, undo, restore, bind,
  resultRequest, markPending, markSaved, markFailed, needsConfirmation, placing, rankedRecords, validState, validRecords
}
