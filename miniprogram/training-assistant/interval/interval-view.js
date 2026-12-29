const { REST_MODES } = require('./interval-config')
const { RECORD_STATUS, formatDurationMs } = require('./interval-records')

const SESSION_LABELS = Object.freeze({
  IDLE: '未开始',
  RUNNING: '训练中',
  PAUSED: '已暂停',
  FINISHED: '已完成'
})

const SESSION_CLASSES = Object.freeze({
  IDLE: 'iv-status--idle',
  RUNNING: 'iv-status--running',
  PAUSED: 'iv-status--paused',
  FINISHED: 'iv-status--finished'
})

const REST_MODE_LABELS = Object.freeze({
  [REST_MODES.INDIVIDUAL]: { code: 'A', title: '个人固定休息', tag: '个休', resting: '个人休息中' },
  [REST_MODES.LANE]: { code: 'B', title: '单道统一休息', tag: '道休', resting: '单道休息中' },
  [REST_MODES.ALL_LANES_SYNC]: { code: 'C', title: '全场统一休息', tag: '全休', resting: '全场休息中' }
})

const PHASE_LABELS = Object.freeze({
  WAITING: '待发令',
  SWIMMING: '游进中',
  RESTING: '休息中',
  WAIT_LANE: '等待同道齐边',
  DONE: '已完成',
  WITHDRAWN: '已上岸'
})

const PHASE_CODES = Object.freeze({
  WAITING: 'W',
  SWIMMING: 'S',
  RESTING: 'R',
  WAIT_LANE: 'L',
  DONE: 'D',
  WITHDRAWN: 'X'
})

function phaseLabelsFor(mode) {
  const resting = REST_MODE_LABELS[mode].resting
  const waitLane = mode === REST_MODES.ALL_LANES_SYNC ? '等待全场齐边' : '等待同道齐边'
  return {
    ...PHASE_LABELS,
    RESTING: resting,
    WAIT_LANE: waitLane,
    W: PHASE_LABELS.WAITING,
    S: PHASE_LABELS.SWIMMING,
    R: resting,
    L: waitLane,
    D: PHASE_LABELS.DONE,
    X: PHASE_LABELS.WITHDRAWN
  }
}

const PHASE_CLASSES = Object.freeze({
  WAITING: 'iv-sw--waiting',
  SWIMMING: 'iv-sw--swimming',
  RESTING: 'iv-sw--resting',
  WAIT_LANE: 'iv-sw--wait-lane',
  DONE: 'iv-sw--done',
  WITHDRAWN: 'iv-sw--withdrawn',
  W: 'iv-sw--waiting',
  S: 'iv-sw--swimming',
  R: 'iv-sw--resting',
  L: 'iv-sw--wait-lane',
  D: 'iv-sw--done',
  X: 'iv-sw--withdrawn'
})

const LANE_STATUS_LABELS = Object.freeze({
  IDLE: '待发令',
  ACTIVE: '进行中',
  REST: '单道休息中',
  DONE: '已完成'
})

const LANE_STATUS_CLASSES = Object.freeze({
  IDLE: 'iv-lane--idle',
  ACTIVE: 'iv-lane--active',
  REST: 'iv-lane--rest',
  DONE: 'iv-lane--done'
})

const CLOCK_FAULT_LABELS = Object.freeze({
  'clock-gap': '时钟跳变已冻结',
  'unverified-wall-gap': '后台时间未核验已冻结',
  'wall-backward': '系统时钟回拨已冻结',
  'monotonic-reset': '单调时钟重置已冻结'
})

const UNTOUCHABLE_REASONS = Object.freeze({
  WAITING: '尚未出发，暂不可触壁',
  RESTING: '休息中，暂不可触壁',
  WAIT_LANE: '本趟已处理，等待同道齐边',
  DONE: '已完成全部趟次',
  WITHDRAWN: '已中途退水'
})

const GO_BANNER_WINDOW_MS = 500
const URGENT_COUNTDOWN_MS = 3000
const MAX_RECENT_RECORDS = 6
const DEFAULT_MAX_HIGH_FREQ_BYTES = 960
const MAX_RECENT_DISPLAY_NAME_BYTES = 72
// The focused name, four pads and the GO banner can all change in the same frame.
const MAX_PAD_NAME_BYTES = 12
const CORE_CLOCK_RESERVE_BYTES = 160
const STARVATION_STREAK_THRESHOLD = 2

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function formatTenths(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '0.0'
  const tenths = Math.ceil(ms / 100)
  return (tenths / 10).toFixed(1)
}

function formatWholeSeconds(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return ''
  return Math.ceil(ms / 1000) + 's'
}

function formatElapsedCompact(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '0s'
  const totalSec = Math.floor(ms / 1000)
  if (totalSec < 60) return totalSec + 's'
  const min = Math.floor(totalSec / 60)
  const sec = totalSec % 60
  return min + ':' + (sec < 10 ? '0' + sec : String(sec))
}

function measureUtf8Bytes(str) {
  if (typeof str !== 'string') return 0
  let bytes = 0
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i)
    if (code <= 0x7f) bytes += 1
    else if (code <= 0x7ff) bytes += 2
    else if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < str.length) {
        const next = str.charCodeAt(i + 1)
        if (next >= 0xdc00 && next <= 0xdfff) {
          bytes += 4
          i++
          continue
        }
      }
      bytes += 3
    } else {
      bytes += 3
    }
  }
  return bytes
}

function measurePatchBytes(patch) {
  if (!patch) return 0
  return measureUtf8Bytes(JSON.stringify(patch))
}

function truncateUtf8DisplayName(name, maxBytes = MAX_RECENT_DISPLAY_NAME_BYTES) {
  if (typeof name !== 'string' || !name) return ''
  // Account for JSON escaping as well as UTF-8, and never cut a surrogate pair.
  const escaped = /["\\\u0000-\u001f]/.test(name)
  const bytesOf = escaped ? value => measureUtf8Bytes(JSON.stringify(value)) - 2 : measureUtf8Bytes
  if (bytesOf(name) <= maxBytes) return name
  const ellipsis = '…'
  let bytes = measureUtf8Bytes(ellipsis)
  let endIdx = 0
  for (const char of name) {
    bytes += bytesOf(char)
    if (bytes > maxBytes) break
    endIdx += char.length
  }
  return name.slice(0, endIdx) + ellipsis
}

function clonePlain(value) {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) {
    const out = new Array(value.length)
    for (let i = 0; i < value.length; i++) out[i] = clonePlain(value[i])
    return out
  }
  const out = {}
  const keys = Object.keys(value)
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]
    out[k] = clonePlain(value[k])
  }
  return out
}

function padName(sw) {
  return truncateUtf8DisplayName(sw.name, MAX_PAD_NAME_BYTES)
}

function describeUntouchableReason(sw, sessionStatus, labels) {
  if (sessionStatus === 'PAUSED') return '已暂停 · 请先继续训练'
  if (!sw) return '等待队员下水'
  if (sw.phase === 'WAIT_LANE') return '本趟已处理，' + labels.WAIT_LANE
  if (sw.phase === 'RESTING') return labels.RESTING + '，暂不可触壁'
  return UNTOUCHABLE_REASONS[sw.phase] || '当前不可触壁'
}

function describePadTimerLabel(sw, { isUnifiedRest, laneDone, hasResting, hasWaiting, allLanes } = {}) {
  if (sw) {
    if (sw.phase === 'SWIMMING') return '已游'
    if (sw.phase === 'RESTING') return '休余'
    if (sw.phase === 'WAITING') return '待发'
    if (sw.phase === 'WAIT_LANE') return allLanes ? '等全场' : '等道'
    if (sw.phase === 'DONE') return '完成'
    if (sw.phase === 'WITHDRAWN') return '退水'
    return ''
  }
  if (laneDone) return '完成'
  if (isUnifiedRest || hasResting) return '休余'
  if (hasWaiting) return '待发'
  return ''
}

function formatLaneLastArrival(laneStat) {
  if (!laneStat || !laneStat.lastAction) return ''
  const act = laneStat.lastAction
  if (act.status === RECORD_STATUS.VALID && Number.isSafeInteger(act.netMs)) {
    return `上位 ${padName(act)} ${formatDurationMs(act.netMs)}`
  }
  const valid = laneStat.lastValid
  if (valid && Number.isSafeInteger(valid.netMs)) {
    return `最近 ${padName(act)}跳过 · 有效 ${formatDurationMs(valid.netMs)}`
  }
  return `最近 ${padName(act)} 已跳过`
}

function buildRecordStatsIndex(records, fallbackDistance) {
  const perSwimmer = new Map()
  const perLane = new Map()
  let validCount = 0
  let skippedCount = 0
  let totalDistanceMeters = 0

  if (Array.isArray(records)) {
    for (let i = 0; i < records.length; i++) {
      const rec = records[i]
      if (!rec) continue
      const key = `${rec.laneNo}:${rec.slotId}`
      let item = perSwimmer.get(key)
      if (!item) {
        item = { vc: 0, lastNetMs: null }
        perSwimmer.set(key, item)
      }
      let laneStat = perLane.get(rec.laneNo)
      if (!laneStat) {
        laneStat = { lastAction: null, lastValid: null }
        perLane.set(rec.laneNo, laneStat)
      }
      laneStat.lastAction = rec
      if (rec.status === RECORD_STATUS.VALID && Number.isSafeInteger(rec.netMs)) {
        validCount++
        item.vc++
        item.lastNetMs = rec.netMs
        laneStat.lastValid = rec
        totalDistanceMeters += Number.isSafeInteger(rec.distanceMeters) && rec.distanceMeters > 0
          ? rec.distanceMeters
          : fallbackDistance
      } else if (rec.status === RECORD_STATUS.SKIPPED) {
        skippedCount++
      }
    }
  }

  const recent = []
  if (Array.isArray(records) && records.length > 0) {
    const start = Math.max(0, records.length - MAX_RECENT_RECORDS)
    for (let i = records.length - 1; i >= start; i--) {
      const rec = records[i]
      if (!rec) continue
      const isValid = rec.status === RECORD_STATUS.VALID && Number.isSafeInteger(rec.netMs)
      recent.push({
        k: rec.recordId || ('r-' + i),
        l: rec.laneNo,
        n: truncateUtf8DisplayName(rec.name),
        r: rec.round,
        v: isValid ? formatDurationMs(rec.netMs) : '跳过',
        s: isValid ? 0 : 1
      })
    }
  }

  return {
    perSwimmer,
    perLane,
    recent,
    sum: { vc: validCount, sc: skippedCount, dist: totalDistanceMeters }
  }
}

function pickAutoSwimmingInLane(lane) {
  if (!lane || !Array.isArray(lane.swimmers)) return null
  let best = null
  for (let i = 0; i < lane.swimmers.length; i++) {
    const sw = lane.swimmers[i]
    if (sw.phase !== 'SWIMMING') continue
    if (!best) {
      best = sw
      continue
    }
    const aStart = Number.isSafeInteger(sw.startMs) ? sw.startMs : Number.MAX_SAFE_INTEGER
    const bStart = Number.isSafeInteger(best.startMs) ? best.startMs : Number.MAX_SAFE_INTEGER
    if (aStart < bStart || (aStart === bStart && sw.order < best.order)) {
      best = sw
    }
  }
  return best
}

function resolveLaneTarget(lane, explicitLaneNo, explicitSlotId) {
  if (explicitSlotId && (explicitLaneNo === null || explicitLaneNo === undefined || explicitLaneNo === lane.laneNo)) {
    for (let i = 0; i < lane.swimmers.length; i++) {
      if (lane.swimmers[i].slotId === explicitSlotId) {
        return { swimmer: lane.swimmers[i], explicit: true }
      }
    }
    if (explicitLaneNo === lane.laneNo) {
      return { swimmer: null, explicit: true }
    }
  }
  return { swimmer: pickAutoSwimmingInLane(lane), explicit: false }
}

function resolveFocusSwimmer(lanes, focusLaneNo, focusSlotId) {
  const cleanSlotId = typeof focusSlotId === 'string' ? focusSlotId.trim() : ''
  if (cleanSlotId) {
    for (let i = 0; i < lanes.length; i++) {
      const lane = lanes[i]
      if (focusLaneNo !== null && focusLaneNo !== undefined && lane.laneNo !== focusLaneNo) continue
      for (let j = 0; j < lane.swimmers.length; j++) {
        if (lane.swimmers[j].slotId === cleanSlotId) {
          return { swimmer: lane.swimmers[j], explicit: true }
        }
      }
    }
    // P1-04: Explicit focus MUST NOT fall back to another swimming swimmer.
    return { swimmer: null, explicit: true }
  }

  // Auto-select earliest swimming swimmer in focus lane first, then across lanes.
  if (focusLaneNo !== null && focusLaneNo !== undefined) {
    for (let i = 0; i < lanes.length; i++) {
      if (lanes[i].laneNo === focusLaneNo) {
        const picked = pickAutoSwimmingInLane(lanes[i])
        if (picked) return { swimmer: picked, explicit: false }
        break
      }
    }
  }
  for (let i = 0; i < lanes.length; i++) {
    const picked = pickAutoSwimmingInLane(lanes[i])
    if (picked) return { swimmer: picked, explicit: false }
  }
  return { swimmer: null, explicit: false }
}

function computeLaneReminder(lane, config, activeMs, sessionStatus) {
  if (sessionStatus === 'IDLE' || lane.done) return { r: '', rk: '', rs: '' }

  if (config.restMode !== REST_MODES.INDIVIDUAL && lane.restUntilMs !== null) {
    const rem = Math.max(0, lane.restUntilMs - activeMs)
    return {
      r: rem === 0 && sessionStatus === 'RUNNING' ? 'GO' : formatTenths(rem),
      rk: 'rest',
      rs: formatWholeSeconds(rem)
    }
  }

  let minDueMs = Infinity
  let minPhase = ''
  let recentGo = false

  for (let i = 0; i < lane.swimmers.length; i++) {
    const sw = lane.swimmers[i]
    if ((sw.phase === 'WAITING' || sw.phase === 'RESTING') && sw.dueMs !== null) {
      if (sw.dueMs < minDueMs) {
        minDueMs = sw.dueMs
        minPhase = sw.phase
      }
    } else if (
      sessionStatus === 'RUNNING' &&
      sw.phase === 'SWIMMING' &&
      sw.startMs !== null &&
      activeMs >= sw.startMs &&
      activeMs - sw.startMs < GO_BANNER_WINDOW_MS
    ) {
      recentGo = true
    }
  }

  if (Number.isFinite(minDueMs)) {
    const rem = Math.max(0, minDueMs - activeMs)
    return {
      r: rem === 0 && sessionStatus === 'RUNNING' ? 'GO' : formatTenths(rem),
      rk: minPhase === 'RESTING' ? 'rest' : 'wait',
      rs: ''
    }
  }
  if (recentGo) return { r: 'GO', rk: 'go', rs: '' }
  return { r: '', rk: '', rs: '' }
}

function computeUrgentPrompt(state, lanes, config, activeMs, faultText) {
  if (faultText) {
    return { k: 'fault', l: 0, tx: faultText }
  }
  if (state.status === 'PAUSED') {
    return { k: 'paused', l: 0, tx: '训练已暂停，计时与倒计时已冻结' }
  }
  if (state.status !== 'RUNNING') {
    return { k: 'info', l: 0, tx: '' }
  }

  // Priority 1: Actual departure within 500ms (RUNNING only).
  let goBest = null
  let goCount = 0
  for (let i = 0; i < lanes.length; i++) {
    const lane = lanes[i]
    if (lane.done) continue
    for (let j = 0; j < lane.swimmers.length; j++) {
      const sw = lane.swimmers[j]
      if (
        sw.phase === 'SWIMMING' &&
        sw.startMs !== null &&
        activeMs >= sw.startMs &&
        activeMs - sw.startMs < GO_BANNER_WINDOW_MS
      ) {
        goCount++
        if (
          !goBest ||
          sw.startMs > goBest.startMs ||
          (sw.startMs === goBest.startMs && (lane.laneNo < goBest.laneNo || (lane.laneNo === goBest.laneNo && sw.order < goBest.order)))
        ) {
          goBest = { laneNo: lane.laneNo, name: sw.name, startMs: sw.startMs, order: sw.order }
        }
      }
    }
  }
  if (goBest) {
    const suffix = goCount > 1 ? ` 等${goCount}人` : ''
    return { k: 'go', l: goBest.laneNo, tx: `${goBest.laneNo}道 · ${padName(goBest)}${suffix} 出发！` }
  }

  // Priority 2: one pool-wide reminder in C, per-lane reminders in B.
  const allLanes = config.restMode === REST_MODES.ALL_LANES_SYNC
  let urgentLaneRest = null
  let urgentLaneRestCount = 0
  let nextLaneRest = null
  if (config.restMode !== REST_MODES.INDIVIDUAL) {
    for (let i = 0; i < lanes.length; i++) {
      const lane = lanes[i]
      if (lane.done || lane.restUntilMs === null) continue
      const rem = Math.max(0, lane.restUntilMs - activeMs)
      if (!nextLaneRest || rem < nextLaneRest.rem || (rem === nextLaneRest.rem && lane.laneNo < nextLaneRest.laneNo)) {
        nextLaneRest = { laneNo: lane.laneNo, rem }
      }
      if (rem <= URGENT_COUNTDOWN_MS) {
        urgentLaneRestCount++
        if (!urgentLaneRest || rem < urgentLaneRest.rem || (rem === urgentLaneRest.rem && lane.laneNo < urgentLaneRest.laneNo)) {
          urgentLaneRest = { laneNo: lane.laneNo, rem }
        }
      }
    }
  }
  if (urgentLaneRest) {
    if (allLanes) {
      return { k: 'lane_rest', l: 0, tx: `全场休息即将结束 ${formatTenths(urgentLaneRest.rem)}s` }
    }
    const suffix = urgentLaneRestCount > 1 ? ` 等${urgentLaneRestCount}道` : ''
    return {
      k: 'lane_rest',
      l: urgentLaneRest.laneNo,
      tx: `${urgentLaneRest.laneNo}道 单道休息即将结束 ${formatTenths(urgentLaneRest.rem)}s${suffix}`
    }
  }

  // Priority 3: Individual rest or stagger wait <= 3s.
  let urgentDepart = null
  let urgentDepartCount = 0
  let nextDepart = null
  let waitLaneNo = 0
  let hasSwimming = false

  for (let i = 0; i < lanes.length; i++) {
    const lane = lanes[i]
    if (lane.done) continue
    const isUnifiedRest = config.restMode !== REST_MODES.INDIVIDUAL && lane.restUntilMs !== null
    for (let j = 0; j < lane.swimmers.length; j++) {
      const sw = lane.swimmers[j]
      if (sw.phase === 'SWIMMING') {
        hasSwimming = true
      } else if (sw.phase === 'WAIT_LANE' && !waitLaneNo) {
        waitLaneNo = lane.laneNo
      } else if (!isUnifiedRest && (sw.phase === 'WAITING' || sw.phase === 'RESTING') && sw.dueMs !== null) {
        const rem = Math.max(0, sw.dueMs - activeMs)
        if (
          !nextDepart ||
          rem < nextDepart.rem ||
          (rem === nextDepart.rem && (lane.laneNo < nextDepart.laneNo || (lane.laneNo === nextDepart.laneNo && sw.order < nextDepart.order)))
        ) {
          nextDepart = { laneNo: lane.laneNo, name: sw.name, rem, order: sw.order, phase: sw.phase }
        }
        if (rem <= URGENT_COUNTDOWN_MS) {
          urgentDepartCount++
          if (
            !urgentDepart ||
            rem < urgentDepart.rem ||
            (rem === urgentDepart.rem && (lane.laneNo < urgentDepart.laneNo || (lane.laneNo === urgentDepart.laneNo && sw.order < urgentDepart.order)))
          ) {
            urgentDepart = { laneNo: lane.laneNo, name: sw.name, rem, order: sw.order }
          }
        }
      }
    }
  }

  if (urgentDepart) {
    const suffix = urgentDepartCount > 1 ? ` 等${urgentDepartCount}人` : ''
    return {
      k: 'depart',
      l: urgentDepart.laneNo,
      tx: `${urgentDepart.laneNo}道 · ${padName(urgentDepart)} 即将出发 ${formatTenths(urgentDepart.rem)}s${suffix}`
    }
  }

  // Non-urgent info summary (stable text > 3s so zero high-freq byte churn; WAIT_LANE never fabricates countdown).
  if (nextLaneRest) {
    if (allLanes) return { k: 'info', l: 0, tx: '全场休息中' }
    return { k: 'info', l: nextLaneRest.laneNo, tx: `${nextLaneRest.laneNo}道 单道休息中` }
  }
  if (nextDepart) {
    if (!hasSwimming && nextDepart.phase === 'RESTING') return { k: 'info', l: 0, tx: '个人休息中' }
    return { k: 'info', l: nextDepart.laneNo, tx: `下位发令：${nextDepart.laneNo}道 · ${padName(nextDepart)}` }
  }
  if (waitLaneNo) {
    if (allLanes) return { k: 'info', l: 0, tx: '等待全场齐边' }
    return { k: 'info', l: waitLaneNo, tx: `${waitLaneNo}道 等待同道齐边` }
  }
  if (hasSwimming) {
    return { k: 'info', l: 0, tx: '游进中 · 准备触壁计时' }
  }
  return { k: 'info', l: 0, tx: '训练进行中' }
}

function projectIntervalView(engineOrState, options = {}) {
  const state = engineOrState && typeof engineOrState.getState === 'function'
    ? engineOrState.getState()
    : engineOrState
  if (!state || !state.config) {
    throw new Error('缺少有效的间歇训练状态。')
  }

  const config = state.config
  const allLanes = config.restMode === REST_MODES.ALL_LANES_SYNC
  const unified = config.restMode !== REST_MODES.INDIVIDUAL
  const phaseLabels = phaseLabelsFor(config.restMode)
  const activeMs = Number.isSafeInteger(state.activeMs) && state.activeMs >= 0 ? state.activeMs : 0
  const lanes = Array.isArray(state.lanes) ? state.lanes.slice(0, 4) : []
  const { perSwimmer, perLane, recent, sum } = buildRecordStatsIndex(state.records, config.distanceMeters)

  const rawFocusLaneNo = Number.isSafeInteger(options.focusLaneNo) && options.focusLaneNo >= 1 && options.focusLaneNo <= lanes.length
    ? options.focusLaneNo
    : (lanes.length > 0 ? lanes[0].laneNo : 1)
  const rawFocusSlotId = typeof options.focusSlotId === 'string' ? options.focusSlotId.trim() : ''

  const focusRes = resolveFocusSwimmer(lanes, options.focusLaneNo ?? null, rawFocusSlotId)
  const focusSw = focusRes.swimmer
  const explicitFocus = focusRes.explicit
  const focusPadLaneNo = focusSw ? focusSw.laneNo : rawFocusLaneNo

  let focusTimer = ''
  if (focusSw) {
    if (focusSw.phase === 'SWIMMING' && focusSw.startMs !== null) {
      focusTimer = formatDurationMs(Math.max(0, activeMs - focusSw.startMs))
    } else if ((focusSw.phase === 'RESTING' || focusSw.phase === 'WAITING') && focusSw.dueMs !== null) {
      focusTimer = formatTenths(Math.max(0, focusSw.dueMs - activeMs)) + 's'
    }
  }

  const pads = []
  const laneElapsed = []

  const projectedLanes = lanes.map(lane => {
    const isUnifiedRest = unified && lane.restUntilMs !== null && !lane.done
    const laneStatus = state.status === 'IDLE'
      ? 'IDLE'
      : (lane.done ? 'DONE' : (isUnifiedRest ? 'REST' : 'ACTIVE'))
    const reminder = computeLaneReminder(lane, config, activeMs, state.clockFault ? 'PAUSED' : state.status)

    const swimmers = lane.swimmers.map(sw => {
      const recStat = perSwimmer.get(`${lane.laneNo}:${sw.slotId}`)
      let countdown = ''
      if (state.status !== 'IDLE' && !isUnifiedRest && (sw.phase === 'RESTING' || sw.phase === 'WAITING') && sw.dueMs !== null) {
        countdown = formatWholeSeconds(Math.max(0, sw.dueMs - activeMs))
      }
      let elapsed = ''
      // An automatic fallback pad may belong to a different lane with the same slot id.
      const usesFocusTimer = lane.laneNo === focusPadLaneNo && sw.slotId === focusSw?.slotId && sw.phase === 'SWIMMING'
      if (lane.laneNo === rawFocusLaneNo && !usesFocusTimer && sw.phase === 'SWIMMING' && sw.startMs !== null) {
        elapsed = formatDurationMs(Math.max(0, activeMs - sw.startMs))
      }
      return {
        id: sw.slotId,
        nm: sw.name,
        // Shared rounds and phase presentation are sent once, not repeated on 80 rows.
        rd: unified && !sw.withdrawn ? '' : `${sw.round}/${config.repetitions}`,
        ph: sw.phase,
        c: countdown,
        el: elapsed,
        lt: recStat && recStat.lastNetMs !== null ? formatDurationMs(recStat.lastNetMs) : '',
        vc: recStat ? recStat.vc : 0,
        wd: sw.withdrawn === true
      }
    })

    const laneTargetRes = resolveLaneTarget(lane, explicitFocus ? rawFocusLaneNo : null, explicitFocus ? rawFocusSlotId : '')
    const laneTarget = laneTargetRes.swimmer
    const lanePadOk = state.status === 'RUNNING' && Boolean(laneTarget) && laneTarget.phase === 'SWIMMING'
    const laneLastArrival = formatLaneLastArrival(perLane.get(lane.laneNo))
    const waitingForOthers = !lane.done && lane.swimmers.every(sw => sw.withdrawn || sw.phase === 'WAIT_LANE')
    const restingOnly = !lane.done && lane.swimmers.every(sw => sw.withdrawn || sw.phase === 'DONE' || sw.phase === 'RESTING')

    let padSub = ''
    if (state.status === 'PAUSED') {
      padSub = '已暂停'
    } else if (laneTarget && laneTarget.phase === 'SWIMMING') {
      // The button already carries its atomic round (rd). Render the suffix there.
      padSub = padName(laneTarget)
    } else if (laneTargetRes.explicit && laneTarget) {
      padSub = `${padName(laneTarget)} · ${describeUntouchableReason(laneTarget, state.status, phaseLabels)}`
    } else if (laneTargetRes.explicit) {
      padSub = '选中队员无效'
    } else if (lane.done) {
      padSub = '本道已完成'
    } else if (restingOnly) {
      padSub = phaseLabels.RESTING
    } else if (waitingForOthers) {
      padSub = phaseLabels.WAIT_LANE
    } else {
      padSub = '等待发令'
    }

    let laneHasResting = false
    let laneHasWaiting = false
    for (let i = 0; i < lane.swimmers.length; i++) {
      const ph = lane.swimmers[i].phase
      if (ph === 'RESTING') laneHasResting = true
      else if (ph === 'WAITING') laneHasWaiting = true
    }

    const padTimerLabel = describePadTimerLabel(laneTarget, {
      allLanes,
      isUnifiedRest,
      laneDone: lane.done,
      hasResting: laneHasResting,
      hasWaiting: laneHasWaiting
    })

    pads.push({
      no: lane.laneNo,
      bc: `iv-lane-badge-${lane.laneNo}`,
      ok: lanePadOk,
      id: laneTarget ? laneTarget.slotId : '',
      rd: laneTarget ? laneTarget.round : 0,
      tl: padTimerLabel,
      sub: padSub,
      la: laneLastArrival || '暂无到达'
    })

    let padTimerVal = ''
    if (laneTarget && laneTarget.phase === 'SWIMMING' && laneTarget.startMs !== null) {
      padTimerVal = formatElapsedCompact(Math.max(0, activeMs - laneTarget.startMs))
    } else if (
      laneTargetRes.explicit &&
      laneTarget &&
      (laneTarget.phase === 'RESTING' || laneTarget.phase === 'WAITING') &&
      laneTarget.dueMs !== null
    ) {
      padTimerVal = formatWholeSeconds(Math.max(0, laneTarget.dueMs - activeMs))
    }
    laneElapsed.push(padTimerVal)

    return {
      no: lane.laneNo,
      lb: lane.label || `${lane.laneNo}道`,
      rd: `${lane.round}/${config.repetitions}`,
      st: laneStatus,
      stLb: restingOnly ? phaseLabels.RESTING : (waitingForOthers ? phaseLabels.WAIT_LANE : LANE_STATUS_LABELS[laneStatus]),
      cls: LANE_STATUS_CLASSES[laneStatus] || 'iv-lane--idle',
      tc: `iv-lane-tone-${lane.laneNo}`,
      bc: `iv-lane-badge-${lane.laneNo}`,
      r: reminder.r,
      rk: reminder.rk,
      rs: reminder.rs,
      s: swimmers
    }
  })

  const faultText = state.clockFault
    ? (CLOCK_FAULT_LABELS[state.clockFault.code] || '时钟异常已冻结')
    : ''

  const urgent = computeUrgentPrompt(state, lanes, config, activeMs, faultText)

  const focusPadOk = state.status === 'RUNNING' && Boolean(focusSw) && focusSw.phase === 'SWIMMING'
  let focusPadTitle = '等待队员下水'
  if (state.status === 'PAUSED') {
    focusPadTitle = '已暂停 · 请先继续训练'
  } else if (focusSw && focusSw.phase === 'SWIMMING') {
    focusPadTitle = `触壁 · ${padName(focusSw)} 第${focusSw.round}/${config.repetitions}趟`
  } else if (explicitFocus && focusSw) {
    focusPadTitle = `${padName(focusSw)} · ${describeUntouchableReason(focusSw, state.status, phaseLabels)}`
  } else if (explicitFocus) {
    focusPadTitle = '当前选中队员无效，暂不可触壁'
  } else if (pads.length === 1 && state.status === 'RUNNING') {
    focusPadTitle = pads[0].sub
  }

  const focusLaneObj = lanes.find(l => l.laneNo === focusPadLaneNo) || null
  const focusIsUnifiedRest = Boolean(
    focusLaneObj &&
    unified &&
    focusLaneObj.restUntilMs !== null &&
    !focusLaneObj.done
  )
  let focusHasResting = false
  let focusHasWaiting = false
  if (focusLaneObj && Array.isArray(focusLaneObj.swimmers)) {
    for (let i = 0; i < focusLaneObj.swimmers.length; i++) {
      const ph = focusLaneObj.swimmers[i].phase
      if (ph === 'RESTING') focusHasResting = true
      else if (ph === 'WAITING') focusHasWaiting = true
    }
  }
  const focusTimerLabel = describePadTimerLabel(focusSw, {
    allLanes,
    isUnifiedRest: focusIsUnifiedRest,
    laneDone: Boolean(focusLaneObj && focusLaneObj.done),
    hasResting: focusHasResting,
    hasWaiting: focusHasWaiting
  })

  const fp = {
    ok: focusPadOk,
    l: focusPadLaneNo,
    id: focusSw ? focusSw.slotId : '',
    rd: focusSw ? focusSw.round : 0,
    tl: focusTimerLabel,
    ti: focusPadTitle,
    la: formatLaneLastArrival(perLane.get(focusPadLaneNo))
  }

  const visibleLane = lanes.find(l => l.laneNo === rawFocusLaneNo) || lanes[0] || null
  const visiblePhases = visibleLane && Array.isArray(visibleLane.swimmers)
    ? visibleLane.swimmers.map(sw => PHASE_CODES[sw.phase] || 'W')
    : []

  const cfgSum = `${config.laneCount}道 × ${config.repetitions}趟 × ${config.distanceMeters}m · 休${config.restSeconds}s`

  return {
    st: state.status,
    lb: SESSION_LABELS[state.status] || state.status,
    cls: SESSION_CLASSES[state.status] || 'iv-status--idle',
    mode: config.restMode,
    modeLb: REST_MODE_LABELS[config.restMode].title,
    repetitions: config.repetitions,
    phaseLabels,
    phaseClasses: PHASE_CLASSES,
    cfgSum,
    t: formatDurationMs(activeMs),
    f: focusTimer,
    fid: focusSw ? focusSw.slotId : '',
    fnm: focusSw ? padName(focusSw) : '',
    fl: rawFocusLaneNo,
    exF: explicitFocus,
    fault: faultText,
    canUndo: state.canUndo === true,
    rev: state.revision || 0,
    sv: state.scheduleVersion || 0,
    sum,
    u: urgent,
    fp,
    pads,
    e: laneElapsed,
    recent,
    vp: visiblePhases,
    ln: projectedLanes
  }
}

function collectDiff(prev, next, prefix, patch) {
  if (Object.is(prev, next)) return

  if (
    prev === null ||
    next === null ||
    typeof prev !== 'object' ||
    typeof next !== 'object' ||
    Array.isArray(prev) !== Array.isArray(next)
  ) {
    patch[prefix] = clonePlain(next)
    return
  }

  if (Array.isArray(next)) {
    if (prefix === 'recent' && prev.length < next.length) {
      for (let i = 0; i < prev.length; i++) {
        collectDiff(prev[i], next[i], `${prefix}[${i}]`, patch)
      }
      for (let i = prev.length; i < next.length; i++) {
        patch[`${prefix}[${i}]`] = clonePlain(next[i])
      }
      return
    }
    if (prev.length !== next.length) {
      patch[prefix] = clonePlain(next)
      return
    }
    if (prefix === 'vp') {
      let diffCount = 0
      for (let i = 0; i < next.length; i++) {
        if (prev[i] !== next[i]) diffCount++
      }
      if (diffCount === 0) return
      if (diffCount * 12 >= 6 + 4 * next.length) {
        patch[prefix] = next.slice()
        return
      }
      for (let i = 0; i < next.length; i++) {
        if (prev[i] !== next[i]) patch[`vp[${i}]`] = next[i]
      }
      return
    }
    for (let i = 0; i < next.length; i++) {
      collectDiff(prev[i], next[i], `${prefix}[${i}]`, patch)
    }
    return
  }

  const nextKeys = Object.keys(next)
  for (let i = 0; i < nextKeys.length; i++) {
    const key = nextKeys[i]
    const path = prefix ? `${prefix}.${key}` : key
    if (!Object.prototype.hasOwnProperty.call(prev, key)) {
      patch[path] = clonePlain(next[key])
    } else {
      collectDiff(prev[key], next[key], path, patch)
    }
  }

  const prevKeys = Object.keys(prev)
  for (let i = 0; i < prevKeys.length; i++) {
    const key = prevKeys[i]
    if (!Object.prototype.hasOwnProperty.call(next, key)) {
      const path = prefix ? `${prefix}.${key}` : key
      patch[path] = null
    }
  }
}

function diffView(prevView, nextView) {
  if (prevView === nextView) return null
  if (!isPlainObject(nextView)) {
    throw new Error('nextView 必须是对象。')
  }
  if (!isPlainObject(prevView)) {
    return clonePlain(nextView)
  }
  const patch = {}
  collectDiff(prevView, nextView, '', patch)
  return Object.keys(patch).length === 0 ? null : patch
}

function setByPath(target, path, value) {
  const tokens = []
  const re = /([^.[\]]+)|\[(\d+)\]/g
  let m
  while ((m = re.exec(path)) !== null) {
    tokens.push(m[1] !== undefined ? m[1] : Number(m[2]))
  }
  let cur = target
  for (let i = 0; i < tokens.length - 1; i++) {
    cur = cur[tokens[i]]
    if (!cur || typeof cur !== 'object') return
  }
  if (tokens.length > 0) {
    cur[tokens[tokens.length - 1]] = clonePlain(value)
  }
}

function resolveFocusSwimmerIndices(focusLaneIdx, prevView, nextView) {
  const indices = new Set()
  const focusLaneNo = focusLaneIdx + 1
  const swimmers = nextView?.ln?.[focusLaneIdx]?.s
  if (!Array.isArray(swimmers)) return indices
  const targetIds = new Set()
  if (prevView?.fp && prevView.fp.l === focusLaneNo && prevView.fp.id) targetIds.add(prevView.fp.id)
  if (nextView?.fp && nextView.fp.l === focusLaneNo && nextView.fp.id) targetIds.add(nextView.fp.id)
  if (targetIds.size === 0) return indices
  for (let i = 0; i < swimmers.length; i++) {
    if (targetIds.has(swimmers[i].id)) indices.add(i)
  }
  return indices
}

function buildPriorityUnits(patch, focusLaneIdx, deferredStreaks, context = null) {
  const prevView = context?.prevView || null
  const nextView = context?.nextView || null
  const laneSwitched = patch.fl !== undefined
  const focusSwIndices = resolveFocusSwimmerIndices(focusLaneIdx, prevView, nextView)

  const coreAtomicKeys = []
  const laneReminderKeys = []
  const vpKeys = []
  const visibleActiveTimerMap = new Map()
  const focusSwimmerCritMap = new Map()
  const visibleSwimmerCritMap = new Map()
  const visibleArrivalKeys = []
  const arrivalEchoKeys = []
  const recentWholeKeys = []
  const recentRowGroups = new Map()
  const laneHeaderGroups = new Map()
  const hiddenSwimmerGroups = new Map()
  const hiddenPhaseKeys = []
  const focusTimerKeys = []
  const otherTimerKeys = []
  const fallbackKeys = []

  const pushToMap = (map, idx, key) => {
    let list = map.get(idx)
    if (!list) {
      list = []
      map.set(idx, list)
    }
    list.push(key)
  }

  const allKeys = Object.keys(patch)
  for (let i = 0; i < allKeys.length; i++) {
    const k = allKeys[i]
    if (k === 'vp' || /^vp\[\d+\]$/.test(k)) {
      vpKeys.push(k)
      continue
    }
    const swMatch = /^(ln\[(\d+)\]\.s\[(\d+)\])\.(\w+)$/.exec(k)
    if (swMatch) {
      const groupId = swMatch[1]
      const laneIdx = Number(swMatch[2])
      const swIdx = Number(swMatch[3])
      const field = swMatch[4]
      const visible = laneIdx === focusLaneIdx
      if (!visible) {
        if (field === 'ph') {
          hiddenPhaseKeys.push(k)
          continue
        }
        if (field === 'c' || field === 'el') {
          otherTimerKeys.push(k)
          continue
        }
        let grp = hiddenSwimmerGroups.get(groupId)
        if (!grp) {
          grp = { laneIdx, keys: [] }
          hiddenSwimmerGroups.set(groupId, grp)
        }
        grp.keys.push(k)
        continue
      }

      if (field === 'lt' || field === 'vc') {
        visibleArrivalKeys.push(k)
        continue
      }

      const isFocusSw = focusSwIndices.has(swIdx)
      if (field === 'c' || field === 'el') {
        const prevVal = prevView?.ln?.[focusLaneIdx]?.s?.[swIdx]?.[field]
        const vpChanged = prevView && nextView
          ? prevView.vp?.[swIdx] !== nextView.vp?.[swIdx]
          : (patch.vp !== undefined || patch[`vp[${swIdx}]`] !== undefined || patch[groupId + '.ph'] !== undefined)
        const needsActiveNow = Boolean(patch[k]) && (
          laneSwitched ||
          prevVal === '' ||
          (prevVal === undefined && patch[groupId + '.ph'] !== undefined) ||
          vpChanged ||
          isFocusSw
        )
        if (needsActiveNow) {
          pushToMap(visibleActiveTimerMap, swIdx, k)
        } else if (isFocusSw) {
          pushToMap(focusSwimmerCritMap, swIdx, k)
        } else {
          focusTimerKeys.push(k)
        }
        continue
      }

      if (isFocusSw) {
        pushToMap(focusSwimmerCritMap, swIdx, k)
      } else {
        pushToMap(visibleSwimmerCritMap, swIdx, k)
      }
      continue
    }
    if (/^ln\[\d+\]\.(r|rk|rs)$/.test(k)) {
      laneReminderKeys.push(k)
      continue
    }
    const laneHdrMatch = /^ln\[(\d+)\]\./.exec(k)
    if (laneHdrMatch) {
      const laneIdx = Number(laneHdrMatch[1])
      let grp = laneHeaderGroups.get(laneIdx)
      if (!grp) {
        grp = { laneIdx, keys: [] }
        laneHeaderGroups.set(laneIdx, grp)
      }
      grp.keys.push(k)
      continue
    }
    if (k === 'ln') {
      fallbackKeys.push(k)
      continue
    }
    if (k === 'recent') {
      recentWholeKeys.push(k)
      continue
    }
    const recentAppendMatch = /^recent\[(\d+)\]$/.exec(k)
    if (recentAppendMatch) {
      const rowIdx = Number(recentAppendMatch[1])
      recentRowGroups.set(rowIdx, { rowIdx, isAppend: true, keys: [k] })
      continue
    }
    const recentFieldMatch = /^recent\[(\d+)\]\./.exec(k)
    if (recentFieldMatch) {
      const rowIdx = Number(recentFieldMatch[1])
      let grp = recentRowGroups.get(rowIdx)
      if (!grp) {
        grp = { rowIdx, isAppend: false, keys: [] }
        recentRowGroups.set(rowIdx, grp)
      }
      grp.keys.push(k)
      continue
    }
    if (k === 'sum' || /^sum\./.test(k) || k === 'fp.la' || /^pads\[\d+\]\.la$/.test(k)) {
      arrivalEchoKeys.push(k)
      continue
    }
    coreAtomicKeys.push(k)
  }

  const units = []
  // Priority 0 (strictly atomic): total clock + focus timer + urgent prompt + focus/per-lane core touch targets & state
  if (coreAtomicKeys.length > 0) {
    units.push({ priority: 0, atomic: true, kind: 'core', keys: coreAtomicKeys })
  }
  // Priority 1 (atomic across all lanes): strip countdown / GO reminders so no lane displays a stale countdown
  if (laneReminderKeys.length > 0) {
    units.push({ priority: 1, atomic: true, kind: 'lane_reminders', keys: laneReminderKeys })
  }
  // Priority 2a (atomic visible-lane phase + active timers): keeps visible lane phase and stopwatches in lockstep with fl/fp
  if (vpKeys.length > 0 || visibleActiveTimerMap.size > 0) {
    const syncKeys = vpKeys.slice()
    const orderedActiveIndices = Array.from(visibleActiveTimerMap.keys()).sort((a, b) => a - b)
    for (let i = 0; i < orderedActiveIndices.length; i++) {
      const keys = visibleActiveTimerMap.get(orderedActiveIndices[i])
      for (let j = 0; j < keys.length; j++) syncKeys.push(keys[j])
    }
    units.push({
      priority: 2,
      atomic: true,
      kind: 'visible_sync',
      keys: syncKeys,
      focusSwIndices,
      visibleActiveTimerMap,
      focusSwimmerCritMap,
      visibleSwimmerCritMap
    })
  }
  // Priority 2b: focus-involved swimmers' critical fields (old/new focus phase & round in lockstep with fp/f)
  if (focusSwimmerCritMap.size > 0) {
    const orderedFocus = Array.from(focusSwimmerCritMap.keys()).sort((a, b) => a - b)
    for (let i = 0; i < orderedFocus.length; i++) {
      const swIdx = orderedFocus[i]
      units.push({ priority: 2, atomic: true, kind: 'focus_swimmer', swIdx, keys: focusSwimmerCritMap.get(swIdx) })
    }
  }
  const focusLaneHdrs = []
  const otherLaneHdrs = []
  for (const grp of laneHeaderGroups.values()) {
    if (grp.laneIdx === focusLaneIdx) focusLaneHdrs.push(grp)
    else otherLaneHdrs.push(grp)
  }
  // Priority 2c: focused lane header (round/status pill) and visible lane remaining swimmer critical fields
  for (let i = 0; i < focusLaneHdrs.length; i++) {
    units.push({ priority: 2, atomic: true, kind: 'lane_header', keys: focusLaneHdrs[i].keys })
  }
  if (visibleSwimmerCritMap.size > 0) {
    const orderedVis = Array.from(visibleSwimmerCritMap.keys()).sort((a, b) => a - b)
    for (let i = 0; i < orderedVis.length; i++) {
      const swIdx = orderedVis[i]
      units.push({ priority: 2, atomic: true, kind: 'swimmer', swIdx, keys: visibleSwimmerCritMap.get(swIdx) })
    }
  }
  // Priority 2d: arrival echoes/summary, per-row recent ledger, and hidden lane headers/phases
  const allArrivalKeys = arrivalEchoKeys.concat(visibleArrivalKeys)
  if (allArrivalKeys.length > 0) {
    units.push({ priority: 2, atomic: true, kind: 'arrival_echo', keys: allArrivalKeys })
  }
  if (recentWholeKeys.length > 0) {
    units.push({ priority: 2, atomic: true, kind: 'recent_array', keys: recentWholeKeys })
  }
  if (recentRowGroups.size > 0) {
    const orderedRows = Array.from(recentRowGroups.values()).sort((a, b) => a.rowIdx - b.rowIdx)
    for (let i = 0; i < orderedRows.length; i++) {
      const row = orderedRows[i]
      units.push({
        priority: 2,
        atomic: true,
        kind: row.isAppend ? 'recent_append' : 'recent_row',
        keys: row.keys
      })
    }
  }
  for (let i = 0; i < otherLaneHdrs.length; i++) {
    units.push({ priority: 2, atomic: true, kind: 'lane_header', keys: otherLaneHdrs[i].keys })
  }
  for (const key of hiddenPhaseKeys) {
    units.push({ priority: 2, atomic: true, kind: 'swimmer', keys: [key] })
  }
  // P3: longest waiting first, always using the current frame's value.
  if (deferredStreaks) {
    focusTimerKeys.sort((a, b) => (deferredStreaks.get(b) || 0) - (deferredStreaks.get(a) || 0))
  }
  for (const key of focusTimerKeys) {
    units.push({ priority: 3, atomic: true, kind: 'timer', keys: [key] })
  }
  for (const grp of hiddenSwimmerGroups.values()) {
    units.push({ priority: 4, atomic: true, kind: 'swimmer', keys: grp.keys })
  }
  for (let i = 0; i < otherTimerKeys.length; i++) {
    units.push({ priority: 4, atomic: true, kind: 'timer', keys: [otherTimerKeys[i]] })
  }
  if (fallbackKeys.length > 0) {
    units.push({ priority: 5, atomic: false, kind: 'fallback', keys: fallbackKeys })
  }
  return units
}

function measureEntryBytes(key, value) {
  return measureUtf8Bytes(JSON.stringify(key)) + 1 + measureUtf8Bytes(JSON.stringify(value))
}

function measureUnitAloneBytes(patch, keys) {
  let bytes = 2 // '{}'
  for (let i = 0; i < keys.length; i++) {
    bytes += measureEntryBytes(keys[i], patch[keys[i]]) + (i > 0 ? 1 : 0)
  }
  return bytes
}

function packPatchWithinBudget(patch, maxBytes, focusLaneIdx = 0, options = null) {
  const totalBytes = measurePatchBytes(patch)
  if (totalBytes <= maxBytes) {
    return { budgeted: patch, deferredCount: 0 }
  }

  const starvedKeys = options && options.starvedKeys instanceof Set ? options.starvedKeys : null
  const prevView = options?.prevView || null
  const nextView = options?.nextView || null
  const safeUnitCap = Math.max(128, maxBytes - CORE_CLOCK_RESERVE_BYTES)

  const units = buildPriorityUnits(patch, focusLaneIdx, options?.deferredStreaks, { prevView, nextView })

  const budgeted = {}
  let currentBytes = 2 // '{}'
  let emittedCount = 0
  let deferredCount = 0
  let recentAppendBlocked = false
  const handledSwimmers = new Set()
  const deferredTimerSwimmers = new Set()

  for (let u = 0; u < units.length; u++) {
    const unit = units[u]
    if ((unit.kind === 'focus_swimmer' || unit.kind === 'swimmer') && unit.swIdx !== undefined) {
      if (handledSwimmers.has(unit.swIdx)) continue
      if (deferredTimerSwimmers.has(unit.swIdx)) {
        deferredCount += unit.keys.length
        continue
      }
    }

    if (!unit.atomic) {
      for (let i = 0; i < unit.keys.length; i++) {
        const k = unit.keys[i]
        const addBytes = measureEntryBytes(k, patch[k]) + (emittedCount > 0 ? 1 : 0)
        if (currentBytes + addBytes <= maxBytes) {
          budgeted[k] = patch[k]
          currentBytes += addBytes
          emittedCount++
        } else {
          deferredCount++
        }
      }
      continue
    }

    if (unit.kind === 'recent_append') {
      if (recentAppendBlocked) {
        deferredCount += unit.keys.length
        continue
      }
      const k = unit.keys[0]
      const addBytes = measureEntryBytes(k, patch[k]) + (emittedCount > 0 ? 1 : 0)
      if (currentBytes + addBytes <= maxBytes) {
        budgeted[k] = patch[k]
        currentBytes += addBytes
        emittedCount++
      } else {
        recentAppendBlocked = true
        deferredCount += unit.keys.length
      }
      continue
    }

    let unitBytes = 0
    for (let i = 0; i < unit.keys.length; i++) {
      const k = unit.keys[i]
      unitBytes += measureEntryBytes(k, patch[k]) + (emittedCount + i > 0 ? 1 : 0)
    }

    if (currentBytes + unitBytes <= maxBytes) {
      for (let i = 0; i < unit.keys.length; i++) {
        const k = unit.keys[i]
        budgeted[k] = patch[k]
      }
      currentBytes += unitBytes
      emittedCount += unit.keys.length
      continue
    }

    if (unit.kind === 'visible_sync') {
      // Whole-lane visible sync exceeded remaining budget (e.g. tight 4-lane burst departure frame).
      // Decompose into per-swimmer atomic pairs (focus first) so phase never flips without its active timer.
      const canDecomposeVp = Boolean(
        prevView && nextView &&
        Array.isArray(prevView.vp) && Array.isArray(nextView.vp) &&
        prevView.vp.length === nextView.vp.length
      )
      if (canDecomposeVp) {
        const candidateSet = new Set()
        for (let i = 0; i < nextView.vp.length; i++) {
          if (prevView.vp[i] !== nextView.vp[i]) candidateSet.add(i)
        }
        for (const swIdx of unit.visibleActiveTimerMap.keys()) candidateSet.add(swIdx)
        for (const swIdx of unit.focusSwimmerCritMap.keys()) candidateSet.add(swIdx)

        const orderedCandidates = Array.from(candidateSet).sort((a, b) => {
          const aFocus = unit.focusSwIndices.has(a) ? 0 : 1
          const bFocus = unit.focusSwIndices.has(b) ? 0 : 1
          return aFocus - bFocus || a - b
        })

        for (let i = 0; i < orderedCandidates.length; i++) {
          const swIdx = orderedCandidates[i]
          const entries = []
          if (prevView.vp[swIdx] !== nextView.vp[swIdx]) {
            entries.push([`vp[${swIdx}]`, nextView.vp[swIdx]])
          }
          const activeKeys = unit.visibleActiveTimerMap.get(swIdx)
          if (activeKeys) {
            for (let j = 0; j < activeKeys.length; j++) entries.push([activeKeys[j], patch[activeKeys[j]]])
          }
          const critKeys = unit.focusSwimmerCritMap.get(swIdx) || unit.visibleSwimmerCritMap.get(swIdx)
          if (critKeys) {
            for (let j = 0; j < critKeys.length; j++) entries.push([critKeys[j], patch[critKeys[j]]])
          }
          if (entries.length === 0) continue

          let pairBytes = 0
          for (let j = 0; j < entries.length; j++) {
            pairBytes += measureEntryBytes(entries[j][0], entries[j][1]) + (emittedCount + j > 0 ? 1 : 0)
          }
          if (currentBytes + pairBytes <= maxBytes) {
            for (let j = 0; j < entries.length; j++) {
              budgeted[entries[j][0]] = entries[j][1]
            }
            currentBytes += pairBytes
            emittedCount += entries.length
            handledSwimmers.add(swIdx)
          } else {
            deferredCount += entries.length
            if (activeKeys || prevView.vp[swIdx] !== nextView.vp[swIdx]) {
              deferredTimerSwimmers.add(swIdx)
            }
          }
        }
      } else {
        deferredCount += unit.keys.length
        for (const swIdx of unit.visibleActiveTimerMap.keys()) {
          deferredTimerSwimmers.add(swIdx)
        }
      }
      continue
    }

    const unitAloneBytes = measureUnitAloneBytes(patch, unit.keys)
    const isStarved = Boolean(starvedKeys && unit.keys.some(k => starvedKeys.has(k)))

    if (unit.kind === 'recent_array' && Array.isArray(patch.recent)) {
      if (emittedCount === 0 || unitAloneBytes > safeUnitCap || isStarved) {
        let bestPrefix = null
        let bestBytes = 0
        for (let m = patch.recent.length - 1; m >= 1; m--) {
          const slice = patch.recent.slice(0, m)
          const addBytes = measureEntryBytes('recent', slice) + (emittedCount > 0 ? 1 : 0)
          if (currentBytes + addBytes <= maxBytes) {
            bestPrefix = slice
            bestBytes = addBytes
            break
          }
        }
        if (bestPrefix) {
          budgeted.recent = bestPrefix
          currentBytes += bestBytes
          emittedCount++
          deferredCount += (patch.recent.length - bestPrefix.length)
          continue
        }
      }
      deferredCount += unit.keys.length
      continue
    }

    const allowDegrade = unit.priority >= 2 &&
      unit.kind !== 'swimmer' &&
      unit.kind !== 'focus_swimmer' &&
      unit.kind !== 'visible_sync' &&
      (emittedCount === 0 || unitAloneBytes > safeUnitCap || isStarved)

    if (allowDegrade) {
      for (let i = 0; i < unit.keys.length; i++) {
        const k = unit.keys[i]
        const addBytes = measureEntryBytes(k, patch[k]) + (emittedCount > 0 ? 1 : 0)
        if (currentBytes + addBytes <= maxBytes) {
          budgeted[k] = patch[k]
          currentBytes += addBytes
          emittedCount++
        } else {
          deferredCount++
        }
      }
    } else {
      deferredCount += unit.keys.length
    }
  }

  return { budgeted, deferredCount }
}

function createViewDiffer({ maxHighFreqBytes = DEFAULT_MAX_HIGH_FREQ_BYTES } = {}) {
  let committedView = null
  let lastDeferredCount = 0
  const deferredStreaks = new Map()

  function next(nextViewOrEngine, options) {
    const nextView = nextViewOrEngine && typeof nextViewOrEngine.getState === 'function'
      ? projectIntervalView(nextViewOrEngine, options)
      : (nextViewOrEngine && nextViewOrEngine.config && !Object.prototype.hasOwnProperty.call(nextViewOrEngine, 'ln')
        ? projectIntervalView(nextViewOrEngine, options)
        : nextViewOrEngine)

    if (!committedView) {
      committedView = clonePlain(nextView)
      lastDeferredCount = 0
      deferredStreaks.clear()
      return clonePlain(nextView)
    }

    const patch = diffView(committedView, nextView)
    if (!patch) {
      lastDeferredCount = 0
      deferredStreaks.clear()
      return null
    }

    // Unified running-state UTF-8 byte budget: covers normal 50ms ticks, revision-bumping burst departures, and touches.
    const enforceBudget = committedView.st === 'RUNNING' && nextView.st === 'RUNNING' && options?.bypassBudget !== true
    if (!enforceBudget || measurePatchBytes(patch) <= maxHighFreqBytes) {
      committedView = clonePlain(nextView)
      lastDeferredCount = 0
      deferredStreaks.clear()
      return patch
    }

    const starvedKeys = new Set()
    for (const [k, streak] of deferredStreaks.entries()) {
      if (streak >= STARVATION_STREAK_THRESHOLD) starvedKeys.add(k)
    }

    const focusLaneIdx = Math.max(0, (Number.isSafeInteger(nextView.fl) ? nextView.fl : 1) - 1)
    const { budgeted, deferredCount } = packPatchWithinBudget(
      patch,
      maxHighFreqBytes,
      focusLaneIdx,
      { starvedKeys, deferredStreaks, prevView: committedView, nextView }
    )
    lastDeferredCount = deferredCount

    const emittedKeys = Object.keys(budgeted)
    const emittedSet = new Set(emittedKeys)
    for (let i = 0; i < emittedKeys.length; i++) {
      const k = emittedKeys[i]
      setByPath(committedView, k, budgeted[k])
    }

    const patchKeys = Object.keys(patch)
    const patchKeySet = new Set(patchKeys)
    for (const existingKey of deferredStreaks.keys()) {
      if (!patchKeySet.has(existingKey) || emittedSet.has(existingKey)) {
        deferredStreaks.delete(existingKey)
      }
    }
    for (let i = 0; i < patchKeys.length; i++) {
      const k = patchKeys[i]
      if (!emittedSet.has(k)) {
        deferredStreaks.set(k, (deferredStreaks.get(k) || 0) + 1)
      }
    }

    return emittedKeys.length === 0 ? null : budgeted
  }

  function reset() {
    committedView = null
    lastDeferredCount = 0
    deferredStreaks.clear()
  }

  function getLastView() {
    return committedView ? clonePlain(committedView) : null
  }

  function hasDeferred() {
    return lastDeferredCount > 0
  }

  return {
    next,
    diff: next,
    reset,
    getLastView,
    hasDeferred
  }
}

module.exports = {
  REST_MODE_LABELS,
  phaseLabelsFor,
  SESSION_LABELS,
  PHASE_LABELS,
  LANE_STATUS_LABELS,
  CLOCK_FAULT_LABELS,
  UNTOUCHABLE_REASONS,
  DEFAULT_MAX_HIGH_FREQ_BYTES,
  projectIntervalView,
  diffView,
  createViewDiffer,
  measurePatchBytes,
  packPatchWithinBudget
}
