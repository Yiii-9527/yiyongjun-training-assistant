const REST_MODES = Object.freeze({
  INDIVIDUAL: 'individual',
  LANE: 'lane',
  ALL_LANES_SYNC: 'all_lanes_sync'
})

const VALID_REST_MODES = Object.freeze(Object.values(REST_MODES))

const CONFIG_LIMITS = Object.freeze({
  MIN_LANES: 1,
  MAX_LANES: 4,
  MIN_REPETITIONS: 1,
  MAX_REPETITIONS: 200,
  MIN_DISTANCE_METERS: 25,
  MAX_DISTANCE_METERS: 1500,
  MIN_REST_SECONDS: 5,
  MAX_REST_SECONDS: 600,
  MIN_STAGGER_SECONDS: 0,
  MAX_STAGGER_SECONDS: 120,
  MIN_SWIMMERS_PER_LANE: 1,
  MAX_SWIMMERS_PER_LANE: 20,
  MAX_NAME_LENGTH: 32
})

const FORBIDDEN_KEYS = Object.freeze([
  'openid',
  '_openid',
  'ownerOpenid',
  'unionid',
  'appid',
  'phone',
  'mobile',
  'avatarUrl',
  'token',
  'sessionKey',
  'idCard',
  'password',
  'salt',
  'user',
  'member'
])

const FORBIDDEN_KEY_SET_LOWER = new Set(FORBIDDEN_KEYS.map(k => k.toLowerCase()))

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function cleanString(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function isIntInRange(value, min, max) {
  return Number.isSafeInteger(value) && value >= min && value <= max
}

function findForbiddenKey(value, seen = new WeakSet()) {
  if (!value || typeof value !== 'object') return null
  if (seen.has(value)) return null
  seen.add(value)
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const hit = findForbiddenKey(value[i], seen)
      if (hit) return hit
    }
    return null
  }
  const keys = Object.keys(value)
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]
    if (FORBIDDEN_KEY_SET_LOWER.has(key.toLowerCase())) return key
    const hit = findForbiddenKey(value[key], seen)
    if (hit) return hit
  }
  return null
}

function hasForbiddenKey(value) {
  return findForbiddenKey(value) !== null
}

function deepFreeze(value, seen = new WeakSet()) {
  if (!value || typeof value !== 'object' || seen.has(value)) return value
  seen.add(value)
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) deepFreeze(value[i], seen)
  } else {
    const keys = Object.keys(value)
    for (let i = 0; i < keys.length; i++) deepFreeze(value[keys[i]], seen)
  }
  return Object.freeze(value)
}

function buildAutoSwimmers(laneNo, swimmerCount) {
  const list = []
  for (let i = 0; i < swimmerCount; i++) {
    list.push({
      slotId: `L${laneNo}-S${i + 1}`,
      swimmerId: null,
      name: `${i + 1}号`,
      order: i
    })
  }
  return list
}

function normalizeSwimmers(rawLane, laneNo, errors) {
  if (rawLane.swimmers === undefined) {
    const count = rawLane.swimmerCount
    if (!isIntInRange(count, CONFIG_LIMITS.MIN_SWIMMERS_PER_LANE, CONFIG_LIMITS.MAX_SWIMMERS_PER_LANE)) {
      errors.push(`第${laneNo}道缺少有效队员列表或合法人数（${CONFIG_LIMITS.MIN_SWIMMERS_PER_LANE}-${CONFIG_LIMITS.MAX_SWIMMERS_PER_LANE}人）。`)
      return []
    }
    return buildAutoSwimmers(laneNo, count)
  }

  if (!Array.isArray(rawLane.swimmers)) {
    errors.push(`第${laneNo}道的队员列表必须是数组。`)
    return []
  }

  if (rawLane.swimmers.length < CONFIG_LIMITS.MIN_SWIMMERS_PER_LANE) {
    errors.push(`第${laneNo}道不能为空道，至少需要${CONFIG_LIMITS.MIN_SWIMMERS_PER_LANE}名队员。`)
    return []
  }

  if (rawLane.swimmers.length > CONFIG_LIMITS.MAX_SWIMMERS_PER_LANE) {
    errors.push(`第${laneNo}道人数超出上限（最多${CONFIG_LIMITS.MAX_SWIMMERS_PER_LANE}人）。`)
    return []
  }

  const indexed = []
  for (let i = 0; i < rawLane.swimmers.length; i++) {
    const item = rawLane.swimmers[i]
    if (!isPlainObject(item)) {
      errors.push(`第${laneNo}道第${i + 1}名队员配置必须是对象。`)
      continue
    }
    if (item.order !== undefined && (!Number.isSafeInteger(item.order) || item.order < 0)) {
      errors.push(`第${laneNo}道第${i + 1}名队员的顺序 order 必须是非负整数。`)
      continue
    }
    indexed.push({ item, origIndex: i, sortOrder: item.order !== undefined ? item.order : i })
  }

  indexed.sort((a, b) => a.sortOrder - b.sortOrder || a.origIndex - b.origIndex)

  const seenSlotIds = new Set()
  const seenSwimmerIds = new Set()
  const normalized = []

  for (let i = 0; i < indexed.length; i++) {
    const { item } = indexed[i]
    const rawSlotId = cleanString(item.slotId)
    const slotId = rawSlotId || `L${laneNo}-S${i + 1}`
    if (seenSlotIds.has(slotId)) {
      errors.push(`第${laneNo}道存在重复队员槽位标识：${slotId}。`)
      continue
    }
    seenSlotIds.add(slotId)

    const rawSwimmerId = cleanString(item.swimmerId || item.athleteId)
    const swimmerId = rawSwimmerId || null
    if (swimmerId) {
      if (seenSwimmerIds.has(swimmerId)) {
        errors.push(`第${laneNo}道存在重复队员标识：${swimmerId}。`)
        continue
      }
      seenSwimmerIds.add(swimmerId)
    }

    const rawName = cleanString(item.name)
    const name = rawName ? rawName.slice(0, CONFIG_LIMITS.MAX_NAME_LENGTH) : `${i + 1}号`

    // Whitelist-only swimmer projection (strictly non-sensitive fields).
    normalized.push({
      slotId,
      swimmerId,
      name,
      order: i
    })
  }

  return normalized
}

function validateIntervalConfig(raw) {
  const errors = []
  if (!isPlainObject(raw)) {
    return { valid: false, errors: ['间歇训练配置必须是对象。'], config: null }
  }

  const forbidden = findForbiddenKey(raw)
  if (forbidden) {
    return {
      valid: false,
      errors: [`配置包含禁止携带的敏感字段：${forbidden}。`],
      config: null
    }
  }

  const { laneCount, repetitions, distanceMeters, restMode, restSeconds, staggerSeconds, lanes } = raw

  if (!isIntInRange(laneCount, CONFIG_LIMITS.MIN_LANES, CONFIG_LIMITS.MAX_LANES)) {
    errors.push(`泳道数 laneCount 必须是 ${CONFIG_LIMITS.MIN_LANES}-${CONFIG_LIMITS.MAX_LANES} 的整数。`)
  }
  if (!isIntInRange(repetitions, CONFIG_LIMITS.MIN_REPETITIONS, CONFIG_LIMITS.MAX_REPETITIONS)) {
    errors.push(`趟数 repetitions 必须是 ${CONFIG_LIMITS.MIN_REPETITIONS}-${CONFIG_LIMITS.MAX_REPETITIONS} 的正整数。`)
  }
  if (!isIntInRange(distanceMeters, CONFIG_LIMITS.MIN_DISTANCE_METERS, CONFIG_LIMITS.MAX_DISTANCE_METERS)) {
    errors.push(`单趟距离 distanceMeters 必须是 ${CONFIG_LIMITS.MIN_DISTANCE_METERS}-${CONFIG_LIMITS.MAX_DISTANCE_METERS} 的正整数。`)
  }
  if (!VALID_REST_MODES.includes(restMode)) {
    errors.push(`休息模式 restMode 仅支持 'individual'、'lane' 或 'all_lanes_sync'。`)
  }
  if (!isIntInRange(restSeconds, CONFIG_LIMITS.MIN_REST_SECONDS, CONFIG_LIMITS.MAX_REST_SECONDS)) {
    errors.push(`固定休息秒数 restSeconds 必须是 ${CONFIG_LIMITS.MIN_REST_SECONDS}-${CONFIG_LIMITS.MAX_REST_SECONDS} 的正整数。`)
  }
  if (!isIntInRange(staggerSeconds, CONFIG_LIMITS.MIN_STAGGER_SECONDS, CONFIG_LIMITS.MAX_STAGGER_SECONDS)) {
    errors.push(`错峰间隔秒数 staggerSeconds 必须是 ${CONFIG_LIMITS.MIN_STAGGER_SECONDS}-${CONFIG_LIMITS.MAX_STAGGER_SECONDS} 的非负整数。`)
  }

  const normalizedLanes = []
  if (!Array.isArray(lanes)) {
    errors.push('泳道配置 lanes 必须是数组。')
  } else if (isIntInRange(laneCount, CONFIG_LIMITS.MIN_LANES, CONFIG_LIMITS.MAX_LANES) && lanes.length !== laneCount) {
    errors.push(`泳道配置数量（${lanes.length}）与泳道数 laneCount（${laneCount}）不一致。`)
  } else if (isIntInRange(laneCount, CONFIG_LIMITS.MIN_LANES, CONFIG_LIMITS.MAX_LANES)) {
    const seenLaneNos = new Set()
    const tempLanes = []
    for (let i = 0; i < lanes.length; i++) {
      const rawLane = lanes[i]
      if (!isPlainObject(rawLane)) {
        errors.push(`第${i + 1}项泳道配置必须是对象。`)
        continue
      }
      const laneNo = rawLane.laneNo === undefined ? i + 1 : rawLane.laneNo
      if (!isIntInRange(laneNo, 1, laneCount)) {
        errors.push(`泳道编号 laneNo 必须是 1-${laneCount} 的整数。`)
        continue
      }
      if (seenLaneNos.has(laneNo)) {
        errors.push(`存在重复泳道编号：第${laneNo}道。`)
        continue
      }
      seenLaneNos.add(laneNo)
      const swimmers = normalizeSwimmers(rawLane, laneNo, errors)
      const label = cleanString(rawLane.label) || `${laneNo}道`
      tempLanes.push({ laneNo, label, swimmers })
    }
    tempLanes.sort((a, b) => a.laneNo - b.laneNo)
    for (let i = 0; i < tempLanes.length; i++) normalizedLanes.push(tempLanes[i])
  }

  if (errors.length > 0) {
    return { valid: false, errors, config: null }
  }

  const config = deepFreeze({
    laneCount,
    repetitions,
    distanceMeters,
    restMode,
    restSeconds,
    restMs: restSeconds * 1000,
    staggerSeconds,
    staggerMs: staggerSeconds * 1000,
    lanes: normalizedLanes
  })

  return { valid: true, errors: [], config }
}

function normalizeIntervalConfig(raw) {
  const result = validateIntervalConfig(raw)
  if (!result.valid) {
    throw new Error(result.errors.join('；'))
  }
  return result.config
}

module.exports = {
  REST_MODES,
  VALID_REST_MODES,
  CONFIG_LIMITS,
  FORBIDDEN_KEYS,
  findForbiddenKey,
  hasForbiddenKey,
  deepFreeze,
  validateIntervalConfig,
  normalizeIntervalConfig
}
