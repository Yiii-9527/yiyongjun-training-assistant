const { getNextNavMetrics } = require('../../../utils/next-nav-metrics')
const cloud = require('../../../utils/cloud')
const { createClock } = require('../../core/clock')
const Config = require('../../core/drill-config')
const { findNextAudibleEventMs, isInCountdownSilenceZone, formatPeriodPrecise, formatPeriodShort, formatScoreMs, chinaTimestamp } = require('../../core/send-off')
const Engine = require('../../core/drill-engine')
const { RECORD_STATUS, getSessionPaceIndex } = require('../../core/drill-records')
const { createDrillCues } = require('../../audio/drill-cues')
const { authorize, permits, sameOwner, sameIdentity, emptyRosterPage, readRoster, verifyAthlete } =
  require('../../adapters/club-roster')
const {
  setAssistantAuthSession,
  clearAssistantAuthSession,
  issueModeHandoff,
  consumeModeHandoffWithSession,
  claimAssistantAuthSession,
  markAssistantHidden,
  onAssistantPageUnload,
  cancelModeHandoff,
  clearModeHandoff
} = require('../../adapters/mode-handoff')
const { registerDualModeDrill, isEmbeddedDrill } = require('../../adapters/mode-controller')
const { openDrillStore } = require('../../storage/drill-store')
const { buildDrillViewModel, diffViewModel, packLaneLastNets, resolvePersonDisplay, DISCLAIMER } = require('./view-model')
const { exportDrillReport, copyDrillSummary, shareDrillCsv, cleanDrillExportFiles } = require('./export')

const MOVE_LIMIT_PX = 12
const TICK_MS = 50
const SNAPSHOT_DELAY_MS = 80
const CHECKPOINT_INTERVAL_MS = 12000
const RECHECK_MS = 60000
const FLASH_DURATION_MS = 320
const REASSIGN_FEEDBACK_MS = 3000

const REASSIGN_REASON_TEXT = Object.freeze({
  SAMPLE_BEFORE_TARGET_START: '未到起算时刻',
  TARGET_GRACE_EXPIRED: '已超宽限期',
  TARGET_SET_DONE: '本组已完成',
  TARGET_ROUND_CONFLICT: '会改写下趟成绩',
  MISSED_ROUNDS_OVERFLOW: '跨趟过多不可改派',
  IMMUTABLE_RECORD: '不可修改',
  ORIGINAL_HAS_LATER_RECORD: '原队员已有后续趟',
  SET_ALREADY_CLOSED: '原组已结束',
  RECORD_NOT_FOUND: '记录不可修改',
  NO_SAMPLE_MS: '无原始触壁时刻',
  SAME_SWIMMER: '原归属队员',
  INVALID_TARGET_LANE: '泳道无效',
  INVALID_TARGET_SLOT: '号位无效',
  SESSION_FINISHED: '训练已结束',
  INVALID_PHASE: '当前阶段不可改派'
})

function formatReassignReason(reason) {
  return REASSIGN_REASON_TEXT[reason] || '不可改派'
}

function parsePositiveSafeInt(raw) {
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) && raw >= 1 ? raw : null
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!/^[1-9]\d*$/.test(trimmed)) return null
    const parsed = Number(trimmed)
    return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : null
  }
  return null
}

function touchPoint(touch) {
  if (!touch || touch.identifier === undefined) return null
  const x = Number.isFinite(touch.clientX) ? touch.clientX : touch.pageX
  const y = Number.isFinite(touch.clientY) ? touch.clientY : touch.pageY
  return Number.isFinite(x) && Number.isFinite(y) ? { id: touch.identifier, x, y } : null
}

function sameTouch(start, end) {
  return !!end && start.id === end.id && Math.hypot(start.x - end.x, start.y - end.y) <= MOVE_LIMIT_PX
}

function hasLaneDataset(event) {
  return Boolean(event?.currentTarget?.dataset &&
    Object.prototype.hasOwnProperty.call(event.currentTarget.dataset, 'lane'))
}

function sameTeamList(left, right) {
  const a = Array.isArray(left?.teams) ? left.teams.map(t => t.id).filter(Boolean).sort() : []
  const b = Array.isArray(right?.teams) ? right.teams.map(t => t.id).filter(Boolean).sort() : []
  return a.length === b.length && a.every((id, i) => id === b[i])
}

function normalizeTeamScopeList(list) {
  return Array.isArray(list)
    ? [...new Set(list.map(id => (typeof id === 'string' ? id.trim() : '')).filter(Boolean))].sort()
    : null
}

function normalizeTeamScope(auth) {
  return normalizeTeamScopeList(auth?.teamScope) || []
}

function sameTeamScopeList(left, right) {
  const a = Array.isArray(left) ? left : []
  const b = Array.isArray(right) ? right : []
  return a.length === b.length && a.every((id, i) => id === b[i])
}

function makeDrillSessionId() {
  return 'drl-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8)
}

const DEFINITIVE_ATHLETE_REVOCATION_CODES = new Set([
  'SWIMMER_NOT_ACTIVE',
  'TEAM_SCOPE_MISMATCH',
  'CLUB_SCOPE_MISMATCH',
  'PERMISSION_DENIED',
  'UNAUTHORIZED',
  'FORBIDDEN',
  'CLUB_NOT_AVAILABLE',
  'ACTIVE_MEMBER_NOT_FOUND',
  'USER_NOT_ACTIVE',
  'SWIMMER_DISABLED',
  'SWIMMER_REMOVED',
  'TEAM_DISABLED',
  'TEAM_NOT_ACTIVE'
])

const AMBIGUOUS_ATHLETE_LOOKUP_CODES = new Set([
  'SWIMMER_NOT_FOUND',
  'NOT_FOUND',
  'TEAM_NOT_FOUND'
])

function inspectAthleteDetailRevocation(resp, auth, item) {
  if (!resp || resp.ok !== true || !resp.result || typeof resp.result !== 'object') {
    return { definitiveRevocation: false, nonDefinitiveFailure: true, reason: 'transport_error', code: '' }
  }
  const res = resp.result
  if (res.ok === false) {
    const code = String(res?.error?.code || res?.code || '').trim().toUpperCase()
    if (DEFINITIVE_ATHLETE_REVOCATION_CODES.has(code)) {
      return { definitiveRevocation: true, nonDefinitiveFailure: false, reason: 'revocation_code', code }
    }
    return {
      definitiveRevocation: false,
      nonDefinitiveFailure: true,
      reason: AMBIGUOUS_ATHLETE_LOOKUP_CODES.has(code) ? 'ambiguous_lookup' : 'non_definitive_error',
      code
    }
  }
  if (res.ok === true) {
    const swimmer = res.swimmer
    const team = res.team
    const context = res.context
    if (swimmer && typeof swimmer === 'object') {
      if ((swimmer.status && swimmer.status !== 'active') ||
        swimmer.isDeleted === true ||
        swimmer.leftAt || swimmer.deletedAt || swimmer.removedAt || swimmer.leaveAt ||
        (swimmer._id && swimmer._id !== item.athleteId) ||
        (swimmer.clubId && swimmer.clubId !== auth.scope) ||
        (swimmer.teamId && swimmer.teamId !== item.teamId)) {
        return { definitiveRevocation: true, nonDefinitiveFailure: false, reason: 'payload_mismatch', code: 'SWIMMER_OR_SCOPE_MISMATCH' }
      }
    }
    if (team && typeof team === 'object') {
      if ((team._id && team._id !== item.teamId) ||
        (team.clubId && team.clubId !== auth.scope) ||
        (team.status && team.status !== 'active') ||
        team.isDeleted === true || team.disabled === true || team.isDisabled === true ||
        team.disabledAt || team.deletedAt || team.removedAt) {
        return { definitiveRevocation: true, nonDefinitiveFailure: false, reason: 'payload_mismatch', code: 'SWIMMER_OR_SCOPE_MISMATCH' }
      }
    }
    if (context && typeof context === 'object') {
      if ((context.currentClubId && context.currentClubId !== auth.scope) ||
        (context.role && context.role !== auth.role) ||
        (context.status && context.status !== 'active') ||
        (auth.role === 'coach' && Array.isArray(context.teamIds) && !context.teamIds.includes(item.teamId))) {
        return { definitiveRevocation: true, nonDefinitiveFailure: false, reason: 'payload_mismatch', code: 'SWIMMER_OR_SCOPE_MISMATCH' }
      }
    }
    if (!swimmer || typeof swimmer !== 'object' ||
      !team || typeof team !== 'object' ||
      !context || typeof context !== 'object') {
      return { definitiveRevocation: false, nonDefinitiveFailure: true, reason: 'missing_detail', code: '' }
    }
    return { definitiveRevocation: false, nonDefinitiveFailure: false, reason: '', code: '' }
  }
  return { definitiveRevocation: false, nonDefinitiveFailure: true, reason: 'malformed_result', code: '' }
}

function isRosterAuthError(err) {
  const code = typeof err?.code === 'string' ? err.code : ''
  if (code === 'ROSTER_AUTH_CHANGED' ||
    /auth|perm|unauth|forbid|denied|club|role|scope|token|identity/i.test(code)) {
    return true
  }
  const msg = String(err?.message || err?.errMsg || '')
  return /权限|身份|授权|俱乐部|队伍|核验|登录|auth|perm|club|forbid|unauth|denied|role|scope|token|identity/i.test(msg)
}

function pad(n, width = 2) {
  return String(n).padStart(width, '0')
}

const PERIOD_MIN_OPTIONS = Object.freeze(Array.from({ length: 61 }, (_, i) => pad(i, 2)))
const PERIOD_SEC_OPTIONS = Object.freeze(Array.from({ length: 60 }, (_, i) => pad(i, 2)))
const PERIOD_CS_OPTIONS = Object.freeze(Array.from({ length: 100 }, (_, i) => '.' + pad(i, 2)))

function clampInt(val, min, max, fallback = min) {
  const n = Number(val)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.trunc(n)))
}

function periodMsToPickerValue(periodMs) {
  const parts = Config.splitPeriodMs(periodMs)
  return [
    clampInt(parts.minutes, 0, 60, 1),
    clampInt(parts.seconds, 0, 59, 30),
    clampInt(Math.round(parts.millis / 10), 0, 99, 0)
  ]
}

const DRILL_V2_TIPS = Object.freeze({
  drillCore: Object.freeze({
    key: 'drillCore',
    title: '包干参数说明',
    lines: Object.freeze([
      '包干周期指每趟出发间隔时间；队员在周期内触壁后，剩余时间即为休整，到点自动出发下一趟。',
      '支持点击周期读数通过滚轮精确设置分、秒与百分秒；趟数可设具体趟数或切换为「无限」循环。',
      '多组训练时可为每组设置不同的距离、包干周期、趟数及组间休整（无休整、固定秒数或手动继续）。',
      '顶部计划用时按各组周期、趟数、错峰与组间休整测算；计划用时不含准备倒计时、暂停与超时等待。'
    ])
  }),
  stagger: Object.freeze({
    key: 'stagger',
    title: '每道独立错峰说明',
    lines: Object.freeze([
      '包干模式支持按泳道独立设置错峰间隔，同道队员按号位顺序每隔该时间依次出发。',
      '设为「同时」（0s）时，当前泳道全部队员将在每趟起算点同步出发。',
      '当前泳道仅 1 人时，该道错峰间隔将自动忽略。'
    ])
  }),
  advanced: Object.freeze({
    key: 'advanced',
    title: '高级设置与分道包干说明',
    lines: Object.freeze([
      '多道训练时可在「各道单独包干」中为不同泳道设置独立包干周期，未设置的泳道自动沿用本组默认周期。',
      '多道并发下默认开启「按道独立触壁」，也可切换为「全池智能跟拍」或「锁定焦点道」。',
      '可按需调整准备倒计时、准备等待音、发令声效、语音报时、多道发声、多组衔接及超时宽限窗。'
    ])
  })
})

const ADVANCED_VALIDATION_CODES = new Set([
  'INVALID_COUNTDOWN',
  'INVALID_READY_CUE',
  'INVALID_CUE_MODE',
  'INVALID_ANNOUNCE',
  'INVALID_SOUND_POLICY',
  'INVALID_SYNC_MODE',
  'INVALID_TOUCH_SCOPE',
  'INVALID_GRACE',
  'INVALID_CLOCK_DISPLAY'
])

function isAdvancedValidationCode(code) {
  return typeof code === 'string' && (code.startsWith('INVALID_OVERRIDE') || ADVANCED_VALIDATION_CODES.has(code))
}

function toV2FiniteNumber(value) {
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

function toV2NonNegativeInt(value) {
  const num = toV2FiniteNumber(value)
  if (num === null || num < 0 || !Number.isInteger(num) || !Number.isSafeInteger(num)) return null
  return num === 0 ? 0 : num
}

function toV2PositiveInt(value) {
  const num = toV2NonNegativeInt(value)
  return num !== null && num >= 1 ? num : null
}

function formatV2PeriodMs(periodMs) {
  const ms = toV2PositiveInt(periodMs)
  if (ms === null) return '--:--'
  if (ms % 1000 !== 0) return formatPeriodPrecise(ms)
  return formatPeriodShort(ms)
}

function formatV2RestMs(restMs) {
  if (restMs === null) return '手动继续'
  const ms = toV2NonNegativeInt(restMs)
  if (ms === null) return ''
  if (ms === 0) return '无休整'
  if (ms % 1000 === 0) return Math.trunc(ms / 1000) + 's'
  return formatPeriodPrecise(ms)
}

function countDrillTotalSwimmers(config, idleConfig) {
  const cfgLanes = Array.isArray(config?.lanes) && config.lanes.length > 0 ? config.lanes : null
  const idleLanes = Array.isArray(idleConfig?.lanes) && idleConfig.lanes.length > 0 ? idleConfig.lanes : null
  const laneCount = cfgLanes
    ? cfgLanes.length
    : (toV2PositiveInt(idleConfig?.laneCount) || (idleLanes ? idleLanes.length : 1))
  const sourceLanes = cfgLanes || idleLanes

  if (sourceLanes && sourceLanes.length >= laneCount) {
    let total = 0
    let complete = true
    for (let i = 0; i < laneCount; i++) {
      const lane = sourceLanes[i]
      if (!lane || typeof lane !== 'object') {
        complete = false
        break
      }
      const sc = toV2PositiveInt(lane.swimmerCount)
      if (sc !== null) {
        total += sc
      } else if (Array.isArray(lane.slots) && lane.slots.length > 0) {
        total += lane.slots.length
      } else {
        complete = false
        break
      }
    }
    if (complete) return { laneCount, totalSwimmers: total }
  }

  if (laneCount === 1) {
    const activeSc = toV2PositiveInt(idleConfig?.activeLane?.swimmerCount)
    if (activeSc !== null) return { laneCount: 1, totalSwimmers: activeSc }
    if (Array.isArray(idleConfig?.activeLane?.slots) && idleConfig.activeLane.slots.length > 0) {
      return { laneCount: 1, totalSwimmers: idleConfig.activeLane.slots.length }
    }
    return { laneCount: 1, totalSwimmers: null }
  }

  return { laneCount, totalSwimmers: null }
}

function inspectSetLaneOverrides(setItem, validLaneCount) {
  const entries = []
  const maxLane = toV2PositiveInt(validLaneCount) || 0
  const rawMap = setItem && typeof setItem === 'object' && setItem.laneOverrides &&
    typeof setItem.laneOverrides === 'object' && !Array.isArray(setItem.laneOverrides)
    ? setItem.laneOverrides
    : null
  if (!rawMap || maxLane < 1) {
    return { entries, hasAny: false, hasPeriodOnly: false, hasNonPeriod: false }
  }

  const keys = Object.keys(rawMap)
  for (let i = 0; i < keys.length; i++) {
    const rawKey = keys[i]
    if (!/^[1-9]\d*$/.test(rawKey)) continue
    const laneNo = Number(rawKey)
    if (!Number.isSafeInteger(laneNo) || laneNo < 1 || laneNo > maxLane) continue
    const ov = rawMap[rawKey]
    if (!ov || typeof ov !== 'object' || Array.isArray(ov)) continue

    let hasPeriod = false
    let periodMs = null
    let hasNonPeriod = false
    const fields = []
    let repetitions
    let distanceMeters
    let restMs

    if (Object.prototype.hasOwnProperty.call(ov, 'periodMs') && ov.periodMs !== undefined) {
      const p = toV2PositiveInt(ov.periodMs)
      if (p !== null) {
        hasPeriod = true
        periodMs = p
        fields.push('periodMs')
      }
    }
    if (Object.prototype.hasOwnProperty.call(ov, 'distanceMeters') && ov.distanceMeters !== undefined) {
      if (ov.distanceMeters === null) {
        hasNonPeriod = true
        distanceMeters = null
        fields.push('distanceMeters')
      } else {
        const d = toV2PositiveInt(ov.distanceMeters)
        if (d !== null) {
          hasNonPeriod = true
          distanceMeters = d
          fields.push('distanceMeters')
        }
      }
    }
    if (Object.prototype.hasOwnProperty.call(ov, 'repetitions') && ov.repetitions !== undefined) {
      if (ov.repetitions === null) {
        hasNonPeriod = true
        repetitions = null
        fields.push('repetitions')
      } else {
        const r = toV2PositiveInt(ov.repetitions)
        if (r !== null) {
          hasNonPeriod = true
          repetitions = r
          fields.push('repetitions')
        }
      }
    }
    if (Object.prototype.hasOwnProperty.call(ov, 'restMs') && ov.restMs !== undefined) {
      if (ov.restMs === null) {
        hasNonPeriod = true
        restMs = null
        fields.push('restMs')
      } else {
        const rm = toV2NonNegativeInt(ov.restMs)
        if (rm !== null) {
          hasNonPeriod = true
          restMs = rm
          fields.push('restMs')
        }
      }
    }

    if (hasPeriod || hasNonPeriod) {
      entries.push({
        laneNo,
        hasPeriod,
        periodMs,
        hasNonPeriod,
        fields,
        distanceMeters,
        repetitions,
        restMs
      })
    }
  }

  entries.sort((a, b) => a.laneNo - b.laneNo)
  const hasAny = entries.length > 0
  const hasNonPeriod = entries.some(e => e.hasNonPeriod)
  return {
    entries,
    hasAny,
    hasPeriodOnly: hasAny && !hasNonPeriod,
    hasNonPeriod
  }
}

function formatOverrideEntryText(entry) {
  if (!entry) return ''
  if (entry.hasPeriod && !entry.hasNonPeriod) {
    return `${entry.laneNo}道 ${formatV2PeriodMs(entry.periodMs)}`
  }
  const tags = []
  if (entry.hasPeriod) tags.push(formatV2PeriodMs(entry.periodMs))
  if (entry.fields.includes('distanceMeters')) {
    tags.push(entry.distanceMeters === null ? '无距离' : `${entry.distanceMeters}m`)
  }
  if (entry.fields.includes('repetitions')) {
    tags.push(entry.repetitions === null ? '无限趟' : `${entry.repetitions}趟`)
  }
  if (entry.fields.includes('restMs')) {
    tags.push('休整' + formatV2RestMs(entry.restMs))
  }
  return `${entry.laneNo}道(${tags.join('/')})`
}

function resolveActiveSetContext(config, idleConfig) {
  const cfgSets = Array.isArray(config?.sets) && config.sets.length > 0 ? config.sets : null
  const idleSets = Array.isArray(idleConfig?.sets) && idleConfig.sets.length > 0 ? idleConfig.sets : null
  const setCount = cfgSets ? cfgSets.length : (idleSets ? idleSets.length : 1)
  const rawIdx = toV2NonNegativeInt(idleConfig?.activeSetIndex)
  const activeSetIndex = rawIdx !== null ? Math.min(rawIdx, setCount - 1) : 0
  const rawSet = (cfgSets && cfgSets[activeSetIndex]) ||
    (idleConfig?.activeSet && typeof idleConfig.activeSet === 'object' ? idleConfig.activeSet : null)
  const setNo = toV2PositiveInt(rawSet?.setNo) || (activeSetIndex + 1)
  return { cfgSets, setCount, activeSetIndex, rawSet, setNo }
}

function buildDrillV2Formula(config, idleConfig) {
  const safeCfg = config && typeof config === 'object' && !Array.isArray(config) ? config : null
  const safeIdle = idleConfig && typeof idleConfig === 'object' && !Array.isArray(idleConfig) ? idleConfig : null
  const { setCount, activeSetIndex, rawSet, setNo } = resolveActiveSetContext(safeCfg, safeIdle)
  const { laneCount, totalSwimmers } = countDrillTotalSwimmers(safeCfg, safeIdle)

  let distanceMeters = 50
  if (rawSet && Object.prototype.hasOwnProperty.call(rawSet, 'distanceMeters')) {
    distanceMeters = rawSet.distanceMeters === null ? null : toV2PositiveInt(rawSet.distanceMeters)
  }

  let repetitions = 10
  if (rawSet && Object.prototype.hasOwnProperty.call(rawSet, 'repetitions')) {
    if (rawSet.repetitions === null) {
      repetitions = null
    } else {
      const parsedReps = toV2PositiveInt(rawSet.repetitions)
      repetitions = parsedReps !== null ? parsedReps : 10
    }
  }

  const parsedPeriod = rawSet ? toV2PositiveInt(rawSet.periodMs) : null
  const periodMs = parsedPeriod !== null ? parsedPeriod : 90000

  let restMs = 30000
  if (rawSet && Object.prototype.hasOwnProperty.call(rawSet, 'restMs')) {
    if (rawSet.restMs === null) {
      restMs = null
    } else {
      const parsedRest = toV2NonNegativeInt(rawSet.restMs)
      restMs = parsedRest !== null ? parsedRest : undefined
    }
  }

  const activeOverrides = inspectSetLaneOverrides(rawSet, laneCount)
  const setPrefix = setCount > 1 ? `第${setNo}/${setCount}组 · ` : ''
  const periodText = formatV2PeriodMs(periodMs)

  let baseSpec = ''
  if (distanceMeters !== null && repetitions !== null) {
    baseSpec = `${distanceMeters}m × ${repetitions}趟`
  } else if (distanceMeters !== null && repetitions === null) {
    baseSpec = `${distanceMeters}m · 无限趟`
  } else if (distanceMeters === null && repetitions !== null) {
    baseSpec = `${repetitions}趟`
  } else {
    baseSpec = '无限趟'
  }

  let formulaMain = ''
  if (activeOverrides.hasNonPeriod) {
    formulaMain = `${setPrefix}${baseSpec} · 默认每 ${periodText} 出发（含分道配置）`
  } else if (activeOverrides.hasPeriodOnly) {
    formulaMain = `${setPrefix}${baseSpec} · 默认每 ${periodText} 出发`
  } else {
    formulaMain = `${setPrefix}${baseSpec} · 每 ${periodText} 出发`
  }

  const laneMetaText = totalSwimmers === null
    ? `${laneCount}道 · 人数未知`
    : `${laneCount}道 · ${totalSwimmers}人`
  const metaParts = [laneMetaText]

  if (setCount > 1) {
    const isLastSet = activeSetIndex >= setCount - 1
    if (isLastSet) {
      metaParts.push('最后一组')
    } else if (restMs === 0) {
      metaParts.push('组间无休整')
    } else if (restMs === null) {
      metaParts.push('组间手动继续')
    } else if (typeof restMs === 'number' && restMs > 0) {
      metaParts.push('组间休整 ' + formatV2RestMs(restMs))
    }
  }

  if (activeOverrides.hasNonPeriod) {
    metaParts.push('分道配置 ' + activeOverrides.entries.map(e => `${e.laneNo}道`).join('/'))
  } else if (activeOverrides.hasPeriodOnly) {
    if (activeOverrides.entries.length <= 2) {
      metaParts.push('单独包干 ' + activeOverrides.entries.map(e => `${e.laneNo}道${formatV2PeriodMs(e.periodMs)}`).join('/'))
    } else {
      metaParts.push(`${activeOverrides.entries.length}条泳道单独包干`)
    }
  }

  return {
    formulaMain,
    formulaMeta: metaParts.join(' · '),
    laneCount,
    totalSwimmers,
    setCount,
    setNo,
    distanceMeters,
    repetitions,
    periodMs,
    restMs: restMs === undefined ? null : restMs,
    hasActiveOverrides: activeOverrides.hasAny,
    hasMixedOverrides: activeOverrides.hasNonPeriod
  }
}

const DRILL_V2_QUICK_DISTANCE_VALUES = new Set([25, 50, 100, 200])

function isStrictV3PositiveInt(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
}

function isStrictV3NonNegativeInt(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function formatV3CompactPeriodMs(periodMs) {
  const ms = toV2PositiveInt(periodMs)
  if (ms === null) return '--:--'
  if (ms % 1000 !== 0) return formatPeriodPrecise(ms)
  const totalSec = Math.floor(ms / 1000)
  const minutes = Math.floor(totalSec / 60)
  const seconds = totalSec % 60
  return `${minutes}:${String(seconds).padStart(2, '0')}`
}

function formatV3PlanTotalMs(totalMs) {
  const totalSec = Math.round(totalMs / 1000)
  if (totalSec < 3600) {
    const minutes = Math.floor(totalSec / 60)
    const seconds = totalSec % 60
    return `≈${minutes}:${String(seconds).padStart(2, '0')}`
  }
  const hours = Math.floor(totalSec / 3600)
  const minutes = Math.floor((totalSec % 3600) / 60)
  const seconds = totalSec % 60
  return `≈${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
}

function buildDrillV3PlanEstimate(config) {
  const invalid = { kind: 'invalid', text: '待完善', totalMs: null }
  try {
    if (!config || typeof config !== 'object' || Array.isArray(config)) return invalid
    const lanes = config.lanes
    const sets = config.sets
    if (!Array.isArray(lanes) || lanes.length === 0 || !Array.isArray(sets) || sets.length === 0) {
      return invalid
    }

    let syncMode = 'synchronized'
    if (Object.prototype.hasOwnProperty.call(config, 'setSyncMode') && config.setSyncMode !== undefined) {
      if (config.setSyncMode !== 'synchronized' && config.setSyncMode !== 'independent') {
        return invalid
      }
      syncMode = config.setSyncMode
    }

    const parsedLanes = []
    const seenLaneNos = new Set()
    for (let i = 0; i < lanes.length; i++) {
      const lane = lanes[i]
      if (!lane || typeof lane !== 'object' || Array.isArray(lane)) return invalid
      if (!Object.prototype.hasOwnProperty.call(lane, 'laneNo') || !isStrictV3PositiveInt(lane.laneNo)) {
        return invalid
      }
      const laneNo = lane.laneNo
      if (seenLaneNos.has(laneNo) || laneNo !== i + 1) return invalid
      seenLaneNos.add(laneNo)
      if (!isStrictV3PositiveInt(lane.swimmerCount)) return invalid
      let rawStagger = 0
      if (Object.prototype.hasOwnProperty.call(lane, 'staggerMs') && lane.staggerMs !== undefined) {
        if (!isStrictV3NonNegativeInt(lane.staggerMs)) return invalid
        rawStagger = lane.staggerMs
      }
      parsedLanes.push({
        laneNo,
        swimmerCount: lane.swimmerCount,
        effStaggerMs: lane.swimmerCount <= 1 ? 0 : rawStagger
      })
    }

    const syncRestLane = parsedLanes.find(l => l.laneNo === 1)
    if (!syncRestLane) return invalid
    const resolvedSets = []
    let hasInfinite = false

    for (let g = 0; g < sets.length; g++) {
      const setItem = sets[g]
      if (!setItem || typeof setItem !== 'object' || Array.isArray(setItem)) return invalid
      if (!isStrictV3PositiveInt(setItem.periodMs)) return invalid
      if (setItem.repetitions !== null && !isStrictV3PositiveInt(setItem.repetitions)) return invalid

      let rawOverrides = null
      if (Object.prototype.hasOwnProperty.call(setItem, 'laneOverrides') && setItem.laneOverrides !== undefined) {
        if (!setItem.laneOverrides || typeof setItem.laneOverrides !== 'object' || Array.isArray(setItem.laneOverrides)) {
          return invalid
        }
        rawOverrides = setItem.laneOverrides
      }

      const isFinalSet = g === sets.length - 1
      const laneSpecs = []

      for (let l = 0; l < parsedLanes.length; l++) {
        const lane = parsedLanes[l]
        const key = String(lane.laneNo)
        let ov = null
        if (rawOverrides && Object.prototype.hasOwnProperty.call(rawOverrides, key) && rawOverrides[key] !== undefined) {
          if (!rawOverrides[key] || typeof rawOverrides[key] !== 'object' || Array.isArray(rawOverrides[key])) {
            return invalid
          }
          ov = rawOverrides[key]
        }

        let effPeriodMs = setItem.periodMs
        if (ov && Object.prototype.hasOwnProperty.call(ov, 'periodMs') && ov.periodMs !== undefined) {
          if (!isStrictV3PositiveInt(ov.periodMs)) return invalid
          effPeriodMs = ov.periodMs
        }

        let effReps = setItem.repetitions
        if (ov && Object.prototype.hasOwnProperty.call(ov, 'repetitions') && ov.repetitions !== undefined) {
          if (ov.repetitions !== null && !isStrictV3PositiveInt(ov.repetitions)) return invalid
          effReps = ov.repetitions
        }
        if (effReps === null) hasInfinite = true

        let effRestMs = 0
        const needRest = !isFinalSet && (syncMode === 'independent' || lane === syncRestLane)
        if (needRest) {
          const hasOvRest = Boolean(ov && Object.prototype.hasOwnProperty.call(ov, 'restMs') && ov.restMs !== undefined)
          const rawRest = hasOvRest ? ov.restMs : setItem.restMs
          if (rawRest === null) {
            effRestMs = null
          } else if (isStrictV3NonNegativeInt(rawRest)) {
            effRestMs = rawRest
          } else {
            return invalid
          }
        }

        laneSpecs.push({
          laneNo: lane.laneNo,
          swimmerCount: lane.swimmerCount,
          effStaggerMs: lane.effStaggerMs,
          effPeriodMs,
          effReps,
          effRestMs
        })
      }

      resolvedSets.push({
        isFinalSet,
        laneSpecs,
        syncRestSpec: laneSpecs[parsedLanes.indexOf(syncRestLane)]
      })
    }

    if (hasInfinite) {
      return { kind: 'infinite', text: '无限趟', totalMs: null }
    }

    let totalMs = 0
    if (syncMode === 'synchronized') {
      for (let g = 0; g < resolvedSets.length; g++) {
        const rs = resolvedSets[g]
        let groupMax = 0
        for (let l = 0; l < rs.laneSpecs.length; l++) {
          const sp = rs.laneSpecs[l]
          const dur = sp.effPeriodMs * sp.effReps + sp.effStaggerMs * (sp.swimmerCount - 1)
          if (!Number.isSafeInteger(dur) || dur <= 0) return invalid
          if (dur > groupMax) groupMax = dur
        }
        totalMs += groupMax
        if (!Number.isSafeInteger(totalMs)) return invalid
        if (!rs.isFinalSet) {
          const restMs = rs.syncRestSpec.effRestMs
          if (restMs === null) {
            return { kind: 'manual', text: '手动继续', totalMs: null }
          }
          totalMs += restMs
          if (!Number.isSafeInteger(totalMs)) return invalid
        }
      }
    } else {
      let maxLaneTotal = 0
      for (let l = 0; l < parsedLanes.length; l++) {
        let laneTotal = 0
        for (let g = 0; g < resolvedSets.length; g++) {
          const rs = resolvedSets[g]
          const sp = rs.laneSpecs[l]
          const dur = sp.effPeriodMs * sp.effReps + sp.effStaggerMs * (sp.swimmerCount - 1)
          if (!Number.isSafeInteger(dur) || dur <= 0) return invalid
          laneTotal += dur
          if (!Number.isSafeInteger(laneTotal)) return invalid
          if (!rs.isFinalSet) {
            if (sp.effRestMs === null) {
              return { kind: 'manual', text: '手动继续', totalMs: null }
            }
            laneTotal += sp.effRestMs
            if (!Number.isSafeInteger(laneTotal)) return invalid
          }
        }
        if (laneTotal > maxLaneTotal) maxLaneTotal = laneTotal
      }
      totalMs = maxLaneTotal
    }

    if (!Number.isSafeInteger(totalMs) || totalMs <= 0) return invalid
    return { kind: 'finite', text: formatV3PlanTotalMs(totalMs), totalMs }
  } catch (err) {
    return invalid
  }
}

function buildDrillV3FormulaLeft(formula) {
  if (!formula || typeof formula !== 'object') return ''
  const setPrefix = formula.setCount > 1 ? `第${formula.setNo}/${formula.setCount}组 · ` : ''
  let baseSpec = ''
  if (formula.distanceMeters !== null && formula.repetitions !== null) {
    baseSpec = `${formula.distanceMeters}m × ${formula.repetitions}趟`
  } else if (formula.distanceMeters !== null && formula.repetitions === null) {
    baseSpec = `${formula.distanceMeters}m · 无限趟`
  } else if (formula.distanceMeters === null && formula.repetitions !== null) {
    baseSpec = `${formula.repetitions}趟`
  } else {
    baseSpec = '无限趟'
  }
  const compactPeriod = formatV3CompactPeriodMs(formula.periodMs)
  if (formula.hasActiveOverrides) {
    return `${setPrefix}${baseSpec} · 默认 ${compactPeriod}（分道）`
  }
  return `${setPrefix}${baseSpec} · ${compactPeriod}`
}

function isDrillV2CustomDistance(distanceMeters) {
  const d = toV2PositiveInt(distanceMeters)
  return d !== null && !DRILL_V2_QUICK_DISTANCE_VALUES.has(d)
}

function buildDrillV2Summaries(config, idleConfig) {
  const safeCfg = config && typeof config === 'object' && !Array.isArray(config) ? config : null
  const safeIdle = idleConfig && typeof idleConfig === 'object' && !Array.isArray(idleConfig) ? idleConfig : null
  const audio = safeIdle?.audio && typeof safeIdle.audio === 'object' ? safeIdle.audio : null
  const { laneCount } = countDrillTotalSwimmers(safeCfg, safeIdle)

  // 1. Touch mode (depends on single vs multi-lane effective default).
  const defaultTouchMode = laneCount >= 2 ? 'per_lane' : 'single_all'
  let touchMode = defaultTouchMode
  const rawTouchMode = audio && typeof audio.touchMode === 'string' ? audio.touchMode : ''
  if (rawTouchMode === 'focus_lane') {
    touchMode = 'focus_lane'
  } else if (rawTouchMode === 'single_all') {
    touchMode = 'single_all'
  } else if (rawTouchMode === 'per_lane') {
    touchMode = laneCount >= 2 ? 'per_lane' : 'single_all'
  } else if (safeCfg?.touchScope === 'focus_lane') {
    touchMode = 'focus_lane'
  }

  const nonDefault = []
  if (touchMode !== defaultTouchMode) {
    nonDefault.push(touchMode === 'focus_lane' ? '锁定焦点道' : (touchMode === 'single_all' ? '全池智能跟拍' : '按道独立触壁'))
  }

  // 2. Countdown seconds (default: 3).
  const rawCountdown = audio && Object.prototype.hasOwnProperty.call(audio, 'countdownSec')
    ? audio.countdownSec
    : safeCfg?.countdownSec
  const countdownSec = toV2NonNegativeInt(rawCountdown)
  if (countdownSec !== null && countdownSec !== 3) {
    nonDefault.push(countdownSec === 0 ? '无准备倒计时' : `准备${countdownSec}s`)
  }

  // 3. Ready cue (default: true).
  const rawReadyCue = audio && typeof audio.readyCue === 'boolean'
    ? audio.readyCue
    : (typeof safeCfg?.readyCue === 'boolean' ? safeCfg.readyCue : true)
  if (rawReadyCue === false) {
    nonDefault.push('准备音关')
  }

  // 4. Stagger cue mode (default: 'countdown_all').
  const rawCueMode = (audio && typeof audio.staggerCueMode === 'string' ? audio.staggerCueMode : '') ||
    (typeof safeCfg?.staggerCueMode === 'string' ? safeCfg.staggerCueMode : 'countdown_all')
  if (rawCueMode === 'countdown_first_wave') nonDefault.push('首波3-2-1')
  else if (rawCueMode === 'whistle_only') nonDefault.push('仅长哨')
  else if (rawCueMode === 'silent') nonDefault.push('静音仅光效')

  // 5. Announce score (default: true).
  const rawAnnounce = audio && typeof audio.announceScore === 'boolean'
    ? audio.announceScore
    : (typeof safeCfg?.announceScore === 'boolean' ? safeCfg.announceScore : true)
  if (rawAnnounce === false) {
    nonDefault.push('报时关')
  }

  // 6. Multi-lane sound policy (default: 'focus').
  const rawSoundPolicy = (audio && typeof audio.multiLaneSoundPolicy === 'string' ? audio.multiLaneSoundPolicy : '') ||
    (typeof safeCfg?.multiLaneSoundPolicy === 'string' ? safeCfg.multiLaneSoundPolicy : 'focus')
  if (rawSoundPolicy === 'all') {
    nonDefault.push('多道全发声')
  }

  // 7. Set sync mode (default: 'synchronized').
  const rawSyncMode = (audio && typeof audio.setSyncMode === 'string' ? audio.setSyncMode : '') ||
    (typeof safeCfg?.setSyncMode === 'string' ? safeCfg.setSyncMode : 'synchronized')
  if (rawSyncMode === 'independent') {
    nonDefault.push('各道独立衔接')
  }

  // 8. Grace window (default: 10000).
  const hasAudioGrace = Boolean(audio && Object.prototype.hasOwnProperty.call(audio, 'graceMs'))
  const hasCfgGrace = Boolean(safeCfg && Object.prototype.hasOwnProperty.call(safeCfg, 'graceMs'))
  const rawGrace = hasAudioGrace ? audio.graceMs : (hasCfgGrace ? safeCfg.graceMs : 10000)
  if (rawGrace === null) {
    nonDefault.push('不限宽限')
  } else {
    const graceMs = toV2NonNegativeInt(rawGrace)
    if (graceMs !== null && graceMs !== 10000) {
      nonDefault.push(`宽限${Math.round(graceMs / 1000)}s`)
    }
  }

  const moreIsDefault = nonDefault.length === 0
  const moreSummary = moreIsDefault ? '标准配置' : ('已自定义 · ' + nonDefault.join(' · '))

  // Scan active set AND all other sets for real valid laneOverrides.
  const { cfgSets, setCount, activeSetIndex } = resolveActiveSetContext(safeCfg, safeIdle)
  let activeDetails = ''
  const otherItems = []

  if (cfgSets) {
    for (let i = 0; i < cfgSets.length; i++) {
      const s = cfgSets[i]
      const info = inspectSetLaneOverrides(s, laneCount)
      if (!info.hasAny) continue
      const formatted = info.entries.map(formatOverrideEntryText).join('、')
      if (i === activeSetIndex) {
        activeDetails = formatted
      } else {
        const sNo = toV2PositiveInt(s?.setNo) || (i + 1)
        otherItems.push(`第${sNo}组(${formatted})`)
      }
    }
  }

  let overrideSummary = ''
  if (activeDetails && otherItems.length) {
    overrideSummary = `本组覆盖：${activeDetails}；其他组：${otherItems.join('；')}`
  } else if (activeDetails) {
    overrideSummary = setCount > 1 ? `本组覆盖：${activeDetails}` : `各道单独覆盖：${activeDetails}`
  } else if (otherItems.length) {
    overrideSummary = `其他组覆盖：${otherItems.join('；')}`
  }

  return { moreSummary, moreIsDefault, overrideSummary }
}

function getDrillV2Tip(key) {
  const cleanKey = typeof key === 'string' ? key.trim() : ''
  if (!cleanKey || !Object.prototype.hasOwnProperty.call(DRILL_V2_TIPS, cleanKey)) {
    return null
  }
  const tpl = DRILL_V2_TIPS[cleanKey]
  return {
    key: tpl.key,
    title: tpl.title,
    lines: tpl.lines.slice()
  }
}

const drillPage = {
  data: {
    navStyle: '',
    navTitleStyle: '',
    capsuleLeft: 0,
    compact: false,
    phase: 'IDLE',
    access: 'checking',
    accessNote: '',
    handoffPreview: false,
    loadingGuard: true,
    loadingTitle: '正在准备包干模式…',
    loadingDesc: '正在核验教练权限，请稍候',
    guardVisible: false,
    modeBlocked: false,
    modeBlockedNote: '',
    modeBlockedIsInterval: false,
    storageError: '',
    audioNote: '',
    notice: '',
    disclaimer: DISCLAIMER,
    advancedOpen: false,
    v2InfoVisible: false,
    v2InfoKey: '',
    v2InfoTitle: '',
    v2InfoLines: [],
    v2FormulaMain: '',
    v2FormulaMeta: '',
    v2FormulaLeft: '',
    v2FormulaLabel: '',
    v2PlanEstimate: '',
    v2LaneSwimmerMeta: '',
    v2PeriodCompactText: '',
    v2HasCustomDot: false,
    v2ActionMenu: '',
    v2MoreSummary: '',
    v2MoreIsDefault: false,
    v2OverrideSummary: '',
    v2CustomDistanceActive: false,
    v2StartBlockedReason: '',
    topBar: {
      showPause: false,
      setLabel: '',
      syncLabel: '',
      touchScope: 'all_lanes',
      padLayout: 'single',
      touchMode: 'single_all',
      touchScopeLabel: '',
      announceScore: true,
      soundSummary: '',
      totalActiveText: '00:00.0'
    },
    clockPanel: { mainText: '00:00.00', mode: 'elapsed', modeLabel: '准备就绪', subText: '', roundLabel: '', periodLabel: '', graceLabel: '', prepCountdownText: '', overdueText: '', flashActive: false },
    multiLane: false,
    a: null,
    laneStrip: { sharedRoundText: '', bulkHasSwimming: null, s: '', p: '', q: null },
    laneCards: [],
    focusLane: { laneNo: 1, label: '1道', specText: '', useClockDerived: false, clockMs: null, baseT: '', lastNets: '', rows: [] },
    dock: {
      visible: false,
      mode: 'single',
      lanePads: [],
      ps: '',
      hasPlaceholder: false,
      primaryEnabled: false,
      primaryTitle: '',
      primarySubtitle: '',
      canSkip: false,
      skipAttemptKey: '',
      canUndo: false,
      canReassign: false,
      showManualNextSet: false,
      manualNextNeedsConfirm: false,
      nextSetLabel: ''
    },
    pausePanel: { visible: false, autoPauseBanner: '', frozenTimeText: '', confirmFinishOpen: false },
    settlement: { visible: false, overview: null, matrices: [], recentLogs: [] },
    idleConfig: null,
    historyOpen: false,
    historyList: [],
    historyDetail: null,
    historyDetailTitle: '',
    rosterOpen: false,
    rosterTargetSlot: 1,
    rosterTargetLane: 1,
    teamOptions: [],
    rosterTeamId: '',
    rosterTeamIndex: 0,
    rosterQuery: '',
    rosterRows: [],
    rosterBusy: false,
    rosterMore: false,
    matching: false,
    rosterNote: '',
    reassignOpen: false,
    reassignToken: 0,
    reassignSource: null,
    reassignGroups: [],
    reassignFeedback: '',
    periodModalOpen: false,
    periodModalTitle: '',
    periodModalTarget: 'set',
    periodModalLaneNo: 1,
    periodModalHasOverride: false,
    periodMinOptions: PERIOD_MIN_OPTIONS,
    periodSecOptions: PERIOD_SEC_OPTIONS,
    periodCsOptions: PERIOD_CS_OPTIONS,
    periodPickerValue: [1, 30, 0],
    periodModalMin: '01',
    periodModalSec: '30',
    periodModalMs: '000',
    periodMinInput: '01',
    periodSecInput: '30',
    periodMsInput: '000',
    periodModalPreview: '01:30.000',
    periodModalError: '',
    distanceModalOpen: false,
    distanceInput: '',
    distanceModalError: '',
    exporting: false,
    unsavedBanner: false
  },

  onLoad(options = {}) {
    if (!isEmbeddedDrill(this)) {
      this._hostBound = false
      this._hostGen = 0
    }
    this._epoch = 0
    this._authRound = 0
    this._generation = 0
    this._configRevision = 0
    this._rosterRequest = 0
    this._rosterActiveToken = null
    this._unloading = false
    this._unloaded = false
    this._leaveGen = 0
    this._visible = false
    this._auth = null
    this._owner = null
    this._ownerTeamScope = null
    this._store = null
    this._session = null
    this._quarantinedTeamSession = null
    this._clock = null
    this._activeMs = 0
    this._lastCheckpointMs = 0
    this._activeLaneNo = 1
    this._activeSetIndex = 0
    this._lastTeamId = ''
    this._sessionStorageError = ''
    this._preferencesError = ''
    this._storeProblem = ''
    this._saveFailureKind = ''
    this._pendingBeginAuthRevoked = false
    this._lastConfirmedSessionId = ''
    this._lastConfirmedRevision = 0
    this._audioNote = ''
    this._notice = ''
    this._confirmFinishOpen = false
    this._flashActive = false
    this._flashTimer = null
    this._saveTimer = null
    this._tickTimer = null
    this._recheckTimer = null
    this._authorization = null
    this._authorizationMeta = null
    this._exportRun = null
    this._leaveModalOpen = false
    this._lastNetByRoundCache = null
    this._historySession = null
    this._historyVerifyToken = 0
    this._sessionVerifyToken = 0
    this._historyVerifiedAthletes = new Map()
    this._historyRevokedAthleteIds = new Set()
    this._verifiedAthletes = new Map()
    this._revokedAthleteIds = new Set()
    this._reassignRecordId = ''
    this._reassignToken = 0
    this._reassignContext = null
    this._reassignPreviewMap = new Map()
    this._reassignFeedbackTimer = null
    this._slotBindSeq = 0
    this._slotBindVersion = new Map()
    this._seenTouches = new WeakSet()
    this._padLayout = 'per_lane'
    this._contactsById = new Map()
    this._contactByLane = new Map()
    this._laneRawTouchIds = new Map()
    this._laneMultiTouchLocked = new Set()
    this._contact = null
    this._lastVm = null
    this._rosterRows = []
    this._rosterPage = emptyRosterPage()
    this._modeSwitching = null
    this._handoffPreview = false
    this._handoffFromLoad = false
    this._handoffRelayFromLoad = null
    this._handoffSessionGeneration = 0
    this._handoffAuthExpiresAt = 0
    this._handoffExpiryTimer = null
    this._relayedAuthActive = false
    this._leavingAssistant = false
    this._v2DisplayCache = null
    this._v2StartBlockedReason = ''

    const modeCheck = Config.validateRouteMode(options?.mode)
    this._modeBlocked = !modeCheck.ok
    this._modeBlockedNote = modeCheck.ok ? '' : modeCheck.message
    this.setData({ modeBlockedIsInterval: Boolean(modeCheck && modeCheck.mode === 'interval') })
    this._config = Config.createDefaultConfig()
    const embeddedLoad = isEmbeddedDrill(this)
    const expectedLoadHandoff = embeddedLoad ? this._hostExpectedHandoff : undefined
    if (!this._modeBlocked && (!embeddedLoad || expectedLoadHandoff)) {
      const consumed = embeddedLoad
        ? consumeModeHandoffWithSession('send-off', expectedLoadHandoff)
        : consumeModeHandoffWithSession('send-off')
      if (consumed && (!embeddedLoad || (consumed.ticket === expectedLoadHandoff.ticket &&
        (expectedLoadHandoff.sessionGeneration > 0
          ? consumed.sessionGeneration === expectedLoadHandoff.sessionGeneration
          : !consumed.sessionGeneration)))) {
        if (consumed.sessionGeneration > 0) {
          this._handoffRelayFromLoad = consumed
        } else {
          this._handoffPreview = true
          this._handoffFromLoad = true
        }
      }
    }

    this._drillCues = createDrillCues(wx, {
      onVoiceError: () => {
        if (!this._unloading && this._visible && this._effectiveConfig().announceScore) {
          this._audioNote = '当前设备暂无法播放到达净时语音。'
          this._publish()
        }
      }
    })
    this._measure()
    cleanDrillExportFiles(wx)
    this._publish(true)
  },

  onResize() {
    this._measure()
  },

  _measure() {
    const { navStyle, navTitleStyle, metrics } = getNextNavMetrics()
    let compact = false
    let capsuleLeft = 0
    try {
      const info = typeof wx.getWindowInfo === 'function' ? wx.getWindowInfo() : wx.getSystemInfoSync()
      compact = info.windowHeight < 640
      const menu = wx.getMenuButtonBoundingClientRect?.()
      if (info.windowWidth && menu?.left) capsuleLeft = Math.max(0, Math.ceil(info.windowWidth - menu.left))
    } catch (err) { /* Fallback margins keep nav safe. */ }
    this._compact = compact
    const overhang = Math.max(0, (44 - metrics.menuHeight) / 2)
    if (!this._unloading) {
      this.setData({
        navStyle: navStyle + 'margin-bottom:' + Math.ceil(overhang) + 'px;',
        navTitleStyle,
        compact,
        capsuleLeft
      })
    }
  },

  onShow() {
    this._visible = true
    this._epoch++
    this._generation++
    this._auth = null
    this._relayedAuthActive = false
    this._leavingAssistant = false
    this._clearHandoffExpiryTimer()
    this._handoffAuthExpiresAt = 0
    const embeddedShow = isEmbeddedDrill(this)
    const expectedShowHandoff = embeddedShow ? this._hostExpectedHandoff : undefined
    if (embeddedShow) this._hostExpectedHandoff = null
    let relayProof = null
    if (this._handoffRelayFromLoad) {
      relayProof = this._handoffRelayFromLoad
      this._handoffRelayFromLoad = null
      this._handoffFromLoad = false
      this._handoffPreview = false
    } else if (this._handoffFromLoad) {
      this._handoffFromLoad = false
      this._handoffPreview = !this._modeBlocked && !this._session
    } else if (!this._modeBlocked && !this._session && (!embeddedShow || expectedShowHandoff)) {
      const consumed = embeddedShow
        ? consumeModeHandoffWithSession('send-off', expectedShowHandoff)
        : consumeModeHandoffWithSession('send-off')
      if (consumed && (!embeddedShow || (consumed.ticket === expectedShowHandoff.ticket &&
        (expectedShowHandoff.sessionGeneration > 0
          ? consumed.sessionGeneration === expectedShowHandoff.sessionGeneration
          : !consumed.sessionGeneration)))) {
        if (consumed.sessionGeneration > 0) {
          relayProof = consumed
          this._handoffPreview = false
        } else {
          this._handoffPreview = true
        }
      } else {
        this._handoffPreview = false
      }
    } else {
      this._handoffPreview = false
    }
    if (relayProof && !this._modeBlocked && !this._session) {
      const proofMatchesOwner = !embeddedShow || Boolean(
        expectedShowHandoff &&
        expectedShowHandoff.sessionGeneration > 0 &&
        relayProof.ticket === expectedShowHandoff.ticket &&
        relayProof.sessionGeneration === expectedShowHandoff.sessionGeneration
      )
      const relayed = proofMatchesOwner ? claimAssistantAuthSession('send-off', relayProof) : null
      if (relayed && relayed.auth && (!embeddedShow || relayed.sessionGeneration === expectedShowHandoff.sessionGeneration)) {
        this._handoffSessionGeneration = relayed.sessionGeneration
        this._relayedAuthActive = true
        this._armHandoffExpiry(relayed.expiresAt)
        this._applyAuthorization(relayed.auth, { skipAutoVerify: true, fromRelay: true })
      } else {
        this._handoffSessionGeneration = 0
      }
    }
    this._drillCues?.setInterrupted(false)
    this._audioNote = ''
    if (!this._exportRun && this.data.exporting && !this._unloading) {
      this.setData({ exporting: false })
    }
    if (!this._modeBlocked && !this._keepScreenRequested) {
      this._keepScreenRequested = true
      try { wx.setKeepScreenOn?.({ keepScreenOn: true, fail() {} }) } catch (err) { /* Optional. */ }
    }
    this._watchDevice()
    if (!this._relayedAuthActive) this._publish(true)
    this._verifyAuthorization()
    clearInterval(this._recheckTimer)
    this._recheckTimer = setInterval(() => this._verifyAuthorization(), RECHECK_MS)
  },

  // P0-05, P1-05, P1-07, P1-A strict onHide sequence with guaranteed finally cleanup.
  onHide() {
    const wasVisible = this._visible
    if (!wasVisible) {
      if (this._keepScreenRequested) {
        this._keepScreenRequested = false
        try { wx.setKeepScreenOn?.({ keepScreenOn: false, fail() {} }) } catch (err) { /* Optional. */ }
      }
      return
    }
    try {
      markAssistantHidden({ mode: 'send-off', sessionGeneration: this._handoffSessionGeneration })
      this._releaseContact({ settle: true, silent: true, stateOnly: true })
      if (this._session && Engine.isActivePhase(this._session.state.phase)) {
        const activeMs = this._sampleActiveMsSafe()
        const pRes = Engine.pauseSession(this._session, { activeMs, wallNow: Date.now(), reason: 'background' })
        if (pRes.ok) {
          this._activeMs = this._session.state.frozenActiveMs
        } else if (pRes.finished || this._session.state.phase === 'FINISHED') {
          this._activeMs = this._session.state.activeMs
          this._onSessionFinished()
        }
        if (this._store && (!this._store.writeProtected || this._store.unconfirmed)) this._persistWithTornHeal()
        else this._clearSaveTimer()
      } else if (this._session && this._store && this._hasUnsavedSessionChanges()) {
        // P0-03.2: even if _saveTimer is already cleared, make one synchronous save attempt for dirty/failed state.
        if (!this._store.writeProtected || this._store.unconfirmed) this._persistWithTornHeal()
        else this._clearSaveTimer()
      } else if (this._quarantinedTeamSession && this._store && (!this._store.writeProtected || this._store.unconfirmed)) {
        this._retryPersistQuarantinedTeamSession()
      } else if (this._saveTimer) {
        this._clearSaveTimer()
      }
    } catch (err) {
      /* Cleanup below MUST still run unconditionally in finally. */
    } finally {
      if (this._keepScreenRequested) {
        this._keepScreenRequested = false
        try { wx.setKeepScreenOn?.({ keepScreenOn: false, fail() {} }) } catch (err) { /* Optional. */ }
      }
      this._visible = false
      this._epoch++
      this._authRound++
      this._generation++
      this._auth = null
      this._handoffPreview = false
      this._handoffFromLoad = false
      this._handoffRelayFromLoad = null
      this._relayedAuthActive = false
      this._clearHandoffExpiryTimer()
      this._handoffAuthExpiresAt = 0
      this._modeSwitching = null

      this._clearSaveTimer()
      this._stopTimers()
      this._drillCues?.stopAll()
      this._drillCues?.release()
      this._unwatchDevice()
      clearInterval(this._recheckTimer)
      this._recheckTimer = null
      this._lastNetByRoundCache = null

      if (!this._unloading) {
        this._publish(true)
      }
      this._clearSensitiveRuntimeState()
    }
  },

  onUnload() {
    if (this._unloaded) return
    const wasVisible = Boolean(this._visible)
    this._unloading = true
    this._unloaded = true
    this._leaveGen = (this._leaveGen || 0) + 1
    onAssistantPageUnload({ mode: 'send-off', sessionGeneration: this._handoffSessionGeneration })
    this._handoffSessionGeneration = 0
    this._handoffRelayFromLoad = null
    this._relayedAuthActive = false
    this._clearHandoffExpiryTimer()
    this._handoffAuthExpiresAt = 0
    try {
      this.onHide()
      if (!wasVisible && this._session && this._store && this._hasUnsavedSessionChanges() &&
        (!this._store.writeProtected || this._store.unconfirmed)) {
        this._persistWithTornHeal()
      } else if (!wasVisible && this._quarantinedTeamSession && this._store &&
        (!this._store.writeProtected || this._store.unconfirmed)) {
        this._retryPersistQuarantinedTeamSession()
      } else {
        this._clearSaveTimer()
      }
    } catch (err) {
      /* Cleanup below MUST still run unconditionally in finally. */
    } finally {
      if (this._keepScreenRequested) {
        this._keepScreenRequested = false
        try { wx.setKeepScreenOn?.({ keepScreenOn: false, fail() {} }) } catch (err) { /* Optional. */ }
      }
      this._clearSaveTimer()
      this._stopTimers()
      this._store?.close()
      this._store = null
      this._drillCues?.release()
      this._drillCues?.close()
      this._sessionVerifyToken++
      this._session = null
      this._quarantinedTeamSession = null
      this._config = null
      this._owner = null
      this._ownerTeamScope = null
      this._auth = null
      this._clock = null
      this._handoffPreview = false
      this._handoffFromLoad = false
      this._modeSwitching = null
      this._lastNetByRoundCache = null
      this._clearSensitiveRuntimeState()
    }
  },

  // P1-A & P1-03: unconditionally wipe sensitive internal caches and modal/dock/view fields even during onUnload.
  _clearSensitiveRuntimeState() {
    this._lastVm = null
    this._sessionVerifyToken++
    this._rosterRequest++
    this._rosterActiveToken = null
    this._matchRun = null
    this._rosterRows = []
    this._rosterPage = emptyRosterPage()
    this._historySession = null
    this._historyVerifyToken++
    this._historyVerifiedAthletes = new Map()
    this._historyRevokedAthleteIds = new Set()
    this._verifiedAthletes = new Map()
    this._revokedAthleteIds = new Set()
    this._reassignRecordId = ''
    this._reassignContext = null
    this._reassignPreviewMap = new Map()
    this._clearReassignFeedback({ skipSetData: true })
    this._reassignToken++
    this._exportRun = null
    this._leaveModalOpen = false
    this._lastNetByRoundCache = null
    this._authorization = null
    this._authorizationMeta = null
    this._clearAllContacts()
    this._confirmFinishOpen = false
    this._v2DisplayCache = null
    this._v2StartBlockedReason = ''

    const clearedData = {
      exporting: false,
      advancedOpen: false,
      v2InfoVisible: false,
      v2InfoKey: '',
      v2InfoTitle: '',
      v2InfoLines: [],
      v2FormulaMain: '',
      v2FormulaMeta: '',
      v2FormulaLeft: '',
      v2FormulaLabel: '',
      v2PlanEstimate: '',
      v2LaneSwimmerMeta: '',
      v2PeriodCompactText: '',
      v2HasCustomDot: false,
      v2ActionMenu: '',
      v2MoreSummary: '',
      v2MoreIsDefault: false,
      v2OverrideSummary: '',
      v2CustomDistanceActive: false,
      v2StartBlockedReason: '',
      historyOpen: false,
      historyList: [],
      historyDetail: null,
      historyDetailTitle: '',
      rosterOpen: false,
      teamOptions: [],
      rosterTeamId: '',
      rosterTeamIndex: 0,
      rosterQuery: '',
      rosterRows: [],
      rosterBusy: false,
      rosterMore: false,
      matching: false,
      rosterNote: '',
      reassignOpen: false,
      reassignToken: this._reassignToken,
      reassignSource: null,
      reassignGroups: [],
      reassignFeedback: '',
      periodModalOpen: false,
      distanceModalOpen: false,
      handoffPreview: false,
      clockPanel: { mainText: '00:00.00', mode: 'elapsed', modeLabel: '', subText: '', roundLabel: '', periodLabel: '', graceLabel: '', prepCountdownText: '', overdueText: '', flashActive: false },
      dock: {
        visible: false,
        mode: 'single',
        lanePads: [],
        ps: '',
        hasPlaceholder: false,
        primaryEnabled: false,
        primaryTitle: '',
        primarySubtitle: '',
        canSkip: false,
        skipAttemptKey: '',
        canUndo: false,
        canReassign: false,
        showManualNextSet: false,
        manualNextNeedsConfirm: false,
        nextSetLabel: ''
      },
      focusLane: { laneNo: 1, label: '1道', specText: '', useClockDerived: false, clockMs: null, baseT: '', lastNets: '', rows: [] },
      a: null,
      laneStrip: { sharedRoundText: '', bulkHasSwimming: null, s: '', p: '', q: null },
      laneCards: [],
      settlement: { visible: false, overview: null, matrices: [], recentLogs: [] },
      idleConfig: null
    }
    if (this._unloading) {
      Object.assign(this.data, clearedData)
    } else {
      this.setData(clearedData)
    }
  },

  _stopTimers() {
    if (this._tickTimer) {
      clearInterval(this._tickTimer)
      this._tickTimer = null
    }
    if (this._flashTimer) {
      clearTimeout(this._flashTimer)
      this._flashTimer = null
      this._flashActive = false
    }
  },

  _clearSaveTimer() {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer)
      this._saveTimer = null
    }
  },

  _watchDevice() {
    this._unwatchDevice()
    this._networkListener = info => {
      if (!this._visible) return
      if (info?.isConnected === false) {
        this._epoch++
        this._authorization = null
        this._authorizationMeta = null
        this._applyAuthorization({ status: 'unknown' })
      } else if (info?.isConnected) {
        this._verifyAuthorization()
      }
    }
    this._interruptionListener = () => {
      if (!this._visible) return
      this._drillCues?.setInterrupted(true)
      this._audioNote = '音频被系统中断，恢复后可继续提示音。'
      this._publish()
    }
    this._interruptionEnded = () => {
      if (!this._visible) return
      this._drillCues?.setInterrupted(false)
      this._audioNote = ''
      if (this._hasScope() && !this._modeBlocked) this._configureAudio()
      this._publish()
    }
    try { wx.onNetworkStatusChange?.(this._networkListener) } catch (err) { /* Optional. */ }
    try { wx.onAudioInterruptionBegin?.(this._interruptionListener) } catch (err) { /* Optional. */ }
    try { wx.onAudioInterruptionEnd?.(this._interruptionEnded) } catch (err) { /* Optional. */ }
  },

  _unwatchDevice() {
    try { wx.offNetworkStatusChange?.(this._networkListener) } catch (err) { /* Optional. */ }
    try { wx.offAudioInterruptionBegin?.(this._interruptionListener) } catch (err) { /* Optional. */ }
    try { wx.offAudioInterruptionEnd?.(this._interruptionEnded) } catch (err) { /* Optional. */ }
  },

  _clearReassignFeedback({ skipSetData = false } = {}) {
    if (this._reassignFeedbackTimer) {
      clearTimeout(this._reassignFeedbackTimer)
      this._reassignFeedbackTimer = null
    }
    if (skipSetData) return
    if (this._unloading) {
      this.data.reassignFeedback = ''
    } else if (this.data.reassignFeedback) {
      this.setData({ reassignFeedback: '' })
    }
  },

  _showReassignFeedback(text) {
    this._clearReassignFeedback({ skipSetData: true })
    if (this._unloading) return
    this.setData({ reassignFeedback: text })
    this._reassignFeedbackTimer = setTimeout(() => {
      this._reassignFeedbackTimer = null
      if (this._unloading) {
        this.data.reassignFeedback = ''
        return
      }
      if (this.data.reassignFeedback) {
        this.setData({ reassignFeedback: '' })
      }
    }, REASSIGN_FEEDBACK_MS)
  },

  _closeReassignModal() {
    this._clearReassignFeedback({ skipSetData: true })
    this._reassignRecordId = ''
    this._reassignContext = null
    this._reassignPreviewMap = new Map()
    this._reassignToken++
    if (!this._unloading) {
      this.setData({
        reassignOpen: false,
        reassignToken: this._reassignToken,
        reassignSource: null,
        reassignGroups: [],
        reassignFeedback: ''
      })
    } else {
      this.data.reassignOpen = false
      this.data.reassignToken = this._reassignToken
      this.data.reassignSource = null
      this.data.reassignGroups = []
      this.data.reassignFeedback = ''
    }
  },

  _onSessionFinished() {
    this._clearAllContacts()
    this._lastNetByRoundCache = null
    if (this._session?.state && Number.isSafeInteger(this._session.state.activeMs)) {
      this._activeMs = this._session.state.activeMs
    }
    this._closeReassignModal()
    this._stopTimers()
  },

  _closeNameModals() {
    this._closeReassignModal()
    this._rosterRequest++
    this._rosterActiveToken = null
    this._matchRun = null
    this._rosterRows = []
    this._rosterPage = emptyRosterPage()
    if (!this._unloading) {
      this.setData({
        rosterOpen: false,
        teamOptions: [],
        rosterTeamId: '',
        rosterTeamIndex: 0,
        rosterQuery: '',
        rosterRows: [],
        rosterBusy: false,
        rosterMore: false,
        matching: false,
        rosterNote: ''
      })
    }
  },

  _closeModalsSilently() {
    this._historySession = null
    this._historyVerifyToken++
    this._historyVerifiedAthletes = new Map()
    this._historyRevokedAthleteIds = new Set()
    this._closeNameModals()
    const modalPatch = {
      historyOpen: false,
      historyList: [],
      historyDetail: null,
      historyDetailTitle: '',
      periodModalOpen: false,
      distanceModalOpen: false,
      v2InfoVisible: false,
      v2InfoKey: '',
      v2InfoTitle: '',
      v2InfoLines: [],
      v2ActionMenu: ''
    }
    if (!this._unloading) {
      this.setData(modalPatch)
    } else {
      Object.assign(this.data, modalPatch)
    }
  },

  onVerify() {
    if (!this._visible || this._unloading || this._unloaded || this._hostDetached ||
      this._leavingAssistant || this._modeBlocked) return
    if (this._authorization && this._authorizationMeta?.epoch === this._epoch) return this._authorization
    return this._verifyAuthorization()
  },

  async _verifyAuthorization({ skipAutoVerify = false } = {}) {
    if (!this._visible) return null
    if (this._authorization && this._authorizationMeta?.epoch === this._epoch) {
      if (skipAutoVerify && this._authorizationMeta) {
        this._authorizationMeta.skipAutoVerify = true
      }
      return this._authorization
    }
    const epoch = this._epoch
    const current = () => this._visible && !this._leavingAssistant && this._epoch === epoch
    const meta = { epoch, skipAutoVerify: Boolean(skipAutoVerify) }
    const pending = (async () => {
      let auth
      try { auth = await authorize(current) } catch (err) { auth = { status: 'unknown' } }
      if (!auth || !current()) return null
      this._applyAuthorization(auth, { skipAutoVerify: meta.skipAutoVerify })
      return auth
    })()
    this._authorization = pending
    this._authorizationMeta = meta
    try { return await pending } finally {
      if (this._authorization === pending) {
        this._authorization = null
        this._authorizationMeta = null
      }
    }
  },

  _handleRosterAuthChanged() {
    clearAssistantAuthSession()
    this._handoffSessionGeneration = 0
    this._epoch++
    this._authRound++
    this._verifiedAthletes = new Map()
    this._revokedAthleteIds = new Set()
    this._exportRun = null
    this._leaveModalOpen = false
    this._lastNetByRoundCache = null
    this._authorization = null
    this._authorizationMeta = null
    this._closeNameModals()
    this._applyAuthorization({ status: 'unknown' })
  },

  // P0-D: immediately revoke display/audio/tokens, protect original-owner unsaved data in original store, then detach.
  _preserveOriginalScopeBeforeDetach(pauseReason = 'auth-unknown') {
    clearAssistantAuthSession()
    this._handoffSessionGeneration = 0
    try {
      this._stopTimers()
      this._drillCues?.stopAll()
      this._drillCues?.release()
      // P0-D: silent + stateOnly release MUST NOT persist or publish before owner verification.
      this._releaseContact({ settle: true, silent: true, stateOnly: true })
      this._exportRun = null
      this._authRound++
      this._verifiedAthletes = new Map()
      this._revokedAthleteIds = new Set()
      this._lastNetByRoundCache = null
      this._closeModalsSilently()
      if (!this._unloading && this.data.exporting) this.setData({ exporting: false })
      // An existing preview already hides the old scope until authorization settles.
      if (!this.data.hostPreview) this._publish(true)

      // Strictly persist ONLY into the original owner's already-open store before detaching.
      if (this._session && this._store && this._owner &&
        sameOwner(this._session.state?.owner, this._owner) &&
        (!this._store.writeProtected || this._store.unconfirmed)) {
        try {
          if (Engine.isActivePhase(this._session.state.phase)) {
            const activeMs = this._sampleActiveMsSafe()
            const pRes = Engine.pauseSession(this._session, { activeMs, wallNow: Date.now(), reason: pauseReason })
            if (pRes.ok) this._activeMs = this._session.state.frozenActiveMs
            else if (pRes.finished || this._session.state.phase === 'FINISHED') {
              this._activeMs = this._session.state.activeMs
              this._onSessionFinished()
            }
          }
          if (this._hasUnsavedSessionChanges()) {
            this._persistWithTornHeal()
          }
        } catch (err) {
          /* Never block scope detachment or leak across owners. */
        }
      } else if (this._quarantinedTeamSession && this._store && this._owner &&
        sameOwner(this._quarantinedTeamSession.owner, this._owner) &&
        (!this._store.writeProtected || this._store.unconfirmed)) {
        this._retryPersistQuarantinedTeamSession()
      }
    } finally {
      this._clearSensitiveRuntimeState()
      this._detachScope()
    }
  },

  _forcePauseActiveSessionState(session, freezeMs, reason = 'auth-unknown', { skipEnginePause = false } = {}) {
    if (!session?.state || !Engine.isActivePhase(session.state.phase)) return false
    const safeFreezeMs = Number.isSafeInteger(freezeMs) && freezeMs >= 0
      ? freezeMs
      : (Number.isSafeInteger(session.state.activeMs) && session.state.activeMs >= 0 ? session.state.activeMs : 0)
    const wallNow = Date.now()
    if (!skipEnginePause) {
      try {
        Engine.pauseSession(session, { activeMs: safeFreezeMs, wallNow, reason })
      } catch (err) {
        /* Fall through to defensive PAUSED convergence below. */
      }
    }
    if (!Engine.isActivePhase(session.state.phase)) {
      if (session.state.phase === 'PAUSED') {
        const st = session.state
        if (!Number.isSafeInteger(st.frozenActiveMs) || st.frozenActiveMs < 0) st.frozenActiveMs = safeFreezeMs
        if (!Number.isSafeInteger(st.activeMs) || st.activeMs < 0) st.activeMs = st.frozenActiveMs
        if (!st.phaseBeforePause) st.phaseBeforePause = 'RUNNING'
        if (!st.pauseReason) st.pauseReason = reason
        if (!Number.isFinite(st.pausedAtWall)) st.pausedAtWall = wallNow
        st.cueCursorMs = Math.max(Number.isSafeInteger(st.cueCursorMs) ? st.cueCursorMs : 0, st.frozenActiveMs)
        st.lastWall = Math.max(Number.isFinite(st.lastWall) ? st.lastWall : 0, wallNow)
      }
      return true
    }
    const st = session.state
    st.phaseBeforePause = st.phase
    st.phase = 'PAUSED'
    st.pauseReason = reason
    st.pausedAtWall = wallNow
    st.frozenActiveMs = safeFreezeMs
    st.activeMs = safeFreezeMs
    st.cueCursorMs = Math.max(Number.isSafeInteger(st.cueCursorMs) ? st.cueCursorMs : 0, safeFreezeMs)
    st.lastWall = Math.max(Number.isFinite(st.lastWall) ? st.lastWall : 0, wallNow)
    st.revision = (st.revision || 0) + 1
    return true
  },

  _retryPersistQuarantinedTeamSession() {
    const q = this._quarantinedTeamSession
    if (!q) return false
    if (!q.session || !this._owner || !q.session.state?.owner ||
      !sameOwner(q.owner, q.session.state.owner) ||
      !sameOwner(q.owner, this._owner) ||
      !sameOwner(q.session.state.owner, this._owner) ||
      (this._auth?.status === 'allowed' && (!sameOwner(this._auth, q.owner) || !sameOwner(this._auth, q.session.state.owner)))) {
      this._quarantinedTeamSession = null
      this._sessionStorageError = ''
      this._saveFailureKind = ''
      this._clearSensitiveRuntimeState()
      return false
    }
    if (!this._store) return false
    if (this._store.writeProtected && !this._store.unconfirmed) return false
    try {
      if (this._store.unconfirmed) {
        const healed = this._store.retryUnconfirmed({
          validatePendingSession: info => this._validatePendingSessionForRetry(info)
        })
        if (!healed.ok) {
          const problem = this._describeStoreProblem(this._store)
          if (problem) this._storeProblem = problem
          this._sessionStorageError = problem || '快照损坏槽安全重试未确认，原队伍未落盘记录已隔离保留。'
          return false
        }
      }
      const isFinished = q.session.state?.phase === 'FINISHED'
      const result = isFinished
        ? this._store.archive(q.session)
        : this._store.save(q.session)
      if (result && result.ok) {
        this._quarantinedTeamSession = null
        this._sessionStorageError = ''
        this._saveFailureKind = ''
        if (!this._store.writeProtected && !this._store.review && !this._store.readFailed) {
          this._storeProblem = ''
        }
        return true
      }
      this._saveFailureKind = isFinished ? 'archive_failed' : 'snapshot_failed'
      const problem = this._describeStoreProblem(this._store)
      if (problem && (result?.error === 'protected' || result?.error === 'review' || result?.error === 'conflict')) {
        this._storeProblem = problem
      }
      this._sessionStorageError = problem || '切队前原队伍训练记录仍未确认保存，已隔离保留未落盘快照；请切回原队伍后重试保存。'
      return false
    } catch (err) {
      this._saveFailureKind = q.session.state?.phase === 'FINISHED' ? 'archive_failed' : 'snapshot_failed'
      this._sessionStorageError = '切队前原队伍训练记录保存异常，已隔离保留未落盘快照；请切回原队伍后重试保存。'
      return false
    }
  },

  _preserveSessionAndClearOnTeamScopeChange() {
    const priorSession = this._session
    const priorOwner = this._owner ? { account: this._owner.account, scope: this._owner.scope } : null
    const priorTeamScope = Array.isArray(this._ownerTeamScope) ? [...this._ownerTeamScope] : []
    this._stopTimers()
    this._drillCues?.stopAll()
    this._drillCues?.release()
    this._releaseContact({ settle: true, silent: true, stateOnly: true })
    const sessionMatchesOwner = Boolean(
      priorSession && priorOwner && priorSession.state?.owner &&
      sameOwner(priorSession.state.owner, priorOwner)
    )
    let savedOk = true
    let saveThrew = false
    let pauseAnomalous = false
    let freezeMs = Number.isSafeInteger(this._activeMs) && this._activeMs >= 0
      ? this._activeMs
      : (Number.isSafeInteger(priorSession?.state?.activeMs) && priorSession.state.activeMs >= 0 ? priorSession.state.activeMs : 0)
    if (priorSession && sessionMatchesOwner) {
      if (Engine.isActivePhase(priorSession.state.phase)) {
        try {
          const sampled = this._sampleActiveMsSafe()
          if (Number.isSafeInteger(sampled) && sampled >= 0) freezeMs = sampled
          Engine.pauseSession(priorSession, { activeMs: freezeMs, wallNow: Date.now(), reason: 'auth-unknown' })
        } catch (err) {
          pauseAnomalous = true
        }
        if (Engine.isActivePhase(priorSession.state.phase)) {
          pauseAnomalous = true
          this._forcePauseActiveSessionState(priorSession, freezeMs, 'auth-unknown', { skipEnginePause: true })
        }
        if (priorSession.state.phase === 'PAUSED') {
          const frozen = Number.isSafeInteger(priorSession.state.frozenActiveMs) && priorSession.state.frozenActiveMs >= 0
            ? priorSession.state.frozenActiveMs
            : freezeMs
          priorSession.state.frozenActiveMs = frozen
          this._activeMs = frozen
          freezeMs = frozen
        } else if (priorSession.state.phase === 'FINISHED') {
          const finMs = Number.isSafeInteger(priorSession.state.activeMs) && priorSession.state.activeMs >= 0
            ? priorSession.state.activeMs
            : freezeMs
          this._activeMs = finMs
          freezeMs = finMs
          this._onSessionFinished()
        }
      }
      const canAttemptPersist = Boolean(
        this._store && (!this._store.writeProtected || this._store.unconfirmed)
      )
      if (canAttemptPersist) {
        try {
          if (this._hasUnsavedSessionChanges()) {
            savedOk = this._persistWithTornHeal() === true
          }
        } catch (err) {
          savedOk = false
          saveThrew = true
        }
      } else if (this._hasUnsavedSessionChanges()) {
        savedOk = false
      }
    }
    const priorActiveMs = priorSession && sessionMatchesOwner
      ? (priorSession.state?.phase === 'PAUSED'
        ? (Number.isSafeInteger(priorSession.state.frozenActiveMs) ? priorSession.state.frozenActiveMs : freezeMs)
        : (Number.isSafeInteger(priorSession.state?.activeMs) ? priorSession.state.activeMs : freezeMs))
      : 0
    this._clearSaveTimer()
    this._sessionVerifyToken++
    this._session = null
    this._clock = null
    this._activeMs = 0
    this._lastCheckpointMs = 0
    this._lastConfirmedSessionId = ''
    this._lastConfirmedRevision = 0
    this._confirmFinishOpen = false
    if (priorSession && sessionMatchesOwner && !savedOk) {
      const failKind = priorSession.state?.phase === 'FINISHED' ? 'archive_failed' : 'snapshot_failed'
      this._quarantinedTeamSession = {
        session: priorSession,
        owner: { account: priorSession.state.owner.account, scope: priorSession.state.owner.scope },
        teamScope: priorTeamScope,
        activeMs: priorActiveMs,
        pauseAnomalous,
        saveFailureKind: failKind
      }
      this._saveFailureKind = failKind
      if (saveThrew || !this._sessionStorageError) {
        this._sessionStorageError = '切队前原队伍训练记录保存失败，已隔离保留未落盘快照；请切回原队伍后重试保存。'
      }
    }
    this._clearSensitiveRuntimeState()
  },

  _clearHandoffExpiryTimer() {
    if (this._handoffExpiryTimer) {
      clearTimeout(this._handoffExpiryTimer)
      this._handoffExpiryTimer = null
    }
  },

  _isRelayedAuthExpired() {
    return this._handoffAuthExpiresAt > 0 && Date.now() >= this._handoffAuthExpiresAt
  },

  _armHandoffExpiry(expiresAt) {
    this._clearHandoffExpiryTimer()
    if (!Number.isFinite(expiresAt) || expiresAt <= 0) {
      this._handoffAuthExpiresAt = 0
      return
    }
    this._handoffAuthExpiresAt = expiresAt
    const epoch = this._epoch
    const delay = Math.max(0, expiresAt - Date.now())
    this._handoffExpiryTimer = setTimeout(() => {
      this._handoffExpiryTimer = null
      if (!this._visible || this._unloading || this._epoch !== epoch) return
      if (this._isRelayedAuthExpired()) this._expireRelayedAuth()
    }, delay)
  },

  _expireRelayedAuth() {
    this._clearHandoffExpiryTimer()
    this._handoffAuthExpiresAt = 0
    this._relayedAuthActive = false
    this._handoffSessionGeneration = 0
    clearAssistantAuthSession()
    this._applyAuthorization({ status: 'unknown' })
  },

  _enforceRelayedAuthFreshness() {
    if (!this._isRelayedAuthExpired()) return true
    this._expireRelayedAuth()
    return false
  },

  _applyAuthorization(auth, { skipAutoVerify = false, fromRelay = false } = {}) {
    this._handoffPreview = false
    this._handoffFromLoad = false
    this._handoffRelayFromLoad = null
    this._v2StartBlockedReason = ''
    const prior = this._auth
    const identityOrTeamsChanged = !sameIdentity(prior, auth) || !sameTeamList(prior, auth)
    if (!fromRelay) {
      this._clearHandoffExpiryTimer()
      this._handoffAuthExpiresAt = 0
      this._relayedAuthActive = false
      const mayEstablishRelay = !this._leavingAssistant && this._visible && !this._unloading
      if (mayEstablishRelay && auth.status === 'allowed' && (prior?.status !== 'allowed' || !identityOrTeamsChanged)) {
        const stored = setAssistantAuthSession(auth, {
          mode: 'send-off',
          preserveGeneration: prior && !identityOrTeamsChanged ? this._handoffSessionGeneration : 0
        })
        this._handoffSessionGeneration = stored ? stored.sessionGeneration : 0
      } else {
        clearAssistantAuthSession()
        this._handoffSessionGeneration = 0
      }
    }
    const switchingOwner = auth.status === 'allowed' && this._owner && !sameOwner(this._owner, auth)
    if (switchingOwner) {
      // A foreground recheck can change clubs without onHide entering preview first.
      const embedded = isEmbeddedDrill(this)
      this._auth = embedded ? null : { status: 'unknown' }
      if (embedded && !this.data.hostPreview) this._publish(true)
    }
    if (identityOrTeamsChanged) {
      this._lastNetByRoundCache = null
      this._closeModalsSilently()
      this._exportRun = null
      if (!this._unloading && this.data.exporting) this.setData({ exporting: false })
    }
    if (auth.status === 'allowed') {
      const nextTeamScope = normalizeTeamScope(auth)
      if (switchingOwner) {
        this._preserveOriginalScopeBeforeDetach('auth-unknown')
      } else if (this._session && this._ownerTeamScope && !sameTeamScopeList(this._ownerTeamScope, nextTeamScope)) {
        this._preserveSessionAndClearOnTeamScopeChange()
      } else if (!this._session && this._quarantinedTeamSession) {
        const q = this._quarantinedTeamSession
        const qOwnerValid = Boolean(
          q.session?.state?.owner &&
          sameOwner(q.owner, q.session.state.owner) &&
          sameOwner(auth, q.owner) &&
          sameOwner(auth, q.session.state.owner)
        )
        if (!qOwnerValid) {
          this._quarantinedTeamSession = null
          this._saveFailureKind = ''
          this._sessionStorageError = ''
          this._clearSensitiveRuntimeState()
        } else if (sameTeamScopeList(nextTeamScope, q.teamScope)) {
          this._quarantinedTeamSession = null
          const safeActiveMs = Number.isSafeInteger(q.activeMs) && q.activeMs >= 0
            ? q.activeMs
            : (Number.isSafeInteger(q.session.state?.frozenActiveMs) && q.session.state.frozenActiveMs >= 0
              ? q.session.state.frozenActiveMs
              : (Number.isSafeInteger(q.session.state?.activeMs) && q.session.state.activeMs >= 0 ? q.session.state.activeMs : 0))
          this._clock = null
          if (Engine.isActivePhase(q.session.state.phase) && !this._clock) {
            this._forcePauseActiveSessionState(q.session, safeActiveMs, 'auth-unknown')
          }
          this._sessionVerifyToken++
          this._session = q.session
          this._activeMs = q.session.state.phase === 'PAUSED'
            ? (Number.isSafeInteger(q.session.state.frozenActiveMs) && q.session.state.frozenActiveMs >= 0 ? q.session.state.frozenActiveMs : safeActiveMs)
            : (Number.isSafeInteger(q.session.state.activeMs) && q.session.state.activeMs >= 0 ? q.session.state.activeMs : safeActiveMs)
          this._saveFailureKind = q.saveFailureKind
          this._lastNetByRoundCache = null
          if (q.session.state.phase === 'FINISHED') this._onSessionFinished()
          if (this._store && (!this._store.writeProtected || this._store.unconfirmed)) {
            try {
              this._persistWithTornHeal()
            } catch (err) {
              this._saveFailureKind = q.saveFailureKind
              this._sessionStorageError = '本机保存异常，原队伍未落盘记录已恢复，请点击重试保存或立即导出 CSV。'
            }
          }
        }
      }
      this._auth = auth
      if (this._owner) this._ownerTeamScope = nextTeamScope
      // P0-05.1 & P0-B: start a fresh per-round verified set and close/redact name-holding modals on EVERY _authRound bump.
      this._authRound++
      this._verifiedAthletes = new Map()
      this._revokedAthleteIds = new Set()
      this._closeNameModals()
      if (!this._modeBlocked && !this._store) this._openScope(auth)
      // P1-04 & P2-02: release old-round contacts on every allowed _authRound bump (even same identity & teams),
      // and archive/persist immediately when settlement transitions into FINISHED or mutates session state.
      if (this._hasAnyContactOrRawTouch()) {
        const prevPhase = this._session?.state?.phase
        const prevRevision = this._session?.state?.revision
        const settledFinished = this._releaseContact({ settle: true, silent: true, stateOnly: true })
        if (this._session && prevPhase !== 'FINISHED' && this._session.state.phase === 'FINISHED') {
          this._activeMs = this._session.state.activeMs
          if (!settledFinished) this._onSessionFinished()
          if (this._store && (!this._store.writeProtected || this._store.unconfirmed)) this._persistWithTornHeal()
        } else if (this._session && (this._session.state.phase !== prevPhase || this._session.state.revision !== prevRevision)) {
          this._queueSnapshot()
        }
      }
      if (!this._modeBlocked) {
        this._configureAudio()
        if (!this._session) {
          this._sanitizeIdleConfigForAuth(auth)
          if (this._hasRevokedPendingBegin(auth)) {
            this._pendingBeginAuthRevoked = true
            const msg = '当前队伍权限已收缩，待确认首次开赛包含已失权队员，已禁止重放或恢复；原磁盘数据已保留，请返回退出后重新开赛。'
            this._storeProblem = msg
            this._sessionStorageError = msg
          }
        }
        if (!skipAutoVerify) {
          if (!this._session) this._sanitizeAndReverifyBoundSlots(auth)
          else this._verifySessionAthletes(this._session)
        }
      }
    } else if (auth.status === 'denied' || auth.changed) {
      this._auth = auth
      this._preserveOriginalScopeBeforeDetach(auth.status === 'denied' ? 'auth-denied' : 'auth-unknown')
      if (!this.data.hostPreview) return
    } else if (auth.status === 'unknown') {
      this._auth = auth
      // P1-08 & P1-D: immediately pause running training silently and stop all audio on unknown/offline authorization.
      this._releaseContact({ settle: true, silent: true, stateOnly: true })
      this._exportRun = null
      this._authRound++
      this._verifiedAthletes = new Map()
      this._revokedAthleteIds = new Set()
      this._lastNetByRoundCache = null
      if (this._session && Engine.isActivePhase(this._session.state.phase)) {
        const activeMs = this._sampleActiveMsSafe()
        const pRes = Engine.pauseSession(this._session, { activeMs, wallNow: Date.now(), reason: 'auth-unknown' })
        if (pRes.ok) this._activeMs = this._session.state.frozenActiveMs
        else if (pRes.finished || this._session.state.phase === 'FINISHED') {
          this._activeMs = this._session.state.activeMs
          this._onSessionFinished()
        }
        if (this._store && (!this._store.writeProtected || this._store.unconfirmed)) this._persistWithTornHeal()
      } else if (this._session && this._store && this._hasUnsavedSessionChanges() &&
        (!this._store.writeProtected || this._store.unconfirmed)) {
        this._persistWithTornHeal()
      }
      this._stopTimers()
      this._drillCues?.stopAll()
      this._drillCues?.release()
      this._closeModalsSilently()
      if (!this._unloading && this.data.exporting) this.setData({ exporting: false })
    } else {
      this._auth = auth
      this._lastNetByRoundCache = null
    }
    this._publish(true, { exitHostPreview: true })
  },

  _clampConfigIndices() {
    const laneCount = Math.max(1, this._config?.lanes?.length || 1)
    const setCount = Math.max(1, this._config?.sets?.length || 1)
    const laneNo = Number(this._activeLaneNo)
    const setIdx = Number(this._activeSetIndex)
    this._activeLaneNo = Number.isInteger(laneNo) && laneNo >= 1 && laneNo <= laneCount
      ? laneNo
      : Math.max(1, Math.min(laneCount, Number.isFinite(laneNo) ? Math.trunc(laneNo) : 1))
    this._activeSetIndex = Number.isInteger(setIdx) && setIdx >= 0 && setIdx < setCount
      ? setIdx
      : Math.max(0, Math.min(setCount - 1, Number.isFinite(setIdx) ? Math.trunc(setIdx) : 0))
  },

  _getSlotBindVersion(laneNo, slotNo) {
    return this._slotBindVersion?.get(`${laneNo}:${slotNo}`) || 0
  },

  _bumpSlotBindVersion(laneNo, slotNo) {
    if (!this._slotBindVersion) this._slotBindVersion = new Map()
    const next = ++this._slotBindSeq
    this._slotBindVersion.set(`${laneNo}:${slotNo}`, next)
    return next
  },

  _bumpAllSlotBindVersions(cfg = this._config) {
    if (!cfg?.lanes) return
    for (let i = 0; i < cfg.lanes.length; i++) {
      const l = cfg.lanes[i]
      for (let j = 0; j < (l.slots?.length || 0); j++) {
        this._bumpSlotBindVersion(l.laneNo, l.slots[j].slotNo)
      }
    }
  },

  _updateConfig(nextConfig) {
    const prev = this._config
    if (!prev?.lanes || !nextConfig?.lanes || prev.lanes.length !== nextConfig.lanes.length) {
      this._bumpAllSlotBindVersions(prev)
      this._bumpAllSlotBindVersions(nextConfig)
    } else {
      for (let i = 0; i < nextConfig.lanes.length; i++) {
        const pLane = prev.lanes[i]
        const nLane = nextConfig.lanes[i]
        const maxSlots = Math.max(pLane?.slots?.length || 0, nLane?.slots?.length || 0)
        for (let j = 0; j < maxSlots; j++) {
          const pSlot = pLane?.slots?.[j]
          const nSlot = nLane?.slots?.[j]
          const slotNo = nSlot?.slotNo || pSlot?.slotNo || (j + 1)
          if (!pSlot || !nSlot || pSlot.athleteId !== nSlot.athleteId || pSlot.teamId !== nSlot.teamId) {
            this._bumpSlotBindVersion(nLane.laneNo, slotNo)
          }
        }
      }
    }
    this._config = nextConfig
    this._configRevision++
    this._v2StartBlockedReason = ''
    this._clampConfigIndices()
  },

  _openScope(auth, { preserveDraftConfig = false } = {}) {
    const draftConfig = preserveDraftConfig ? this._config : null
    const draftLaneNo = preserveDraftConfig ? this._activeLaneNo : 1
    const draftSetIndex = preserveDraftConfig ? this._activeSetIndex : 0
    this._owner = { account: auth.account, scope: auth.scope }
    this._ownerTeamScope = normalizeTeamScope(auth)
    this._lastNetByRoundCache = null
    this._activeLaneNo = 1
    this._activeSetIndex = 0
    try {
      this._store = openDrillStore(wx, this._owner, { mode: 'send-off' })
      if (this._store.review || this._store.writeProtected || this._store.archiveConflict ||
        this._store.archiveReadError || this._store.readFailed || this._store.protectionReason) {
        this._storeProblem = this._describeStoreProblem(this._store)
      } else {
        this._storeProblem = ''
      }
      const prefs = this._store.readPreferences()
      if (preserveDraftConfig && draftConfig && !this._store.session) {
        this._config = draftConfig
        this._activeLaneNo = draftLaneNo
        this._activeSetIndex = draftSetIndex
      } else if (prefs?.config) {
        const sanitized = Config.sanitizeConfigSlotsForAuth(
          prefs.config,
          teamId => permits(auth, this._owner, [{ teamId }])
        )
        this._config = sanitized.config
        this._bumpAllSlotBindVersions(this._config)
        this._lastTeamId = prefs.lastTeamId || ''
      }
      this._clampConfigIndices()
      if (this._store.session && !this._store.review) {
        this._sessionVerifyToken++
        this._session = this._store.session
        const recovered = Engine.recoverColdSession(this._session, Date.now())
        this._activeMs = this._session.state.phase === 'PAUSED'
          ? this._session.state.frozenActiveMs
          : this._session.state.activeMs
        this._lastCheckpointMs = this._activeMs
        if (recovered) {
          this._notice = this._store.writeProtected
            ? '检测到上次训练未结束，已安全暂停；当前处于写保护态，请先导出备份。'
            : '检测到上次训练未结束，已安全暂停，点击继续可平稳衔接。'
          // P0-02: NEVER auto-overwrite an unverified slot during cold recovery!
          if (!this._store.writeProtected) this._persist()
        } else {
          this._lastConfirmedSessionId = this._session.state.id
          this._lastConfirmedRevision = this._session.state.revision
        }
      }
      if (this._store.recoveredOlder && !this._notice) {
        this._notice = '已自动回退读取上一份可用快照。'
      }
    } catch (err) {
      this._storeProblem = err.message || '本机包干记录读取失败。'
    }
  },

  _sanitizeIdleConfigForAuth(auth = this._auth, { allowFinishedSession = false } = {}) {
    if (!this._hasScope() || !this._config || auth?.status !== 'allowed') return false
    if (this._session && !(allowFinishedSession && this._session.state?.phase === 'FINISHED')) return false
    const sanitized = Config.sanitizeConfigSlotsForAuth(
      this._config,
      teamId => permits(auth, this._owner, [{ teamId }])
    )
    if (!sanitized.changed) return false
    const removedAthleteIds = []
    this._config.lanes?.forEach((lane, li) => {
      lane.slots?.forEach((slot, si) => {
        const nextSlot = sanitized.config.lanes?.[li]?.slots?.[si]
        if (slot?.athleteId && (!nextSlot || nextSlot.athleteId !== slot.athleteId)) {
          removedAthleteIds.push(slot.athleteId)
        }
      })
    })
    this._updateConfig(sanitized.config)
    removedAthleteIds.forEach(id => this._verifiedAthletes?.delete(id))
    this._savePreferences()
    return true
  },

  _hasRevokedPendingBegin(auth = this._auth) {
    if (!this._store || !this._store.unconfirmed) return false
    const pendingCfg = this._store.pendingBeginConfig || this._store.getPendingBeginConfig?.() || null
    if (!pendingCfg || auth?.status !== 'allowed' || !sameOwner(auth, this._owner)) return false
    const sanitized = Config.sanitizeConfigSlotsForAuth(
      pendingCfg,
      teamId => permits(auth, this._owner, [{ teamId }])
    )
    return Boolean(sanitized.changed)
  },

  _validatePendingSessionForRetry({ isBegin = false, config = null } = {}) {
    if (!isBegin) return { ok: true }
    if (this._pendingBeginAuthRevoked || this._hasRevokedPendingBegin(this._auth)) {
      return {
        ok: false,
        error: 'auth_scope_changed',
        reason: 'pending_begin_auth_revoked',
        message: '当前队伍权限已收缩，待确认首次开赛包含已失权队员，已禁止重放或恢复；原磁盘数据已保留，请返回退出后重新开赛。'
      }
    }
    if (config) {
      if (this._auth?.status !== 'allowed' || !sameOwner(this._auth, this._owner)) {
        return {
          ok: false,
          error: 'auth_scope_changed',
          reason: 'pending_begin_auth_revoked',
          message: '当前授权状态待核验，已阻止重放待确认首次开赛快照。'
        }
      }
      const sanitized = Config.sanitizeConfigSlotsForAuth(
        config,
        teamId => permits(this._auth, this._owner, [{ teamId }])
      )
      if (sanitized.changed) {
        return {
          ok: false,
          error: 'auth_scope_changed',
          reason: 'pending_begin_auth_revoked',
          message: '当前队伍权限已收缩，待确认首次开赛包含已失权队员，已禁止重放或恢复；原磁盘数据已保留，请返回退出后重新开赛。'
        }
      }
    }
    return { ok: true }
  },

  async _sanitizeAndReverifyBoundSlots(auth, { displayRecoveryOnly = false } = {}) {
    if (!this._hasScope() || this._session) return
    if (this._sanitizeIdleConfigForAuth(auth)) {
      this._publish()
    }
    const epoch = this._epoch
    const round = this._authRound
    const current = () => this._hasScope() && this._epoch === epoch && this._authRound === round &&
      !this._session && sameIdentity(this._auth, auth)
    const toVerify = []
    this._config.lanes.forEach(l => l.slots.forEach(s => {
      if (s.athleteId && s.teamId) {
        toVerify.push({
          laneNo: l.laneNo,
          slotNo: s.slotNo,
          athleteId: s.athleteId,
          teamId: s.teamId,
          bindVersion: this._getSlotBindVersion(l.laneNo, s.slotNo)
        })
      }
    }))
    if (!toVerify.length) return

    let changed = false
    for (const item of toVerify) {
      if (!current()) return
      let detailEvidence = { definitiveRevocation: false, nonDefinitiveFailure: false, reason: '', code: '' }
      const probeClient = Object.create(cloud, {
        callGetSwimmerDetail: {
          value: async params => {
            try {
              const resp = await cloud.callGetSwimmerDetail(params)
              detailEvidence = inspectAthleteDetailRevocation(resp, auth, item)
              return resp
            } catch (reqErr) {
              detailEvidence = { definitiveRevocation: false, nonDefinitiveFailure: true, reason: 'transport_error', code: '' }
              throw reqErr
            }
          }
        },
        callGetUserContext: {
          value: (...args) => cloud.callGetUserContext(...args)
        }
      })
      try {
        const verified = await verifyAthlete(auth, { id: item.athleteId, teamId: item.teamId }, current, probeClient)
        if (!current()) return
        // P1-C: ignore stale callback if slot binding version changed while request was in flight.
        if (this._getSlotBindVersion(item.laneNo, item.slotNo) !== item.bindVersion) continue
        this._verifiedAthletes.set(verified.id, {
          teamId: verified.teamId,
          name: verified.name,
          authRound: round,
          bindVersion: item.bindVersion
        })
        // P1-04: merge ONLY into live slot if it still holds the exact same (athleteId, teamId); never overwrite user edits!
        const liveSlot = this._config.lanes[item.laneNo - 1]?.slots?.[item.slotNo - 1]
        if (liveSlot && liveSlot.athleteId === item.athleteId && liveSlot.teamId === item.teamId && liveSlot.name !== verified.name) {
          const res = Config.assignSwimmerToSlot(this._config, item.laneNo, item.slotNo, verified)
          if (res.ok) {
            this._updateConfig(res.config)
            changed = true
          }
        }
      } catch (err) {
        // P2-04: verify request is still current BEFORE handling ROSTER_AUTH_CHANGED.
        if (!current()) return
        if (err?.code === 'ROSTER_AUTH_CHANGED') {
          this._handleRosterAuthChanged()
          return
        }
        // P1-C: stale failure callback MUST NOT wipe or revoke a newer rebinding of the same slot/athlete.
        if (this._getSlotBindVersion(item.laneNo, item.slotNo) !== item.bindVersion) continue
        const newerVerified = this._verifiedAthletes.get(item.athleteId)
        if (newerVerified && newerVerified.bindVersion > item.bindVersion) continue
        const errCode = typeof err?.code === 'string' ? err.code.trim().toUpperCase() : ''
        const definitiveRevocation = !permits(this._auth, this._owner, [{ teamId: item.teamId }]) ||
          detailEvidence.definitiveRevocation ||
          DEFINITIVE_ATHLETE_REVOCATION_CODES.has(errCode)
        // P2-R10-02: unify conservative preservation across BOTH normal 60s periodic re-verification and displayRecoveryOnly.
        if (!definitiveRevocation) {
          this._verifiedAthletes.delete(item.athleteId)
          continue
        }
        this._verifiedAthletes.delete(item.athleteId)
        this._revokedAthleteIds.add(item.athleteId)
        const liveSlot = this._config.lanes[item.laneNo - 1]?.slots?.[item.slotNo - 1]
        if (liveSlot && liveSlot.athleteId === item.athleteId && liveSlot.teamId === item.teamId) {
          const cleared = Config.assignSwimmerToSlot(this._config, item.laneNo, item.slotNo, null)
          if (cleared.ok) {
            this._updateConfig(cleared.config)
            this._savePreferences()
            this._publish()
            changed = false
          }
        }
      }
    }
    if (current()) {
      if (changed) this._savePreferences()
      this._publish()
    }
  },

  async _verifySessionAthletes(targetSession, { throwOnAuthChanged = false, scope = 'session', histToken = 0 } = {}) {
    if (!targetSession || !this._hasScope()) return { ok: false, authChanged: false }
    const isHistory = scope === 'history'
    if (!isHistory && this._session !== targetSession) return { ok: false, authChanged: false }
    const auth = this._auth
    const epoch = this._epoch
    const round = this._authRound
    const sessionToken = isHistory ? 0 : this._sessionVerifyToken
    const current = () => this._hasScope() && this._epoch === epoch && this._authRound === round &&
      sameIdentity(this._auth, auth) && sameTeamList(this._auth, auth) &&
      sameOwner(this._auth, targetSession.state?.owner) &&
      (isHistory
        ? (this.data.historyOpen && this._historySession === targetSession && this._historyVerifyToken === histToken)
        : (this._session === targetSession && this._sessionVerifyToken === sessionToken))
    const verifiedMap = isHistory ? this._historyVerifiedAthletes : this._verifiedAthletes
    const revokedSet = isHistory ? this._historyRevokedAthleteIds : this._revokedAthleteIds
    const seen = new Set()
    const list = []
    const collect = person => {
      if (!person?.athleteId || !person?.teamId || seen.has(person.athleteId)) return
      seen.add(person.athleteId)
      list.push({ id: person.athleteId, teamId: person.teamId })
    }
    targetSession.state?.config?.lanes?.forEach(l => l.slots?.forEach(collect))
    targetSession.records?.forEach(collect)
    let requested = false
    for (const cand of list) {
      if (!current()) return { ok: false, authChanged: true }
      if (!permits(auth, this._owner, [cand])) {
        verifiedMap.delete(cand.id)
        revokedSet.add(cand.id)
        continue
      }
      try {
        requested = true
        const verified = await verifyAthlete(auth, cand, current)
        if (!current()) return { ok: false, authChanged: true }
        if (verified) {
          verifiedMap.set(verified.id, { teamId: verified.teamId, name: verified.name, authRound: round })
          revokedSet.delete(verified.id)
        }
      } catch (err) {
        // P0-05.3 & P2-04: check current() FIRST so expired callbacks never kill a newer session,
        // and NEVER swallow an active ROSTER_AUTH_CHANGED as a single-athlete revocation.
        if (!current()) return { ok: false, authChanged: true }
        if (err?.code === 'ROSTER_AUTH_CHANGED') {
          this._handleRosterAuthChanged()
          if (throwOnAuthChanged) throw err
          return { ok: false, authChanged: true }
        }
        verifiedMap.delete(cand.id)
        revokedSet.add(cand.id)
      }
    }
    if (current()) {
      // Synchronous redactions are already included in _applyAuthorization's final publish.
      if (!isHistory && requested) this._publish()
      return { ok: true, authChanged: false }
    }
    return { ok: false, authChanged: true }
  },

  _detachScope() {
    this._clearSaveTimer()
    this._stopTimers()
    this._drillCues?.release()
    this._store?.close()
    this._store = null
    this._sessionVerifyToken++
    this._session = null
    this._quarantinedTeamSession = null
    this._owner = null
    this._ownerTeamScope = null
    this._clock = null
    this._clearAllContacts()
    this._padLayout = 'per_lane'
    this._activeMs = 0
    this._lastCheckpointMs = 0
    this._activeLaneNo = 1
    this._activeSetIndex = 0
    this._sessionStorageError = ''
    this._preferencesError = ''
    this._storeProblem = ''
    this._saveFailureKind = ''
    this._pendingBeginAuthRevoked = false
    this._lastConfirmedSessionId = ''
    this._lastConfirmedRevision = 0
    this._leaveModalOpen = false
    this._lastNetByRoundCache = null
    this._reassignPreviewMap = new Map()
    this._clearReassignFeedback({ skipSetData: true })
    this._notice = ''
    this._confirmFinishOpen = false
    this._verifiedAthletes = new Map()
    this._revokedAthleteIds = new Set()
    this._v2DisplayCache = null
    this._v2StartBlockedReason = ''
    this._updateConfig(Config.createDefaultConfig())
    this._lastTeamId = ''
  },

  _hasScope() {
    if (this._leavingAssistant || !this._enforceRelayedAuthFreshness()) return false
    return this._visible && !this._modeBlocked && this._auth?.status === 'allowed' && sameOwner(this._auth, this._owner)
  },

  _rejectIfHandoffSyncing() {
    if (!this._enforceRelayedAuthFreshness()) return true
    if (this._handoffPreview && !this._hasScope()) {
      this._toast('正在同步权限，请稍候')
      return true
    }
    return false
  },

  _effectiveConfig() {
    return this._session?.state?.config || this._config
  },

  _effectiveStorageError() {
    return this._storeProblem || this._sessionStorageError || this._preferencesError
  },

  _describeStoreProblem(store = this._store) {
    if (!store) return ''
    if (store.review || store.protectionReason === 'foreign_owner') {
      return '本机包干快照归属待确认，已保护原记录。'
    }
    if (store.archiveConflict || store.protectionReason === 'archive_conflict') {
      return '检测到同ID已存在更新或冲突的完整归档，已阻止旧会话继续写入，请先导出备份。'
    }
    if (store.protectionReason === 'immutable_block_conflict') {
      return '检测到同名不可变流水块内容冲突（无同ID完整归档），已进入硬写保护；原磁盘数据未覆盖，请先导出备份。'
    }
    if (store.protectionReason === 'sequence_rollback') {
      return '检测到快照顶槽缺失或序号回退，已进入硬写保护；禁止继续写入，请先导出备份。'
    }
    if (store.reloadRequired || store.protectionReason === 'newer_slot_detected') {
      return '检测到未曾读取的较新或变动快照，已阻止覆盖与清槽，请先导出备份并重新载入核验。'
    }
    if (store.protectionReason === 'invalid_slot_value') {
      return '检测到本机快照槽内容为空或格式无效，已进入硬写保护；原磁盘数据未覆盖，请先导出备份。'
    }
    if (store.protectionReason === 'corrupt') {
      return '检测到本机快照或流水块损坏，已进入硬写保护；原磁盘数据未覆盖，请先导出备份。'
    }
    if (store.archiveReadError || store.protectionReason === 'archive_read_error') {
      return '本机归档临时读取异常，已进入临时写保护，请点击重试保存重新核验。'
    }
    if (store.protectionReason === 'read_error') {
      return '本机快照槽临时读取异常，已进入临时写保护，请点击重试保存重新核验。'
    }
    if (store.readFailed) {
      return '本机包干快照读取异常，已进入写保护以防覆盖原记录。'
    }
    if (store.writeProtected) {
      return '检测到另一快照槽待核验，已降级读取可用快照并开启写保护，请先导出备份。'
    }
    return ''
  },

  _isHardUnrecoverableStoreFault({ includeArchiveConflict = false } = {}) {
    const store = this._store
    if (!store) return false
    if (!this._session && this._saveFailureKind === 'begin_failed' && store.unconfirmed &&
      (this._pendingBeginAuthRevoked || this._hasRevokedPendingBegin(this._auth))) {
      return true
    }
    if (store.review || store.reloadRequired) return true
    const isArchiveConflict = Boolean(store.archiveConflict || store.protectionReason === 'archive_conflict')
    if (isArchiveConflict) return includeArchiveConflict
    if (store.unconfirmedNonReplayable) return true
    if (['immutable_block_conflict', 'corrupt', 'invalid_slot_value', 'foreign_owner', 'sequence_rollback', 'newer_slot_detected', 'sequence_conflict'].includes(store.protectionReason)) {
      return true
    }
    return Boolean(store.writeProtected &&
      store.protectionReason &&
      !['unconfirmed_slot', 'read_error', 'archive_read_error'].includes(store.protectionReason))
  },

  _isStoreReadyForActiveRun() {
    return Boolean(this._store &&
      !this._store.review &&
      !this._store.writeProtected &&
      !this._store.archiveConflict &&
      !this._store.archiveReadError &&
      !this._store.reloadRequired &&
      !this._store.unconfirmed &&
      !this._store.protectionReason &&
      this._store.session === this._session)
  },

  // P2-01: keep "last round" display in focusLane based on maximum valid round rather than append order, without mutating records.
  _patchFocusLaneLastNet(vm) {
    if (!this._session || !vm?.focusLane || !Array.isArray(vm.focusLane.rows) || !vm.focusLane.rows.length) {
      return vm
    }
    const focusLaneRuntime = this._session.state?.lanes?.[(this._session.state?.focusLaneNo || 1) - 1]
    if (!focusLaneRuntime) return vm
    const currentSetIndex = focusLaneRuntime.setIndex
    const setsLen = Array.isArray(this._session.state?.config?.sets) ? this._session.state.config.sets.length : 0
    if (!Number.isSafeInteger(currentSetIndex) || currentSetIndex < 0 || currentSetIndex >= setsLen) return vm

    const lanesCfg = Array.isArray(this._session.state?.config?.lanes) ? this._session.state.config.lanes : []
    const lanesLen = lanesCfg.length
    const records = Array.isArray(this._session.records) ? this._session.records : []
    const revision = this._session.state?.revision ?? -1
    let cache = this._lastNetByRoundCache
    if (!cache || cache.session !== this._session || cache.revision !== revision || cache.recordLen !== records.length) {
      const byKey = new Map()
      const lastArrivalByLane = new Map()
      for (let i = 0; i < records.length; i++) {
        const rec = records[i]
        if (!rec || !Number.isSafeInteger(rec.setIndex) || rec.setIndex < 0 || rec.setIndex >= setsLen) continue
        if (rec.status !== RECORD_STATUS.COMPLETED && rec.status !== RECORD_STATUS.LATE) continue
        if (!Number.isSafeInteger(rec.netMs) || rec.netMs < 0) continue
        const key = `${rec.setIndex}:${rec.laneNo}:${rec.slotNo}`
        const prev = byKey.get(key)
        if (!prev || rec.round >= prev.round) {
          byKey.set(key, { round: rec.round, netMs: rec.netMs })
        }
        if (
          Number.isSafeInteger(rec.sampleMs) && rec.sampleMs >= 0 &&
          Number.isSafeInteger(rec.laneNo) && rec.laneNo >= 1 && rec.laneNo <= lanesLen &&
          Number.isSafeInteger(rec.slotNo) && rec.slotNo >= 1 &&
          (!Number.isSafeInteger(lanesCfg[rec.laneNo - 1]?.swimmerCount) || rec.slotNo <= lanesCfg[rec.laneNo - 1].swimmerCount) &&
          Number.isSafeInteger(rec.seq) && rec.seq >= 0
        ) {
          const prevArr = lastArrivalByLane.get(rec.laneNo)
          if (!prevArr || rec.sampleMs > prevArr.sampleMs || (rec.sampleMs === prevArr.sampleMs && rec.seq >= prevArr.seq)) {
            lastArrivalByLane.set(rec.laneNo, {
              slotNo: rec.slotNo,
              netMs: rec.netMs,
              sampleMs: rec.sampleMs,
              seq: rec.seq
            })
          }
        }
      }
      cache = { session: this._session, revision, recordLen: records.length, byKey, lastArrivalByLane }
      this._lastNetByRoundCache = cache
    }

    const rows = vm.focusLane.rows
    const useClockDerived = vm.focusLane.useClockDerived === true
    const baseT = typeof vm.focusLane.baseT === 'string' ? vm.focusLane.baseT : ''
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]
      let carrySetNo = 0
      if (useClockDerived) {
        const packed = (typeof row.t === 'string' && row.t) ? row.t : baseT
        const parts = packed ? packed.split('|') : []
        const carrySeg = parts.length === 7 ? parts[5] : ''
        if (/^[1-9]\d*$/.test(carrySeg)) carrySetNo = Number(carrySeg)
      } else {
        const carryoverMatch = typeof row.statusText === 'string' ? /^第([1-9]\d*)组 · /.exec(row.statusText) : null
        if (carryoverMatch) carrySetNo = Number(carryoverMatch[1])
      }
      const targetSetIndex = Number.isSafeInteger(carrySetNo) && carrySetNo >= 1 &&
        carrySetNo <= Math.min(currentSetIndex, setsLen) && carrySetNo - 1 < setsLen
        ? carrySetNo - 1 : currentSetIndex
      if (!Number.isSafeInteger(targetSetIndex) || targetSetIndex < 0 || targetSetIndex >= setsLen) continue
      const best = cache.byKey.get(`${targetSetIndex}:${focusLaneRuntime.laneNo}:${row.slotNo}`)
      row.lastNetText = best ? formatScoreMs(best.netMs, true) : '—'
    }
    if (useClockDerived) vm.focusLane.lastNets = packLaneLastNets(rows)
    if (Array.isArray(vm.dock?.lanePads) && vm.dock.lanePads.length) {
      for (let i = 0; i < vm.dock.lanePads.length; i++) {
        const pad = vm.dock.lanePads[i]
        const arr = cache.lastArrivalByLane?.get(pad.laneNo)
        pad.lastArrivalText = arr ? `上位 ${arr.slotNo}号 ${formatScoreMs(arr.netMs, true)}` : '上位 —'
      }
    }
    return vm
  },

  // P0-05.1: require verification in the CURRENT auth round before revealing any bound athlete name.
  _canSeeName(person) {
    if (!this._hasScope() || !person) return false
    if (person.athleteId) {
      const teamId = typeof person.teamId === 'string' ? person.teamId.trim() : ''
      if (!teamId) return false
      if (this._revokedAthleteIds?.has(person.athleteId)) return false
      if (!permits(this._auth, this._owner, [person])) return false
      const entry = this._verifiedAthletes?.get(person.athleteId)
      return Boolean(entry && entry.authRound === this._authRound && entry.teamId === teamId)
    }
    return true
  },

  // P1-C: isolate history-preview athlete verification from active config/session verified maps.
  _canSeeNameForTarget(person, targetSession) {
    const isHistory = !!this._historySession && targetSession === this._historySession && targetSession !== this._session
    if (!isHistory) return this._canSeeName(person)
    if (!this._hasScope() || !person) return false
    if (person.athleteId) {
      const teamId = typeof person.teamId === 'string' ? person.teamId.trim() : ''
      if (!teamId) return false
      if (this._historyRevokedAthleteIds?.has(person.athleteId)) return false
      if (!permits(this._auth, this._owner, [person])) return false
      const entry = this._historyVerifiedAthletes?.get(person.athleteId)
      return Boolean(entry && entry.authRound === this._authRound && entry.teamId === teamId)
    }
    return true
  },

  _configureAudio() {
    const cfg = this._effectiveConfig()
    this._drillCues?.configure({
      announceScore: cfg.announceScore,
      staggerCueMode: cfg.staggerCueMode,
      readyCue: cfg.readyCue
    })
  },

  _sampleActiveMsSafe() {
    if (!this._clock) return this._activeMs
    const s = this._clock.sample()
    if (s.fault) {
      this._handleClockFault()
      return this._activeMs
    }
    return s.time
  },

  _handleClockFault() {
    if (!this._session || !Engine.isActivePhase(this._session.state.phase)) return
    this._releaseContact({ settle: false, silent: true })
    const pRes = Engine.pauseSession(this._session, { activeMs: this._activeMs, wallNow: Date.now(), reason: 'clock-fault' })
    if (pRes.finished || this._session.state.phase === 'FINISHED') {
      this._onSessionFinished()
    } else {
      this._stopTimers()
    }
    this._drillCues?.stopAll()
    this._notice = pRes.finished
      ? '系统时钟异常波动，本场已完成结算。'
      : '系统时钟异常波动，已安全暂停以保护已采记录。'
    if (this._store && (!this._store.writeProtected || this._store.unconfirmed)) this._persistWithTornHeal()
    this._publish()
  },

  _hasV2InfoOpen() {
    return Boolean(
      this.data.v2InfoVisible ||
      this.data.v2InfoKey ||
      this.data.v2InfoTitle ||
      (Array.isArray(this.data.v2InfoLines) && this.data.v2InfoLines.length > 0)
    )
  },

  _hasStoreOrRecoveryBlockForV2Info() {
    if (this._quarantinedTeamSession) return true
    if (this._pendingBeginAuthRevoked) return true
    if (this._saveFailureKind === 'begin_failed') return true
    if (this._storeProblem || this._sessionStorageError) return true
    if (this.data.unsavedBanner) return true
    const store = this._store
    if (!store) return true
    if (
      store.session ||
      store.review ||
      store.writeProtected ||
      store.archiveConflict ||
      store.archiveReadError ||
      store.reloadRequired ||
      store.readFailed ||
      store.unconfirmed ||
      store.unconfirmedNonReplayable ||
      store.protectionReason
    ) {
      return true
    }
    return false
  },

  _canOpenV2Info() {
    if (!this._visible || this._unloading || this._unloaded || this._hostDetached || this._leavingAssistant) {
      return false
    }
    if (!this._enforceRelayedAuthFreshness()) return false
    if (!this._hasScope() || this.data.access !== 'allowed') return false
    if (this._modeBlocked || this.data.modeBlocked) return false
    if (this.data.hostPreview || this._handoffPreview || this.data.handoffPreview) return false
    if (this.data.loadingGuard || this.data.guardVisible) return false
    if (this._session || this.data.phase !== 'IDLE') return false
    if (!this._config || !this.data.idleConfig || typeof this.data.idleConfig !== 'object') return false
    if (this._hasStoreOrRecoveryBlockForV2Info()) return false
    if (
      this.data.periodModalOpen ||
      this.data.distanceModalOpen ||
      this.data.rosterOpen ||
      this.data.historyOpen ||
      this.data.reassignOpen ||
      this._leaveModalOpen
    ) {
      return false
    }
    if (
      this.data.rosterBusy ||
      this.data.matching ||
      this.data.exporting ||
      this._rosterActiveToken ||
      this._matchRun ||
      this._exportRun ||
      this._modeSwitching
    ) {
      return false
    }
    return true
  },

  _canOpenAdvanced() {
    return this._canOpenV2Info()
  },

  _canOpenV2ActionMenu() {
    if (!this._canOpenAdvanced()) return false
    if (this.data.advancedOpen || this._hasV2InfoOpen()) return false
    return true
  },

  _buildV2PublishPatch(vm, storageError, force, sourceConfig = null, previewState = null) {
    const patch = {}
    const targetHostPreview = typeof previewState?.targetHostPreview === 'boolean'
      ? previewState.targetHostPreview
      : Boolean(this.data.hostPreview)
    const isPreview = typeof previewState?.isPreview === 'boolean'
      ? previewState.isPreview
      : Boolean(
        this._handoffPreview ||
        targetHostPreview ||
        vm?.handoffPreview
      )
    const isIdleDisplay = Boolean(
      vm &&
      vm.phase === 'IDLE' &&
      vm.idleConfig &&
      (isPreview || !this._session) &&
      !this._modeBlocked &&
      (vm.access === 'allowed' || vm.handoffPreview || this._handoffPreview)
    )

    if (!isIdleDisplay) {
      this._v2StartBlockedReason = ''
      const cache = this._v2DisplayCache
      const needsClean = !cache || cache.active !== false ||
        this._hasV2InfoOpen() ||
        Boolean(
          this.data.v2FormulaMain ||
          this.data.v2FormulaMeta ||
          this.data.v2FormulaLeft ||
          this.data.v2FormulaLabel ||
          this.data.v2PlanEstimate ||
          this.data.v2LaneSwimmerMeta ||
          this.data.v2PeriodCompactText ||
          this.data.v2HasCustomDot ||
          this.data.v2ActionMenu ||
          this.data.v2MoreSummary ||
          this.data.v2MoreIsDefault ||
          this.data.v2OverrideSummary ||
          this.data.v2CustomDistanceActive ||
          this.data.v2StartBlockedReason ||
          this.data.advancedOpen
        )
      if (needsClean) {
        if (this.data.v2FormulaMain !== '') patch.v2FormulaMain = ''
        if (this.data.v2FormulaMeta !== '') patch.v2FormulaMeta = ''
        if (this.data.v2FormulaLeft !== '') patch.v2FormulaLeft = ''
        if (this.data.v2FormulaLabel !== '') patch.v2FormulaLabel = ''
        if (this.data.v2PlanEstimate !== '') patch.v2PlanEstimate = ''
        if (this.data.v2LaneSwimmerMeta !== '') patch.v2LaneSwimmerMeta = ''
        if (this.data.v2PeriodCompactText !== '') patch.v2PeriodCompactText = ''
        if (this.data.v2HasCustomDot !== false) patch.v2HasCustomDot = false
        if (this.data.v2ActionMenu !== '') patch.v2ActionMenu = ''
        if (this.data.v2MoreSummary !== '') patch.v2MoreSummary = ''
        if (this.data.v2MoreIsDefault !== false) patch.v2MoreIsDefault = false
        if (this.data.v2OverrideSummary !== '') patch.v2OverrideSummary = ''
        if (this.data.v2CustomDistanceActive !== false) patch.v2CustomDistanceActive = false
        if (this.data.v2StartBlockedReason !== '') patch.v2StartBlockedReason = ''
        if (this.data.advancedOpen) patch.advancedOpen = false
        if (this._hasV2InfoOpen()) {
          patch.v2InfoVisible = false
          patch.v2InfoKey = ''
          patch.v2InfoTitle = ''
          patch.v2InfoLines = []
        }
        this._v2DisplayCache = {
          active: false,
          v2FormulaMain: '',
          v2FormulaMeta: '',
          v2FormulaLeft: '',
          v2FormulaLabel: '',
          v2PlanEstimate: '',
          v2LaneSwimmerMeta: '',
          v2PeriodCompactText: '',
          v2HasCustomDot: false,
          v2MoreSummary: '',
          v2MoreIsDefault: false,
          v2OverrideSummary: '',
          v2CustomDistanceActive: false,
          v2StartBlockedReason: ''
        }
      }
      return patch
    }

    const effectiveConfig = isPreview
      ? (sourceConfig && sourceConfig !== this._config ? sourceConfig : Config.createDefaultConfig())
      : (sourceConfig || this._config)
    const effectiveIdleConfig = isPreview ? null : vm.idleConfig
    const formula = buildDrillV2Formula(effectiveConfig, effectiveIdleConfig)
    const summaries = buildDrillV2Summaries(effectiveConfig, effectiveIdleConfig)
    const planEst = buildDrillV3PlanEstimate(effectiveConfig)
    const laneSwimmerMeta = formula.totalSwimmers === null
      ? `${formula.laneCount}道 · 人数未知`
      : `${formula.laneCount}道 · ${formula.totalSwimmers}人`
    const next = {
      active: true,
      v2FormulaMain: formula.formulaMain,
      v2FormulaMeta: formula.formulaMeta,
      v2FormulaLeft: buildDrillV3FormulaLeft(formula),
      v2FormulaLabel: formula.hasActiveOverrides ? '分道包干' : '每趟出发',
      v2PlanEstimate: planEst.text,
      v2LaneSwimmerMeta: laneSwimmerMeta,
      v2PeriodCompactText: formatV3CompactPeriodMs(formula.periodMs),
      v2HasCustomDot: Boolean(!summaries.moreIsDefault || summaries.overrideSummary),
      v2MoreSummary: summaries.moreSummary,
      v2MoreIsDefault: summaries.moreIsDefault,
      v2OverrideSummary: summaries.overrideSummary,
      v2CustomDistanceActive: isDrillV2CustomDistance(formula.distanceMeters),
      v2StartBlockedReason: isPreview ? '' : (this._v2StartBlockedReason || '')
    }
    const prev = this._v2DisplayCache
    const keys = [
      'v2FormulaMain',
      'v2FormulaMeta',
      'v2FormulaLeft',
      'v2FormulaLabel',
      'v2PlanEstimate',
      'v2LaneSwimmerMeta',
      'v2PeriodCompactText',
      'v2HasCustomDot',
      'v2MoreSummary',
      'v2MoreIsDefault',
      'v2OverrideSummary',
      'v2CustomDistanceActive',
      'v2StartBlockedReason'
    ]
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]
      if (force || !prev || prev.active !== true || prev[k] !== next[k] || this.data[k] !== next[k]) {
        if (this.data[k] !== next[k]) {
          patch[k] = next[k]
        }
      }
    }
    this._v2DisplayCache = next

    const v2InfoUnsafe = Boolean(
      storageError ||
      vm.access !== 'allowed' ||
      this._handoffPreview ||
      targetHostPreview ||
      this._hasStoreOrRecoveryBlockForV2Info()
    )
    if (v2InfoUnsafe && this._hasV2InfoOpen()) {
      patch.v2InfoVisible = false
      patch.v2InfoKey = ''
      patch.v2InfoTitle = ''
      patch.v2InfoLines = []
    }
    if (v2InfoUnsafe && this.data.v2ActionMenu) {
      patch.v2ActionMenu = ''
    }
    if (isPreview && this.data.advancedOpen) {
      patch.advancedOpen = false
    }
    return patch
  },

  _resolveTargetHostPreview(nextAccess, options = null) {
    if (this.data.hostPreview !== true) return false
    if (options?.exitHostPreview === true && this._hostActivated === true && nextAccess !== 'checking') {
      return false
    }
    return true
  },

  _onHostActivate() {
    if (
      this._unloading ||
      this._unloaded ||
      this._hostDetached ||
      !this._visible ||
      !isEmbeddedDrill(this) ||
      this.data.access === 'checking'
    ) {
      return false
    }
    if (this.data.hostPreview === true) {
      this._publish(true, { exitHostPreview: true })
      return true
    }
    return this.data.hostPreview === false
  },

  _publish(force = false, options = null) {
    if (this._unloading || this._unloaded || this._hostDetached) return
    if (typeof this._hostCheckGen === 'function' && !this._hostCheckGen()) return
    const nextAccess = this._auth?.status || 'checking'
    const embedded = isEmbeddedDrill(this)
    const targetHostPreview = (embedded && (!this._hostActivated || nextAccess === 'checking')) ||
      this._resolveTargetHostPreview(nextAccess, options)
    const exitingHostPreview = this.data.hostPreview === true && targetHostPreview === false
    const isPreview = Boolean(this._handoffPreview || targetHostPreview)
    const hideScope = isPreview || (embedded && nextAccess !== 'allowed')
    const displayConfig = isPreview ? Config.createDefaultConfig() : this._config
    const effectiveStorageError = hideScope ? '' : this._effectiveStorageError()
    const vm = buildDrillViewModel({
      session: hideScope ? null : this._session,
      config: displayConfig,
      auth: this._auth,
      owner: this._owner,
      activeMs: this._activeMs,
      activeLaneNo: isPreview ? 1 : this._activeLaneNo,
      activeSetIndex: isPreview ? 0 : this._activeSetIndex,
      maySeeName: isPreview ? (() => false) : (person => this._canSeeName(person)),
      storageError: effectiveStorageError,
      audioNote: hideScope ? '' : this._audioNote,
      notice: hideScope ? '' : this._notice,
      confirmFinishOpen: this._confirmFinishOpen,
      modeBlocked: this._modeBlocked,
      modeBlockedNote: this._modeBlockedNote,
      handoffPreview: Boolean(this._handoffPreview),
      flashActive: this._flashActive,
      compact: this._compact,
      minMutableRecordIndex: this._store?.minMutableRecordIndex || 0,
      padLayout: isPreview ? 'per_lane' : this._resolvePadLayout()
    })
    if (!vm.multiLane && Array.isArray(vm.laneCards) && vm.laneCards.length) {
      vm.laneCards = []
    }
    if (!hideScope) this._patchFocusLaneLastNet(vm)
    const v2Patch = this._buildV2PublishPatch(vm, effectiveStorageError, force || exitingHostPreview, displayConfig, {
      isPreview,
      targetHostPreview
    })

    const full = force || !this._lastVm
    const patch = full ? { ...vm } : diffViewModel(this._lastVm, vm)
    const unsavedBanner = !!effectiveStorageError
    if (full || unsavedBanner !== this.data.unsavedBanner) patch.unsavedBanner = unsavedBanner
    Object.assign(patch, v2Patch)
    if (hideScope) {
      // Modal values live outside the VM. Redact them in the same frame as the old scope.
      for (const key of [
        'distanceInput', 'periodModalTitle', 'periodModalTarget', 'periodModalLaneNo', 'periodModalHasOverride',
        'periodPickerValue', 'periodModalMin', 'periodModalSec', 'periodModalMs', 'periodModalPreview',
        'periodMinInput', 'periodSecInput', 'periodMsInput', 'teamOptions', 'rosterTeamId', 'rosterTeamIndex',
        'rosterTargetLane', 'rosterTargetSlot', 'rosterQuery', 'rosterRows', 'rosterNote',
        'historyList', 'historyDetail', 'historyDetailTitle', 'reassignSource', 'reassignGroups', 'reassignFeedback'
      ]) diffViewModel(this.data[key], drillPage.data[key], key, patch)
    }
    if (exitingHostPreview || (embedded && patch.access !== undefined)) {
      patch.hostPreview = targetHostPreview
    }
    if (Object.keys(patch).length > 0) {
      this._lastVm = vm
      this.setData(patch)
    }
  },

  // P0-03: _savePreferences NEVER clears _sessionStorageError or _storeProblem!
  _savePreferences() {
    if (!this._store || !this._hasScope()) return
    const res = this._store.savePreferences({ config: this._config, lastTeamId: this._lastTeamId })
    if (!res.ok) {
      this._preferencesError = res.error === 'capacity'
        ? '本机存储空间不足，偏好设置未能保存。'
        : '偏好设置暂未保存到本机。'
    } else {
      this._preferencesError = ''
    }
  },

  _hasUnsavedSessionChanges() {
    if (!this._session) return this._saveFailureKind === 'begin_failed' || Boolean(this._quarantinedTeamSession)
    if (this._saveTimer !== null) return true
    if (this._sessionStorageError || this._saveFailureKind) return true
    if (this._store?.unconfirmed) return true
    if (this._session.state.phase === 'FINISHED') {
      return !this._store || !this._store.isArchivedConfirmed(this._session)
    }
    return this._session.state.id !== this._lastConfirmedSessionId ||
      this._session.state.revision !== this._lastConfirmedRevision
  },

  _persist() {
    this._clearSaveTimer()
    if (!this._store || !this._session) {
      if (this._session) {
        this._saveFailureKind = this._session.state.phase === 'FINISHED' ? 'archive_failed' : 'snapshot_failed'
        this._sessionStorageError = '本机存储不可用，当前成绩尚未确认保存，请先导出 CSV 或复制摘要。'
      }
      return false
    }
    const isFinished = this._session.state.phase === 'FINISHED'
    const result = isFinished
      ? this._store.archive(this._session)
      : this._store.save(this._session)
    if (result.ok) {
      this._sessionStorageError = ''
      this._saveFailureKind = ''
      this._lastConfirmedSessionId = this._session.state.id
      this._lastConfirmedRevision = this._session.state.revision
      if (!this._store.writeProtected && !this._store.review && !this._store.readFailed) {
        this._storeProblem = ''
      }
      this._lastCheckpointMs = this._session.state.activeMs
      return true
    }
    this._saveFailureKind = isFinished ? 'archive_failed' : 'snapshot_failed'
    if (result.archiveConfirmed && result.stage === 'history_index') {
      this._sessionStorageError = '本机归档已保存，但历史索引更新失败，请点击重试保存。'
    } else if (result.error === 'capacity') {
      this._sessionStorageError = '本机存储空间不足，当前记录尚未确认保存，请立即导出 CSV 备份。'
    } else if (result.error === 'protected' || result.error === 'review' || result.error === 'conflict') {
      const problem = this._describeStoreProblem(this._store)
      if (problem) this._storeProblem = problem
      this._sessionStorageError = problem || '检测到快照保护或槽位待核验，已拒绝盲写覆盖，请立即导出 CSV 备份。'
    } else if (result.error === 'readback' || result.error === 'unconfirmed') {
      this._sessionStorageError = '本机保存读回校验未确认，请勿退出并点击重试保存或立即导出 CSV。'
    } else {
      this._sessionStorageError = '本机保存未确认，请勿退出并点击重试保存或立即导出。'
    }
    return false
  },

  _persistWithTornHeal() {
    if (this._store && this._store.unconfirmed) {
      const healed = this._store.retryUnconfirmed({
        validatePendingSession: info => this._validatePendingSessionForRetry(info)
      })
      if (!healed.ok) {
        if (healed.error === 'auth_scope_changed' || healed.reason === 'pending_begin_auth_revoked') {
          this._pendingBeginAuthRevoked = true
          const msg = healed.message || '当前队伍权限已收缩，待确认首次开赛包含已失权队员，已禁止重放或恢复；原磁盘数据已保留，请返回退出后重新开赛。'
          this._storeProblem = msg
          this._sessionStorageError = msg
          return false
        }
        this._saveFailureKind = this._session?.state?.phase === 'FINISHED' ? 'archive_failed' : 'snapshot_failed'
        this._sessionStorageError = '快照损坏槽安全重试未确认，请勿退出并立即导出 CSV 备份。'
        return false
      }
      if (healed.isBegin && healed.session && !this._session) {
        this._sessionVerifyToken++
        this._session = healed.session
        const healedMs = healed.session.state.phase === 'PAUSED'
          ? healed.session.state.frozenActiveMs
          : (healed.session.state.activeMs || 0)
        this._activeMs = healedMs
        this._clock = createClock({ initialTime: healedMs })
      }
    }
    return this._persist()
  },

  _activateStartedSession(candidate, initialSample = null) {
    this._sessionVerifyToken++
    this._lastNetByRoundCache = null
    this._session = candidate
    const curMs = candidate.state.activeMs || 0
    this._activeMs = candidate.state.phase === 'PAUSED' ? candidate.state.frozenActiveMs : curMs
    this._lastCheckpointMs = this._activeMs
    this._lastConfirmedSessionId = candidate.state.id
    this._lastConfirmedRevision = candidate.state.revision
    this._notice = ''
    this._audioNote = ''
    this._v2StartBlockedReason = ''
    this._sessionStorageError = ''
    this._saveFailureKind = ''
    this._pendingBeginAuthRevoked = false
    this._confirmFinishOpen = false
    this._reassignPreviewMap = new Map()
    this._clearReassignFeedback({ skipSetData: true })
    if (this._store && !this._store.writeProtected && !this._store.review && !this._store.readFailed && !this._store.reloadRequired) {
      this._storeProblem = ''
    }
    // P1-B2: when activating a recovered begin_failed session (no initialSample), always rebuild clock from activeMs (0ms).
    if (!initialSample || !this._clock) {
      this._clock = createClock({ initialTime: this._activeMs })
    }
    this._configureAudio()
    const startSample = initialSample || this._clock.sample()
    if (startSample && !startSample.fault && Engine.isActivePhase(this._session.state.phase)) {
      const adv = Engine.advanceClock(this._session, startSample)
      if (adv.dueCues.length) {
        const res = this._drillCues.dispatchScheduledCues(adv.dueCues, startSample.time)
        if (res.visual.length) this._triggerVisualFlash()
      }
    }
    if (Engine.isActivePhase(this._session.state.phase)) {
      this._startTick()
    }
    this._publish(true)
  },

  // P1-07 & P1-B: handle all 4 failure kinds and heal torn unconfirmed slots via retryUnconfirmed() without destroying store evidence.
  onRetrySave() {
    if (this._quarantinedTeamSession && !this._session) {
      if (!this._hasScope()) return
      if (this._retryPersistQuarantinedTeamSession()) {
        this._v2StartBlockedReason = ''
        this._toast('原队伍未落盘记录已确认保存。')
      }
      this._publish(true)
      return
    }
    if (this._saveFailureKind === 'begin_failed' && !this._session) {
      if (!this._hasScope()) return
      if (this._store && this._store.unconfirmed) {
        const healed = this._store.retryUnconfirmed({
          validatePendingSession: info => this._validatePendingSessionForRetry(info)
        })
        if (healed.error === 'auth_scope_changed' || healed.reason === 'pending_begin_auth_revoked') {
          this._pendingBeginAuthRevoked = true
          const msg = healed.message || '当前队伍权限已收缩，待确认首次开赛包含已失权队员，已禁止重放或恢复；原磁盘数据已保留，请返回退出后重新开赛。'
          this._storeProblem = msg
          this._sessionStorageError = msg
          this._publish(true)
          return
        }
        if (healed.ok && healed.session) {
          this._activateStartedSession(healed.session)
          return
        }
        const problem = this._describeStoreProblem(this._store)
        if (problem) this._storeProblem = problem
        this._sessionStorageError = problem || '快照损坏槽安全重试未确认，请勿退出并检查本机存储。'
        this._publish(true)
        return
      }
      if (!this._store || this._storeProblem || this._store.writeProtected || this._store.review) {
        this._store?.close()
        this._store = null
        this._openScope(this._auth, { preserveDraftConfig: true })
      }
      if (this._store && !this._storeProblem && !this._store.writeProtected) {
        this.onStartDrill()
        return
      }
      this._publish(true)
      return
    }
    if (this._session && this._store && this._store.unconfirmed) {
      const healed = this._store.retryUnconfirmed()
      if (!healed.ok) {
        const problem = this._describeStoreProblem(this._store)
        if (problem) this._storeProblem = problem
        this._sessionStorageError = problem || '快照损坏槽安全重试未确认，请勿退出并立即导出 CSV 备份。'
        this._publish(true)
        return
      }
      if (this._saveFailureKind !== 'retire_failed') {
        this._persist()
        this._publish(true)
        return
      }
    }
    if (this._saveFailureKind === 'retire_failed' && this._session && this._session.state.phase === 'FINISHED') {
      if (!this._store) {
        this._sessionStorageError = '本机存储不可用，成绩已保留在当前页面，请先导出 CSV 或复制摘要。'
        this._publish(true)
        return
      }
      if (!this._store.isArchivedConfirmed(this._session) && !this._persist()) {
        this._publish(true)
        return
      }
      if (this._store.retireSession(this._session.state.id)) {
        this._sessionVerifyToken++
        this._saveFailureKind = ''
        this._sessionStorageError = ''
        this._toast('归档退役已确认。')
      } else {
        this._saveFailureKind = 'retire_failed'
        this._sessionStorageError = '归档退役尚未确认，成绩已完整保留在当前页面，请点击重试保存或导出 CSV。'
      }
      this._publish(true)
      return
    }
    if (this._session && this._store && !this._store.review && !this._store.archiveConflict &&
      (this._store.archiveReadError || this._store.protectionReason === 'archive_read_error' || this._store.protectionReason === 'read_error')) {
      const rev = this._store.reverify()
      if (!rev.ok) {
        this._storeProblem = this._describeStoreProblem(this._store)
        this._publish(true)
        return
      }
      this._storeProblem = ''
      this._persist()
      this._publish(true)
      return
    }
    if (this._session) {
      this._persist()
    } else if (this._storeProblem && this._hasScope()) {
      this._store?.close()
      this._store = null
      this._openScope(this._auth, { preserveDraftConfig: true })
      if (!this._storeProblem && !this._store?.writeProtected) {
        this._v2StartBlockedReason = ''
      }
    } else if (this._preferencesError && this._store && this._hasScope()) {
      this._savePreferences()
    }
    this._publish(true)
  },

  _queueSnapshot() {
    if (this._saveTimer) return
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null
      if (!this._unloading && this._store && this._session) {
        this._persist()
        this._publish()
      }
    }, SNAPSHOT_DELAY_MS)
  },

  _triggerVisualFlash() {
    this._flashActive = true
    if (this._flashTimer) clearTimeout(this._flashTimer)
    this._flashTimer = setTimeout(() => {
      this._flashTimer = null
      this._flashActive = false
      this._publish()
    }, FLASH_DURATION_MS)
  },

  _startTick() {
    if (this._tickTimer) clearInterval(this._tickTimer)
    this._tickTimer = setInterval(() => this._tick(), TICK_MS)
  },

  _tick() {
    if (!this._hasScope() || !this._session || !Engine.isActivePhase(this._session.state.phase)) {
      this._stopTimers()
      return
    }
    // P1-05: fallback guard stops timer immediately if store enters review/hard fault or detaches mid-run.
    if (!this._store || this._store.review || this._store.archiveConflict || this._store.reloadRequired ||
      this._isHardUnrecoverableStoreFault() || this._store.session !== this._session) {
      this._stopTimers()
      this._drillCues?.stopAll()
      this._releaseContact({ settle: true, silent: true, stateOnly: true })
      const sampled = this._clock ? this._clock.sample() : null
      const activeMs = sampled && !sampled.fault ? sampled.time : this._activeMs
      if (this._session && Engine.isActivePhase(this._session.state.phase)) {
        const pRes = Engine.pauseSession(this._session, { activeMs, wallNow: Date.now(), reason: 'storage-protected' })
        if (pRes.ok) {
          this._activeMs = this._session.state.frozenActiveMs
        } else if (pRes.finished || this._session.state.phase === 'FINISHED') {
          this._activeMs = this._session.state.activeMs
          this._onSessionFinished()
        }
      }
      this._clock = null
      this._storeProblem = this._describeStoreProblem(this._store) || '本机存储处于保护状态或会话已失效，已安全暂停。'
      this._publish(true)
      return
    }
    const sample = this._clock.sample()
    if (sample.fault) {
      this._handleClockFault()
      return
    }
    this._activeMs = sample.time
    const prevRev = this._session.state.revision
    const protectedAttemptKeys = this._getProtectedAttemptKeys()
    const adv = Engine.advanceClock(this._session, sample, { protectedAttemptKeys })
    if (adv.dueCues.length) {
      const dispatched = this._drillCues.dispatchScheduledCues(adv.dueCues, sample.time)
      if (dispatched.visual.length) this._triggerVisualFlash()
    }
    if (this._session.state.phase === 'FINISHED') {
      this._onSessionFinished()
      this._persist()
    } else if (this._session.state.revision !== prevRev ||
      (sample.time - this._lastCheckpointMs) >= CHECKPOINT_INTERVAL_MS) {
      // P1-09: checkpoint on state transitions AND every 12s during active run.
      this._lastCheckpointMs = sample.time
      this._queueSnapshot()
    }
    this._publish()
  },

  // --- Unified Leave Gate (P0-03, P1-B3) ---
  _notifyLeaveBlocked(kind) {
    const content = kind === 'archive'
      ? '本场成绩归档尚未确认保存，已阻止离页并保留当前成绩。请点击「重试保存」，或先导出 CSV / 复制摘要。'
      : kind === 'retire'
        ? '归档退役尚未确认，已阻止离页并保留当前成绩。请点击「重试保存」，或先导出 CSV / 复制摘要。'
        : kind === 'begin_unconfirmed'
          ? '首次开赛快照写入未确认，已阻止离页以保护待恢复证据。请先点击「重试保存」恢复健康双槽。'
          : '当前暂停快照尚未确认保存，已阻止静默离开。请点击「重试保存」，或先导出 CSV / 复制摘要。'
    if (typeof wx.showModal === 'function') {
      try {
        wx.showModal({
          title: '成绩尚未确认保存',
          content,
          confirmText: '知道了',
          showCancel: false,
          fail: () => {
            this._toast(content)
          }
        })
      } catch (err) {
        this._toast(content)
      }
    } else {
      this._toast(content)
    }
  },

  _hasBoundIdleSlots() {
    return Boolean(this._config?.lanes?.some(l => l.slots?.some(s => s.athleteId && s.teamId)))
  },

  _releaseInMemorySessionOnly({ storeProblem = null, notice = '', clearSensitive = false } = {}) {
    this._clearSaveTimer()
    this._stopTimers()
    this._drillCues?.stopAll()
    this._sessionVerifyToken++
    this._session = null
    this._quarantinedTeamSession = null
    this._clock = null
    this._clearAllContacts()
    this._activeMs = 0
    this._lastCheckpointMs = 0
    this._lastNetByRoundCache = null
    this._reassignPreviewMap = new Map()
    this._clearReassignFeedback({ skipSetData: true })
    this._closeReassignModal()
    this._sessionStorageError = ''
    this._saveFailureKind = ''
    this._pendingBeginAuthRevoked = false
    this._lastConfirmedSessionId = ''
    this._lastConfirmedRevision = 0
    this._confirmFinishOpen = false
    if (clearSensitive) this._clearSensitiveRuntimeState()
    this._storeProblem = storeProblem !== null ? storeProblem : this._describeStoreProblem(this._store)
    this._notice = notice || '已释放当前页面会话并返回；原磁盘数据未做覆盖或删除。'
    this._publish(true)
  },

  _confirmInMemoryOnlyExit({
    title = '保留原数据并退出？',
    content = '当前本机记录存在冲突或硬故障，已锁定写保护。请先导出 CSV 或复制摘要；确认后仅释放当前页面会话并返回，不会覆盖或删除磁盘已有数据。',
    confirmText = '确认放弃',
    cancelText = '先去导出',
    notice = '已释放当前页面会话并返回；原磁盘数据未做覆盖或删除。',
    storeProblem = null,
    clearSensitive = false,
    onAllowed,
    snapSession,
    snapQuarantined = this._quarantinedTeamSession,
    snapEpoch = this._epoch,
    snapAuthRound = this._authRound,
    snapTeamScope = this._ownerTeamScope,
    snapOwner = this._owner
  }) {
    if (this._leaveModalOpen) return false
    const expectedAuthRound = snapAuthRound
    const expectedTeamScope = normalizeTeamScopeList(snapTeamScope)
    const expectedOwner = snapOwner ? { account: snapOwner.account, scope: snapOwner.scope } : null
    if (typeof wx.showModal === 'function') {
      this._leaveModalOpen = true
      try {
        wx.showModal({
          title,
          content,
          confirmText,
          cancelText,
          showCancel: true,
          success: ({ confirm } = {}) => {
            this._leaveModalOpen = false
            if (!confirm) return
            if (!this._visible || this._unloading || this._epoch !== snapEpoch || this._session !== snapSession) return
            if (this._authRound !== expectedAuthRound) return
            const curTeamScope = normalizeTeamScopeList(this._ownerTeamScope)
            if ((expectedTeamScope === null) !== (curTeamScope === null)) return
            if (expectedTeamScope !== null && !sameTeamScopeList(curTeamScope, expectedTeamScope)) return
            if (!sameOwner(this._owner, expectedOwner)) return
            if (this._quarantinedTeamSession !== snapQuarantined) return
            this._releaseInMemorySessionOnly({ storeProblem, notice, clearSensitive })
            onAllowed()
          },
          fail: () => {
            this._leaveModalOpen = false
            this._toast('确认弹窗打开失败，请重试或先导出备份。')
          }
        })
      } catch (err) {
        this._leaveModalOpen = false
        this._toast('确认弹窗打开失败，请重试或先导出备份。')
      }
    } else {
      this._toast('本机存储保护中，请先导出 CSV 备份后再退出。')
    }
    return false
  },

  _guardActiveLeave(source, onAllowed) {
    if (!this._session) {
      if (this._quarantinedTeamSession) {
        const persisted = this._retryPersistQuarantinedTeamSession()
        if (persisted || !this._quarantinedTeamSession) {
          if (this._session) return this._guardActiveLeave(source, onAllowed)
          this._publish(true)
          onAllowed()
          return true
        }
        const snapQuarantined = this._quarantinedTeamSession
        const snapEpoch = this._epoch
        const snapAuthRound = this._authRound
        const snapTeamScope = normalizeTeamScopeList(this._ownerTeamScope)
        const snapOwner = this._owner ? { account: this._owner.account, scope: this._owner.scope } : null
        const isHardFault = this._isHardUnrecoverableStoreFault({ includeArchiveConflict: true }) || this._store?.reloadRequired
        const problem = isHardFault ? this._describeStoreProblem(this._store) : ''
        if (problem) this._storeProblem = problem
        this._publish(true)
        return this._confirmInMemoryOnlyExit({
          title: isHardFault ? '保留原数据并退出？' : '未保存记录可能丢失，确认退出？',
          content: isHardFault
            ? '切队前原队伍未落盘快照存在不可恢复的存储故障或冲突，已锁定写保护。确认后仅释放当前页面状态并返回，不会覆盖或删除磁盘已有数据。'
            : '切队前原队伍训练记录重试保存仍失败。若现在仍然退出，内存中的未落盘快照将被放弃且可能丢失；建议切回原队伍后重试保存，或点击「仍然退出」放弃未保存数据并离开。',
          confirmText: isHardFault ? '确认放弃' : '仍然退出',
          cancelText: isHardFault ? '取消' : '留在页面',
          notice: isHardFault
            ? '已释放未确认的隔离快照并返回；原磁盘数据未做覆盖或删除。'
            : '已放弃未落盘的切队隔离快照并退出。',
          storeProblem: isHardFault ? (problem || this._storeProblem) : '',
          clearSensitive: true,
          onAllowed,
          snapSession: null,
          snapQuarantined,
          snapEpoch,
          snapAuthRound,
          snapTeamScope,
          snapOwner
        })
      }
      // P1-04 & P1-B3: prioritize unrecoverable hard fault / invalid_slot_value / reloadRequired / archiveConflict ahead of recoverable begin_failed torn guard.
      if (this._saveFailureKind === 'begin_failed' && this._store?.unconfirmed) {
        const pendingBeginRevoked = this._pendingBeginAuthRevoked || this._hasRevokedPendingBegin(this._auth)
        if (pendingBeginRevoked) {
          this._pendingBeginAuthRevoked = true
        } else if (!this._isHardUnrecoverableStoreFault({ includeArchiveConflict: true })) {
          this._store.checkDiskHealth?.()
        }
        if (pendingBeginRevoked || this._isHardUnrecoverableStoreFault({ includeArchiveConflict: true }) || this._store?.unconfirmedNonReplayable) {
          const problem = pendingBeginRevoked
            ? '当前队伍权限已收缩，待确认首次开赛包含已失权队员，已禁止重放或恢复；原磁盘数据已保留，请返回退出后重新开赛。'
            : this._describeStoreProblem(this._store)
          if (problem) this._storeProblem = problem
          this._publish(true)
          const content = pendingBeginRevoked
            ? '当前队伍权限已收缩，待确认首次开赛包含已失权队员，已禁止重放或激活。确认后仅释放当前页面状态并返回，不会覆盖或删除磁盘已有数据。'
            : this._store?.archiveConflict
              ? '首次开赛写入检测到同 ID 已存在完整归档，已锁定写保护。确认后仅释放当前页面状态并返回，不会覆盖或删除磁盘已有数据。'
              : this._store?.protectionReason === 'invalid_slot_value'
                ? '首次开赛写入检测到目标槽内容为空或非字符串，无法安全重放，已锁定写保护。确认后仅释放当前页面状态并返回，不会覆盖或删除磁盘已有数据。'
                : '首次开赛写入检测到不可恢复的损坏、异主或较新快照，已锁定写保护。确认后仅释放当前页面状态并返回，不会覆盖或删除磁盘已有数据。'
          return this._confirmInMemoryOnlyExit({
            title: '保留原数据并退出？',
            content,
            cancelText: '取消',
            notice: '已释放未确认的开赛状态并返回；原磁盘数据未做覆盖或删除。',
            storeProblem: problem || this._storeProblem,
            onAllowed,
            snapSession: null,
            snapEpoch: this._epoch
          })
        }
        this._publish(true)
        this._notifyLeaveBlocked('begin_unconfirmed')
        return false
      }
      onAllowed()
      return true
    }
    // P1-04 & P1-06: prioritize hard unrecoverable faults & reloadRequired first — pure in-memory exit without touching disk evidence.
    if (this._isHardUnrecoverableStoreFault() || this._store?.reloadRequired) {
      return this._confirmInMemoryOnlyExit({
        title: '保留原数据并退出？',
        content: '当前本机记录存在冲突、较新快照或硬故障，已锁定写保护。请先导出 CSV 或复制摘要；确认后仅释放当前页面会话并返回，不会覆盖或删除磁盘已有数据。',
        cancelText: '先去导出',
        onAllowed,
        snapSession: this._session,
        snapEpoch: this._epoch
      })
    }
    // P1-04 & P1-06: allow safe confirmed exit from a real archiveConflict old snapshot without overwriting disk archive.
    if (this._store?.archiveConflict) {
      if (this._leaveModalOpen) return false
      const snapSession = this._session
      const snapEpoch = this._epoch
      const confirmDiscard = () => {
        if (!this._visible || this._unloading || this._epoch !== snapEpoch || this._session !== snapSession) return
        const res = this._store?.discardConflictedSession?.()
        if (!res?.ok) {
          if (res?.reloadRequired || this._store?.reloadRequired) {
            const problem = this._describeStoreProblem(this._store)
            if (problem) this._storeProblem = problem
            this._publish(true)
            this._confirmInMemoryOnlyExit({
              title: '仅退出当前页面？',
              content: '检测到未曾读取的较新或变动快照，已中止清槽并保留全部磁盘数据。请先导出备份；确认后仅释放当前页面会话并返回，不会覆盖或删除磁盘已有数据。',
              cancelText: '先去导出',
              storeProblem: problem || this._storeProblem,
              onAllowed,
              snapSession,
              snapEpoch
            })
            return
          }
          if (res?.error === 'archive_not_verified') {
            const problem = '原同ID归档已丢失或损坏，无法自动清槽；磁盘原数据已保留，请先导出备份。'
            this._storeProblem = problem
            this._publish(true)
            this._confirmInMemoryOnlyExit({
              title: '归档异常仅退出？',
              content: '确认放弃前原同 ID 归档已消失或损坏，已中止清槽并完整保留磁盘槽位。请先导出 CSV 或复制摘要；确认后仅释放当前页面会话并返回，不会覆盖或删除磁盘已有数据。',
              cancelText: '先去导出',
              storeProblem: problem,
              onAllowed,
              snapSession,
              snapEpoch
            })
            return
          }
          if (res?.error === 'review' || this._store?.review) {
            const problem = this._describeStoreProblem(this._store)
            if (problem) this._storeProblem = problem
            this._publish(true)
            this._confirmInMemoryOnlyExit({
              title: '保留原数据并退出？',
              content: '检测到异主快照待确认，已中止清槽并保留全部磁盘数据。请先导出备份；确认后仅释放当前页面会话并返回，不会覆盖或删除磁盘已有数据。',
              cancelText: '先去导出',
              storeProblem: problem || this._storeProblem,
              onAllowed,
              snapSession,
              snapEpoch
            })
            return
          }
          if (res?.error === 'read_error') {
            const problem = '另一快照槽持续读取异常，无法安全清槽；磁盘原数据与归档已完整保留，请先导出备份。'
            this._storeProblem = problem
            this._publish(true)
            this._confirmInMemoryOnlyExit({
              title: '读取异常仅退出？',
              content: '另一快照槽持续读取异常或存在不可安全重放的槽位值，已中止清槽并完整保留全部磁盘数据。请先导出 CSV 或复制摘要；确认后仅释放当前页面会话并返回，不会覆盖或删除磁盘已有数据。',
              cancelText: '先去导出',
              storeProblem: problem,
              onAllowed,
              snapSession,
              snapEpoch
            })
            return
          }
          if (this._isHardUnrecoverableStoreFault()) {
            const problem = this._describeStoreProblem(this._store)
            if (problem) this._storeProblem = problem
            this._publish(true)
            this._confirmInMemoryOnlyExit({
              title: '保留原数据并退出？',
              content: '当前本机记录存在硬故障或冲突，已中止清槽并完整保留全部磁盘数据。请先导出备份；确认后仅释放当前页面会话并返回，不会覆盖或删除磁盘已有数据。',
              cancelText: '先去导出',
              storeProblem: problem || this._storeProblem,
              onAllowed,
              snapSession,
              snapEpoch
            })
            return
          }
          this._toast('归档核验未通过，暂不能释放旧会话，请先导出备份。')
          return
        }
        this._releaseInMemorySessionOnly({
          storeProblem: res.slotsCleared ? '' : '已释放冲突旧会话；原异常快照槽已保留供核验。',
          notice: '已安全放弃冲突旧快照，原磁盘完整归档未受影响。'
        })
        onAllowed()
      }
      if (typeof wx.showModal === 'function') {
        this._leaveModalOpen = true
        try {
          wx.showModal({
            title: '放弃冲突旧快照并退出？',
            content: '本机已存在同 ID 的完整归档，当前旧快照无法覆盖写入。请确认已完成 CSV 导出或摘要备份；确认后将安全释放当前旧快照并返回，不会覆盖磁盘已有完整归档。',
            confirmText: '确认放弃',
            cancelText: '先去导出',
            showCancel: true,
            success: ({ confirm } = {}) => {
              this._leaveModalOpen = false
              if (confirm) confirmDiscard()
            },
            fail: () => {
              this._leaveModalOpen = false
              this._toast('确认弹窗打开失败，请重试或先导出备份。')
            }
          })
        } catch (err) {
          this._leaveModalOpen = false
          this._toast('确认弹窗打开失败，请重试或先导出备份。')
        }
      } else {
        this._toast('检测到同ID归档冲突，请先导出 CSV 备份后再退出。')
      }
      return false
    }
    const phase = this._session.state.phase
    if (Engine.isActivePhase(phase)) {
      if (source === 'back') this.onPause()
      return false
    }
    if (phase === 'FINISHED') {
      if (!this._store) {
        this._saveFailureKind = 'archive_failed'
        this._sessionStorageError = '本机存储不可用，未保存成绩已保留在当前页面，请先导出 CSV 或复制摘要。'
        this._publish(true)
        this._notifyLeaveBlocked('archive')
        return false
      }
      if (!this._store.isArchivedConfirmed(this._session)) {
        if (!this._persist() || !this._store.isArchivedConfirmed(this._session)) {
          if (this._isHardUnrecoverableStoreFault() || this._store?.reloadRequired || this._store?.archiveConflict) {
            return this._guardActiveLeave(source, onAllowed)
          }
          this._saveFailureKind = 'archive_failed'
          this._publish(true)
          this._notifyLeaveBlocked('archive')
          return false
        }
      }
      const retired = this._store.retireSession(this._session.state.id)
      if (!retired) {
        if (this._isHardUnrecoverableStoreFault() || this._store?.reloadRequired || this._store?.archiveConflict) {
          return this._guardActiveLeave(source, onAllowed)
        }
        this._saveFailureKind = 'retire_failed'
        this._sessionStorageError = '归档退役尚未确认，成绩已完整保留在当前页面，请点击重试保存或先导出 CSV。'
        this._publish(true)
        this._notifyLeaveBlocked('retire')
        return false
      }
      this._sessionVerifyToken++
      this._session = null
      this._clock = null
      this._clearAllContacts()
      this._lastNetByRoundCache = null
      this._activeMs = 0
      this._lastCheckpointMs = 0
      this._notice = ''
      this._sessionStorageError = ''
      this._saveFailureKind = ''
      this._lastConfirmedSessionId = ''
      this._lastConfirmedRevision = 0
      this._confirmFinishOpen = false
      this._publish(true)
      onAllowed()
      return true
    }
    if (phase === 'PAUSED') {
      if (source === 'returnToSetup') return false
      if (!this._persist()) {
        if (this._isHardUnrecoverableStoreFault() || this._store?.reloadRequired || this._store?.archiveConflict) {
          return this._guardActiveLeave(source, onAllowed)
        }
        this._saveFailureKind = 'snapshot_failed'
        this._publish(true)
        this._notifyLeaveBlocked('pause')
        return false
      }
      this._publish(true)
      onAllowed()
      return true
    }
    onAllowed()
    return true
  },

  // --- Mode Switcher (UI-1) ---
  onSwitchToTestTimer() {
    if (isEmbeddedDrill(this)) {
      if (!this._enforceRelayedAuthFreshness()) return
      if (!this._visible || this._unloading || this._unloaded || this._hostDetached || this._hostIsLocked?.()) return
      if (this._hasV2InfoOpen()) this.onCloseV2Info()
      if (this.data.v2ActionMenu) this.onCloseV2ActionMenu()
      this.triggerEvent?.('hostswitch', { hostGen: this._hostGen, instanceId: this._drillInstanceId, targetMode: 'session' })
      return
    }
    if (!this._enforceRelayedAuthFreshness()) return
    if (!this._visible || this._unloading || (this._modeSwitching && this._modeSwitching.epoch === this._epoch)) return
    this._guardActiveLeave('modeSwitch', () => {
      if (this._hasV2InfoOpen()) this.onCloseV2Info()
      if (this.data.v2ActionMenu) this.onCloseV2ActionMenu()
      const navigate = typeof wx.redirectTo === 'function'
        ? wx.redirectTo
        : (typeof wx.navigateTo === 'function' ? wx.navigateTo : null)
      if (!navigate) return
      const lock = { epoch: this._epoch }
      this._modeSwitching = lock
      let issued = false
      if (this._hasScope() && this._auth?.status === 'allowed') {
        issueModeHandoff({
          fromMode: 'send-off',
          targetMode: 'swim-test',
          sessionGeneration: this._handoffSessionGeneration || 0
        })
        issued = true
      }
      try {
        navigate({
          url: '/training-assistant/pages/session/session',
          fail: () => {
            if (issued) cancelModeHandoff()
            if (this._modeSwitching === lock) this._modeSwitching = null
            if (!this._unloading && this._visible) this._toast('无法切换到测验计时，请重试。')
          },
          complete: () => {
            if (this._modeSwitching === lock) this._modeSwitching = null
          }
        })
      } catch (err) {
        if (issued) cancelModeHandoff()
        if (this._modeSwitching === lock) this._modeSwitching = null
        if (!this._unloading && this._visible) this._toast('无法切换到测验计时，请重试。')
      }
    })
  },

  onOpenInterval() {
    if (isEmbeddedDrill(this)) {
      if (!this._enforceRelayedAuthFreshness()) return
      if (!this._visible || this._unloading || this._unloaded || this._hostDetached || this._hostIsLocked?.()) return
      if (this._hasV2InfoOpen()) this.onCloseV2Info()
      if (this.data.v2ActionMenu) this.onCloseV2ActionMenu()
      this.triggerEvent?.('hostswitch', {
        hostGen: this._hostGen,
        instanceId: this._drillInstanceId,
        targetMode: 'interval'
      })
      return
    }
    if (!this._visible || this._unloading) return
    if (this._hasV2InfoOpen()) this.onCloseV2Info()
    if (this.data.v2ActionMenu) this.onCloseV2ActionMenu()
    this._toast('请从训练助手顶部进入间歇模式')
  },

  onOpenIntervalHint() {
    return this.onOpenInterval()
  },

  onNoop() {},

  onOpenV2Info(event) {
    if (!this._canOpenV2Info()) return false
    const key = typeof event?.currentTarget?.dataset?.key === 'string'
      ? event.currentTarget.dataset.key.trim()
      : ''
    const tip = getDrillV2Tip(key)
    if (!tip) return false
    const patch = {
      v2InfoVisible: true,
      v2InfoKey: tip.key,
      v2InfoTitle: tip.title,
      v2InfoLines: tip.lines
    }
    if (this.data.v2ActionMenu) patch.v2ActionMenu = ''
    this.setData(patch)
    return true
  },

  onCloseV2Info() {
    if (!this._hasV2InfoOpen()) return false
    const cleared = {
      v2InfoVisible: false,
      v2InfoKey: '',
      v2InfoTitle: '',
      v2InfoLines: []
    }
    if (this._unloading || this._unloaded) {
      Object.assign(this.data, cleared)
    } else {
      this.setData(cleared)
    }
    return true
  },

  onToggleV2ActionMenu(event) {
    if (this._unloading || this._unloaded || this._hostDetached) return false
    const menu = typeof event?.currentTarget?.dataset?.menu === 'string'
      ? event.currentTarget.dataset.menu.trim()
      : ''
    if (menu !== 'set' && menu !== 'lane') return false
    if (this.data.v2ActionMenu === menu) {
      this.setData({ v2ActionMenu: '' })
      return true
    }
    if (!this._canOpenV2ActionMenu()) return false
    this.setData({ v2ActionMenu: menu })
    return true
  },

  onCloseV2ActionMenu() {
    if (!this.data.v2ActionMenu) return false
    if (this._unloading || this._unloaded) {
      this.data.v2ActionMenu = ''
    } else {
      this.setData({ v2ActionMenu: '' })
    }
    return true
  },

  // --- IDLE Configuration Handlers ---
  onToggleAdvanced() {
    if (this.data.advancedOpen) {
      const patch = { advancedOpen: false }
      if (this.data.v2ActionMenu) patch.v2ActionMenu = ''
      const canSyncUi = Boolean(
        this._visible &&
        !this._unloading &&
        !this._unloaded &&
        !this._hostDetached &&
        !this._leavingAssistant &&
        !this._modeBlocked &&
        !this.data.modeBlocked &&
        !this.data.hostPreview &&
        !this._handoffPreview &&
        !this.data.handoffPreview &&
        !this.data.loadingGuard &&
        !this.data.guardVisible &&
        !this._session &&
        this.data.phase === 'IDLE' &&
        this.data.access === 'allowed' &&
        !this._isRelayedAuthExpired() &&
        this._auth?.status === 'allowed' &&
        sameOwner(this._auth, this._owner)
      )
      if (!canSyncUi) {
        Object.assign(this.data, patch)
      } else {
        this.setData(patch)
      }
      return true
    }
    if (this._unloading || this._unloaded || this._hostDetached) {
      if (this.data.v2ActionMenu) this.data.v2ActionMenu = ''
      return false
    }
    if (!this._canOpenAdvanced()) return false
    const patch = { advancedOpen: true }
    if (this.data.v2ActionMenu) patch.v2ActionMenu = ''
    this.setData(patch)
    return true
  },

  onAddLane() {
    if (this._rejectIfHandoffSyncing()) return
    if (!this._hasScope() || this._session) return
    this._updateConfig(Config.addLane(this._config, this._activeLaneNo))
    this._activeLaneNo = this._config.lanes.length
    this._savePreferences()
    if (this.data.v2ActionMenu) this.onCloseV2ActionMenu()
    this._publish()
  },

  onRemoveLane() {
    if (this._rejectIfHandoffSyncing()) return
    if (!this._hasScope() || this._session) return
    this._updateConfig(Config.removeLane(this._config, this._activeLaneNo))
    this._activeLaneNo = Math.min(this._activeLaneNo, this._config.lanes.length)
    this._savePreferences()
    if (this.data.v2ActionMenu) this.onCloseV2ActionMenu()
    this._publish()
  },

  onSelectConfigLane(event) {
    const laneNo = toV2PositiveInt(event?.currentTarget?.dataset?.lane)
    if (laneNo !== null && this._config?.lanes && laneNo <= this._config.lanes.length && laneNo !== this._activeLaneNo) {
      this._activeLaneNo = laneNo
      this._v2StartBlockedReason = ''
      if (this.data.v2ActionMenu) this.onCloseV2ActionMenu()
      this._publish()
    }
  },

  onChangeSwimmerCount(event) {
    if (this._rejectIfHandoffSyncing()) return
    if (!this._hasScope() || this._session) return
    const delta = Number(event?.currentTarget?.dataset?.delta)
    const lane = this._config.lanes[this._activeLaneNo - 1]
    if (!lane || !Number.isFinite(delta)) return
    this._updateConfig(Config.updateLaneSettings(this._config, lane.laneNo, { swimmerCount: lane.swimmerCount + delta }))
    this._savePreferences()
    this._publish()
  },

  onSetStagger(event) {
    if (this._rejectIfHandoffSyncing()) return
    if (!this._hasScope() || this._session) return
    const ms = Number(event?.currentTarget?.dataset?.value)
    if (!Number.isFinite(ms)) return
    this._updateConfig(Config.updateLaneSettings(this._config, this._activeLaneNo, { staggerMs: ms }))
    this._savePreferences()
    this._publish()
  },

  onAdjustStagger(event) {
    if (this._rejectIfHandoffSyncing()) return
    if (!this._hasScope() || this._session) return
    const delta = Number(event?.currentTarget?.dataset?.delta)
    const lane = this._config.lanes[this._activeLaneNo - 1]
    if (!lane || !Number.isFinite(delta)) return
    this._updateConfig(Config.updateLaneSettings(this._config, lane.laneNo, {
      staggerMs: Math.max(Config.MIN_STAGGER_MS, Math.min(Config.MAX_STAGGER_MS, lane.staggerMs + delta))
    }))
    this._savePreferences()
    this._publish()
  },

  onSelectConfigSet(event) {
    const idx = toV2NonNegativeInt(event?.currentTarget?.dataset?.index)
    if (idx !== null && this._config?.sets && idx < this._config.sets.length && idx !== this._activeSetIndex) {
      this._activeSetIndex = idx
      this._v2StartBlockedReason = ''
      if (this.data.v2ActionMenu) this.onCloseV2ActionMenu()
      this._publish()
    }
  },

  onAddSet() {
    if (this._rejectIfHandoffSyncing()) return
    if (!this._hasScope() || this._session) return
    this._updateConfig(Config.addSet(this._config, this._activeSetIndex))
    this._activeSetIndex = this._config.sets.length - 1
    this._savePreferences()
    if (this.data.v2ActionMenu) this.onCloseV2ActionMenu()
    this._publish()
  },

  onDuplicateSet() {
    if (this._rejectIfHandoffSyncing()) return
    if (!this._hasScope() || this._session) return
    this._updateConfig(Config.duplicateSet(this._config, this._activeSetIndex))
    this._activeSetIndex = Math.min(this._activeSetIndex + 1, this._config.sets.length - 1)
    this._savePreferences()
    if (this.data.v2ActionMenu) this.onCloseV2ActionMenu()
    this._publish()
  },

  onRemoveSet() {
    if (this._rejectIfHandoffSyncing()) return
    if (!this._hasScope() || this._session) return
    this._updateConfig(Config.removeSet(this._config, this._activeSetIndex))
    this._activeSetIndex = Math.min(this._activeSetIndex, this._config.sets.length - 1)
    this._savePreferences()
    if (this.data.v2ActionMenu) this.onCloseV2ActionMenu()
    this._publish()
  },

  onSetDistance(event) {
    if (this._rejectIfHandoffSyncing()) return
    if (!this._hasScope() || this._session) return
    const val = Number(event?.currentTarget?.dataset?.value)
    this._updateConfig(Config.updateSet(this._config, this._activeSetIndex, { distanceMeters: val < 0 ? null : val }))
    this._savePreferences()
    this._publish()
  },

  // UI-6: unlimited positive integer custom distance modal.
  onOpenDistanceModal() {
    if (this._rejectIfHandoffSyncing()) return
    if (!this._hasScope() || this._session) return
    const cur = this._config.sets[this._activeSetIndex]?.distanceMeters
    const patch = {
      distanceModalOpen: true,
      distanceInput: cur ? String(cur) : '',
      distanceModalError: ''
    }
    if (this._hasV2InfoOpen()) {
      Object.assign(patch, { v2InfoVisible: false, v2InfoKey: '', v2InfoTitle: '', v2InfoLines: [] })
    }
    if (this.data.v2ActionMenu) patch.v2ActionMenu = ''
    this.setData(patch)
  },

  onDistanceInput(event) {
    this.setData({ distanceInput: String(event?.detail?.value ?? ''), distanceModalError: '' })
  },

  onConfirmDistanceModal() {
    if (!this._hasScope() || this._session) return
    const raw = String(this.data.distanceInput || '').trim()
    if (raw === '') {
      this._updateConfig(Config.updateSet(this._config, this._activeSetIndex, { distanceMeters: null }))
      this._savePreferences()
      this.setData({ distanceModalOpen: false, distanceModalError: '' })
      this._publish()
      return
    }
    if (!/^\d+$/.test(raw) || Number(raw) < 1 || !Number.isSafeInteger(Number(raw))) {
      this.setData({ distanceModalError: '请输入正整数米数（如 800、1500、5000）或留空。' })
      return
    }
    this._updateConfig(Config.updateSet(this._config, this._activeSetIndex, { distanceMeters: Number(raw) }))
    this._savePreferences()
    this.setData({ distanceModalOpen: false, distanceModalError: '' })
    this._publish()
  },

  onCloseDistanceModal() {
    this.setData({ distanceModalOpen: false, distanceModalError: '' })
  },

  onSetPeriod(event) {
    if (this._rejectIfHandoffSyncing()) return
    if (!this._hasScope() || this._session) return
    const ms = Number(event?.currentTarget?.dataset?.value)
    if (!Number.isFinite(ms)) return
    this._updateConfig(Config.updateSet(this._config, this._activeSetIndex, { periodMs: ms }))
    this._savePreferences()
    this._publish()
  },

  onAdjustPeriod(event) {
    if (this._rejectIfHandoffSyncing()) return
    if (!this._hasScope() || this._session) return
    const delta = Number(event?.currentTarget?.dataset?.delta)
    const s = this._config.sets[this._activeSetIndex]
    if (!s || !Number.isFinite(delta)) return
    const nextPeriod = Math.max(Config.MIN_PERIOD_MS, Math.min(Config.MAX_PERIOD_MS, s.periodMs + delta))
    this._updateConfig(Config.updateSet(this._config, this._activeSetIndex, { periodMs: nextPeriod }))
    this._savePreferences()
    this._publish()
  },

  // UI-6: 3-column native wheel period picker modal (for default set period or per-lane override).
  onOpenPeriodModal(event) {
    if (this._rejectIfHandoffSyncing()) return
    if (!this._hasScope() || this._session) return
    const target = event?.currentTarget?.dataset?.target === 'lane' ? 'lane' : 'set'
    const laneNo = Number(event?.currentTarget?.dataset?.lane) || this._activeLaneNo
    const setItem = this._config.sets[this._activeSetIndex]
    if (!setItem) return
    const ov = target === 'lane' ? setItem.laneOverrides?.[String(laneNo)] : null
    const hasOverride = !!(ov && Object.prototype.hasOwnProperty.call(ov, 'periodMs'))
    const baseMs = target === 'lane' && hasOverride ? ov.periodMs : setItem.periodMs
    const parts = Config.splitPeriodMs(baseMs)
    const minStr = pad(parts.minutes, 2)
    const secStr = pad(parts.seconds, 2)
    const msStr = pad(parts.millis, 3)
    const patch = {
      periodModalOpen: true,
      periodModalTitle: target === 'lane' ? `${laneNo}道单独包干周期` : `第${setItem.setNo}组包干周期`,
      periodModalTarget: target,
      periodModalLaneNo: laneNo,
      periodModalHasOverride: hasOverride,
      periodPickerValue: periodMsToPickerValue(baseMs),
      periodModalMin: minStr,
      periodModalSec: secStr,
      periodModalMs: msStr,
      periodMinInput: minStr,
      periodSecInput: secStr,
      periodMsInput: msStr,
      periodModalPreview: formatPeriodPrecise(baseMs),
      periodModalError: ''
    }
    if (this._hasV2InfoOpen()) {
      Object.assign(patch, { v2InfoVisible: false, v2InfoKey: '', v2InfoTitle: '', v2InfoLines: [] })
    }
    if (this.data.v2ActionMenu) patch.v2ActionMenu = ''
    this.setData(patch)
  },

  onPeriodPickerChange(event) {
    const raw = Array.isArray(event?.detail?.value) ? event.detail.value : [0, 0, 0]
    const minIdx = clampInt(raw[0], 0, 60, 0)
    const secIdx = clampInt(raw[1], 0, 59, 0)
    const csIdx = clampInt(raw[2], 0, 99, 0)
    const minStr = pad(minIdx, 2)
    const secStr = pad(secIdx, 2)
    const msStr = pad(csIdx * 10, 3)
    const parsed = Config.parsePeriodInputs(minStr, secStr, msStr)
    this.setData({
      periodPickerValue: [minIdx, secIdx, csIdx],
      periodModalMin: minStr,
      periodModalSec: secStr,
      periodModalMs: msStr,
      periodMinInput: minStr,
      periodSecInput: secStr,
      periodMsInput: msStr,
      periodModalPreview: parsed.ok
        ? formatPeriodPrecise(parsed.periodMs)
        : '—',
      periodModalError: parsed.ok ? '' : parsed.message
    })
  },

  onPeriodInput(event) {
    const part = event?.currentTarget?.dataset?.part
    const value = String(event?.detail?.value ?? '')
    const patch = { periodModalError: '' }
    if (part === 'min') {
      patch.periodMinInput = value
      patch.periodModalMin = value
    } else if (part === 'sec') {
      patch.periodSecInput = value
      patch.periodModalSec = value
    } else if (part === 'ms') {
      patch.periodMsInput = value
      patch.periodModalMs = value
    }
    const nextMin = patch.periodMinInput ?? this.data.periodMinInput
    const nextSec = patch.periodSecInput ?? this.data.periodSecInput
    const nextMs = patch.periodMsInput ?? this.data.periodMsInput
    const parsed = Config.parsePeriodInputs(nextMin, nextSec, nextMs)
    if (parsed.ok) {
      patch.periodModalPreview = formatPeriodPrecise(parsed.periodMs)
      patch.periodPickerValue = periodMsToPickerValue(parsed.periodMs)
    } else {
      patch.periodModalPreview = '—'
    }
    this.setData(patch)
  },

  onConfirmPeriodModal() {
    if (!this._hasScope() || this._session) return
    const parsed = Config.parsePeriodInputs(
      this.data.periodMinInput,
      this.data.periodSecInput,
      this.data.periodMsInput
    )
    if (!parsed.ok) {
      this.setData({ periodModalError: parsed.message })
      return
    }
    if (this.data.periodModalTarget === 'lane') {
      this._updateConfig(Config.setLaneOverride(this._config, this._activeSetIndex, this.data.periodModalLaneNo, {
        periodMs: parsed.periodMs
      }))
    } else {
      this._updateConfig(Config.updateSet(this._config, this._activeSetIndex, { periodMs: parsed.periodMs }))
    }
    this._savePreferences()
    this.setData({ periodModalOpen: false, periodModalError: '' })
    this._publish()
  },

  onClearPeriodOverrideModal() {
    if (!this._hasScope() || this._session) return
    this._updateConfig(Config.clearLaneOverride(this._config, this._activeSetIndex, this.data.periodModalLaneNo))
    this._savePreferences()
    this.setData({ periodModalOpen: false, periodModalError: '' })
    this._publish()
  },

  onClosePeriodModal() {
    this.setData({ periodModalOpen: false, periodModalError: '' })
  },

  onClearLaneOverride(event) {
    if (!this._hasScope() || this._session) return
    const laneNo = Number(event?.currentTarget?.dataset?.lane) || this._activeLaneNo
    this._updateConfig(Config.clearLaneOverride(this._config, this._activeSetIndex, laneNo))
    this._savePreferences()
    this._publish()
  },

  onChangeReps(event) {
    if (this._rejectIfHandoffSyncing()) return
    if (!this._hasScope() || this._session) return
    const delta = Number(event?.currentTarget?.dataset?.delta)
    const s = this._config.sets[this._activeSetIndex]
    if (!s || !Number.isFinite(delta)) return
    const cur = s.repetitions === null ? 10 : s.repetitions
    const nextReps = Math.max(Config.MIN_REPETITIONS, Math.min(Config.MAX_REPETITIONS, cur + delta))
    this._updateConfig(Config.updateSet(this._config, this._activeSetIndex, { repetitions: nextReps }))
    this._savePreferences()
    this._publish()
  },

  onToggleInfiniteReps() {
    if (this._rejectIfHandoffSyncing()) return
    if (!this._hasScope() || this._session) return
    const s = this._config.sets[this._activeSetIndex]
    if (!s) return
    this._updateConfig(Config.updateSet(this._config, this._activeSetIndex, {
      repetitions: s.repetitions === null ? 10 : null
    }))
    this._savePreferences()
    this._publish()
  },

  onSetRest(event) {
    if (this._rejectIfHandoffSyncing()) return
    if (!this._hasScope() || this._session) return
    const val = Number(event?.currentTarget?.dataset?.value)
    this._updateConfig(Config.updateSet(this._config, this._activeSetIndex, { restMs: val < 0 ? null : val }))
    this._savePreferences()
    this._publish()
  },

  onSetAudioOption(event) {
    if (this._rejectIfHandoffSyncing()) return
    if (!this._hasScope() || this._session) return
    const { field, value } = event?.currentTarget?.dataset || {}
    const next = { ...this._config }
    if (field === 'countdownSec') next.countdownSec = Number(value)
    else if (field === 'readyCue') next.readyCue = value === true || value === 'true'
    else if (field === 'staggerCueMode') next.staggerCueMode = value
    else if (field === 'announceScore') next.announceScore = value === true || value === 'true'
    else if (field === 'multiLaneSoundPolicy') next.multiLaneSoundPolicy = value
    else if (field === 'setSyncMode') next.setSyncMode = value
    else if (field === 'touchScope') {
      if (this._hasActiveContacts()) {
        this._toast('松开触壁键后再切换触壁模式')
        return
      }
      next.touchScope = value
      if (value === 'focus_lane') this._padLayout = 'single'
      else if (event?.currentTarget?.dataset?.padLayout === 'single' || event?.currentTarget?.dataset?.padLayout === 'per_lane') {
        this._padLayout = event.currentTarget.dataset.padLayout
      }
    }
    else if (field === 'graceMs') next.graceMs = Number(value) < 0 ? null : Number(value)
    else if (field === 'clockDisplay') next.clockDisplay = value
    else return
    this._updateConfig(Config.normalizeDrillConfig(next))
    this._configureAudio()
    this._savePreferences()
    this._publish()
  },

  onSetTouchMode(event) {
    if (this._rejectIfHandoffSyncing()) return
    if (!this._hasScope() || this._session?.state?.phase === 'FINISHED') return
    if (this._hasActiveContacts() || this._hasAnyLaneRawTouches()) {
      this._toast('松开触壁键后再切换触壁模式')
      return
    }
    const mode = event?.currentTarget?.dataset?.mode
    const cfg = this._effectiveConfig()
    const laneCount = Array.isArray(cfg?.lanes) ? cfg.lanes.length : 1
    let nextScope = ''
    let nextLayout = 'single'
    if (mode === 'per_lane') {
      if (laneCount < 2) return
      nextScope = 'all_lanes'
      nextLayout = 'per_lane'
    } else if (mode === 'single_all') {
      nextScope = 'all_lanes'
      nextLayout = 'single'
    } else if (mode === 'focus_lane') {
      nextScope = 'focus_lane'
      nextLayout = 'single'
    } else {
      return
    }
    this._laneRawTouchIds?.clear()
    this._laneMultiTouchLocked?.clear()
    this._padLayout = nextLayout
    this._v2StartBlockedReason = ''
    if (this._session) {
      if (this._session.state.config.touchScope !== nextScope &&
        Engine.setTouchScope(this._session, nextScope)) {
        this._updateConfig({ ...this._config, touchScope: nextScope })
        this._savePreferences()
        this._queueSnapshot()
      }
      this._publish()
      return
    }
    if ((this._config.touchScope || 'all_lanes') !== nextScope) {
      this._updateConfig(Config.normalizeDrillConfig({ ...this._config, touchScope: nextScope }))
      this._savePreferences()
    }
    this._publish()
  },

  onToggleTouchScope() {
    if (this._rejectIfHandoffSyncing()) return
    if (!this._hasScope() || this._session?.state?.phase === 'FINISHED') return
    if (this._hasActiveContacts() || this._hasAnyLaneRawTouches()) {
      this._toast('松开触壁键后再切换触壁模式')
      return
    }
    const cfg = this._effectiveConfig()
    const laneCount = Array.isArray(cfg?.lanes) ? cfg.lanes.length : 1
    const curScope = cfg?.touchScope || 'all_lanes'
    if (laneCount >= 2) {
      const curLayout = this._resolvePadLayout(cfg)
      const nextMode = curScope === 'focus_lane'
        ? 'per_lane'
        : (curLayout === 'per_lane' ? 'single_all' : 'focus_lane')
      this.onSetTouchMode({ currentTarget: { dataset: { mode: nextMode } } })
      return
    }
    const next = curScope === 'all_lanes' ? 'focus_lane' : 'all_lanes'
    if (this._session) {
      if (Engine.setTouchScope(this._session, next)) {
        this._updateConfig({ ...this._config, touchScope: next })
        this._savePreferences()
        this._queueSnapshot()
        this._publish()
      }
      return
    }
    this._updateConfig(Config.normalizeDrillConfig({ ...this._config, touchScope: next }))
    this._savePreferences()
    this._publish()
  },

  onToggleSwitch(event) {
    if (this._rejectIfHandoffSyncing()) return
    if (!this._hasScope() || this._session?.state?.phase === 'FINISHED') return
    const field = event?.currentTarget?.dataset?.field
    const checked = event?.detail?.value === true
    if (this._session) {
      if (field === 'announceScore' && Engine.setAnnounceScore(this._session, checked)) {
        this._updateConfig({ ...this._config, announceScore: checked })
        this._configureAudio()
        this._savePreferences()
        this._queueSnapshot()
        this._publish()
      }
      return
    }
    if (field === 'readyCue' || field === 'announceScore') {
      this._updateConfig(Config.normalizeDrillConfig({ ...this._config, [field]: checked }))
      this._configureAudio()
      this._savePreferences()
      this._publish()
    }
  },

  // --- Start / Pause / Resume / Finish ---
  onStartDrill() {
    if (this._rejectIfHandoffSyncing()) return
    if (!this._hasScope()) return
    if (!this._store || this._storeProblem || this._store.writeProtected || this._quarantinedTeamSession) {
      if (this._hasV2InfoOpen()) this.onCloseV2Info()
      if (this.data.v2ActionMenu) this.onCloseV2ActionMenu()
      if (!this._session) {
        this._v2StartBlockedReason = this._effectiveStorageError() || '当前本机存储处于保护状态，暂不能开始训练。'
        this._publish()
      }
      return
    }
    if (this._session && this._session.state.phase !== 'FINISHED') return
    if (this._hasV2InfoOpen()) this.onCloseV2Info()
    if (this.data.v2ActionMenu) this.onCloseV2ActionMenu()
    if (this._sanitizeIdleConfigForAuth(this._auth, { allowFinishedSession: true })) {
      this._publish()
    }
    const check = Config.validateDrillConfig(this._config)
    if (!check.ok) {
      this._notice = check.message
      this._v2StartBlockedReason = check.message || '当前配置无效，请检查后重试。'
      if (isAdvancedValidationCode(check.code) && !this.data.advancedOpen && !this._unloading) {
        this.setData({ advancedOpen: true })
      }
      this._publish()
      return
    }
    this._clock = createClock({ initialTime: 0 })
    const sample = this._clock.sample()
    if (sample.fault) {
      this._notice = '时钟初始化失败，请重试。'
      this._v2StartBlockedReason = '时钟初始化失败，请重试。'
      this._publish()
      return
    }
    const candidate = Engine.createDrillSession({
      id: makeDrillSessionId(),
      owner: this._owner,
      config: this._config,
      wallNow: sample.wall,
      clockMode: sample.mode
    })
    this._pendingBeginAuthRevoked = false
    const begun = this._store.begin(candidate)
    if (!begun.ok) {
      this._clock = null
      this._saveFailureKind = 'begin_failed'
      const problem = this._describeStoreProblem(this._store)
      if (this._isHardUnrecoverableStoreFault() || this._store?.reloadRequired || this._store?.archiveConflict ||
        begun.error === 'corrupt' || begun.error === 'protected' || begun.error === 'review' || begun.error === 'conflict') {
        if (problem) this._storeProblem = problem
      }
      if (begun.error === 'unarchived_previous' || begun.error === 'retire_failed') {
        this._sessionStorageError = '上一场记录尚未确认归档退役，请先重试保存或导出 CSV。'
      } else if (problem && (begun.error === 'corrupt' || begun.error === 'protected' || begun.error === 'review' || begun.error === 'conflict' || begun.error === 'reload_required')) {
        this._sessionStorageError = problem
      } else if (begun.error === 'protected' || begun.error === 'review' || begun.error === 'conflict') {
        this._sessionStorageError = '检测到本机快照保护态，已禁止开始新训练以保护原记录。'
      } else if (begun.error === 'capacity') {
        this._sessionStorageError = '本机存储空间不足，无法创建新训练快照。'
      } else {
        this._sessionStorageError = '本机快照创建失败，请点击重试保存。'
      }
      this._v2StartBlockedReason = this._sessionStorageError || this._storeProblem || '本机快照创建失败，请点击重试保存。'
      this._publish(true)
      return
    }
    this._v2StartBlockedReason = ''
    this._activateStartedSession(candidate, sample)
  },

  onToggleClockDisplay() {
    if (!this._session || this._session.state.phase === 'FINISHED') return
    const next = this._session.state.config.clockDisplay === 'remaining' ? 'elapsed' : 'remaining'
    if (Engine.setClockDisplay(this._session, next)) {
      this._updateConfig({ ...this._config, clockDisplay: next })
      this._savePreferences()
      this._publish()
    }
  },

  // P1-07: always stopAnnounce() on focus lane switch regardless of focus/all sound policy.
  onSelectFocusLane(event) {
    if (!this._session || this._session.state.phase === 'FINISHED') return
    const laneNo = Number(event?.currentTarget?.dataset?.lane)
    if (Engine.setFocusLane(this._session, laneNo)) {
      this._drillCues?.stopAnnounce()
      if (this._session.state.config.multiLaneSoundPolicy === 'focus') {
        this._drillCues?.stopAll()
      }
      this._queueSnapshot()
      this._publish()
    }
  },

  onPause() {
    if (!this._session || !Engine.isActivePhase(this._session.state.phase)) return
    // P0-01 & P1-D: release contact protection lock and settle silently (zero audio cues) before pausing.
    this._releaseContact({ settle: true, silent: true })
    if (!this._session || !Engine.isActivePhase(this._session.state.phase)) return
    const activeMs = this._sampleActiveMsSafe()
    const pRes = Engine.pauseSession(this._session, { activeMs, wallNow: Date.now(), reason: 'manual' })
    this._activeMs = pRes.ok ? this._session.state.frozenActiveMs : this._session.state.activeMs
    this._confirmFinishOpen = false
    if (pRes.finished || this._session.state.phase === 'FINISHED') {
      this._onSessionFinished()
    } else {
      this._stopTimers()
    }
    this._drillCues?.stopAll()
    this._persist()
    this._publish()
  },

  onResume() {
    if (!this._hasScope() || !this._session || this._session.state.phase !== 'PAUSED') return
    if (!this._store) {
      this._toast('本机存储不可用，暂阻止继续。')
      return
    }
    if (!this._store.review && !this._store.archiveConflict && !this._store.reloadRequired &&
      (this._store.archiveReadError || this._store.protectionReason === 'archive_read_error' || this._store.protectionReason === 'read_error')) {
      const rev = this._store.reverify()
      if (!rev.ok) {
        this._storeProblem = this._describeStoreProblem(this._store)
        this._publish(true)
        this._toast('本机存储核验未通过，暂阻止继续。')
        return
      }
      this._storeProblem = ''
    }
    // P1-05: pre-resume disk health check (catches sudden foreign_owner / corrupt / rollback / newer_slot / archive_conflict during pause).
    const health = typeof this._store.checkDiskHealth === 'function' ? this._store.checkDiskHealth() : { ok: true }
    if (!health.ok || !this._isStoreReadyForActiveRun()) {
      this._storeProblem = this._describeStoreProblem(this._store) || '本机存储处于保护状态或会话已失效，已阻止继续运行。'
      this._publish(true)
      this._toast('本机存储保护中，已阻止继续运行。')
      return
    }
    const st = this._session.state
    const frozen = st.frozenActiveMs
    const pauseSnap = {
      phase: st.phase,
      phaseBeforePause: st.phaseBeforePause,
      pauseReason: st.pauseReason,
      pausedAtWall: st.pausedAtWall,
      frozenActiveMs: st.frozenActiveMs,
      activeMs: st.activeMs,
      cueCursorMs: st.cueCursorMs,
      lastWall: st.lastWall,
      endedAtWall: st.endedAtWall,
      revision: st.revision
    }
    const prevNotice = this._notice
    const prevConfirmFinishOpen = this._confirmFinishOpen
    const prevLastCheckpointMs = this._lastCheckpointMs
    Engine.resumeSession(this._session, { wallNow: Date.now() })
    this._activeMs = frozen
    this._lastCheckpointMs = frozen
    this._notice = ''
    this._confirmFinishOpen = false
    const persistOk = this._persist()
    // P1-05: post-persist full gate — NEVER call _startTick() if persist failed or any protection/detach occurred.
    if (!persistOk || !this._isStoreReadyForActiveRun()) {
      this._stopTimers()
      this._drillCues?.stopAll()
      this._clock = null
      st.phase = pauseSnap.phase
      st.phaseBeforePause = pauseSnap.phaseBeforePause
      st.pauseReason = pauseSnap.pauseReason
      st.pausedAtWall = pauseSnap.pausedAtWall
      st.frozenActiveMs = pauseSnap.frozenActiveMs
      st.activeMs = pauseSnap.activeMs
      st.cueCursorMs = pauseSnap.cueCursorMs
      st.lastWall = pauseSnap.lastWall
      st.endedAtWall = pauseSnap.endedAtWall
      st.revision = pauseSnap.revision
      this._activeMs = pauseSnap.frozenActiveMs
      this._lastCheckpointMs = prevLastCheckpointMs
      this._notice = prevNotice
      this._confirmFinishOpen = prevConfirmFinishOpen
      const problem = this._describeStoreProblem(this._store)
      if (problem) this._storeProblem = problem
      this._publish(true)
      this._toast('恢复保存未确认，已保持暂停保护。')
      return
    }
    this._clock = createClock({ initialTime: frozen })
    this._drillCues?.setInterrupted(false)
    this._configureAudio()
    this._startTick()
    this._publish()
  },

  onRequestFinish() {
    if (!this._session || this._session.state.phase !== 'PAUSED') return
    this._confirmFinishOpen = true
    this._publish()
  },

  onCancelFinish() {
    this._confirmFinishOpen = false
    this._publish()
  },

  onConfirmFinish() {
    if (!this._session || this._session.state.phase !== 'PAUSED' || !this._confirmFinishOpen) return
    Engine.finishSession(this._session, { wallNow: Date.now(), reason: 'manual' })
    this._activeMs = this._session.state.activeMs
    this._confirmFinishOpen = false
    this._onSessionFinished()
    this._drillCues?.stopAll()
    this._persist()
    this._publish(true)
  },

  // P1-01: hidden in PREPARING; direct in RESTING; wx.showModal confirmation in RUNNING locks exact context
  // to prevent double-advancing when auto-transition happens while modal is open.
  onManualNextSet() {
    if (!this._hasScope()) return
    if (!this._session || !['RUNNING', 'RESTING'].includes(this._session.state.phase)) return
    const focusLane = this._session.state.lanes[this._session.state.focusLaneNo - 1]
    if (!focusLane || focusLane.lanePhase === 'DONE' || focusLane.setIndex >= this._session.state.config.sets.length - 1) return

    if (focusLane.lanePhase === 'RESTING') {
      this._executeManualNextSet()
      return
    }
    const snapshot = {
      session: this._session,
      sessionId: this._session.state.id,
      epoch: this._epoch,
      setIndex: focusLane.setIndex,
      focusLaneNo: focusLane.laneNo,
      setAnchorMs: focusLane.setAnchorMs,
      syncMode: this._session.state.config.setSyncMode
    }
    const content = snapshot.syncMode === 'synchronized'
      ? '当前仍在训练中，全部泳道将同步进入下一组，已出发未记录的趟次将被标为「未记录」。'
      : `当前仍在训练中，提前将${snapshot.focusLaneNo}道切入下一组会把已出发未记录的趟次标为「未记录」。`
    if (typeof wx.showModal === 'function') {
      try {
        wx.showModal({
          title: '提前进入下一组？',
          content,
          confirmText: '确认进组',
          cancelText: '取消',
          success: ({ confirm } = {}) => {
            if (!confirm) return
            if (!this._hasScope() || this._epoch !== snapshot.epoch || this._session !== snapshot.session) return
            if (!['RUNNING', 'RESTING'].includes(this._session.state.phase)) return
            if (this._session.state.id !== snapshot.sessionId) return
            if (this._session.state.config.setSyncMode !== snapshot.syncMode) return
            if (this._session.state.focusLaneNo !== snapshot.focusLaneNo) return
            const curLane = this._session.state.lanes[snapshot.focusLaneNo - 1]
            if (!curLane || curLane.lanePhase === 'DONE' ||
              curLane.setIndex !== snapshot.setIndex ||
              curLane.setAnchorMs !== snapshot.setAnchorMs) {
              this._toast('组次状态已变化，已取消提前进组。')
              return
            }
            this._executeManualNextSet()
          },
          fail: () => {
            this._toast('进组确认弹窗打开失败，当前仍在原组继续训练。')
          }
        })
      } catch (err) {
        this._toast('进组确认弹窗打开失败，当前仍在原组继续训练。')
      }
    } else {
      this._toast('进组确认弹窗暂不可用，当前仍在原组继续训练。')
    }
  },

  _executeManualNextSet() {
    if (!this._session || !['RUNNING', 'RESTING'].includes(this._session.state.phase)) return
    const session = this._session
    const syncMode = session.state.config.setSyncMode
    const laneNo = session.state.focusLaneNo
    const baseLane = session.state.lanes[laneNo - 1]
    if (!baseLane || baseLane.lanePhase === 'DONE' || baseLane.setIndex >= session.state.config.sets.length - 1) return
    const baseSetIndex = baseLane.setIndex

    const sample = this._clock ? this._clock.sample() : null
    if (sample && sample.fault) {
      this._handleClockFault()
      return
    }
    const activeMs = sample ? Math.max(session.state.activeMs, sample.time) : Math.max(session.state.activeMs, this._sampleActiveMsSafe())
    const wallNow = (sample && Number.isSafeInteger(sample.wall)) ? sample.wall : Date.now()
    const prevRev = session.state.revision

    let protectedAttemptKeys = null
    if (syncMode === 'synchronized') {
      this._releaseContact({ settle: false, silent: true })
    } else {
      this._releaseContactsForLane(laneNo, { settle: false })
      protectedAttemptKeys = this._getProtectedAttemptKeys()
    }

    const adv = Engine.advanceClock(
      session,
      { time: activeMs, wall: wallNow, mode: session.state.clockMode, fault: '' },
      { protectedAttemptKeys }
    )
    if (adv.dueCues.length) {
      const d = this._drillCues.dispatchScheduledCues(adv.dueCues, activeMs)
      if (d.visual.length) this._triggerVisualFlash()
    }
    if (session.state.phase === 'FINISHED') {
      this._activeMs = session.state.activeMs
      this._onSessionFinished()
      this._persist()
      this._publish()
      return
    }
    const curLane = session.state.lanes[laneNo - 1]
    if (!curLane || !['RUNNING', 'RESTING'].includes(session.state.phase) ||
      curLane.lanePhase === 'DONE' || curLane.setIndex !== baseSetIndex) {
      this._activeMs = Math.max(this._activeMs, session.state.activeMs)
      if (session.state.revision !== prevRev) this._queueSnapshot()
      this._publish()
      return
    }
    const res = Engine.advanceToNextSet(session, activeMs, wallNow, { laneNo, protectedAttemptKeys })
    if (res.ok && res.dueCues.length) {
      const d = this._drillCues.dispatchScheduledCues(res.dueCues, activeMs)
      if (d.visual.length) this._triggerVisualFlash()
    }
    this._activeMs = Math.max(this._activeMs, session.state.activeMs)
    if (res.ok || session.state.revision !== prevRev) {
      this._queueSnapshot()
    }
    this._publish()
  },

  // P0-03: unified leave gate ensures archive + retire confirmation before leaving settlement.
  onReturnToSetup() {
    if (!this._session || this._session.state.phase !== 'FINISHED') return
    this._guardActiveLeave('returnToSetup', () => {})
  },

  // --- Touch Capture (P0-01 + 17-C: dual-index multi-touch concurrency & single-pad compat) ---
  _resolvePadLayout(cfg = this._effectiveConfig()) {
    const laneCount = Array.isArray(cfg?.lanes) ? cfg.lanes.length : 1
    const touchScope = cfg?.touchScope || 'all_lanes'
    if (laneCount < 2 || touchScope !== 'all_lanes') return 'single'
    return this._padLayout === 'single' ? 'single' : 'per_lane'
  },

  _syncLegacyContactRef() {
    if (!this._contactsById || this._contactsById.size === 0) {
      this._contact = null
      return
    }
    this._contact = this._contactsById.values().next().value || null
  },

  _addContact(contact) {
    if (!this._contactsById) this._contactsById = new Map()
    if (!this._contactByLane) this._contactByLane = new Map()
    const id = contact?.point?.id
    if (id === undefined) return
    this._contactsById.set(id, contact)
    if (Number.isInteger(contact.laneNo) && contact.laneNo >= 1) {
      this._contactByLane.set(contact.laneNo, id)
    }
    this._syncLegacyContactRef()
  },

  _removeContactById(id) {
    if (!this._contactsById || !this._contactsById.has(id)) return null
    const contact = this._contactsById.get(id)
    this._contactsById.delete(id)
    if (this._contactByLane && Number.isInteger(contact?.laneNo) && this._contactByLane.get(contact.laneNo) === id) {
      this._contactByLane.delete(contact.laneNo)
    }
    this._syncLegacyContactRef()
    return contact
  },

  _resolveValidLaneNo(event) {
    if (!hasLaneDataset(event) || !this._session) return null
    const laneNo = parsePositiveSafeInt(event.currentTarget.dataset.lane)
    const configLanes = this._session.state.config?.lanes || []
    if (laneNo === null || laneNo > configLanes.length || configLanes[laneNo - 1]?.laneNo !== laneNo) return null
    return laneNo
  },

  _getVerifiedLaneContact(laneNo, id) {
    if (!this._contactsById || !this._contactByLane || id === undefined) return null
    const contact = this._contactsById.get(id)
    if (!contact || contact.mode !== 'per_lane') return null
    if (contact.laneNo !== laneNo) return null
    if (this._contactByLane.get(laneNo) !== id) return null
    return contact
  },

  _isTouchIdOwnedByOtherLane(laneNo, id) {
    if (id === undefined) return false
    const existing = this._contactsById?.get(id)
    if (existing && existing.laneNo !== laneNo) return true
    if (this._laneRawTouchIds) {
      for (const [otherLane, ids] of this._laneRawTouchIds.entries()) {
        if (otherLane !== laneNo && ids && ids.has(id)) return true
      }
    }
    return false
  },

  _addLaneRawTouchId(laneNo, id) {
    if (id === undefined) return null
    if (!this._laneRawTouchIds) this._laneRawTouchIds = new Map()
    let ids = this._laneRawTouchIds.get(laneNo)
    if (!ids) {
      ids = new Set()
      this._laneRawTouchIds.set(laneNo, ids)
    }
    ids.add(id)
    return ids
  },

  _removeLaneRawTouchId(laneNo, id) {
    if (id === undefined || !this._laneRawTouchIds) return
    const ids = this._laneRawTouchIds.get(laneNo)
    if (!ids) return
    ids.delete(id)
    if (ids.size === 0) {
      this._laneRawTouchIds.delete(laneNo)
      this._laneMultiTouchLocked?.delete(laneNo)
    }
  },

  _hasAnyLaneRawTouches() {
    if (this._laneRawTouchIds && this._laneRawTouchIds.size > 0) return true
    if (this._laneMultiTouchLocked && this._laneMultiTouchLocked.size > 0) return true
    return false
  },

  _hasAnyContactOrRawTouch() {
    return Boolean((this._contactsById && this._contactsById.size > 0) ||
      this._contact ||
      this._hasAnyLaneRawTouches())
  },

  _clearAllContacts() {
    this._contactsById?.clear()
    this._contactByLane?.clear()
    this._laneRawTouchIds?.clear()
    this._laneMultiTouchLocked?.clear()
    this._contact = null
  },

  _releaseContactsForLane(laneNo, { settle = true } = {}) {
    let removedAny = false
    if (this._contactByLane && this._contactByLane.has(laneNo)) {
      const id = this._contactByLane.get(laneNo)
      const contact = this._getVerifiedLaneContact(laneNo, id)
      if (contact) {
        contact.cancelled = true
        this._removeContactById(id)
        removedAny = true
      } else {
        this._contactByLane.delete(laneNo)
      }
    }
    if (this._contactsById && this._contactsById.size > 0) {
      const singleIds = []
      for (const [id, c] of this._contactsById.entries()) {
        if (!c || c.mode !== 'single') continue
        const targetLaneNo = c.target?.laneNo ?? c.lockedTarget?.laneNo
        if (targetLaneNo === laneNo) singleIds.push(id)
      }
      for (let i = 0; i < singleIds.length; i++) {
        const c = this._removeContactById(singleIds[i])
        if (c) {
          c.cancelled = true
          removedAny = true
        }
      }
    } else if (this._contact && this._contact.mode !== 'per_lane') {
      const targetLaneNo = this._contact.target?.laneNo ?? this._contact.lockedTarget?.laneNo
      if (targetLaneNo === laneNo) {
        this._contact.cancelled = true
        this._contact = null
        removedAny = true
      }
    }
    this._laneRawTouchIds?.delete(laneNo)
    this._laneMultiTouchLocked?.delete(laneNo)
    this._syncLegacyContactRef()
    if (settle && removedAny) this._settleAfterContactRelease()
  },

  _hasActiveContacts() {
    if (!this._contactsById || this._contactsById.size === 0) return false
    for (const c of this._contactsById.values()) {
      if (c && !c.cancelled && !c.consumed) return true
    }
    return false
  },

  _getSingleContact() {
    if (this._contactsById && this._contactsById.size > 0) {
      for (const c of this._contactsById.values()) {
        if (c && c.mode === 'single') return c
      }
    }
    return this._contact && this._contact.mode !== 'per_lane' ? this._contact : null
  },

  _getProtectedAttemptKeys() {
    const keys = new Set()
    if (!this._session || !this._contactsById || this._contactsById.size === 0) return keys
    const sessionId = this._session.state.id
    for (const contact of this._contactsById.values()) {
      if (!contact || contact.cancelled || contact.consumed) continue
      if (contact.sessionId !== sessionId || contact.generation !== this._generation || contact.authRound !== this._authRound) continue
      if (contact.target?.key) keys.add(contact.target.key)
    }
    return keys
  },

  _activeProtectedKey() {
    const keys = this._getProtectedAttemptKeys()
    if (!keys.size) return ''
    return keys.values().next().value || ''
  },

  _settleAfterContactRelease({ silent = false, stateOnly = false } = {}) {
    if (!this._session || !Engine.isActivePhase(this._session.state.phase) || !this._clock) return false
    const sample = this._clock.sample()
    if (sample.fault) {
      if (!stateOnly) this._handleClockFault()
      return false
    }
    this._activeMs = Math.max(this._activeMs, sample.time)
    const prevPhase = this._session.state.phase
    const prevRev = this._session.state.revision
    const protectedAttemptKeys = this._getProtectedAttemptKeys()
    const adv = Engine.advanceClock(
      this._session,
      { ...sample, time: Math.max(this._session.state.activeMs, sample.time) },
      { protectedAttemptKeys }
    )
    if (!silent && !stateOnly && adv.dueCues.length) {
      const dispatched = this._drillCues.dispatchScheduledCues(adv.dueCues, sample.time)
      if (dispatched.visual.length) this._triggerVisualFlash()
    }
    const enteredFinished = prevPhase !== 'FINISHED' && this._session.state.phase === 'FINISHED'
    if (enteredFinished) {
      this._onSessionFinished()
      if (!stateOnly) this._persist()
    } else if (!stateOnly && this._session.state.revision !== prevRev) {
      this._queueSnapshot()
    }
    if (!stateOnly) this._publish()
    return enteredFinished
  },

  _releaseContact({ settle = true, silent = false, stateOnly = false } = {}) {
    const hadLogicContacts = Boolean((this._contactsById && this._contactsById.size > 0) || this._contact)
    const hadAny = hadLogicContacts || this._hasAnyLaneRawTouches()
    if (!hadAny) return false
    if (this._contactsById) {
      for (const c of this._contactsById.values()) {
        if (c) c.cancelled = true
      }
    }
    if (this._contact) this._contact.cancelled = true
    this._clearAllContacts()
    if (settle && hadLogicContacts) {
      return Boolean(this._settleAfterContactRelease({ silent, stateOnly }))
    }
    return false
  },

  _cancelSingleContacts() {
    if (!this._contactsById || this._contactsById.size === 0) {
      if (this._contact && this._contact.mode !== 'per_lane') {
        this._contact.cancelled = true
        this._contact = null
        this._settleAfterContactRelease()
      }
      return
    }
    const toRemove = []
    for (const [id, c] of this._contactsById.entries()) {
      if (c && c.mode === 'single') toRemove.push(id)
    }
    if (!toRemove.length) return
    for (const id of toRemove) {
      const c = this._removeContactById(id)
      if (c) c.cancelled = true
    }
    this._settleAfterContactRelease()
  },

  _cancelContact() {
    this._releaseContact({ settle: true })
  },

  onTouchGuard(event) {
    if (event?.touches?.length > 1 && this._getSingleContact()) {
      this._cancelSingleContacts()
    }
  },

  onLanePadTouchStart(event) {
    if (!this._hasScope()) return
    if (!this._visible || !this._session || this._seenTouches.has(event)) return
    const phase = this._session.state.phase
    if (phase !== 'RUNNING' && phase !== 'RESTING') return
    if (this._resolvePadLayout() !== 'per_lane') return

    const laneNo = this._resolveValidLaneNo(event)
    if (laneNo === null) return

    const rawChanged = Array.isArray(event?.changedTouches) ? event.changedTouches : []
    if (!rawChanged.length) return

    const laneChangedTouches = []
    const seenIds = new Set()
    for (let i = 0; i < rawChanged.length; i++) {
      const pt = touchPoint(rawChanged[i])
      if (!pt) continue
      if (seenIds.has(pt.id)) continue
      if (this._isTouchIdOwnedByOtherLane(laneNo, pt.id)) continue
      seenIds.add(pt.id)
      laneChangedTouches.push(pt)
    }
    if (!laneChangedTouches.length) return
    this._seenTouches.add(event)

    for (let i = 0; i < laneChangedTouches.length; i++) {
      this._addLaneRawTouchId(laneNo, laneChangedTouches[i].id)
    }

    const rawSet = this._laneRawTouchIds?.get(laneNo)
    const isMultiLocked = Boolean(this._laneMultiTouchLocked && this._laneMultiTouchLocked.has(laneNo))
    if ((rawSet && rawSet.size > 1) || laneChangedTouches.length > 1 || isMultiLocked || this._contactByLane.has(laneNo)) {
      if (!this._laneMultiTouchLocked) this._laneMultiTouchLocked = new Set()
      this._laneMultiTouchLocked.add(laneNo)
      if (this._contactByLane.has(laneNo)) {
        const oldId = this._contactByLane.get(laneNo)
        const old = this._getVerifiedLaneContact(laneNo, oldId)
        if (old) {
          old.cancelled = true
          this._removeContactById(oldId)
          this._settleAfterContactRelease()
        } else {
          this._contactByLane.delete(laneNo)
        }
      }
      return
    }

    const point = laneChangedTouches[0]
    if (!point || this._contactsById.has(point.id) || this._isTouchIdOwnedByOtherLane(laneNo, point.id)) return
    const sample = this._clock.sample()
    if (sample.fault) {
      this._removeLaneRawTouchId(laneNo, point.id)
      this._handleClockFault()
      return
    }

    const protectedAttemptKeys = this._getProtectedAttemptKeys()
    const prevRev = this._session.state.revision
    const advanceTime = Math.max(this._session.state.activeMs, sample.time)
    this._activeMs = Math.max(this._activeMs, advanceTime)
    const adv = Engine.advanceClock(
      this._session,
      { ...sample, time: advanceTime },
      { protectedAttemptKeys }
    )
    if (adv.dueCues.length) {
      const dispatched = this._drillCues.dispatchScheduledCues(adv.dueCues, sample.time)
      if (dispatched.visual.length) this._triggerVisualFlash()
    }
    if (this._session.state.phase === 'FINISHED') {
      this._onSessionFinished()
      this._persist()
      this._publish()
      return
    }
    if (this._session.state.phase !== 'RUNNING' && this._session.state.phase !== 'RESTING') {
      this._removeLaneRawTouchId(laneNo, point.id)
      this._publish()
      return
    }
    const target = Engine.selectTouchTarget(this._session, sample.time, { laneNo })
    if (!target) {
      this._removeLaneRawTouchId(laneNo, point.id)
      if (this._session.state.revision !== prevRev) this._queueSnapshot()
      this._publish()
      return
    }
    this._addContact({
      mode: 'per_lane',
      laneNo,
      point,
      sample,
      sessionId: this._session.state.id,
      target,
      generation: this._generation,
      authRound: this._authRound,
      cancelled: false,
      consumed: false
    })
  },

  onLanePadTouchMove(event) {
    if (!this._contactsById || this._contactsById.size === 0) return
    const laneNo = this._resolveValidLaneNo(event)
    if (laneNo === null) return
    const list = Array.isArray(event?.changedTouches) ? event.changedTouches : []
    if (!list.length) return

    let cancelledAny = false
    for (let i = 0; i < list.length; i++) {
      const pt = touchPoint(list[i])
      if (!pt) continue
      const contact = this._getVerifiedLaneContact(laneNo, pt.id)
      if (!contact) continue
      if (contact.authRound !== this._authRound || contact.generation !== this._generation) {
        contact.cancelled = true
        this._removeContactById(pt.id)
        cancelledAny = true
        continue
      }
      if (!sameTouch(contact.point, pt)) {
        contact.cancelled = true
        this._removeContactById(pt.id)
        cancelledAny = true
      }
    }
    if (cancelledAny) this._settleAfterContactRelease()
  },

  onLanePadTouchEnd(event) {
    if (this._seenTouches.has(event)) return
    const laneNo = this._resolveValidLaneNo(event)
    if (laneNo === null) return
    const list = Array.isArray(event?.changedTouches) ? event.changedTouches : []
    if (!list.length) return
    this._seenTouches.add(event)

    let settledUncommitted = false
    for (let i = 0; i < list.length; i++) {
      const raw = list[i]
      const pt = touchPoint(raw)
      const id = pt ? pt.id : raw?.identifier
      if (id === undefined) continue
      const contact = this._getVerifiedLaneContact(laneNo, id)
      this._removeLaneRawTouchId(laneNo, id)
      if (!contact) continue
      this._removeContactById(id)
      if (contact.authRound !== this._authRound || contact.generation !== this._generation) {
        contact.cancelled = true
        settledUncommitted = true
        continue
      }
      if (!contact.cancelled && !!pt && sameTouch(contact.point, pt)) {
        this._commitTouch(contact)
      } else {
        settledUncommitted = true
      }
    }
    if (settledUncommitted) this._settleAfterContactRelease()
  },

  onLanePadTouchCancel(event) {
    const laneNo = this._resolveValidLaneNo(event)
    if (laneNo === null) return
    const list = Array.isArray(event?.changedTouches) ? event.changedTouches : []
    if (!list.length) return

    let cancelledAny = false
    for (let i = 0; i < list.length; i++) {
      const raw = list[i]
      const id = raw?.identifier
      if (id === undefined) continue
      this._removeLaneRawTouchId(laneNo, id)
      const contact = this._getVerifiedLaneContact(laneNo, id)
      if (!contact) continue
      contact.cancelled = true
      this._removeContactById(id)
      cancelledAny = true
    }
    if (cancelledAny) this._settleAfterContactRelease()
  },

  onPrimaryTouchStart(event) {
    if (hasLaneDataset(event)) return this.onLanePadTouchStart(event)
    if (!this._hasScope()) return
    if (!this._visible || !this._session || this._seenTouches.has(event)) return
    const phase = this._session.state.phase
    if (phase !== 'RUNNING' && phase !== 'RESTING') return
    this._seenTouches.add(event)
    if (event.touches?.length !== 1) {
      if (this._getSingleContact()) this._cancelSingleContacts()
      return
    }
    if (this._getSingleContact()) return
    const point = touchPoint(event.touches[0])
    if (!point) return
    const sample = this._clock.sample()
    if (sample.fault) {
      this._handleClockFault()
      return
    }
    // P0-01.1: sync engine to press timestamp FIRST so expired attempts cannot be locked before the next tick.
    const prevRev = this._session.state.revision
    const advanceTime = Math.max(this._session.state.activeMs, sample.time)
    this._activeMs = Math.max(this._activeMs, advanceTime)
    const adv = Engine.advanceClock(
      this._session,
      { ...sample, time: advanceTime },
      { protectedAttemptKeys: this._getProtectedAttemptKeys() }
    )
    if (adv.dueCues.length) {
      const dispatched = this._drillCues.dispatchScheduledCues(adv.dueCues, sample.time)
      if (dispatched.visual.length) this._triggerVisualFlash()
    }
    if (this._session.state.phase === 'FINISHED') {
      this._onSessionFinished()
      this._persist()
      this._publish()
      return
    }
    if (this._session.state.phase !== 'RUNNING' && this._session.state.phase !== 'RESTING') {
      this._publish()
      return
    }
    const target = Engine.selectTouchTarget(this._session, sample.time, {
      touchScope: this._effectiveConfig().touchScope
    })
    if (!target) {
      if (this._session.state.revision !== prevRev) this._queueSnapshot()
      this._publish()
      return
    }
    this._addContact({
      mode: 'single',
      laneNo: null,
      point,
      sample,
      sessionId: this._session.state.id,
      target,
      generation: this._generation,
      authRound: this._authRound,
      cancelled: false,
      consumed: false
    })
  },

  onPrimaryTouchMove(event) {
    if (hasLaneDataset(event)) return this.onLanePadTouchMove(event)
    const contact = this._getSingleContact()
    if (contact && (event.touches?.length !== 1 ||
      !sameTouch(contact.point, touchPoint(event.touches[0])))) {
      this._cancelSingleContacts()
    }
  },

  onPrimaryTouchEnd(event) {
    if (hasLaneDataset(event)) return this.onLanePadTouchEnd(event)
    const contact = this._getSingleContact()
    if (!contact || this._seenTouches.has(event)) return
    this._seenTouches.add(event)
    const ended = event.changedTouches?.find(t => t.identifier === contact.point.id)
    if (!ended && event.touches?.length) {
      this._cancelSingleContacts()
      return
    }
    const shouldCommit = !contact.cancelled && !event.touches?.length &&
      event.changedTouches?.length === 1 && sameTouch(contact.point, touchPoint(ended))
    this._removeContactById(contact.point.id)
    if (shouldCommit) {
      this._commitTouch(contact)
    } else {
      this._settleAfterContactRelease()
    }
  },

  onPrimaryTouchCancel(event) {
    if (hasLaneDataset(event)) return this.onLanePadTouchCancel(event)
    this._cancelSingleContacts()
  },

  _commitTouch(contact) {
    if (!this._session || contact.consumed || contact.generation !== this._generation || contact.authRound !== this._authRound) return
    if (contact.sessionId && this._session.state.id !== contact.sessionId) return
    if (!this._hasScope()) return
    contact.consumed = true

    const nowSample = this._clock ? this._clock.sample() : contact.sample
    const nowMs = Math.max(
      this._session.state.activeMs,
      nowSample.fault ? contact.sample.time : nowSample.time
    )
    const wallNow = Number.isSafeInteger(nowSample.wall) ? nowSample.wall : contact.sample.wall
    this._activeMs = Math.max(this._activeMs, nowMs)

    const isPerLane = contact.mode === 'per_lane'
    const res = Engine.recordTouch(this._session, contact.sample, {
      nowMs,
      wallNow,
      lockedTarget: contact.target || null,
      laneNo: isPerLane ? contact.laneNo : null,
      touchScope: isPerLane ? 'all_lanes' : this._effectiveConfig().touchScope,
      protectedAttemptKeys: this._getProtectedAttemptKeys(),
      minMutableIndex: this._store?.minMutableRecordIndex || 0
    })

    // P0-01.4: ALWAYS consume due cues and persist terminal/phase transitions even if !res.ok.
    if (res.dueCues && res.dueCues.length) {
      const dispatched = this._drillCues.dispatchScheduledCues(res.dueCues, nowMs)
      if (dispatched.visual.length) this._triggerVisualFlash()
    }

    if (res.ok && res.record) {
      try { wx.vibrateShort?.({ type: 'light', fail() {} }) } catch (err) { /* Optional. */ }
      const nextAudibleEventMs = findNextAudibleEventMs(this._session.state, nowMs)
      const inCountdownZone = isInCountdownSilenceZone(this._session.state, nowMs)
      this._drillCues.announceArrival(res.record.netMs, {
        activeMs: nowMs,
        nextAudibleEventMs,
        inCountdownZone
      })
    }

    if (this._session.state.phase === 'FINISHED') {
      this._onSessionFinished()
      this._persist()
    } else if (res.ok || res.phaseChanged) {
      this._queueSnapshot()
    }

    this._publish()
    if (nowSample.fault) this._handleClockFault()
  },

  onSkipCandidate(event) {
    if (!this._hasScope()) {
      this._toast('权限待核验，请先重新校验后再跳过。')
      return
    }
    if (this._hasActiveContacts()) {
      this._toast('松开触壁键后再操作')
      return
    }
    if (!this._session || !['RUNNING', 'RESTING', 'PAUSED'].includes(this._session.state.phase)) return
    const expectedAttemptKey = event?.currentTarget?.dataset?.attemptKey || this.data.dock?.skipAttemptKey || null
    const prevRev = this._session.state.revision
    const activeMs = this._session.state.phase === 'PAUSED' ? this._session.state.frozenActiveMs : this._sampleActiveMsSafe()
    const res = Engine.skipCandidate(this._session, activeMs, Date.now(), {
      touchScope: this._effectiveConfig().touchScope,
      expectedAttemptKey
    })
    if (res.dueCues && res.dueCues.length) {
      const d = this._drillCues.dispatchScheduledCues(res.dueCues, this._session.state.activeMs)
      if (d.visual.length) this._triggerVisualFlash()
    }
    if (this._session.state.phase === 'FINISHED') {
      this._activeMs = this._session.state.activeMs
      this._onSessionFinished()
      this._persist()
      this._publish(true)
      if (!res.ok && res.reason === 'CANDIDATE_EXPIRED_OR_CHANGED') {
        this._toast('原候选已超出宽限，本场训练已结束')
      }
      return
    }
    if (!res.ok && res.reason === 'CANDIDATE_EXPIRED_OR_CHANGED') {
      if (this._session.state.revision !== prevRev || res.phaseChanged) this._queueSnapshot()
      this._publish()
      this._toast('原候选已变化，请确认后再跳过')
      return
    }
    if (res.ok || res.phaseChanged) {
      this._queueSnapshot()
      this._publish()
    }
  },

  onUndo() {
    if (!this._hasScope()) {
      this._toast('权限待核验，请先重新校验后再撤销。')
      return
    }
    if (this._hasActiveContacts()) {
      this._toast('松开触壁键后再操作')
      return
    }
    if (!this._session || !['RUNNING', 'RESTING', 'PAUSED'].includes(this._session.state.phase)) return
    const activeMs = this._session.state.phase === 'PAUSED' ? this._session.state.frozenActiveMs : this._sampleActiveMsSafe()
    const laneFilter = this._effectiveConfig().touchScope === 'all_lanes' ? null : this._session.state.focusLaneNo
    const res = Engine.undoLastRecord(this._session, activeMs, Date.now(), {
      laneNo: laneFilter,
      minMutableIndex: this._store?.minMutableRecordIndex || 0
    })
    if (res.ok) {
      this._drillCues?.stopAnnounce()
      this._closeReassignModal()
      if (res.revoked && (this._session.state.config?.lanes?.length || 1) >= 2) {
        this._toast(`已撤销 ${res.revoked.laneNo}道 ${res.revoked.slotNo}号 R${res.revoked.round}`)
      }
      if (this._session.state.phase === 'FINISHED') {
        this._activeMs = this._session.state.activeMs
        this._onSessionFinished()
        this._persist()
        this._publish(true)
      } else {
        this._queueSnapshot()
        this._publish()
      }
    } else if (res.reason === 'UNDO_BLOCKED') {
      this._toast('该队员已有后续趟次记录，暂不可撤销上一笔。')
    }
  },

  // --- Cross-Lane & Same-Lane Overtaking Reassignment (UI-8, P0-C, 17-B) ---
  _findMutableReassignRecord(recordId, minMutableRecordIndex) {
    if (!this._session || !recordId) return null
    const startIdx = Math.max(0, minMutableRecordIndex || 0)
    const records = this._session.records || []
    for (let i = startIdx; i < records.length; i++) {
      const r = records[i]
      if (r && r.id === recordId && [RECORD_STATUS.COMPLETED, RECORD_STATUS.LATE].includes(r.status)) {
        return r
      }
    }
    return null
  },

  _buildReassignModalPayload(targetRec) {
    const config = this._session.state.config
    const minMutableRecordIndex = this._store?.minMutableRecordIndex || 0
    const paceIndex = getSessionPaceIndex(this._session)
    const isMultiSet = Array.isArray(config.sets) && config.sets.length > 1
    const srcDisp = resolvePersonDisplay(
      { athleteId: targetRec.athleteId, teamId: targetRec.teamId, name: targetRec.athleteName, slotNo: targetRec.slotNo },
      person => this._canSeeName(person)
    )
    const reassignSource = {
      sampleText: Number.isSafeInteger(targetRec.sampleMs) ? formatScoreMs(targetRec.sampleMs, true) : '--:--.--',
      laneNo: targetRec.laneNo,
      slotNo: targetRec.slotNo,
      setNo: targetRec.setNo,
      round: targetRec.round,
      personLabel: srcDisp.text,
      netText: Number.isSafeInteger(targetRec.netMs) ? formatScoreMs(targetRec.netMs, true) : '--:--.--'
    }
    const previewMap = new Map()
    const reassignGroups = []
    config.lanes.forEach(cfgLane => {
      const targets = []
      cfgLane.slots.forEach(slot => {
        if (cfgLane.laneNo === targetRec.laneNo && slot.slotNo === targetRec.slotNo) return
        const preview = Engine.previewReassignTouchRecord(this._session, {
          recordId: targetRec.id,
          targetLaneNo: cfgLane.laneNo,
          targetSlotNo: slot.slotNo,
          minMutableRecordIndex,
          paceIndex
        })
        previewMap.set(`${cfgLane.laneNo}:${slot.slotNo}`, {
          ok: preview.ok,
          setNo: preview.setNo,
          round: preview.round
        })
        const disp = resolvePersonDisplay(slot, person => this._canSeeName(person))
        const previewSetNo = preview.ok ? preview.setNo : null
        const previewRound = preview.ok ? preview.round : null
        let previewTag = ''
        if (preview.ok && Number.isSafeInteger(previewRound)) {
          previewTag = (isMultiSet && Number.isSafeInteger(previewSetNo) && previewSetNo !== targetRec.setNo)
            ? `记为 第${previewSetNo}组 R${previewRound}`
            : `记为 R${previewRound}`
        }
        const recommended = Boolean(
          preview.ok &&
          Math.abs(cfgLane.laneNo - targetRec.laneNo) === 1 &&
          slot.slotNo === targetRec.slotNo
        )
        targets.push({
          key: `l${cfgLane.laneNo}-s${slot.slotNo}`,
          laneNo: cfgLane.laneNo,
          slotNo: slot.slotNo,
          displayLabel: disp.text,
          previewSetNo,
          previewRound,
          previewTag,
          disabled: !preview.ok,
          reasonText: preview.ok ? '' : formatReassignReason(preview.reason),
          recommended
        })
      })
      if (targets.length) {
        reassignGroups.push({
          laneNo: cfgLane.laneNo,
          laneLabel: cfgLane.label || `${cfgLane.laneNo}道`,
          targets
        })
      }
    })
    return { reassignSource, reassignGroups, previewMap }
  },

  onOpenReassign() {
    if (!this._hasScope()) {
      this._toast('权限待核验，请先重新校验后再修正归属。')
      return
    }
    if (this._hasActiveContacts()) {
      this._toast('松开触壁键后再操作')
      return
    }
    if (!this._session || !['RUNNING', 'RESTING', 'PAUSED'].includes(this._session.state.phase)) return
    const scope = this._effectiveConfig().touchScope || 'all_lanes'
    const focusLaneNo = this._session.state.focusLaneNo
    const minIdx = this._store?.minMutableRecordIndex || 0
    let targetRec = null
    for (let i = this._session.records.length - 1; i >= minIdx; i--) {
      const r = this._session.records[i]
      if (scope !== 'all_lanes' && r.laneNo !== focusLaneNo) continue
      if ([RECORD_STATUS.COMPLETED, RECORD_STATUS.LATE].includes(r.status)) {
        targetRec = r
        break
      }
    }
    if (!targetRec) return
    const payload = this._buildReassignModalPayload(targetRec)
    this._reassignRecordId = targetRec.id
    this._reassignPreviewMap = payload.previewMap
    this._reassignContext = {
      token: ++this._reassignToken,
      session: this._session,
      sessionId: this._session.state.id,
      recordId: targetRec.id,
      authRound: this._authRound,
      sourceLaneNo: targetRec.laneNo,
      sourceSlotNo: targetRec.slotNo
    }
    this.setData({
      reassignOpen: true,
      reassignToken: this._reassignToken,
      reassignSource: payload.reassignSource,
      reassignGroups: payload.reassignGroups
    })
  },

  onCloseReassign() {
    this._closeReassignModal()
  },

  onConfirmReassign(event) {
    if (!this._hasScope()) {
      this._closeReassignModal()
      this._toast('权限待核验，请先重新校验后再修正归属。')
      return
    }
    if (this._hasActiveContacts()) {
      this._toast('松开触壁键后再操作')
      return
    }
    const ctx = this._reassignContext
    const datasetToken = event?.currentTarget?.dataset?.token
    const tokenMatches = datasetToken !== undefined && datasetToken !== '' && Number(datasetToken) === this._reassignToken
    if (!this._session || !this._reassignRecordId || !ctx ||
      !tokenMatches ||
      ctx.token !== this._reassignToken ||
      ctx.session !== this._session ||
      ctx.sessionId !== this._session.state.id ||
      ctx.recordId !== this._reassignRecordId ||
      ctx.authRound !== this._authRound ||
      !['RUNNING', 'RESTING', 'PAUSED'].includes(this._session.state.phase)) {
      this._closeReassignModal()
      this._toast('训练已结束或状态已变化，无法修正归属。')
      return
    }
    const minMutableRecordIndex = this._store?.minMutableRecordIndex || 0
    const sourceRec = this._findMutableReassignRecord(ctx.recordId, minMutableRecordIndex)
    if (!sourceRec) {
      this._closeReassignModal()
      this._toast('训练已结束或状态已变化，无法修正归属。')
      return
    }
    const targetLaneNo = parsePositiveSafeInt(event?.currentTarget?.dataset?.lane)
    const targetSlotNo = parsePositiveSafeInt(event?.currentTarget?.dataset?.slot)
    const configLanes = this._session.state.config?.lanes || []
    const destCfgLane = targetLaneNo !== null ? configLanes[targetLaneNo - 1] : null
    if (!destCfgLane || destCfgLane.laneNo !== targetLaneNo || targetSlotNo === null ||
      targetSlotNo > destCfgLane.swimmerCount ||
      (targetLaneNo === sourceRec.laneNo && targetSlotNo === sourceRec.slotNo)) {
      this._toast('目标泳道或号位无效，无法修正归属。')
      return
    }
    const cached = this._reassignPreviewMap?.get(`${targetLaneNo}:${targetSlotNo}`)
    const freshPreview = Engine.previewReassignTouchRecord(this._session, {
      recordId: ctx.recordId,
      targetLaneNo,
      targetSlotNo,
      minMutableRecordIndex
    })
    if (!freshPreview.ok && freshPreview.reason === 'SESSION_FINISHED') {
      this._closeReassignModal()
      this._toast('训练已结束，无法修正归属。')
      return
    }
    if (!freshPreview.ok || !cached || !cached.ok ||
      cached.setNo !== freshPreview.setNo || cached.round !== freshPreview.round) {
      const refreshed = this._buildReassignModalPayload(sourceRec)
      this._reassignPreviewMap = refreshed.previewMap
      ctx.token = ++this._reassignToken
      this.setData({
        reassignToken: this._reassignToken,
        reassignSource: refreshed.reassignSource,
        reassignGroups: refreshed.reassignGroups
      })
      const drifted = Boolean(
        (cached && cached.ok) ||
        (cached && freshPreview.ok && (cached.setNo !== freshPreview.setNo || cached.round !== freshPreview.round))
      )
      this._toast(drifted ? '目标趟次已变化，请重新确认' : formatReassignReason(freshPreview.reason))
      return
    }
    const activeMs = this._session.state.phase === 'PAUSED' ? this._session.state.frozenActiveMs : this._sampleActiveMsSafe()
    if (!['RUNNING', 'RESTING', 'PAUSED'].includes(this._session.state.phase)) {
      this._closeReassignModal()
      this._toast('训练已结束，无法修正归属。')
      return
    }
    const res = Engine.reassignTouchRecord(this._session, {
      recordId: ctx.recordId,
      targetLaneNo,
      targetSlotNo,
      activeMs,
      wallNow: Date.now(),
      minMutableIndex: minMutableRecordIndex
    })
    if (!res.ok) {
      if (res.reason === 'SESSION_FINISHED') {
        this._closeReassignModal()
        this._toast('训练已结束，无法修正归属。')
        return
      }
      this._toast(formatReassignReason(res.reason))
      return
    }
    this._closeReassignModal()
    if (this._session.state.phase === 'FINISHED') {
      this._activeMs = this._session.state.activeMs
      this._onSessionFinished()
      this._persist()
      this._publish(true)
    } else {
      const actual = res.record
      if (actual) {
        const fromLaneNo = res.revoked?.laneNo ?? sourceRec.laneNo
        const fromSlotNo = res.revoked?.slotNo ?? sourceRec.slotNo
        const isMultiSet = (this._session.state.config?.sets?.length || 1) > 1
        const setPrefix = isMultiSet ? `第${actual.setNo}组 ` : ''
        const netText = Number.isSafeInteger(actual.netMs) ? formatScoreMs(actual.netMs, true) : '--:--.--'
        this._showReassignFeedback(
          `已修正：${fromLaneNo}道 ${fromSlotNo}号 → ${actual.laneNo}道 ${actual.slotNo}号（${setPrefix}R${actual.round} ${netText}）`
        )
      }
      this._queueSnapshot()
      this._publish()
    }
  },

  // --- Optional Club Roster Picker (P1-04 independent request token) ---
  onOpenRoster(event) {
    if (this._rejectIfHandoffSyncing()) return
    if (!this._hasScope() || this._session) return
    const slotNo = Number(event?.currentTarget?.dataset?.slot) || 1
    const teams = this._auth.teams || []
    if (!teams.length) return this._toast('暂无获授权的在用队伍。')
    const idx = Math.max(0, teams.findIndex(t => t.id === this._lastTeamId))
    this._rosterRequest++
    this._rosterActiveToken = null
    this._rosterRows = []
    this._rosterPage = emptyRosterPage()
    const rosterPatch = {
      rosterOpen: true,
      rosterTargetLane: this._activeLaneNo,
      rosterTargetSlot: slotNo,
      teamOptions: teams.map(t => t.name),
      rosterTeamIndex: idx,
      rosterTeamId: teams[idx].id,
      rosterQuery: '',
      rosterRows: [],
      rosterBusy: false,
      rosterMore: false,
      matching: false,
      rosterNote: ''
    }
    if (this._hasV2InfoOpen()) {
      Object.assign(rosterPatch, { v2InfoVisible: false, v2InfoKey: '', v2InfoTitle: '', v2InfoLines: [] })
    }
    if (this.data.v2ActionMenu) rosterPatch.v2ActionMenu = ''
    this.setData(rosterPatch)
    return this._loadRoster()
  },

  onCloseRoster() {
    this._rosterRequest++
    this._rosterActiveToken = null
    this._matchRun = null
    this.setData({ rosterOpen: false, rosterRows: [], rosterBusy: false, matching: false, rosterNote: '' })
  },

  onClearLaneRoster() {
    if (this._rejectIfHandoffSyncing()) return
    if (!this._hasScope() || this._session) return
    this._updateConfig(Config.clearLaneRoster(this._config, this._activeLaneNo))
    this._savePreferences()
    this._publish()
  },

  onRosterTeam(event) {
    if (!this._hasScope() || this._matchRun) return
    const idx = Number(event?.detail?.value)
    const teamId = this._auth.teams?.[idx]?.id
    if (!teamId) return
    this._lastTeamId = teamId
    this._savePreferences()
    this._rosterRequest++
    this._rosterActiveToken = null
    this._rosterRows = []
    this._rosterPage = emptyRosterPage()
    this.setData({
      rosterTeamIndex: idx,
      rosterTeamId: teamId,
      rosterQuery: '',
      rosterRows: [],
      rosterBusy: false,
      rosterMore: false,
      rosterNote: ''
    })
    return this._loadRoster()
  },

  onRosterInput(event) {
    if (!this._matchRun) {
      this._rosterRequest++
      this._rosterActiveToken = null
      this._rosterRows = []
      this._rosterPage = emptyRosterPage()
      this.setData({
        rosterQuery: event?.detail?.value || '',
        rosterRows: [],
        rosterBusy: false,
        rosterMore: false,
        rosterNote: ''
      })
    }
  },

  onSearchRoster() {
    if (this._matchRun) return
    this._rosterRequest++
    this._rosterActiveToken = null
    this._rosterRows = []
    this._rosterPage = emptyRosterPage()
    this.setData({ rosterRows: [], rosterBusy: false, rosterMore: false, rosterNote: '' })
    return this._loadRoster()
  },

  onMoreRoster() {
    if (this.data.rosterMore && !this._rosterActiveToken) return this._loadRoster()
  },

  async _loadRoster() {
    const auth = this._auth
    const teamId = this.data.rosterTeamId
    if (!this._hasScope() || !this.data.rosterOpen || !teamId) return
    const epoch = this._epoch
    const req = ++this._rosterRequest
    const token = { req }
    this._rosterActiveToken = token
    const current = () => this._hasScope() && this._epoch === epoch && this._rosterRequest === req &&
      this._rosterActiveToken === token && this.data.rosterOpen &&
      this.data.rosterTeamId === teamId && sameIdentity(this._auth, auth)
    this.setData({ rosterBusy: true, rosterNote: '' })
    try {
      const next = await readRoster({ auth, teamId, keyword: String(this.data.rosterQuery || '').trim() }, this._rosterPage, current)
      if (!current() || !next) return
      this._rosterPage = next
      this._rosterRows = this._rosterRows.concat(next.rows)
      const used = new Set()
      this._config.lanes.forEach(l => l.slots.forEach(s => { if (s.athleteId) used.add(s.athleteId) }))
      const rows = this._rosterRows.map(r => ({
        id: r.id,
        name: r.name,
        number: r.swimmerNo || '',
        used: used.has(r.id)
      }))
      this.setData({ rosterRows: rows, rosterMore: next.hasMore, rosterNote: rows.length ? '' : '未找到运动员。' })
    } catch (err) {
      if (!current()) return
      // P0-B: immediately wipe page-1 names & modal and trigger re-auth on any readRoster auth/identity/club error.
      if (isRosterAuthError(err)) {
        this._handleRosterAuthChanged()
        this._verifyAuthorization()
        return
      }
      this._rosterRows = []
      this._rosterPage = emptyRosterPage()
      this.setData({ rosterRows: [], rosterMore: false, rosterNote: err.message || '名单读取失败。' })
    } finally {
      if (this._rosterActiveToken === token) {
        this._rosterActiveToken = null
        if (!this._unloading) this.setData({ rosterBusy: false })
      }
    }
  },

  async onChooseSwimmerForSlot(event) {
    if (!this._hasScope() || !this.data.rosterOpen || this._matchRun) return
    const id = event?.currentTarget?.dataset?.id
    const candidate = this._rosterRows.find(r => r.id === id)
    if (!candidate) return
    const auth = this._auth
    const epoch = this._epoch
    const round = this._authRound
    const match = {}
    this._matchRun = match
    const current = () => this._hasScope() && this._epoch === epoch && this._authRound === round &&
      this._matchRun === match && sameIdentity(this._auth, auth)
    this.setData({ matching: true, rosterNote: '' })
    try {
      const verified = await verifyAthlete(auth, candidate, current)
      if (!current() || !verified) return
      const assigned = Config.assignSwimmerToSlot(
        this._config,
        this.data.rosterTargetLane,
        this.data.rosterTargetSlot,
        verified
      )
      if (!assigned.ok) {
        this.setData({ rosterNote: assigned.message || '该运动员已分配。' })
        return
      }
      this._updateConfig(assigned.config)
      const bindVersion = this._getSlotBindVersion(this.data.rosterTargetLane, this.data.rosterTargetSlot)
      this._verifiedAthletes.set(verified.id, { teamId: verified.teamId, name: verified.name, authRound: round, bindVersion })
      this._revokedAthleteIds.delete(verified.id)
      this._savePreferences()
      this.onCloseRoster()
      this._publish()
    } catch (err) {
      if (!current()) return
      if (err?.code === 'ROSTER_AUTH_CHANGED') {
        this._handleRosterAuthChanged()
        return
      }
      this.setData({ rosterNote: err.message || '运动员核验失败。' })
    } finally {
      if (this._matchRun === match) {
        this._matchRun = null
        if (!this._unloading) this.setData({ matching: false })
      }
    }
  },

  // --- History ---
  onOpenHistory() {
    if (this._rejectIfHandoffSyncing()) return
    if (!this._hasScope() || !this._store) return
    const list = this._store.listHistory().map(item => ({
      id: item.id,
      when: chinaTimestamp(item.startedAtWall),
      meta: `${item.laneCount}道 · ${item.setCount}组 · ${item.recordCount}条`
    }))
    this._historySession = null
    this._historyVerifyToken++
    this._historyVerifiedAthletes = new Map()
    this._historyRevokedAthleteIds = new Set()
    const historyPatch = { historyOpen: true, historyList: list, historyDetail: null, historyDetailTitle: '' }
    if (this._hasV2InfoOpen()) {
      Object.assign(historyPatch, { v2InfoVisible: false, v2InfoKey: '', v2InfoTitle: '', v2InfoLines: [] })
    }
    if (this.data.v2ActionMenu) historyPatch.v2ActionMenu = ''
    this.setData(historyPatch)
  },

  async onReadHistory(event) {
    if (!this._hasScope() || !this._store || !this.data.historyOpen) return
    const id = event?.currentTarget?.dataset?.id
    const found = this._store.readHistory(id)
    if (!found) return this._toast('该条历史记录读取失败。')
    this._historySession = found
    const histToken = ++this._historyVerifyToken
    this._historyVerifiedAthletes = new Map()
    this._historyRevokedAthleteIds = new Set()
    this.setData({
      historyDetailTitle: `${chinaTimestamp(found.state.startedAtWall)} · ${found.state.config.lanes.length}道 ${found.state.config.sets.length}组`,
      historyDetail: { count: found.records.length }
    })
    await this._verifySessionAthletes(found, { scope: 'history', histToken })
  },

  onDeleteHistory(event) {
    if (!this._hasScope() || !this._store) return
    const id = event?.currentTarget?.dataset?.id
    if (!id) return
    const removed = this._store.removeHistory(id, this._auth)
    if (!removed) {
      const err = this._store.lastError
      if (err?.error === 'capacity') return this._toast('本机空间不足，索引更新未完成，请重试删除。')
      if (err?.error === 'protected' || err?.error === 'review') return this._toast('快照保护态下暂不可删除历史。')
      return this._toast('当前记录仍在使用，暂不可删除。')
    }
    if (this._historySession?.state?.id === id) {
      this._historySession = null
      this._historyVerifyToken++
      this._historyVerifiedAthletes = new Map()
      this._historyRevokedAthleteIds = new Set()
    }
    this.onOpenHistory()
  },

  onCloseHistory() {
    this._historySession = null
    this._historyVerifyToken++
    this._historyVerifiedAthletes = new Map()
    this._historyRevokedAthleteIds = new Set()
    this.setData({ historyOpen: false, historyList: [], historyDetail: null, historyDetailTitle: '' })
  },

  // --- Export (pre-export re-authorization & athlete verification & session-change guard) ---
  onShareCsv() {
    return this._export(true)
  },

  onCopySummary() {
    return this._export(false)
  },

  async _export(asFile) {
    if (this._rejectIfHandoffSyncing()) return
    if (!this._hasScope() || this._exportRun) return
    const targetSession = this._historySession || this._session
    if (!targetSession) return
    const isHistoryExport = !!this._historySession && targetSession === this._historySession && targetSession !== this._session
    const histToken = isHistoryExport ? this._historyVerifyToken : 0
    const epoch = this._epoch
    const auth = this._auth
    const exportOwner = this._owner ? { account: this._owner.account, scope: this._owner.scope } : null
    const run = {}
    this._exportRun = run
    const preCurrent = () => this._hasScope() && this._epoch === epoch && this._exportRun === run &&
      sameIdentity(this._auth, auth) && sameTeamList(this._auth, auth) &&
      sameOwner(this._auth, targetSession.state?.owner) &&
      (this._historySession || this._session) === targetSession &&
      (!isHistoryExport || (this.data.historyOpen && this._historyVerifyToken === histToken))
    this.setData({ exporting: true })
    let shouldRecoverIdleDisplay = false
    let verifiedAuthRound = 0
    try {
      const verified = await this._verifyAuthorization({ skipAutoVerify: true })
      const authStillMatches = this._exportRun === run &&
        this._epoch === epoch &&
        verified?.status === 'allowed' &&
        sameOwner(this._auth, exportOwner) &&
        sameIdentity(auth, verified) &&
        sameTeamList(auth, verified)
      if (authStillMatches) {
        verifiedAuthRound = this._authRound
        shouldRecoverIdleDisplay = Boolean(isHistoryExport && !this._session && this._hasScope() && this._hasBoundIdleSlots())
      }
      if (!preCurrent() || !sameIdentity(auth, verified) || !sameTeamList(auth, verified)) return
      const verifyRes = await this._verifySessionAthletes(targetSession, {
        throwOnAuthChanged: true,
        scope: isHistoryExport ? 'history' : 'session',
        histToken
      })
      if (!verifyRes?.ok || !preCurrent() || this._authRound !== verifiedAuthRound) return
      const revealedAthletes = []
      const output = exportDrillReport(targetSession, person => {
        const ok = this._canSeeNameForTarget(person, targetSession)
        if (ok && person?.athleteId) revealedAthletes.push({ athleteId: person.athleteId, teamId: person.teamId })
        return ok
      })
      const postCurrent = () => preCurrent() &&
        this._authRound === verifiedAuthRound &&
        revealedAthletes.every(p => this._canSeeNameForTarget(p, targetSession))
      if (!postCurrent()) return
      if (asFile) {
        await shareDrillCsv(wx, output.csv, postCurrent)
      } else {
        const copied = await copyDrillSummary(wx, output.text, postCurrent)
        if (copied && postCurrent()) this._toast('已复制训练摘要。')
      }
    } catch (err) {
      if (err?.code === 'ROSTER_AUTH_CHANGED') return
      if (preCurrent() && !/cancel/i.test(err?.errMsg || '')) {
        this._toast(asFile ? 'CSV 分享失败，可改用复制摘要。' : '复制训练摘要失败。')
      }
    } finally {
      if (this._exportRun === run) {
        // P2-05: invoke history-export IDLE display recovery strictly inside this._exportRun === run and before clearing _exportRun.
        if (shouldRecoverIdleDisplay &&
          this._visible === true &&
          !this._unloading &&
          this._epoch === epoch &&
          verifiedAuthRound > 0 &&
          verifiedAuthRound === this._authRound &&
          this._session === null &&
          this._auth?.status === 'allowed' &&
          sameOwner(this._auth, exportOwner) &&
          this._hasScope() &&
          this._hasBoundIdleSlots()) {
          const recoverAuth = this._auth
          try {
            Promise.resolve(this._sanitizeAndReverifyBoundSlots(recoverAuth, { displayRecoveryOnly: true })).catch(() => {})
          } catch (recoverErr) { /* Non-fatal recovery trigger. */ }
        }
        this._exportRun = null
        if (!this._unloading) this.setData({ exporting: false })
      }
    }
  },

  onBack() {
    if (this._unloaded) return
    if (isEmbeddedDrill(this)) {
      if (!this._visible || this._unloading || this._hostDetached || this._leavingAssistant || this._hostIsLocked?.()) return
      const leaveGen = ++this._leaveGen
      const epoch = this._epoch
      this._approvedHostBack = null
      this._guardActiveLeave('back', () => {
        if (!this._visible || this._unloaded || this._hostDetached || this._leaveGen !== leaveGen ||
          this._epoch !== epoch || !isEmbeddedDrill(this) || this._hostIsLocked?.()) return
        if (this._hasV2InfoOpen()) this.onCloseV2Info()
        if (this.data.v2ActionMenu) this.onCloseV2ActionMenu()
        this._approvedHostBack = {
          leaveGen, epoch, authRound: this._authRound,
          sessionId: this._session?.state?.id, revision: this._session?.state?.revision
        }
        this.triggerEvent?.('hostback', { hostGen: this._hostGen, instanceId: this._drillInstanceId, leaveGen })
      })
      return
    }
    const leaveGen = (this._leaveGen || 0) + 1
    this._leaveGen = leaveGen
    this._guardActiveLeave('back', () => {
      if (this._unloaded || this._leaveGen !== leaveGen) return
      const hadUnverifiedRelay = Boolean(
        this._relayedAuthActive ||
        (Number.isFinite(this._handoffAuthExpiresAt) && this._handoffAuthExpiresAt > 0)
      )
      const leaveEpoch = ++this._epoch
      this._leavingAssistant = true
      this._authorization = null
      this._authorizationMeta = null
      this._clearHandoffExpiryTimer()
      this._handoffAuthExpiresAt = 0
      this._relayedAuthActive = false
      this._handoffSessionGeneration = 0
      clearModeHandoff()
      if (hadUnverifiedRelay) {
        this._auth = null
        this._handoffPreview = false
        this._closeModalsSilently()
        this._publish(true)
      }
      let recovered = false
      const recoverFailedNavigation = () => {
        if (this._unloaded || this._leaveGen !== leaveGen) return
        if (recovered) return
        recovered = true
        if (this._epoch !== leaveEpoch) return
        this._leavingAssistant = false
        if (!this._unloading && this._visible) {
          this._publish(true)
          this._toast('请再按一次返回首页。')
          if (hadUnverifiedRelay || !this._hasScope()) {
            this._verifyAuthorization()
          }
        }
      }
      const tryRedirectHome = () => {
        if (this._unloaded || this._leaveGen !== leaveGen) return
        if (typeof wx.redirectTo === 'function') {
          let redirectFailed = false
          const onRedirectFail = () => {
            if (this._unloaded || this._leaveGen !== leaveGen) return
            if (redirectFailed) return
            redirectFailed = true
            recoverFailedNavigation()
          }
          try {
            wx.redirectTo({
              url: '/pages/index/index',
              success: () => {
                if (this._unloaded || this._leaveGen !== leaveGen) return
              },
              fail: onRedirectFail
            })
          } catch (err) {
            onRedirectFail()
          }
          return
        }
        recoverFailedNavigation()
      }
      let fallbackStarted = false
      const fallbackHome = () => {
        if (this._unloaded || this._leaveGen !== leaveGen) return
        if (fallbackStarted) return
        fallbackStarted = true
        if (typeof wx.reLaunch === 'function') {
          let reLaunchFailed = false
          const onReLaunchFail = () => {
            if (this._unloaded || this._leaveGen !== leaveGen) return
            if (reLaunchFailed) return
            reLaunchFailed = true
            tryRedirectHome()
          }
          try {
            wx.reLaunch({
              url: '/pages/index/index',
              success: () => {
                if (this._unloaded || this._leaveGen !== leaveGen) return
              },
              fail: onReLaunchFail
            })
          } catch (err) {
            onReLaunchFail()
          }
          return
        }
        tryRedirectHome()
      }
      if (typeof wx.navigateBack === 'function') {
        try {
          wx.navigateBack({
            delta: 1,
            success: () => {
              if (this._unloaded || this._leaveGen !== leaveGen) return
            },
            fail: () => {
              if (this._unloaded || this._leaveGen !== leaveGen) return
              fallbackHome()
            }
          })
        } catch (err) {
          fallbackHome()
        }
        return
      }
      fallbackHome()
    })
  },

  _toast(title) {
    try { wx.showToast?.({ title, icon: 'none' }) } catch (err) { /* Optional. */ }
  }
}

Object.defineProperty(drillPage, '_v2Helpers', {
  value: Object.freeze({
    buildDrillV2Formula,
    buildDrillV2Summaries,
    buildDrillV3PlanEstimate,
    formatV3CompactPeriodMs,
    buildDrillV3FormulaLeft,
    getDrillV2Tip,
    isDrillV2CustomDistance
  }),
  enumerable: false,
  configurable: false,
  writable: false
})

registerDualModeDrill(drillPage)
module.exports = drillPage
