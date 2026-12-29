const { resolveLaneSetSpec } = require('./drill-config')
const { plannedStartMs, plannedDeadlineMs } = require('./send-off')

const RECORD_STATUS = Object.freeze({
  COMPLETED: 'COMPLETED',
  LATE: 'LATE',
  MISSED: 'MISSED',
  SKIPPED: 'SKIPPED',
  UNRECORDED: 'UNRECORDED',
  REVOKED: 'REVOKED'
})

const VALID_RECORD_STATUSES = Object.freeze(Object.values(RECORD_STATUS))

function cleanString(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function makeAttemptKey(sessionId, setId, laneNo, slotNo, round) {
  return `${cleanString(sessionId)}:${cleanString(setId)}:L${laneNo}:S${slotNo}:R${round}`
}

function parseAttemptKey(key, sessionId, config) {
  if (typeof key !== 'string' || !key || !config || !Array.isArray(config.sets) || !Array.isArray(config.lanes)) {
    return null
  }
  const m = /^(.+):L(\d+):S(\d+):R(\d+)$/.exec(key)
  if (!m) return null
  const head = m[1]
  const cleanSessionId = cleanString(sessionId)
  let setId = ''
  if (cleanSessionId) {
    const prefix = cleanSessionId + ':'
    if (!head.startsWith(prefix)) return null
    setId = head.slice(prefix.length)
  } else {
    const idx = head.indexOf(':')
    if (idx < 0) return null
    setId = head.slice(idx + 1)
  }
  if (!setId) return null
  const setIndex = config.sets.findIndex(s => s && s.setId === setId)
  if (setIndex < 0) return null
  const laneNo = Number(m[2])
  const slotNo = Number(m[3])
  const round = Number(m[4])
  if (!Number.isSafeInteger(laneNo) || laneNo < 1 || laneNo > config.lanes.length) return null
  const lane = config.lanes[laneNo - 1]
  if (!lane || !Number.isSafeInteger(slotNo) || slotNo < 1 || slotNo > lane.swimmerCount) return null
  if (!Number.isSafeInteger(round) || round < 1) return null
  return { sessionId: cleanSessionId, setId, setIndex, laneNo, slotNo, round }
}

function materializeOpenAttempt(sessionId, config, range, round) {
  if (!range || !config) return null
  const spec = resolveLaneSetSpec(config, range.setIndex, range.laneNo)
  if (!spec) return null
  const targetRound = Number.isSafeInteger(round) ? round : range.fromRound
  const startMs = plannedStartMs(range.anchorMs, spec.periodMs, spec.staggerMs, targetRound, range.slotNo)
  const deadlineMs = plannedDeadlineMs(range.anchorMs, spec.periodMs, spec.staggerMs, targetRound, range.slotNo)
  const graceExpireMs = config.graceMs === null ? null : deadlineMs + config.graceMs
  return {
    key: makeAttemptKey(sessionId, spec.setId, range.laneNo, range.slotNo, targetRound),
    sessionId: cleanString(sessionId),
    setIndex: range.setIndex,
    setNo: spec.setNo,
    setId: spec.setId,
    laneNo: range.laneNo,
    slotNo: range.slotNo,
    round: targetRound,
    anchorMs: range.anchorMs,
    periodMs: spec.periodMs,
    staggerMs: spec.staggerMs,
    repetitions: spec.repetitions,
    plannedStartMs: startMs,
    deadlineMs,
    graceExpireMs
  }
}

function normalizeOpenAttemptEntry(entry) {
  if (!entry || typeof entry !== 'object') return null
  const setIndex = entry.setIndex
  const laneNo = entry.laneNo
  const slotNo = entry.slotNo
  const anchorMs = entry.anchorMs
  if (!Number.isSafeInteger(setIndex) || setIndex < 0) return null
  if (!Number.isSafeInteger(laneNo) || laneNo < 1) return null
  if (!Number.isSafeInteger(slotNo) || slotNo < 1) return null
  if (!Number.isSafeInteger(anchorMs) || anchorMs < 0) return null
  let fromRound = entry.fromRound
  let toRound = entry.toRound
  if (!Number.isSafeInteger(fromRound) || !Number.isSafeInteger(toRound)) {
    if (!Number.isSafeInteger(entry.round) || entry.round < 1) return null
    fromRound = entry.round
    toRound = entry.round
  }
  if (fromRound < 1 || toRound < fromRound) return null
  return { setIndex, laneNo, slotNo, anchorMs, fromRound, toRound }
}

function ensureOpenAttempts(state) {
  if (!state) return []
  if (!Array.isArray(state.openAttempts)) {
    state.openAttempts = []
    return state.openAttempts
  }
  let needsNormalize = false
  for (let i = 0; i < state.openAttempts.length; i++) {
    const r = state.openAttempts[i]
    if (!r || !Number.isSafeInteger(r.fromRound) || !Number.isSafeInteger(r.toRound)) {
      needsNormalize = true
      break
    }
  }
  if (needsNormalize) {
    const normalized = []
    for (let i = 0; i < state.openAttempts.length; i++) {
      const n = normalizeOpenAttemptEntry(state.openAttempts[i])
      if (n) normalized.push(n)
    }
    state.openAttempts = normalized
  }
  return state.openAttempts
}

function buildRangeIndex(list) {
  const byKey = new Map()
  const bySwimmer = new Map()
  const byLaneCount = new Map()
  for (let i = 0; i < list.length; i++) {
    const r = list[i]
    if (!r) continue
    const k = `${r.setIndex}:${r.laneNo}:${r.slotNo}`
    let kBucket = byKey.get(k)
    if (!kBucket) {
      kBucket = []
      byKey.set(k, kBucket)
    }
    kBucket.push(r)

    const sw = `${r.laneNo}:${r.slotNo}`
    let sBucket = bySwimmer.get(sw)
    if (!sBucket) {
      sBucket = []
      bySwimmer.set(sw, sBucket)
    }
    sBucket.push(r)

    byLaneCount.set(r.laneNo, (byLaneCount.get(r.laneNo) || 0) + 1)
  }
  byKey.forEach(arr => arr.sort((a, b) => a.fromRound - b.fromRound))
  bySwimmer.forEach(arr => arr.sort((a, b) => a.setIndex - b.setIndex || a.fromRound - b.fromRound))
  return { ref: list, len: list.length, ver: 1, byKey, bySwimmer, byLaneCount }
}

function getOpenAttemptIndex(state) {
  if (!state) return buildRangeIndex([])
  const list = ensureOpenAttempts(state)
  const cached = state._openIndex
  if (cached && cached.ref === list && cached.len === list.length) {
    return cached
  }
  const index = buildRangeIndex(list)
  Object.defineProperty(state, '_openIndex', {
    value: index,
    writable: true,
    configurable: true,
    enumerable: false
  })
  return index
}

function indexAddRef(index, range) {
  const k = `${range.setIndex}:${range.laneNo}:${range.slotNo}`
  let kBucket = index.byKey.get(k)
  if (!kBucket) {
    kBucket = []
    index.byKey.set(k, kBucket)
  }
  kBucket.push(range)
  kBucket.sort((a, b) => a.fromRound - b.fromRound)

  const sw = `${range.laneNo}:${range.slotNo}`
  let sBucket = index.bySwimmer.get(sw)
  if (!sBucket) {
    sBucket = []
    index.bySwimmer.set(sw, sBucket)
  }
  sBucket.push(range)
  sBucket.sort((a, b) => a.setIndex - b.setIndex || a.fromRound - b.fromRound)

  index.byLaneCount.set(range.laneNo, (index.byLaneCount.get(range.laneNo) || 0) + 1)
}

function indexRemoveRef(index, range) {
  const k = `${range.setIndex}:${range.laneNo}:${range.slotNo}`
  const kBucket = index.byKey.get(k)
  if (kBucket) {
    const idx = kBucket.indexOf(range)
    if (idx >= 0) kBucket.splice(idx, 1)
    if (!kBucket.length) index.byKey.delete(k)
  }
  const sw = `${range.laneNo}:${range.slotNo}`
  const sBucket = index.bySwimmer.get(sw)
  if (sBucket) {
    const idx = sBucket.indexOf(range)
    if (idx >= 0) sBucket.splice(idx, 1)
    if (!sBucket.length) index.bySwimmer.delete(sw)
  }
  const nextCount = (index.byLaneCount.get(range.laneNo) || 0) - 1
  if (nextCount <= 0) index.byLaneCount.delete(range.laneNo)
  else index.byLaneCount.set(range.laneNo, nextCount)
}

function addOpenAttemptRange(state, setIndex, laneNo, slotNo, anchorMs, fromRound, toRound) {
  if (!state) return false
  if (!Number.isSafeInteger(setIndex) || setIndex < 0) return false
  if (!Number.isSafeInteger(laneNo) || laneNo < 1) return false
  if (!Number.isSafeInteger(slotNo) || slotNo < 1) return false
  if (!Number.isSafeInteger(anchorMs) || anchorMs < 0) return false
  if (!Number.isSafeInteger(fromRound) || !Number.isSafeInteger(toRound) || fromRound < 1 || toRound < fromRound) return false

  const list = ensureOpenAttempts(state)
  const index = getOpenAttemptIndex(state)
  const k = `${setIndex}:${laneNo}:${slotNo}`
  const bucket = index.byKey.get(k)

  if (!bucket || !bucket.length) {
    const range = { setIndex, laneNo, slotNo, anchorMs, fromRound, toRound }
    list.push(range)
    indexAddRef(index, range)
    index.len = list.length
    index.ver++
    return true
  }

  // Fast path: already fully covered by an existing range with matching anchorMs.
  for (let i = 0; i < bucket.length; i++) {
    const r = bucket[i]
    if (r.anchorMs === anchorMs && r.fromRound <= fromRound && r.toRound >= toRound) {
      return false
    }
  }

  // Gather overlapping or adjacent ranges with same anchorMs to merge cleanly.
  let mergedFrom = fromRound
  let mergedTo = toRound
  const toMerge = []
  for (let i = 0; i < bucket.length; i++) {
    const r = bucket[i]
    if (r.anchorMs === anchorMs && r.toRound >= mergedFrom - 1 && r.fromRound <= mergedTo + 1) {
      toMerge.push(r)
      if (r.fromRound < mergedFrom) mergedFrom = r.fromRound
      if (r.toRound > mergedTo) mergedTo = r.toRound
    }
  }

  if (toMerge.length === 1) {
    const target = toMerge[0]
    const prevSpan = target.toRound - target.fromRound + 1
    // Verify no extra merge happened after expanding bounds.
    let expanded = false
    for (let i = 0; i < bucket.length; i++) {
      const r = bucket[i]
      if (r !== target && r.anchorMs === anchorMs && r.toRound >= mergedFrom - 1 && r.fromRound <= mergedTo + 1) {
        expanded = true
        break
      }
    }
    if (!expanded) {
      target.fromRound = mergedFrom
      target.toRound = mergedTo
      bucket.sort((a, b) => a.fromRound - b.fromRound)
      const sw = `${laneNo}:${slotNo}`
      const sBucket = index.bySwimmer.get(sw)
      if (sBucket) sBucket.sort((a, b) => a.setIndex - b.setIndex || a.fromRound - b.fromRound)
      index.ver++
      return (mergedTo - mergedFrom + 1) > prevSpan
    }
  }

  if (toMerge.length > 0) {
    // Expand fixpoint across all same-anchor ranges in bucket.
    let changedBounds = true
    const mergeSet = new Set(toMerge)
    while (changedBounds) {
      changedBounds = false
      for (let i = 0; i < bucket.length; i++) {
        const r = bucket[i]
        if (mergeSet.has(r) || r.anchorMs !== anchorMs) continue
        if (r.toRound >= mergedFrom - 1 && r.fromRound <= mergedTo + 1) {
          mergeSet.add(r)
          if (r.fromRound < mergedFrom) mergedFrom = r.fromRound
          if (r.toRound > mergedTo) mergedTo = r.toRound
          changedBounds = true
        }
      }
    }
    const primary = toMerge[0]
    primary.fromRound = mergedFrom
    primary.toRound = mergedTo
    for (const r of mergeSet) {
      if (r === primary) continue
      const listIdx = list.indexOf(r)
      if (listIdx >= 0) list.splice(listIdx, 1)
      indexRemoveRef(index, r)
    }
    bucket.sort((a, b) => a.fromRound - b.fromRound)
    const sw = `${laneNo}:${slotNo}`
    const sBucket = index.bySwimmer.get(sw)
    if (sBucket) sBucket.sort((a, b) => a.setIndex - b.setIndex || a.fromRound - b.fromRound)
    index.len = list.length
    index.ver++
    return true
  }

  const range = { setIndex, laneNo, slotNo, anchorMs, fromRound, toRound }
  list.push(range)
  indexAddRef(index, range)
  index.len = list.length
  index.ver++
  return true
}

function addOpenAttemptRound(state, setIndex, laneNo, slotNo, anchorMs, round) {
  return addOpenAttemptRange(state, setIndex, laneNo, slotNo, anchorMs, round, round)
}

function removeOpenAttemptRange(state, setIndex, laneNo, slotNo, delFrom, delTo) {
  if (!state || !Number.isSafeInteger(delFrom) || !Number.isSafeInteger(delTo) || delTo < delFrom) {
    return []
  }
  const list = ensureOpenAttempts(state)
  const index = getOpenAttemptIndex(state)
  const k = `${setIndex}:${laneNo}:${slotNo}`
  const bucket = index.byKey.get(k)
  if (!bucket || !bucket.length) return []

  const snapshot = bucket.slice()
  const removed = []
  for (let i = 0; i < snapshot.length; i++) {
    const r = snapshot[i]
    if (r.toRound < delFrom || r.fromRound > delTo) continue
    removed.push({ ...r })
    if (delFrom <= r.fromRound && delTo >= r.toRound) {
      const listIdx = list.indexOf(r)
      if (listIdx >= 0) list.splice(listIdx, 1)
      indexRemoveRef(index, r)
    } else if (delFrom <= r.fromRound) {
      r.fromRound = delTo + 1
    } else if (delTo >= r.toRound) {
      r.toRound = delFrom - 1
    } else {
      // Split interior range into [r.fromRound..delFrom-1] and [delTo+1..r.toRound].
      const right = {
        setIndex: r.setIndex,
        laneNo: r.laneNo,
        slotNo: r.slotNo,
        anchorMs: r.anchorMs,
        fromRound: delTo + 1,
        toRound: r.toRound
      }
      r.toRound = delFrom - 1
      list.push(right)
      indexAddRef(index, right)
    }
  }
  if (removed.length) {
    const curBucket = index.byKey.get(k)
    if (curBucket) curBucket.sort((a, b) => a.fromRound - b.fromRound)
    const sw = `${laneNo}:${slotNo}`
    const sBucket = index.bySwimmer.get(sw)
    if (sBucket) sBucket.sort((a, b) => a.setIndex - b.setIndex || a.fromRound - b.fromRound)
    index.len = list.length
    index.ver++
  }
  return removed
}

function removeOpenAttemptRound(state, setIndex, laneNo, slotNo, round) {
  const removed = removeOpenAttemptRange(state, setIndex, laneNo, slotNo, round, round)
  if (!removed.length) return null
  return { removed: true, range: removed[0] }
}

function clearOpenAttemptsForLane(state, laneNo) {
  if (!state) return false
  const list = ensureOpenAttempts(state)
  const index = getOpenAttemptIndex(state)
  if (!index.byLaneCount.has(laneNo)) return false
  const kept = []
  for (let i = 0; i < list.length; i++) {
    if (list[i] && list[i].laneNo !== laneNo) kept.push(list[i])
  }
  state.openAttempts = kept
  Object.defineProperty(state, '_openIndex', {
    value: buildRangeIndex(kept),
    writable: true,
    configurable: true,
    enumerable: false
  })
  return true
}

function clearAllOpenAttempts(state) {
  if (!state) return
  state.openAttempts = []
  Object.defineProperty(state, '_openIndex', {
    value: buildRangeIndex(state.openAttempts),
    writable: true,
    configurable: true,
    enumerable: false
  })
}

function hasOpenAttempt(state, setIndex, laneNo, slotNo, round) {
  if (!state) return false
  const index = getOpenAttemptIndex(state)
  const bucket = index.byKey.get(`${setIndex}:${laneNo}:${slotNo}`)
  if (!bucket || !bucket.length) return false
  for (let i = 0; i < bucket.length; i++) {
    const r = bucket[i]
    if (round >= r.fromRound && round <= r.toRound) return true
    if (r.fromRound > round) break
  }
  return false
}

function hasOpenAttemptForLane(state, laneNo) {
  if (!state) return false
  return (getOpenAttemptIndex(state).byLaneCount.get(laneNo) || 0) > 0
}

function hasOpenAttemptKey(state, key) {
  if (!state || !key) return false
  const parsed = parseAttemptKey(key, state.id, state.config)
  if (!parsed) return false
  return hasOpenAttempt(state, parsed.setIndex, parsed.laneNo, parsed.slotNo, parsed.round)
}

function findOpenAttemptByKey(state, key) {
  if (!state || !key) return null
  const parsed = parseAttemptKey(key, state.id, state.config)
  if (!parsed) return null
  const index = getOpenAttemptIndex(state)
  const bucket = index.byKey.get(`${parsed.setIndex}:${parsed.laneNo}:${parsed.slotNo}`)
  if (!bucket || !bucket.length) return null
  for (let i = 0; i < bucket.length; i++) {
    const r = bucket[i]
    if (parsed.round >= r.fromRound && parsed.round <= r.toRound) {
      return materializeOpenAttempt(state.id, state.config, r, parsed.round)
    }
    if (r.fromRound > parsed.round) break
  }
  return null
}

function countOpenAttempts(state, filter = {}) {
  if (!state) return 0
  const list = ensureOpenAttempts(state)
  let total = 0
  for (let i = 0; i < list.length; i++) {
    const r = list[i]
    if (!r) continue
    if (filter.setIndex !== undefined && r.setIndex !== filter.setIndex) continue
    if (filter.laneNo !== undefined && r.laneNo !== filter.laneNo) continue
    if (filter.slotNo !== undefined && r.slotNo !== filter.slotNo) continue
    total += (r.toRound - r.fromRound + 1)
  }
  return total
}

function createDrillRecord(fields = {}) {
  const status = VALID_RECORD_STATUSES.includes(fields.status) ? fields.status : RECORD_STATUS.UNRECORDED
  return {
    id: cleanString(fields.id),
    seq: Number.isSafeInteger(fields.seq) ? fields.seq : 0,
    setIndex: Number.isSafeInteger(fields.setIndex) ? fields.setIndex : 0,
    setNo: Number.isSafeInteger(fields.setNo) ? fields.setNo : 1,
    laneNo: Number.isSafeInteger(fields.laneNo) ? fields.laneNo : 1,
    slotNo: Number.isSafeInteger(fields.slotNo) ? fields.slotNo : 1,
    athleteId: cleanString(fields.athleteId),
    athleteName: cleanString(fields.athleteName) || ((Number.isSafeInteger(fields.slotNo) ? fields.slotNo : 1) + '号'),
    teamId: cleanString(fields.teamId),
    round: Number.isSafeInteger(fields.round) ? fields.round : 1,
    periodMs: Number.isSafeInteger(fields.periodMs) ? fields.periodMs : 0,
    plannedStartMs: Number.isSafeInteger(fields.plannedStartMs) ? fields.plannedStartMs : 0,
    sampleMs: Number.isSafeInteger(fields.sampleMs) ? fields.sampleMs : null,
    netMs: Number.isSafeInteger(fields.netMs) ? fields.netMs : null,
    overtimeMs: Number.isSafeInteger(fields.overtimeMs) ? fields.overtimeMs : 0,
    status,
    source: cleanString(fields.source) || 'screen_touch',
    createdAtWall: Number.isSafeInteger(fields.createdAtWall) ? fields.createdAtWall : 0,
    linkedToRecordId: cleanString(fields.linkedToRecordId) || '',
    reassignedFrom: cleanString(fields.reassignedFrom) || ''
  }
}

function isTimingStatus(status) {
  return status === RECORD_STATUS.COMPLETED || status === RECORD_STATUS.LATE
}

function getPerformanceStatus(record) {
  const status = record?.status
  if (!isTimingStatus(status)) return status
  if (
    Number.isSafeInteger(record.netMs) &&
    record.netMs >= 0 &&
    Number.isSafeInteger(record.periodMs) &&
    record.periodMs > 0
  ) {
    return record.netMs > record.periodMs ? RECORD_STATUS.LATE : RECORD_STATUS.COMPLETED
  }
  return status
}

function getPerformanceOvertimeMs(record) {
  if (!record || !isTimingStatus(record.status)) return 0
  if (
    Number.isSafeInteger(record.netMs) &&
    record.netMs >= 0 &&
    Number.isSafeInteger(record.periodMs) &&
    record.periodMs > 0
  ) {
    return Math.max(0, record.netMs - record.periodMs)
  }
  return 0
}

function getScheduleLagMs(record) {
  if (!record || !isTimingStatus(record.status)) return 0
  return Math.max(0, Number.isSafeInteger(record.overtimeMs) ? record.overtimeMs : 0)
}

function resolvePreviousLateSampleMsFromIndex(activeByAttempt, activeById, setIndex, laneNo, slotNo, round) {
  if (!Number.isSafeInteger(round) || round <= 1) return null
  const prevRec = activeByAttempt.get(`${setIndex}:${laneNo}:${slotNo}:${round - 1}`)
  if (!prevRec) return null
  if (prevRec.status === RECORD_STATUS.LATE && Number.isSafeInteger(prevRec.sampleMs)) {
    return prevRec.sampleMs
  }
  if (prevRec.status === RECORD_STATUS.MISSED &&
    prevRec.source === 'auto_missed_overlap' &&
    prevRec.linkedToRecordId) {
    const linked = activeById.get(prevRec.linkedToRecordId)
    if (!linked ||
      linked.status !== RECORD_STATUS.LATE ||
      !Number.isSafeInteger(linked.sampleMs) ||
      linked.setIndex !== setIndex ||
      linked.laneNo !== laneNo ||
      linked.slotNo !== slotNo ||
      !Number.isSafeInteger(linked.round) ||
      linked.round < 1 ||
      linked.round >= round) {
      return null
    }
    for (let r = round - 1; r > linked.round; r--) {
      const mid = activeByAttempt.get(`${setIndex}:${laneNo}:${slotNo}:${r}`)
      if (!mid ||
        mid.status !== RECORD_STATUS.MISSED ||
        mid.source !== 'auto_missed_overlap' ||
        mid.linkedToRecordId !== linked.id) {
        return null
      }
    }
    return linked.sampleMs
  }
  return null
}

function findPreviousLateSampleMs(records, setIndex, laneNo, slotNo, round) {
  if (!Array.isArray(records) || !records.length || !Number.isSafeInteger(round) || round <= 1) return null
  const activeByAttempt = new Map()
  const activeById = new Map()
  for (let i = 0; i < records.length; i++) {
    const rec = records[i]
    if (!rec || rec.status === RECORD_STATUS.REVOKED) continue
    if (rec.setIndex !== setIndex || rec.laneNo !== laneNo || rec.slotNo !== slotNo) continue
    activeByAttempt.set(`${rec.setIndex}:${rec.laneNo}:${rec.slotNo}:${rec.round}`, rec)
    if (rec.id) activeById.set(rec.id, rec)
  }
  return resolvePreviousLateSampleMsFromIndex(activeByAttempt, activeById, setIndex, laneNo, slotNo, round)
}

function resolveEffectiveStartMs({
  records = [],
  paceIndex = null,
  setIndex,
  laneNo,
  slotNo,
  round,
  plannedStartMs: pStart,
  deadlineMs
} = {}) {
  if (!Number.isSafeInteger(pStart) ||
    !Number.isSafeInteger(deadlineMs) ||
    !Number.isSafeInteger(round) ||
    round <= 1) {
    return pStart
  }
  const prevLateSampleMs = paceIndex && typeof paceIndex.getPreviousLateSampleMs === 'function'
    ? paceIndex.getPreviousLateSampleMs(setIndex, laneNo, slotNo, round)
    : findPreviousLateSampleMs(records, setIndex, laneNo, slotNo, round)
  if (Number.isSafeInteger(prevLateSampleMs) &&
    pStart < prevLateSampleMs &&
    prevLateSampleMs < deadlineMs) {
    return Math.max(pStart, prevLateSampleMs)
  }
  return pStart
}

function computeMedian(values) {
  if (!values || !values.length) return null
  const sorted = values.slice().sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  if (sorted.length % 2 === 1) return sorted[mid]
  return Math.round((sorted[mid - 1] + sorted[mid]) / 2)
}

function getSessionPaceIndex(session) {
  const revision = session?.state?.revision ?? -1
  const records = Array.isArray(session?.records) ? session.records : []
  const config = session?.state?.config || null
  const cached = session?._paceCache
  if (cached && cached.revision === revision && cached.recordLen === records.length) {
    return cached
  }

  const bySetSwimmer = new Map()
  const byDistSwimmer = new Map()
  const paceInfoCache = new Map()
  const activeByAttempt = new Map()
  const activeById = new Map()
  const prevLateCache = new Map()

  const distFor = (setIndex, laneNo) => {
    if (!config?.sets?.[setIndex]) return null
    const spec = resolveLaneSetSpec(config, setIndex, laneNo)
    return spec ? spec.distanceMeters : null
  }

  for (let i = 0; i < records.length; i++) {
    const rec = records[i]
    if (!rec || rec.status === RECORD_STATUS.REVOKED) continue
    activeByAttempt.set(`${rec.setIndex}:${rec.laneNo}:${rec.slotNo}:${rec.round}`, rec)
    if (rec.id) activeById.set(rec.id, rec)
    if (!isTimingStatus(rec.status)) continue
    if (!Number.isSafeInteger(rec.netMs) || rec.netMs <= 0) continue

    const sKey = `${rec.setIndex}:${rec.laneNo}:${rec.slotNo}`
    let bucket = bySetSwimmer.get(sKey)
    if (!bucket) {
      bucket = { lastRecord: null, validNets: [] }
      bySetSwimmer.set(sKey, bucket)
    }
    bucket.lastRecord = rec
    bucket.validNets.push(rec.netMs)
    if (bucket.validNets.length > 5) bucket.validNets.shift()

    const dist = distFor(rec.setIndex, rec.laneNo)
    if (dist !== null) {
      const dKey = `${dist}:${rec.laneNo}:${rec.slotNo}`
      let dList = byDistSwimmer.get(dKey)
      if (!dList) {
        dList = []
        byDistSwimmer.set(dKey, dList)
      }
      dList.push({ setIndex: rec.setIndex, netMs: rec.netMs })
      if (dList.length > 15) dList.shift()
    }
  }

  const index = {
    revision,
    recordLen: records.length,
    getPreviousLateSampleMs(setIndex, laneNo, slotNo, round) {
      const key = `${setIndex}:${laneNo}:${slotNo}:${round}`
      if (prevLateCache.has(key)) return prevLateCache.get(key)
      const val = resolvePreviousLateSampleMsFromIndex(activeByAttempt, activeById, setIndex, laneNo, slotNo, round)
      prevLateCache.set(key, val)
      return val
    },
    getLastRecord(setIndex, laneNo, slotNo) {
      return bySetSwimmer.get(`${setIndex}:${laneNo}:${slotNo}`)?.lastRecord || null
    },
    getPaceInfo(setIndex, laneNo, slotNo) {
      const sKey = `${setIndex}:${laneNo}:${slotNo}`
      if (paceInfoCache.has(sKey)) return paceInfoCache.get(sKey)
      const bucket = bySetSwimmer.get(sKey)
      let result = { medianMs: null, sampleCount: 0 }
      if (bucket && bucket.validNets.length) {
        result = { medianMs: computeMedian(bucket.validNets), sampleCount: bucket.validNets.length }
      } else {
        const dist = distFor(setIndex, laneNo)
        if (dist !== null) {
          const dList = byDistSwimmer.get(`${dist}:${laneNo}:${slotNo}`)
          if (dList && dList.length) {
            const prior = []
            for (let i = 0; i < dList.length; i++) {
              if (dList[i].setIndex < setIndex) prior.push(dList[i].netMs)
            }
            if (prior.length) {
              const recent = prior.slice(-5)
              result = { medianMs: computeMedian(recent), sampleCount: recent.length }
            }
          }
        }
      }
      paceInfoCache.set(sKey, result)
      return result
    },
    getPaceMedian(setIndex, laneNo, slotNo) {
      return this.getPaceInfo(setIndex, laneNo, slotNo).medianMs
    }
  }

  if (session && typeof session === 'object') {
    Object.defineProperty(session, '_paceCache', {
      value: index,
      writable: true,
      configurable: true,
      enumerable: false
    })
  }
  return index
}

function computeSwimmerPaceMedian(records, { setIndex, distanceMeters = null, laneNo, slotNo } = {}) {
  const sameSet = []
  const sameDistanceFallback = []
  for (let i = 0; i < records.length; i++) {
    const rec = records[i]
    if (!rec || rec.laneNo !== laneNo || rec.slotNo !== slotNo) continue
    if (!isTimingStatus(rec.status)) continue
    if (!Number.isSafeInteger(rec.netMs) || rec.netMs <= 0) continue
    if (rec.setIndex === setIndex) {
      sameSet.push(rec.netMs)
    } else if (distanceMeters !== null && rec.setIndex < setIndex) {
      sameDistanceFallback.push(rec.netMs)
    }
  }
  const pool = sameSet.length ? sameSet : sameDistanceFallback
  if (!pool.length) return null
  return computeMedian(pool.slice(-5))
}

function computeSwimmerPaceInfoWithSets(records, config, { setIndex, laneNo, slotNo }) {
  const targetSet = config?.sets?.[setIndex]
  const targetDist = targetSet
    ? (Object.prototype.hasOwnProperty.call(targetSet.laneOverrides?.[String(laneNo)] || {}, 'distanceMeters')
      ? targetSet.laneOverrides[String(laneNo)].distanceMeters
      : targetSet.distanceMeters)
    : null
  const sameSet = []
  const sameDist = []
  for (let i = 0; i < records.length; i++) {
    const rec = records[i]
    if (!rec || rec.laneNo !== laneNo || rec.slotNo !== slotNo) continue
    if (!isTimingStatus(rec.status)) continue
    if (!Number.isSafeInteger(rec.netMs) || rec.netMs <= 0) continue
    if (rec.setIndex === setIndex) {
      sameSet.push(rec.netMs)
    } else if (targetDist !== null && rec.setIndex < setIndex && config?.sets?.[rec.setIndex]) {
      const recSpec = resolveLaneSetSpec(config, rec.setIndex, laneNo)
      if (recSpec && recSpec.distanceMeters === targetDist) sameDist.push(rec.netMs)
    }
  }
  const pool = sameSet.length ? sameSet : sameDist
  if (!pool.length) return { medianMs: null, sampleCount: 0 }
  const recent = pool.slice(-5)
  return { medianMs: computeMedian(recent), sampleCount: recent.length }
}

function computeSwimmerPaceMedianWithSets(records, config, params) {
  return computeSwimmerPaceInfoWithSets(records, config, params).medianMs
}

function latestSwimmerNetMs(records, setIndex, laneNo, slotNo) {
  for (let i = records.length - 1; i >= 0; i--) {
    const rec = records[i]
    if (!rec || rec.laneNo !== laneNo || rec.slotNo !== slotNo || rec.setIndex !== setIndex) continue
    if (isTimingStatus(rec.status)) return rec
  }
  return null
}

function findEarliestCarryoverAttempt(openAttempts, laneNo, slotNo, currentSetIndex, activeMs, { config = null, sessionId = '', openIndex = null, records = [], paceIndex = null } = {}) {
  const candidates = openIndex
    ? (openIndex.bySwimmer.get(`${laneNo}:${slotNo}`) || null)
    : (Array.isArray(openAttempts) && openAttempts.length ? openAttempts : null)
  if (!candidates || !candidates.length) return null

  let best = null
  for (let i = 0; i < candidates.length; i++) {
    const entry = candidates[i]
    if (!entry || entry.laneNo !== laneNo || entry.slotNo !== slotNo) continue
    if (entry.setIndex >= currentSetIndex) {
      if (openIndex) break
      continue
    }
    const isRange = Number.isSafeInteger(entry.fromRound) && Number.isSafeInteger(entry.toRound)
    const entryRound = isRange ? entry.fromRound : entry.round
    if (!Number.isSafeInteger(entryRound) || entryRound < 1) continue

    let startMs = entry.plannedStartMs
    let deadlineMs = entry.deadlineMs
    if (isRange || !Number.isSafeInteger(startMs)) {
      if (!config) continue
      const spec = resolveLaneSetSpec(config, entry.setIndex, laneNo)
      if (!spec) continue
      startMs = plannedStartMs(entry.anchorMs, spec.periodMs, spec.staggerMs, entryRound, slotNo)
      deadlineMs = startMs + spec.periodMs
    } else if (!Number.isSafeInteger(deadlineMs) && Number.isSafeInteger(entry.periodMs)) {
      deadlineMs = startMs + entry.periodMs
    }
    const effStart = resolveEffectiveStartMs({
      records,
      paceIndex,
      setIndex: entry.setIndex,
      laneNo,
      slotNo,
      round: entryRound,
      plannedStartMs: startMs,
      deadlineMs
    })
    if (effStart > activeMs) continue
    if (!best || entry.setIndex < best.setIndex || (entry.setIndex === best.setIndex && entryRound < best.round)) {
      best = { entry, isRange, round: entryRound, setIndex: entry.setIndex }
    }
  }
  if (!best) return null
  if (best.isRange) {
    return config ? materializeOpenAttempt(sessionId, config, best.entry, best.round) : null
  }
  return best.entry
}

function compareCandidates(a, b, { useEta = true } = {}) {
  if (a.isOverdue !== b.isOverdue) return a.isOverdue ? -1 : 1
  if (useEta && a.etaMs !== b.etaMs) return a.etaMs - b.etaMs
  if (a.deadlineMs !== b.deadlineMs) return a.deadlineMs - b.deadlineMs
  if (a.startMs !== b.startMs) return a.startMs - b.startMs
  if (a.laneNo !== b.laneNo) return a.laneNo - b.laneNo
  return a.slotNo - b.slotNo
}

function evaluateLaneSwimmers(laneRuntime, config, records, activeMs, options = {}) {
  const lane = config.lanes[laneRuntime.laneNo - 1]
  const spec = resolveLaneSetSpec(config, laneRuntime.setIndex, laneRuntime.laneNo)
  if (!lane || !spec) return { rows: [], candidates: [], defaultCandidate: null }

  const openAttempts = options?.openAttempts || []
  const openIndex = options?.openIndex || null
  const paceIndex = options?.paceIndex || null
  const sessionId = options?.sessionId || ''

  const rows = []
  for (let i = 0; i < lane.swimmerCount; i++) {
    const slot = lane.slots[i]
    const slotNo = slot.slotNo

    // Priority: unexpired carryover attempt from a previous set (P0-06).
    const carryover = findEarliestCarryoverAttempt(
      openAttempts,
      laneRuntime.laneNo,
      slotNo,
      laneRuntime.setIndex,
      activeMs,
      { config, sessionId, openIndex, records, paceIndex }
    )
    if (carryover) {
      const lastRec = paceIndex
        ? paceIndex.getLastRecord(carryover.setIndex, laneRuntime.laneNo, slotNo)
        : latestSwimmerNetMs(records, carryover.setIndex, laneRuntime.laneNo, slotNo)
      const paceInfo = paceIndex
        ? paceIndex.getPaceInfo(carryover.setIndex, laneRuntime.laneNo, slotNo)
        : computeSwimmerPaceInfoWithSets(records, config, {
          setIndex: carryover.setIndex,
          laneNo: laneRuntime.laneNo,
          slotNo
        })
      const paceMedianMs = paceInfo.medianMs
      const effectiveStartMs = resolveEffectiveStartMs({
        records,
        paceIndex,
        setIndex: carryover.setIndex,
        laneNo: laneRuntime.laneNo,
        slotNo,
        round: carryover.round,
        plannedStartMs: carryover.plannedStartMs,
        deadlineMs: carryover.deadlineMs
      })
      const isOverdue = activeMs >= carryover.deadlineMs
      const liveNetMs = Math.max(0, activeMs - effectiveStartMs)
      const isNetOverdue = liveNetMs > carryover.periodMs
      const netOvertimeMs = Math.max(0, liveNetMs - carryover.periodMs)
      const etaMs = paceMedianMs !== null
        ? effectiveStartMs + paceMedianMs
        : (isOverdue ? carryover.deadlineMs : effectiveStartMs + Math.round(carryover.periodMs * 0.8))
      rows.push({
        attemptKey: carryover.key,
        laneNo: laneRuntime.laneNo,
        slotNo,
        athleteId: slot.athleteId,
        name: slot.name,
        teamId: slot.teamId,
        setIndex: carryover.setIndex,
        setNo: carryover.setNo,
        setId: carryover.setId,
        openRound: carryover.round,
        periodMs: carryover.periodMs,
        isCarryover: true,
        status: isOverdue ? 'OVERDUE' : 'SWIMMING',
        startMs: carryover.plannedStartMs,
        effectiveStartMs,
        deadlineMs: carryover.deadlineMs,
        departInMs: 0,
        liveNetMs,
        overtimeMs: isOverdue ? activeMs - carryover.deadlineMs : 0,
        isCandidate: true,
        isOverdue,
        isNetOverdue,
        netOvertimeMs,
        isDefaultCandidate: false,
        paceMedianMs,
        paceSampleCount: paceInfo.sampleCount,
        etaMs,
        lastNetMs: lastRec ? lastRec.netMs : null,
        lastStatus: lastRec ? lastRec.status : ''
      })
      continue
    }

    const openRound = laneRuntime.nextRoundBySlot[i] || 1
    const lastRec = paceIndex
      ? paceIndex.getLastRecord(laneRuntime.setIndex, laneRuntime.laneNo, slotNo)
      : latestSwimmerNetMs(records, laneRuntime.setIndex, laneRuntime.laneNo, slotNo)
    const paceInfo = paceIndex
      ? paceIndex.getPaceInfo(laneRuntime.setIndex, laneRuntime.laneNo, slotNo)
      : computeSwimmerPaceInfoWithSets(records, config, {
        setIndex: laneRuntime.setIndex,
        laneNo: laneRuntime.laneNo,
        slotNo
      })
    const paceMedianMs = paceInfo.medianMs

    if (spec.repetitions !== null && openRound > spec.repetitions) {
      rows.push({
        attemptKey: '',
        laneNo: laneRuntime.laneNo,
        slotNo,
        athleteId: slot.athleteId,
        name: slot.name,
        teamId: slot.teamId,
        setIndex: laneRuntime.setIndex,
        setNo: spec.setNo,
        setId: spec.setId,
        openRound,
        periodMs: spec.periodMs,
        isCarryover: false,
        status: 'SET_DONE',
        startMs: null,
        effectiveStartMs: null,
        deadlineMs: null,
        departInMs: 0,
        liveNetMs: null,
        overtimeMs: 0,
        isCandidate: false,
        isOverdue: false,
        isNetOverdue: false,
        netOvertimeMs: 0,
        isDefaultCandidate: false,
        paceMedianMs,
        paceSampleCount: paceInfo.sampleCount,
        etaMs: null,
        lastNetMs: lastRec ? lastRec.netMs : null,
        lastStatus: lastRec ? lastRec.status : ''
      })
      continue
    }

    const attemptKey = makeAttemptKey(sessionId, spec.setId, laneRuntime.laneNo, slotNo, openRound)
    const startMs = plannedStartMs(laneRuntime.setAnchorMs, spec.periodMs, spec.staggerMs, openRound, slotNo)
    const deadlineMs = plannedDeadlineMs(laneRuntime.setAnchorMs, spec.periodMs, spec.staggerMs, openRound, slotNo)
    const effectiveStartMs = resolveEffectiveStartMs({
      records,
      paceIndex,
      setIndex: laneRuntime.setIndex,
      laneNo: laneRuntime.laneNo,
      slotNo,
      round: openRound,
      plannedStartMs: startMs,
      deadlineMs
    })

    if (activeMs < effectiveStartMs) {
      rows.push({
        attemptKey,
        laneNo: laneRuntime.laneNo,
        slotNo,
        athleteId: slot.athleteId,
        name: slot.name,
        teamId: slot.teamId,
        setIndex: laneRuntime.setIndex,
        setNo: spec.setNo,
        setId: spec.setId,
        openRound,
        periodMs: spec.periodMs,
        isCarryover: false,
        status: 'WAITING_DEPARTURE',
        startMs,
        effectiveStartMs,
        deadlineMs,
        departInMs: effectiveStartMs - activeMs,
        liveNetMs: null,
        overtimeMs: 0,
        isCandidate: false,
        isOverdue: false,
        isNetOverdue: false,
        netOvertimeMs: 0,
        isDefaultCandidate: false,
        paceMedianMs,
        paceSampleCount: paceInfo.sampleCount,
        etaMs: null,
        lastNetMs: lastRec ? lastRec.netMs : null,
        lastStatus: lastRec ? lastRec.status : ''
      })
    } else if (activeMs < deadlineMs) {
      const etaMs = paceMedianMs !== null ? effectiveStartMs + paceMedianMs : effectiveStartMs + Math.round(spec.periodMs * 0.8)
      const liveNetMs = activeMs - effectiveStartMs
      const isNetOverdue = liveNetMs > spec.periodMs
      const netOvertimeMs = Math.max(0, liveNetMs - spec.periodMs)
      rows.push({
        attemptKey,
        laneNo: laneRuntime.laneNo,
        slotNo,
        athleteId: slot.athleteId,
        name: slot.name,
        teamId: slot.teamId,
        setIndex: laneRuntime.setIndex,
        setNo: spec.setNo,
        setId: spec.setId,
        openRound,
        periodMs: spec.periodMs,
        isCarryover: false,
        status: 'SWIMMING',
        startMs,
        effectiveStartMs,
        deadlineMs,
        departInMs: 0,
        liveNetMs,
        overtimeMs: 0,
        isCandidate: true,
        isOverdue: false,
        isNetOverdue,
        netOvertimeMs,
        isDefaultCandidate: false,
        paceMedianMs,
        paceSampleCount: paceInfo.sampleCount,
        etaMs,
        lastNetMs: lastRec ? lastRec.netMs : null,
        lastStatus: lastRec ? lastRec.status : ''
      })
    } else {
      const etaMs = paceMedianMs !== null ? effectiveStartMs + paceMedianMs : deadlineMs
      const liveNetMs = activeMs - effectiveStartMs
      const isNetOverdue = liveNetMs > spec.periodMs
      const netOvertimeMs = Math.max(0, liveNetMs - spec.periodMs)
      rows.push({
        attemptKey,
        laneNo: laneRuntime.laneNo,
        slotNo,
        athleteId: slot.athleteId,
        name: slot.name,
        teamId: slot.teamId,
        setIndex: laneRuntime.setIndex,
        setNo: spec.setNo,
        setId: spec.setId,
        openRound,
        periodMs: spec.periodMs,
        isCarryover: false,
        status: 'OVERDUE',
        startMs,
        effectiveStartMs,
        deadlineMs,
        departInMs: 0,
        liveNetMs,
        overtimeMs: activeMs - deadlineMs,
        isCandidate: true,
        isOverdue: true,
        isNetOverdue,
        netOvertimeMs,
        isDefaultCandidate: false,
        paceMedianMs,
        paceSampleCount: paceInfo.sampleCount,
        etaMs,
        lastNetMs: lastRec ? lastRec.netMs : null,
        lastStatus: lastRec ? lastRec.status : ''
      })
    }
  }

  const candidates = rows.filter(row => row.isCandidate)
  const anySwimmingHistory = candidates.some(row => !row.isOverdue && row.paceMedianMs !== null)

  candidates.sort((a, b) => compareCandidates(a, b, { useEta: a.isOverdue || anySwimmingHistory }))
  if (candidates.length) candidates[0].isDefaultCandidate = true

  return {
    rows,
    candidates,
    defaultCandidate: candidates[0] || null
  }
}

function evaluatePoolCandidates(session, evalTimeMs) {
  const { state, records } = session
  const paceIndex = getSessionPaceIndex(session)
  const openAttempts = state.openAttempts || []
  const openIndex = getOpenAttemptIndex(state)
  const laneEvaluations = []
  const poolCandidates = []

  for (let i = 0; i < state.lanes.length; i++) {
    const laneRuntime = state.lanes[i]
    const ev = evaluateLaneSwimmers(laneRuntime, state.config, records, evalTimeMs, {
      openAttempts,
      openIndex,
      paceIndex,
      sessionId: state.id
    })
    laneEvaluations.push(ev)
    for (let j = 0; j < ev.candidates.length; j++) {
      const cand = ev.candidates[j]
      if (laneRuntime.lanePhase !== 'DONE' || cand.isCarryover) {
        poolCandidates.push(cand)
      }
    }
  }

  poolCandidates.sort((a, b) => compareCandidates(a, b, { useEta: true }))

  return {
    laneEvaluations,
    poolCandidates,
    poolDefaultCandidate: poolCandidates[0] || null
  }
}

function computeSwimmerSetStats(records, setIndex, laneNo, slotNo) {
  let validCount = 0
  let lateCount = 0
  let missedCount = 0
  let skippedCount = 0
  let unrecordedCount = 0
  let sum = 0
  let bestNetMs = null
  let worstNetMs = null

  for (let i = 0; i < records.length; i++) {
    const rec = records[i]
    if (!rec || rec.setIndex !== setIndex || rec.laneNo !== laneNo || rec.slotNo !== slotNo) continue
    if (rec.status === RECORD_STATUS.REVOKED) continue
    if (rec.status === RECORD_STATUS.COMPLETED || rec.status === RECORD_STATUS.LATE) {
      if (getPerformanceStatus(rec) === RECORD_STATUS.LATE) lateCount++
      if (Number.isSafeInteger(rec.netMs)) {
        validCount++
        sum += rec.netMs
        if (bestNetMs === null || rec.netMs < bestNetMs) bestNetMs = rec.netMs
        if (worstNetMs === null || rec.netMs > worstNetMs) worstNetMs = rec.netMs
      }
    } else if (rec.status === RECORD_STATUS.MISSED) {
      missedCount++
    } else if (rec.status === RECORD_STATUS.SKIPPED) {
      skippedCount++
    } else if (rec.status === RECORD_STATUS.UNRECORDED) {
      unrecordedCount++
    }
  }

  return {
    validCount,
    lateCount,
    missedCount,
    skippedCount,
    unrecordedCount,
    avgNetMs: validCount > 0 ? Math.round(sum / validCount) : null,
    bestNetMs,
    worstNetMs,
    spreadMs: validCount >= 2 ? worstNetMs - bestNetMs : validCount === 1 ? 0 : null
  }
}

function computeOverviewStats(records) {
  const counts = {
    completed: 0,
    late: 0,
    missed: 0,
    skipped: 0,
    unrecorded: 0,
    revoked: 0
  }
  for (let i = 0; i < records.length; i++) {
    const st = getPerformanceStatus(records[i])
    if (st === RECORD_STATUS.COMPLETED) counts.completed++
    else if (st === RECORD_STATUS.LATE) counts.late++
    else if (st === RECORD_STATUS.MISSED) counts.missed++
    else if (st === RECORD_STATUS.SKIPPED) counts.skipped++
    else if (st === RECORD_STATUS.UNRECORDED) counts.unrecorded++
    else if (st === RECORD_STATUS.REVOKED) counts.revoked++
  }
  return counts
}

module.exports = {
  RECORD_STATUS,
  VALID_RECORD_STATUSES,
  makeAttemptKey,
  parseAttemptKey,
  materializeOpenAttempt,
  normalizeOpenAttemptEntry,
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
  findPreviousLateSampleMs,
  resolveEffectiveStartMs,
  computeMedian,
  getSessionPaceIndex,
  computeSwimmerPaceMedian,
  computeSwimmerPaceInfoWithSets,
  evaluateLaneSwimmers,
  evaluatePoolCandidates,
  computeSwimmerSetStats,
  computeOverviewStats
}
