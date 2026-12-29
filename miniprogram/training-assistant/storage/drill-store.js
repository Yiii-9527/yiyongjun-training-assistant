const { normalizeDrillConfig, validateDrillConfig, resolveLaneSetSpec, toPreferencesPayload } = require('../core/drill-config')
const { createDrillRecord, VALID_RECORD_STATUSES } = require('../core/drill-records')

const VALID_PHASES = new Set(['IDLE', 'PREPARING', 'RUNNING', 'RESTING', 'PAUSED', 'FINISHED'])
const VALID_LANE_PHASES = new Set(['ACTIVE', 'RESTING', 'DONE'])
const VALID_STATUS_SET = new Set(VALID_RECORD_STATUSES)

const DRILL_PREFIXES = Object.freeze({
  'send-off': 'yyj:training-assistant:send-off:v1:',
  interval: 'yyj:training-assistant:interval:v1:'
})

const RECORDS_PER_BLOCK = 128
const TAIL_MUTABLE_BUFFER = 24
const MAX_HISTORY_COUNT = 10
const SOFT_BUDGET_BYTES = 2 * 1024 * 1024

const FORBIDDEN_KEYS = new Set([
  'openid',
  '_openid',
  'ownerOpenid',
  'unionid',
  'phone',
  'mobile',
  'avatarUrl',
  'token',
  'sessionKey',
  'user',
  'member'
])

const writers = new WeakMap()

function normalizeOwner(owner) {
  const account = typeof owner?.account === 'string' ? owner.account.trim() : ''
  const scope = typeof owner?.scope === 'string'
    ? owner.scope.trim()
    : (typeof owner?.clubId === 'string' ? owner.clubId.trim() : '')
  if (!account || !scope) return null
  return { account, scope }
}

function buildScopePrefix(owner, mode = 'send-off') {
  const base = DRILL_PREFIXES[mode]
  if (!base) throw new Error('不支持的训练模式存储前缀。')
  const normalized = normalizeOwner(owner)
  if (!normalized) throw new Error('请先确认本机训练记录的账号和俱乐部。')
  return base + encodeURIComponent(normalized.account) + ':' + encodeURIComponent(normalized.scope) + ':'
}

function hasForbiddenKey(value) {
  if (!value || typeof value !== 'object') return false
  if (Array.isArray(value)) return value.some(hasForbiddenKey)
  const keys = Object.keys(value)
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]
    if (FORBIDDEN_KEYS.has(key)) return true
    if (hasForbiddenKey(value[key])) return true
  }
  return false
}

function estimateUtf8Bytes(str) {
  if (typeof str !== 'string') return 0
  let bytes = 0
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i)
    if (code <= 0x7f) bytes += 1
    else if (code <= 0x7ff) bytes += 2
    else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4
      i++
    } else bytes += 3
  }
  return bytes
}

function readJSON(raw) {
  if (typeof raw !== 'string' || !raw) return null
  return JSON.parse(raw)
}

function storageErrorType(err) {
  const msg = String(err && (err.errMsg || err.message || ''))
  if (/quota|exceed|full|limit|空间|容量/i.test(msg)) return 'capacity'
  return 'write'
}

function belongsToOwner(docOwner, owner) {
  return !!docOwner && docOwner.account === owner.account && docOwner.scope === owner.scope
}

function ownersEqual(a, b) {
  if (!a && !b) return true
  if (!a || !b) return false
  return a.account === b.account && a.scope === b.scope
}

function computeContentHash(str) {
  let h1 = 0x811c9dc5
  let h2 = 0x01000193
  const s = typeof str === 'string' ? str : ''
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    h1 ^= c
    h1 = Math.imul(h1, 0x01000193)
    h2 ^= (c + (i & 0xff))
    h2 = Math.imul(h2, 0x85ebca6b)
  }
  return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0')
}

function recordsEqual(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
  for (let i = 0; i < left.length; i++) {
    if (JSON.stringify(left[i]) !== JSON.stringify(right[i])) return false
  }
  return true
}

function isValidRecordShape(r) {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return false
  if (typeof r.id !== 'string' || !r.id) return false
  if (!Number.isSafeInteger(r.seq) || r.seq < 0) return false
  if (!Number.isSafeInteger(r.setIndex) || r.setIndex < 0) return false
  if (!Number.isSafeInteger(r.setNo) || r.setNo < 1) return false
  if (!Number.isSafeInteger(r.laneNo) || r.laneNo < 1) return false
  if (!Number.isSafeInteger(r.slotNo) || r.slotNo < 1) return false
  if (!Number.isSafeInteger(r.round) || r.round < 1) return false
  if (!Number.isSafeInteger(r.periodMs) || r.periodMs < 0) return false
  if (!Number.isSafeInteger(r.plannedStartMs) || r.plannedStartMs < 0) return false
  if (r.sampleMs !== null && (!Number.isSafeInteger(r.sampleMs) || r.sampleMs < 0)) return false
  if (r.netMs !== null && !Number.isSafeInteger(r.netMs)) return false
  if (!Number.isSafeInteger(r.overtimeMs) || r.overtimeMs < 0) return false
  if (!VALID_STATUS_SET.has(r.status)) return false
  if (typeof r.athleteName !== 'string') return false
  return true
}

function computeBlockRecordsHash(blockRecords) {
  return computeContentHash(JSON.stringify(blockRecords))
}

function computeStateHash(cleanState) {
  return computeContentHash(JSON.stringify(cleanState))
}

function computeRecordsHash(projectedRecords) {
  return computeContentHash(JSON.stringify(projectedRecords))
}

function isValidHashHex(value) {
  return typeof value === 'string' && /^[0-9a-f]{16}$/i.test(value)
}

function isValidOpenAttemptRange(entry, config) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false
  if (!Number.isSafeInteger(entry.setIndex) || entry.setIndex < 0 || entry.setIndex >= config.sets.length) return false
  if (!Number.isSafeInteger(entry.laneNo) || entry.laneNo < 1 || entry.laneNo > config.lanes.length) return false
  const lane = config.lanes[entry.laneNo - 1]
  if (!lane || !Number.isSafeInteger(entry.slotNo) || entry.slotNo < 1 || entry.slotNo > lane.swimmerCount) return false
  if (!Number.isSafeInteger(entry.anchorMs) || entry.anchorMs < 0) return false
  if (!Number.isSafeInteger(entry.fromRound) || entry.fromRound < 1) return false
  if (!Number.isSafeInteger(entry.toRound) || entry.toRound < entry.fromRound) return false
  const spec = resolveLaneSetSpec(config, entry.setIndex, entry.laneNo)
  if (!spec) return false
  if (spec.repetitions !== null && entry.toRound > spec.repetitions) return false
  return true
}

function projectOpenAttemptRange(entry) {
  if (!entry || typeof entry !== 'object') return null
  const fromRound = Number.isSafeInteger(entry.fromRound)
    ? entry.fromRound
    : (Number.isSafeInteger(entry.round) ? entry.round : 0)
  const toRound = Number.isSafeInteger(entry.toRound)
    ? entry.toRound
    : (Number.isSafeInteger(entry.round) ? entry.round : 0)
  if (fromRound < 1 || toRound < fromRound) return null
  return {
    setIndex: Number.isSafeInteger(entry.setIndex) ? entry.setIndex : 0,
    laneNo: Number.isSafeInteger(entry.laneNo) ? entry.laneNo : 1,
    slotNo: Number.isSafeInteger(entry.slotNo) ? entry.slotNo : 1,
    anchorMs: Number.isSafeInteger(entry.anchorMs) ? entry.anchorMs : 0,
    fromRound,
    toRound
  }
}

function projectState(state, owner) {
  const config = normalizeDrillConfig(state.config)
  const lanes = Array.isArray(state.lanes) ? state.lanes.map((l, idx) => ({
    laneNo: Number.isSafeInteger(l?.laneNo) ? l.laneNo : idx + 1,
    setIndex: Number.isSafeInteger(l?.setIndex) ? l.setIndex : 0,
    setAnchorMs: Number.isSafeInteger(l?.setAnchorMs) ? l.setAnchorMs : 0,
    lanePhase: typeof l?.lanePhase === 'string' ? l.lanePhase : 'ACTIVE',
    restStartMs: Number.isSafeInteger(l?.restStartMs) ? l.restStartMs : null,
    restEndMs: Number.isSafeInteger(l?.restEndMs) ? l.restEndMs : null,
    nextRoundBySlot: Array.isArray(l?.nextRoundBySlot)
      ? l.nextRoundBySlot.map(r => (Number.isSafeInteger(r) && r >= 1 ? r : 1))
      : [],
    endWhistleFiredForSet: Number.isSafeInteger(l?.endWhistleFiredForSet) ? l.endWhistleFiredForSet : -1
  })) : []
  const openAttempts = Array.isArray(state.openAttempts)
    ? state.openAttempts.map(projectOpenAttemptRange).filter(Boolean)
    : []

  return {
    kind: 'drill-send-off',
    schemaVersion: 1,
    id: String(state.id),
    owner: { account: owner.account, scope: owner.scope },
    config,
    phase: String(state.phase),
    phaseBeforePause: typeof state.phaseBeforePause === 'string' ? state.phaseBeforePause : '',
    pauseReason: typeof state.pauseReason === 'string' ? state.pauseReason : '',
    finishReason: typeof state.finishReason === 'string' ? state.finishReason : '',
    pausedAtWall: Number.isSafeInteger(state.pausedAtWall) ? state.pausedAtWall : null,
    frozenActiveMs: Number.isSafeInteger(state.frozenActiveMs) ? state.frozenActiveMs : 0,
    focusLaneNo: Number.isSafeInteger(state.focusLaneNo) ? state.focusLaneNo : 1,
    prepDurationMs: Number.isSafeInteger(state.prepDurationMs) ? state.prepDurationMs : 0,
    activeMs: Number.isSafeInteger(state.activeMs) ? state.activeMs : 0,
    cueCursorMs: Number.isSafeInteger(state.cueCursorMs) ? state.cueCursorMs : -1,
    createdAtWall: Number.isSafeInteger(state.createdAtWall) ? state.createdAtWall : 0,
    startedAtWall: Number.isSafeInteger(state.startedAtWall) ? state.startedAtWall : 0,
    lastWall: Number.isSafeInteger(state.lastWall) ? state.lastWall : 0,
    endedAtWall: Number.isSafeInteger(state.endedAtWall) ? state.endedAtWall : null,
    clockMode: state.clockMode === 'wall' ? 'wall' : 'monotonic',
    allDeparturesCompleted: state.allDeparturesCompleted === true,
    nextSeq: Number.isSafeInteger(state.nextSeq) ? state.nextSeq : 0,
    revision: Number.isSafeInteger(state.revision) ? state.revision : 1,
    openAttempts,
    lanes
  }
}

function projectRecord(rec) {
  return createDrillRecord(rec)
}

function validSnapshot(doc, owner) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return false
  if (doc.schemaVersion !== 1) return false
  if (!Number.isSafeInteger(doc.sequence) || doc.sequence <= 0) return false
  if (!Number.isSafeInteger(doc.blockCount) || doc.blockCount < 0) return false
  if (!Array.isArray(doc.tail)) return false
  const state = doc.state
  if (!state || typeof state !== 'object' || Array.isArray(state)) return false
  if (!belongsToOwner(state.owner, owner)) return false
  if (state.kind !== 'drill-send-off' || state.schemaVersion !== 1) return false
  if (typeof state.id !== 'string' || !state.id) return false
  if (!VALID_PHASES.has(state.phase)) return false
  if (!Number.isSafeInteger(state.revision) || state.revision < 1) return false
  if (!Number.isSafeInteger(state.nextSeq) || state.nextSeq < 0) return false
  if (!Number.isSafeInteger(state.activeMs) || state.activeMs < 0) return false
  if (!Number.isSafeInteger(state.frozenActiveMs) || state.frozenActiveMs < 0) return false
  if (!Number.isSafeInteger(state.prepDurationMs) || state.prepDurationMs < 0) return false
  if (!Number.isSafeInteger(state.cueCursorMs) || state.cueCursorMs < -1) return false
  if (!validateDrillConfig(state.config).ok) return false
  if (!Number.isSafeInteger(state.focusLaneNo) || state.focusLaneNo < 1 || state.focusLaneNo > state.config.lanes.length) return false
  if (!Array.isArray(state.lanes) || state.lanes.length !== state.config.lanes.length) return false
  for (let i = 0; i < state.lanes.length; i++) {
    const l = state.lanes[i]
    const cfgLane = state.config.lanes[i]
    if (!l || typeof l !== 'object' || Array.isArray(l)) return false
    if (l.laneNo !== i + 1) return false
    if (!Number.isSafeInteger(l.setIndex) || l.setIndex < 0 || l.setIndex >= state.config.sets.length) return false
    if (!Number.isSafeInteger(l.setAnchorMs) || l.setAnchorMs < 0) return false
    if (!VALID_LANE_PHASES.has(l.lanePhase)) return false
    if (l.restStartMs !== null && (!Number.isSafeInteger(l.restStartMs) || l.restStartMs < 0)) return false
    if (l.restEndMs !== null && (!Number.isSafeInteger(l.restEndMs) || l.restEndMs < 0)) return false
    if (!Array.isArray(l.nextRoundBySlot) || l.nextRoundBySlot.length !== cfgLane.swimmerCount) return false
    for (let j = 0; j < l.nextRoundBySlot.length; j++) {
      if (!Number.isSafeInteger(l.nextRoundBySlot[j]) || l.nextRoundBySlot[j] < 1) return false
    }
    if (!Number.isSafeInteger(l.endWhistleFiredForSet) || l.endWhistleFiredForSet < -1) return false
  }
  if (doc.blockCount > 0) {
    if (!Array.isArray(doc.blockHashes) || doc.blockHashes.length !== doc.blockCount) return false
    for (let i = 0; i < doc.blockHashes.length; i++) {
      if (!isValidHashHex(doc.blockHashes[i])) return false
    }
  } else {
    if (!Array.isArray(doc.blockHashes) || doc.blockHashes.length !== 0) return false
  }
  if (!isValidHashHex(doc.stateHash)) return false
  if (!isValidHashHex(doc.recordsHash)) return false
  if (state.openAttempts !== undefined) {
    if (!Array.isArray(state.openAttempts)) return false
    const byKey = new Map()
    for (let i = 0; i < state.openAttempts.length; i++) {
      const rng = state.openAttempts[i]
      if (!isValidOpenAttemptRange(rng, state.config)) return false
      const k = `${rng.setIndex}:${rng.laneNo}:${rng.slotNo}`
      let bucket = byKey.get(k)
      if (!bucket) {
        bucket = []
        byKey.set(k, bucket)
      }
      bucket.push(rng)
    }
    for (const bucket of byKey.values()) {
      if (bucket.length < 2) continue
      bucket.sort((a, b) => a.fromRound - b.fromRound)
      for (let i = 1; i < bucket.length; i++) {
        if (bucket[i - 1].toRound >= bucket[i].fromRound) return false
      }
    }
  }
  for (let i = 0; i < doc.tail.length; i++) {
    if (!isValidRecordShape(doc.tail[i])) return false
  }
  return true
}

function retiredSlot(doc, owner) {
  return !!doc && doc.kind === 'closed-drill-slot' && belongsToOwner(doc.owner, owner) &&
    Number.isSafeInteger(doc.sequence) && doc.sequence > 0
}

function writeConfirmed(storage, key, payload) {
  if (hasForbiddenKey(payload)) {
    throw new Error('拒绝写入包含敏感字段的数据。')
  }
  const serialized = JSON.stringify(payload)
  storage.setStorageSync(key, serialized)
  const readBack = storage.getStorageSync(key)
  if (readBack !== serialized) {
    const err = new Error('本机存储读回校验失败')
    err.code = 'READBACK_MISMATCH'
    err.readBack = typeof readBack === 'string' ? readBack : ''
    throw err
  }
  return serialized
}

function openDrillStore(storage, rawOwner, { mode = 'send-off' } = {}) {
  if (mode !== 'send-off') {
    throw new Error(mode === 'interval' ? '间歇模式暂未开放存储写入。' : '不支持的训练模式。')
  }
  const owner = normalizeOwner(rawOwner)
  if (!owner) throw new Error('请先确认本机训练记录的账号和俱乐部。')

  const prefix = buildScopePrefix(owner, mode)
  const slotKeys = [prefix + 'a', prefix + 'b']
  const prefKey = prefix + 'preferences'
  const indexKey = prefix + 'history-index'
  const archivePrefix = prefix + 'archive:'
  const recordsPrefix = prefix + 'records:'

  const archiveKey = id => archivePrefix + encodeURIComponent(id)
  const blockKey = (id, blockNo) => recordsPrefix + encodeURIComponent(id) + ':' + blockNo
  const sessionBlockPrefix = id => recordsPrefix + encodeURIComponent(id) + ':'

  let scopes = writers.get(storage)
  if (!scopes) {
    scopes = new Map()
    writers.set(storage, scopes)
  }
  const existingWriter = scopes.get(prefix)
  if (existingWriter && existingWriter.open) {
    throw new Error('当前俱乐部包干记录已在另一个页面打开。')
  }

  const writer = { open: true }
  scopes.set(prefix, writer)

  function getKnownKeysSafe() {
    try {
      const info = storage.getStorageInfoSync()
      const keys = Array.isArray(info?.keys) ? info.keys : []
      return { ok: true, keys, set: new Set(keys) }
    } catch (err) {
      return { ok: false, error: storageErrorType(err), message: err.message, keys: [], set: new Set() }
    }
  }

  function listScopeKeys() {
    const info = storage.getStorageInfoSync()
    const keys = Array.isArray(info?.keys) ? info.keys : []
    return keys.filter(k => typeof k === 'string' && k.startsWith(prefix))
  }

  function computeScopeUsageBytes() {
    const keys = listScopeKeys()
    let total = 0
    for (let i = 0; i < keys.length; i++) {
      try {
        const raw = storage.getStorageSync(keys[i])
        if (typeof raw === 'string') total += estimateUtf8Bytes(keys[i]) + estimateUtf8Bytes(raw)
      } catch (err) { /* Ignore unreadable entry during accounting. */ }
    }
    return total
  }

  function readBlocksChecked(id, blockCount, knownSet, expectedBlockHashes = null) {
    if (Array.isArray(expectedBlockHashes) && expectedBlockHashes.length !== blockCount) {
      return { ok: false, status: 'corrupt', error: 'write', message: '流水块清单长度不符' }
    }
    const out = []
    for (let b = 0; b < blockCount; b++) {
      const bKey = blockKey(id, b)
      let raw
      try {
        raw = storage.getStorageSync(bKey)
      } catch (err) {
        return { ok: false, status: 'read_error', error: storageErrorType(err), message: err.message }
      }
      if (knownSet && knownSet.has(bKey) && (typeof raw !== 'string' || !raw.length)) {
        return { ok: false, status: 'read_error', error: 'write', message: '流水块读取为空' }
      }
      if (!raw) {
        return { ok: false, status: 'corrupt', error: 'write', message: '流水块缺失' }
      }
      let doc
      try {
        doc = readJSON(raw)
      } catch (err) {
        return { ok: false, status: 'corrupt', error: 'write', message: '流水块解析失败' }
      }
      if (!doc || typeof doc !== 'object' || Array.isArray(doc) ||
        doc.schemaVersion !== 1 || doc.id !== id || doc.blockNo !== b ||
        !Array.isArray(doc.records) || doc.records.length !== RECORDS_PER_BLOCK) {
        return { ok: false, status: 'corrupt', error: 'write', message: '流水块损坏或版本不符' }
      }
      for (let i = 0; i < doc.records.length; i++) {
        if (!isValidRecordShape(doc.records[i])) {
          return { ok: false, status: 'corrupt', error: 'write', message: '流水块记录字段损坏' }
        }
        out.push(doc.records[i])
      }
      const actualHash = computeBlockRecordsHash(doc.records)
      if (!isValidHashHex(doc.contentHash) || doc.contentHash !== actualHash) {
        return { ok: false, status: 'corrupt', error: 'write', message: '流水块内容校验和不匹配' }
      }
      if (Array.isArray(expectedBlockHashes) &&
        (!isValidHashHex(expectedBlockHashes[b]) || expectedBlockHashes[b] !== actualHash || expectedBlockHashes[b] !== doc.contentHash)) {
        return { ok: false, status: 'corrupt', error: 'write', message: '流水块清单校验和不匹配' }
      }
    }
    return { ok: true, records: out }
  }

  // Strictly distinguish 5 slot states: absent, read_error, corrupt, foreign_owner, valid (P0-02).
  // Also tag invalidSlotValue when the key truly exists on disk and getStorageSync returns '' or a non-string without throwing (P1-04).
  function inspectSlot(slotIndex, knownSet) {
    const key = slotKeys[slotIndex]
    const keyInKnown = knownSet ? knownSet.has(key) : null
    let raw
    try {
      raw = storage.getStorageSync(key)
    } catch (err) {
      return {
        status: 'read_error',
        slot: slotIndex,
        existed: keyInKnown !== null ? keyInKnown : true,
        invalidSlotValue: false,
        error: storageErrorType(err),
        message: err.message
      }
    }
    const keyExists = keyInKnown !== null ? keyInKnown : (raw !== '' && raw !== null && raw !== undefined)
    if (!keyExists && (raw === '' || raw === null || raw === undefined)) {
      return { status: 'absent', slot: slotIndex, existed: false, invalidSlotValue: false }
    }
    if (keyExists && (typeof raw !== 'string' || raw.length === 0)) {
      return {
        status: 'read_error',
        slot: slotIndex,
        existed: true,
        invalidSlotValue: true,
        error: 'write',
        message: typeof raw !== 'string' ? '槽位键存在但读取为非字符串' : '槽位键存在但读取为空'
      }
    }
    if (typeof raw !== 'string') {
      return { status: 'corrupt', slot: slotIndex, existed: true, invalidSlotValue: true, raw: '' }
    }
    let doc
    try {
      doc = readJSON(raw)
    } catch (err) {
      return { status: 'corrupt', slot: slotIndex, existed: true, raw, message: err.message }
    }
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
      return { status: 'corrupt', slot: slotIndex, existed: true, raw }
    }
    if (retiredSlot(doc, owner)) {
      return { status: 'valid', kind: 'retired', slot: slotIndex, existed: true, doc, raw, sequence: doc.sequence }
    }
    if ((doc.state?.owner && !belongsToOwner(doc.state.owner, owner)) ||
      (doc.kind === 'closed-drill-slot' && !belongsToOwner(doc.owner, owner)) ||
      (doc.owner && !belongsToOwner(doc.owner, owner))) {
      return { status: 'foreign_owner', slot: slotIndex, existed: true, doc, raw }
    }
    if (!validSnapshot(doc, owner)) {
      return { status: 'corrupt', slot: slotIndex, existed: true, doc, raw }
    }
    const blocks = readBlocksChecked(doc.state.id, doc.blockCount, knownSet, doc.blockHashes)
    if (!blocks.ok) {
      return {
        status: blocks.status,
        slot: slotIndex,
        existed: true,
        raw,
        doc,
        sequence: Number.isSafeInteger(doc?.sequence) ? doc.sequence : null,
        error: blocks.error,
        message: blocks.message
      }
    }
    const allRecords = blocks.records.concat(doc.tail)
    const actualStateHash = computeStateHash(projectState(doc.state, owner))
    if (doc.stateHash !== actualStateHash) {
      return { status: 'corrupt', slot: slotIndex, existed: true, raw, doc, error: 'write', message: '快照状态校验和不匹配' }
    }
    const actualRecsHash = computeRecordsHash(allRecords.map(projectRecord))
    if (doc.recordsHash !== actualRecsHash) {
      return { status: 'corrupt', slot: slotIndex, existed: true, raw, doc, error: 'write', message: '快照流水校验和不匹配' }
    }
    return {
      status: 'valid',
      kind: 'snapshot',
      slot: slotIndex,
      existed: true,
      doc,
      raw,
      records: allRecords,
      sequence: doc.sequence
    }
  }

  function inspectDualSlots() {
    const info = getKnownKeysSafe()
    if (!info.ok) {
      return {
        slots: [
          { status: 'read_error', slot: 0, existed: true, invalidSlotValue: false, error: info.error, message: info.message },
          { status: 'read_error', slot: 1, existed: true, invalidSlotValue: false, error: info.error, message: info.message }
        ],
        knownSet: null,
        healthy: false,
        conflict: false,
        hasForeignOwner: false,
        hasReadError: true,
        hasInvalidSlotValue: false,
        hasCorrupt: false,
        reason: 'storage_info_error'
      }
    }
    const s0 = inspectSlot(0, info.set)
    const s1 = inspectSlot(1, info.set)
    const hasForeignOwner = s0.status === 'foreign_owner' || s1.status === 'foreign_owner'
    const hasReadError = s0.status === 'read_error' || s1.status === 'read_error'
    const hasInvalidSlotValue = s0.invalidSlotValue === true || s1.invalidSlotValue === true
    const hasCorrupt = s0.status === 'corrupt' || s1.status === 'corrupt'
    const conflict = s0.status === 'valid' && s1.status === 'valid' && s0.sequence === s1.sequence
    const healthy = !hasForeignOwner && !hasReadError && !hasCorrupt && !conflict
    let reason = ''
    if (hasForeignOwner) reason = 'foreign_owner'
    else if (hasReadError) reason = 'read_error'
    else if (hasCorrupt) reason = 'corrupt'
    else if (conflict) reason = 'sequence_conflict'
    return { slots: [s0, s1], knownSet: info.set, healthy, conflict, hasForeignOwner, hasReadError, hasInvalidSlotValue, hasCorrupt, reason }
  }

  const TRANSIENT_PROTECTION_REASONS = new Set(['read_error', 'archive_read_error'])
  const CONTINUITY_CONFLICT_PROTECTION_REASONS = new Set([
    'sequence_conflict',
    'newer_slot_detected',
    'sequence_rollback'
  ])
  const HARD_PROTECTION_REASONS = new Set([
    'foreign_owner',
    'corrupt',
    'invalid_slot_value',
    'sequence_conflict',
    'archive_conflict',
    'immutable_block_conflict',
    'sequence_rollback',
    'newer_slot_detected'
  ])

  function dualFailureProtectionReason(dual) {
    if (dual.hasForeignOwner) return 'foreign_owner'
    if (dual.hasCorrupt) return 'corrupt'
    if (dual.conflict) return 'sequence_conflict'
    if (dual.hasReadError) return 'read_error'
    return ''
  }

  function errorForProtectionReason(reason) {
    if (reason === 'foreign_owner') return 'review'
    if (reason === 'archive_conflict' || reason === 'immutable_block_conflict' ||
      reason === 'sequence_rollback' || reason === 'newer_slot_detected') {
      return 'conflict'
    }
    if (reason === 'read_error' || reason === 'archive_read_error') return 'read_error'
    return 'protected'
  }

  function makeSlotSignature(st) {
    const raw = typeof st?.raw === 'string' ? st.raw : ''
    const isValid = st?.status === 'valid'
    const sequence = Number.isSafeInteger(st?.sequence)
      ? st.sequence
      : (Number.isSafeInteger(st?.doc?.sequence) ? st.doc.sequence : null)
    const sessionId = (isValid && st.kind === 'snapshot')
      ? (st.doc?.state?.id || '')
      : (typeof st?.doc?.state?.id === 'string' ? st.doc.state.id : '')
    return {
      slot: st.slot,
      slotKey: slotKeys[st.slot],
      existed: typeof st?.existed === 'boolean' ? st.existed : st?.status !== 'absent',
      status: st.status,
      kind: isValid ? (st.kind || '') : '',
      sequence,
      sessionId,
      rawHash: raw ? computeContentHash(raw) : '',
      raw
    }
  }

  function makeConfirmedSlotSignature(slotIdx, kind, doc, serialized) {
    const raw = typeof serialized === 'string' ? serialized : ''
    return {
      slot: slotIdx,
      slotKey: slotKeys[slotIdx],
      existed: true,
      status: 'valid',
      kind,
      sequence: Number.isSafeInteger(doc?.sequence) ? doc.sequence : null,
      sessionId: kind === 'snapshot' ? (doc?.state?.id || '') : '',
      rawHash: raw ? computeContentHash(raw) : '',
      raw
    }
  }

  const initial = inspectDualSlots()
  let review = initial.hasForeignOwner
  let writeProtected = !initial.healthy
  let archiveConflict = false
  let archiveReadError = false
  let readFailed = false
  let recoveredOlder = false
  let reloadRequired = false
  let protectionReason = dualFailureProtectionReason(initial)
  let unconfirmed = null
  let lastError = null
  let latest = null
  let session = null
  let observedSlots = [makeSlotSignature(initial.slots[0]), makeSlotSignature(initial.slots[1])]
  let confirmedFlushedBlocks = { sessionId: '', count: 0, hashes: [] }
  let writtenFlushedBlocks = { sessionId: '', count: 0, hashes: [] }

  function setProtection(reason) {
    writeProtected = true
    if (CONTINUITY_CONFLICT_PROTECTION_REASONS.has(reason)) {
      clearConfirmedBlocks()
    }
    if (protectionReason === 'foreign_owner' && reason !== 'foreign_owner') {
      archiveConflict = false
      archiveReadError = false
      return
    }
    if (reloadRequired && reason !== 'foreign_owner') {
      if (protectionReason === 'newer_slot_detected') {
        archiveConflict = false
        archiveReadError = false
        return
      }
      if (reason !== 'newer_slot_detected' && reason !== 'sequence_rollback') {
        if (protectionReason !== 'sequence_rollback') protectionReason = 'newer_slot_detected'
        archiveConflict = false
        archiveReadError = false
        return
      }
    }
    if (HARD_PROTECTION_REASONS.has(protectionReason) && !HARD_PROTECTION_REASONS.has(reason)) {
      archiveConflict = protectionReason === 'archive_conflict'
      archiveReadError = false
      return
    }
    if (reason) protectionReason = reason
    archiveConflict = protectionReason === 'archive_conflict'
    archiveReadError = protectionReason === 'archive_read_error'
  }

  function setConfirmedBlocksFromSnapshot(snap) {
    const id = snap?.state?.id || ''
    const count = Number.isSafeInteger(snap?.blockCount) ? snap.blockCount : 0
    const hashes = Array.isArray(snap?.blockHashes) ? snap.blockHashes.slice(0, count) : []
    confirmedFlushedBlocks = { sessionId: id, count, hashes }
    writtenFlushedBlocks = { sessionId: id, count, hashes: hashes.slice() }
  }

  function syncConfirmedBlocksFromVerifiedTop(snap) {
    const id = snap?.state?.id || ''
    const count = Number.isSafeInteger(snap?.blockCount) ? snap.blockCount : 0
    const hashes = Array.isArray(snap?.blockHashes) ? snap.blockHashes.slice(0, count) : []
    confirmedFlushedBlocks = { sessionId: id, count, hashes }
    if (writtenFlushedBlocks.sessionId !== id || writtenFlushedBlocks.count < count) {
      writtenFlushedBlocks = { sessionId: id, count, hashes: hashes.slice() }
    }
  }

  function clearConfirmedBlocks() {
    confirmedFlushedBlocks = { sessionId: '', count: 0, hashes: [] }
  }

  function resetBlockTrackers() {
    clearConfirmedBlocks()
    writtenFlushedBlocks = { sessionId: '', count: 0, hashes: [] }
  }

  function escalateForeignOwner() {
    review = true
    setProtection('foreign_owner')
    session = null
    resetBlockTrackers()
  }

  if (!review) {
    const validSlots = initial.slots
      .filter(s => s.status === 'valid')
      .sort((a, b) => b.sequence - a.sequence || ((b.doc.state?.revision || 0) - (a.doc.state?.revision || 0)))
    if (validSlots.length > 0) {
      const top = validSlots[0]
      latest = {
        slot: top.slot,
        snapshot: top.doc,
        kind: top.kind,
        raw: top.raw,
        rawHash: computeContentHash(top.raw)
      }
      recoveredOlder = !initial.healthy || validSlots.length > 1 && initial.conflict
      if (!initial.healthy) writeProtected = true
      if (top.kind === 'snapshot') {
        session = {
          state: JSON.parse(JSON.stringify(top.doc.state)),
          records: JSON.parse(JSON.stringify(top.records))
        }
        const hashes = Array.isArray(top.doc.blockHashes)
          ? top.doc.blockHashes.slice(0, top.doc.blockCount)
          : []
        if (hashes.length !== top.doc.blockCount) {
          for (let b = 0; b < top.doc.blockCount; b++) {
            hashes[b] = computeBlockRecordsHash(top.records.slice(b * RECORDS_PER_BLOCK, (b + 1) * RECORDS_PER_BLOCK).map(projectRecord))
          }
        }
        confirmedFlushedBlocks = initial.conflict
          ? { sessionId: '', count: 0, hashes: [] }
          : { sessionId: top.doc.state.id, count: top.doc.blockCount, hashes }
        writtenFlushedBlocks = { sessionId: top.doc.state.id, count: top.doc.blockCount, hashes: hashes.slice() }
        // P0-A1 & P1-04: distinguish read_error / corrupt|foreign_owner / true archive_conflict on cold recovery.
        const coldArch = verifyExistingArchiveBeforeWrite(session)
        if (!coldArch.ok) {
          if (coldArch.error === 'review' || coldArch.kind === 'foreign_owner') {
            escalateForeignOwner()
          } else if (coldArch.kind === 'archive_conflict') {
            setProtection('archive_conflict')
          } else if (coldArch.kind === 'read_error') {
            setProtection('archive_read_error')
          } else {
            setProtection('corrupt')
          }
          lastError = {
            error: coldArch.error,
            kind: coldArch.kind || '',
            reason: coldArch.reason || '',
            message: coldArch.message || '检测到同ID归档状态异常，已进入保护状态'
          }
        }
      }
    } else if (initial.hasReadError || initial.hasCorrupt) {
      readFailed = true
      writeProtected = true
    }
  }

  function extractSlotOwner(st) {
    if (!st || !st.doc) return null
    if (st.doc.state?.owner) return { account: st.doc.state.owner.account, scope: st.doc.state.owner.scope }
    if (st.doc.owner) return { account: st.doc.owner.account, scope: st.doc.owner.scope }
    return null
  }

  function verifySlotContinuity(dual, { tornRetrySlot = null } = {}) {
    const validSlots = dual.slots
      .filter(s => s.status === 'valid')
      .sort((a, b) => b.sequence - a.sequence)
    const diskTop = validSlots[0] || null
    const knownSeq = latest?.snapshot?.sequence || 0

    if (latest !== null) {
      const knownSlotState = dual.slots[latest.slot]
      if (knownSlotState.status !== 'valid') {
        return { ok: false, error: 'conflict', reason: 'top_slot_missing', protectionReason: 'sequence_rollback' }
      }
      if (knownSlotState.sequence > knownSeq) {
        return { ok: false, error: 'conflict', reason: 'newer_slot_detected', protectionReason: 'newer_slot_detected' }
      }
      if (knownSlotState.sequence < knownSeq) {
        return { ok: false, error: 'conflict', reason: 'sequence_rollback', protectionReason: 'sequence_rollback' }
      }
      if (knownSlotState.kind !== latest.kind ||
        knownSlotState.raw !== latest.raw ||
        computeContentHash(knownSlotState.raw) !== latest.rawHash) {
        return { ok: false, error: 'conflict', reason: 'slot_content_changed', protectionReason: 'sequence_rollback' }
      }
      if (!diskTop || diskTop.sequence < knownSeq) {
        return { ok: false, error: 'conflict', reason: 'sequence_rollback', protectionReason: 'sequence_rollback' }
      }
      if (diskTop.sequence > knownSeq) {
        return { ok: false, error: 'conflict', reason: 'newer_slot_detected', protectionReason: 'newer_slot_detected' }
      }
      if (diskTop.slot !== latest.slot) {
        return { ok: false, error: 'conflict', reason: 'sequence_conflict', protectionReason: 'sequence_conflict' }
      }
    } else if (diskTop !== null) {
      return { ok: false, error: 'conflict', reason: 'newer_slot_detected', protectionReason: 'newer_slot_detected' }
    }

    for (let i = 0; i < dual.slots.length; i++) {
      if (i === tornRetrySlot) continue
      const obs = observedSlots[i]
      const cur = dual.slots[i]
      if (!obs) continue
      if (obs.existed && (obs.status === 'read_error' || obs.status === 'corrupt' || obs.status === 'foreign_owner') && cur.status === 'absent') {
        return { ok: false, error: 'conflict', reason: 'observed_slot_missing', protectionReason: 'sequence_rollback' }
      }
      if (obs.existed && obs.status !== 'valid' && obs.raw && (cur.raw ?? '') !== obs.raw) {
        return { ok: false, error: 'conflict', reason: 'slot_content_changed', protectionReason: 'sequence_rollback' }
      }
      if (!obs.existed && cur.status !== 'absent') {
        return { ok: false, error: 'conflict', reason: 'newer_slot_detected', protectionReason: 'newer_slot_detected' }
      }
      if (obs.status === 'valid') {
        if (cur.status !== 'valid') {
          return { ok: false, error: 'conflict', reason: 'observed_slot_missing', protectionReason: 'sequence_rollback' }
        }
        if (cur.sequence === obs.sequence && (cur.raw !== obs.raw || cur.kind !== obs.kind)) {
          return { ok: false, error: 'conflict', reason: 'slot_content_changed', protectionReason: 'sequence_rollback' }
        }
        if (cur.sequence !== obs.sequence) {
          const isNewer = cur.sequence > knownSeq
          return {
            ok: false,
            error: 'conflict',
            reason: isNewer ? 'newer_slot_detected' : 'sequence_rollback',
            protectionReason: isNewer ? 'newer_slot_detected' : 'sequence_rollback'
          }
        }
      }
    }

    if (diskTop && diskTop.kind === 'snapshot') {
      if (confirmedFlushedBlocks.sessionId === diskTop.doc.state.id &&
        confirmedFlushedBlocks.count > diskTop.doc.blockCount) {
        return { ok: false, error: 'conflict', reason: 'sequence_rollback', protectionReason: 'sequence_rollback' }
      }
    }
    return { ok: true, diskTop }
  }

  function isRecoverableTornMatch(pending, dual) {
    if (!pending || pending.torn === null) return false
    const targetState = dual.slots[pending.slot]
    const otherState = dual.slots[pending.altSlot]
    const altOwner = extractSlotOwner(otherState)
    const altUnchanged = otherState.status === pending.altStatus &&
      (otherState.raw ?? '') === (pending.altRaw ?? '') &&
      (otherState.sequence ?? null) === pending.altSequence &&
      ownersEqual(altOwner, pending.altOwner)
    return targetState.status === 'corrupt' &&
      targetState.raw === pending.torn &&
      altUnchanged &&
      (otherState.status === 'valid' || otherState.status === 'absent') &&
      !dual.hasForeignOwner &&
      !dual.hasReadError &&
      !dual.conflict
  }

  function classifyUnexpectedUnconfirmedState(pending, dual, { altUnchanged = true } = {}) {
    if (dual.hasForeignOwner) {
      escalateForeignOwner()
      return { ok: false, error: 'review', reason: 'foreign_owner', dual }
    }
    if (dual.slots[pending.slot]?.invalidSlotValue === true || dual.hasInvalidSlotValue) {
      setProtection('invalid_slot_value')
      return { ok: false, error: 'corrupt', reason: 'invalid_slot_value', dual }
    }
    if (dual.hasReadError) {
      setProtection('read_error')
      return { ok: false, error: 'read_error', reason: 'read_error', dual }
    }
    if (dual.conflict) {
      clearConfirmedBlocks()
      setProtection('sequence_conflict')
      return { ok: false, error: 'protected', reason: 'sequence_conflict', dual }
    }
    if (dual.hasCorrupt) {
      setProtection('corrupt')
      return { ok: false, error: 'corrupt', reason: 'corrupt', dual }
    }
    const targetState = dual.slots[pending.slot]
    const otherState = dual.slots[pending.altSlot]
    const knownSeq = latest?.snapshot?.sequence || 0
    const maxDiskSeq = Math.max(
      targetState.status === 'valid' ? targetState.sequence : 0,
      otherState.status === 'valid' ? otherState.sequence : 0
    )
    const targetReplacedByNewer = targetState.status === 'valid' &&
      (targetState.sequence >= pending.snapshot.sequence || targetState.sequence > knownSeq)
    const altAdvanced = !altUnchanged && otherState.status === 'valid' &&
      (otherState.sequence > knownSeq || (pending.altSequence !== null && otherState.sequence > pending.altSequence))
    clearConfirmedBlocks()
    if (targetReplacedByNewer || altAdvanced || maxDiskSeq > knownSeq) {
      reloadRequired = true
      setProtection('newer_slot_detected')
      return { ok: false, error: 'conflict', reason: 'newer_slot_detected', reloadRequired: true, dual }
    }
    if (pending.observedExactRaw) {
      reloadRequired = true
      setProtection('sequence_rollback')
      return { ok: false, error: 'conflict', reason: 'sequence_rollback', reloadRequired: true, dual }
    }
    setProtection('sequence_rollback')
    return { ok: false, error: 'conflict', reason: 'sequence_rollback', dual }
  }

  function isTargetSlotAbsentOnDisk(slotIndex) {
    const info = getKnownKeysSafe()
    if (!info.ok) return null
    return !info.set.has(slotKeys[slotIndex])
  }

  function probeTargetUntouched(pending, slotIdx, value) {
    if (pending.prevTargetStatus === 'valid') {
      return { untouched: value === pending.prevTargetRaw, infoError: false }
    }
    if (pending.prevTargetStatus === 'absent' && (value === '' || value === null || value === undefined)) {
      const absentOnDisk = isTargetSlotAbsentOnDisk(slotIdx)
      if (absentOnDisk === null) return { untouched: false, infoError: true }
      return { untouched: absentOnDisk, infoError: false }
    }
    return { untouched: false, infoError: false }
  }

  function classifyUnexpectedUnconfirmedWrite(pending, slotIdx) {
    const dual = inspectDualSlots()
    if (dual.hasForeignOwner) {
      escalateForeignOwner()
      return { error: 'review', reason: 'foreign_owner' }
    }
    if (dual.slots[slotIdx]?.invalidSlotValue === true || dual.hasInvalidSlotValue) {
      setProtection('invalid_slot_value')
      return { error: 'corrupt', reason: 'invalid_slot_value' }
    }
    if (dual.hasReadError) {
      writeProtected = true
      if (!HARD_PROTECTION_REASONS.has(protectionReason)) protectionReason = 'unconfirmed_slot'
      return { error: 'readback', reason: 'read_error' }
    }
    if (dual.conflict) {
      clearConfirmedBlocks()
      setProtection('sequence_conflict')
      return { error: 'protected', reason: 'sequence_conflict' }
    }
    if (dual.hasCorrupt) {
      setProtection('corrupt')
      return { error: 'corrupt', reason: 'corrupt' }
    }
    const targetState = dual.slots[slotIdx]
    const otherState = dual.slots[pending.altSlot]
    const altOwner = extractSlotOwner(otherState)
    const altUnchanged = !!otherState &&
      otherState.status === pending.altStatus &&
      (otherState.raw ?? '') === (pending.altRaw ?? '') &&
      (otherState.sequence ?? null) === pending.altSequence &&
      ownersEqual(altOwner, pending.altOwner)
    if (dual.healthy &&
      slotIdx === pending.slot &&
      targetState.status === 'valid' &&
      targetState.kind === 'snapshot' &&
      targetState.raw === pending.serialized &&
      altUnchanged) {
      pending.observedExactRaw = true
      writeProtected = true
      if (!HARD_PROTECTION_REASONS.has(protectionReason)) protectionReason = 'unconfirmed_slot'
      return { error: 'readback', reason: 'unconfirmed_slot' }
    }
    const knownSeq = latest?.snapshot?.sequence || 0
    clearConfirmedBlocks()
    if (targetState.status === 'valid' &&
      (targetState.sequence >= pending.snapshot.sequence || targetState.sequence > knownSeq)) {
      reloadRequired = true
      setProtection('newer_slot_detected')
      return { error: 'conflict', reason: 'newer_slot_detected', reloadRequired: true }
    }
    setProtection('sequence_rollback')
    return { error: 'conflict', reason: 'sequence_rollback' }
  }

  function verifyPreWrite({ allowTornRetry = false, retryPayloadMatches = false, allowArchiveReadError = false } = {}) {
    if (!writer.open) return { ok: false, error: 'writer', reason: 'closed' }
    if (review) return { ok: false, error: 'review', reason: 'foreign_owner' }
    if (writeProtected && HARD_PROTECTION_REASONS.has(protectionReason)) {
      return { ok: false, error: errorForProtectionReason(protectionReason), reason: protectionReason }
    }
    if (!allowArchiveReadError && archiveReadError) {
      return { ok: false, error: 'read_error', reason: 'archive_read_error' }
    }

    const dual = inspectDualSlots()
    let tornRetrySlot = null

    // P0-02: Reconcile pending unconfirmed write strictly WITHOUT bypassing health/owner/sequence checks.
    if (unconfirmed) {
      const targetState = dual.slots[unconfirmed.slot]
      const otherState = dual.slots[unconfirmed.altSlot]
      const altOwner = extractSlotOwner(otherState)
      const altUnchanged = otherState.status === unconfirmed.altStatus &&
        (otherState.raw ?? '') === (unconfirmed.altRaw ?? '') &&
        (otherState.sequence ?? null) === unconfirmed.altSequence &&
        ownersEqual(altOwner, unconfirmed.altOwner)

      if (dual.healthy &&
        targetState.status === 'valid' &&
        targetState.kind === 'snapshot' &&
        targetState.raw === unconfirmed.serialized &&
        targetState.sequence > (latest?.snapshot?.sequence || 0) &&
        altUnchanged) {
        // Exact unconfirmed payload is confirmed on disk.
        latest = {
          slot: unconfirmed.slot,
          snapshot: unconfirmed.snapshot,
          kind: 'snapshot',
          raw: unconfirmed.serialized,
          rawHash: computeContentHash(unconfirmed.serialized)
        }
        observedSlots[unconfirmed.slot] = makeConfirmedSlotSignature(unconfirmed.slot, 'snapshot', unconfirmed.snapshot, unconfirmed.serialized)
        setConfirmedBlocksFromSnapshot(unconfirmed.snapshot)
        unconfirmed = null
      } else if (allowTornRetry &&
        unconfirmed.torn !== null &&
        targetState.status === 'corrupt' &&
        targetState.raw === unconfirmed.torn &&
        altUnchanged &&
        (otherState.status === 'valid' || otherState.status === 'absent') &&
        !dual.hasForeignOwner &&
        !dual.hasReadError &&
        !dual.conflict) {
        // Only retry if ALL 4 conditions hold: (1) torn matches exact failed write prefix,
        // (2) alternate slot bytes/sequence/owner are 100% unchanged, (3) payload is 100% identical,
        // and (4) full owner/health/sequence monotonicity checks below pass.
        if (!retryPayloadMatches) {
          writeProtected = true
          if (!HARD_PROTECTION_REASONS.has(protectionReason)) protectionReason = 'unconfirmed_slot'
          return { ok: false, error: 'unconfirmed', reason: 'payload_mismatch', dual }
        }
        tornRetrySlot = unconfirmed.slot
      } else if (dual.healthy && !unconfirmed.observedExactRaw && targetState.status === 'absent' && unconfirmed.torn === null &&
        unconfirmed.prevTargetStatus === 'absent' && altUnchanged) {
        // Target write never landed; alternate slot is clean.
        unconfirmed = null
      } else if (dual.healthy && !unconfirmed.observedExactRaw && targetState.status === 'valid' && unconfirmed.torn === null &&
        unconfirmed.prevTargetStatus === 'valid' && targetState.raw === unconfirmed.prevTargetRaw &&
        targetState.sequence < unconfirmed.snapshot.sequence && altUnchanged) {
        // Target still holds exact pre-write valid doc; write never landed.
        unconfirmed = null
      } else {
        if (isRecoverableTornMatch(unconfirmed, dual)) {
          writeProtected = true
          if (!HARD_PROTECTION_REASONS.has(protectionReason)) protectionReason = 'unconfirmed_slot'
          return {
            ok: false,
            error: 'unconfirmed',
            reason: 'pending_unconfirmed_slot',
            dual
          }
        }
        return classifyUnexpectedUnconfirmedState(unconfirmed, dual, { altUnchanged })
      }
    }

    // Abnormal slots (read_error / corrupt / foreign_owner / sequence_conflict) are rejected by default.
    if (tornRetrySlot === null && !dual.healthy) {
      if (dual.hasForeignOwner) escalateForeignOwner()
      else setProtection(dualFailureProtectionReason(dual))
      return {
        ok: false,
        error: dual.hasForeignOwner ? 'review' : 'protected',
        reason: dual.reason,
        dual
      }
    }
    if (dual.hasForeignOwner) {
      escalateForeignOwner()
      return { ok: false, error: 'review', reason: 'foreign_owner', dual }
    }
    if (dual.hasReadError) {
      setProtection('read_error')
      return { ok: false, error: 'protected', reason: 'read_error', dual }
    }

    // P1-02: strictly reject top-slot disappearance, observed abnormal-slot disappearance, sequence rollback, newer slot, and content changes.
    const cont = verifySlotContinuity(dual, { tornRetrySlot })
    if (!cont.ok) {
      if (cont.protectionReason === 'newer_slot_detected') reloadRequired = true
      setProtection(cont.protectionReason)
      clearConfirmedBlocks()
      return { ok: false, error: cont.error, reason: cont.reason, dual }
    }
    const diskTopSeq = cont.diskTop ? cont.diskTop.sequence : 0
    if (cont.diskTop && cont.diskTop.kind === 'snapshot' && tornRetrySlot === null) {
      syncConfirmedBlocksFromVerifiedTop(cont.diskTop.doc)
    }

    // Enforce strict sequence monotonicity for torn-slot retry as well.
    if (tornRetrySlot !== null) {
      const knownSeq = latest?.snapshot?.sequence || 0
      if (unconfirmed.snapshot.sequence !== knownSeq + 1 || unconfirmed.snapshot.sequence <= diskTopSeq) {
        clearConfirmedBlocks()
        setProtection('sequence_rollback')
        return { ok: false, error: 'conflict', reason: 'retry_sequence_invalid', dual }
      }
    } else {
      observedSlots = [makeSlotSignature(dual.slots[0]), makeSlotSignature(dual.slots[1])]
    }

    if (!archiveConflict && !archiveReadError && !HARD_PROTECTION_REASONS.has(protectionReason)) {
      writeProtected = false
      readFailed = false
      if (protectionReason !== 'unconfirmed_slot') protectionReason = ''
    }
    return { ok: true, dual, retrySlot: tornRetrySlot }
  }

  function readHistoryIndex() {
    try {
      const doc = readJSON(storage.getStorageSync(indexKey))
      if (!doc || !belongsToOwner(doc.owner, owner) || !Array.isArray(doc.entries)) return []
      return doc.entries.filter(e => e && typeof e.id === 'string' && e.id)
    } catch (err) {
      return []
    }
  }

  function writeHistoryIndex(entries) {
    const clean = entries.map(e => ({
      id: String(e.id),
      startedAtWall: Number.isSafeInteger(e.startedAtWall) ? e.startedAtWall : 0,
      endedAtWall: Number.isSafeInteger(e.endedAtWall) ? e.endedAtWall : 0,
      laneCount: Number.isSafeInteger(e.laneCount) ? e.laneCount : 1,
      setCount: Number.isSafeInteger(e.setCount) ? e.setCount : 1,
      recordCount: Number.isSafeInteger(e.recordCount) ? e.recordCount : 0,
      totalActiveMs: Number.isSafeInteger(e.totalActiveMs) ? e.totalActiveMs : 0
    }))
    writeConfirmed(storage, indexKey, {
      schemaVersion: 1,
      owner,
      entries: clean
    })
    return clean
  }

  // P0-04: derive referenced sessionIds strictly from a SINGLE validated healthy dual-slot inspection (no second blind read).
  function referencedIdsFromDual(dual) {
    if (!dual || !dual.healthy) {
      const err = new Error('双槽状态不健康，拒绝计算引用集合。')
      err.code = 'UNHEALTHY_SLOTS'
      throw err
    }
    const refs = new Set()
    if (session?.state?.id) refs.add(session.state.id)
    if (unconfirmed?.snapshot?.state?.id) refs.add(unconfirmed.snapshot.state.id)
    for (let i = 0; i < dual.slots.length; i++) {
      const st = dual.slots[i]
      if (st.status === 'valid' && st.kind === 'snapshot' && st.doc?.state?.id) {
        refs.add(st.doc.state.id)
      }
    }
    return refs
  }

  function referencedSessionIds(dualOverride = null) {
    const dual = dualOverride || inspectDualSlots()
    return referencedIdsFromDual(dual)
  }

  function verifyArchiveVictim(id, refs) {
    if (!id || refs.has(id)) return false
    const aKey = archiveKey(id)
    let raw
    try {
      raw = storage.getStorageSync(aKey)
    } catch (err) {
      return false
    }
    if (typeof raw !== 'string' || !raw.length) return false
    try {
      const doc = readJSON(raw)
      return validSnapshot(doc, owner) && doc.state.id === id && doc.state.phase === 'FINISHED'
    } catch (err) {
      return false
    }
  }

  function removeArchiveKeys(id) {
    const bPrefix = sessionBlockPrefix(id)
    const keys = listScopeKeys()
    for (let i = 0; i < keys.length; i++) {
      if (keys[i].startsWith(bPrefix)) {
        storage.removeStorageSync(keys[i])
      }
    }
    storage.removeStorageSync(archiveKey(id))
  }

  function collectArchivesMeta() {
    const indexed = readHistoryIndex()
    const indexMap = new Map()
    indexed.forEach(e => indexMap.set(e.id, e))

    const keys = listScopeKeys().filter(k => k.startsWith(archivePrefix))
    const list = []
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]
      try {
        const id = decodeURIComponent(k.slice(archivePrefix.length))
        if (k !== archiveKey(id)) continue
        const doc = readJSON(storage.getStorageSync(k))
        if (!validSnapshot(doc, owner) || doc.state.id !== id || doc.state.phase !== 'FINISHED') continue
        const fromIdx = indexMap.get(id)
        list.push({
          id,
          startedAtWall: doc.state.startedAtWall,
          endedAtWall: doc.state.endedAtWall || doc.state.lastWall,
          laneCount: doc.state.config.lanes.length,
          setCount: doc.state.config.sets.length,
          recordCount: doc.blockCount * RECORDS_PER_BLOCK + doc.tail.length,
          totalActiveMs: doc.state.activeMs,
          ...(fromIdx ? { _indexed: true } : {})
        })
      } catch (err) { /* Skip corrupted archive entry without destroying foreign data. */ }
    }
    list.sort((a, b) => a.startedAtWall - b.startedAtWall || (a.endedAtWall || 0) - (b.endedAtWall || 0))
    return list
  }

  function pruneHistory({ protectIds = new Set(), forceAtLeastOne = false } = {}) {
    // P0-04 & P1-04: NEVER auto-evict when writer closed, review, writeProtected, archiveConflict, or unconfirmed.
    if (!writer.open || review || writeProtected || archiveConflict || unconfirmed !== null) return []
    const dual = inspectDualSlots()
    if (!dual.healthy) {
      if (dual.hasForeignOwner) escalateForeignOwner()
      else setProtection(dualFailureProtectionReason(dual))
      return []
    }

    let refs
    try {
      refs = referencedIdsFromDual(dual)
    } catch (err) {
      writeProtected = true
      return []
    }
    protectIds.forEach(id => refs.add(id))

    let entries = collectArchivesMeta()
    const evicted = []
    const canEvict = item => !refs.has(item.id) && verifyArchiveVictim(item.id, refs)
    let removedAny = false

    let i = 0
    while (entries.length > MAX_HISTORY_COUNT && i < entries.length) {
      if (canEvict(entries[i])) {
        const [victim] = entries.splice(i, 1)
        removeArchiveKeys(victim.id)
        evicted.push(victim.id)
        removedAny = true
      } else {
        i++
      }
    }

    i = 0
    while (computeScopeUsageBytes() > SOFT_BUDGET_BYTES && i < entries.length) {
      if (canEvict(entries[i])) {
        const [victim] = entries.splice(i, 1)
        removeArchiveKeys(victim.id)
        evicted.push(victim.id)
        removedAny = true
      } else {
        i++
      }
    }

    if (forceAtLeastOne && !removedAny) {
      for (let j = 0; j < entries.length; j++) {
        if (canEvict(entries[j])) {
          const [victim] = entries.splice(j, 1)
          removeArchiveKeys(victim.id)
          evicted.push(victim.id)
          break
        }
      }
    }

    if (evicted.length) {
      try {
        writeHistoryIndex(entries)
      } catch (indexErr) {
        // Record history-index failure cleanly without triggering further evictions.
        lastError = { error: storageErrorType(indexErr), stage: 'history_index', message: indexErr.message }
      }
    }
    return evicted
  }

  function isArchivedConfirmed(target = session) {
    if (!writer.open || !target || !belongsToOwner(target.state?.owner, owner)) return false
    if (target.state.phase !== 'FINISHED') return false
    const id = target.state.id
    const info = getKnownKeysSafe()
    if (!info.ok || !info.set.has(archiveKey(id))) return false
    try {
      const raw = storage.getStorageSync(archiveKey(id))
      const doc = readJSON(raw)
      if (!validSnapshot(doc, owner) || doc.state.id !== id || doc.state.phase !== 'FINISHED') return false
      if (doc.state.revision !== target.state.revision) return false
      const expectedState = projectState(target.state, owner)
      const expectedStateJson = JSON.stringify(expectedState)
      const diskState = projectState(doc.state, owner)
      if (JSON.stringify(diskState) !== expectedStateJson) return false
      if (doc.stateHash !== computeStateHash(diskState)) return false
      const blocks = readBlocksChecked(id, doc.blockCount, info.set, doc.blockHashes)
      if (!blocks.ok) return false
      const diskRecords = blocks.records.concat(doc.tail).map(projectRecord)
      const targetRecords = Array.isArray(target.records) ? target.records.map(projectRecord) : []
      if (diskRecords.length !== targetRecords.length) return false
      const diskHash = computeRecordsHash(diskRecords)
      const targetHash = computeRecordsHash(targetRecords)
      if (doc.recordsHash !== diskHash) return false
      if (diskHash !== targetHash) return false
      if (!recordsEqual(diskRecords, targetRecords)) return false
      return true
    } catch (err) {
      return false
    }
  }

  // P0-A & P1-04: validate existing same-ID archive and strictly tag kind:
  // 'read_error' (transient), 'corrupt' / 'foreign_owner', or 'archive_conflict' (real same-ID content conflict).
  function verifyExistingArchiveBeforeWrite(target) {
    const id = target.state.id
    const info = getKnownKeysSafe()
    if (!info.ok) {
      return { ok: false, error: 'read_error', kind: 'read_error', reason: 'storage_info_error', message: info.message }
    }
    const aKey = archiveKey(id)
    if (!info.set.has(aKey)) return { ok: true, exists: false, identical: false }
    let raw
    try {
      raw = storage.getStorageSync(aKey)
    } catch (err) {
      setProtection('archive_read_error')
      return { ok: false, error: 'read_error', kind: 'read_error', reason: 'archive_read_error', message: err.message }
    }
    if (typeof raw !== 'string' || !raw.length) {
      setProtection('archive_read_error')
      return { ok: false, error: 'read_error', kind: 'read_error', reason: 'archive_read_error', message: '原归档键存在但读取为空' }
    }
    let doc
    try {
      doc = readJSON(raw)
    } catch (err) {
      setProtection('corrupt')
      return { ok: false, error: 'corrupt', kind: 'corrupt', reason: 'archive_parse_error', message: '原归档解析失败' }
    }
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
      setProtection('corrupt')
      return { ok: false, error: 'corrupt', kind: 'corrupt', reason: 'archive_format_invalid', message: '原归档格式无效' }
    }
    if ((doc.state?.owner && !belongsToOwner(doc.state.owner, owner)) ||
      (doc.owner && !belongsToOwner(doc.owner, owner))) {
      escalateForeignOwner()
      return { ok: false, error: 'review', kind: 'foreign_owner', reason: 'foreign_owner', message: '原归档归属待确认' }
    }
    if (!validSnapshot(doc, owner) || doc.state.id !== id || doc.state.phase !== 'FINISHED') {
      setProtection('corrupt')
      return { ok: false, error: 'protected', kind: 'corrupt', reason: 'invalid_archive', message: '原归档状态或结构异常' }
    }
    const blocks = readBlocksChecked(id, doc.blockCount, info.set, doc.blockHashes)
    if (!blocks.ok) {
      setProtection(blocks.status === 'read_error' ? 'archive_read_error' : 'corrupt')
      return {
        ok: false,
        error: blocks.status === 'read_error' ? 'read_error' : 'corrupt',
        kind: blocks.status === 'read_error' ? 'read_error' : 'corrupt',
        reason: blocks.status === 'read_error' ? 'archive_block_read_error' : 'archive_block_corrupt',
        message: blocks.message
      }
    }
    const diskState = projectState(doc.state, owner)
    const diskStateJson = JSON.stringify(diskState)
    if (doc.stateHash !== computeStateHash(diskState)) {
      setProtection('corrupt')
      return { ok: false, error: 'corrupt', kind: 'corrupt', reason: 'archive_state_hash_mismatch', message: '原归档状态校验和不匹配' }
    }
    const diskRecords = blocks.records.concat(doc.tail).map(projectRecord)
    const diskRecordsHash = computeRecordsHash(diskRecords)
    if (doc.recordsHash !== diskRecordsHash) {
      setProtection('corrupt')
      return { ok: false, error: 'corrupt', kind: 'corrupt', reason: 'archive_records_hash_mismatch', message: '原归档流水校验和不匹配' }
    }
    const targetState = projectState(target.state, owner)
    const targetStateJson = JSON.stringify(targetState)
    const targetRecords = Array.isArray(target.records) ? target.records.map(projectRecord) : []
    const targetRecordsHash = computeRecordsHash(targetRecords)

    const identical = doc.state.revision === target.state.revision &&
      diskStateJson === targetStateJson &&
      diskRecords.length === targetRecords.length &&
      diskRecordsHash === targetRecordsHash &&
      recordsEqual(diskRecords, targetRecords)
    if (identical) {
      return { ok: true, exists: true, identical: true, doc }
    }

    setProtection('archive_conflict')
    const isNewer = doc.sequence > (latest?.snapshot?.sequence || 0) ||
      doc.state.revision > target.state.revision ||
      diskRecords.length > targetRecords.length
    return {
      ok: false,
      error: 'conflict',
      kind: 'archive_conflict',
      reason: isNewer ? 'newer_archive_exists' : 'archive_content_conflict',
      message: '检测到同ID已存在更新或冲突的完整归档，已拒绝覆盖。'
    }
  }

  function verifyPendingSnapshotIntegrity(pending) {
    if (!pending || !pending.snapshot || typeof pending.serialized !== 'string') {
      return { ok: false, error: 'corrupt', reason: 'pending_missing', message: '待重试载荷缺失' }
    }
    const snap = pending.snapshot
    if (!validSnapshot(snap, owner)) {
      return { ok: false, error: 'corrupt', reason: 'pending_snapshot_invalid', message: '待重试快照结构无效' }
    }
    if (JSON.stringify(snap) !== pending.serialized) {
      return { ok: false, error: 'corrupt', reason: 'pending_serialized_mismatch', message: '待重试序列化载荷不一致' }
    }
    const info = getKnownKeysSafe()
    if (!info.ok) {
      return { ok: false, error: 'read_error', reason: 'storage_info_error', message: info.message }
    }
    const blocks = readBlocksChecked(snap.state.id, snap.blockCount, info.set, snap.blockHashes)
    if (!blocks.ok) {
      return {
        ok: false,
        error: blocks.status === 'read_error' ? 'read_error' : 'corrupt',
        reason: 'pending_block_corrupt',
        message: blocks.message || '待重试引用流水块损坏或缺失'
      }
    }
    const projectedState = projectState(snap.state, owner)
    if (computeStateHash(projectedState) !== snap.stateHash) {
      return { ok: false, error: 'corrupt', reason: 'pending_state_hash_mismatch', message: '待重试状态校验和不匹配' }
    }
    const allProjected = blocks.records.concat(snap.tail).map(projectRecord)
    const computedRecHash = computeRecordsHash(allProjected)
    if (computedRecHash !== snap.recordsHash || computedRecHash !== pending.recordsHash) {
      return { ok: false, error: 'corrupt', reason: 'pending_records_hash_mismatch', message: '待重试流水校验和不匹配' }
    }
    const archGate = verifyExistingArchiveBeforeWrite({ state: snap.state, records: allProjected })
    if (!archGate.ok) return archGate
    return { ok: true, records: allProjected }
  }

  function flushImmutableBlocks(id, records, { forceAllFull = false } = {}) {
    const confirmedCount = confirmedFlushedBlocks.sessionId === id ? confirmedFlushedBlocks.count : 0
    const hashes = confirmedFlushedBlocks.sessionId === id && Array.isArray(confirmedFlushedBlocks.hashes)
      ? confirmedFlushedBlocks.hashes.slice(0, confirmedCount)
      : []
    let writtenCount = writtenFlushedBlocks.sessionId === id ? writtenFlushedBlocks.count : confirmedCount
    const keepTail = forceAllFull ? 0 : TAIL_MUTABLE_BUFFER
    let targetCount = confirmedCount
    while (records.length >= (targetCount + 1) * RECORDS_PER_BLOCK + keepTail) {
      targetCount++
    }
    if (targetCount <= confirmedCount) {
      return { blockCount: confirmedCount, blockHashes: hashes.slice(0, confirmedCount) }
    }
    const info = getKnownKeysSafe()
    if (!info.ok) {
      setProtection('read_error')
      const err = new Error(info.message || '无法核验不可变流水块状态')
      err.storeError = info.error || 'read_error'
      err.storeReason = 'storage_info_error'
      throw err
    }
    // P1-05, P1-04, P2-02, P2-03: NEVER trust unconfirmed in-memory flushed blocks without re-reading & verifying schemaVersion===1 + hash + contents.
    // confirmedFlushedBlocks only advances AFTER the referencing slot write is read-back confirmed.
    for (let b = confirmedCount; b < targetCount; b++) {
      const start = b * RECORDS_PER_BLOCK
      const end = start + RECORDS_PER_BLOCK
      const blockRecords = records.slice(start, end).map(projectRecord)
      const contentHash = computeBlockRecordsHash(blockRecords)
      const bKey = blockKey(id, b)
      const wasPreviouslyWritten = b < writtenCount
      if (info.set.has(bKey)) {
        let raw
        try {
          raw = storage.getStorageSync(bKey)
        } catch (readErr) {
          setProtection('read_error')
          const err = new Error(readErr.message || '未确认新封流水块读取失败')
          err.storeError = 'read_error'
          err.storeReason = 'unconfirmed_block_read_error'
          throw err
        }
        if (typeof raw !== 'string' || !raw.length) {
          setProtection('read_error')
          const err = new Error('未确认新封流水块读取为空')
          err.storeError = 'read_error'
          err.storeReason = 'unconfirmed_block_read_error'
          throw err
        }
        let existingDoc = null
        try {
          existingDoc = readJSON(raw)
        } catch (parseErr) {
          existingDoc = null
        }
        const schemaValid = !!existingDoc &&
          typeof existingDoc === 'object' &&
          !Array.isArray(existingDoc) &&
          existingDoc.schemaVersion === 1
        if (!schemaValid) {
          setProtection('corrupt')
          const err = new Error('流水块结构无效或版本不符，已拒绝使用。')
          err.storeError = 'corrupt'
          err.storeReason = wasPreviouslyWritten ? 'unconfirmed_block_corrupt' : 'block_schema_invalid'
          throw err
        }
        const shapesValid = Array.isArray(existingDoc.records) &&
          existingDoc.records.length === RECORDS_PER_BLOCK &&
          existingDoc.records.every(isValidRecordShape)
        const matchesExisting = shapesValid &&
          existingDoc.id === id &&
          existingDoc.blockNo === b &&
          isValidHashHex(existingDoc.contentHash) &&
          computeBlockRecordsHash(existingDoc.records) === existingDoc.contentHash &&
          existingDoc.contentHash === contentHash &&
          recordsEqual(existingDoc.records, blockRecords)
        if (!matchesExisting) {
          if (wasPreviouslyWritten) {
            setProtection('corrupt')
            const err = new Error('未确认新封流水块损坏或校验不匹配，已拒绝写入槽位。')
            err.storeError = 'corrupt'
            err.storeReason = 'unconfirmed_block_corrupt'
            throw err
          }
          setProtection('immutable_block_conflict')
          const err = new Error('检测到同名不可变流水块内容冲突，已拒绝覆盖。')
          err.storeError = 'conflict'
          err.storeReason = 'immutable_block_conflict'
          throw err
        }
        hashes[b] = contentHash
        writtenCount = Math.max(writtenCount, b + 1)
        writtenFlushedBlocks = { sessionId: id, count: writtenCount, hashes: hashes.slice(0, writtenCount) }
        continue
      }
      if (wasPreviouslyWritten) {
        setProtection('corrupt')
        const err = new Error('未确认新封流水块丢失，已拒绝写入槽位。')
        err.storeError = 'corrupt'
        err.storeReason = 'unconfirmed_block_missing'
        throw err
      }
      writeConfirmed(storage, bKey, {
        schemaVersion: 1,
        id,
        blockNo: b,
        contentHash,
        records: blockRecords
      })
      info.set.add(bKey)
      hashes[b] = contentHash
      writtenCount = Math.max(writtenCount, b + 1)
      writtenFlushedBlocks = { sessionId: id, count: writtenCount, hashes: hashes.slice(0, writtenCount) }
    }
    return { blockCount: targetCount, blockHashes: hashes.slice(0, targetCount) }
  }

  function reverify() {
    if (!writer.open) return { ok: false, error: 'writer', reason: 'closed' }
    if (review) return { ok: false, error: 'review', reason: 'foreign_owner' }
    if (unconfirmed !== null) return { ok: false, error: 'unconfirmed', reason: 'pending_unconfirmed_slot' }
    // P1-05: ONLY allow reverify() to clear transient read faults; never clear hard faults.
    if (writeProtected && !TRANSIENT_PROTECTION_REASONS.has(protectionReason)) {
      const hardReason = protectionReason || 'hard_protected'
      return { ok: false, error: errorForProtectionReason(hardReason), reason: hardReason }
    }
    const dual = inspectDualSlots()
    if (!dual.healthy) {
      if (dual.hasForeignOwner) escalateForeignOwner()
      else setProtection(dualFailureProtectionReason(dual))
      lastError = {
        error: dual.hasForeignOwner ? 'review' : (dual.hasReadError && !dual.hasCorrupt && !dual.conflict ? 'read_error' : 'protected'),
        reason: dual.reason
      }
      return { ok: false, error: lastError.error, reason: dual.reason }
    }
    const cont = verifySlotContinuity(dual)
    if (!cont.ok) {
      if (cont.protectionReason === 'newer_slot_detected') reloadRequired = true
      setProtection(cont.protectionReason)
      clearConfirmedBlocks()
      lastError = { error: cont.error, reason: cont.reason }
      return { ok: false, error: cont.error, reason: cont.reason }
    }
    if (cont.diskTop && cont.diskTop.kind === 'snapshot') {
      syncConfirmedBlocksFromVerifiedTop(cont.diskTop.doc)
    }
    if (session) {
      const arch = verifyExistingArchiveBeforeWrite(session)
      if (!arch.ok) {
        if (arch.error === 'review' || arch.kind === 'foreign_owner') {
          escalateForeignOwner()
        } else if (arch.kind === 'archive_conflict') {
          setProtection('archive_conflict')
        } else if (arch.kind === 'read_error') {
          setProtection('archive_read_error')
        } else {
          setProtection('corrupt')
        }
        lastError = { error: arch.error, kind: arch.kind || '', reason: arch.reason || '', message: arch.message }
        return { ok: false, error: arch.error, reason: arch.reason || '', message: arch.message }
      }
    }
    observedSlots = [makeSlotSignature(dual.slots[0]), makeSlotSignature(dual.slots[1])]
    writeProtected = false
    protectionReason = ''
    archiveConflict = false
    archiveReadError = false
    readFailed = false
    reloadRequired = false
    lastError = null
    return { ok: true }
  }

  // P1-05: read-only disk health check for pre-resume & leave gates (never clears existing hard protection).
  function checkDiskHealth() {
    if (!writer.open) return { ok: false, error: 'writer', reason: 'closed' }
    if (review) return { ok: false, error: 'review', reason: 'foreign_owner' }
    if (reloadRequired) return { ok: false, error: 'reload_required', reason: protectionReason || 'newer_slot_detected', reloadRequired: true }
    if (writeProtected && HARD_PROTECTION_REASONS.has(protectionReason)) {
      return { ok: false, error: errorForProtectionReason(protectionReason), reason: protectionReason }
    }

    const dual = inspectDualSlots()
    if (unconfirmed !== null) {
      const targetState = dual.slots[unconfirmed.slot]
      const otherState = dual.slots[unconfirmed.altSlot]
      const altOwner = extractSlotOwner(otherState)
      const altUnchanged = otherState.status === unconfirmed.altStatus &&
        (otherState.raw ?? '') === (unconfirmed.altRaw ?? '') &&
        (otherState.sequence ?? null) === unconfirmed.altSequence &&
        ownersEqual(altOwner, unconfirmed.altOwner)
      const exactConfirmed = dual.healthy &&
        targetState.status === 'valid' &&
        targetState.kind === 'snapshot' &&
        targetState.raw === unconfirmed.serialized &&
        targetState.sequence > (latest?.snapshot?.sequence || 0) &&
        altUnchanged
      if (exactConfirmed) {
        unconfirmed.observedExactRaw = true
      }
      const neverLandedAbsent = dual.healthy && !unconfirmed.observedExactRaw && targetState.status === 'absent' &&
        unconfirmed.torn === null && unconfirmed.prevTargetStatus === 'absent' && altUnchanged
      const neverLandedPrev = dual.healthy && !unconfirmed.observedExactRaw && targetState.status === 'valid' &&
        unconfirmed.torn === null && unconfirmed.prevTargetStatus === 'valid' &&
        targetState.raw === unconfirmed.prevTargetRaw &&
        targetState.sequence < unconfirmed.snapshot.sequence && altUnchanged
      if (exactConfirmed || neverLandedAbsent || neverLandedPrev || isRecoverableTornMatch(unconfirmed, dual)) {
        const integrity = verifyPendingSnapshotIntegrity(unconfirmed)
        if (!integrity.ok) {
          if (integrity.error === 'review' || integrity.kind === 'foreign_owner') {
            escalateForeignOwner()
          } else if (integrity.kind === 'archive_conflict') {
            setProtection('archive_conflict')
          } else if (integrity.error === 'read_error') {
            setProtection((integrity.reason === 'archive_read_error' || integrity.reason === 'archive_block_read_error')
              ? 'archive_read_error'
              : 'read_error')
          } else {
            setProtection('corrupt')
          }
          lastError = { error: integrity.error, kind: integrity.kind || '', reason: integrity.reason || '', message: integrity.message }
          return { ok: false, error: integrity.error, reason: integrity.reason, message: integrity.message }
        }
        return { ok: false, error: 'unconfirmed', reason: 'pending_unconfirmed_slot' }
      }
      const cls = classifyUnexpectedUnconfirmedState(unconfirmed, dual, { altUnchanged })
      lastError = { error: cls.error, reason: cls.reason || '' }
      return { ok: false, error: cls.error, reason: cls.reason, ...(cls.reloadRequired ? { reloadRequired: true } : {}) }
    }

    if (!dual.healthy) {
      if (dual.hasForeignOwner) escalateForeignOwner()
      else setProtection(dualFailureProtectionReason(dual))
      const errCode = dual.hasForeignOwner ? 'review' : (dual.hasReadError && !dual.hasCorrupt && !dual.conflict ? 'read_error' : 'protected')
      lastError = { error: errCode, reason: dual.reason }
      return { ok: false, error: errCode, reason: dual.reason }
    }

    const cont = verifySlotContinuity(dual)
    if (!cont.ok) {
      if (cont.protectionReason === 'newer_slot_detected') reloadRequired = true
      setProtection(cont.protectionReason)
      clearConfirmedBlocks()
      lastError = { error: cont.error, reason: cont.reason }
      return { ok: false, error: cont.error, reason: cont.reason }
    }

    if (session) {
      const arch = verifyExistingArchiveBeforeWrite(session)
      if (!arch.ok) {
        if (arch.error === 'review' || arch.kind === 'foreign_owner') {
          escalateForeignOwner()
        } else if (arch.kind === 'archive_conflict') {
          setProtection('archive_conflict')
        } else if (arch.kind === 'read_error') {
          setProtection('archive_read_error')
        } else {
          setProtection('corrupt')
        }
        lastError = { error: arch.error, kind: arch.kind || '', reason: arch.reason || '', message: arch.message }
        return { ok: false, error: arch.error, reason: arch.reason || '', message: arch.message }
      }
    }

    if (writeProtected || archiveConflict || archiveReadError || protectionReason) {
      return { ok: false, error: errorForProtectionReason(protectionReason), reason: protectionReason || 'protected' }
    }
    return { ok: true }
  }

  function discardConflictedSession() {
    if (!writer.open || review || !archiveConflict || protectionReason !== 'archive_conflict' || !session || reloadRequired) {
      return { ok: false, error: 'not_conflicted', slotsCleared: false }
    }
    const id = session.state.id
    const intact = readHistory(id)
    if (!intact || intact.state?.phase !== 'FINISHED' || !belongsToOwner(intact.state?.owner, owner)) {
      return { ok: false, error: 'archive_not_verified', slotsCleared: false }
    }
    const dual = inspectDualSlots()
    if (dual.hasForeignOwner) {
      escalateForeignOwner()
      return { ok: false, error: 'review', reason: 'foreign_owner', slotsCleared: false }
    }
    // P1-03: compare BOTH slots completely (existence, status, raw/rawHash, sequence, kind, sessionId) against baseline before clearing ANY slot.
    const knownSeq = latest?.snapshot?.sequence || 0
    for (let i = 0; i < dual.slots.length; i++) {
      const obs = observedSlots[i]
      const curSig = makeSlotSignature(dual.slots[i])
      const higherSeq = curSig.status === 'valid' && curSig.sequence > knownSeq
      const existedChanged = !obs || obs.existed !== curSig.existed
      const statusChanged = !obs || obs.status !== curSig.status
      const kindChanged = !obs || obs.kind !== curSig.kind
      const seqChanged = !obs || obs.sequence !== curSig.sequence
      const sessionChanged = !obs || obs.sessionId !== curSig.sessionId
      const rawChanged = !obs || obs.raw !== curSig.raw || obs.rawHash !== curSig.rawHash
      if (higherSeq || existedChanged || statusChanged || kindChanged || seqChanged || sessionChanged || rawChanged) {
        reloadRequired = true
        archiveConflict = false
        archiveReadError = false
        clearConfirmedBlocks()
        setProtection('newer_slot_detected')
        lastError = {
          error: 'reload_required',
          reason: 'unobserved_newer_slot_detected',
          reloadRequired: true,
          message: '检测到未曾读取的较新或变动快照，已中止清槽，请重新载入核验。'
        }
        return {
          ok: false,
          error: 'reload_required',
          reason: 'unobserved_newer_slot_detected',
          reloadRequired: true,
          slotsCleared: false
        }
      }
    }
    if (dual.hasReadError) {
      return { ok: false, error: 'read_error', reason: dual.reason, slotsCleared: false }
    }
    let slotsCleared = false
    if (dual.healthy) {
      try {
        for (let i = 0; i < dual.slots.length; i++) {
          const st = dual.slots[i]
          if (st.status === 'valid' && st.kind === 'snapshot' && st.doc?.state?.id === id) {
            const closedDoc = { kind: 'closed-drill-slot', owner, sequence: st.sequence }
            const closedRaw = writeConfirmed(storage, slotKeys[i], closedDoc)
            observedSlots[i] = makeConfirmedSlotSignature(i, 'retired', closedDoc, closedRaw)
            if (latest?.slot === i) {
              latest = { slot: i, snapshot: closedDoc, kind: 'retired', raw: closedRaw, rawHash: computeContentHash(closedRaw) }
            }
          }
        }
        const verify = inspectDualSlots()
        if (verify.healthy && !verify.slots.some(s => s.status === 'valid' && s.kind === 'snapshot' && s.doc?.state?.id === id)) {
          slotsCleared = true
        }
      } catch (err) {
        slotsCleared = false
      }
    }
    session = null
    resetBlockTrackers()
    archiveConflict = false
    archiveReadError = false
    writeProtected = !slotsCleared
    protectionReason = slotsCleared ? '' : 'corrupt'
    lastError = null
    return { ok: true, slotsCleared }
  }

  function save(target, { flushAllFull = false } = {}) {
    if (!writer.open || review) return { ok: false, error: 'review' }
    if (!target || target !== session || !belongsToOwner(target.state?.owner, owner)) {
      return { ok: false, error: 'writer' }
    }

    const cleanState = projectState(target.state, owner)
    const stateHash = computeStateHash(cleanState)
    const records = Array.isArray(target.records) ? target.records : []
    const projectedAllRecords = records.map(projectRecord)
    const candidateRecordsHash = computeRecordsHash(projectedAllRecords)

    // Pure in-memory check before verifyPreWrite: torn-slot retry may ONLY replay the exact original payload.
    let retryPayloadMatches = false
    if (unconfirmed) {
      const retryBlockCount = unconfirmed.snapshot.blockCount
      const retryTail = projectedAllRecords.slice(retryBlockCount * RECORDS_PER_BLOCK)
      const retrySnap = {
        schemaVersion: 1,
        sequence: unconfirmed.snapshot.sequence,
        state: cleanState,
        blockCount: retryBlockCount,
        blockHashes: unconfirmed.snapshot.blockHashes || [],
        stateHash,
        recordsHash: candidateRecordsHash,
        tail: retryTail
      }
      const retrySerialized = JSON.stringify(retrySnap)
      retryPayloadMatches = retrySerialized === unconfirmed.serialized &&
        candidateRecordsHash === unconfirmed.recordsHash
    }

    const gate = verifyPreWrite({ allowTornRetry: unconfirmed !== null, retryPayloadMatches, allowArchiveReadError: true })
    if (!gate.ok) {
      lastError = { error: gate.error, reason: gate.reason || '' }
      return { ok: false, error: gate.error, reason: gate.reason }
    }

    // P0-A1 & P1-04: check same-ID archive conflicts BEFORE flushing immutable blocks or writing any slot.
    const archGate = verifyExistingArchiveBeforeWrite(target)
    if (!archGate.ok) {
      if (archGate.error === 'review' || archGate.kind === 'foreign_owner') {
        escalateForeignOwner()
      } else if (archGate.kind === 'read_error') {
        setProtection('archive_read_error')
      } else if (archGate.kind === 'archive_conflict') {
        setProtection('archive_conflict')
      } else {
        setProtection('corrupt')
      }
      lastError = { error: archGate.error, kind: archGate.kind || '', reason: archGate.reason || '', message: archGate.message }
      return { ok: false, error: archGate.error, reason: archGate.reason, message: archGate.message }
    }
    archiveReadError = false
    archiveConflict = false
    writeProtected = false
    readFailed = false
    if (protectionReason !== 'unconfirmed_slot') protectionReason = ''

    const isTornRetry = gate.retrySlot !== null
    const prevSeq = latest?.snapshot?.sequence || 0
    const slot = isTornRetry ? gate.retrySlot : (latest ? 1 - latest.slot : 0)
    const altSlot = 1 - slot
    const prevTarget = gate.dual.slots[slot]
    const prevAlt = gate.dual.slots[altSlot]

    try {
      let snapshot
      let serialized
      let blockCount
      if (isTornRetry) {
        const integrity = verifyPendingSnapshotIntegrity(unconfirmed)
        if (!integrity.ok) {
          if (integrity.error === 'review' || integrity.kind === 'foreign_owner') escalateForeignOwner()
          else if (integrity.kind === 'archive_conflict') setProtection('archive_conflict')
          else if (integrity.error === 'read_error') setProtection('read_error')
          else setProtection('corrupt')
          lastError = { error: integrity.error, reason: integrity.reason || '', message: integrity.message }
          return { ok: false, error: integrity.error, reason: integrity.reason, message: integrity.message }
        }
        snapshot = unconfirmed.snapshot
        serialized = unconfirmed.serialized
        blockCount = snapshot.blockCount
      } else {
        const flushed = flushImmutableBlocks(cleanState.id, records, { forceAllFull: flushAllFull })
        blockCount = flushed.blockCount
        const tail = projectedAllRecords.slice(blockCount * RECORDS_PER_BLOCK)
        snapshot = {
          schemaVersion: 1,
          sequence: prevSeq + 1,
          state: cleanState,
          blockCount,
          blockHashes: flushed.blockHashes,
          stateHash,
          recordsHash: candidateRecordsHash,
          tail
        }
        if (hasForbiddenKey(snapshot)) {
          throw new Error('拒绝写入包含敏感字段的数据。')
        }
        serialized = JSON.stringify(snapshot)
        unconfirmed = {
          slot,
          altSlot,
          snapshot,
          serialized,
          recordsHash: candidateRecordsHash,
          prevTargetStatus: prevTarget.status,
          prevTargetRaw: prevTarget.raw ?? '',
          altStatus: prevAlt.status,
          altRaw: prevAlt.raw ?? '',
          altSequence: prevAlt.sequence ?? null,
          altOwner: extractSlotOwner(prevAlt),
          torn: null,
          observedExactRaw: false,
          isBegin: false,
          targetSession: null
        }
      }

      storage.setStorageSync(slotKeys[slot], serialized)
      let readBack
      try {
        readBack = storage.getStorageSync(slotKeys[slot])
      } catch (rbErr) {
        // Distinguish readback exception from truncated write: never mark torn on getStorageSync throw.
        writeProtected = true
        if (!HARD_PROTECTION_REASONS.has(protectionReason)) protectionReason = 'unconfirmed_slot'
        lastError = { error: 'readback', message: rbErr.message }
        return { ok: false, error: 'readback', message: rbErr.message }
      }
      if (readBack !== serialized) {
        // Only mark torn when readback proves a truncated prefix of THIS exact write replaced the slot.
        const isPrefixTorn = typeof readBack === 'string' && readBack.length > 0 &&
          readBack !== unconfirmed.prevTargetRaw &&
          serialized.startsWith(readBack)
        const probeCheck = probeTargetUntouched(unconfirmed, slot, readBack)
        if (isPrefixTorn) {
          unconfirmed.torn = readBack
          writeProtected = true
          if (!HARD_PROTECTION_REASONS.has(protectionReason)) protectionReason = 'unconfirmed_slot'
          lastError = { error: 'readback', message: '本机存储读回校验失败' }
          return { ok: false, error: 'readback', message: '本机存储读回校验失败' }
        }
        if (probeCheck.untouched || probeCheck.infoError) {
          writeProtected = true
          if (!HARD_PROTECTION_REASONS.has(protectionReason)) protectionReason = 'unconfirmed_slot'
          lastError = { error: 'readback', message: '本机存储读回校验失败' }
          return { ok: false, error: 'readback', message: '本机存储读回校验失败' }
        }
        const cls = classifyUnexpectedUnconfirmedWrite(unconfirmed, slot)
        lastError = { error: cls.error, reason: cls.reason, message: '本机存储读回校验失败' }
        return {
          ok: false,
          error: cls.error,
          reason: cls.reason,
          ...(cls.reloadRequired ? { reloadRequired: true } : {}),
          message: '本机存储读回校验失败'
        }
      }
      latest = { slot, snapshot, kind: 'snapshot', raw: serialized, rawHash: computeContentHash(serialized) }
      observedSlots[slot] = makeConfirmedSlotSignature(slot, 'snapshot', snapshot, serialized)
      setConfirmedBlocksFromSnapshot(snapshot)
      unconfirmed = null
      writeProtected = false
      protectionReason = ''
      archiveReadError = false
      readFailed = false
      lastError = null
      return { ok: true, blockCount, sequence: snapshot.sequence }
    } catch (err) {
      let errType = err?.storeError || storageErrorType(err)
      let errReason = err?.storeReason || ''
      let errReloadRequired = false
      if (unconfirmed && unconfirmed.slot === slot) {
        try {
          const probe = storage.getStorageSync(slotKeys[slot])
          const probeCheck = probeTargetUntouched(unconfirmed, slot, probe)
          if (errType === 'capacity' && probeCheck.untouched) {
            unconfirmed = null
          } else if (typeof probe === 'string' && probe.length > 0 &&
            probe.length < unconfirmed.serialized.length &&
            probe !== unconfirmed.prevTargetRaw &&
            unconfirmed.serialized.startsWith(probe)) {
            unconfirmed.torn = probe
            writeProtected = true
            if (!HARD_PROTECTION_REASONS.has(protectionReason)) protectionReason = 'unconfirmed_slot'
          } else if (probeCheck.infoError) {
            writeProtected = true
            if (!HARD_PROTECTION_REASONS.has(protectionReason)) protectionReason = 'unconfirmed_slot'
          } else if (!probeCheck.untouched) {
            const cls = classifyUnexpectedUnconfirmedWrite(unconfirmed, slot)
            errType = cls.error
            errReason = cls.reason || errReason
            errReloadRequired = !!cls.reloadRequired
          }
        } catch (probeErr) {
          writeProtected = true
          if (!HARD_PROTECTION_REASONS.has(protectionReason)) protectionReason = 'unconfirmed_slot'
        }
      }
      lastError = { error: errType, reason: errReason, message: err.message }
      return {
        ok: false,
        error: errType,
        reason: errReason,
        ...(errReloadRequired ? { reloadRequired: true } : {}),
        message: err.message
      }
    }
  }

  function getPendingBeginConfig() {
    if (!unconfirmed || !unconfirmed.isBegin) return null
    const cfg = unconfirmed.targetSession?.state?.config || unconfirmed.snapshot?.state?.config || null
    return cfg ? JSON.parse(JSON.stringify(cfg)) : null
  }

  // P1-B: strictly replay the exact unconfirmed payload after full block/hash/torn/alt-slot/owner/monotonic checks.
  function retryUnconfirmed({ validatePendingSession } = {}) {
    if (!writer.open || review) return { ok: false, error: 'review', reason: 'foreign_owner' }
    if (!unconfirmed) return { ok: false, error: 'no_unconfirmed' }
    if (reloadRequired) {
      return { ok: false, error: 'reload_required', reason: protectionReason || 'newer_slot_detected', reloadRequired: true }
    }
    if (writeProtected && HARD_PROTECTION_REASONS.has(protectionReason)) {
      return { ok: false, error: errorForProtectionReason(protectionReason), reason: protectionReason }
    }

    const pending = unconfirmed
    if (typeof validatePendingSession === 'function') {
      let verdict
      try {
        const pendingSessionView = pending.targetSession || (pending.snapshot?.state ? { state: pending.snapshot.state } : null)
        verdict = validatePendingSession({
          isBegin: !!pending.isBegin,
          session: pendingSessionView,
          config: pending.isBegin
            ? getPendingBeginConfig()
            : (pending.snapshot?.state?.config ? JSON.parse(JSON.stringify(pending.snapshot.state.config)) : null)
        })
      } catch (valErr) {
        verdict = { ok: false, error: 'auth_scope_changed', reason: 'pending_begin_auth_revoked', message: valErr?.message }
      }
      const rejected = verdict === false || (verdict && typeof verdict === 'object' && verdict.ok === false)
      if (rejected) {
        const errCode = (verdict && typeof verdict === 'object' && verdict.error) || 'auth_scope_changed'
        const errReason = (verdict && typeof verdict === 'object' && verdict.reason) || 'pending_begin_auth_revoked'
        const errMessage = (verdict && typeof verdict === 'object' && verdict.message) || '当前队伍权限已变更，已阻止重放包含失权队员的待确认首次开赛快照。'
        lastError = { error: errCode, reason: errReason, message: errMessage }
        return { ok: false, error: errCode, reason: errReason, message: errMessage }
      }
    }
    // P1-B1: re-verify all referenced immutable blocks, contentHashes, recordsHash, stateHash & archive conflicts BEFORE replaying.
    const integrity = verifyPendingSnapshotIntegrity(pending)
    if (!integrity.ok) {
      if (integrity.error === 'review' || integrity.kind === 'foreign_owner') escalateForeignOwner()
      else if (integrity.kind === 'archive_conflict') setProtection('archive_conflict')
      else if (integrity.error === 'read_error') {
        setProtection((integrity.reason === 'archive_read_error' || integrity.reason === 'archive_block_read_error')
          ? 'archive_read_error'
          : 'read_error')
      }
      else setProtection('corrupt')
      unconfirmed = pending
      lastError = { error: integrity.error, reason: integrity.reason || '', message: integrity.message }
      return { ok: false, error: integrity.error, reason: integrity.reason, message: integrity.message }
    }

    const gate = verifyPreWrite({ allowTornRetry: true, retryPayloadMatches: true, allowArchiveReadError: true })
    if (!gate.ok) {
      lastError = { error: gate.error, reason: gate.reason || '' }
      return {
        ok: false,
        error: gate.error,
        reason: gate.reason,
        ...(gate.reloadRequired ? { reloadRequired: true } : {})
      }
    }

    const restoreBeginIfNeeded = () => {
      if (pending.isBegin && pending.targetSession) {
        session = pending.targetSession
        setConfirmedBlocksFromSnapshot(pending.snapshot)
      }
    }

    // Exact unconfirmed payload was already confirmed on disk during verifyPreWrite.
    const alreadyLanded = unconfirmed === null &&
      latest?.slot === pending.slot &&
      latest?.kind === 'snapshot' &&
      latest?.raw === pending.serialized &&
      latest?.snapshot?.sequence === pending.snapshot.sequence &&
      latest?.snapshot?.state?.id === pending.snapshot.state.id &&
      latest?.snapshot?.state?.revision === pending.snapshot.state.revision
    if (alreadyLanded) {
      restoreBeginIfNeeded()
      setConfirmedBlocksFromSnapshot(pending.snapshot)
      writeProtected = false
      protectionReason = ''
      archiveReadError = false
      readFailed = false
      lastError = null
      return { ok: true, slot: latest.slot, sequence: latest.snapshot.sequence, isBegin: !!pending.isBegin, session }
    }

    if (pending.observedExactRaw) {
      clearConfirmedBlocks()
      reloadRequired = true
      setProtection('sequence_rollback')
      unconfirmed = pending
      lastError = { error: 'conflict', reason: 'sequence_rollback', reloadRequired: true }
      return { ok: false, error: 'conflict', reason: 'sequence_rollback', reloadRequired: true }
    }

    const targetSlot = gate.retrySlot !== null ? gate.retrySlot : pending.slot
    unconfirmed = pending
    try {
      storage.setStorageSync(slotKeys[targetSlot], pending.serialized)
      let readBack
      try {
        readBack = storage.getStorageSync(slotKeys[targetSlot])
      } catch (rbErr) {
        writeProtected = true
        if (!HARD_PROTECTION_REASONS.has(protectionReason)) protectionReason = 'unconfirmed_slot'
        lastError = { error: 'readback', message: rbErr.message }
        return { ok: false, error: 'readback', message: rbErr.message }
      }
      if (readBack !== pending.serialized) {
        const isPrefixTorn = typeof readBack === 'string' && readBack.length > 0 &&
          readBack !== pending.prevTargetRaw &&
          pending.serialized.startsWith(readBack)
        const probeCheck = probeTargetUntouched(pending, targetSlot, readBack)
        if (isPrefixTorn) {
          pending.torn = readBack
          writeProtected = true
          if (!HARD_PROTECTION_REASONS.has(protectionReason)) protectionReason = 'unconfirmed_slot'
          lastError = { error: 'readback', message: '本机存储读回校验失败' }
          return { ok: false, error: 'readback', message: '本机存储读回校验失败' }
        }
        if (probeCheck.untouched || probeCheck.infoError) {
          writeProtected = true
          if (!HARD_PROTECTION_REASONS.has(protectionReason)) protectionReason = 'unconfirmed_slot'
          lastError = { error: 'readback', message: '本机存储读回校验失败' }
          return { ok: false, error: 'readback', message: '本机存储读回校验失败' }
        }
        const cls = classifyUnexpectedUnconfirmedWrite(pending, targetSlot)
        lastError = { error: cls.error, reason: cls.reason, message: '本机存储读回校验失败' }
        return {
          ok: false,
          error: cls.error,
          reason: cls.reason,
          ...(cls.reloadRequired ? { reloadRequired: true } : {}),
          message: '本机存储读回校验失败'
        }
      }
      latest = { slot: targetSlot, snapshot: pending.snapshot, kind: 'snapshot', raw: pending.serialized, rawHash: computeContentHash(pending.serialized) }
      observedSlots[targetSlot] = makeConfirmedSlotSignature(targetSlot, 'snapshot', pending.snapshot, pending.serialized)
      restoreBeginIfNeeded()
      setConfirmedBlocksFromSnapshot(pending.snapshot)
      unconfirmed = null
      writeProtected = false
      protectionReason = ''
      archiveReadError = false
      readFailed = false
      lastError = null
      return { ok: true, slot: targetSlot, sequence: pending.snapshot.sequence, isBegin: !!pending.isBegin, session }
    } catch (err) {
      let errType = storageErrorType(err)
      let errReason = ''
      let errReloadRequired = false
      try {
        const probe = storage.getStorageSync(slotKeys[targetSlot])
        const probeCheck = probeTargetUntouched(pending, targetSlot, probe)
        if (typeof probe === 'string' && probe.length > 0 &&
          probe.length < pending.serialized.length &&
          probe !== pending.prevTargetRaw &&
          pending.serialized.startsWith(probe)) {
          pending.torn = probe
          writeProtected = true
          if (!HARD_PROTECTION_REASONS.has(protectionReason)) protectionReason = 'unconfirmed_slot'
        } else if (probeCheck.infoError || probeCheck.untouched) {
          writeProtected = true
          if (!HARD_PROTECTION_REASONS.has(protectionReason)) protectionReason = 'unconfirmed_slot'
        } else {
          const cls = classifyUnexpectedUnconfirmedWrite(pending, targetSlot)
          errType = cls.error
          errReason = cls.reason || ''
          errReloadRequired = !!cls.reloadRequired
        }
      } catch (probeErr) {
        writeProtected = true
        if (!HARD_PROTECTION_REASONS.has(protectionReason)) protectionReason = 'unconfirmed_slot'
      }
      lastError = { error: errType, reason: errReason, message: err.message }
      return {
        ok: false,
        error: errType,
        ...(errReason ? { reason: errReason } : {}),
        ...(errReloadRequired ? { reloadRequired: true } : {}),
        message: err.message
      }
    }
  }

  function begin(target) {
    if (!writer.open || review) return { ok: false, error: 'review' }
    if (archiveConflict) return { ok: false, error: 'conflict', reason: 'archive_conflict' }
    if (!target || !belongsToOwner(target.state?.owner, owner)) return { ok: false, error: 'writer' }

    const gate = verifyPreWrite({ allowTornRetry: false })
    if (!gate.ok) {
      lastError = { error: gate.error, reason: gate.reason || '' }
      return { ok: false, error: gate.error, reason: gate.reason }
    }

    // P0-03: ensure previous session is safely archived & retired before starting a new session.
    if (session) {
      if (session.state.phase !== 'FINISHED' || !isArchivedConfirmed(session)) {
        lastError = { error: 'unarchived_previous', message: '上一场训练尚未确认归档。' }
        return { ok: false, error: 'unarchived_previous', message: '上一场训练尚未确认归档。' }
      }
      if (!retireSession(session.state.id)) {
        lastError = { error: 'retire_failed', message: '上一场快照退役未确认。' }
        return { ok: false, error: 'retire_failed', message: '上一场快照退役未确认。' }
      }
    }

    const prevSession = session
    const prevConfirmed = confirmedFlushedBlocks
    const prevWritten = writtenFlushedBlocks
    session = target
    confirmedFlushedBlocks = { sessionId: target.state.id, count: 0, hashes: [] }
    writtenFlushedBlocks = { sessionId: target.state.id, count: 0, hashes: [] }
    const res = save(target)
    if (!res.ok) {
      if (unconfirmed && unconfirmed.snapshot?.state?.id === target.state.id) {
        unconfirmed.isBegin = true
        unconfirmed.targetSession = target
      }
      session = prevSession
      confirmedFlushedBlocks = prevConfirmed
      writtenFlushedBlocks = prevWritten
    }
    return res
  }

  function archive(target) {
    if (!writer.open || review) return { ok: false, error: 'review', stage: 'archive_write', archiveConfirmed: false }
    if (!target || target !== session || target.state?.phase !== 'FINISHED') {
      return { ok: false, error: 'writer', stage: 'archive_write', archiveConfirmed: false }
    }
    if (reloadRequired) {
      const message = '检测到未曾读取的较新或变动快照，已拒绝归档覆写，请先导出备份并重新载入核验。'
      lastError = { error: 'reload_required', reason: protectionReason || 'newer_slot_detected', reloadRequired: true, stage: 'archive_write', message }
      return {
        ok: false,
        error: 'reload_required',
        reason: protectionReason || 'newer_slot_detected',
        reloadRequired: true,
        stage: 'archive_write',
        archiveConfirmed: false,
        message
      }
    }
    if (writeProtected && HARD_PROTECTION_REASONS.has(protectionReason) && protectionReason !== 'archive_conflict') {
      const errCode = errorForProtectionReason(protectionReason)
      lastError = { error: errCode, reason: protectionReason, stage: 'archive_write' }
      return {
        ok: false,
        error: errCode,
        reason: protectionReason,
        stage: 'archive_write',
        archiveConfirmed: false
      }
    }
    const doWrite = () => {
      // P0-A: verify existing same-ID archive BEFORE writing any shared blocks or live slots.
      const existing = verifyExistingArchiveBeforeWrite(target)
      if (!existing.ok) {
        lastError = { error: existing.error, reason: existing.reason || '', stage: 'archive_write', message: existing.message }
        return {
          ok: false,
          error: existing.error,
          reason: existing.reason || '',
          stage: 'archive_write',
          archiveConfirmed: false,
          message: existing.message
        }
      }
      const targetId = target.state.id
      if (!(existing.exists && existing.identical)) {
        const saved = save(target, { flushAllFull: true })
        if (!saved.ok) return { ...saved, stage: 'archive_write', archiveConfirmed: false }
        const snap = latest.snapshot
        try {
          writeConfirmed(storage, archiveKey(snap.state.id), snap)
        } catch (archErr) {
          const errType = storageErrorType(archErr)
          lastError = { error: errType, stage: 'archive_write', message: archErr.message }
          return { ok: false, error: errType, stage: 'archive_write', archiveConfirmed: false, message: archErr.message }
        }
      }
      if (!isArchivedConfirmed(target)) {
        lastError = { error: 'readback', stage: 'archive_write', message: '归档读回校验失败' }
        return { ok: false, error: 'readback', stage: 'archive_write', archiveConfirmed: false, message: '归档读回校验失败' }
      }
      // Archive is now confirmed; history-index failure MUST NOT trigger extra archive evictions!
      try {
        const entries = collectArchivesMeta()
        writeHistoryIndex(entries)
      } catch (indexErr) {
        const errType = storageErrorType(indexErr)
        lastError = { error: errType, stage: 'history_index', message: indexErr.message }
        return { ok: false, error: errType, stage: 'history_index', message: indexErr.message, archiveConfirmed: true }
      }
      // P1-A: isolate post-archive auto-pruning errors as non-fatal warnings so confirmed archive NEVER fails/throws.
      let warning = ''
      try {
        const prevErr = lastError
        lastError = null
        pruneHistory({ protectIds: new Set([targetId]) })
        if (lastError && lastError.stage === 'history_index') {
          warning = lastError.message || '历史索引自动回收后更新未完成'
        }
        lastError = null
        void prevErr
      } catch (pruneErr) {
        warning = pruneErr?.message || '归档后自动清理异常'
        lastError = null
      }
      return warning ? { ok: true, id: targetId, warning } : { ok: true, id: targetId }
    }
    const res = doWrite()
    if (res.ok) return res
    if (!res.archiveConfirmed && res.stage === 'archive_write' && res.error === 'capacity') {
      try {
        const evicted = pruneHistory({ protectIds: new Set([target.state.id]), forceAtLeastOne: true })
        if (evicted.length) return doWrite()
      } catch (retryErr) {
        const errType = storageErrorType(retryErr)
        lastError = { error: errType, stage: 'archive_write', message: retryErr.message }
        return { ok: false, error: errType, stage: 'archive_write', archiveConfirmed: false, message: retryErr.message }
      }
    }
    return res
  }

  function retireSession(sessionId = session?.state?.id) {
    if (!writer.open || review) return false
    if (archiveConflict || (writeProtected && HARD_PROTECTION_REASONS.has(protectionReason))) {
      lastError = { error: errorForProtectionReason(protectionReason || 'archive_conflict'), reason: protectionReason || 'archive_conflict', message: '存储保护态，拒绝退役旧会话。' }
      return false
    }
    if (session && (!sessionId || session.state.id === sessionId) && !isArchivedConfirmed(session)) {
      lastError = { error: 'unarchived_previous', message: '归档未确认，拒绝退役当前会话。' }
      return false
    }
    const gate = verifyPreWrite({ allowTornRetry: false })
    if (!gate.ok) {
      lastError = { error: gate.error, reason: gate.reason || '' }
      return false
    }
    if (sessionId &&
      session?.state?.id !== sessionId &&
      !gate.dual.slots.some(s => s.status === 'valid' && s.kind === 'snapshot' && s.doc.state.id === sessionId)) {
      lastError = null
      return true
    }

    try {
      const refSlots = []
      if (sessionId) {
        for (let i = 0; i < 2; i++) {
          const st = gate.dual.slots[i]
          if (st.status === 'valid' && st.kind === 'snapshot' && st.doc.state.id === sessionId) {
            refSlots.push(i)
          }
        }
      }
      if (refSlots.length > 0) {
        for (let i = 0; i < refSlots.length; i++) {
          const slotIdx = refSlots[i]
          const seq = gate.dual.slots[slotIdx].sequence
          const closedDoc = { kind: 'closed-drill-slot', owner, sequence: seq }
          const closedRaw = writeConfirmed(storage, slotKeys[slotIdx], closedDoc)
          observedSlots[slotIdx] = makeConfirmedSlotSignature(slotIdx, 'retired', closedDoc, closedRaw)
          if (latest?.slot === slotIdx) {
            latest = { slot: slotIdx, snapshot: closedDoc, kind: 'retired', raw: closedRaw, rawHash: computeContentHash(closedRaw) }
          }
        }
      } else {
        const nextSeq = (latest?.snapshot?.sequence || 0) + 1
        const slot = latest ? 1 - latest.slot : 0
        const closedDoc = { kind: 'closed-drill-slot', owner, sequence: nextSeq }
        const closedRaw = writeConfirmed(storage, slotKeys[slot], closedDoc)
        observedSlots[slot] = makeConfirmedSlotSignature(slot, 'retired', closedDoc, closedRaw)
        latest = { slot, snapshot: closedDoc, kind: 'retired', raw: closedRaw, rawHash: computeContentHash(closedRaw) }
      }

      const verify = inspectDualSlots()
      if (!verify.healthy) {
        if (verify.hasForeignOwner) escalateForeignOwner()
        else setProtection(dualFailureProtectionReason(verify))
        lastError = { error: 'readback', reason: verify.reason }
        return false
      }
      if (sessionId && verify.slots.some(s => s.status === 'valid' && s.kind === 'snapshot' && s.doc.state.id === sessionId)) {
        lastError = { error: 'readback', message: '退役后仍检测到会话引用' }
        return false
      }
      if (!sessionId || session?.state?.id === sessionId) {
        session = null
        resetBlockTrackers()
      }
      lastError = null
      return true
    } catch (err) {
      lastError = { error: storageErrorType(err), message: err.message }
      return false
    }
  }

  function listHistory() {
    if (!writer.open) return []
    try {
      return collectArchivesMeta().reverse()
    } catch (err) {
      return []
    }
  }

  function readHistory(id) {
    if (!writer.open || typeof id !== 'string' || !id) return null
    const info = getKnownKeysSafe()
    if (!info.ok || !info.set.has(archiveKey(id))) return null
    try {
      const doc = readJSON(storage.getStorageSync(archiveKey(id)))
      if (!validSnapshot(doc, owner) || doc.state.id !== id) return null
      if (doc.stateHash !== computeStateHash(projectState(doc.state, owner))) return null
      const blocks = readBlocksChecked(id, doc.blockCount, info.set, doc.blockHashes)
      if (!blocks.ok) return null
      const allRecords = blocks.records.concat(doc.tail)
      if (doc.recordsHash !== computeRecordsHash(allRecords.map(projectRecord))) return null
      return {
        state: doc.state,
        records: allRecords
      }
    } catch (err) {
      return null
    }
  }

  // P0-04: Strict 4-step transactional removal:
  // (1) validate owner, terminal phase, and healthy dual slots
  // (2) retire any live A/B slot referencing id with readback confirmation
  // (3) re-verify zero references before deleting blocks & archive
  // (4) rewrite history-index with full secondary capacity error capture
  function removeHistory(id, expectedOwner = owner) {
    if (!writer.open || review || writeProtected || archiveConflict || unconfirmed !== null || typeof id !== 'string' || !id) return false
    const norm = normalizeOwner(expectedOwner)
    if (!norm || !belongsToOwner(norm, owner)) return false
    if (session?.state?.id === id && session.state.phase !== 'FINISHED') {
      lastError = { error: 'active_session', message: '当前训练尚未结束，不可删除。' }
      return false
    }

    // Step 1: check dual slots & archive ownership/terminal phase (using single validated snapshot).
    const dual = inspectDualSlots()
    if (!dual.healthy) {
      if (dual.hasForeignOwner) escalateForeignOwner()
      else setProtection(dualFailureProtectionReason(dual))
      lastError = { error: dual.hasForeignOwner ? 'review' : 'protected', reason: dual.reason }
      return false
    }

    let initialRefs
    try {
      initialRefs = referencedIdsFromDual(dual)
    } catch (err) {
      writeProtected = true
      lastError = { error: 'protected', reason: 'read_error' }
      return false
    }

    const aKey = archiveKey(id)
    const archiveExists = dual.knownSet.has(aKey)
    if (!archiveExists) {
      // Idempotent retry if archive/blocks were already removed on a prior failed step-4 index update.
      if (initialRefs.has(id)) return false
      try {
        writeHistoryIndex(collectArchivesMeta())
        lastError = null
        return true
      } catch (err) {
        lastError = { error: storageErrorType(err), stage: 'history_index', message: err.message }
        return false
      }
    }

    let archDoc
    try {
      archDoc = readJSON(storage.getStorageSync(aKey))
    } catch (err) {
      lastError = { error: storageErrorType(err), message: err.message }
      return false
    }
    if (!validSnapshot(archDoc, owner) || archDoc.state.id !== id || archDoc.state.phase !== 'FINISHED') {
      lastError = { error: 'invalid_archive', message: '归档归属或终态无效。' }
      return false
    }

    // Step 2: retire any slot referencing this finished session FIRST, with readback confirmation.
    const refSlots = []
    for (let i = 0; i < dual.slots.length; i++) {
      const st = dual.slots[i]
      if (st.status === 'valid' && st.kind === 'snapshot' && st.doc.state.id === id) {
        if (st.doc.state.phase !== 'FINISHED') {
          lastError = { error: 'active_slot', message: '仍有进行中的快照引用该记录。' }
          return false
        }
        refSlots.push(i)
      }
    }
    try {
      for (let i = 0; i < refSlots.length; i++) {
        const slotIdx = refSlots[i]
        const seq = dual.slots[slotIdx].sequence
        const replacement = { kind: 'closed-drill-slot', owner, sequence: seq }
        const closedRaw = writeConfirmed(storage, slotKeys[slotIdx], replacement)
        observedSlots[slotIdx] = makeConfirmedSlotSignature(slotIdx, 'retired', replacement, closedRaw)
        if (latest?.slot === slotIdx) {
          latest = { slot: slotIdx, snapshot: replacement, kind: 'retired', raw: closedRaw, rawHash: computeContentHash(closedRaw) }
        }
      }
    } catch (err) {
      lastError = { error: storageErrorType(err), message: err.message }
      return false
    }

    if (session?.state?.id === id && session.state.phase === 'FINISHED') {
      session = null
      resetBlockTrackers()
    }

    // Step 3: confirm ZERO references remain from the single post-retire dual snapshot.
    const dualAfter = inspectDualSlots()
    if (!dualAfter.healthy) {
      if (dualAfter.hasForeignOwner) escalateForeignOwner()
      else setProtection(dualFailureProtectionReason(dualAfter))
      lastError = { error: 'still_referenced', message: '退役确认未通过，保留流水块与归档。' }
      return false
    }
    let afterRefs
    try {
      afterRefs = referencedIdsFromDual(dualAfter)
    } catch (err) {
      writeProtected = true
      lastError = { error: 'still_referenced', message: '退役确认未通过，保留流水块与归档。' }
      return false
    }
    if (afterRefs.has(id)) {
      lastError = { error: 'still_referenced', message: '退役确认未通过，保留流水块与归档。' }
      return false
    }

    try {
      removeArchiveKeys(id)
    } catch (err) {
      lastError = { error: storageErrorType(err), message: err.message }
      return false
    }

    // Step 4: update history index, capturing secondary capacity/write errors cleanly.
    try {
      writeHistoryIndex(collectArchivesMeta())
      lastError = null
      return true
    } catch (err) {
      lastError = { error: storageErrorType(err), stage: 'history_index', message: err.message }
      return false
    }
  }

  function readPreferences() {
    if (!writer.open) return null
    try {
      const doc = readJSON(storage.getStorageSync(prefKey))
      if (!doc || !doc.config) return null
      return {
        schemaVersion: 1,
        mode: 'send-off',
        lastTeamId: typeof doc.lastTeamId === 'string' ? doc.lastTeamId : '',
        config: normalizeDrillConfig(doc.config)
      }
    } catch (err) {
      return null
    }
  }

  function savePreferences(input) {
    if (!writer.open) return { ok: false, error: 'writer' }
    const config = input?.config ? input.config : input
    const lastTeamId = typeof input?.lastTeamId === 'string' ? input.lastTeamId : ''
    const payload = toPreferencesPayload(config, lastTeamId)
    try {
      writeConfirmed(storage, prefKey, payload)
      return { ok: true }
    } catch (err) {
      return { ok: false, error: storageErrorType(err), message: err.message }
    }
  }

  function close() {
    writer.open = false
    if (scopes.get(prefix) === writer) scopes.delete(prefix)
  }

  return {
    get session() { return session },
    get minMutableRecordIndex() {
      if (!session) return 0
      const confirmed = confirmedFlushedBlocks.sessionId === session.state.id ? confirmedFlushedBlocks.count : 0
      const written = writtenFlushedBlocks.sessionId === session.state.id ? writtenFlushedBlocks.count : 0
      return Math.max(confirmed, written) * RECORDS_PER_BLOCK
    },
    get confirmedBlockCount() { return confirmedFlushedBlocks.count },
    get writtenBlockCount() { return writtenFlushedBlocks.count },
    get review() { return review },
    get writeProtected() { return writeProtected },
    get protectionReason() { return protectionReason },
    get reloadRequired() { return reloadRequired },
    get archiveConflict() { return archiveConflict },
    get archiveReadError() { return archiveReadError },
    get readFailed() { return readFailed },
    get unconfirmed() { return unconfirmed !== null },
    get pendingBeginConfig() { return getPendingBeginConfig() },
    get unconfirmedNonReplayable() {
      return unconfirmed !== null && (review || reloadRequired || (writeProtected && HARD_PROTECTION_REASONS.has(protectionReason)))
    },
    get recoveredOlder() { return recoveredOlder },
    get lastError() { return lastError },
    prefix,
    inspectDualSlots,
    checkDiskHealth,
    getPendingBeginConfig,
    referencedSessionIds,
    isArchivedConfirmed,
    readPreferences,
    savePreferences,
    reverify,
    discardConflictedSession,
    begin,
    save,
    retryUnconfirmed,
    archive,
    retireSession,
    listHistory,
    readHistory,
    removeHistory,
    pruneHistory,
    computeScopeUsageBytes,
    close
  }
}

module.exports = {
  DRILL_PREFIXES,
  RECORDS_PER_BLOCK,
  TAIL_MUTABLE_BUFFER,
  MAX_HISTORY_COUNT,
  SOFT_BUDGET_BYTES,
  FORBIDDEN_KEYS,
  buildScopePrefix,
  hasForbiddenKey,
  estimateUtf8Bytes,
  openDrillStore
}
