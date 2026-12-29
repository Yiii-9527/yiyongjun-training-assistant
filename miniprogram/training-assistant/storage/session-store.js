const TestSession = require('../core/test-session')

const PREFIX = 'yyj:training-assistant:v2:'
const TEST_PREFIX = 'yyj:training-assistant:test:v1:'
const LEGACY_PREFIX = 'yyj:training-assistant:v1:'
const RECORDS_PER_BLOCK = 24
const writers = new WeakMap()

function equalJSON(left, right) {
  if (left === right) return true
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right) && left.length === right.length &&
      left.every((value, i) => equalJSON(value, right[i]))
  }
  const keys = Object.keys(left).filter(key => left[key] !== undefined)
  const rightKeys = Object.keys(right).filter(key => right[key] !== undefined)
  return keys.length === rightKeys.length &&
    keys.every(key => Object.prototype.hasOwnProperty.call(right, key) && right[key] !== undefined && equalJSON(left[key], right[key]))
}

function retainsSnapshot(current, older) {
  const { state, records } = current
  if (!older?.state || !Array.isArray(older.records)) return false
  if (state.id !== older.state.id || state.revision < older.state.revision) return false
  if (state.revision === older.state.revision) return equalJSON(current, older)
  if (state.at < older.state.at || state.lastWall < older.state.lastWall ||
    (TestSession.terminal(older.state) && !TestSession.terminal(state))) return false
  const sameStart = ['owner', 'config', 'startedAt', 'startTimestamp', 'clockMode'].every(key =>
    equalJSON(state[key], older.state[key]))
  return sameStart && older.records.every((record, index) => {
    const latest = records[index]
    if (!latest) return false
    if (latest.amendments.length === record.amendments.length) return equalJSON(record, latest)
    return ['recordId', 'requestId', 'elapsedMs', 'createdAt', 'source'].every(key => record[key] === latest[key]) &&
      record.amendments.every((amendment, i) => equalJSON(amendment, latest.amendments[i])) &&
      (!record.submission || equalJSON(record.submission, latest.submission)) &&
      (!TestSession.needsConfirmation(record) || latest.archiveStatus !== 'unsubmitted') &&
      (record.archiveStatus !== 'submitted' || (latest.archiveStatus === 'submitted' &&
        latest.resultId === record.resultId && latest.isPersonalBest === record.isPersonalBest))
  })
}

function belongsTo(state, owner) {
  return state && state.owner && state.owner.account === owner.account && state.owner.scope === owner.scope
}

function readJSON(value) {
  return typeof value === 'string' && value ? JSON.parse(value) : null
}

function retiredTestSlot(doc, owner) {
  return doc?.kind === 'closed-test-slot' && belongsTo(doc, owner) &&
    Number.isSafeInteger(doc.sequence) && doc.sequence > 0 && Object.keys(doc).length === 3
}

function validSnapshot(snapshot, owner) {
  const state = snapshot && snapshot.state
  return belongsTo(state, owner) && typeof state.id === 'string' && !!state.id && state.config &&
    Number.isSafeInteger(snapshot.sequence) && snapshot.sequence > 0 &&
    Number.isSafeInteger(state.revision) && Number.isSafeInteger(state.at) &&
    Array.isArray(state.lanes) && Array.isArray(state.slots) &&
    state.slots.length > 0 && state.slots.length <= 60 &&
    Number.isSafeInteger(snapshot.blockCount) && snapshot.blockCount >= 0 &&
    snapshot.blockCount % RECORDS_PER_BLOCK === 0 &&
    Array.isArray(snapshot.tail) && snapshot.tail.length < RECORDS_PER_BLOCK
}

function verifiedSchedule(state) {
  const isTime = value => Number.isSafeInteger(value) && value >= 0
  const optionalTime = value => value === null || isTime(value)
  const phase = state.phase
  return state.config.mode === 'pace' && !Object.prototype.hasOwnProperty.call(state.config, 'cadence') &&
    isTime(state.planOffset) && state.planOffset <= state.at &&
    (phase === 'LIVE' ? state.frozenAt === null
      : ['PAUSED', 'INTERRUPTED', 'RECALLED', 'ENDED'].includes(phase) && isTime(state.frozenAt) &&
        state.frozenAt <= state.at - state.planOffset) &&
    state.lanes.length === state.config.lanes?.length && state.lanes.length > 0 &&
    state.lanes.every(lane => lane && optionalTime(lane.anchor) && optionalTime(lane.armedFor) &&
      (lane.anchor === null || (lane.armedFor === null && lane.anchor <= state.at - state.planOffset))) &&
    state.slots.every(slot => slot && state.lanes[slot.lane - 1] && isTime(slot.round) && slot.round > 0 &&
      (!slot.active || (state.lanes[slot.lane - 1].anchor !== null && typeof slot.active.id === 'string' &&
        isTime(slot.active.startedAt) && isTime(slot.active.planned) && isTime(slot.active.deadline))))
}

function blockPrefix(prefix, id) {
  return prefix + 'records:' + encodeURIComponent(id) + ':'
}

function validRecords(records, slots) {
  return records.every(record => record && slots.has(record.slotId) && typeof record.id === 'string' &&
    Number.isSafeInteger(record.round) && Number.isSafeInteger(record.revision) &&
    (record.status !== 'FINISHED' || (Number.isSafeInteger(record.elapsedMs) &&
      record.elapsedMs >= 0 && record.finishedAt - record.startedAt === record.elapsedMs)))
}

function readRecords(storage, prefix, snapshot) {
  const blocks = []
  const { id, slots } = snapshot.state
  const knownSlots = new Set(slots.map(slot => slot && slot.id))
  const recordsPrefix = blockPrefix(prefix, id)
  if (!validRecords(snapshot.tail, knownSlots)) throw new Error('成绩尾块损坏')
  for (let count = snapshot.blockCount; count > 0; count -= RECORDS_PER_BLOCK) {
    const block = readJSON(storage.getStorageSync(recordsPrefix + count))
    if (!block || block.id !== id || block.end !== count || !Array.isArray(block.records) ||
      block.records.length !== RECORDS_PER_BLOCK || !validRecords(block.records, knownSlots)) {
      throw new Error('成绩块读取失败')
    }
    blocks.push(block.records)
  }
  return blocks.reverse().flat().concat(snapshot.tail)
}

const paceFormat = {
  prefix: PREFIX, validSnapshot, verified: verifiedSchedule, terminal: state => state.phase === 'ENDED', readRecords, chunked: true,
  describe: state => ({ date: state.createdWall, distance: state.config.distance, rounds: state.config.rounds })
}

const testFormat = {
  prefix: TEST_PREFIX, verified: TestSession.validState, terminal: TestSession.terminal, chunked: false,
  validSnapshot(snapshot, owner) {
    return belongsTo(snapshot?.state, owner) && Number.isSafeInteger(snapshot.sequence) && snapshot.sequence > 0 &&
      snapshot.blockCount === 0 && Array.isArray(snapshot.tail) && TestSession.validState(snapshot.state) &&
      TestSession.validRecords(snapshot.tail, snapshot.state)
  },
  readRecords: (_storage, _prefix, snapshot) => snapshot.tail,
  describe: state => ({ date: state.startTimestamp, distance: state.config.distanceMeters, stroke: state.config.stroke })
}

function loadConfirmed(storage, keys, prefix, owner, format) {
  let unreadable = 0
  let ownerUnconfirmed = false
  const candidates = []
  keys.forEach((key, slot) => {
    try {
      const raw = storage.getStorageSync(key)
      if (!raw) return
      const snapshot = readJSON(raw)
      if (format === testFormat && retiredTestSlot(snapshot, owner)) {
        candidates.push({ slot, snapshot, retired: true })
        return
      }
      if ((snapshot?.state && !belongsTo(snapshot.state, owner)) ||
        (format === testFormat && snapshot?.kind === 'closed-test-slot' && !belongsTo(snapshot, owner))) {
        ownerUnconfirmed = true
        return
      }
      if (!format.validSnapshot(snapshot, owner)) throw new Error('快照损坏')
      candidates.push({ slot, snapshot })
    } catch (err) {
      unreadable++
    }
  })
  if (ownerUnconfirmed) return { review: true }
  candidates.sort((a, b) => b.snapshot.sequence - a.snapshot.sequence)
  for (const candidate of candidates) {
    if (candidate.retired) return unreadable ? { review: true } : candidate
    if (!format.verified(candidate.snapshot.state)) return { review: true }
    try {
      const records = format.readRecords(storage, prefix, candidate.snapshot)
      return { ...candidate, records, recoveredOlder: unreadable > 0 }
    } catch (err) {
      unreadable++
    }
  }
  if (unreadable) throw new Error('本机训练快照读取失败，记录已保留。')
  return null
}

function writeConfirmed(storage, key, data) {
  const value = JSON.stringify(data)
  storage.setStorageSync(key, value)
  if (storage.getStorageSync(key) !== value) throw new Error('本机存储读回校验失败')
  return value
}

function storageProblem(error) {
  if (/quota|exceed|full|limit|容量|空间/i.test(String(error && (error.errMsg || error.message)))) return 'capacity'
  return 'write'
}

function openStore(storage, owner, { mode } = {}) {
  if (!owner || typeof owner.account !== 'string' || !owner.account.trim() ||
    typeof owner.scope !== 'string' || !owner.scope.trim()) throw new Error('请先确认本机训练记录的账号和俱乐部。')
  if (mode !== undefined && mode !== 'swim-test') throw new Error('不支持的训练记录模式。')
  owner = { account: owner.account, scope: owner.scope }
  const format = mode === 'swim-test' ? testFormat : paceFormat
  const prefix = format.prefix + encodeURIComponent(owner.account) + ':' + encodeURIComponent(owner.scope) + ':'
  const keys = [prefix + 'a', prefix + 'b']
  const archives = prefix + 'archive:'
  const archiveKey = id => archives + encodeURIComponent(id)

  let scopes = writers.get(storage)
  if (!scopes) {
    scopes = new Map()
    writers.set(storage, scopes)
  }
  const previous = scopes.get(prefix)
  if (previous && previous.open) throw new Error('这家俱乐部的训练记录已在另一个页面打开。')
  const confirmed = loadConfirmed(storage, keys, prefix, owner, format)
  const review = !!confirmed?.review
  const legacyReview = storage.getStorageInfoSync().keys.some(key =>
    key === LEGACY_PREFIX + 'a' || key === LEGACY_PREFIX + 'b' || key.startsWith(LEGACY_PREFIX + 'archive:'))
  let latest = review ? null : confirmed
  let unconfirmed = null
  let unconfirmedClose = null
  let session = latest?.snapshot.state ? {
    state: JSON.parse(JSON.stringify(latest.snapshot.state)),
    records: format === testFormat ? JSON.parse(JSON.stringify(latest.records)) : latest.records
  } : null
  const writer = { open: true, pending: !review && previous && previous.pending }
  if (writer.pending) session = writer.pending
  scopes.set(prefix, writer)

  function inspectArchive(id, present) {
    const key = archiveKey(id)
    try {
      const known = present || new Set(storage.getStorageInfoSync().keys)
      const raw = storage.getStorageSync(key)
      if (!known.has(key) && (raw === '' || raw == null)) return { status: 'missing', doc: null }
      if (!known.has(key) || typeof raw !== 'string' || !raw.length) return { status: 'read-error', error: 'write' }
      const doc = readJSON(raw)
      if (!belongsTo(doc?.state, owner)) return { status: 'ownership', error: 'write' }
      if (!format.validSnapshot(doc, owner) || doc.state.id !== id || !format.terminal(doc.state)) {
        return { status: 'conflict', error: 'write' }
      }
      return { status: 'ok', doc }
    } catch (err) {
      return { status: 'read-error', error: err instanceof SyntaxError ? 'write' : storageProblem(err) }
    }
  }

  function canWriteArchive(current, checked, retrySnapshot) {
    if (checked.status === 'missing') return { allowed: true, matched: false }
    if (checked.status !== 'ok') return { allowed: false, matched: false, status: checked.status, error: checked.error }
    const saved = checked.doc
    if (format !== testFormat) {
      if (saved.state.revision > current.state.revision) return { allowed: false, matched: false, status: 'conflict', error: 'write' }
      if (saved.state.revision === current.state.revision) return { allowed: true, matched: true }
      return { allowed: true, matched: false }
    }
    const savedData = { state: saved.state, records: saved.tail }
    const currentData = { state: current.state, records: current.records }
    if (equalJSON(savedData, currentData)) return { allowed: true, matched: true }
    if (retainsSnapshot(currentData, savedData) || (retrySnapshot && equalJSON(retrySnapshot, savedData))) {
      return { allowed: true, matched: false }
    }
    return { allowed: false, matched: false, status: 'conflict', error: 'write' }
  }

  function readColdSlots(present) {
    try {
      const known = present || new Set(storage.getStorageInfoSync().keys)
      const slots = [null, null]
      let firstIssue = null
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i]
        try {
          const raw = storage.getStorageSync(key)
          if (!known.has(key) && (raw === '' || raw == null)) continue
          if (!known.has(key) || typeof raw !== 'string' || !raw.length) {
            firstIssue = firstIssue || { slot: i, status: 'read-error', error: 'write' }
            continue
          }
          const doc = readJSON(raw)
          if (format === testFormat && retiredTestSlot(doc, owner)) {
            slots[i] = doc
            continue
          }
          if ((doc?.state && !belongsTo(doc.state, owner)) ||
            (format === testFormat && doc?.kind === 'closed-test-slot' && !belongsTo(doc, owner))) {
            return { ok: false, status: 'ownership', error: 'write', slot: i, present: known, slots }
          }
          if (!format.validSnapshot(doc, owner) || !format.verified(doc.state)) {
            firstIssue = firstIssue || { slot: i, status: 'conflict', error: 'write' }
            continue
          }
          if (format.chunked) format.readRecords(storage, prefix, doc)
          slots[i] = doc
        } catch (err) {
          firstIssue = firstIssue || {
            slot: i, status: 'read-error', error: err instanceof SyntaxError ? 'write' : storageProblem(err)
          }
        }
      }
      if (firstIssue) return { ok: false, ...firstIssue, present: known, slots }
      if (slots[0] && slots[1] && slots[0].sequence === slots[1].sequence) {
        return { ok: false, status: 'conflict', error: 'write', present: known, slots }
      }
      return { ok: true, present: known, slots }
    } catch (err) {
      return { ok: false, status: 'read-error', error: storageProblem(err), slots: [null, null] }
    }
  }

  function isProtectedClosedSlot(slot, present) {
    const prior = inspectArchive(slot.state.id, present)
    if (prior.status !== 'ok') {
      return { ok: false, status: prior.status === 'missing' ? 'conflict' : prior.status, error: prior.error || 'write' }
    }
    const saved = prior.doc
    if (saved.state.closed !== true ||
      !retainsSnapshot({ state: saved.state, records: saved.tail }, { state: slot.state, records: slot.tail }) ||
      archiveConflict(saved, [slot])) {
      return { ok: false, status: 'conflict', error: 'write' }
    }
    for (const record of slot.tail) {
      if (!TestSession.needsConfirmation(record)) continue
      const savedRecord = saved.tail[record.arrivalOrder - 1]
      const expectedPayload = record.submission || TestSession.resultRequest({ state: slot.state, records: slot.tail }, record)
      if (!savedRecord || savedRecord.recordId !== record.recordId ||
        (!TestSession.needsConfirmation(savedRecord) && savedRecord.archiveStatus !== 'submitted') ||
        (expectedPayload && (!savedRecord.submission || !equalJSON(savedRecord.submission, expectedPayload)))) {
        return { ok: false, status: 'conflict', error: 'write' }
      }
    }
    return { ok: true }
  }

  function syncUnconfirmed() {
    if (!unconfirmed || !writer.open || review || !session) return { ok: true }
    const expected = unconfirmed.snapshot
    if (!belongsTo(expected.state, owner) || expected.state.id !== session.state.id) {
      return { ok: false, error: 'write' }
    }
    const cold = readColdSlots()
    if (!cold.ok) {
      if (format !== testFormat && unconfirmed.torn && cold.status === 'read-error' &&
        cold.present?.has(keys[unconfirmed.slot]) && cold.slot === unconfirmed.slot &&
        latest?.slot !== unconfirmed.slot && cold.slots[1 - unconfirmed.slot]) {
        try {
          if (storage.getStorageSync(keys[unconfirmed.slot]) === unconfirmed.torn) return { ok: true }
        } catch (err) {
          return { ok: false, error: storageProblem(err) }
        }
      }
      return { ok: false, error: cold.error || 'write' }
    }
    const targetDoc = cold.slots[unconfirmed.slot]
    const otherDoc = cold.slots[1 - unconfirmed.slot]
    const validPreWriteSlot = doc => {
      if (!doc || (format === testFormat && retiredTestSlot(doc, owner))) return true
      if (doc.state.id === expected.state.id) {
        return format === testFormat
          ? retainsSnapshot(session, { state: doc.state, records: doc.tail })
          : session.state.revision >= doc.state.revision
      }
      return format !== testFormat || isProtectedClosedSlot(doc, cold.present).ok
    }
    if (!targetDoc || targetDoc.sequence < expected.sequence) {
      if (!validPreWriteSlot(targetDoc) || !validPreWriteSlot(otherDoc)) return { ok: false, error: 'write' }
      unconfirmed = null
      return { ok: true }
    }
    const sameContent = targetDoc.state?.id === expected.state.id &&
      targetDoc.sequence === expected.sequence &&
      targetDoc.blockCount === expected.blockCount &&
      equalJSON(targetDoc, expected)
    const retainedBySession = format === testFormat
      ? retainsSnapshot(session, { state: targetDoc.state, records: targetDoc.tail })
      : session.state.revision >= targetDoc.state.revision
    if (!sameContent || !retainedBySession) return { ok: false, error: 'write' }
    if (otherDoc && !retiredTestSlot(otherDoc, owner)) {
      if (otherDoc.sequence >= targetDoc.sequence) return { ok: false, error: 'write' }
      if (otherDoc.state.id === targetDoc.state.id) {
        const retained = format === testFormat
          ? retainsSnapshot({ state: targetDoc.state, records: targetDoc.tail }, { state: otherDoc.state, records: otherDoc.tail })
          : targetDoc.state.revision >= otherDoc.state.revision
        if (!retained) return { ok: false, error: 'write' }
      } else if (format === testFormat) {
        if (!isProtectedClosedSlot(otherDoc, cold.present).ok) return { ok: false, error: 'write' }
      }
    }
    if (format === testFormat && TestSession.terminal(targetDoc.state)) {
      const archGate = canWriteArchive(session, inspectArchive(targetDoc.state.id, cold.present))
      if (!archGate.allowed && archGate.status !== 'missing') return { ok: false, error: archGate.error || 'write' }
    }
    latest = { slot: unconfirmed.slot, snapshot: targetDoc }
    unconfirmed = null
    const sessionMatchesTarget = format === testFormat
      ? equalJSON(session.state, targetDoc.state) && equalJSON(session.records, targetDoc.tail)
      : session.state.revision === targetDoc.state.revision
    if (sessionMatchesTarget) writer.pending = null
    return { ok: true }
  }

  function isArchived(current, knownArchive) {
    if (!writer.open || !current || !belongsTo(current.state, owner) || !format.terminal(current.state)) return false
    try {
      let saved = knownArchive
      if (!saved) {
        const key = archiveKey(current.state.id)
        const present = new Set(storage.getStorageInfoSync().keys)
        const raw = storage.getStorageSync(key)
        if (!present.has(key) || typeof raw !== 'string' || !raw.length) return false
        saved = readJSON(raw)
      }
      return format.validSnapshot(saved, owner) && saved.state.id === current.state.id && saved.state.revision === current.state.revision &&
        (format !== testFormat || (equalJSON(saved.state, current.state) && equalJSON(saved.tail, current.records)))
    } catch (err) {
      return false
    }
  }

  function save(current) {
    if (!writer.open || current !== session || !belongsTo(current?.state, owner) || !format.verified(current.state) ||
      (format === testFormat && !TestSession.validRecords(current.records, current.state))) return { ok: false, error: 'writer' }
    if (unconfirmed) {
      const synced = syncUnconfirmed()
      if (!synced.ok) {
        writer.pending = current
        return { ok: false, error: synced.error || 'write' }
      }
    }
    const { state, records } = current
    const previousSnapshot = latest && latest.snapshot
    const sameSession = previousSnapshot?.state?.id === state.id
    if (sameSession && state.revision < previousSnapshot.state.revision) return { ok: false, error: 'writer' }
    if (sameSession && state.revision === previousSnapshot.state.revision) {
      if (format === testFormat && (!equalJSON(previousSnapshot.state, state) || !equalJSON(previousSnapshot.tail, records))) {
        return { ok: false, error: 'writer' }
      }
      writer.pending = null
      return { ok: true }
    }
    let blockCount = sameSession ? previousSnapshot.blockCount : 0
    const slot = latest ? 1 - latest.slot : 0
    try {
      while (format.chunked && records.length - blockCount >= RECORDS_PER_BLOCK) {
        const end = blockCount + RECORDS_PER_BLOCK
        writeConfirmed(storage, blockPrefix(prefix, state.id) + end, {
          id: state.id, end, records: records.slice(blockCount, end)
        })
        blockCount = end
      }
      const snapshot = {
        sequence: previousSnapshot ? previousSnapshot.sequence + 1 : 1,
        state, blockCount, tail: records.slice(blockCount)
      }
      const value = JSON.stringify(snapshot)
      unconfirmed = { slot, snapshot: JSON.parse(value) }
      storage.setStorageSync(keys[slot], value)
      const readBack = storage.getStorageSync(keys[slot])
      if (readBack !== value) {
        if (format !== testFormat && typeof readBack === 'string' && readBack.length > 1 && value.startsWith(readBack)) {
          unconfirmed.torn = readBack
        }
        throw new Error('本机存储读回校验失败')
      }
      latest = unconfirmed
      unconfirmed = null
      writer.pending = null
      return { ok: true }
    } catch (err) {
      writer.pending = current
      return { ok: false, error: storageProblem(err) }
    }
  }

  function begin(current) {
    if (!writer.open || review || !belongsTo(current?.state, owner) || !format.verified(current.state) ||
      (session && (!isArchived(session) || (format === testFormat && session.state.closed !== true)))) return { ok: false, error: 'writer' }
    session = current
    unconfirmedClose = null
    return save(current)
  }

  function archive(current, retrySnapshot) {
    if (!writer.open || current !== session || !belongsTo(current?.state, owner) || !format.terminal(current.state) ||
      latest?.snapshot.state?.id !== current.state.id || latest.snapshot.state.revision !== current.state.revision) {
      return { ok: false, error: 'writer' }
    }
    const checked = inspectArchive(current.state.id)
    const gate = canWriteArchive(current, checked, retrySnapshot)
    if (!gate.allowed) return { ok: false, error: gate.error || 'write' }
    if (gate.matched) return { ok: true }
    try {
      writeConfirmed(storage, archiveKey(current.state.id), latest.snapshot)
      return { ok: true }
    } catch (err) {
      return { ok: false, error: storageProblem(err) }
    }
  }

  function inspectCold(target, retrySnapshot) {
    if (!writer.open || review || !belongsTo(target?.state, owner) || !format.verified(target.state) ||
      (format === testFormat && !TestSession.validRecords(target.records, target.state))) {
      return { ok: false, status: review ? 'ownership' : 'conflict', error: 'write' }
    }
    const cold = readColdSlots()
    if (!cold.ok) return { ok: false, status: cold.status, error: cold.error || 'write' }

    let archivedDoc = null
    let archiveMatches = true
    if (format === testFormat && TestSession.terminal(target.state)) {
      const archCheck = inspectArchive(target.state.id, cold.present)
      const archGate = canWriteArchive(target, archCheck, retrySnapshot)
      if (!archGate.allowed) return { ok: false, status: archGate.status, error: archGate.error || 'write' }
      archivedDoc = archCheck.status === 'ok' ? archCheck.doc : null
      archiveMatches = archGate.matched
    }

    const currentSlots = cold.slots.filter(slot => slot?.state?.id === target.state.id).sort((a, b) => b.sequence - a.sequence)
    if (currentSlots.length === 2 &&
      !retainsSnapshot({ state: currentSlots[0].state, records: currentSlots[0].tail },
        { state: currentSlots[1].state, records: currentSlots[1].tail })) {
      return { ok: false, status: 'conflict', error: 'write' }
    }
    const currentSequence = Math.max(archivedDoc?.sequence || 0, ...currentSlots.map(slot => slot.sequence))
    const retainsTarget = saved => retainsSnapshot(target, saved) || (retrySnapshot && equalJSON(retrySnapshot, saved))
    for (const slot of cold.slots) {
      if (!slot || (format === testFormat && retiredTestSlot(slot, owner))) continue
      if (slot.state.id === target.state.id) {
        if (!retainsTarget({ state: slot.state, records: slot.tail })) return { ok: false, status: 'conflict', error: 'write' }
      } else {
        if (currentSequence > 0 && slot.sequence >= currentSequence) return { ok: false, status: 'conflict', error: 'write' }
        const protectedSlot = isProtectedClosedSlot(slot, cold.present)
        if (!protectedSlot.ok) return { ok: false, status: protectedSlot.status, error: protectedSlot.error || 'write' }
      }
    }

    const entries = [0, 1].filter(i => cold.slots[i] !== null)
    const maxSlot = entries.length === 0 ? -1 : entries.length === 1 ? entries[0]
      : (cold.slots[0].sequence > cold.slots[1].sequence ? 0 : 1)
    const maxDoc = maxSlot >= 0 ? cold.slots[maxSlot] : null
    let rotateFromSlot = -1
    if (entries.length === 1) {
      rotateFromSlot = entries[0]
    } else if (entries.length === 2) {
      const writeSlot = retiredTestSlot(cold.slots[0], owner) && !retiredTestSlot(cold.slots[1], owner) ? 0
        : retiredTestSlot(cold.slots[1], owner) && !retiredTestSlot(cold.slots[0], owner) ? 1
        : 1 - maxSlot
      rotateFromSlot = 1 - writeSlot
    }
    const slotMatches = maxDoc !== null && maxDoc.state?.id === target.state.id &&
      equalJSON(maxDoc.state, target.state) && equalJSON(maxDoc.tail, target.records)
    return {
      ok: true,
      status: slotMatches && archiveMatches ? 'matched' : 'safe-mismatch',
      slotMatches,
      archiveMatches,
      archive: archivedDoc ? { state: archivedDoc.state, records: archivedDoc.tail } : undefined,
      latestAlign: rotateFromSlot >= 0 ? { slot: rotateFromSlot, snapshot: maxDoc } : null,
      maxSlot,
      maxDoc
    }
  }

  function confirm(current, { close = false } = {}) {
    if (!writer.open || current !== session || format !== testFormat) return { ok: false, error: 'writer' }
    const snap = () => JSON.parse(JSON.stringify(current))
    const previousClose = unconfirmedClose
    const currentSnap = snap()
    const retryClose = previousClose?.session === current && equalJSON(previousClose.snapshot, {
      state: { ...currentSnap.state, closed: true },
      records: currentSnap.records
    }) ? previousClose.snapshot : null
    const closing = close && current.state.closed !== true
    const before = close && retryClose ? inspectCold(retryClose) : inspectCold(currentSnap, retryClose)
    if (!before.ok) return { ok: false, error: before.error || 'write' }

    const wasClosed = current.state.closed
    if (closing) {
      current.state.closed = true
      if (!retryClose) current.state.revision++
    }

    const failClose = err => {
      if (closing) {
        unconfirmedClose = { session: current, snapshot: snap() }
        if (wasClosed === undefined) delete current.state.closed
        else current.state.closed = wasClosed
      }
      return { ok: false, error: err || 'write' }
    }

    if (before.status === 'matched' && (!closing || retryClose)) {
      latest = before.latestAlign
      if (unconfirmed && before.maxDoc &&
        (before.maxDoc.sequence > unconfirmed.snapshot.sequence ||
          (before.maxSlot === unconfirmed.slot && before.maxDoc.sequence === unconfirmed.snapshot.sequence))) {
        unconfirmed = null
      }
      writer.pending = null
      unconfirmedClose = null
      return { ok: true, archive: before.archive }
    }

    latest = before.latestAlign
    const needsSlotWrite = closing ? !(retryClose && before.slotMatches) : !before.slotMatches
    let result = { ok: true }
    let verified = before
    if (needsSlotWrite) {
      if (latest?.snapshot.state?.id === current.state.id && current.state.revision <= latest.snapshot.state.revision) {
        current.state.revision++
      }
      unconfirmed = null
      result = save(current)
      if (!result.ok) return failClose(result.error)
      verified = inspectCold(snap(), retryClose)
      if (!verified.ok || !verified.slotMatches) return failClose(verified.error)
    } else if (unconfirmed && before.maxDoc &&
      (before.maxDoc.sequence > unconfirmed.snapshot.sequence ||
        (before.maxSlot === unconfirmed.slot && before.maxDoc.sequence === unconfirmed.snapshot.sequence))) {
      unconfirmed = null
    }
    if (!verified.archiveMatches) {
      if (latest && before.maxDoc && latest.snapshot.state?.id !== current.state.id) return failClose('write')
      result = archive(current, retryClose)
      if (!result.ok) return failClose(result.error)
      verified = inspectCold(snap(), retryClose)
      if (!verified.ok || !verified.slotMatches || !verified.archiveMatches) return failClose(verified.error)
    }
    latest = verified.latestAlign
    unconfirmed = null
    writer.pending = null
    unconfirmedClose = null
    return { ok: true, archive: verified.archive }
  }

  function testSlots(knownKeys) {
    try {
      const present = new Set(knownKeys || storage.getStorageInfoSync().keys)
      const slots = keys.map(key => {
        const raw = storage.getStorageSync(key)
        if (!present.has(key) && (raw === '' || raw == null)) return null
        const doc = readJSON(raw)
        if (!present.has(key) || !(retiredTestSlot(doc, owner) || testFormat.validSnapshot(doc, owner))) {
          throw new Error('恢复快照待核验')
        }
        return doc
      })
      return slots[0] && slots[0].sequence === slots[1]?.sequence ? null : slots
    } catch (err) { return null }
  }

  function testArchive(id) {
    if (typeof id !== 'string' || !id) return null
    const doc = readJSON(storage.getStorageSync(archiveKey(id)))
    return testFormat.validSnapshot(doc, owner) && doc.state.id === id && testFormat.terminal(doc.state) ? doc : null
  }

  function archiveConflict(doc, slots) {
    for (const slot of slots) {
      if (slot?.state?.id !== doc.state.id) continue
      if (slot.state.revision > doc.state.revision || (slot.state.revision === doc.state.revision &&
        (!equalJSON(slot.state, doc.state) || !equalJSON(slot.tail, doc.tail)))) {
        return '历史与恢复快照尚未核对。'
      }
      for (const record of slot.tail) {
        const receipt = doc.tail[record.arrivalOrder - 1]
        if (receipt?.recordId !== record.recordId || receipt.elapsedMs !== record.elapsedMs || receipt.createdAt !== record.createdAt) {
          return '历史与原始计时记录不一致。'
        }
        if ((record.submission && !equalJSON(receipt.submission, record.submission)) ||
          (TestSession.needsConfirmation(record) && receipt.archiveStatus === 'unsubmitted') ||
          (record.archiveStatus === 'submitted' && (receipt.archiveStatus !== 'submitted' || receipt.resultId !== record.resultId))) {
          return '恢复快照中仍有未确认入档。'
        }
      }
      if (slot.state.revision < doc.state.revision &&
        !retainsSnapshot({ state: doc.state, records: doc.tail }, { state: slot.state, records: slot.tail })) {
        return '历史与恢复快照尚未核对。'
      }
    }
    return ''
  }

  function deletionReason(doc, slots) {
    if (!slots || review || writer.pending) return '恢复快照待核验，请先确认本机保存。'
    if (doc.state.closed !== true || (session?.state.id === doc.state.id && !isArchived(session, doc))) return '本组尚未安全关闭。'
    if (doc.tail.some(TestSession.needsConfirmation)) return '有待确认或失败的入档，请回原组处理。'
    return archiveConflict(doc, slots)
  }

  function listArchives() {
    if (!writer.open) return []
    const knownKeys = storage.getStorageInfoSync().keys
    if (format === testFormat) {
      const slots = testSlots(knownKeys)
      return knownKeys.filter(key => key.startsWith(archives)).map(key => {
        try {
          const id = decodeURIComponent(key.slice(archives.length))
          const doc = key === archiveKey(id) && testArchive(id)
          if (!doc) return null
          const deleteReason = deletionReason(doc, slots)
          return { id, ...format.describe(doc.state), count: doc.tail.length, deleteReason, protectedArchive: !!deleteReason }
        } catch (err) { return null }
      }).filter(Boolean).sort((a, b) => a.date - b.date)
    }
    const referenced = new Set([session?.state.id])
    keys.forEach(key => {
      try {
        const result = readJSON(storage.getStorageSync(key))
        if (format.validSnapshot(result, owner)) referenced.add(result.state.id)
      } catch (err) {
        // The active writer also protects the current session when one slot is unreadable.
      }
    })
    return knownKeys.filter(key => key.startsWith(archives)).map(key => {
      try {
        const doc = readJSON(storage.getStorageSync(key))
        if (!format.validSnapshot(doc, owner) || !format.terminal(doc.state) || key !== archiveKey(doc.state.id)) return null
        const state = doc.state
        const protectedArchive = referenced.has(state.id)
        return protectedArchive ? null : { id: state.id, ...format.describe(state) }
      } catch (err) {
        return null
      }
    }).filter(Boolean).sort((a, b) => a.date - b.date)
  }

  function removeArchive(id, expectedOwner = owner) {
    if (!writer.open || !belongsTo({ owner }, expectedOwner || {})) return false
    if (format === testFormat) {
      const doc = testArchive(id)
      const slots = testSlots()
      if (!doc || deletionReason(doc, slots)) return false
      // The confirmed archive stays intact until both recovery slots are read back.
      // Preserve each slot's sequence and the newest snapshot of any other group.
      const references = [0, 1].filter(i => slots[i]?.state?.id === id)
        .sort((a, b) => slots[a].sequence - slots[b].sequence)
      for (const i of references) {
        const other = slots[1 - i]
        const sequence = slots[i].sequence
        const replacement = other?.state && other.state.id !== id && other.sequence > sequence
          ? { ...other, sequence } : { kind: 'closed-test-slot', owner, sequence }
        writeConfirmed(storage, keys[i], replacement)
        if (latest?.slot === i) latest = { slot: i, snapshot: replacement }
      }
      const checked = testSlots()
      if (!checked || checked.some(slot => slot?.state?.id === id)) return false
      if (session?.state.id === id) session = null
    } else {
      if (!listArchives().some(item => item.id === id)) return false
      const recordsPrefix = blockPrefix(prefix, id)
      const blocks = storage.getStorageInfoSync().keys.filter(key => key.startsWith(recordsPrefix))
      blocks.forEach(key => storage.removeStorageSync(key))
    }
    storage.removeStorageSync(archiveKey(id))
    if (format !== testFormat) return true
    const raw = storage.getStorageSync(archiveKey(id))
    return (raw === '' || raw == null) && !storage.getStorageInfoSync().keys.includes(archiveKey(id))
  }

  function readArchive(id) {
    if (!writer.open || format !== testFormat || typeof id !== 'string') return null
    const snapshot = testArchive(id)
    return snapshot ? { state: snapshot.state, records: snapshot.tail } : null
  }

  function reopenArchive(id) {
    if (!writer.open || format !== testFormat || review || writer.pending ||
      (session && (!session.state.closed || !isArchived(session)))) return null
    const knownKeys = storage.getStorageInfoSync().keys
    if (!knownKeys.includes(archiveKey(id))) return null
    const doc = testArchive(id)
    const slots = testSlots(knownKeys)
    if (!doc?.state.closed || !slots || archiveConflict(doc, slots) || !doc.tail.some(TestSession.needsConfirmation)) return null
    const current = { state: doc.state, records: doc.tail }
    const previousSession = session
    const previousLatest = latest
    const previousUnconfirmed = unconfirmed
    const populated = [0, 1].filter(i => slots[i] !== null)
    if (populated.length) {
      const topSlot = populated.reduce((best, i) => (slots[i].sequence > slots[best].sequence ? i : best), populated[0])
      latest = { slot: topSlot, snapshot: slots[topSlot] }
    }
    current.state.closed = false
    current.state.revision++
    if (begin(current).ok) return current
    session = previousSession
    latest = previousLatest
    unconfirmed = previousUnconfirmed
    writer.pending = null
    return null
  }

  function readPreferences() {
    if (!writer.open || format !== testFormat) return null
    return readJSON(storage.getStorageSync(prefix + 'preferences'))
  }

  function savePreferences(preferences) {
    if (!writer.open || format !== testFormat) return { ok: false, error: 'writer' }
    try {
      writeConfirmed(storage, prefix + 'preferences', preferences)
      return { ok: true }
    } catch (err) {
      return { ok: false, error: storageProblem(err) }
    }
  }

  return {
    get session() { return session }, review, legacyReview, recoveredOlder: !!confirmed?.recoveredOlder,
    save, begin, archive, confirm, isArchived, listArchives, removeArchive, readArchive, reopenArchive, readPreferences, savePreferences,
    close() {
      writer.open = false
      if (!writer.pending && scopes.get(prefix) === writer) scopes.delete(prefix)
    }
  }
}

module.exports = { openStore, equalJSON }
