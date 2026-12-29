'use strict'

const REST_MODE_TITLES = Object.freeze({
  individual: '个人固定休息',
  lane: '单道统一休息',
  all_lanes_sync: '全场统一休息'
})

const CONFIG_V2_TIPS = Object.freeze({
  restMode: Object.freeze({
    key: 'restMode',
    title: '休息方式说明',
    lines: Object.freeze([
      '个人固定休息（触壁即休）：每人触壁后各自开始固定休息，倒计时结束立即出发下一趟。',
      '单道统一休息（同道齐边）：同道全员齐边后该道统一休息，休息结束按顺序错峰出发，各道独立计时。',
      '全场统一休息（全员齐边）：所有泳道全员齐边后统一休息，休息结束各道同时开始下一趟，道内按顺序错峰出发。'
    ])
  }),
  stagger: Object.freeze({
    key: 'stagger',
    title: '错峰间隔说明',
    lines: Object.freeze([
      '错峰间隔（全部泳道）：所有泳道共享同一错峰间隔，同道队员按号位顺序每隔该时间依次出发。',
      '设为「同时」（0s）仅作用于发令出发阶段，使同道队员同步出发。',
      '在「个人固定休息」模式下，队员首趟按错峰或同时出发，后续每趟各自触壁并完成固定休息后立即独立出发。',
      '当前泳道仅 1 人时，该道错峰间隔将自动忽略。'
    ])
  })
})

function toFiniteNumber(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return null
    const num = Number(trimmed)
    return Number.isFinite(num) ? num : null
  }
  return null
}

function toPositiveInt(value, fallback) {
  const num = toFiniteNumber(value)
  if (num === null) return fallback
  const n = Math.trunc(num)
  return n > 0 ? n : fallback
}

function toNonNegativeInt(value) {
  const num = toFiniteNumber(value)
  if (num === null || num < 0) return null
  const n = Math.trunc(num)
  return n === 0 ? 0 : n
}

function getLaneSwimmerCount(lane) {
  if (!lane || typeof lane !== 'object') return null
  if (Array.isArray(lane.swimmers)) return lane.swimmers.length
  const count = toNonNegativeInt(lane.count)
  if (count !== null) return count
  const swimmerCount = toNonNegativeInt(lane.swimmerCount)
  if (swimmerCount !== null) return swimmerCount
  return null
}

function countTotalSwimmers(cfg, laneCount) {
  if (!cfg || typeof cfg !== 'object') return laneCount === 1 ? 0 : null
  if (Array.isArray(cfg.lanes) && cfg.lanes.length >= laneCount) {
    let total = 0
    let complete = true
    for (let i = 0; i < laneCount; i++) {
      const laneTotal = getLaneSwimmerCount(cfg.lanes[i])
      if (laneTotal === null) {
        complete = false
        break
      }
      total += laneTotal
    }
    if (complete) return total
  }
  const explicitTotal = toNonNegativeInt(cfg.totalSwimmers)
  if (explicitTotal !== null) {
    return explicitTotal
  }
  if (laneCount === 1) {
    const activeCount = toNonNegativeInt(cfg.activeSwimmerCount)
    if (activeCount !== null) return activeCount
    return 0
  }
  return null
}

function resolveRestMode(cfg) {
  const mode = cfg && typeof cfg.restMode === 'string' ? cfg.restMode : ''
  return Object.prototype.hasOwnProperty.call(REST_MODE_TITLES, mode) ? mode : 'individual'
}

function resolveSilent(cfg) {
  if (!cfg || typeof cfg !== 'object') return false
  if (typeof cfg.silentCue === 'boolean') return cfg.silentCue
  if (typeof cfg.isSilent === 'boolean') return cfg.isSilent
  if (typeof cfg.staggerCueMode === 'string') return cfg.staggerCueMode === 'silent'
  return false
}

function buildIntervalFormula(cfg) {
  const safe = cfg && typeof cfg === 'object' ? cfg : {}
  const distanceMeters = toPositiveInt(safe.distanceMeters, 50)
  const repetitions = toPositiveInt(safe.repetitions, 4)
  const restSeconds = toPositiveInt(safe.restSeconds, 20)
  const fallbackLanes = Array.isArray(safe.lanes) && safe.lanes.length > 0 ? safe.lanes.length : 1
  const laneCount = toPositiveInt(safe.laneCount, fallbackLanes)
  const totalSwimmers = countTotalSwimmers(safe, laneCount)
  const restMode = resolveRestMode(safe)
  const formulaRestLabel = REST_MODE_TITLES[restMode]
  const formulaMain = `${distanceMeters}m × ${repetitions}趟 · 歇${restSeconds}s`
  const formulaLaneText = totalSwimmers === null
    ? `${laneCount}道 · 人数未知`
    : `${laneCount}道 · ${totalSwimmers}人`

  return {
    distanceMeters,
    repetitions,
    restSeconds,
    laneCount,
    totalSwimmers,
    restMode,
    formulaMain,
    formulaRestLabel,
    formulaLaneText
  }
}

function buildIntervalMoreSummary(cfg) {
  return resolveSilent(cfg) ? '提示音关' : '提示音开'
}

function getConfigV2Tip(key) {
  const cleanKey = typeof key === 'string' ? key.trim() : ''
  if (!cleanKey || !Object.prototype.hasOwnProperty.call(CONFIG_V2_TIPS, cleanKey)) {
    return null
  }
  const tpl = CONFIG_V2_TIPS[cleanKey]
  return {
    key: tpl.key,
    title: tpl.title,
    lines: tpl.lines.slice()
  }
}

module.exports = {
  REST_MODE_TITLES,
  buildIntervalFormula,
  buildIntervalMoreSummary,
  getConfigV2Tip
}
