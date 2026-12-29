const {
  resolveLaneSetSpec,
  MIN_PERIOD_MS,
  MAX_PERIOD_MS,
  STAGGER_PRESETS_MS,
  PERIOD_PRESETS_MS,
  DISTANCE_PRESETS,
  REST_PRESETS,
  COUNTDOWN_OPTIONS_SEC,
  GRACE_OPTIONS_MS
} = require('../../core/drill-config')
const {
  formatDurationMs,
  formatScoreMs,
  formatTenthsMs,
  formatPeriodPrecise,
  formatPeriodShort,
  chinaTimestamp,
  chinaHourMinute
} = require('../../core/send-off')
const {
  RECORD_STATUS,
  getPerformanceStatus,
  getPerformanceOvertimeMs,
  getScheduleLagMs,
  evaluatePoolCandidates,
  computeSwimmerSetStats,
  computeOverviewStats
} = require('../../core/drill-records')

const DISCLAIMER = '训练辅助记录，不计入正式成绩与 PB'

const CUE_MODE_LABELS = Object.freeze({
  countdown_all: '每批3-2-1+长哨',
  countdown_first_wave: '首波3-2-1/其余单哨',
  whistle_only: '仅长哨',
  silent: '静音仅光效'
})

const STATUS_LABELS = Object.freeze({
  COMPLETED: '完成',
  LATE: '超时完成',
  MISSED: '缺趟',
  SKIPPED: '跳过',
  UNRECORDED: '未记录',
  REVOKED: '已撤销'
})

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function isJsonPrimitive(value) {
  return value === null || typeof value === 'boolean' || typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value))
}

function isDensePrimitiveArray(arr) {
  if (!Array.isArray(arr) || arr.length === 0) return false
  for (let i = 0; i < arr.length; i++) {
    if (!Object.prototype.hasOwnProperty.call(arr, i) || !isJsonPrimitive(arr[i])) return false
  }
  return true
}

function utf8ByteLength(str) {
  if (typeof str !== 'string') return 0
  let bytes = 0
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i)
    if (c < 0x80) {
      bytes += 1
    } else if (c < 0x800) {
      bytes += 2
    } else if (c >= 0xd800 && c <= 0xdbff && i + 1 < str.length) {
      const c2 = str.charCodeAt(i + 1)
      if (c2 >= 0xdc00 && c2 <= 0xdfff) {
        bytes += 4
        i++
      } else {
        bytes += 3
      }
    } else {
      bytes += 3
    }
  }
  return bytes
}

function sanitizeSetDataValue(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null
  }
  if (Array.isArray(value)) {
    let dirty = false
    for (let i = 0; i < value.length; i++) {
      if (!Object.prototype.hasOwnProperty.call(value, i)) {
        dirty = true
        break
      }
      const el = value[i]
      if (el === undefined || (typeof el === 'number' && !Number.isFinite(el)) || (el !== null && typeof el === 'object')) {
        dirty = true
        break
      }
    }
    if (!dirty) return value
    const out = new Array(value.length)
    let changed = false
    for (let i = 0; i < value.length; i++) {
      if (!Object.prototype.hasOwnProperty.call(value, i)) {
        out[i] = null
        changed = true
      } else {
        const el = value[i]
        const clean = el === undefined ? null : sanitizeSetDataValue(el)
        out[i] = clean
        if (clean !== el) changed = true
      }
    }
    return changed ? out : value
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value)
    let out = null
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]
      const v = value[k]
      if (v === undefined) {
        if (!out) {
          out = {}
          for (let j = 0; j < i; j++) out[keys[j]] = value[keys[j]]
        }
        continue
      }
      const clean = sanitizeSetDataValue(v)
      if (out) {
        out[k] = clean
      } else if (clean !== v) {
        out = {}
        for (let j = 0; j < i; j++) out[keys[j]] = value[keys[j]]
        out[k] = clean
      }
    }
    return out || value
  }
  return value
}

function normalizeScalar(value) {
  if (typeof value === 'number' && !Number.isFinite(value)) return null
  return value
}

function normalizeArraySlot(arr, index) {
  if (!Object.prototype.hasOwnProperty.call(arr, index)) return null
  const value = arr[index]
  if (value === undefined) return null
  return normalizeScalar(value)
}

function diffViewModel(prev, next, path = '', patch = {}) {
  if (prev === next) return patch
  if (Array.isArray(prev) && Array.isArray(next)) {
    if (prev.length !== next.length) {
      if (path) patch[path] = sanitizeSetDataValue(next)
      return patch
    }
    if (path && isDensePrimitiveArray(prev) && isDensePrimitiveArray(next)) {
      let diffCount = 0
      let elemCost = 0
      for (let i = 0; i < next.length; i++) {
        if (prev[i] !== next[i]) {
          diffCount++
          elemCost += utf8ByteLength(JSON.stringify(`${path}[${i}]`)) + 2 + utf8ByteLength(JSON.stringify(next[i]))
        }
      }
      if (diffCount === 0) return patch
      const wholeCost = utf8ByteLength(JSON.stringify(path)) + 2 + utf8ByteLength(JSON.stringify(next))
      if (wholeCost < elemCost) {
        patch[path] = next
        return patch
      }
    }
    for (let i = 0; i < next.length; i++) {
      const prevEl = normalizeArraySlot(prev, i)
      const nextEl = normalizeArraySlot(next, i)
      if (prevEl === nextEl) continue
      diffViewModel(prevEl, nextEl, `${path}[${i}]`, patch)
    }
    return patch
  }
  if (isPlainObject(prev) && isPlainObject(next)) {
    const prevKeys = Object.keys(prev)
    const nextKeys = Object.keys(next)
    for (let i = 0; i < prevKeys.length; i++) {
      const k = prevKeys[i]
      const prevVal = prev[k]
      if (prevVal === undefined) continue
      if (!Object.prototype.hasOwnProperty.call(next, k) || next[k] === undefined) {
        if (path) {
          patch[path] = sanitizeSetDataValue(next)
          return patch
        }
        if (normalizeScalar(prevVal) !== null) {
          patch[k] = null
        }
      }
    }
    for (let i = 0; i < nextKeys.length; i++) {
      const k = nextKeys[i]
      const nextVal = next[k]
      if (nextVal === undefined) continue
      const childPath = path ? `${path}.${k}` : k
      const hadPrev = Object.prototype.hasOwnProperty.call(prev, k) && prev[k] !== undefined
      if (!hadPrev) {
        patch[childPath] = sanitizeSetDataValue(nextVal)
      } else {
        diffViewModel(prev[k], nextVal, childPath, patch)
      }
    }
    return patch
  }
  if (next === undefined) return patch
  const safeNext = sanitizeSetDataValue(next)
  const safePrev = normalizeScalar(prev)
  if (safePrev === safeNext) return patch
  if (path) patch[path] = safeNext
  return patch
}

// P0-05.1 & UI-4: redact unverified bound athletes to slot label (e.g. "1号") in UI, or explicit unverifiedText for exports.
function resolvePersonDisplay(slotOrRec, maySeeName, { unverifiedText = null } = {}) {
  const slotNo = Number.isSafeInteger(slotOrRec?.slotNo) ? slotOrRec.slotNo : 1
  const fallback = slotNo + '号'
  const athleteId = typeof slotOrRec?.athleteId === 'string' ? slotOrRec.athleteId.trim() : ''
  const teamId = typeof slotOrRec?.teamId === 'string' ? slotOrRec.teamId.trim() : ''
  const rawName = typeof slotOrRec?.name === 'string'
    ? slotOrRec.name.trim()
    : (typeof slotOrRec?.athleteName === 'string' ? slotOrRec.athleteName.trim() : '')

  if (athleteId) {
    if (!teamId) {
      return { text: fallback, boundName: '', showSlotBadge: false }
    }
    const allowed = typeof maySeeName === 'function' && maySeeName({ athleteId, teamId })
    if (!allowed) {
      if (unverifiedText) {
        return { text: unverifiedText, boundName: '', showSlotBadge: true }
      }
      return { text: fallback, boundName: '', showSlotBadge: false }
    }
    if (rawName && rawName !== fallback) {
      return { text: rawName, boundName: rawName, showSlotBadge: true }
    }
    return { text: fallback, boundName: '', showSlotBadge: false }
  }
  return { text: rawName || fallback, boundName: '', showSlotBadge: false }
}

function formatOvertimeCentis(overtimeMs) {
  if (!Number.isFinite(overtimeMs) || overtimeMs <= 0) return ''
  return '+' + formatScoreMs(overtimeMs, true)
}

function formatScheduleLagText(lagMs) {
  if (!Number.isFinite(lagMs) || lagMs <= 0) return ''
  const centis = Math.round(lagMs / 10)
  if (centis < 6000) {
    return `滞后 ${(centis / 100).toFixed(2)}s`
  }
  return `滞后 ${formatScoreMs(lagMs, true)}`
}

function formatLiveOvertimeMs(overtimeMs) {
  const safe = Number.isFinite(overtimeMs) ? Math.max(0, Math.trunc(overtimeMs)) : 0
  const centis = Math.floor(safe / 10)
  const totalSec = Math.floor(centis / 100)
  const cs = String(centis % 100).padStart(2, '0')
  if (totalSec < 60) {
    return `${String(totalSec).padStart(2, '0')}.${cs}s`
  }
  const hours = Math.floor(totalSec / 3600)
  const minutes = Math.floor(totalSec / 60) % 60
  const seconds = totalSec % 60
  if (totalSec >= 3600) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.${cs}`
  }
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.${cs}`
}

function createSanitizedPreviewConfig(config) {
  const srcLanes = Array.isArray(config?.lanes) ? config.lanes : []
  return {
    ...config,
    lanes: srcLanes.map(lane => ({
      ...lane,
      slots: (Array.isArray(lane?.slots) ? lane.slots : []).map(s => ({
        slotNo: s.slotNo,
        athleteId: '',
        teamId: '',
        name: s.slotNo + '号'
      }))
    }))
  }
}

function buildRestLabel(restMs) {
  if (restMs === null) return '手动继续'
  if (restMs === 0) return '无休整'
  return Math.round(restMs / 1000) + 's'
}

function buildGraceLabel(graceMs) {
  if (graceMs === null) return '不限宽限(串趟)'
  return Math.round(graceMs / 1000) + 's'
}

function buildClockGraceLabel(graceMs) {
  if (graceMs === null) return '不限宽限'
  return '宽限 ' + Math.round(graceMs / 1000) + 's'
}

function resolveEffectivePadLayout(config, padLayout) {
  const laneCount = Array.isArray(config?.lanes) ? config.lanes.length : 1
  const touchScope = config?.touchScope || 'all_lanes'
  if (laneCount < 2 || touchScope !== 'all_lanes') return 'single'
  return padLayout === 'single' ? 'single' : 'per_lane'
}

function resolveTouchMode(config, padLayout) {
  const touchScope = config?.touchScope || 'all_lanes'
  if (touchScope === 'focus_lane') return 'focus_lane'
  return resolveEffectivePadLayout(config, padLayout) === 'per_lane' ? 'per_lane' : 'single_all'
}

function buildAdvancedSummary(config, padLayout = null) {
  const prepText = config.countdownSec === 0 ? '无准备' : `准备${config.countdownSec}s`
  const cueShort = config.staggerCueMode === 'countdown_all'
    ? '发令全哨'
    : config.staggerCueMode === 'countdown_first_wave'
      ? '首波倒数'
      : config.staggerCueMode === 'whistle_only'
        ? '仅长哨'
        : '静音'
  const announceText = config.announceScore ? '报时开' : '报时关'
  const graceText = config.graceMs === null ? '无限宽限' : `宽限${Math.round(config.graceMs / 1000)}s`
  const touchMode = resolveTouchMode(config, padLayout)
  const scopeText = touchMode === 'per_lane'
    ? '按道独立'
    : (touchMode === 'single_all' ? '全池跟拍' : '锁单道')
  return `${prepText} · ${cueShort} · ${announceText} · ${graceText} · ${scopeText}`
}

function buildIdleConfigModel(config, activeLaneNo, activeSetIndex, maySeeName, padLayout = null) {
  const lane = config.lanes[activeLaneNo - 1] || config.lanes[0]
  const setItem = config.sets[activeSetIndex] || config.sets[0]
  const laneSpec = resolveLaneSetSpec(config, setItem.setNo - 1, lane.laneNo)
  const isCustomDistance = setItem.distanceMeters !== null && !DISTANCE_PRESETS.includes(setItem.distanceMeters)
  const touchScope = config.touchScope || 'all_lanes'
  const effectivePadLayout = resolveEffectivePadLayout(config, padLayout)
  const touchMode = resolveTouchMode(config, effectivePadLayout)
  const touchScopeLabel = touchMode === 'per_lane'
    ? '按道独立触壁'
    : (touchMode === 'single_all' ? '全池智能跟拍' : '锁定焦点道')

  const laneOverrideItems = config.lanes.map(l => {
    const ov = setItem.laneOverrides && setItem.laneOverrides[String(l.laneNo)]
    const hasOverride = !!(ov && Object.prototype.hasOwnProperty.call(ov, 'periodMs'))
    const effPeriod = hasOverride ? ov.periodMs : setItem.periodMs
    return {
      laneNo: l.laneNo,
      label: l.label || (l.laneNo + '道'),
      hasOverride,
      periodMs: effPeriod,
      periodText: hasOverride ? formatPeriodPrecise(effPeriod) : '沿用默认'
    }
  })

  return {
    laneCount: config.lanes.length,
    activeLaneNo: lane.laneNo,
    canAddLane: config.lanes.length < 4,
    canRemoveLane: config.lanes.length > 1,
    showLaneOverrides: config.lanes.length >= 2,
    showRestRow: config.sets.length > 1,
    laneOverrideItems,
    lanes: config.lanes.map(l => {
      const ov = setItem.laneOverrides && setItem.laneOverrides[String(l.laneNo)]
      const effPeriod = ov && ov.periodMs !== undefined ? ov.periodMs : setItem.periodMs
      const effReps = ov && ov.repetitions !== undefined ? ov.repetitions : setItem.repetitions
      return {
        laneNo: l.laneNo,
        label: l.label,
        selected: l.laneNo === lane.laneNo,
        swimmerCount: l.swimmerCount,
        staggerLabel: l.swimmerCount <= 1 ? '单人(无错峰)' : (Math.round(l.staggerMs / 1000) + 's'),
        specBadge: formatPeriodShort(effPeriod) + '×' + (effReps === null ? '∞' : effReps),
        hasOverride: !!ov
      }
    }),
    activeLane: {
      laneNo: lane.laneNo,
      label: lane.label,
      swimmerCount: lane.swimmerCount,
      staggerMs: lane.staggerMs,
      staggerText: lane.staggerMs === 0 ? '同时 (0s)' : (Math.round(lane.staggerMs / 1000) + 's'),
      staggerIgnored: lane.swimmerCount <= 1,
      periodMs: laneSpec.periodMs,
      periodText: formatPeriodShort(laneSpec.periodMs),
      periodPreciseText: formatPeriodPrecise(laneSpec.periodMs),
      repetitions: laneSpec.repetitions,
      hasOverride: !!(setItem.laneOverrides && setItem.laneOverrides[String(lane.laneNo)]),
      slots: lane.slots.map(s => {
        const disp = resolvePersonDisplay(s, maySeeName)
        return {
          slotNo: s.slotNo,
          name: disp.text,
          displayLabel: disp.text,
          showBadge: disp.showSlotBadge,
          bound: !!s.athleteId && !!disp.boundName
        }
      })
    },
    activeSetIndex: setItem.setNo - 1,
    canAddSet: config.sets.length < 12,
    canRemoveSet: config.sets.length > 1,
    sets: config.sets.map((s, idx) => ({
      index: idx,
      setNo: s.setNo,
      selected: idx === (setItem.setNo - 1),
      distanceLabel: s.distanceMeters ? s.distanceMeters + 'm' : '未填',
      periodText: formatPeriodShort(s.periodMs),
      repsLabel: s.repetitions === null ? '无限' : (s.repetitions + '趟'),
      restLabel: buildRestLabel(s.restMs)
    })),
    activeSet: {
      index: setItem.setNo - 1,
      setNo: setItem.setNo,
      distanceMeters: setItem.distanceMeters,
      isCustomDistance,
      customDistanceLabel: isCustomDistance ? `自定义(${setItem.distanceMeters}m)` : '自定义',
      periodMs: setItem.periodMs,
      periodText: formatPeriodShort(setItem.periodMs),
      periodPreciseText: formatPeriodPrecise(setItem.periodMs),
      repetitions: setItem.repetitions,
      isInfinite: setItem.repetitions === null,
      restMs: setItem.restMs,
      restLabel: buildRestLabel(setItem.restMs)
    },
    presets: {
      stagger: STAGGER_PRESETS_MS.map(ms => ({ value: ms, label: ms === 0 ? '同时' : (ms / 1000 + 's') })),
      period: PERIOD_PRESETS_MS.map(ms => ({ value: ms, label: formatPeriodShort(ms) })),
      distance: DISTANCE_PRESETS.map(d => ({ value: d === null ? -1 : d, label: d === null ? '不填' : (d + 'm') })),
      rest: REST_PRESETS.map(ms => ({ value: ms === null ? -1 : ms, label: buildRestLabel(ms) })),
      countdown: COUNTDOWN_OPTIONS_SEC.map(sec => ({ value: sec, label: sec === 0 ? '关闭' : (sec + 's') })),
      cueModes: Object.keys(CUE_MODE_LABELS).map(key => ({ value: key, label: CUE_MODE_LABELS[key] })),
      grace: GRACE_OPTIONS_MS.map(ms => ({ value: ms === null ? -1 : ms, label: buildGraceLabel(ms) }))
    },
    advancedSummary: buildAdvancedSummary(config, effectivePadLayout),
    audio: {
      countdownSec: config.countdownSec,
      readyCue: config.readyCue,
      staggerCueMode: config.staggerCueMode,
      staggerCueLabel: CUE_MODE_LABELS[config.staggerCueMode],
      announceScore: config.announceScore,
      multiLaneSoundPolicy: config.multiLaneSoundPolicy,
      setSyncMode: config.setSyncMode,
      touchScope,
      padLayout: effectivePadLayout,
      touchMode,
      touchScopeLabel,
      graceMs: config.graceMs,
      graceLabel: buildGraceLabel(config.graceMs),
      clockDisplay: config.clockDisplay
    }
  }
}

function buildSettlementView(session, maySeeName) {
  const { state, records } = session
  const { config } = state
  const counts = computeOverviewStats(records)
  const overview = {
    dateText: chinaTimestamp(state.startedAtWall),
    laneSpecText: config.lanes.length + '道 · 共' + config.sets.length + '组',
    totalActiveText: formatScoreMs(state.activeMs, true),
    completed: counts.completed,
    late: counts.late,
    missed: counts.missed,
    skipped: counts.skipped,
    unrecorded: counts.unrecorded,
    revoked: counts.revoked
  }

  const matrices = []
  for (let sIdx = 0; sIdx < config.sets.length; sIdx++) {
    for (let lIdx = 0; lIdx < config.lanes.length; lIdx++) {
      const cfgLane = config.lanes[lIdx]
      const spec = resolveLaneSetSpec(config, sIdx, cfgLane.laneNo)
      const laneRecords = records.filter(r =>
        r.setIndex === sIdx && r.laneNo === cfgLane.laneNo && r.status !== RECORD_STATUS.REVOKED
      )
      const maxRecordedRound = laneRecords.reduce((m, r) => Math.max(m, r.round), 0)
      const colCount = Math.max(maxRecordedRound, spec.repetitions !== null ? Math.min(spec.repetitions, 20) : 0)
      if (!colCount && !laneRecords.length) continue

      const rows = cfgLane.slots.map(slot => {
        const stats = computeSwimmerSetStats(records, sIdx, cfgLane.laneNo, slot.slotNo)
        const disp = resolvePersonDisplay(slot, maySeeName)
        const cells = []
        const byRound = new Map()
        for (let i = 0; i < laneRecords.length; i++) {
          const r = laneRecords[i]
          if (r.slotNo === slot.slotNo) byRound.set(r.round, r)
        }
        const previewRounds = Math.min(colCount, 12)
        for (let rnd = 1; rnd <= previewRounds; rnd++) {
          const rec = byRound.get(rnd)
          if (!rec) {
            cells.push({ round: rnd, text: '—', lagText: '', tone: 'empty' })
            continue
          }
          const perfStatus = getPerformanceStatus(rec)
          if (perfStatus === RECORD_STATUS.COMPLETED) {
            const lagMs = getScheduleLagMs(rec)
            cells.push({
              round: rnd,
              text: formatScoreMs(rec.netMs, true),
              lagText: lagMs > 0 ? formatScheduleLagText(lagMs) : '',
              tone: 'ok'
            })
          } else if (perfStatus === RECORD_STATUS.LATE) {
            const ot = formatOvertimeCentis(getPerformanceOvertimeMs(rec))
            cells.push({
              round: rnd,
              text: formatScoreMs(rec.netMs, true) + (ot ? ' ' + ot : '*'),
              lagText: '',
              tone: 'late'
            })
          } else if (perfStatus === RECORD_STATUS.MISSED) {
            cells.push({ round: rnd, text: '缺', lagText: '', tone: 'missed' })
          } else if (perfStatus === RECORD_STATUS.SKIPPED) {
            cells.push({ round: rnd, text: '跳', lagText: '', tone: 'skip' })
          } else {
            cells.push({ round: rnd, text: '未', lagText: '', tone: 'unrec' })
          }
        }
        return {
          slotNo: slot.slotNo,
          name: disp.text,
          showBadge: disp.showSlotBadge,
          validCount: stats.validCount,
          avgText: stats.avgNetMs !== null ? formatScoreMs(stats.avgNetMs, true) : '—',
          bestText: stats.bestNetMs !== null ? formatScoreMs(stats.bestNetMs, true) : '—',
          spreadText: stats.spreadMs !== null ? formatScoreMs(stats.spreadMs, true) : '—',
          cells
        }
      })

      matrices.push({
        key: `s${sIdx}-l${cfgLane.laneNo}`,
        title: `第${spec.setNo}组 · ${cfgLane.label} · ${spec.distanceMeters ? spec.distanceMeters + 'm ' : ''}${formatPeriodShort(spec.periodMs)}×${spec.repetitions === null ? '∞' : spec.repetitions}`,
        truncated: colCount > 12,
        totalRounds: colCount,
        rows
      })
    }
  }

  const recentLogs = records.slice(-30).reverse().map(r => {
    const disp = resolvePersonDisplay({ athleteId: r.athleteId, teamId: r.teamId, name: r.athleteName, slotNo: r.slotNo }, maySeeName)
    const perfStatus = getPerformanceStatus(r)
    const perfOvertimeMs = getPerformanceOvertimeMs(r)
    const scheduleLagMs = getScheduleLagMs(r)
    const lagText = perfStatus === RECORD_STATUS.COMPLETED && scheduleLagMs > 0
      ? formatScheduleLagText(scheduleLagMs)
      : ''
    return {
      id: r.id,
      setNo: r.setNo,
      laneNo: r.laneNo,
      slotNo: r.slotNo,
      name: disp.text,
      showBadge: disp.showSlotBadge,
      round: r.round,
      netText: r.netMs !== null ? formatScoreMs(r.netMs, true) : '—',
      overtimeText: perfStatus === RECORD_STATUS.LATE && perfOvertimeMs > 0 ? ' ' + formatOvertimeCentis(perfOvertimeMs) : '',
      lagText,
      status: perfStatus,
      statusLabel: STATUS_LABELS[perfStatus] || perfStatus
    }
  })

  return {
    visible: true,
    overview,
    matrices,
    recentLogs
  }
}

function encodeSafeInt(v, minVal) {
  return Number.isSafeInteger(v) && v >= minVal ? String(v) : ''
}

function packRowMeta(row, hasReliablePace, isSetDone) {
  const done = isSetDone === true
  const reliable = hasReliablePace === true
  const carryover = row?.isCarryover === true
  const round = done ? '' : encodeSafeInt(row?.openRound, 1)
  const effStart = done ? '' : encodeSafeInt(row?.effectiveStartMs, 0)
  const deadline = done ? '' : encodeSafeInt(row?.deadlineMs, 0)
  const period = encodeSafeInt(row?.periodMs, 1)
  const eta = (reliable && !done) ? encodeSafeInt(row?.etaMs, 0) : ''
  const carry = carryover ? encodeSafeInt(row?.setNo, 1) : ''
  return `${round}|${effStart}|${deadline}|${period}|${eta}|${carry}|${done ? '1' : '0'}`
}

// Changing sets can clear ten scores at once. Send one column in row order
// instead of ten long setData paths. Only formatted scores go into this field.
function packLaneLastNets(rows) {
  const scores = rows.map(row => {
    const score = (!row.lastNetText || row.lastNetText === '—') ? '' : row.lastNetText
    row.lastNetText = ''
    return score
  })
  return scores.some(Boolean) ? scores.join('|') : ''
}

function buildLanePeriodTable(state, effectiveConfig) {
  const lanes = Array.isArray(state?.lanes) ? state.lanes : []
  const sets = Array.isArray(effectiveConfig?.sets) ? effectiveConfig.sets : []
  if (lanes.length < 2 || !sets.length) return null
  const table = []
  for (let sIdx = 0; sIdx < sets.length; sIdx++) {
    for (let lIdx = 0; lIdx < lanes.length; lIdx++) {
      const spec = resolveLaneSetSpec(effectiveConfig, sIdx, lanes[lIdx].laneNo)
      table.push(spec && Number.isSafeInteger(spec.periodMs) && spec.periodMs > 0 ? spec.periodMs : 0)
    }
  }
  return table
}

function buildLaneAnchors(state, effectiveConfig, pool, lanePeriodTable, isPrep, phase) {
  if (isPrep || (phase !== 'RUNNING' && phase !== 'RESTING' && phase !== 'PAUSED')) return null
  const lanes = Array.isArray(state?.lanes) ? state.lanes : []
  const laneCount = lanes.length
  const sets = Array.isArray(effectiveConfig?.sets) ? effectiveConfig.sets : []
  const G = sets.length
  if (laneCount < 2 || G < 1) return null

  const infos = []
  let activeCount = 0
  const baseScore = new Map()
  for (let i = 0; i < laneCount; i++) {
    const cand = pool?.laneEvaluations?.[i]?.defaultCandidate || null
    if (!cand || !Number.isSafeInteger(cand.effectiveStartMs) || cand.effectiveStartMs < 0) {
      infos.push({ active: false })
      continue
    }
    activeCount++
    const startMs = cand.effectiveStartMs
    const deadlineMs = Number.isSafeInteger(cand.deadlineMs) && cand.deadlineMs >= 0 ? cand.deadlineMs : null
    const rawReliable = Boolean(
      (cand.paceSampleCount || 0) >= 3 &&
      Number.isFinite(cand.paceMedianMs) && cand.paceMedianMs >= 0 &&
      Number.isFinite(cand.etaMs) && cand.etaMs >= 0
    )
    const etaMs = rawReliable ? Math.round(cand.etaMs) : null
    const reliableEta = rawReliable && Number.isSafeInteger(etaMs) && etaMs >= 0
    const setIdx = Number.isSafeInteger(cand.setIndex) ? cand.setIndex : -1
    const isOverdue = cand.isOverdue === true
    baseScore.set(startMs, (baseScore.get(startMs) || 0) + 2)
    if (isOverdue && deadlineMs !== null) {
      baseScore.set(deadlineMs, (baseScore.get(deadlineMs) || 0) + 1)
    }
    infos.push({ active: true, startMs, deadlineMs, reliableEta, etaMs, setIdx, isOverdue })
  }

  if (activeCount === 0) return null

  const baseCandidates = [...baseScore.entries()]
    .sort((x, y) => (y[1] - x[1]) || (y[0] - x[0]))
    .map(entry => entry[0])

  if (Array.isArray(lanePeriodTable) && lanePeriodTable.length === G * laneCount) {
    let bestCompact = null
    let bestCompactLen = Infinity
    for (let b = 0; b < baseCandidates.length; b++) {
      const baseS = baseCandidates[b]
      if (!Number.isSafeInteger(baseS) || baseS < 0) continue
      const compact = [baseS]
      let ok = true
      for (let i = 0; i < laneCount; i++) {
        const info = infos[i]
        if (!info.active) {
          compact.push(0)
          continue
        }
        const qVal = (info.setIdx >= 0 && info.setIdx < G) ? lanePeriodTable[info.setIdx * laneCount + i] : 0
        if (info.startMs === baseS) {
          if (info.reliableEta && info.etaMs !== null && info.etaMs >= baseS) {
            const offset = info.etaMs - baseS
            const code = G + 1 + offset
            if (Number.isSafeInteger(offset) && Number.isSafeInteger(code) && code >= G + 1 && code - G - 1 === offset) {
              compact.push(code)
              continue
            }
          } else if (!info.reliableEta && qVal > 0 && info.deadlineMs === baseS + qVal) {
            compact.push(info.setIdx + 1)
            continue
          }
        } else if (info.isOverdue && qVal > 0 && info.deadlineMs === baseS && info.startMs === baseS - qVal) {
          compact.push(-(info.setIdx + 1))
          continue
        } else if (!info.reliableEta && qVal > 0 && info.deadlineMs === info.startMs + qVal) {
          const delta = info.startMs - baseS
          const m = delta > 0 ? (2 * delta) : (-2 * delta - 1)
          const code = -(m * G + (info.setIdx + 1))
          if (Number.isSafeInteger(delta) && Number.isSafeInteger(m) && m >= 1 &&
            Number.isSafeInteger(code) && code <= -(G + 1) &&
            ((-code - 1) - ((-code - 1) % G)) / G === m) {
            compact.push(code)
            continue
          }
        }
        ok = false
        break
      }
      if (ok) {
        const len = JSON.stringify(compact).length
        if (len < bestCompactLen) {
          bestCompact = compact
          bestCompactLen = len
        }
      }
    }
    if (bestCompact) return bestCompact
  }

  const absFallback = []
  let absLossless = true
  for (let i = 0; i < laneCount; i++) {
    const info = infos[i]
    if (!info.active) {
      absFallback.push(-1, 0)
    } else {
      let tCode = 0
      if (info.reliableEta && info.etaMs !== null) {
        if (info.etaMs === Number.MAX_SAFE_INTEGER) {
          tCode = 'E'
        } else {
          const candCode = -(info.etaMs + 1)
          if (Number.isSafeInteger(candCode) && -candCode - 1 === info.etaMs) {
            tCode = candCode
          } else {
            absLossless = false
          }
        }
      } else if (info.deadlineMs !== null) {
        if (info.deadlineMs === Number.MAX_SAFE_INTEGER) {
          tCode = 'D'
        } else {
          const candCode = info.deadlineMs + 1
          if (Number.isSafeInteger(candCode) && candCode - 1 === info.deadlineMs) {
            tCode = candCode
          } else {
            absLossless = false
          }
        }
      }
      absFallback.push(info.startMs, tCode)
    }
  }

  let bestFallback = absFallback
  let bestFallbackLen = absLossless ? JSON.stringify(absFallback).length : Infinity
  for (let b = 0; b < baseCandidates.length; b++) {
    const baseS = baseCandidates[b]
    if (!Number.isSafeInteger(baseS) || baseS < 0) continue
    const rel = [baseS]
    let ok = true
    for (let i = 0; i < laneCount; i++) {
      const info = infos[i]
      if (!info.active) {
        rel.push(0, 0)
        continue
      }
      const d = info.startMs - baseS
      let tCode = 0
      if (info.reliableEta && info.etaMs !== null && info.etaMs >= info.startMs) {
        const deltaT = info.etaMs - info.startMs
        const candCode = -(deltaT + 1)
        if (Number.isSafeInteger(deltaT) && Number.isSafeInteger(candCode) && -candCode - 1 === deltaT) {
          tCode = candCode
        }
      } else if (!info.reliableEta && info.deadlineMs !== null && info.deadlineMs >= info.startMs) {
        const deltaT = info.deadlineMs - info.startMs
        const candCode = deltaT + 1
        if (Number.isSafeInteger(deltaT) && Number.isSafeInteger(candCode) && candCode - 1 === deltaT) {
          tCode = candCode
        }
      }
      if (!Number.isSafeInteger(d) || !Number.isSafeInteger(tCode) || tCode === 0) {
        ok = false
        break
      }
      rel.push(d, tCode)
    }
    if (ok) {
      const len = JSON.stringify(rel).length
      if (len < bestFallbackLen) {
        bestFallback = rel
        bestFallbackLen = len
      }
    }
  }
  return bestFallback
}

function buildDrillViewModel({
  session = null,
  config,
  auth = null,
  owner = null,
  activeMs = 0,
  activeLaneNo = 1,
  activeSetIndex = 0,
  maySeeName = () => false,
  storageError = '',
  audioNote = '',
  notice = '',
  confirmFinishOpen = false,
  modeBlocked = false,
  modeBlockedNote = '',
  handoffPreview = false,
  flashActive = false,
  compact = false,
  minMutableRecordIndex = 0,
  padLayout = null
} = {}) {
  const access = auth?.status || 'checking'
  const phase = session?.state?.phase || 'IDLE'
  const isHandoffIdlePreview = Boolean(
    handoffPreview && !modeBlocked && access === 'checking' && (!session || phase === 'IDLE')
  )
  const loadingGuard = !modeBlocked && access === 'checking' && !isHandoffIdlePreview
  const guardVisible = !!modeBlocked || (access !== 'allowed' && access !== 'checking')
  const accessNote = access === 'allowed'
    ? ''
    : access === 'denied'
      ? '仅当前俱乐部管理员和教练可使用包干模式。'
      : access === 'checking'
        ? '正在核验教练权限，请稍候'
        : '俱乐部身份待核验。'

  const effectiveConfig = session?.state?.config || config
  const effectiveActiveMs = session
    ? (phase === 'PAUSED' ? session.state.frozenActiveMs : activeMs)
    : 0

  const base = {
    phase,
    access,
    accessNote,
    handoffPreview: isHandoffIdlePreview,
    loadingGuard,
    loadingTitle: '正在准备包干模式…',
    loadingDesc: '正在核验教练权限，请稍候',
    guardVisible,
    modeBlocked: !!modeBlocked,
    modeBlockedNote: modeBlockedNote || '',
    storageError: storageError || '',
    audioNote: audioNote || '',
    notice: notice || '',
    compact: !!compact,
    disclaimer: DISCLAIMER
  }

  // P0-05: redact ALL names, scores, matrices, logs, and roster config whenever access !== 'allowed' or blocked.
  if (modeBlocked || access !== 'allowed') {
    const autoPauseBanner = session && phase === 'PAUSED' &&
      (session.state.pauseReason === 'background' || session.state.pauseReason === 'cold-recovery' || session.state.pauseReason === 'auth-unknown')
      ? (session.state.pauseReason === 'auth-unknown'
        ? `已于 ${chinaHourMinute(session.state.pausedAtWall)} 因网络或授权待核验自动暂停，点击继续将平稳衔接，不连环补哨`
        : `已于 ${chinaHourMinute(session.state.pausedAtWall)} 自动暂停，点击继续将平稳衔接，不连环补哨`)
      : ''
    return {
      ...base,
      topBar: {
        showPause: false,
        setLabel: '',
        s: 0,
        t: 0,
        syncLabel: '',
        touchScope: 'all_lanes',
        padLayout: 'single',
        touchMode: 'single_all',
        touchScopeLabel: '',
        announceScore: false,
        soundSummary: '',
        totalActiveText: '00:00.0'
      },
      clockPanel: { mainText: '00:00.00', mode: 'elapsed', modeLabel: '', focusState: '', subText: '', roundLabel: '', periodLabel: '', graceLabel: '', prepCountdownText: '', overdueText: '', a: null, o: '', flashActive: false },
      multiLane: false,
      a: null,
      laneStrip: { sharedRoundText: '', bulkHasSwimming: null, s: '', p: '', q: null },
      laneCards: [],
      focusLane: { laneNo: 1, label: '1道', specText: '', useClockDerived: false, clockMs: null, baseT: '', b: '', lastNets: '', p: '', e: '', rows: [] },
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
        skipTargetHint: '',
        canUndo: false,
        canReassign: false,
        showManualNextSet: false,
        manualNextNeedsConfirm: false,
        nextSetLabel: ''
      },
      pausePanel: {
        visible: !!(session && phase === 'PAUSED'),
        autoPauseBanner,
        frozenTimeText: session && phase === 'PAUSED' ? formatScoreMs(session.state.frozenActiveMs, true) : '',
        confirmFinishOpen: false
      },
      settlement: { visible: false, overview: null, matrices: [], recentLogs: [] },
      idleConfig: isHandoffIdlePreview
        ? buildIdleConfigModel(createSanitizedPreviewConfig(effectiveConfig), activeLaneNo, activeSetIndex, () => false, padLayout)
        : null
    }
  }

  if (!session || phase === 'IDLE') {
    const touchScope = effectiveConfig.touchScope || 'all_lanes'
    const effectivePadLayout = resolveEffectivePadLayout(effectiveConfig, padLayout)
    const touchMode = resolveTouchMode(effectiveConfig, effectivePadLayout)
    return {
      ...base,
      topBar: {
        showPause: false,
        setLabel: '',
        s: 0,
        t: 0,
        syncLabel: '',
        touchScope,
        padLayout: effectivePadLayout,
        touchMode,
        touchScopeLabel: touchMode === 'per_lane' ? '按道独立' : (touchMode === 'single_all' ? '全池跟拍' : '锁定单道'),
        announceScore: effectiveConfig.announceScore,
        soundSummary: CUE_MODE_LABELS[effectiveConfig.staggerCueMode],
        totalActiveText: '00:00.0'
      },
      clockPanel: { mainText: '00:00.00', mode: effectiveConfig.clockDisplay, modeLabel: '准备就绪', focusState: '', subText: '', roundLabel: '', periodLabel: '', graceLabel: '', prepCountdownText: '', overdueText: '', a: null, o: '', flashActive: false },
      multiLane: effectiveConfig.lanes.length > 1,
      a: null,
      laneStrip: { sharedRoundText: '', bulkHasSwimming: null, s: '', p: '', q: null },
      laneCards: [],
      focusLane: { laneNo: 1, label: '1道', specText: '', useClockDerived: false, clockMs: null, baseT: '', b: '', lastNets: '', p: '', e: '', rows: [] },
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
        skipTargetHint: '',
        canUndo: false,
        canReassign: false,
        showManualNextSet: false,
        manualNextNeedsConfirm: false,
        nextSetLabel: ''
      },
      pausePanel: { visible: false, autoPauseBanner: '', frozenTimeText: '', confirmFinishOpen: false },
      settlement: { visible: false, overview: null, matrices: [], recentLogs: [] },
      idleConfig: buildIdleConfigModel(effectiveConfig, activeLaneNo, activeSetIndex, maySeeName, effectivePadLayout)
    }
  }

  if (phase === 'FINISHED') {
    return {
      ...base,
      topBar: {
        showPause: false,
        setLabel: '已完成',
        s: 0,
        t: 0,
        syncLabel: '',
        touchScope: effectiveConfig.touchScope || 'all_lanes',
        padLayout: 'single',
        touchMode: 'single_all',
        touchScopeLabel: '',
        announceScore: effectiveConfig.announceScore,
        soundSummary: CUE_MODE_LABELS[effectiveConfig.staggerCueMode],
        totalActiveText: formatTenthsMs(session.state.activeMs, { round: true })
      },
      clockPanel: { mainText: formatScoreMs(session.state.activeMs, true), mode: 'elapsed', modeLabel: '总有效耗时', focusState: '', subText: DISCLAIMER, roundLabel: '', periodLabel: '', graceLabel: '', prepCountdownText: '', overdueText: '', a: null, o: '', flashActive: false },
      multiLane: effectiveConfig.lanes.length > 1,
      a: null,
      laneStrip: { sharedRoundText: '', bulkHasSwimming: null, s: '', p: '', q: null },
      laneCards: [],
      focusLane: { laneNo: session.state.focusLaneNo, label: session.state.focusLaneNo + '道', specText: '', useClockDerived: false, clockMs: null, baseT: '', b: '', lastNets: '', p: '', e: '', rows: [] },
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
        skipTargetHint: '',
        canUndo: false,
        canReassign: false,
        showManualNextSet: false,
        manualNextNeedsConfirm: false,
        nextSetLabel: ''
      },
      pausePanel: { visible: false, autoPauseBanner: '', frozenTimeText: '', confirmFinishOpen: false },
      settlement: buildSettlementView(session, maySeeName),
      idleConfig: null
    }
  }

  const { state, records } = session
  const focusLaneRuntime = state.lanes[state.focusLaneNo - 1] || state.lanes[0]
  const focusSpec = resolveLaneSetSpec(effectiveConfig, focusLaneRuntime.setIndex, focusLaneRuntime.laneNo)
  const touchScope = effectiveConfig.touchScope || 'all_lanes'
  const dockMode = resolveEffectivePadLayout(effectiveConfig, padLayout)
  const touchMode = resolveTouchMode(effectiveConfig, dockMode)

  // P1-10 & UI-8: single O(1)-cached pool evaluation reused by focus lane, lane cards, and dock candidate.
  const pool = evaluatePoolCandidates(session, effectiveActiveMs)
  const focusEval = pool.laneEvaluations[focusLaneRuntime.laneNo - 1] || { rows: [], candidates: [], defaultCandidate: null }
  const activeCand = touchScope === 'all_lanes' ? pool.poolDefaultCandidate : focusEval.defaultCandidate

  const isPrep = phase === 'PREPARING' || (phase === 'PAUSED' && state.phaseBeforePause === 'PREPARING')
  const isResting = focusLaneRuntime.lanePhase === 'RESTING'
  const isFocusDone = !isPrep && focusLaneRuntime.lanePhase === 'DONE'
  const clockFocusState = (phase === 'RUNNING' || phase === 'PAUSED')
    ? (isFocusDone
      ? 'done'
      : (isResting
        ? ((phase === 'RUNNING' || state.phaseBeforePause === 'RUNNING') ? 'resting_solo' : '')
        : (!isPrep ? 'active' : '')))
    : ''
  let mainText = '00:00.00'
  let mainRoundStartMs = null
  let mainRoundAnchorMs = null
  let modeLabel = effectiveConfig.clockDisplay === 'remaining' ? '本趟倒计时' : '本趟正计时'
  let subText = ''
  let rawClockSubTime = ''
  let prepCountdownText = ''
  let roundLabel = ''
  const periodLabel = formatPeriodShort(focusSpec.periodMs)

  if (isPrep) {
    const remainPrep = Math.max(0, state.prepDurationMs - effectiveActiveMs)
    mainText = formatDurationMs(remainPrep, true)
    modeLabel = '准备倒计时'
    prepCountdownText = String(Math.ceil(remainPrep / 1000))
    subText = '第1组即将出发'
    roundLabel = `第1组 · ${focusSpec.distanceMeters ? focusSpec.distanceMeters + 'm ' : ''}${periodLabel}`
  } else if (isResting) {
    modeLabel = focusLaneRuntime.restEndMs === null ? '组间休整（手动继续）' : '组间休整倒计时'
    if (focusLaneRuntime.restEndMs !== null) {
      const remainRest = Math.max(0, focusLaneRuntime.restEndMs - effectiveActiveMs)
      mainText = formatDurationMs(remainRest, true)
      subText = `第${focusSpec.setNo + 1}组即将开始`
    } else {
      const elapsedRest = Math.max(0, effectiveActiveMs - (focusLaneRuntime.restStartMs || effectiveActiveMs))
      mainText = formatDurationMs(elapsedRest, true)
      subText = '点击下方继续下一组'
    }
    roundLabel = `第${focusSpec.setNo}/${effectiveConfig.sets.length}组已结束`
  } else {
    const sinceAnchor = Math.max(0, effectiveActiveMs - focusLaneRuntime.setAnchorMs)
    const rawRound = Math.floor(sinceAnchor / focusSpec.periodMs) + 1
    const displayRound = focusSpec.repetitions !== null ? Math.min(rawRound, focusSpec.repetitions) : rawRound
    const roundStart = focusLaneRuntime.setAnchorMs + (displayRound - 1) * focusSpec.periodMs
    const roundElapsed = Math.max(0, effectiveActiveMs - roundStart)
    const roundRemain = Math.max(0, focusSpec.periodMs - roundElapsed)
    mainRoundStartMs = roundStart
    mainRoundAnchorMs = effectiveConfig.clockDisplay === 'remaining'
      ? (roundStart + focusSpec.periodMs)
      : roundStart
    if (effectiveConfig.clockDisplay === 'remaining') {
      mainText = formatDurationMs(roundRemain, true)
      rawClockSubTime = formatDurationMs(roundElapsed, false)
      subText = '已过 ' + rawClockSubTime + ' · 点时钟切换正计时'
    } else {
      mainText = formatDurationMs(roundElapsed, true)
      rawClockSubTime = formatDurationMs(roundRemain, false)
      subText = '剩余 ' + rawClockSubTime + ' · 点时钟切换倒计时'
    }
    roundLabel = `第${displayRound}/${focusSpec.repetitions === null ? '∞' : focusSpec.repetitions}趟`
  }

  const allOverdue = pool.poolCandidates.filter(c => c.isNetOverdue)
  const focusOverdue = touchScope === 'focus_lane'
    ? focusEval.candidates.find(c => c.isNetOverdue)
    : null
  const leadOverdue = focusOverdue || allOverdue[0] || null
  let overdueText = ''
  let overduePacked = ''

  const totalSwimmers = effectiveConfig.lanes.reduce((sum, l) => sum + l.swimmerCount, 0)
  const useClockDerived = focusEval.rows.length >= 3 || totalSwimmers >= 3
  const usePackedLanes = state.lanes.length >= 2 && focusEval.rows.length >= 2
  const lanePeriodMsList = []
  const laneCards = state.lanes.map((laneRuntime, idx) => {
    const lSpec = resolveLaneSetSpec(effectiveConfig, laneRuntime.setIndex, laneRuntime.laneNo)
    lanePeriodMsList.push(lSpec.periodMs)
    const lEval = pool.laneEvaluations[idx]
    const overdueCount = lEval.rows.filter(r => r.isNetOverdue).length
    const chasingCount = lEval.rows.filter(r => r.isOverdue && !r.isNetOverdue).length
    const hasSwimming = lEval.rows.some(r => r.status === 'SWIMMING' || (r.isOverdue && !r.isNetOverdue))
    const cand = lEval.defaultCandidate
    const candDisp = cand ? resolvePersonDisplay(cand, maySeeName) : null
    const isPoolPick = !!(activeCand && touchScope === 'all_lanes' && activeCand.laneNo === laneRuntime.laneNo)
    const isTouchTarget = Boolean(activeCand && activeCand.laneNo === laneRuntime.laneNo)

    let statusText = '游进中'
    let compactStatusText = ''
    const isChasing = chasingCount > 0 && overdueCount === 0
    if (laneRuntime.lanePhase === 'RESTING') {
      statusText = overdueCount > 0
        ? `休整中 · 超时${overdueCount}人`
        : (chasingCount > 0 ? '休整中 · 追表中' : '休整中')
      if (state.lanes.length >= 3) {
        if (overdueCount > 0) compactStatusText = `休·超时${overdueCount}`
        else if (chasingCount > 0) compactStatusText = '休·追表'
      }
    } else if (laneRuntime.lanePhase === 'DONE') {
      statusText = overdueCount > 0
        ? `收尾中 · 超时${overdueCount}人`
        : (chasingCount > 0 ? '收尾中 · 追表中' : '已完成')
      if (state.lanes.length >= 3) {
        if (overdueCount > 0) compactStatusText = `尾·超时${overdueCount}`
        else if (chasingCount > 0) compactStatusText = '尾·追表'
      }
    } else if (overdueCount > 0) {
      statusText = state.lanes.length >= 2 ? '' : ('超时 ' + overdueCount + '人')
    } else if (chasingCount > 0) {
      statusText = '追表中'
    } else if (!cand) {
      statusText = state.lanes.length >= 2 ? '' : '待出发'
    } else if (state.lanes.length >= 2) {
      statusText = ''
    }

    const lSince = Math.max(0, effectiveActiveMs - laneRuntime.setAnchorMs)
    const lRound = Math.floor(lSince / lSpec.periodMs) + 1
    const dispRound = lSpec.repetitions !== null ? Math.min(lRound, lSpec.repetitions) : lRound

    return {
      laneNo: laneRuntime.laneNo,
      label: lSpec.laneLabel,
      focused: laneRuntime.laneNo === state.focusLaneNo,
      isPoolTarget: isPoolPick,
      hasSwimming,
      isTouchTarget,
      isChasing,
      periodText: formatPeriodShort(lSpec.periodMs),
      roundText: `G${lSpec.setNo} · R${dispRound}/${lSpec.repetitions === null ? '∞' : lSpec.repetitions}`,
      candidateText: usePackedLanes
        ? (candDisp ? candDisp.text : '')
        : (candDisp ? `下位 ${candDisp.text}` : '等待发令'),
      overdueCount,
      statusText,
      compactStatusText
    }
  })

  if (allOverdue.length > 0 && leadOverdue) {
    const leadDisp = resolvePersonDisplay(leadOverdue, maySeeName)
    const otText = formatLiveOvertimeMs(leadOverdue.netOvertimeMs)
    const remText = effectiveConfig.graceMs !== null
      ? (Math.max(0, effectiveConfig.graceMs - leadOverdue.overtimeMs) / 1000).toFixed(1)
      : ''
    const leadIdx = leadOverdue.laneNo - 1
    const leadCard = laneCards[leadIdx]
    if (usePackedLanes && leadCard && leadCard.candidateText && leadCard.candidateText === leadDisp.text) {
      overduePacked = [allOverdue.length, leadIdx, otText, remText]
    } else {
      const leadName = effectiveConfig.lanes.length > 1 ? `${leadOverdue.laneNo}道 ${leadDisp.text}` : leadDisp.text
      const remainTail = remText ? ` · 剩${remText}s` : ''
      overdueText = `宽限中(超时${allOverdue.length}人) ${leadName} +${otText}${remainTail}`
    }
  }

  const lanePeriodTable = buildLanePeriodTable(state, effectiveConfig)
  const laneAnchors = buildLaneAnchors(state, effectiveConfig, pool, lanePeriodTable, isPrep, phase)
  const laneStrip = { sharedRoundText: '', bulkHasSwimming: null, s: '', p: '', q: lanePeriodTable }
  if (laneCards.length >= 2) {
    const roundCounts = new Map()
    for (let i = 0; i < laneCards.length; i++) {
      const rt = laneCards[i].roundText
      if (rt) roundCounts.set(rt, (roundCounts.get(rt) || 0) + 1)
    }
    let bestRoundCount = 0
    for (const [rt, count] of roundCounts.entries()) {
      if (count >= 2 && count > bestRoundCount) {
        laneStrip.sharedRoundText = rt
        bestRoundCount = count
      }
    }
    if (laneStrip.sharedRoundText) {
      for (let i = 0; i < laneCards.length; i++) {
        if (laneCards[i].roundText === laneStrip.sharedRoundText) laneCards[i].roundText = ''
      }
    }
  }
  const useCompressedPeriod = (laneCards.length >= 2 && useClockDerived) || laneCards.length >= 3
  let periodCompressed = false
  if (useCompressedPeriod) {
    const periodTokens = lanePeriodMsList.map(ms => encodeSafeInt(ms, MIN_PERIOD_MS))
    const allValidPeriodMs = periodTokens.length === laneCards.length &&
      periodTokens.every((tok, i) => tok && lanePeriodMsList[i] <= MAX_PERIOD_MS)
    if (allValidPeriodMs) {
      laneStrip.p = periodTokens.every(p => p === periodTokens[0]) ? periodTokens[0] : periodTokens.join('|')
      for (let i = 0; i < laneCards.length; i++) {
        laneCards[i].periodText = ''
      }
      periodCompressed = true
    }
  }
  if (usePackedLanes) {
    let swimMask = 0
    let candidateMask = 0
    let poolLane = 0
    let touchLane = 0
    const ovList = []
    for (let i = 0; i < laneCards.length; i++) {
      const c = laneCards[i]
      if (c.hasSwimming) swimMask |= (1 << i)
      if (pool.laneEvaluations[i].defaultCandidate) candidateMask |= (1 << i)
      if (c.isPoolTarget) poolLane = i + 1
      if (c.isTouchTarget) touchLane = i + 1
      ovList.push(encodeSafeInt(c.overdueCount, 0) || '0')
    }
    // Keep candidate presence independent of the display name, even in single-button mode.
    const flags = swimMask | (poolLane << 4) | (touchLane << 7) | (candidateMask << 10)
    laneStrip.s = `${laneStrip.sharedRoundText || '0'};${flags};${ovList.join(',')}`
    laneStrip.sharedRoundText = ''
    for (let i = 0; i < laneCards.length; i++) {
      laneCards[i].hasSwimming = false
      laneCards[i].isPoolTarget = false
      laneCards[i].isTouchTarget = false
      laneCards[i].overdueCount = 0
    }
  }

  const poolPickKey = activeCand?.attemptKey || ''
  const hoistRowEta = Boolean(usePackedLanes && useClockDerived && focusSpec.staggerMs === 0)
  const rowEtaList = []
  const packedMetaList = useClockDerived
    ? focusEval.rows.map(row => {
      const sampleCount = row.paceSampleCount || 0
      const hasReliablePace = sampleCount >= 3 && row.paceMedianMs !== null
      const isSetDone = row.status === 'SET_DONE'
      const needsEta = hasReliablePace && !isSetDone && row.status !== 'OVERDUE'
      if (hoistRowEta) {
        rowEtaList.push(needsEta && Number.isSafeInteger(row.etaMs) && row.etaMs > 0 ? row.etaMs : 0)
      }
      return packRowMeta(row, needsEta && !hoistRowEta, isSetDone)
    })
    : []
  let focusBaseT = ''
  let focusSecondT = ''
  let focusSecondMarker = ''
  let focusSecondPair = ''
  if (useClockDerived && packedMetaList.length > 0) {
    const freq = new Map()
    for (let i = 0; i < packedMetaList.length; i++) {
      const p = packedMetaList[i]
      freq.set(p, (freq.get(p) || 0) + 1)
    }
    let bestCount = 0
    let bestRank = -1
    for (const [p, count] of freq.entries()) {
      const parts = p.split('|')
      const rank = parts[6] === '1' ? 2 : (!parts[5] ? 1 : 0)
      if (count > bestCount || (count === bestCount && rank > bestRank)) {
        bestCount = count
        bestRank = rank
        focusBaseT = p
      }
    }
    if (hoistRowEta) {
      const secFreq = new Map()
      for (let i = 0; i < packedMetaList.length; i++) {
        const p = packedMetaList[i]
        if (p === focusBaseT) continue
        const row = focusEval.rows[i]
        const isHighlighted = touchScope === 'all_lanes'
          ? Boolean(poolPickKey && row.attemptKey === poolPickKey)
          : row.isDefaultCandidate
        if (row.status === 'SWIMMING' && isHighlighted) continue
        secFreq.set(p, (secFreq.get(p) || 0) + 1)
      }
      let bestSavings = 0
      for (const [p, count] of secFreq.entries()) {
        if (count < 2) continue
        const carrySeg = p.split('|')[5] || ''
        const marker = carrySeg ? (`|||||${carrySeg}|`) : 'b'
        const netSavings = (count - 1) * p.length - (count + 1) * marker.length - 22
        if (netSavings > bestSavings) {
          bestSavings = netSavings
          focusSecondT = p
          focusSecondMarker = marker
        }
      }
      if (bestSavings >= 48 && focusSecondT && focusSecondMarker) {
        focusSecondPair = [focusSecondMarker, focusSecondT]
      } else {
        focusSecondT = ''
        focusSecondMarker = ''
      }
    }
  }
  const paceEncodedList = []
  const rows = focusEval.rows.map((row, rowIdx) => {
    const disp = resolvePersonDisplay({ athleteId: row.athleteId, teamId: row.teamId, name: row.name, slotNo: row.slotNo }, maySeeName)
    const isHighlighted = touchScope === 'all_lanes'
      ? Boolean(poolPickKey && row.attemptKey === poolPickKey)
      : row.isDefaultCandidate
    const sampleCount = row.paceSampleCount || 0
    const hasReliablePace = sampleCount >= 3 && row.paceMedianMs !== null
    const isWarmingPace = sampleCount >= 1 && sampleCount < 3 && row.paceMedianMs !== null
    const isSetDone = row.status === 'SET_DONE'

    if (useClockDerived) {
      const packed = packedMetaList[rowIdx]
      const canUseSecond = Boolean(
        focusSecondPair &&
        packed === focusSecondT &&
        !(row.status === 'SWIMMING' && isHighlighted)
      )
      const rowT = packed === focusBaseT ? '' : (canUseSecond ? focusSecondMarker : packed)
      const encodedPace = (hasReliablePace && Number.isFinite(row.paceMedianMs) && row.paceMedianMs >= 0)
        ? (Math.round(row.paceMedianMs / 10) + 1)
        : 0
      paceEncodedList.push(encodedPace)
      return {
        slotNo: row.slotNo,
        name: disp.text,
        showBadge: disp.showSlotBadge,
        roundText: '',
        status: '',
        statusText: '',
        isOverdue: false,
        isNetOverdue: false,
        isDefaultCandidate: isHighlighted,
        liveNetText: '',
        lastNetText: row.lastNetMs !== null ? formatScoreMs(row.lastNetMs, true) : '—',
        paceRefText: '',
        etaHintText: '',
        candMode: isHighlighted
          ? (hasReliablePace ? 2 : (isWarmingPace ? 1 : 0))
          : 0,
        t: rowT
      }
    }

    let etaHintText = ''
    if (hasReliablePace && row.status === 'SWIMMING' && row.etaMs !== null) {
      const remainSec = Math.max(0, Math.ceil((row.etaMs - effectiveActiveMs) / 1000))
      etaHintText = remainSec > 0 ? `预计还有 ${remainSec}s` : '即将触壁'
    }
    let statusText = ''
    if (row.status === 'WAITING_DEPARTURE') statusText = '待出发 ' + Math.ceil(row.departInMs / 1000) + 's'
    else if (row.status === 'SWIMMING') {
      const prefix = row.isCarryover ? `第${row.setNo}组 · ` : ''
      if (isHighlighted) {
        statusText = prefix + (hasReliablePace
          ? '候选 · 游进中'
          : isWarmingPace
            ? '动态跟拍 · 样本积累中'
            : '计划顺序候选 · 游进中')
      } else {
        statusText = prefix + '游进中'
      }
    } else if (row.status === 'OVERDUE') {
      const prefix = row.isCarryover ? `第${row.setNo}组 · ` : ''
      if (row.isNetOverdue) {
        statusText = prefix + '超时 +' + formatLiveOvertimeMs(row.netOvertimeMs)
      } else {
        statusText = prefix + '追表中'
      }
    } else {
      statusText = '本组完成'
    }

    return {
      slotNo: row.slotNo,
      name: disp.text,
      showBadge: disp.showSlotBadge,
      roundText: isSetDone ? '完成' : ('R' + row.openRound),
      status: row.status,
      statusText,
      isOverdue: row.isOverdue,
      isNetOverdue: row.isNetOverdue,
      isDefaultCandidate: isHighlighted,
      liveNetText: row.liveNetMs !== null ? formatDurationMs(row.liveNetMs, true) : '--:--.--',
      lastNetText: row.lastNetMs !== null ? formatScoreMs(row.lastNetMs, true) : '—',
      paceRefText: hasReliablePace ? ('参考配速 ' + formatTenthsMs(row.paceMedianMs, { round: true })) : '',
      etaHintText,
      candMode: 0,
      t: ''
    }
  })
  let canUndo = false
  let canReassignRecord = false
  for (let i = records.length - 1; i >= Math.max(0, minMutableRecordIndex); i--) {
    const r = records[i]
    if (touchScope !== 'all_lanes' && r.laneNo !== focusLaneRuntime.laneNo) continue
    const rLane = state.lanes[r.laneNo - 1]
    if (!rLane || r.setIndex > rLane.setIndex) continue
    if ([RECORD_STATUS.COMPLETED, RECORD_STATUS.LATE, RECORD_STATUS.SKIPPED].includes(r.status)) canUndo = true
    if ([RECORD_STATUS.COMPLETED, RECORD_STATUS.LATE].includes(r.status)) canReassignRecord = true
    if (canUndo && canReassignRecord) break
  }

  // P1-01: in independent mode check ONLY the focus lane for next set.
  const hasNextSet = focusLaneRuntime.lanePhase !== 'DONE' &&
    focusLaneRuntime.setIndex < effectiveConfig.sets.length - 1
  // P1-02: hide completely in PREPARING; RESTING directs immediately; RUNNING asks confirmation modal.
  const showManualNextSet = !isPrep && (phase === 'RUNNING' || phase === 'RESTING') && hasNextSet
  const manualNextNeedsConfirm = focusLaneRuntime.lanePhase !== 'RESTING'

  const autoPauseBanner = phase === 'PAUSED' &&
    (state.pauseReason === 'background' || state.pauseReason === 'cold-recovery' || state.pauseReason === 'auth-unknown')
    ? (state.pauseReason === 'auth-unknown'
      ? `已于 ${chinaHourMinute(state.pausedAtWall)} 因网络或授权待核验自动暂停，点击继续将平稳衔接，不连环补哨`
      : `已于 ${chinaHourMinute(state.pausedAtWall)} 自动暂停，点击继续将平稳衔接，不连环补哨`)
    : ''

  const canTouchPhase = phase === 'RUNNING' || phase === 'RESTING'
  const useCompactPads = dockMode === 'per_lane' && (state.lanes.length >= 3 || useClockDerived)
  let dockPadState = ''
  const lanePads = dockMode === 'per_lane'
    ? (useCompactPads
      ? (() => {
        const tokens = []
        const pads = state.lanes.map((laneRuntime, idx) => {
          const lSpec = resolveLaneSetSpec(effectiveConfig, laneRuntime.setIndex, laneRuntime.laneNo)
          const lEval = pool.laneEvaluations[idx]
          const cand = lEval?.defaultCandidate || null
          const hasCandidate = Boolean(canTouchPhase && cand)
          if (!hasCandidate) {
            tokens.push('0')
          } else {
            const rnd = encodeSafeInt(cand.openRound, 1)
            const carry = cand.isCarryover === true ? encodeSafeInt(cand.setNo, 1) : ''
            if (!rnd) {
              tokens.push('0')
            } else {
              const flags = cand.isNetOverdue ? 3 : 1
              tokens.push(carry ? `${flags}:${rnd}:${carry}` : `${flags}:${rnd}`)
            }
          }
          return {
            laneNo: laneRuntime.laneNo,
            laneLabel: `${lSpec ? lSpec.laneLabel : (laneRuntime.laneNo + '道')} 触壁`,
            candidateText: '',
            hasCandidate: false,
            isOverdue: false,
            lastArrivalText: '上位 —'
          }
        })
        dockPadState = tokens.join('|')
        return pads
      })()
      : state.lanes.map((laneRuntime, idx) => {
        const lSpec = resolveLaneSetSpec(effectiveConfig, laneRuntime.setIndex, laneRuntime.laneNo)
        const lEval = pool.laneEvaluations[idx]
        const cand = lEval?.defaultCandidate || null
        const candDisp = cand ? resolvePersonDisplay(cand, maySeeName) : null
        const hasCandidate = Boolean(canTouchPhase && cand)
        const candidateText = hasCandidate && candDisp
          ? `${candDisp.text} · R${cand.openRound}${cand.isCarryover ? `(G${cand.setNo})` : ''}`
          : '暂无待触壁'
        return {
          laneNo: laneRuntime.laneNo,
          laneLabel: `${lSpec ? lSpec.laneLabel : (laneRuntime.laneNo + '道')} 触壁`,
          candidateText,
          hasCandidate,
          isOverdue: Boolean(hasCandidate && cand.isNetOverdue),
          lastArrivalText: '上位 —'
        }
      }))
    : []
  const hasPlaceholder = dockMode === 'per_lane' && lanePads.length === 3

  const primaryEnabled = dockMode === 'per_lane' ? false : (canTouchPhase && !!activeCand)
  const activeCandDisp = dockMode === 'per_lane' ? null : (activeCand ? resolvePersonDisplay(activeCand, maySeeName) : null)
  let activeCandEtaTail = ''
  if (dockMode !== 'per_lane' && activeCand && !activeCand.isOverdue && activeCand.status === 'SWIMMING') {
    const activeSamples = activeCand.paceSampleCount || 0
    if (activeSamples >= 3 && activeCand.paceMedianMs !== null && activeCand.etaMs !== null) {
      const remainSec = Math.max(0, Math.ceil((activeCand.etaMs - effectiveActiveMs) / 1000))
      const refPace = formatTenthsMs(activeCand.paceMedianMs, { round: true })
      activeCandEtaTail = ` · 参考配速 ${refPace} · ${remainSec > 0 ? '预计还有 ' + remainSec + 's' : '即将触壁'}`
    } else if (activeSamples >= 1 && activeCand.paceMedianMs !== null) {
      activeCandEtaTail = ' · 动态跟拍 · 样本积累中'
    } else {
      activeCandEtaTail = ' · 计划顺序候选'
    }
  }
  const activeCandTail = dockMode !== 'per_lane' && activeCand
    ? (activeCand.isNetOverdue
      ? '（超时 +' + formatLiveOvertimeMs(activeCand.netOvertimeMs) + '）'
      : (activeCand.isOverdue ? '（追表中）' : activeCandEtaTail))
    : ''
  const primaryTitle = dockMode === 'per_lane'
    ? ''
    : (primaryEnabled ? '触壁记时' : (isPrep ? '准备发令' : '等待出发'))
  const primarySubtitle = dockMode === 'per_lane'
    ? ''
    : (activeCand && activeCandDisp
      ? `下位：${activeCand.laneNo}道 ${activeCandDisp.text} · 第${activeCand.openRound}趟${activeCand.isCarryover ? `(第${activeCand.setNo}组)` : ''}${activeCandTail}`
      : (isPrep ? '等待发令出发' : isResting ? '休整中 · 等待下一组' : '等待首位队员出发'))

  const clockSubTextOut = (periodCompressed && !isPrep && !isResting && rawClockSubTime) ? rawClockSubTime : subText
  const clockRoundLabelOut = (periodCompressed && !isPrep && !isResting) ? '' : roundLabel
  const clockPeriodLabelOut = periodCompressed ? '' : periodLabel
  const focusDistPrefix = focusSpec.distanceMeters ? (focusSpec.distanceMeters + 'm ') : ''
  const focusStaggerText = focusSpec.swimmerCount <= 1 ? '无错峰' : ('错峰' + Math.round(focusSpec.staggerMs / 1000) + 's')
  const focusSpecTextOut = periodCompressed
    ? `${focusDistPrefix}|${focusStaggerText}`
    : `${focusDistPrefix}${periodLabel} × ${focusSpec.repetitions === null ? '∞' : focusSpec.repetitions} · ${focusStaggerText}`

  let focusPaceRefs = ''
  if (useClockDerived && paceEncodedList.some(v => v > 0)) {
    let firstVal = 0
    let uniform = paceEncodedList.length >= 3 && paceEncodedList.length <= 12
    let mask = 0
    for (let i = 0; i < paceEncodedList.length; i++) {
      const v = paceEncodedList[i]
      if (v > 0) {
        if (!firstVal) firstVal = v
        else if (v !== firstVal) uniform = false
        if (uniform) mask |= (1 << i)
      }
    }
    if (uniform && firstVal > 0 && mask > 0) {
      focusPaceRefs = [mask, firstVal - 1]
    } else if (paceEncodedList.length >= 3) {
      let minPos = Infinity
      for (let i = 0; i < paceEncodedList.length; i++) {
        const v = paceEncodedList[i]
        if (v > 0 && v < minPos) minPos = v
      }
      if (Number.isSafeInteger(minPos) && minPos >= 2) {
        const basePace = minPos - 1
        const deltaPace = [basePace]
        for (let i = 0; i < paceEncodedList.length; i++) {
          const v = paceEncodedList[i]
          deltaPace.push(v > 0 ? (v - basePace) : 0)
        }
        focusPaceRefs = JSON.stringify(deltaPace).length < JSON.stringify(paceEncodedList).length
          ? deltaPace
          : paceEncodedList
      } else {
        focusPaceRefs = paceEncodedList
      }
    } else {
      focusPaceRefs = paceEncodedList
    }
  }
  const focusRowEtas = hoistRowEta && rowEtaList.some(v => v > 0) ? rowEtaList : ''
  const activeCandLaneEval = activeCand ? pool.laneEvaluations[activeCand.laneNo - 1] : null
  const activeCandLaneDefault = activeCandLaneEval?.defaultCandidate || null
  const skipTargetDiverged = Boolean(
    touchScope === 'all_lanes' &&
    state.lanes.length >= 2 &&
    (phase === 'RUNNING' || phase === 'RESTING') &&
    activeCand &&
    (!activeCandLaneDefault || activeCand.attemptKey !== activeCandLaneDefault.attemptKey)
  )
  let skipTargetHint = ''
  if (skipTargetDiverged) {
    const skipDisp = resolvePersonDisplay(activeCand, maySeeName)
    const skipCarry = activeCand.isCarryover ? `(G${activeCand.setNo})` : ''
    skipTargetHint = `${activeCand.laneNo}道 ${skipDisp.text} · R${activeCand.openRound}${skipCarry}`
  }

  const canDeriveTotalActive = Boolean(
    useClockDerived &&
    Number.isSafeInteger(effectiveActiveMs) &&
    effectiveActiveMs >= 0
  )
  const canDeriveClockMain = Boolean(
    usePackedLanes &&
    useClockDerived &&
    !isPrep &&
    !isResting &&
    focusSpec.staggerMs === 0 &&
    Number.isSafeInteger(effectiveActiveMs) &&
    Number.isSafeInteger(mainRoundStartMs) &&
    Number.isSafeInteger(mainRoundAnchorMs) &&
    mainRoundStartMs >= 0 &&
    mainRoundAnchorMs >= 0 &&
    effectiveActiveMs >= mainRoundStartMs
  )
  const baseTParts = (canDeriveClockMain && effectiveConfig.clockDisplay === 'elapsed' && focusBaseT)
    ? focusBaseT.split('|')
    : null
  const clockMainReusesBaseT = Boolean(
    baseTParts &&
    baseTParts.length === 7 &&
    baseTParts[6] === '0' &&
    baseTParts[5] === '' &&
    baseTParts[1] === String(mainRoundStartMs)
  )

  return {
    ...base,
    topBar: {
      showPause: phase === 'PREPARING' || phase === 'RUNNING' || phase === 'RESTING',
      setLabel: useClockDerived ? '' : `第${focusSpec.setNo}/${effectiveConfig.sets.length}组`,
      s: focusSpec.setNo,
      t: effectiveConfig.sets.length,
      syncLabel: effectiveConfig.setSyncMode === 'synchronized' ? '同步' : '独立',
      touchScope,
      padLayout: dockMode,
      touchMode,
      touchScopeLabel: touchMode === 'per_lane'
        ? '按道独立'
        : (touchMode === 'single_all' ? '全池跟拍' : `锁定${focusLaneRuntime.laneNo}道`),
      announceScore: effectiveConfig.announceScore,
      soundSummary: effectiveConfig.multiLaneSoundPolicy === 'focus' ? '仅焦点道' : '全部泳道',
      totalActiveText: canDeriveTotalActive ? '' : formatTenthsMs(effectiveActiveMs, { round: false })
    },
    clockPanel: {
      mainText: canDeriveClockMain ? '' : mainText,
      mode: effectiveConfig.clockDisplay,
      modeLabel,
      focusState: clockFocusState,
      subText: clockSubTextOut,
      roundLabel: clockRoundLabelOut,
      periodLabel: clockPeriodLabelOut,
      graceLabel: buildClockGraceLabel(effectiveConfig.graceMs),
      prepCountdownText,
      overdueText,
      a: canDeriveClockMain ? (clockMainReusesBaseT ? -1 : mainRoundAnchorMs) : null,
      o: overduePacked,
      flashActive: !!flashActive
    },
    multiLane: effectiveConfig.lanes.length > 1,
    a: laneAnchors,
    laneStrip,
    laneCards,
    focusLane: {
      laneNo: focusLaneRuntime.laneNo,
      label: focusSpec.laneLabel,
      specText: focusSpecTextOut,
      useClockDerived,
      clockMs: (useClockDerived || state.lanes.length >= 2) ? effectiveActiveMs : null,
      baseT: useClockDerived ? focusBaseT : '',
      b: useClockDerived ? focusSecondPair : '',
      lastNets: useClockDerived ? packLaneLastNets(rows) : '',
      p: focusPaceRefs,
      e: focusRowEtas,
      rows
    },
    dock: {
      visible: phase === 'PREPARING' || phase === 'RUNNING' || phase === 'RESTING',
      mode: dockMode,
      lanePads,
      ps: dockPadState,
      hasPlaceholder,
      primaryEnabled,
      primaryTitle,
      primarySubtitle,
      canSkip: !!activeCand && phase !== 'PREPARING',
      skipAttemptKey: (activeCand && phase !== 'PREPARING') ? (activeCand.attemptKey || '') : '',
      skipTargetHint,
      canUndo,
      canReassign: canReassignRecord && totalSwimmers > 1,
      showManualNextSet,
      manualNextNeedsConfirm,
      nextSetLabel: '立即进入下一组'
    },
    pausePanel: {
      visible: phase === 'PAUSED',
      autoPauseBanner,
      frozenTimeText: formatScoreMs(state.frozenActiveMs, true),
      confirmFinishOpen: !!confirmFinishOpen
    },
    settlement: { visible: false, overview: null, matrices: [], recentLogs: [] },
    idleConfig: null
  }
}

module.exports = {
  DISCLAIMER,
  CUE_MODE_LABELS,
  STATUS_LABELS,
  resolvePersonDisplay,
  formatOvertimeCentis,
  formatScheduleLagText,
  formatLiveOvertimeMs,
  diffViewModel,
  packLaneLastNets,
  packRowMeta,
  buildDrillViewModel
}
