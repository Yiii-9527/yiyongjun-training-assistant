const SCHEMA_VERSION = 1
const SUPPORTED_MODE = 'send-off'

const MIN_LANES = 1
const MAX_LANES = 4
const MIN_SWIMMERS = 1
const MAX_SWIMMERS = 12
const MAX_SETS = 12
const MIN_REPETITIONS = 1
const MAX_REPETITIONS = 99

const STAGGER_PRESETS_MS = Object.freeze([0, 5000, 10000, 15000])
const STAGGER_STEP_MS = 1000
const MIN_STAGGER_MS = 0
const MAX_STAGGER_MS = 300000

const PERIOD_PRESETS_MS = Object.freeze([45000, 60000, 90000, 105000, 120000, 150000])
const PERIOD_STEP_MS = 5000
const MIN_PERIOD_MS = 5000
const MAX_PERIOD_MS = 3600000

const DISTANCE_PRESETS = Object.freeze([null, 25, 50, 100, 200, 400])
const MIN_DISTANCE_METERS = 1
const MAX_DISTANCE_METERS = Number.MAX_SAFE_INTEGER

const REST_PRESETS = Object.freeze([0, 30000, 60000, 120000, null])
const COUNTDOWN_OPTIONS_SEC = Object.freeze([0, 3, 5, 10])
const STAGGER_CUE_MODES = Object.freeze([
  'countdown_all',
  'countdown_first_wave',
  'whistle_only',
  'silent'
])
const SOUND_POLICIES = Object.freeze(['focus', 'all'])
const SET_SYNC_MODES = Object.freeze(['synchronized', 'independent'])
const TOUCH_SCOPES = Object.freeze(['all_lanes', 'focus_lane'])
const GRACE_OPTIONS_MS = Object.freeze([5000, 10000, 15000, 20000, null])
const CLOCK_DISPLAY_MODES = Object.freeze(['elapsed', 'remaining'])

const UNSUPPORTED_INTERVAL_MSG = '间歇模式将在 v2.0.17 开放，当前仅开放包干模式。'
const UNSUPPORTED_MODE_MSG = '当前训练模式暂未开放。'

function cleanText(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function isFiniteSafeInt(value) {
  return typeof value === 'number' && Number.isFinite(value) && Number.isSafeInteger(value)
}

function splitPeriodMs(periodMs) {
  const safe = isFiniteSafeInt(periodMs) && periodMs >= 0 ? periodMs : 90000
  const minutes = Math.floor(safe / 60000)
  const seconds = Math.floor((safe % 60000) / 1000)
  const millis = safe % 1000
  return { minutes, seconds, millis }
}

function parsePeriodInputs(minutesRaw, secondsRaw, millisRaw = 0) {
  const parsePart = (val, label, max) => {
    const s = typeof val === 'string' ? val.trim() : String(val ?? '').trim()
    if (!/^\d+$/.test(s)) return { ok: false, message: `${label}须为整数。` }
    const n = Number(s)
    if (!Number.isSafeInteger(n) || n < 0 || n > max) {
      return { ok: false, message: `${label}须在 0–${max} 之间。` }
    }
    return { ok: true, value: n }
  }
  const m = parsePart(minutesRaw, '分钟', 60)
  if (!m.ok) return m
  const sec = parsePart(secondsRaw, '秒', 59)
  if (!sec.ok) return sec
  const msStr = typeof millisRaw === 'string' ? millisRaw.trim() : String(millisRaw ?? '0').trim()
  const msNormalized = msStr === '' ? '0' : msStr
  const ms = parsePart(msNormalized, '毫秒', 999)
  if (!ms.ok) return ms
  const totalMs = m.value * 60000 + sec.value * 1000 + ms.value
  if (totalMs < MIN_PERIOD_MS || totalMs > MAX_PERIOD_MS) {
    return { ok: false, message: '包干周期须在 00:05.000 至 60:00.000 之间。' }
  }
  return { ok: true, periodMs: totalMs }
}

function maskDisplayName(name, slotNo = 1) {
  const clean = cleanText(name)
  const fallback = slotNo + '号'
  if (!clean || clean === fallback) return fallback
  if (clean.includes('*')) return clean
  const chars = Array.from(clean)
  if (chars.length === 1) return '*'
  if (chars.length === 2) return chars[0] + '*'
  return chars[0] + '*'.repeat(chars.length - 2) + chars[chars.length - 1]
}

function createDefaultSlots(swimmerCount) {
  const count = clampSwimmerCount(swimmerCount)
  const slots = []
  for (let i = 1; i <= count; i++) {
    slots.push({ slotNo: i, athleteId: '', name: i + '号', teamId: '' })
  }
  return slots
}

function clampSwimmerCount(value) {
  if (!isFiniteSafeInt(value)) return 4
  if (value < MIN_SWIMMERS) return MIN_SWIMMERS
  if (value > MAX_SWIMMERS) return MAX_SWIMMERS
  return value
}

function createDefaultLane(laneNo = 1, source = null) {
  const swimmerCount = source ? clampSwimmerCount(source.swimmerCount) : 4
  const staggerMs = source && isFiniteSafeInt(source.staggerMs) && source.staggerMs >= MIN_STAGGER_MS && source.staggerMs <= MAX_STAGGER_MS
    ? source.staggerMs
    : 5000
  return {
    laneNo,
    label: laneNo + '道',
    swimmerCount,
    staggerMs,
    slots: createDefaultSlots(swimmerCount)
  }
}

function createDefaultSet(setNo = 1, source = null) {
  const distanceMeters = source && (source.distanceMeters === null ||
    (isFiniteSafeInt(source.distanceMeters) && source.distanceMeters >= MIN_DISTANCE_METERS && source.distanceMeters <= MAX_DISTANCE_METERS))
    ? source.distanceMeters
    : 50
  const periodMs = source && isFiniteSafeInt(source.periodMs) && source.periodMs >= MIN_PERIOD_MS && source.periodMs <= MAX_PERIOD_MS
    ? source.periodMs
    : 90000
  const repetitions = source && (source.repetitions === null ||
    (isFiniteSafeInt(source.repetitions) && source.repetitions >= MIN_REPETITIONS && source.repetitions <= MAX_REPETITIONS))
    ? source.repetitions
    : 10
  const restMs = source && (source.restMs === null || REST_PRESETS.includes(source.restMs) || (isFiniteSafeInt(source.restMs) && source.restMs >= 0 && source.restMs <= 3600000))
    ? source.restMs
    : 30000
  const laneOverrides = {}
  if (source && source.laneOverrides && typeof source.laneOverrides === 'object') {
    Object.keys(source.laneOverrides).forEach(key => {
      const ov = sanitizeOverride(source.laneOverrides[key])
      if (ov) laneOverrides[key] = ov
    })
  }
  return {
    setId: 'set-' + setNo,
    setNo,
    distanceMeters,
    periodMs,
    repetitions,
    restMs,
    laneOverrides
  }
}

function createDefaultConfig() {
  return {
    schemaVersion: SCHEMA_VERSION,
    mode: SUPPORTED_MODE,
    lanes: [createDefaultLane(1)],
    sets: [createDefaultSet(1)],
    countdownSec: 3,
    readyCue: true,
    staggerCueMode: 'countdown_all',
    announceScore: true,
    multiLaneSoundPolicy: 'focus',
    setSyncMode: 'synchronized',
    touchScope: 'all_lanes',
    graceMs: 10000,
    clockDisplay: 'elapsed'
  }
}

function cloneConfig(config) {
  return JSON.parse(JSON.stringify(config))
}

function sanitizeOverride(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const out = {}
  if (Object.prototype.hasOwnProperty.call(raw, 'periodMs') && raw.periodMs !== undefined) {
    if (isFiniteSafeInt(raw.periodMs) && raw.periodMs >= MIN_PERIOD_MS && raw.periodMs <= MAX_PERIOD_MS) {
      out.periodMs = raw.periodMs
    }
  }
  if (Object.prototype.hasOwnProperty.call(raw, 'repetitions') && raw.repetitions !== undefined) {
    if (raw.repetitions === null) out.repetitions = null
    else if (isFiniteSafeInt(raw.repetitions) && raw.repetitions >= MIN_REPETITIONS && raw.repetitions <= MAX_REPETITIONS) {
      out.repetitions = raw.repetitions
    }
  }
  if (Object.prototype.hasOwnProperty.call(raw, 'distanceMeters') && raw.distanceMeters !== undefined) {
    if (raw.distanceMeters === null) out.distanceMeters = null
    else if (isFiniteSafeInt(raw.distanceMeters) && raw.distanceMeters >= MIN_DISTANCE_METERS && raw.distanceMeters <= MAX_DISTANCE_METERS) {
      out.distanceMeters = raw.distanceMeters
    }
  }
  if (Object.prototype.hasOwnProperty.call(raw, 'restMs') && raw.restMs !== undefined) {
    if (raw.restMs === null) out.restMs = null
    else if (isFiniteSafeInt(raw.restMs) && raw.restMs >= 0 && raw.restMs <= 3600000) {
      out.restMs = raw.restMs
    }
  }
  return Object.keys(out).length ? out : null
}

function validateRouteMode(rawMode) {
  if (rawMode === undefined || rawMode === null || String(rawMode).trim() === '') {
    return { ok: true, mode: SUPPORTED_MODE, message: '' }
  }
  const normalized = String(rawMode).trim()
  if (normalized === SUPPORTED_MODE) {
    return { ok: true, mode: SUPPORTED_MODE, message: '' }
  }
  if (normalized === 'interval') {
    return { ok: false, mode: 'interval', code: 'UNSUPPORTED_MODE', message: UNSUPPORTED_INTERVAL_MSG }
  }
  return { ok: false, mode: normalized, code: 'UNSUPPORTED_MODE', message: UNSUPPORTED_MODE_MSG }
}

function effectiveStaggerMs(lane) {
  if (!lane || lane.swimmerCount <= 1) return 0
  return isFiniteSafeInt(lane.staggerMs) && lane.staggerMs > 0 ? lane.staggerMs : 0
}

function resolveLaneSetSpec(config, setIndex, laneNo) {
  const setItem = config.sets[setIndex]
  const lane = config.lanes[laneNo - 1]
  if (!setItem || !lane) return null
  const ov = (setItem.laneOverrides && setItem.laneOverrides[String(laneNo)]) || {}
  return {
    setIndex,
    setNo: setItem.setNo,
    setId: setItem.setId,
    distanceMeters: Object.prototype.hasOwnProperty.call(ov, 'distanceMeters') ? ov.distanceMeters : setItem.distanceMeters,
    periodMs: Object.prototype.hasOwnProperty.call(ov, 'periodMs') ? ov.periodMs : setItem.periodMs,
    repetitions: Object.prototype.hasOwnProperty.call(ov, 'repetitions') ? ov.repetitions : setItem.repetitions,
    restMs: Object.prototype.hasOwnProperty.call(ov, 'restMs') ? ov.restMs : setItem.restMs,
    laneNo: lane.laneNo,
    laneLabel: lane.label || (lane.laneNo + '道'),
    swimmerCount: lane.swimmerCount,
    staggerMs: effectiveStaggerMs(lane)
  }
}

function hasNonFiniteNumber(value) {
  if (typeof value === 'number') return !Number.isFinite(value)
  if (!value || typeof value !== 'object') return false
  if (Array.isArray(value)) return value.some(hasNonFiniteNumber)
  return Object.keys(value).some(key => hasNonFiniteNumber(value[key]))
}

function validateDrillConfig(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, code: 'INVALID_CONFIG', message: '配置格式无效。' }
  }
  if (hasNonFiniteNumber(raw)) {
    return { ok: false, code: 'NON_FINITE_NUMBER', message: '配置包含非法数值（不允许 Infinity 或 NaN）。' }
  }
  if (raw.mode !== SUPPORTED_MODE) {
    return {
      ok: false,
      code: 'UNSUPPORTED_MODE',
      message: raw.mode === 'interval' ? UNSUPPORTED_INTERVAL_MSG : UNSUPPORTED_MODE_MSG
    }
  }
  if (raw.schemaVersion !== SCHEMA_VERSION) {
    return { ok: false, code: 'INVALID_SCHEMA', message: '配置版本不受支持。' }
  }
  if (!Array.isArray(raw.lanes) || raw.lanes.length < MIN_LANES || raw.lanes.length > MAX_LANES) {
    return { ok: false, code: 'INVALID_LANES', message: '泳道数量须在 1–4 道之间。' }
  }
  const seenAthletes = new Set()
  for (let i = 0; i < raw.lanes.length; i++) {
    const lane = raw.lanes[i]
    if (!lane || lane.laneNo !== i + 1) {
      return { ok: false, code: 'INVALID_LANE_NO', message: '泳道编号不连续。' }
    }
    if (!isFiniteSafeInt(lane.swimmerCount) || lane.swimmerCount < MIN_SWIMMERS || lane.swimmerCount > MAX_SWIMMERS) {
      return { ok: false, code: 'INVALID_SWIMMER_COUNT', message: '每道人数须在 1–12 人之间。' }
    }
    if (!isFiniteSafeInt(lane.staggerMs) || lane.staggerMs < MIN_STAGGER_MS || lane.staggerMs > MAX_STAGGER_MS) {
      return { ok: false, code: 'INVALID_STAGGER', message: '错峰间隔不合法。' }
    }
    if (!Array.isArray(lane.slots) || lane.slots.length !== lane.swimmerCount) {
      return { ok: false, code: 'INVALID_SLOTS', message: '泳道队员号位数量不匹配。' }
    }
    for (let j = 0; j < lane.slots.length; j++) {
      const slot = lane.slots[j]
      if (!slot || slot.slotNo !== j + 1 || typeof slot.name !== 'string') {
        return { ok: false, code: 'INVALID_SLOT', message: '队员号位数据无效。' }
      }
      const athleteId = cleanText(slot.athleteId)
      if (athleteId) {
        if (seenAthletes.has(athleteId)) {
          return { ok: false, code: 'DUPLICATE_SWIMMER', message: '同一运动员不能跨泳道或重复分配。' }
        }
        seenAthletes.add(athleteId)
      }
    }
  }
  if (!Array.isArray(raw.sets) || raw.sets.length < 1 || raw.sets.length > MAX_SETS) {
    return { ok: false, code: 'INVALID_SETS', message: '组数须在 1–12 组之间。' }
  }
  for (let i = 0; i < raw.sets.length; i++) {
    const s = raw.sets[i]
    if (!s || !isFiniteSafeInt(s.periodMs) || s.periodMs < MIN_PERIOD_MS || s.periodMs > MAX_PERIOD_MS) {
      return { ok: false, code: 'INVALID_PERIOD', message: '包干周期须在 5 秒至 60 分钟之间。' }
    }
    if (s.repetitions !== null && (!isFiniteSafeInt(s.repetitions) || s.repetitions < MIN_REPETITIONS || s.repetitions > MAX_REPETITIONS)) {
      return { ok: false, code: 'INVALID_REPETITIONS', message: '趟数须为 1–99 整数或无限循环（null）。' }
    }
    if (s.distanceMeters !== null && (!isFiniteSafeInt(s.distanceMeters) || s.distanceMeters < MIN_DISTANCE_METERS)) {
      return { ok: false, code: 'INVALID_DISTANCE', message: '距离须为空或正整数米数。' }
    }
    if (s.restMs !== null && (!isFiniteSafeInt(s.restMs) || s.restMs < 0 || s.restMs > 3600000)) {
      return { ok: false, code: 'INVALID_REST', message: '组间休整须为非负整数毫秒或手动继续（null）。' }
    }
    if (s.laneOverrides && typeof s.laneOverrides === 'object') {
      for (const key of Object.keys(s.laneOverrides)) {
        const laneNo = Number(key)
        if (!Number.isInteger(laneNo) || laneNo < 1 || laneNo > raw.lanes.length) {
          return { ok: false, code: 'INVALID_OVERRIDE_LANE', message: '差异覆盖引用了不存在的泳道。' }
        }
        const ov = s.laneOverrides[key]
        if (!ov || typeof ov !== 'object') {
          return { ok: false, code: 'INVALID_OVERRIDE', message: '泳道差异覆盖格式无效。' }
        }
        if (Object.prototype.hasOwnProperty.call(ov, 'periodMs') && ov.periodMs !== undefined &&
          (!isFiniteSafeInt(ov.periodMs) || ov.periodMs < MIN_PERIOD_MS || ov.periodMs > MAX_PERIOD_MS)) {
          return { ok: false, code: 'INVALID_OVERRIDE_PERIOD', message: '泳道包干周期无效。' }
        }
        if (Object.prototype.hasOwnProperty.call(ov, 'repetitions') && ov.repetitions !== undefined &&
          ov.repetitions !== null && (!isFiniteSafeInt(ov.repetitions) || ov.repetitions < MIN_REPETITIONS || ov.repetitions > MAX_REPETITIONS)) {
          return { ok: false, code: 'INVALID_OVERRIDE_REPS', message: '泳道趟数无效。' }
        }
        if (Object.prototype.hasOwnProperty.call(ov, 'distanceMeters') && ov.distanceMeters !== undefined &&
          ov.distanceMeters !== null && (!isFiniteSafeInt(ov.distanceMeters) || ov.distanceMeters < MIN_DISTANCE_METERS || ov.distanceMeters > MAX_DISTANCE_METERS)) {
          return { ok: false, code: 'INVALID_OVERRIDE_DISTANCE', message: '泳道距离无效。' }
        }
        if (Object.prototype.hasOwnProperty.call(ov, 'restMs') && ov.restMs !== undefined &&
          ov.restMs !== null && (!isFiniteSafeInt(ov.restMs) || ov.restMs < 0 || ov.restMs > 3600000)) {
          return { ok: false, code: 'INVALID_OVERRIDE_REST', message: '泳道组间休整无效。' }
        }
      }
    }
  }
  if (!COUNTDOWN_OPTIONS_SEC.includes(raw.countdownSec)) {
    return { ok: false, code: 'INVALID_COUNTDOWN', message: '准备倒计时选项无效。' }
  }
  if (typeof raw.readyCue !== 'boolean') {
    return { ok: false, code: 'INVALID_READY_CUE', message: '准备提示音开关无效。' }
  }
  if (!STAGGER_CUE_MODES.includes(raw.staggerCueMode)) {
    return { ok: false, code: 'INVALID_CUE_MODE', message: '错峰发令声效选项无效。' }
  }
  if (typeof raw.announceScore !== 'boolean') {
    return { ok: false, code: 'INVALID_ANNOUNCE', message: '成绩播报开关无效。' }
  }
  if (!SOUND_POLICIES.includes(raw.multiLaneSoundPolicy)) {
    return { ok: false, code: 'INVALID_SOUND_POLICY', message: '多道发声策略无效。' }
  }
  if (!SET_SYNC_MODES.includes(raw.setSyncMode)) {
    return { ok: false, code: 'INVALID_SYNC_MODE', message: '多组衔接节奏选项无效。' }
  }
  if (raw.touchScope !== undefined && !TOUCH_SCOPES.includes(raw.touchScope)) {
    return { ok: false, code: 'INVALID_TOUCH_SCOPE', message: '打点范围选项无效。' }
  }
  if (raw.graceMs !== null && !GRACE_OPTIONS_MS.includes(raw.graceMs)) {
    return { ok: false, code: 'INVALID_GRACE', message: '超时宽限窗选项无效。' }
  }
  if (!CLOCK_DISPLAY_MODES.includes(raw.clockDisplay)) {
    return { ok: false, code: 'INVALID_CLOCK_DISPLAY', message: '主时钟显示模式无效。' }
  }
  return { ok: true, code: '', message: '' }
}

function normalizeDrillConfig(raw) {
  const defaults = createDefaultConfig()
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return defaults
  const seenAthletes = new Set()
  const rawLanes = Array.isArray(raw.lanes) && raw.lanes.length ? raw.lanes.slice(0, MAX_LANES) : defaults.lanes
  const lanes = rawLanes.map((lane, index) => {
    const laneNo = index + 1
    const swimmerCount = clampSwimmerCount(lane?.swimmerCount)
    const staggerMs = isFiniteSafeInt(lane?.staggerMs) && lane.staggerMs >= MIN_STAGGER_MS && lane.staggerMs <= MAX_STAGGER_MS
      ? lane.staggerMs
      : 5000
    const rawSlots = Array.isArray(lane?.slots) ? lane.slots : []
    const slots = []
    for (let j = 0; j < swimmerCount; j++) {
      const slotNo = j + 1
      const item = rawSlots[j]
      let athleteId = cleanText(item?.athleteId)
      let teamId = cleanText(item?.teamId)
      let name = cleanText(item?.name)
      if (athleteId && seenAthletes.has(athleteId)) {
        athleteId = ''
        teamId = ''
        name = ''
      } else if (athleteId) {
        seenAthletes.add(athleteId)
      }
      slots.push({
        slotNo,
        athleteId,
        name: name || (slotNo + '号'),
        teamId: athleteId ? teamId : ''
      })
    }
    return {
      laneNo,
      label: cleanText(lane?.label) || (laneNo + '道'),
      swimmerCount,
      staggerMs,
      slots
    }
  })

  const rawSets = Array.isArray(raw.sets) && raw.sets.length ? raw.sets.slice(0, MAX_SETS) : defaults.sets
  const sets = rawSets.map((s, index) => {
    const setNo = index + 1
    const base = createDefaultSet(setNo, s)
    const laneOverrides = {}
    if (s && s.laneOverrides && typeof s.laneOverrides === 'object') {
      for (const key of Object.keys(s.laneOverrides)) {
        const laneNo = Number(key)
        if (!Number.isInteger(laneNo) || laneNo < 1 || laneNo > lanes.length) continue
        const ov = sanitizeOverride(s.laneOverrides[key])
        if (ov) laneOverrides[String(laneNo)] = ov
      }
    }
    base.setId = cleanText(s?.setId) || ('set-' + setNo)
    base.laneOverrides = laneOverrides
    return base
  })
  if (lanes.length === 1) collapseSingleLaneOverrides(sets)

  return {
    schemaVersion: SCHEMA_VERSION,
    mode: SUPPORTED_MODE,
    lanes,
    sets,
    countdownSec: COUNTDOWN_OPTIONS_SEC.includes(raw.countdownSec) ? raw.countdownSec : defaults.countdownSec,
    readyCue: typeof raw.readyCue === 'boolean' ? raw.readyCue : defaults.readyCue,
    staggerCueMode: STAGGER_CUE_MODES.includes(raw.staggerCueMode) ? raw.staggerCueMode : defaults.staggerCueMode,
    announceScore: typeof raw.announceScore === 'boolean' ? raw.announceScore : defaults.announceScore,
    multiLaneSoundPolicy: SOUND_POLICIES.includes(raw.multiLaneSoundPolicy) ? raw.multiLaneSoundPolicy : defaults.multiLaneSoundPolicy,
    setSyncMode: SET_SYNC_MODES.includes(raw.setSyncMode) ? raw.setSyncMode : defaults.setSyncMode,
    touchScope: TOUCH_SCOPES.includes(raw.touchScope) ? raw.touchScope : defaults.touchScope,
    graceMs: raw.graceMs === null || GRACE_OPTIONS_MS.includes(raw.graceMs) ? raw.graceMs : defaults.graceMs,
    clockDisplay: CLOCK_DISPLAY_MODES.includes(raw.clockDisplay) ? raw.clockDisplay : defaults.clockDisplay
  }
}

function addLane(config, sourceLaneNo = null) {
  const next = cloneConfig(normalizeDrillConfig(config))
  if (next.lanes.length >= MAX_LANES) return next
  const srcIndex = sourceLaneNo >= 1 && sourceLaneNo <= next.lanes.length ? sourceLaneNo - 1 : next.lanes.length - 1
  const srcLane = next.lanes[srcIndex]
  const newLaneNo = next.lanes.length + 1
  next.lanes.push(createDefaultLane(newLaneNo, srcLane))
  next.sets.forEach(s => {
    const srcOv = s.laneOverrides && s.laneOverrides[String(srcLane.laneNo)]
    if (srcOv) {
      if (!s.laneOverrides) s.laneOverrides = {}
      s.laneOverrides[String(newLaneNo)] = { ...srcOv }
    }
  })
  return next
}

function collapseSingleLaneOverrides(sets) {
  if (!Array.isArray(sets)) return
  sets.forEach(s => {
    if (!s || typeof s !== 'object') return
    const ov = s.laneOverrides && s.laneOverrides['1']
    if (ov && typeof ov === 'object') {
      if (Object.prototype.hasOwnProperty.call(ov, 'periodMs') && ov.periodMs !== undefined) s.periodMs = ov.periodMs
      if (Object.prototype.hasOwnProperty.call(ov, 'repetitions') && ov.repetitions !== undefined) s.repetitions = ov.repetitions
      if (Object.prototype.hasOwnProperty.call(ov, 'distanceMeters') && ov.distanceMeters !== undefined) s.distanceMeters = ov.distanceMeters
      if (Object.prototype.hasOwnProperty.call(ov, 'restMs') && ov.restMs !== undefined) s.restMs = ov.restMs
    }
    s.laneOverrides = {}
  })
}

function removeLane(config, laneNo = null) {
  const next = cloneConfig(normalizeDrillConfig(config))
  if (next.lanes.length <= MIN_LANES) return next
  const targetNo = laneNo >= 1 && laneNo <= next.lanes.length ? laneNo : next.lanes.length
  next.lanes.splice(targetNo - 1, 1)
  const indexMap = new Map()
  next.lanes.forEach((lane, i) => {
    const oldNo = lane.laneNo
    const newNo = i + 1
    indexMap.set(oldNo, newNo)
    lane.laneNo = newNo
    lane.label = newNo + '道'
  })
  next.sets.forEach(s => {
    const remapped = {}
    if (s.laneOverrides && typeof s.laneOverrides === 'object') {
      Object.keys(s.laneOverrides).forEach(key => {
        const oldNo = Number(key)
        if (indexMap.has(oldNo)) {
          remapped[String(indexMap.get(oldNo))] = { ...s.laneOverrides[key] }
        }
      })
    }
    s.laneOverrides = remapped
  })
  if (next.lanes.length === 1) collapseSingleLaneOverrides(next.sets)
  return next
}

function setLaneCount(config, targetCount, cloneFromLaneNo = null) {
  let next = normalizeDrillConfig(config)
  if (!isFiniteSafeInt(targetCount)) return next
  const clamped = Math.max(MIN_LANES, Math.min(MAX_LANES, targetCount))
  while (next.lanes.length < clamped) next = addLane(next, cloneFromLaneNo)
  while (next.lanes.length > clamped) next = removeLane(next, next.lanes.length)
  return next
}

function updateLaneSettings(config, laneNo, patch = {}) {
  const next = cloneConfig(normalizeDrillConfig(config))
  const lane = next.lanes[laneNo - 1]
  if (!lane) return next
  if (Object.prototype.hasOwnProperty.call(patch, 'swimmerCount')) {
    const count = clampSwimmerCount(patch.swimmerCount)
    const nextSlots = []
    for (let i = 1; i <= count; i++) {
      const existing = lane.slots[i - 1]
      nextSlots.push(existing
        ? { slotNo: i, athleteId: existing.athleteId, name: existing.name || (i + '号'), teamId: existing.teamId }
        : { slotNo: i, athleteId: '', name: i + '号', teamId: '' })
    }
    lane.swimmerCount = count
    lane.slots = nextSlots
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'staggerMs')) {
    const value = patch.staggerMs
    if (isFiniteSafeInt(value) && value >= MIN_STAGGER_MS && value <= MAX_STAGGER_MS) {
      lane.staggerMs = value
    }
  }
  return next
}

function renumberSets(sets) {
  return sets.map((s, idx) => ({
    ...s,
    setNo: idx + 1,
    setId: 'set-' + (idx + 1)
  }))
}

function addSet(config, sourceSetIndex = null) {
  const next = cloneConfig(normalizeDrillConfig(config))
  if (next.sets.length >= MAX_SETS) return next
  const idx = sourceSetIndex !== null && sourceSetIndex >= 0 && sourceSetIndex < next.sets.length
    ? sourceSetIndex
    : next.sets.length - 1
  const src = next.sets[idx]
  next.sets.push(createDefaultSet(next.sets.length + 1, src))
  next.sets = renumberSets(next.sets)
  return next
}

function duplicateSet(config, setIndex) {
  const next = cloneConfig(normalizeDrillConfig(config))
  if (next.sets.length >= MAX_SETS || setIndex < 0 || setIndex >= next.sets.length) return next
  const copy = createDefaultSet(setIndex + 2, next.sets[setIndex])
  next.sets.splice(setIndex + 1, 0, copy)
  next.sets = renumberSets(next.sets)
  return next
}

function removeSet(config, setIndex) {
  const next = cloneConfig(normalizeDrillConfig(config))
  if (next.sets.length <= 1 || setIndex < 0 || setIndex >= next.sets.length) return next
  next.sets.splice(setIndex, 1)
  next.sets = renumberSets(next.sets)
  return next
}

function updateSet(config, setIndex, patch = {}) {
  const next = cloneConfig(normalizeDrillConfig(config))
  const s = next.sets[setIndex]
  if (!s) return next
  if (Object.prototype.hasOwnProperty.call(patch, 'distanceMeters')) {
    const d = patch.distanceMeters
    if (d === null || (isFiniteSafeInt(d) && d >= MIN_DISTANCE_METERS && d <= MAX_DISTANCE_METERS)) {
      s.distanceMeters = d
    }
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'periodMs')) {
    const p = patch.periodMs
    if (isFiniteSafeInt(p) && p >= MIN_PERIOD_MS && p <= MAX_PERIOD_MS) s.periodMs = p
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'repetitions')) {
    const r = patch.repetitions
    if (r === null || (isFiniteSafeInt(r) && r >= MIN_REPETITIONS && r <= MAX_REPETITIONS)) {
      s.repetitions = r
    }
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'restMs')) {
    const rest = patch.restMs
    if (rest === null || (isFiniteSafeInt(rest) && rest >= 0 && rest <= 3600000)) {
      s.restMs = rest
    }
  }
  return next
}

function setLaneOverride(config, setIndex, laneNo, patch = {}) {
  const next = cloneConfig(normalizeDrillConfig(config))
  const s = next.sets[setIndex]
  if (!s || laneNo < 1 || laneNo > next.lanes.length) return next
  const key = String(laneNo)
  const merged = { ...(s.laneOverrides?.[key] || {}), ...patch }
  const cleaned = sanitizeOverride(merged)
  if (!s.laneOverrides) s.laneOverrides = {}
  if (cleaned) s.laneOverrides[key] = cleaned
  else delete s.laneOverrides[key]
  return next
}

function clearLaneOverride(config, setIndex, laneNo) {
  const next = cloneConfig(normalizeDrillConfig(config))
  const s = next.sets[setIndex]
  if (!s || !s.laneOverrides) return next
  delete s.laneOverrides[String(laneNo)]
  return next
}

function assignSwimmerToSlot(config, laneNo, slotNo, athlete, { move = false } = {}) {
  const next = cloneConfig(normalizeDrillConfig(config))
  const lane = next.lanes[laneNo - 1]
  const slot = lane && lane.slots[slotNo - 1]
  if (!slot) return { ok: false, code: 'INVALID_SLOT', config: next }
  const athleteId = cleanText(athlete?.id || athlete?.athleteId)
  const teamId = cleanText(athlete?.teamId)
  const name = cleanText(athlete?.name)
  if (!athleteId) {
    slot.athleteId = ''
    slot.teamId = ''
    slot.name = slotNo + '号'
    return { ok: true, config: next }
  }
  for (const l of next.lanes) {
    for (const sl of l.slots) {
      if (l.laneNo === laneNo && sl.slotNo === slotNo) continue
      if (sl.athleteId === athleteId) {
        if (!move) {
          return { ok: false, code: 'DUPLICATE_SWIMMER', message: '该运动员已分配在' + l.laneNo + '道' + sl.slotNo + '号。', config: next }
        }
        sl.athleteId = ''
        sl.teamId = ''
        sl.name = sl.slotNo + '号'
      }
    }
  }
  slot.athleteId = athleteId
  slot.teamId = teamId
  slot.name = name || (slotNo + '号')
  return { ok: true, config: next }
}

function clearLaneRoster(config, laneNo) {
  const next = cloneConfig(normalizeDrillConfig(config))
  const lane = next.lanes[laneNo - 1]
  if (!lane) return next
  lane.slots = createDefaultSlots(lane.swimmerCount)
  return next
}

function sanitizeConfigSlotsForAuth(config, isTeamPermitted) {
  const next = cloneConfig(normalizeDrillConfig(config))
  let changed = false
  next.lanes.forEach(lane => {
    lane.slots = lane.slots.map(slot => {
      if (!slot.athleteId) return slot
      const allowed = Boolean(slot.teamId) && typeof isTeamPermitted === 'function' && isTeamPermitted(slot.teamId)
      if (allowed) return slot
      changed = true
      return { slotNo: slot.slotNo, athleteId: '', name: slot.slotNo + '号', teamId: '' }
    })
  })
  return { config: next, changed }
}

function toPreferencesPayload(config, lastTeamId = '') {
  const normalized = normalizeDrillConfig(config)
  return {
    schemaVersion: SCHEMA_VERSION,
    mode: SUPPORTED_MODE,
    lastTeamId: cleanText(lastTeamId),
    config: {
      schemaVersion: SCHEMA_VERSION,
      mode: SUPPORTED_MODE,
      lanes: normalized.lanes.map(lane => ({
        laneNo: lane.laneNo,
        label: lane.label,
        swimmerCount: lane.swimmerCount,
        staggerMs: lane.staggerMs,
        slots: lane.slots.map(slot => {
          const athleteId = cleanText(slot.athleteId)
          const teamId = cleanText(slot.teamId)
          if (!athleteId || !teamId) {
            return { slotNo: slot.slotNo, athleteId: '', name: slot.slotNo + '号', teamId: '' }
          }
          return {
            slotNo: slot.slotNo,
            athleteId,
            teamId,
            name: maskDisplayName(slot.name, slot.slotNo)
          }
        })
      })),
      sets: normalized.sets.map(s => ({
        setId: s.setId,
        setNo: s.setNo,
        distanceMeters: s.distanceMeters,
        periodMs: s.periodMs,
        repetitions: s.repetitions,
        restMs: s.restMs,
        laneOverrides: s.laneOverrides ? JSON.parse(JSON.stringify(s.laneOverrides)) : {}
      })),
      countdownSec: normalized.countdownSec,
      readyCue: normalized.readyCue,
      staggerCueMode: normalized.staggerCueMode,
      announceScore: normalized.announceScore,
      multiLaneSoundPolicy: normalized.multiLaneSoundPolicy,
      setSyncMode: normalized.setSyncMode,
      touchScope: normalized.touchScope,
      graceMs: normalized.graceMs,
      clockDisplay: normalized.clockDisplay
    }
  }
}

module.exports = {
  SCHEMA_VERSION,
  SUPPORTED_MODE,
  MIN_LANES,
  MAX_LANES,
  MIN_SWIMMERS,
  MAX_SWIMMERS,
  MAX_SETS,
  MIN_REPETITIONS,
  MAX_REPETITIONS,
  STAGGER_PRESETS_MS,
  STAGGER_STEP_MS,
  MIN_STAGGER_MS,
  MAX_STAGGER_MS,
  PERIOD_PRESETS_MS,
  PERIOD_STEP_MS,
  MIN_PERIOD_MS,
  MAX_PERIOD_MS,
  DISTANCE_PRESETS,
  MIN_DISTANCE_METERS,
  MAX_DISTANCE_METERS,
  REST_PRESETS,
  COUNTDOWN_OPTIONS_SEC,
  STAGGER_CUE_MODES,
  SOUND_POLICIES,
  SET_SYNC_MODES,
  TOUCH_SCOPES,
  GRACE_OPTIONS_MS,
  CLOCK_DISPLAY_MODES,
  createDefaultSlots,
  createDefaultLane,
  createDefaultSet,
  createDefaultConfig,
  splitPeriodMs,
  parsePeriodInputs,
  maskDisplayName,
  validateRouteMode,
  effectiveStaggerMs,
  resolveLaneSetSpec,
  validateDrillConfig,
  normalizeDrillConfig,
  addLane,
  removeLane,
  setLaneCount,
  updateLaneSettings,
  addSet,
  duplicateSet,
  removeSet,
  updateSet,
  setLaneOverride,
  clearLaneOverride,
  assignSwimmerToSlot,
  clearLaneRoster,
  sanitizeConfigSlotsForAuth,
  toPreferencesPayload
}
