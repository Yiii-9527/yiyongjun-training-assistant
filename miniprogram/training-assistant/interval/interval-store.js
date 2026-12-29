const {
  FORBIDDEN_KEYS,
  REST_MODES,
  CONFIG_LIMITS,
  findForbiddenKey,
  hasForbiddenKey,
  normalizeIntervalConfig
} = require('./interval-config')
const {
  RECORD_STATUS,
  summarizeIntervalRecords
} = require('./interval-records')

const INTERVAL_STORAGE_PREFIX = 'yyj:training-assistant:interval:v1:'
const PLACEHOLDER_SESSION_ID = 'interval-session'
const ALLOWED_ROLES = Object.freeze(['clubAdmin', 'coach'])
const ALLOWED_ROLE_SET = new Set(ALLOWED_ROLES)
const DEFAULT_MAX_HISTORY = 20

const ALLOWED_SESSION_STATUS = new Set(['IDLE', 'RUNNING', 'PAUSED', 'FINISHED'])
const ALLOWED_SWIMMER_PHASE = new Set(['WAITING', 'SWIMMING', 'RESTING', 'WAIT_LANE', 'DONE', 'WITHDRAWN'])
const ALLOWED_CUE_MODES = new Set(['countdown_all', 'countdown_first_wave', 'silent'])

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function cleanString(value) {
  return typeof value === 'string' ? value.trim() : ''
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

function utf8ByteLength(str) {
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

function normalizeTeamScope(teamScope) {
  if (!Array.isArray(teamScope) || teamScope.length === 0) {
    throw new Error('缺少有效队伍范围 teamScope，拒绝访问本机间歇存储。')
  }
  const unique = new Set()
  for (let i = 0; i < teamScope.length; i++) {
    const id = cleanString(teamScope[i])
    if (!id) {
      throw new Error('队伍范围 teamScope 包含无效或空队伍标识。')
    }
    unique.add(id)
  }
  if (unique.size === 0) {
    throw new Error('队伍范围 teamScope 不能为空。')
  }
  return Array.from(unique).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
}

function validateIntervalIdentity(identity) {
  if (!isPlainObject(identity)) {
    throw new Error('缺少有效身份作用域，拒绝访问本机间歇存储。')
  }
  const forbidden = findForbiddenKey(identity)
  if (forbidden) {
    throw new Error(`身份作用域包含禁止的敏感字段：${forbidden}。`)
  }
  const account = cleanString(identity.account)
  const clubId = cleanString(identity.clubId)
  const role = cleanString(identity.role)

  if (!account) throw new Error('缺少账号标识 account，拒绝访问本机间歇存储。')
  if (!clubId) throw new Error('缺少俱乐部标识 clubId，拒绝访问本机间歇存储。')
  if (!ALLOWED_ROLE_SET.has(role)) {
    throw new Error(`无权访问间歇存储：角色仅允许 clubAdmin 或 coach。`)
  }
  const canonicalTeams = normalizeTeamScope(identity.teamScope)
  const canonicalTeamScope = canonicalTeams.map(encodeURIComponent).join(',')
  const scopeKey =
    encodeURIComponent(account) +
    ':' +
    encodeURIComponent(clubId) +
    ':' +
    encodeURIComponent(canonicalTeamScope)

  return Object.freeze({
    account,
    clubId,
    role,
    teamScope: Object.freeze(canonicalTeams),
    canonicalTeamScope,
    scopeKey,
    prefix: INTERVAL_STORAGE_PREFIX + scopeKey + ':'
  })
}

function buildIntervalScopeKey(identity) {
  return validateIntervalIdentity(identity).scopeKey
}

function buildIntervalScopePrefix(identity) {
  return validateIntervalIdentity(identity).prefix
}

function assertStorageAdapter(storage) {
  if (
    !storage ||
    typeof storage.getStorageSync !== 'function' ||
    typeof storage.setStorageSync !== 'function' ||
    typeof storage.removeStorageSync !== 'function'
  ) {
    throw new Error('间歇存储需要注入合法的 storage 适配器（getStorageSync/setStorageSync/removeStorageSync）。')
  }
}

function assertNoForbiddenKeys(value, contextLabel) {
  const hit = findForbiddenKey(value)
  if (hit) {
    throw new Error(`${contextLabel}包含禁止落盘的敏感字段：${hit}。`)
  }
}

function sanitizeSwimmerState(sw, fallbackLaneNo, cfgSw) {
  return {
    slotId: cfgSw.slotId,
    swimmerId: cfgSw.swimmerId || null,
    name: cfgSw.name,
    laneNo: fallbackLaneNo,
    order: cfgSw.order,
    round: Number.isSafeInteger(sw?.round) && sw.round >= 0 ? sw.round : 0,
    phase: ALLOWED_SWIMMER_PHASE.has(sw?.phase) ? sw.phase : 'WAITING',
    dueMs: Number.isSafeInteger(sw?.dueMs) && sw.dueMs >= 0 ? sw.dueMs : null,
    startMs: Number.isSafeInteger(sw?.startMs) && sw.startMs >= 0 ? sw.startMs : null,
    lastTouchMs: Number.isSafeInteger(sw?.lastTouchMs) && sw.lastTouchMs >= 0 ? sw.lastTouchMs : null,
    withdrawn: sw?.withdrawn === true || sw?.phase === 'WITHDRAWN',
    departureCount: Number.isSafeInteger(sw?.departureCount) && sw.departureCount >= 0 ? sw.departureCount : 0
  }
}

function sanitizeRecord(rec) {
  const status = rec?.status === RECORD_STATUS.VALID ? RECORD_STATUS.VALID : RECORD_STATUS.SKIPPED
  return {
    recordId: cleanString(rec?.recordId),
    actionId: cleanString(rec?.actionId),
    laneNo: Number.isSafeInteger(rec?.laneNo) ? rec.laneNo : 1,
    slotId: cleanString(rec?.slotId),
    swimmerId: cleanString(rec?.swimmerId) || null,
    name: cleanString(rec?.name),
    order: Number.isSafeInteger(rec?.order) && rec.order >= 0 ? rec.order : 0,
    round: Number.isSafeInteger(rec?.round) && rec.round >= 1 ? rec.round : 1,
    status,
    distanceMeters: status === RECORD_STATUS.VALID && Number.isSafeInteger(rec?.distanceMeters) && rec.distanceMeters > 0
      ? rec.distanceMeters
      : 0,
    startMs: Number.isSafeInteger(rec?.startMs) && rec.startMs >= 0 ? rec.startMs : null,
    touchMs: Number.isSafeInteger(rec?.touchMs) && rec.touchMs >= 0 ? rec.touchMs : null,
    netMs: status === RECORD_STATUS.VALID && Number.isSafeInteger(rec?.netMs) && rec.netMs >= 0 ? rec.netMs : null,
    recordedAtMs: Number.isSafeInteger(rec?.recordedAtMs) && rec.recordedAtMs >= 0 ? rec.recordedAtMs : 0
  }
}

function sanitizeLaneForUndo(lane, cfgLane) {
  const swimmers = cfgLane.swimmers.map((cfgSw, idx) => {
    const rawSw = Array.isArray(lane?.swimmers) ? lane.swimmers[idx] : null
    return sanitizeSwimmerState(rawSw, cfgLane.laneNo, cfgSw)
  })
  return {
    laneNo: cfgLane.laneNo,
    label: cfgLane.label,
    round: Number.isSafeInteger(lane?.round) && lane.round >= 0 ? lane.round : 0,
    expectedIds: Array.isArray(lane?.expectedIds) ? lane.expectedIds.filter(id => typeof id === 'string') : [],
    restUntilMs: Number.isSafeInteger(lane?.restUntilMs) && lane.restUntilMs >= 0 ? lane.restUntilMs : null,
    done: lane?.done === true,
    swimmers
  }
}

function sanitizeUndoStack(undoStack, config) {
  if (!Array.isArray(undoStack)) return []
  const result = []
  for (let i = 0; i < undoStack.length; i++) {
    const entry = undoStack[i]
    if (!isPlainObject(entry)) continue
    const laneNo = entry.laneNo
    if (!Number.isSafeInteger(laneNo) || laneNo < 1 || laneNo > config.lanes.length) continue
    const cfgLane = config.lanes[laneNo - 1]
    const counts = {}
    if (isPlainObject(entry.swimmerDepartureCounts)) {
      const keys = Object.keys(entry.swimmerDepartureCounts)
      for (let k = 0; k < keys.length; k++) {
        const slotKey = keys[k]
        if (Number.isSafeInteger(entry.swimmerDepartureCounts[slotKey])) {
          counts[slotKey] = entry.swimmerDepartureCounts[slotKey]
        }
      }
    }
    result.push({
      actionId: cleanString(entry.actionId),
      type: cleanString(entry.type),
      laneNo,
      affectedSlotIds: Array.isArray(entry.affectedSlotIds)
        ? entry.affectedSlotIds.filter(id => typeof id === 'string')
        : [],
      createdRecordIds: Array.isArray(entry.createdRecordIds)
        ? entry.createdRecordIds.filter(id => typeof id === 'string')
        : [],
      triggeredLaneSettlement: entry.triggeredLaneSettlement === true,
      actionActiveMs: Number.isSafeInteger(entry.actionActiveMs) && entry.actionActiveMs >= 0 ? entry.actionActiveMs : 0,
      laneRoundAtAction: Number.isSafeInteger(entry.laneRoundAtAction) && entry.laneRoundAtAction >= 0 ? entry.laneRoundAtAction : 0,
      swimmerDepartureCounts: counts,
      prevLaneState: sanitizeLaneForUndo(entry.prevLaneState, cfgLane),
      prevSessionStatus: ALLOWED_SESSION_STATUS.has(entry.prevSessionStatus) ? entry.prevSessionStatus : 'RUNNING'
    })
  }
  return result
}

function sanitizeSnapshot(rawSnapshot) {
  if (!isPlainObject(rawSnapshot)) {
    throw new Error('间歇快照必须是对象。')
  }
  assertNoForbiddenKeys(rawSnapshot, '间歇快照')

  const config = normalizeIntervalConfig(rawSnapshot.config)
  if (!ALLOWED_SESSION_STATUS.has(rawSnapshot.status)) {
    throw new Error('间歇快照包含非法的会话状态。')
  }
  if (!Number.isSafeInteger(rawSnapshot.activeMs) || rawSnapshot.activeMs < 0) {
    throw new Error('间歇快照 activeMs 必须是非负整数。')
  }
  if (!Number.isSafeInteger(rawSnapshot.revision) || rawSnapshot.revision < 0) {
    throw new Error('间歇快照 revision 必须是非负整数。')
  }
  if (!Number.isSafeInteger(rawSnapshot.scheduleVersion) || rawSnapshot.scheduleVersion < 0) {
    throw new Error('间歇快照 scheduleVersion 必须是非负整数。')
  }
  if (!Array.isArray(rawSnapshot.lanes) || rawSnapshot.lanes.length !== config.laneCount) {
    throw new Error('间歇快照泳道数据与配置不匹配。')
  }

  const lanes = config.lanes.map((cfgLane, idx) => sanitizeLaneForUndo(rawSnapshot.lanes[idx], cfgLane))
  const records = Array.isArray(rawSnapshot.records) ? rawSnapshot.records.map(sanitizeRecord) : []
  const undoStack = sanitizeUndoStack(rawSnapshot.undoStack, config)

  let clockFault = null
  if (isPlainObject(rawSnapshot.clockFault)) {
    clockFault = {
      code: cleanString(rawSnapshot.clockFault.code) || 'clock-fault',
      reason: cleanString(rawSnapshot.clockFault.reason) || 'clock-fault',
      frozenActiveMs: Number.isSafeInteger(rawSnapshot.clockFault.frozenActiveMs)
        ? rawSnapshot.clockFault.frozenActiveMs
        : rawSnapshot.activeMs
    }
  }

  const plainConfig = {
    laneCount: config.laneCount,
    repetitions: config.repetitions,
    distanceMeters: config.distanceMeters,
    restMode: config.restMode,
    restSeconds: config.restSeconds,
    restMs: config.restMs,
    staggerSeconds: config.staggerSeconds,
    staggerMs: config.staggerMs,
    lanes: config.lanes.map(l => ({
      laneNo: l.laneNo,
      label: l.label,
      swimmers: l.swimmers.map(s => ({
        slotId: s.slotId,
        swimmerId: s.swimmerId,
        name: s.name,
        order: s.order
      }))
    }))
  }

  const sanitized = {
    schemaVersion: 1,
    sessionId: cleanString(rawSnapshot.sessionId),
    status: rawSnapshot.status,
    activeMs: rawSnapshot.activeMs,
    revision: rawSnapshot.revision,
    scheduleVersion: rawSnapshot.scheduleVersion,
    clockFault,
    pauseReason: cleanString(rawSnapshot.pauseReason),
    pausedAtMs: Number.isSafeInteger(rawSnapshot.pausedAtMs) && rawSnapshot.pausedAtMs >= 0 ? rawSnapshot.pausedAtMs : null,
    config: plainConfig,
    lanes,
    records,
    undoStack,
    nextRecordSeq: Number.isSafeInteger(rawSnapshot.nextRecordSeq) && rawSnapshot.nextRecordSeq >= 1
      ? rawSnapshot.nextRecordSeq
      : records.length + 1,
    nextActionSeq: Number.isSafeInteger(rawSnapshot.nextActionSeq) && rawSnapshot.nextActionSeq >= 1
      ? rawSnapshot.nextActionSeq
      : 1
  }

  assertNoForbiddenKeys(sanitized, '裁剪后的间歇快照')
  return sanitized
}

function sanitizePreferences(rawPrefs) {
  if (!isPlainObject(rawPrefs)) {
    throw new Error('间歇偏好设置必须是对象。')
  }
  assertNoForbiddenKeys(rawPrefs, '间歇偏好设置')

  const out = {}
  if (Number.isSafeInteger(rawPrefs.laneCount) && rawPrefs.laneCount >= CONFIG_LIMITS.MIN_LANES && rawPrefs.laneCount <= CONFIG_LIMITS.MAX_LANES) {
    out.laneCount = rawPrefs.laneCount
  }
  if (Number.isSafeInteger(rawPrefs.repetitions) && rawPrefs.repetitions >= CONFIG_LIMITS.MIN_REPETITIONS && rawPrefs.repetitions <= CONFIG_LIMITS.MAX_REPETITIONS) {
    out.repetitions = rawPrefs.repetitions
  }
  if (Number.isSafeInteger(rawPrefs.distanceMeters) && rawPrefs.distanceMeters >= CONFIG_LIMITS.MIN_DISTANCE_METERS && rawPrefs.distanceMeters <= CONFIG_LIMITS.MAX_DISTANCE_METERS) {
    out.distanceMeters = rawPrefs.distanceMeters
  }
  if (rawPrefs.restMode === REST_MODES.INDIVIDUAL || rawPrefs.restMode === REST_MODES.LANE || rawPrefs.restMode === REST_MODES.ALL_LANES_SYNC) {
    out.restMode = rawPrefs.restMode
  }
  if (Number.isSafeInteger(rawPrefs.restSeconds) && rawPrefs.restSeconds >= CONFIG_LIMITS.MIN_REST_SECONDS && rawPrefs.restSeconds <= CONFIG_LIMITS.MAX_REST_SECONDS) {
    out.restSeconds = rawPrefs.restSeconds
  }
  if (Number.isSafeInteger(rawPrefs.staggerSeconds) && rawPrefs.staggerSeconds >= CONFIG_LIMITS.MIN_STAGGER_SECONDS && rawPrefs.staggerSeconds <= CONFIG_LIMITS.MAX_STAGGER_SECONDS) {
    out.staggerSeconds = rawPrefs.staggerSeconds
  }
  if (ALLOWED_CUE_MODES.has(rawPrefs.staggerCueMode)) {
    out.staggerCueMode = rawPrefs.staggerCueMode
  }
  if (typeof rawPrefs.announceScore === 'boolean') {
    out.announceScore = rawPrefs.announceScore
  }
  if (typeof rawPrefs.readyCue === 'boolean') {
    out.readyCue = rawPrefs.readyCue
  }
  return out
}

function createIntervalStore({ storage, identity, now = () => Date.now(), maxHistory = DEFAULT_MAX_HISTORY } = {}) {
  assertStorageAdapter(storage)
  const scope = validateIntervalIdentity(identity)
  const historyLimit = Number.isSafeInteger(maxHistory) && maxHistory >= 1 ? maxHistory : DEFAULT_MAX_HISTORY

  const keys = Object.freeze({
    slotA: scope.prefix + 'a',
    slotB: scope.prefix + 'b',
    preferences: scope.prefix + 'preferences',
    historyIndex: scope.prefix + 'history-index',
    archive: sessionId => scope.prefix + 'archive:' + encodeURIComponent(sessionId)
  })

  function readRaw(key) {
    try {
      const value = storage.getStorageSync(key)
      return typeof value === 'string' && value.length > 0 ? value : null
    } catch (err) {
      return null
    }
  }

  function writeAndVerify(key, envelope) {
    const serialized = JSON.stringify(envelope)
    storage.setStorageSync(key, serialized)
    const readBack = storage.getStorageSync(key)
    if (readBack !== serialized) {
      return { ok: false, reason: 'READBACK_MISMATCH', bytes: utf8ByteLength(serialized) }
    }
    const parsed = JSON.parse(readBack)
    const payloadJson = JSON.stringify(parsed.payload)
    if (
      parsed.schemaVersion !== 1 ||
      parsed.scopeKey !== scope.scopeKey ||
      parsed.checksum !== computeContentHash(payloadJson) ||
      hasForbiddenKey(parsed)
    ) {
      return { ok: false, reason: 'READBACK_INVALID', bytes: utf8ByteLength(serialized) }
    }
    return { ok: true, bytes: utf8ByteLength(serialized) }
  }

  function parseEnvelope(raw) {
    if (!raw) return { state: 'missing', doc: null }
    try {
      const doc = JSON.parse(raw)
      if (!isPlainObject(doc) || doc.schemaVersion !== 1) return { state: 'corrupted', doc: null }
      if (doc.scopeKey !== scope.scopeKey) return { state: 'corrupted', doc: null }
      if (hasForbiddenKey(doc)) return { state: 'corrupted', doc: null }
      if (!isPlainObject(doc.payload) && !Array.isArray(doc.payload)) return { state: 'corrupted', doc: null }
      const expectedHash = computeContentHash(JSON.stringify(doc.payload))
      if (doc.checksum !== expectedHash) return { state: 'corrupted', doc: null }
      return { state: 'valid', doc }
    } catch (err) {
      return { state: 'corrupted', doc: null }
    }
  }

  function readSlot(slotName) {
    const key = slotName === 'a' ? keys.slotA : keys.slotB
    const parsed = parseEnvelope(readRaw(key))
    if (parsed.state !== 'valid') return { slot: slotName, state: parsed.state, doc: null }
    const doc = parsed.doc
    if (
      !Number.isSafeInteger(doc.revision) ||
      doc.revision < 0 ||
      !Number.isSafeInteger(doc.slotSeq) ||
      doc.slotSeq < 0 ||
      !isPlainObject(doc.payload) ||
      doc.payload.revision !== doc.revision
    ) {
      return { slot: slotName, state: 'corrupted', doc: null }
    }
    try {
      normalizeIntervalConfig(doc.payload.config)
    } catch (err) {
      return { slot: slotName, state: 'corrupted', doc: null }
    }
    return { slot: slotName, state: 'valid', doc }
  }

  function compareDocs(a, b) {
    if (a.revision !== b.revision) return a.revision - b.revision
    if (a.slotSeq !== b.slotSeq) return a.slotSeq - b.slotSeq
    return (a.savedAtMs || 0) - (b.savedAtMs || 0)
  }

  function saveActiveSnapshot(rawSnapshot) {
    const sanitized = sanitizeSnapshot(rawSnapshot)
    const slotA = readSlot('a')
    const slotB = readSlot('b')

    let targetSlot = 'a'
    let nextSlotSeq = 1
    if (slotA.state === 'valid' && slotB.state === 'valid') {
      nextSlotSeq = Math.max(slotA.doc.slotSeq, slotB.doc.slotSeq) + 1
      targetSlot = compareDocs(slotA.doc, slotB.doc) <= 0 ? 'a' : 'b'
    } else if (slotA.state === 'valid') {
      nextSlotSeq = slotA.doc.slotSeq + 1
      targetSlot = 'b'
    } else if (slotB.state === 'valid') {
      nextSlotSeq = slotB.doc.slotSeq + 1
      targetSlot = 'a'
    }

    const savedAtMs = Number(now()) || 0
    const envelope = {
      schemaVersion: 1,
      scopeKey: scope.scopeKey,
      revision: sanitized.revision,
      slotSeq: nextSlotSeq,
      savedAtMs,
      checksum: computeContentHash(JSON.stringify(sanitized)),
      payload: sanitized
    }

    const targetKey = targetSlot === 'a' ? keys.slotA : keys.slotB
    const verify = writeAndVerify(targetKey, envelope)
    if (!verify.ok) {
      return {
        ok: false,
        reason: verify.reason,
        slot: targetSlot,
        key: targetKey
      }
    }

    return {
      ok: true,
      slot: targetSlot,
      key: targetKey,
      revision: sanitized.revision,
      slotSeq: nextSlotSeq,
      savedAtMs,
      bytes: verify.bytes
    }
  }

  function loadActiveSnapshot() {
    const slotA = readSlot('a')
    const slotB = readSlot('b')

    if (slotA.state === 'valid' && slotB.state === 'valid') {
      const winner = compareDocs(slotA.doc, slotB.doc) >= 0 ? slotA : slotB
      return {
        ok: true,
        slot: winner.slot,
        fallback: false,
        corruptedSlot: null,
        revision: winner.doc.revision,
        slotSeq: winner.doc.slotSeq,
        savedAtMs: winner.doc.savedAtMs,
        snapshot: winner.doc.payload
      }
    }
    if (slotA.state === 'valid') {
      return {
        ok: true,
        slot: 'a',
        fallback: slotB.state === 'corrupted',
        corruptedSlot: slotB.state === 'corrupted' ? 'b' : null,
        revision: slotA.doc.revision,
        slotSeq: slotA.doc.slotSeq,
        savedAtMs: slotA.doc.savedAtMs,
        snapshot: slotA.doc.payload
      }
    }
    if (slotB.state === 'valid') {
      return {
        ok: true,
        slot: 'b',
        fallback: slotA.state === 'corrupted',
        corruptedSlot: slotA.state === 'corrupted' ? 'a' : null,
        revision: slotB.doc.revision,
        slotSeq: slotB.doc.slotSeq,
        savedAtMs: slotB.doc.savedAtMs,
        snapshot: slotB.doc.payload
      }
    }
    if (slotA.state === 'missing' && slotB.state === 'missing') {
      return {
        ok: true,
        slot: null,
        fallback: false,
        corruptedSlot: null,
        revision: null,
        snapshot: null
      }
    }
    return {
      ok: false,
      reason: 'ALL_SLOTS_CORRUPTED',
      slot: null,
      fallback: false,
      corruptedSlot: 'ab',
      revision: null,
      snapshot: null
    }
  }

  function clearActiveSnapshot() {
    storage.removeStorageSync(keys.slotA)
    storage.removeStorageSync(keys.slotB)
    return { ok: true }
  }

  function savePreferences(rawPrefs) {
    const sanitized = sanitizePreferences(rawPrefs)
    const savedAtMs = Number(now()) || 0
    const envelope = {
      schemaVersion: 1,
      scopeKey: scope.scopeKey,
      savedAtMs,
      checksum: computeContentHash(JSON.stringify(sanitized)),
      payload: sanitized
    }
    const verify = writeAndVerify(keys.preferences, envelope)
    if (!verify.ok) return { ok: false, reason: verify.reason }
    return { ok: true, preferences: sanitized, bytes: verify.bytes }
  }

  function loadPreferences() {
    const parsed = parseEnvelope(readRaw(keys.preferences))
    if (parsed.state === 'missing') return { ok: true, preferences: null }
    if (parsed.state !== 'valid') return { ok: false, reason: 'CORRUPTED', preferences: null }
    return { ok: true, preferences: parsed.doc.payload, savedAtMs: parsed.doc.savedAtMs }
  }

  function listHistory() {
    const parsed = parseEnvelope(readRaw(keys.historyIndex))
    if (parsed.state === 'missing') return []
    if (parsed.state !== 'valid' || !Array.isArray(parsed.doc.payload)) return []
    return parsed.doc.payload.slice()
  }

  function archiveSession(rawSnapshot, rawMeta = {}) {
    if (rawMeta !== undefined && rawMeta !== null) {
      if (!isPlainObject(rawMeta)) throw new Error('归档元数据必须是对象。')
      assertNoForbiddenKeys(rawMeta, '归档元数据')
    }
    const sanitized = sanitizeSnapshot(rawSnapshot)
    const hasMetaSessionId = isPlainObject(rawMeta) && Object.prototype.hasOwnProperty.call(rawMeta, 'sessionId')
    const sessionId = hasMetaSessionId ? cleanString(rawMeta.sessionId) : sanitized.sessionId
    if (!sessionId || sessionId === PLACEHOLDER_SESSION_ID) {
      throw new Error('归档需要有效的唯一 sessionId，禁止空值或默认占位符 interval-session。')
    }
    sanitized.sessionId = sessionId

    const savedAtMs = Number(now()) || 0
    const summary = summarizeIntervalRecords(sanitized)
    const entry = {
      sessionId,
      savedAtMs,
      title: cleanString(rawMeta?.title) || `${sanitized.config.laneCount}道×${sanitized.config.repetitions}趟×${sanitized.config.distanceMeters}m`,
      restMode: sanitized.config.restMode,
      laneCount: sanitized.config.laneCount,
      repetitions: sanitized.config.repetitions,
      distanceMeters: sanitized.config.distanceMeters,
      activeMs: sanitized.activeMs,
      validCount: summary.overall.validCount,
      skippedCount: summary.overall.skippedCount,
      totalDistanceMeters: summary.overall.totalDistanceMeters
    }

    const archivePayload = {
      entry,
      snapshot: sanitized
    }
    const archiveEnvelope = {
      schemaVersion: 1,
      scopeKey: scope.scopeKey,
      savedAtMs,
      checksum: computeContentHash(JSON.stringify(archivePayload)),
      payload: archivePayload
    }

    const archiveKey = keys.archive(sessionId)
    const archiveVerify = writeAndVerify(archiveKey, archiveEnvelope)
    if (!archiveVerify.ok) {
      return { ok: false, reason: archiveVerify.reason, sessionId }
    }

    const existing = listHistory().filter(item => item && item.sessionId !== sessionId)
    const nextIndex = [entry].concat(existing)
    const evicted = nextIndex.slice(historyLimit)
    const trimmedIndex = nextIndex.slice(0, historyLimit)

    const indexEnvelope = {
      schemaVersion: 1,
      scopeKey: scope.scopeKey,
      savedAtMs,
      checksum: computeContentHash(JSON.stringify(trimmedIndex)),
      payload: trimmedIndex
    }
    const indexVerify = writeAndVerify(keys.historyIndex, indexEnvelope)
    if (!indexVerify.ok) {
      return { ok: false, reason: indexVerify.reason, sessionId }
    }

    for (let i = 0; i < evicted.length; i++) {
      if (evicted[i] && evicted[i].sessionId) {
        storage.removeStorageSync(keys.archive(evicted[i].sessionId))
      }
    }

    return {
      ok: true,
      sessionId,
      key: archiveKey,
      entry,
      bytes: archiveVerify.bytes
    }
  }

  function loadArchive(sessionId) {
    const cleanId = cleanString(sessionId)
    if (!cleanId) return { ok: false, reason: 'INVALID_SESSION_ID', archive: null }
    const parsed = parseEnvelope(readRaw(keys.archive(cleanId)))
    if (parsed.state === 'missing') return { ok: true, archive: null }
    if (parsed.state !== 'valid') return { ok: false, reason: 'CORRUPTED', archive: null }
    return {
      ok: true,
      archive: parsed.doc.payload,
      savedAtMs: parsed.doc.savedAtMs
    }
  }

  function deleteArchive(sessionId) {
    const cleanId = cleanString(sessionId)
    if (!cleanId) return { ok: false, reason: 'INVALID_SESSION_ID' }
    storage.removeStorageSync(keys.archive(cleanId))
    const nextIndex = listHistory().filter(item => item && item.sessionId !== cleanId)
    const savedAtMs = Number(now()) || 0
    const indexEnvelope = {
      schemaVersion: 1,
      scopeKey: scope.scopeKey,
      savedAtMs,
      checksum: computeContentHash(JSON.stringify(nextIndex)),
      payload: nextIndex
    }
    const verify = writeAndVerify(keys.historyIndex, indexEnvelope)
    return { ok: verify.ok }
  }

  return {
    scope,
    keys,
    saveActiveSnapshot,
    loadActiveSnapshot,
    clearActiveSnapshot,
    savePreferences,
    loadPreferences,
    archiveSession,
    listHistory,
    loadArchive,
    deleteArchive
  }
}

module.exports = {
  INTERVAL_STORAGE_PREFIX,
  ALLOWED_ROLES,
  FORBIDDEN_KEYS,
  validateIntervalIdentity,
  buildIntervalScopeKey,
  buildIntervalScopePrefix,
  createIntervalStore
}
