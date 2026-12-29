const { getNextNavMetrics } = require('../../utils/next-nav-metrics')
const { createClock } = require('../core/clock')
const { createDrillCues } = require('../audio/drill-cues')
const {
  authorize,
  permits,
  sameOwner,
  sameIdentity,
  emptyRosterPage,
  readRoster,
  verifyAthlete
} = require('../adapters/club-roster')
const {
  setAssistantAuthSession,
  clearAssistantAuthSession,
  consumeModeHandoffWithSession,
  claimAssistantAuthSession,
  markAssistantHidden,
  onAssistantPageUnload
} = require('../adapters/mode-handoff')
const { registerEmbeddedMode, isEmbeddedDrill, deepCloneData } = require('../adapters/mode-controller')
const { REST_MODES, VALID_REST_MODES, CONFIG_LIMITS, validateIntervalConfig } = require('./interval-config')
const { SESSION_STATUS, SWIMMER_PHASE, createIntervalEngine, restoreFromSnapshot } = require('./interval-engine')
const {
  formatDurationMs,
  summarizeIntervalRecords,
  exportIntervalSummaryText,
  exportIntervalCsv
} = require('./interval-records')
const { createIntervalStore } = require('./interval-store')
const { createViewDiffer, REST_MODE_LABELS, phaseLabelsFor } = require('./interval-view')
const {
  buildIntervalFormula,
  buildIntervalMoreSummary,
  getConfigV2Tip
} = require('../shared/config-v2')

const TICK_MS = 50
const RECHECK_MS = 60000
const MAX_TICK_PATCH_BYTES = 960
const MAX_PERSISTED_UNDO_ENTRIES = 5
const MAX_STORAGE_KEY_BYTES = 900 * 1024
const COUNTDOWN_SECONDS = [3, 2, 1]
const MOVE_LIMIT_PX = 12
const LANE_TOUCH_LOCK_TIMEOUT_MS = 250
const DISCLAIMER = '训练辅助记录，不计入正式成绩与 PB'

const DISTANCE_PRESETS = Object.freeze([25, 50, 100, 200, 400])
const REST_PRESETS = Object.freeze([10, 15, 20, 30, 45, 60])
const STAGGER_PRESETS = Object.freeze([0, 5, 10, 15])
const REST_WHEEL_MAX_MIN = Math.floor(CONFIG_LIMITS.MAX_REST_SECONDS / 60)
const REST_WHEEL_MIN_OPTIONS = Object.freeze(
  Array.from({ length: REST_WHEEL_MAX_MIN + 1 }, (_, i) => (i < 10 ? '0' + i : String(i)))
)
const REST_WHEEL_SEC_OPTIONS = Object.freeze(
  Array.from({ length: 60 }, (_, i) => (i < 10 ? '0' + i : String(i)))
)

function pad2(n) {
  return n < 10 ? '0' + n : String(n)
}

function formatRestMmSs(seconds) {
  const safe = clampInt(seconds, 0, 5999)
  return `${pad2(Math.floor(safe / 60))}:${pad2(safe % 60)}`
}

const V3_REST_MODE_META = Object.freeze({
  [REST_MODES.INDIVIDUAL]: Object.freeze({
    shortLabel: '个人休',
    desc: '触壁即开始休息'
  }),
  [REST_MODES.LANE]: Object.freeze({
    shortLabel: '单道休',
    desc: '每道末位触壁统一休息'
  }),
  [REST_MODES.ALL_LANES_SYNC]: Object.freeze({
    shortLabel: '全场休',
    desc: '全场末位触壁统一休息'
  })
})

function formatV3RestCompact(seconds) {
  const safe = clampInt(seconds, 0, 5999)
  return `${Math.floor(safe / 60)}:${pad2(safe % 60)}`
}

function formatV3RestFormulaToken(seconds) {
  const safe = clampInt(seconds, 0, 5999)
  if (safe < 60) return `歇${safe}s`
  return `歇${Math.floor(safe / 60)}:${pad2(safe % 60)}`
}

function isIntervalV3AdvancedDefault(draft) {
  if (!draft || typeof draft !== 'object') return true
  return (
    (draft.staggerCueMode || 'countdown_all') === 'countdown_all' &&
    draft.announceScore !== true &&
    draft.readyCue !== false
  )
}

function buildIntervalV3Display(draft) {
  const safe = draft && typeof draft === 'object' ? draft : createDefaultDraft()
  const mode = Object.prototype.hasOwnProperty.call(V3_REST_MODE_META, safe.restMode)
    ? safe.restMode
    : REST_MODES.INDIVIDUAL
  const meta = V3_REST_MODE_META[mode]
  return {
    v2RestCompactText: formatV3RestCompact(safe.restSeconds),
    v2FormulaRestToken: formatV3RestFormulaToken(safe.restSeconds),
    v2RestModeShort: meta.shortLabel,
    v2RestModeDesc: meta.desc,
    v2HasCustomDot: !isIntervalV3AdvancedDefault(safe)
  }
}

function clearedIntervalV3Display() {
  return {
    v2RestCompactText: '',
    v2FormulaRestToken: '',
    v2RestModeShort: '',
    v2RestModeDesc: '',
    v2HasCustomDot: false,
    v2ActionMenu: ''
  }
}

function evaluateRestWheel(minIdx, secIdx) {
  const m = clampInt(minIdx, 0, REST_WHEEL_MAX_MIN)
  const s = clampInt(secIdx, 0, 59)
  const totalSeconds = m * 60 + s
  const preview = formatRestMmSs(totalSeconds)
  if (totalSeconds < CONFIG_LIMITS.MIN_REST_SECONDS) {
    return {
      pickerValue: [m, s],
      totalSeconds,
      preview,
      valid: false,
      error: '固定休息最短为 00:05（5秒），有效范围 00:05–10:00'
    }
  }
  if (totalSeconds > CONFIG_LIMITS.MAX_REST_SECONDS) {
    return {
      pickerValue: [m, s],
      totalSeconds,
      preview,
      valid: false,
      error: '固定休息最长为 10:00（600秒），有效范围 00:05–10:00'
    }
  }
  return {
    pickerValue: [m, s],
    totalSeconds,
    preview,
    valid: true,
    error: ''
  }
}

function validateCustomDistanceInput(rawInput) {
  const raw = typeof rawInput === 'string'
    ? rawInput.trim()
    : (typeof rawInput === 'number' && Number.isFinite(rawInput) ? String(rawInput).trim() : '')
  if (!raw) {
    return {
      ok: false,
      meters: null,
      error: `请输入 ${CONFIG_LIMITS.MIN_DISTANCE_METERS}–${CONFIG_LIMITS.MAX_DISTANCE_METERS} 的正整数米数`
    }
  }
  if (!/^\d+$/.test(raw)) {
    return {
      ok: false,
      meters: null,
      error: `仅支持 ${CONFIG_LIMITS.MIN_DISTANCE_METERS}–${CONFIG_LIMITS.MAX_DISTANCE_METERS} 的正整数米数，不可含小数或符号`
    }
  }
  const meters = Number(raw)
  if (
    !Number.isSafeInteger(meters) ||
    meters < CONFIG_LIMITS.MIN_DISTANCE_METERS ||
    meters > CONFIG_LIMITS.MAX_DISTANCE_METERS
  ) {
    return {
      ok: false,
      meters: null,
      error: `单趟距离需在 ${CONFIG_LIMITS.MIN_DISTANCE_METERS}m 至 ${CONFIG_LIMITS.MAX_DISTANCE_METERS}m 之间`
    }
  }
  return { ok: true, meters, error: '' }
}

function extractTouchPoint(touch) {
  if (!touch || touch.identifier === undefined) return null
  const x = Number.isFinite(touch.clientX) ? touch.clientX : touch.pageX
  const y = Number.isFinite(touch.clientY) ? touch.clientY : touch.pageY
  return Number.isFinite(x) && Number.isFinite(y) ? { id: touch.identifier, x, y } : null
}

function isSameTouch(start, end) {
  return Boolean(start && end && start.id === end.id && Math.hypot(start.x - end.x, start.y - end.y) <= MOVE_LIMIT_PX)
}

function pickEarliestSwimming(lane) {
  if (!lane || !Array.isArray(lane.swimmers)) return null
  let best = null
  for (let i = 0; i < lane.swimmers.length; i++) {
    const sw = lane.swimmers[i]
    if (sw.phase !== SWIMMER_PHASE.SWIMMING) continue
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

function untouchableToastMessage(phase, restMode) {
  return {
    [SWIMMER_PHASE.WAITING]: '当前选中队员尚未出发，无法触壁',
    [SWIMMER_PHASE.RESTING]: '当前选中队员正在休息，无法触壁',
    [SWIMMER_PHASE.WAIT_LANE]: '本趟已处理，' + phaseLabelsFor(restMode).WAIT_LANE,
    [SWIMMER_PHASE.DONE]: '当前选中队员已完成全部趟次，无法触壁',
    [SWIMMER_PHASE.WITHDRAWN]: '当前选中队员已退水，无法触壁'
  }[phase] || '当前选中队员不可触壁'
}

function collectFinishLaneTargets(lane) {
  if (!lane || !Array.isArray(lane.swimmers)) return []
  return lane.swimmers
    .filter(s => s.phase === SWIMMER_PHASE.WAITING || s.phase === SWIMMER_PHASE.SWIMMING)
    .map(s => ({
      slotId: s.slotId,
      round: s.round,
      order: Number.isSafeInteger(s.order) ? s.order : 0,
      name: s.name || s.slotId
    }))
    .sort((a, b) => (
      a.slotId < b.slotId ? -1 : (a.slotId > b.slotId ? 1 : (a.round - b.round))
    ))
}

function sameFinishLaneTargets(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
  for (let i = 0; i < left.length; i++) {
    if (left[i].slotId !== right[i].slotId || left[i].round !== right[i].round) return false
  }
  return true
}

function formatFinishLaneSummary(targets) {
  if (!Array.isArray(targets) || targets.length === 0) return ''
  const ordered = targets
    .slice()
    .sort((a, b) => a.order - b.order || (a.slotId < b.slotId ? -1 : 1))
  const maxShown = 4
  const items = ordered.slice(0, maxShown).map(t => `${t.name}(第${t.round}趟)`)
  return ordered.length > maxShown ? `${items.join('、')} 等${ordered.length}人` : items.join('、')
}

function buildFinishLaneConfirm(laneNo, targets, { changed = false } = {}) {
  const pendingCount = targets.length
  const summary = formatFinishLaneSummary(targets)
  const prefix = changed ? '该道待收尾队员已变化，请核对后再次确认：' : ''
  const targetPart = summary ? `（${summary}）` : ''
  return {
    type: 'finishLane',
    laneNo,
    pendingCount,
    targets: targets.map(t => ({ slotId: t.slotId, round: t.round, name: t.name })),
    targetSummary: summary,
    title: changed ? '待收尾名单已变化，请再次确认' : '确认全道一键收尾',
    desc: `${prefix}确认对 ${laneNo}道 执行全道收尾？当前 ${pendingCount} 名未完成队员${targetPart}本趟将记为跳过。`
  }
}

function utf8ByteLength(str) {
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

function prepareSnapshotForStorage(rawSnapshot, {
  mode = 'active',
  maxBytes = MAX_STORAGE_KEY_BYTES,
  maxUndoEntries = MAX_PERSISTED_UNDO_ENTRIES,
  scopeKey = ''
} = {}) {
  if (!rawSnapshot || typeof rawSnapshot !== 'object') {
    return { ok: false, reason: 'INVALID_SNAPSHOT', bytes: 0, maxBytes, snapshot: null }
  }
  const overheadBytes = utf8ByteLength(scopeKey) + (mode === 'archive' ? 2048 : 1024)
  const prepared = Object.assign({}, rawSnapshot)
  if (mode === 'archive') {
    prepared.undoStack = []
  } else {
    const srcUndo = Array.isArray(rawSnapshot.undoStack) ? rawSnapshot.undoStack : []
    prepared.undoStack = maxUndoEntries > 0 && srcUndo.length > maxUndoEntries
      ? srcUndo.slice(-maxUndoEntries)
      : srcUndo.slice()
  }

  let snapshotBytes = utf8ByteLength(JSON.stringify(prepared))
  let estimatedBytes = snapshotBytes + overheadBytes

  while (estimatedBytes > maxBytes && prepared.undoStack.length > 0) {
    prepared.undoStack = prepared.undoStack.slice(1)
    snapshotBytes = utf8ByteLength(JSON.stringify(prepared))
    estimatedBytes = snapshotBytes + overheadBytes
  }

  if (estimatedBytes > maxBytes) {
    return {
      ok: false,
      reason: 'SNAPSHOT_TOO_LARGE',
      bytes: estimatedBytes,
      snapshotBytes,
      maxBytes,
      snapshot: prepared
    }
  }

  return {
    ok: true,
    snapshot: prepared,
    bytes: estimatedBytes,
    snapshotBytes,
    maxBytes
  }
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

function clampInt(value, min, max) {
  const n = Math.trunc(Number(value))
  if (!Number.isFinite(n)) return min
  if (n < min) return min
  if (n > max) return max
  return n
}

function parseIntDataset(raw, fallback = null) {
  if (typeof raw === 'number' && Number.isSafeInteger(raw)) return raw
  if (typeof raw === 'string' && /^-?\d+$/.test(raw.trim())) {
    const parsed = Number(raw.trim())
    if (Number.isSafeInteger(parsed)) return parsed
  }
  return fallback
}

function sameStringArray(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function sameTeamList(left, right) {
  const a = Array.isArray(left?.teams) ? left.teams.map(t => t.id).filter(Boolean).sort() : []
  const b = Array.isArray(right?.teams) ? right.teams.map(t => t.id).filter(Boolean).sort() : []
  return sameStringArray(a, b)
}

function resolveEffectiveTeamScope(auth) {
  if (!auth || auth.status !== 'allowed') return []
  const raw = Array.isArray(auth.teamScope)
    ? [...new Set(auth.teamScope.map(s => (typeof s === 'string' ? s.trim() : '')).filter(Boolean))].sort()
    : []
  const activeTeams = Array.isArray(auth.teams)
    ? [...new Set(
        auth.teams
          .filter(t => t && (!t.status || t.status === 'active') && !t.disabledAt)
          .map(t => (typeof t.id === 'string' ? t.id.trim() : ''))
          .filter(Boolean)
      )].sort()
    : []
  if (auth.role === 'coach') {
    if (raw.length === 0 || activeTeams.length === 0) return []
    const activeSet = new Set(activeTeams)
    return raw.filter(id => activeSet.has(id))
  }
  if (auth.role === 'clubAdmin') {
    if (raw.length > 0) return raw
    return activeTeams.length > 0 ? activeTeams : ['__club_admin__']
  }
  return []
}

function makeManualSwimmers(laneNo, count) {
  const safeCount = clampInt(count, CONFIG_LIMITS.MIN_SWIMMERS_PER_LANE, CONFIG_LIMITS.MAX_SWIMMERS_PER_LANE)
  const list = []
  for (let i = 0; i < safeCount; i++) {
    list.push({
      slotId: `L${laneNo}-S${i + 1}`,
      swimmerId: null,
      teamId: '',
      name: `${i + 1}号`,
      order: i
    })
  }
  return list
}

function createDefaultDraft() {
  return {
    restMode: REST_MODES.INDIVIDUAL,
    laneCount: 1,
    repetitions: 4,
    distanceMeters: 50,
    restSeconds: 20,
    staggerSeconds: 5,
    activeLaneNo: 1,
    staggerCueMode: 'countdown_all',
    announceScore: false,
    readyCue: true,
    lanes: [
      { laneNo: 1, label: '1道', swimmers: makeManualSwimmers(1, 2) }
    ]
  }
}

function emptyViewFields() {
  return {
    st: SESSION_STATUS.IDLE,
    lb: '未开始',
    cls: 'iv-status--idle',
    mode: REST_MODES.INDIVIDUAL,
    modeLb: '个人固定休息',
    repetitions: 0,
    phaseLabels: {},
    phaseClasses: {},
    cfgSum: '',
    t: '00:00.00',
    f: '',
    fid: '',
    fnm: '',
    fl: 1,
    exF: false,
    fault: '',
    canUndo: false,
    rev: 0,
    sv: 0,
    sum: { vc: 0, sc: 0, dist: 0 },
    u: null,
    fp: null,
    pads: [],
    e: [],
    recent: [],
    vp: [],
    ln: []
  }
}

function formatSavedWhen(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return ''
  const d = new Date(ms)
  const pad2 = n => (n < 10 ? '0' + n : String(n))
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

function buildSettlementProjection(source, archived = false) {
  const summary = summarizeIntervalRecords(source)
  const state = typeof source.getState === 'function' ? source.getState() : source
  const cfg = state.config
  const mode = REST_MODE_LABELS[cfg.restMode]
  const modeLabel = `配置${mode.code} · ${mode.title}`
  return {
    archived: Boolean(archived),
    sessionId: state.sessionId || '',
    modeLabel,
    configSummary: `${cfg.laneCount}道 × ${cfg.repetitions}趟 × ${cfg.distanceMeters}m · 休${cfg.restSeconds}s · 错峰${cfg.staggerSeconds}s`,
    totalTimeText: formatDurationMs(state.activeMs || 0) || '00:00.00',
    validCount: summary.overall.validCount,
    skippedCount: summary.overall.skippedCount,
    totalDistanceMeters: summary.overall.totalDistanceMeters,
    avgText: formatDurationMs(summary.overall.avgNetMs) || '--',
    fastestText: formatDurationMs(summary.overall.fastestMs) || '--',
    slowestText: formatDurationMs(summary.overall.slowestMs) || '--',
    lanes: summary.lanes.map(lane => ({
      laneNo: lane.laneNo,
      label: lane.label,
      validCount: lane.validCount,
      skippedCount: lane.skippedCount,
      totalDistanceMeters: lane.totalDistanceMeters,
      swimmers: lane.swimmers.map(sw => ({
        slotId: sw.slotId,
        name: sw.name,
        withdrawn: sw.withdrawn,
        validCount: sw.validCount,
        skippedCount: sw.skippedCount,
        totalDistanceMeters: sw.totalDistanceMeters,
        avgText: formatDurationMs(sw.avgNetMs) || '--',
        fastestText: formatDurationMs(sw.fastestMs) || '--',
        slowestText: formatDurationMs(sw.slowestMs) || '--'
      }))
    }))
  }
}

function createIntervalInitialData(templateData) {
  return deepCloneData(templateData && typeof templateData === 'object' ? templateData : {})
}

const intervalPage = {
  data: {
    navStyle: '',
    navTitleStyle: '',
    compact: false,
    capsuleLeft: 0,
    disclaimer: DISCLAIMER,
    silentCue: false,
    access: 'checking',
    loadingGuard: false,
    loadingTitle: '',
    loadingDesc: '',
    guardVisible: false,
    guardTitle: '',
    guardDesc: '',
    canRetryVerify: false,
    modeBlocked: false,
    notice: '',
    audioNote: '',
    storageError: '',
    storeProtected: false,
    confirmAbandon: false,
    pauseBanner: '',
    cfg: null,
    configModal: null,
    v2MoreOpen: false,
    v2InfoVisible: false,
    v2InfoKey: '',
    v2InfoTitle: '',
    v2InfoLines: [],
    v2RestCompactText: '',
    v2FormulaRestToken: '',
    v2RestModeShort: '',
    v2RestModeDesc: '',
    v2HasCustomDot: false,
    v2ActionMenu: '',
    restMinOptions: REST_WHEEL_MIN_OPTIONS.slice(),
    restSecOptions: REST_WHEEL_SEC_OPTIONS.slice(),
    recovery: null,
    settlement: null,
    manageOpen: false,
    manageLaneNo: 1,
    manageSlotId: '',
    manageState: null,
    manageConfirm: null,
    historyOpen: false,
    hasHistory: false,
    historyList: [],
    historyDetail: null,
    historyDetailTitle: '',
    rosterOpen: false,
    rosterTargetLane: 0,
    rosterTargetSlotId: '',
    rosterTargetOrder: 0,
    rosterTargetBound: false,
    rosterTargetName: '',
    teamOptions: [],
    hasTeams: false,
    rosterTeamId: '',
    rosterTeamIndex: 0,
    rosterQuery: '',
    rosterRows: [],
    hasRosterRows: false,
    rosterBusy: false,
    rosterMore: false,
    matching: false,
    rosterNote: '',
    ...emptyViewFields()
  },

  onLoad(options) {
    this._visible = false
    this._unloading = false
    this._unloaded = false
    this._leavingAssistant = false
    this._epoch = 0
    this._authRound = 0
    this._generation = 0
    this._leaveGen = 0
    this._approvedHostBack = null

    this._auth = null
    this._owner = null
    this._ownerRole = ''
    this._ownerTeamScope = null
    this._store = null
    this._storeProtected = false
    this._storageError = ''
    this._storageFailureKind = ''
    this._pendingArchiveSnapshot = null
    this._lastSavedSessionId = ''
    this._lastSavedRevision = -1
    this._leaveModalOpen = false
    this._deniedReason = ''

    this._authorization = null
    this._authorizationMeta = null
    this._authVerifiedAt = 0
    this._authExpiresAt = 0
    this._recheckTimer = null
    this._handoffExpiryTimer = null
    this._handoffAuthExpiresAt = 0
    this._handoffSessionGeneration = 0
    this._handoffRelayFromLoad = null
    this._handoffPreview = false
    this._relayedAuthActive = false

    this._draft = createDefaultDraft()
    this._configModal = null
    this._configModalGen = 0
    this._pendingRecovery = null
    this._engine = null
    this._clock = null
    this._viewDiffer = null
    this._deferredTickPatch = null
    this._tickTimer = null
    this._lastGoMs = -1
    this._lastCountdownMs = -1
    this._focusLaneNo = 1
    this._focusSlotId = ''
    this._archivedSessionId = ''
    this._saving = false
    this._exporting = false
    this._matching = false
    this._notice = ''
    this._audioNote = ''
    this._pauseBanner = ''
    this._confirmAbandon = false

    this._rosterRequest = 0
    this._rosterTarget = null
    this._rosterRows = []
    this._rosterPage = emptyRosterPage()
    this._historyDetailSnapshot = null
    this._historyDetailEntry = null
    this._padContacts = new Map()
    this._laneTouchLocks = new Map()
    this._laneTouchLockSeq = 0
    this._manageLaneNo = 1
    this._manageSlotId = ''
    this._manageConfirm = null

    const embeddedLoad = isEmbeddedDrill(this)
    const validRouteMode = options?.mode === 'interval'
    this._modeBlocked = !embeddedLoad || !validRouteMode
    this._modeBlockedNote = this._modeBlocked ? '请从训练助手顶部进入间歇模式。' : ''

    const expectedLoadHandoff = embeddedLoad ? this._hostExpectedHandoff : undefined
    if (!this._modeBlocked && expectedLoadHandoff) {
      const consumed = consumeModeHandoffWithSession('interval', expectedLoadHandoff)
      if (consumed &&
        consumed.ticket === expectedLoadHandoff.ticket &&
        (expectedLoadHandoff.sessionGeneration > 0
          ? consumed.sessionGeneration === expectedLoadHandoff.sessionGeneration
          : !consumed.sessionGeneration)) {
        if (consumed.sessionGeneration > 0) {
          this._handoffRelayFromLoad = consumed
        } else {
          this._handoffPreview = true
        }
      }
    }

    this._drillCues = createDrillCues(wx, {
      onVoiceError: () => {
        if (!this._unloading && this._visible) {
          this._audioNote = '当前设备暂无法播放提示音，视觉倒计时继续运行。'
          this.setData({ audioNote: this._audioNote })
        }
      }
    })
    this._measure()
    this._publishGuardState()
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
      if (info.windowWidth && menu?.left) {
        capsuleLeft = Math.max(0, Math.ceil(info.windowWidth - menu.left))
      }
    } catch (err) { /* Safe fallback margins. */ }
    this._compact = compact
    const overhang = Math.max(0, (44 - metrics.menuHeight) / 2)
    if (!this._unloading && !this._unloaded) {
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
      this._handoffPreview = false
    } else if (!this._modeBlocked && !this._engine && embeddedShow && expectedShowHandoff) {
      const consumed = consumeModeHandoffWithSession('interval', expectedShowHandoff)
      if (consumed &&
        consumed.ticket === expectedShowHandoff.ticket &&
        (expectedShowHandoff.sessionGeneration > 0
          ? consumed.sessionGeneration === expectedShowHandoff.sessionGeneration
          : !consumed.sessionGeneration)) {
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

    if (relayProof && !this._modeBlocked && !this._engine) {
      const proofMatchesOwner = !embeddedShow || Boolean(
        expectedShowHandoff &&
        expectedShowHandoff.sessionGeneration > 0 &&
        relayProof.ticket === expectedShowHandoff.ticket &&
        relayProof.sessionGeneration === expectedShowHandoff.sessionGeneration
      )
      const relayed = proofMatchesOwner ? claimAssistantAuthSession('interval', relayProof) : null
      if (relayed && relayed.auth && (!embeddedShow || relayed.sessionGeneration === expectedShowHandoff.sessionGeneration)) {
        const remainingMs = Number.isFinite(relayed.expiresAt) ? relayed.expiresAt - Date.now() : 0
        if (remainingMs > 0) {
          this._handoffSessionGeneration = relayed.sessionGeneration
          this._relayedAuthActive = true
          this._armHandoffExpiry(relayed.expiresAt)
          this._applyAuthorization(relayed.auth, { fromRelay: true })
        } else {
          this._handoffSessionGeneration = 0
        }
      } else {
        this._handoffSessionGeneration = 0
      }
    }

    this._drillCues?.setInterrupted(false)
    this._audioNote = ''
    if (!this._modeBlocked && !this._keepScreenRequested) {
      this._keepScreenRequested = true
      try { wx.setKeepScreenOn?.({ keepScreenOn: true, fail() {} }) } catch (err) { /* Optional. */ }
    }
    this._watchDevice()
    if (!this._relayedAuthActive) this._publishGuardState()
    this._verifyAuthorization()
    this._resetRecheckTimer()
  },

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
      markAssistantHidden({ mode: 'interval', sessionGeneration: this._handoffSessionGeneration })
      if (this._engine && this._engine.getState().status === SESSION_STATUS.RUNNING) {
        this._pauseEngineSafe('background')
        this._pauseBanner = '后台已自动暂停，请确认后继续训练。'
      }
    } catch (err) {
      /* Cleanup below MUST run unconditionally. */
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
      this._authVerifiedAt = 0
      this._authExpiresAt = 0
      this._handoffPreview = false
      this._handoffRelayFromLoad = null
      this._relayedAuthActive = false
      this._clearHandoffExpiryTimer()
      this._handoffAuthExpiresAt = 0
      this._stopTickTimer()
      this._drillCues?.stopAll()
      this._drillCues?.release()
      this._unwatchDevice()
      clearInterval(this._recheckTimer)
      this._recheckTimer = null
      this._clearSensitiveRuntimeState({ keepEngine: true })
      if (!this._unloading && !this._unloaded) {
        this._publishGuardState()
      }
    }
  },

  onUnload() {
    if (this._unloaded) return
    this._unloading = true
    this._unloaded = true
    this._leaveGen = (this._leaveGen || 0) + 1
    onAssistantPageUnload({ mode: 'interval', sessionGeneration: this._handoffSessionGeneration })
    this._handoffSessionGeneration = 0
    this._handoffRelayFromLoad = null
    this._relayedAuthActive = false
    this._clearHandoffExpiryTimer()
    this._handoffAuthExpiresAt = 0
    try {
      this.onHide()
    } catch (err) {
      /* Unconditional teardown below. */
    } finally {
      if (this._keepScreenRequested) {
        this._keepScreenRequested = false
        try { wx.setKeepScreenOn?.({ keepScreenOn: false, fail() {} }) } catch (err) { /* Optional. */ }
      }
      this._stopTickTimer()
      clearInterval(this._recheckTimer)
      this._recheckTimer = null
      this._unwatchDevice()
      this._drillCues?.release()
      this._drillCues?.close()
      this._store = null
      this._engine = null
      this._clock = null
      this._viewDiffer = null
      this._pendingRecovery = null
      this._owner = null
      this._ownerRole = ''
      this._ownerTeamScope = null
      this._auth = null
      this._authVerifiedAt = 0
      this._authExpiresAt = 0
      this._authorization = null
      this._authorizationMeta = null
      this._approvedHostBack = null
      this._storeProtected = false
      this._storageError = ''
      this._storageFailureKind = ''
      this._pendingArchiveSnapshot = null
      this._lastSavedSessionId = ''
      this._lastSavedRevision = -1
      this._leaveModalOpen = false
      this._confirmAbandon = false
      this._deniedReason = ''
      this._draft = createDefaultDraft()
      this._clearSensitiveRuntimeState({ keepEngine: false })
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
      this._audioNote = '音频被系统中断，视觉倒计时继续运行。'
      this.setData({ audioNote: this._audioNote })
    }
    this._interruptionEnded = () => {
      if (!this._visible) return
      this._drillCues?.setInterrupted(false)
      this._audioNote = ''
      if (this._hasScope() && !this._modeBlocked) this._configureAudio()
      this.setData({ audioNote: '' })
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

  _resetRecheckTimer() {
    clearInterval(this._recheckTimer)
    this._recheckTimer = null
    if (this._visible && !this._unloading && !this._unloaded && !this._hostDetached && !this._leavingAssistant) {
      this._recheckTimer = setInterval(() => this._verifyAuthorization(), RECHECK_MS)
    }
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
      if (!this._visible || this._unloading || this._unloaded || this._epoch !== epoch) return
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

  _hasScope() {
    return Boolean(
      this._auth?.status === 'allowed' &&
      this._owner &&
      this._store &&
      Array.isArray(this._ownerTeamScope) &&
      this._ownerTeamScope.length > 0 &&
      sameOwner(this._owner, this._auth)
    )
  },

  _canOperate() {
    if (!this._visible || this._unloading || this._unloaded || this._hostDetached || this._leavingAssistant || this._modeBlocked) {
      return false
    }
    if (!this._enforceRelayedAuthFreshness()) return false
    return this._hasScope()
  },

  onVerify() {
    if (!this._visible || this._unloading || this._unloaded || this._hostDetached ||
      this._leavingAssistant || this._modeBlocked) return
    if (this._authorization && this._authorizationMeta?.epoch === this._epoch) return this._authorization
    return this._verifyAuthorization()
  },

  async _verifyAuthorization() {
    if (!this._visible || this._unloading || this._unloaded || this._hostDetached) return null
    if (this._authorization && this._authorizationMeta?.epoch === this._epoch) {
      return this._authorization
    }
    const epoch = this._epoch
    const current = () => this._visible && !this._leavingAssistant && !this._unloading &&
      !this._unloaded && !this._hostDetached && this._epoch === epoch
    const meta = { epoch }
    const pending = (async () => {
      let auth
      try { auth = await authorize(current) } catch (err) { auth = { status: 'unknown' } }
      if (!auth || !current()) return null
      this._applyAuthorization(auth, { fromRelay: false })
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

  _pauseEngineSafe(reason, { background = false } = {}) {
    if (!this._engine) return
    const curState = this._engine.getState()
    if (curState.status !== SESSION_STATUS.RUNNING) return
    let targetMs = curState.activeMs
    let fault = null
    if (this._clock) {
      try {
        const sample = this._clock.sample({ background })
        if (sample.fault) {
          fault = sample.fault
        } else if (Number.isSafeInteger(sample.time) && sample.time >= curState.activeMs) {
          targetMs = sample.time
        }
      } catch (err) {
        fault = 'clock-gap'
      }
    }
    const res = this._engine.pause(targetMs, { reason, fault })
    this._stopTickTimer()
    this._drillCues?.stopAll()
    if (res.finished || this._engine.getState().status === SESSION_STATUS.FINISHED) {
      this._saveSnapshotSafe()
    } else {
      this._saveSnapshotSafe()
    }
  },

  _detachScopeAndWipe(pauseReason) {
    this._stopTickTimer()
    this._drillCues?.stopAll()
    this._drillCues?.release()
    if (this._engine && this._owner && this._store) {
      if (this._engine.getState().status === SESSION_STATUS.RUNNING) {
        this._pauseEngineSafe(pauseReason)
      } else {
        this._saveSnapshotSafe()
      }
    }
    this._store = null
    this._owner = null
    this._ownerRole = ''
    this._ownerTeamScope = null
    this._engine = null
    this._clock = null
    this._viewDiffer = null
    this._pendingRecovery = null
    this._archivedSessionId = ''
    this._storeProtected = false
    this._storageError = ''
    this._storageFailureKind = ''
    this._pendingArchiveSnapshot = null
    this._lastSavedSessionId = ''
    this._lastSavedRevision = -1
    this._leaveModalOpen = false
    this._confirmAbandon = false
    this._pauseBanner = ''
    this._draft = createDefaultDraft()
    this._resetConfigModalState()
    this._clearSensitiveRuntimeState({ keepEngine: false })
  },

  _clearDraftImportedNames() {
    if (!this._draft || !Array.isArray(this._draft.lanes)) return
    for (let i = 0; i < this._draft.lanes.length; i++) {
      const lane = this._draft.lanes[i]
      if (!lane) continue
      const count = Array.isArray(lane.swimmers) ? lane.swimmers.length : CONFIG_LIMITS.MIN_SWIMMERS_PER_LANE
      lane.swimmers = makeManualSwimmers(lane.laneNo || (i + 1), count)
    }
  },

  _handleRosterAuthChanged({ triggerReverify = true } = {}) {
    clearAssistantAuthSession()
    this._handoffSessionGeneration = 0
    this._clearHandoffExpiryTimer()
    this._handoffAuthExpiresAt = 0
    this._relayedAuthActive = false
    this._epoch++
    this._authRound++
    this._authorization = null
    this._authorizationMeta = null
    this._clearDraftImportedNames()
    this._closeModalsSilently()
    this._applyAuthorization({ status: 'unknown' })
    if (triggerReverify && this._visible && !this._unloading && !this._unloaded && !this._hostDetached) {
      this._verifyAuthorization()
    }
  },

  _clearSensitiveRuntimeState({ keepEngine = false } = {}) {
    this._resetConfigModalState()
    this._rosterRequest++
    this._rosterTarget = null
    this._matching = false
    this._exporting = false
    this._confirmAbandon = false
    this._leaveModalOpen = false
    this._rosterRows = []
    this._rosterPage = emptyRosterPage()
    this._historyDetailSnapshot = null
    this._historyDetailEntry = null
    this._padContacts?.clear()
    this._clearLaneTouchLocks()
    this._manageLaneNo = 1
    this._manageSlotId = ''
    this._manageConfirm = null
    this._viewDiffer = null
    this._deferredTickPatch = null
    this._lastGoMs = -1
    this._lastCountdownMs = -1

    const cleared = {
      cfg: null,
      configModal: null,
      v2MoreOpen: false,
      v2InfoVisible: false,
      v2InfoKey: '',
      v2InfoTitle: '',
      v2InfoLines: [],
      ...clearedIntervalV3Display(),
      recovery: null,
      settlement: null,
      confirmAbandon: false,
      manageOpen: false,
      manageLaneNo: 1,
      manageSlotId: '',
      manageState: null,
      manageConfirm: null,
      historyOpen: false,
      hasHistory: false,
      historyList: [],
      historyDetail: null,
      historyDetailTitle: '',
      rosterOpen: false,
      rosterTargetLane: 0,
      rosterTargetSlotId: '',
      rosterTargetOrder: 0,
      rosterTargetBound: false,
      rosterTargetName: '',
      teamOptions: [],
      hasTeams: false,
      rosterTeamId: '',
      rosterTeamIndex: 0,
      rosterQuery: '',
      rosterRows: [],
      hasRosterRows: false,
      rosterBusy: false,
      rosterMore: false,
      matching: false,
      rosterNote: '',
      ...emptyViewFields()
    }
    if (!keepEngine) {
      this._engine = null
      this._clock = null
      this._draft = createDefaultDraft()
    }
    if (this._unloading || this._unloaded) {
      Object.assign(this.data, cleared)
    } else {
      this.setData(cleared)
    }
  },

  _closeModalsSilently() {
    this._resetConfigModalState()
    this._rosterRequest++
    this._rosterTarget = null
    this._matching = false
    this._rosterRows = []
    this._rosterPage = emptyRosterPage()
    this._historyDetailSnapshot = null
    this._historyDetailEntry = null
    this._padContacts?.clear()
    this._clearLaneTouchLocks()
    this._manageLaneNo = 1
    this._manageSlotId = ''
    this._manageConfirm = null
    const patch = {
      configModal: null,
      v2ActionMenu: '',
      v2InfoVisible: false,
      v2InfoKey: '',
      v2InfoTitle: '',
      v2InfoLines: [],
      manageOpen: false,
      manageLaneNo: 1,
      manageSlotId: '',
      manageState: null,
      manageConfirm: null,
      historyOpen: false,
      historyList: [],
      historyDetail: null,
      historyDetailTitle: '',
      rosterOpen: false,
      rosterTargetLane: 0,
      rosterTargetSlotId: '',
      rosterTargetOrder: 0,
      rosterTargetBound: false,
      rosterTargetName: '',
      teamOptions: [],
      hasTeams: false,
      rosterTeamId: '',
      rosterTeamIndex: 0,
      rosterQuery: '',
      rosterRows: [],
      hasRosterRows: false,
      rosterBusy: false,
      rosterMore: false,
      matching: false,
      rosterNote: ''
    }
    if (this._unloading || this._unloaded) Object.assign(this.data, patch)
    else this.setData(patch)
  },

  _applyAuthorization(auth, { fromRelay = false } = {}) {
    this._handoffPreview = false
    this._handoffRelayFromLoad = null
    const prior = this._auth

    let effectiveAuth = auth
    let deniedReason = ''
    if (auth?.status === 'allowed') {
      const scopeTeams = resolveEffectiveTeamScope(auth)
      if (scopeTeams.length === 0) {
        effectiveAuth = { status: 'denied' }
        deniedReason = '当前账号未分配有效执教队伍，暂无法使用间歇模式。'
      }
    }

    const nextTeamScope = effectiveAuth?.status === 'allowed' ? resolveEffectiveTeamScope(effectiveAuth) : []
    const identityOrTeamsChanged = !sameIdentity(prior, effectiveAuth) || !sameTeamList(prior, effectiveAuth)
    const isSamePermissionRenewal = Boolean(
      !fromRelay &&
      prior?.status === 'allowed' &&
      effectiveAuth?.status === 'allowed' &&
      !identityOrTeamsChanged &&
      !this._modeBlocked &&
      this._hasScope() &&
      sameOwner(this._owner, effectiveAuth) &&
      this._ownerRole === effectiveAuth.role &&
      sameStringArray(this._ownerTeamScope, nextTeamScope) &&
      this.data.access === 'allowed' &&
      !this.data.guardVisible
    )

    let storedSession = null
    if (!fromRelay) {
      this._clearHandoffExpiryTimer()
      this._handoffAuthExpiresAt = 0
      this._relayedAuthActive = false
      const mayEstablishRelay = !this._leavingAssistant && this._visible && !this._unloading && !this._unloaded
      if (mayEstablishRelay && effectiveAuth?.status === 'allowed' && (prior?.status !== 'allowed' || !identityOrTeamsChanged)) {
        storedSession = setAssistantAuthSession(effectiveAuth, {
          mode: 'interval',
          preserveGeneration: prior && !identityOrTeamsChanged ? this._handoffSessionGeneration : 0
        })
        this._handoffSessionGeneration = storedSession ? storedSession.sessionGeneration : 0
      } else {
        clearAssistantAuthSession()
        this._handoffSessionGeneration = 0
      }
    }

    if (identityOrTeamsChanged) {
      this._closeModalsSilently()
    }

    if (effectiveAuth?.status === 'allowed') {
      if (isSamePermissionRenewal) {
        const now = Date.now()
        this._auth = effectiveAuth
        this._deniedReason = ''
        this._authVerifiedAt = storedSession ? storedSession.verifiedAt : now
        this._authExpiresAt = storedSession ? storedSession.expiresAt : (now + RECHECK_MS)
        this._resetRecheckTimer()
        return
      }
      const scopeChanged = Boolean(
        this._owner &&
        (!sameOwner(this._owner, effectiveAuth) ||
          this._ownerRole !== effectiveAuth.role ||
          !sameStringArray(this._ownerTeamScope, nextTeamScope))
      )
      if (scopeChanged) {
        this._detachScopeAndWipe('auth-scope-changed')
      }
      this._auth = effectiveAuth
      this._authRound++
      this._deniedReason = ''
      if (!fromRelay) {
        const now = Date.now()
        this._authVerifiedAt = storedSession ? storedSession.verifiedAt : now
        this._authExpiresAt = storedSession ? storedSession.expiresAt : (now + RECHECK_MS)
        this._resetRecheckTimer()
      }
      if (!this._modeBlocked && !this._store) {
        this._openScope(effectiveAuth, nextTeamScope)
      }
      if (!this._modeBlocked) {
        this._configureAudio()
      }
      this._publishAllState()
      return
    }

    this._authVerifiedAt = 0
    this._authExpiresAt = 0

    if (effectiveAuth?.status === 'denied' || effectiveAuth?.changed) {
      this._auth = effectiveAuth
      this._authRound++
      this._deniedReason = deniedReason
      this._clearHandoffExpiryTimer()
      this._handoffAuthExpiresAt = 0
      this._relayedAuthActive = false
      clearAssistantAuthSession()
      this._handoffSessionGeneration = 0
      this._detachScopeAndWipe(effectiveAuth?.status === 'denied' ? 'auth-denied' : 'auth-unknown')
      this._publishGuardState()
      return
    }

    // status === 'unknown' (network offline, expired relay, verification failure)
    this._auth = { status: 'unknown' }
    this._authRound++
    this._stopTickTimer()
    if (this._engine && this._engine.getState().status === SESSION_STATUS.RUNNING) {
      this._pauseEngineSafe('auth-unknown')
      this._pauseBanner = '身份待重新核验，训练已自动暂停。'
    }
    this._drillCues?.stopAll()
    this._drillCues?.release()
    this._clearDraftImportedNames()
    this._clearSensitiveRuntimeState({ keepEngine: true })
    this._publishGuardState()
  },

  _openScope(auth, effectiveTeamScope) {
    this._owner = { account: auth.account, scope: auth.scope }
    this._ownerRole = auth.role
    this._ownerTeamScope = effectiveTeamScope.slice()
    this._storeProtected = false
    this._storageError = ''
    this._storageFailureKind = ''
    this._pendingArchiveSnapshot = null
    this._lastSavedSessionId = ''
    this._lastSavedRevision = -1
    try {
      this._store = createIntervalStore({
        storage: wx,
        identity: {
          account: auth.account,
          clubId: auth.scope,
          role: auth.role,
          teamScope: effectiveTeamScope
        }
      })
    } catch (err) {
      this._store = null
      this._storeProtected = true
      this._storageFailureKind = 'snapshot'
      this._storageError = '本机存储初始化失败，无法启动间歇训练。'
      return
    }

    const prefRes = this._store.loadPreferences()
    if (prefRes.ok && prefRes.preferences) {
      const p = prefRes.preferences
      if (VALID_REST_MODES.includes(p.restMode)) this._draft.restMode = p.restMode
      if (Number.isSafeInteger(p.laneCount)) this._setDraftLaneCount(p.laneCount)
      if (Number.isSafeInteger(p.repetitions)) this._draft.repetitions = p.repetitions
      if (Number.isSafeInteger(p.distanceMeters)) this._draft.distanceMeters = p.distanceMeters
      if (Number.isSafeInteger(p.restSeconds)) this._draft.restSeconds = p.restSeconds
      if (Number.isSafeInteger(p.staggerSeconds)) this._draft.staggerSeconds = p.staggerSeconds
      if (typeof p.staggerCueMode === 'string') this._draft.staggerCueMode = p.staggerCueMode
      if (typeof p.announceScore === 'boolean') this._draft.announceScore = p.announceScore
      if (typeof p.readyCue === 'boolean') this._draft.readyCue = p.readyCue
    }

    if (!this._engine) {
      const snapRes = this._store.loadActiveSnapshot()
      if (snapRes.ok && snapRes.snapshot) {
        const snap = snapRes.snapshot
        if (snap.status === SESSION_STATUS.RUNNING || snap.status === SESSION_STATUS.PAUSED) {
          this._pendingRecovery = snap
        } else if (snap.status === SESSION_STATUS.FINISHED) {
          let alreadyArchived = false
          if (snap.sessionId) {
            try {
              const archRes = this._store.loadArchive(snap.sessionId)
              const hasArchiveBody = Boolean(archRes && archRes.ok && archRes.archive && archRes.archive.snapshot)
              if (hasArchiveBody) {
                const historyItems = this._store.listHistory()
                alreadyArchived = Array.isArray(historyItems) &&
                  historyItems.some(item => item && item.sessionId === snap.sessionId)
              }
            } catch (err) {
              alreadyArchived = false
            }
          }
          if (alreadyArchived) {
            const cleared = this._clearActiveSnapshotVerified({
              unconfirmedMessage: '已归档旧快照清理未确认，请先重试清理或放弃后再开启新训练。',
              errorMessage: '已归档旧快照清理失败，请先重试清理或放弃后再开启新训练。'
            })
            if (cleared.ok) {
              this._pendingRecovery = null
            } else {
              this._pendingRecovery = cleared.snapshot || snap
              this._storeProtected = true
              this._storageFailureKind = 'clear'
              this._storageError = cleared.message
            }
          } else {
            this._pendingRecovery = snap
          }
        } else {
          const cleared = this._clearActiveSnapshotVerified({
            unconfirmedMessage: '旧快照清理未确认，请先重试清理后再开启新训练。',
            errorMessage: '旧快照清理失败，请先重试清理后再开启新训练。'
          })
          if (cleared.ok) {
            this._pendingRecovery = null
          } else {
            this._pendingRecovery = cleared.snapshot || snap
            this._storeProtected = true
            this._storageFailureKind = 'clear'
            this._storageError = cleared.message
          }
        }
      } else {
        this._pendingRecovery = null
      }
    }
  },

  _configureAudio() {
    this._drillCues?.configure({
      announceScore: this._draft.announceScore === true,
      staggerCueMode: this._draft.staggerCueMode || 'countdown_all',
      readyCue: this._draft.readyCue !== false
    })
  },

  _savePreferencesSafe() {
    if (!this._store) return
    try {
      this._store.savePreferences({
        restMode: this._draft.restMode,
        laneCount: this._draft.laneCount,
        repetitions: this._draft.repetitions,
        distanceMeters: this._draft.distanceMeters,
        restSeconds: this._draft.restSeconds,
        staggerSeconds: this._draft.staggerSeconds,
        staggerCueMode: this._draft.staggerCueMode,
        announceScore: this._draft.announceScore,
        readyCue: this._draft.readyCue
      })
    } catch (err) { /* Non-fatal preference persistence error. */ }
  },

  _isCurrentSnapshotConfirmed() {
    if (!this._engine) return true
    const st = this._engine.getState()
    return Boolean(
      this._lastSavedSessionId &&
      this._lastSavedSessionId === st.sessionId &&
      this._lastSavedRevision === st.revision
    )
  },

  _saveSnapshotSafe() {
    if (!this._store || !this._engine) return false
    try {
      const rawSnapshot = this._engine.exportSnapshot()
      const prepared = prepareSnapshotForStorage(rawSnapshot, {
        mode: 'active',
        scopeKey: this._store?.scope?.scopeKey || ''
      })
      if (!prepared.ok) {
        this._storeProtected = true
        if (this._storageFailureKind !== 'archive') {
          this._storageFailureKind = 'snapshot'
          this._storageError = '本机暂存快照超出单键容量上限，请先导出成绩备份或结束归档。'
        }
        if (!this._unloading && !this._unloaded) {
          this.setData({ storeProtected: true, storageError: this._storageError })
        }
        return false
      }
      const res = this._store.saveActiveSnapshot(prepared.snapshot)
      if (res && res.ok) {
        this._lastSavedSessionId = prepared.snapshot.sessionId || ''
        this._lastSavedRevision = prepared.snapshot.revision
        if (this._storageFailureKind !== 'archive') {
          this._storeProtected = false
          this._storageError = ''
          this._storageFailureKind = ''
          if (!this._unloading && !this._unloaded && (this.data.storeProtected || this.data.storageError)) {
            this.setData({ storeProtected: false, storageError: '' })
          }
        }
        return true
      }
      this._storeProtected = true
      if (this._storageFailureKind !== 'archive') {
        this._storageFailureKind = 'snapshot'
        this._storageError = '本机双槽暂存未确认，请点击重试保存或先导出成绩。'
      }
      if (!this._unloading && !this._unloaded) {
        this.setData({ storeProtected: true, storageError: this._storageError })
      }
      return false
    } catch (err) {
      this._storeProtected = true
      if (this._storageFailureKind !== 'archive') {
        this._storageFailureKind = 'snapshot'
        this._storageError = '本机存储异常，请点击重试保存或先导出成绩。'
      }
      if (!this._unloading && !this._unloaded) {
        this.setData({ storeProtected: true, storageError: this._storageError })
      }
      return false
    }
  },

  _clearActiveSnapshotVerified({
    unconfirmedMessage = '清理旧快照未确认，请重试清理后再开启新训练。',
    errorMessage = '清理旧快照失败，请重试清理后再开启新训练。'
  } = {}) {
    if (!this._store) {
      return { ok: false, reason: 'NO_STORE', snapshot: null, message: errorMessage }
    }
    try {
      const clearRes = this._store.clearActiveSnapshot()
      if (clearRes && clearRes.ok === false) {
        return { ok: false, reason: 'CLEAR_FAILED', snapshot: null, message: errorMessage }
      }
      const check = this._store.loadActiveSnapshot()
      if (!check || !check.ok || check.snapshot !== null) {
        return {
          ok: false,
          reason: 'RESIDUAL_SNAPSHOT',
          snapshot: check && check.ok ? check.snapshot : null,
          message: unconfirmedMessage
        }
      }
      return { ok: true, reason: '', snapshot: null, message: '' }
    } catch (err) {
      return { ok: false, reason: 'THROW', snapshot: null, error: err, message: errorMessage }
    }
  },

  _setDraftLaneCount(nextCount) {
    const count = clampInt(nextCount, CONFIG_LIMITS.MIN_LANES, CONFIG_LIMITS.MAX_LANES)
    this._draft.laneCount = count
    while (this._draft.lanes.length < count) {
      const no = this._draft.lanes.length + 1
      this._draft.lanes.push({
        laneNo: no,
        label: `${no}道`,
        swimmers: makeManualSwimmers(no, 2)
      })
    }
    if (this._draft.lanes.length > count) {
      this._draft.lanes = this._draft.lanes.slice(0, count)
    }
    if (this._draft.activeLaneNo > count) this._draft.activeLaneNo = count
  },

  _buildDraftProjection({ clearFormula = false } = {}) {
    const d = this._draft
    const activeLane = d.lanes[d.activeLaneNo - 1] || d.lanes[0]
    let historyCount = 0
    if (this._store) {
      try {
        const items = this._store.listHistory()
        historyCount = Array.isArray(items) ? items.length : 0
      } catch (err) {
        historyCount = 0
      }
    }
    const restTag = `${REST_MODE_LABELS[d.restMode].tag}${d.restSeconds}s`
    const isCustomDistance = !DISTANCE_PRESETS.includes(d.distanceMeters)
    const formula = clearFormula
      ? { formulaMain: '', formulaRestLabel: '', formulaLaneText: '' }
      : buildIntervalFormula(d)
    const moreSummary = clearFormula ? '' : buildIntervalMoreSummary(d)
    return {
      restMode: d.restMode,
      isIndividual: d.restMode === REST_MODES.INDIVIDUAL,
      isLaneRest: d.restMode === REST_MODES.LANE,
      isAllLanesSync: d.restMode === REST_MODES.ALL_LANES_SYNC,
      formulaMain: formula.formulaMain,
      formulaRestLabel: formula.formulaRestLabel,
      formulaLaneText: formula.formulaLaneText,
      moreSummary,
      laneCount: d.laneCount,
      canAddLane: d.laneCount < CONFIG_LIMITS.MAX_LANES,
      canRemoveLane: d.laneCount > CONFIG_LIMITS.MIN_LANES,
      repetitions: d.repetitions,
      canDecRep: d.repetitions > CONFIG_LIMITS.MIN_REPETITIONS,
      canIncRep: d.repetitions < CONFIG_LIMITS.MAX_REPETITIONS,
      distanceMeters: d.distanceMeters,
      isCustomDistance,
      customDistanceLabel: isCustomDistance ? `自定义 (${d.distanceMeters}m)` : '自定义',
      restSeconds: d.restSeconds,
      restTimeText: formatRestMmSs(d.restSeconds),
      canDecRest: d.restSeconds > CONFIG_LIMITS.MIN_REST_SECONDS,
      canIncRest: d.restSeconds < CONFIG_LIMITS.MAX_REST_SECONDS,
      staggerSeconds: d.staggerSeconds,
      staggerText: d.staggerSeconds === 0 ? '同时' : `${d.staggerSeconds}s`,
      canDecStagger: d.staggerSeconds > CONFIG_LIMITS.MIN_STAGGER_SECONDS,
      canIncStagger: d.staggerSeconds < CONFIG_LIMITS.MAX_STAGGER_SECONDS,
      staggerCueMode: d.staggerCueMode,
      isSilent: d.staggerCueMode === 'silent',
      activeLaneNo: activeLane.laneNo,
      activeLaneLabel: activeLane.label,
      activeSwimmerCount: activeLane.swimmers.length,
      canDecSwimmer: activeLane.swimmers.length > CONFIG_LIMITS.MIN_SWIMMERS_PER_LANE,
      canIncSwimmer: activeLane.swimmers.length < CONFIG_LIMITS.MAX_SWIMMERS_PER_LANE,
      activeSwimmers: activeLane.swimmers.map((sw, idx) => ({
        slotId: sw.slotId,
        name: sw.name,
        bound: Boolean(sw.swimmerId),
        orderNo: idx + 1,
        canRemove: activeLane.swimmers.length > CONFIG_LIMITS.MIN_SWIMMERS_PER_LANE
      })),
      lanes: d.lanes.map(l => ({
        laneNo: l.laneNo,
        label: l.label,
        count: l.swimmers.length,
        summary: `${l.swimmers.length}人 · ${restTag}`,
        selected: l.laneNo === activeLane.laneNo
      })),
      distPresets: DISTANCE_PRESETS.slice(),
      restPresets: REST_PRESETS.slice(),
      staggerPresets: STAGGER_PRESETS.slice(),
      staggerPresetItems: STAGGER_PRESETS.map(v => ({ value: v, label: v === 0 ? '同时' : `${v}s` })),
      historyCount
    }
  },

  _idleConfigPatch(extra = null) {
    const clearingRecovery = Boolean(
      extra && Object.prototype.hasOwnProperty.call(extra, 'recovery') && !extra.recovery
    )
    const hasRecovery = !clearingRecovery && Boolean(
      this._pendingRecovery || (this.data.recovery && this.data.recovery.visible)
    )
    const patch = {
      cfg: this._buildDraftProjection({ clearFormula: hasRecovery }),
      ...(hasRecovery ? clearedIntervalV3Display() : buildIntervalV3Display(this._draft))
    }
    if (hasRecovery) patch.v2MoreOpen = false
    if (this.data.v2ActionMenu) patch.v2ActionMenu = ''
    if (extra && typeof extra === 'object') Object.assign(patch, extra)
    return patch
  },

  _buildRecoveryProjection() {
    const snap = this._pendingRecovery
    if (!snap || !snap.config) return null
    const cfg = snap.config
    const mode = REST_MODE_LABELS[cfg.restMode]
    const modeLabel = `配置${mode.code}·${mode.title}`
    const timeText = formatDurationMs(snap.activeMs || 0) || '00:00.00'
    const isFinished = snap.status === SESSION_STATUS.FINISHED
    return {
      visible: true,
      title: isFinished ? '检测到未归档的间歇训练成绩' : '检测到未完成的间歇训练',
      detail: `${modeLabel} · ${cfg.laneCount}道×${cfg.repetitions}趟×${cfg.distanceMeters}m · ${isFinished ? '已完成待归档' : '已计时'} ${timeText}`
    }
  },

  _focusOptions() {
    return {
      focusLaneNo: this._focusLaneNo,
      focusSlotId: this._focusSlotId
    }
  },

  _publishGuardState() {
    if (this._unloading || this._unloaded) return
    const access = this._modeBlocked ? 'denied' : (this._auth?.status || 'checking')
    const guardVisible = this._modeBlocked || access === 'denied' || access === 'unknown'
    let guardTitle = ''
    let guardDesc = ''
    if (this._modeBlocked) {
      guardTitle = '请从训练助手进入间歇模式'
      guardDesc = this._modeBlockedNote || '请从训练助手顶部进入间歇模式。'
    } else if (access === 'denied') {
      guardTitle = '无法进入间歇模式'
      guardDesc = this._deniedReason || '间歇模式仅面向有效俱乐部的管理员与教练开放。'
    } else if (access === 'unknown') {
      guardTitle = '身份待重新核验'
      if (this._engine && (this._storeProtected || !this._isCurrentSnapshotConfirmed())) {
        guardDesc = '当前网络波动或授权已失效，且最新训练进度暂存未确认；可重试保存或点击返回确认退出。'
      } else if (this._engine) {
        guardDesc = '当前网络波动或授权已失效，训练进度已安全暂停暂存；可重新核验继续，或点击返回安全退出。'
      } else {
        guardDesc = '当前网络波动或授权已失效，请重新核验后继续使用。'
      }
    }
    const patch = {
      access,
      modeBlocked: this._modeBlocked,
      guardVisible,
      guardTitle,
      guardDesc,
      canRetryVerify: !this._modeBlocked && access === 'unknown',
      notice: this._notice,
      audioNote: this._audioNote,
      storageError: this._storageError,
      storeProtected: this._storeProtected,
      pauseBanner: this._pauseBanner
    }
    if (guardVisible || access !== 'allowed') {
      if (this.data.v2InfoVisible || this.data.v2InfoKey) {
        Object.assign(patch, { v2InfoVisible: false, v2InfoKey: '', v2InfoTitle: '', v2InfoLines: [] })
      }
      if (this.data.v2MoreOpen) patch.v2MoreOpen = false
      if (
        this.data.v2ActionMenu ||
        this.data.v2RestCompactText ||
        this.data.v2FormulaRestToken ||
        this.data.v2RestModeShort ||
        this.data.v2RestModeDesc ||
        this.data.v2HasCustomDot
      ) {
        Object.assign(patch, clearedIntervalV3Display())
      }
    }
    this.setData(patch)
  },

  _publishAllState() {
    if (this._unloading || this._unloaded) return
    if (this._modeBlocked || !this._hasScope()) {
      this._publishGuardState()
      return
    }
    const patch = {
      access: 'allowed',
      modeBlocked: false,
      guardVisible: false,
      guardTitle: '',
      guardDesc: '',
      canRetryVerify: false,
      silentCue: this._draft.staggerCueMode === 'silent',
      notice: this._notice,
      audioNote: this._audioNote,
      storageError: this._storageError,
      storeProtected: this._storeProtected,
      confirmAbandon: this._confirmAbandon,
      pauseBanner: this._pauseBanner,
      configModal: null,
      v2ActionMenu: '',
      v2InfoVisible: false,
      v2InfoKey: '',
      v2InfoTitle: '',
      v2InfoLines: [],
      manageOpen: false,
      manageState: null,
      manageConfirm: null
    }
    this._resetConfigModalState()
    this._manageConfirm = null
    this._padContacts?.clear()
    this._clearLaneTouchLocks()
    if (!this._engine) {
      patch.recovery = this._buildRecoveryProjection()
      const hasRecovery = Boolean(patch.recovery || this._pendingRecovery)
      patch.cfg = this._buildDraftProjection({ clearFormula: hasRecovery })
      if (hasRecovery) {
        patch.v2MoreOpen = false
        Object.assign(patch, clearedIntervalV3Display())
      } else {
        Object.assign(patch, buildIntervalV3Display(this._draft))
      }
      patch.settlement = null
      Object.assign(patch, emptyViewFields())
      this.setData(patch)
      return
    }

    patch.v2MoreOpen = false
    Object.assign(patch, clearedIntervalV3Display())

    const engineState = this._engine.getState()
    this._viewDiffer = createViewDiffer({ maxHighFreqBytes: MAX_TICK_PATCH_BYTES })
    this._deferredTickPatch = null
    const fullView = this._viewDiffer.next(engineState, this._focusOptions())
    if (fullView) Object.assign(patch, fullView)
    patch.cfg = null
    patch.recovery = null
    const status = engineState.status
    patch.settlement = status === SESSION_STATUS.FINISHED
      ? buildSettlementProjection(engineState, Boolean(this._archivedSessionId))
      : null
    this.setData(patch)
  },

  _emitViewDiff({ highFreq = false, state = null, onRendered = null } = {}) {
    if (this._unloading || this._unloaded || !this._engine || !this._viewDiffer) {
      if (typeof onRendered === 'function') onRendered()
      return
    }
    const source = state || this._engine
    const engineStatus = typeof source.getState === 'function' ? source.getState().status : source.status
    const useBudget = Boolean(highFreq && engineStatus === SESSION_STATUS.RUNNING)
    const options = Object.assign(this._focusOptions(), { bypassBudget: !useBudget })
    const patch = this._viewDiffer.next(source, options)
    this._deferredTickPatch = null
    if (!patch) {
      if (typeof onRendered === 'function') onRendered()
      return
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'access')) {
      delete patch.access
    }
    if (Object.keys(patch).length === 0) {
      if (typeof onRendered === 'function') onRendered()
      return
    }
    if (typeof onRendered === 'function') {
      this.setData(patch, onRendered)
    } else {
      this.setData(patch)
    }
  },

  _isTickEligible() {
    return Boolean(
      this._engine &&
      this._visible &&
      this._hasScope() &&
      !this._unloading &&
      !this._unloaded &&
      !this._hostDetached &&
      !this._leavingAssistant &&
      !this._modeBlocked &&
      this._engine.getState().status === SESSION_STATUS.RUNNING
    )
  },

  _startTickTimer() {
    this._stopTickTimer()
    if (!this._isTickEligible()) return
    this._tickTimer = setInterval(() => this._onTick(), TICK_MS)
  },

  _stopTickTimer() {
    if (this._tickTimer !== null) {
      clearInterval(this._tickTimer)
      this._tickTimer = null
    }
  },

  _resetAudioSchedule(activeMs = -1) {
    this._drillCues?.stopAll()
    // On resume/undo don't replay a beat from the preceding 200ms grace window.
    this._lastGoMs = activeMs
    this._lastCountdownMs = activeMs
  },

  _dispatchEngineEvents(events, activeMs, preloadedState = null) {
    if (!this._engine || !this._drillCues || this._draft.staggerCueMode === 'silent' ||
      !this._visible || this._unloading || this._unloaded || this._hostDetached || this._modeBlocked) return
    const state = preloadedState || this._engine.getState()
    if (state.clockFault || (state.status !== SESSION_STATUS.RUNNING && state.status !== SESSION_STATUS.FINISHED)) return
    const batch = []
    // Engine departures are chronological. activeMs never rewinds, even across undo.
    for (const ev of events || []) {
      if (ev.type === 'SWIMMER_GO') {
        if (state.status !== SESSION_STATUS.RUNNING || ev.scheduledMs > activeMs || ev.scheduledMs <= this._lastGoMs) continue
        // An action may advance a live departure before invalidating the remaining plan.
        if (ev.scheduleVersion !== state.scheduleVersion && ev.actualMs !== activeMs) continue
        this._lastGoMs = ev.scheduledMs
      } else if (ev.type === 'SESSION_FINISHED') {
        this._resetAudioSchedule(activeMs)
      }
      batch.push(ev)
    }
    if (state.status === SESSION_STATUS.RUNNING) {
      const planned = this._engine.getScheduledEvents()
      for (let i = 0; i < planned.length; i++) {
        const ev = planned[i]
        const deadline = state.lanes[ev.laneNo - 1].restUntilMs
        if (state.config.restMode === REST_MODES.ALL_LANES_SYNC && deadline !== null && ev.scheduledMs !== deadline) continue
        if (this._draft.staggerCueMode === 'countdown_first_wave' && ev.order > 0 && ev.scheduledMs !== deadline) continue
        const remain = ev.scheduledMs - activeMs
        for (let s = 0; s < COUNTDOWN_SECONDS.length; s++) {
          const sec = COUNTDOWN_SECONDS[s]
          const triggerMs = ev.scheduledMs - sec * 1000
          if (triggerMs > this._lastCountdownMs && activeMs >= triggerMs && remain > (sec - 1) * 1000 && activeMs - triggerMs <= 200) {
            this._lastCountdownMs = triggerMs
            batch.push({
              type: 'COUNTDOWN_TICK',
              kind: 'countdown_tick',
              assetKind: 'shorts',
              rank: 3,
              audible: true,
              laneNo: ev.laneNo,
              slotId: ev.slotId,
              atMs: triggerMs
            })
          }
        }
      }
    }
    if (!batch.length) return
    try {
      this._drillCues.dispatchScheduledCues(batch, activeMs)
    } catch (err) {
      this._audioNote = '提示音播报异常，已自动降级为纯视觉倒计时。'
    }
  },

  _onTick() {
    if (
      !this._engine ||
      !this._visible ||
      !this._hasScope() ||
      this._unloading ||
      this._unloaded ||
      this._hostDetached ||
      this._leavingAssistant ||
      this._modeBlocked
    ) {
      this._stopTickTimer()
      return
    }
    if (!this._enforceRelayedAuthFreshness()) {
      this._stopTickTimer()
      return
    }
    const sample = this._clock.sample()
    const res = this._engine.handleClockSample(sample)
    if (!res.ok && res.reason === 'NOT_RUNNING') {
      this._stopTickTimer()
      return
    }
    if (sample.fault) {
      this._stopTickTimer()
      this._drillCues?.stopAll()
      this._padContacts?.clear()
      this._clearLaneTouchLocks()
      this._saveSnapshotSafe()
      this._pauseBanner = '检测到系统时钟异常，已安全冻结训练，请核对后恢复。'
      this._emitViewDiff()
      this.setData({ pauseBanner: this._pauseBanner })
      return
    }
    if (res.status === SESSION_STATUS.FINISHED) {
      this._dispatchEngineEvents(res.events || [], res.activeMs)
      this._onSessionFinished()
      return
    }
    // Single getState() reused across cue dispatch and view diff (0 redundant clones per 50ms frame).
    const state = this._engine.getState()
    this._dispatchEngineEvents(res.events || [], res.activeMs, state)
    this._emitViewDiff({ highFreq: true, state })
  },

  _onSessionFinished() {
    this._stopTickTimer()
    this._padContacts?.clear()
    this._clearLaneTouchLocks()
    this._confirmAbandon = false
    this._pauseBanner = ''
    this._manageConfirm = null
    this._saveSnapshotSafe()
    const state = this._engine.getState()
    this._emitViewDiff({ state })
    if (!this._unloading && !this._unloaded) {
      const patch = {
        confirmAbandon: false,
        pauseBanner: '',
        manageOpen: false,
        manageState: null,
        manageConfirm: null,
        settlement: buildSettlementProjection(state, Boolean(this._archivedSessionId))
      }
      if (this.data.v2InfoVisible || this.data.v2InfoKey) {
        Object.assign(patch, { v2InfoVisible: false, v2InfoKey: '', v2InfoTitle: '', v2InfoLines: [] })
      }
      if (this.data.v2MoreOpen) patch.v2MoreOpen = false
      if (this.data.v2ActionMenu) patch.v2ActionMenu = ''
      this.setData(patch)
    }
  },

  _sampleActionMs() {
    if (!this._engine) return { ok: false, fault: null, activeMs: 0 }
    const curMs = this._engine.getState().activeMs
    if (!this._clock) return { ok: true, fault: null, activeMs: curMs }
    const sample = this._clock.sample()
    if (sample.fault) {
      this._engine.handleClockSample(sample)
      this._stopTickTimer()
      this._drillCues?.stopAll()
      this._padContacts?.clear()
      this._clearLaneTouchLocks()
      this._saveSnapshotSafe()
      this._pauseBanner = '检测到系统时钟异常，已安全冻结训练。'
      this._emitViewDiff()
      this.setData({ pauseBanner: this._pauseBanner })
      return { ok: false, fault: sample.fault, activeMs: curMs }
    }
    return { ok: true, fault: null, activeMs: Math.max(curMs, sample.time) }
  },

  // --- Configuration Handlers ---
  onSelectRestMode(event) {
    if (!this._canOperate() || this._engine) return
    const mode = event?.currentTarget?.dataset?.mode
    if (!VALID_REST_MODES.includes(mode)) return
    this._draft.restMode = mode
    this._savePreferencesSafe()
    this.setData(this._idleConfigPatch({ notice: '' }))
  },

  onSetLaneCount(event) {
    if (!this._canOperate() || this._engine) return
    const count = parseIntDataset(event?.currentTarget?.dataset?.count)
    if (count === null) return
    this._setDraftLaneCount(count)
    this._savePreferencesSafe()
    this.setData(this._idleConfigPatch({ notice: '' }))
  },

  onAddLane() {
    if (!this._canOperate() || this._engine) return
    if (this._draft.laneCount >= CONFIG_LIMITS.MAX_LANES) return
    const next = this._draft.laneCount + 1
    this._setDraftLaneCount(next)
    this._draft.activeLaneNo = next
    this._savePreferencesSafe()
    this.setData(this._idleConfigPatch({ notice: '' }))
  },

  onRemoveLane() {
    if (!this._canOperate() || this._engine) return
    if (this._draft.laneCount <= CONFIG_LIMITS.MIN_LANES) return
    this._setDraftLaneCount(this._draft.laneCount - 1)
    this._savePreferencesSafe()
    this.setData(this._idleConfigPatch({ notice: '' }))
  },

  onSelectConfigLane(event) {
    if (!this._canOperate() || this._engine) return
    const laneNo = parseIntDataset(event?.currentTarget?.dataset?.lane)
    if (laneNo === null || laneNo < 1 || laneNo > this._draft.laneCount) return
    this._draft.activeLaneNo = laneNo
    this.setData(this._idleConfigPatch())
  },

  onAdjustConfig(event) {
    if (!this._canOperate() || this._engine) return
    const field = event?.currentTarget?.dataset?.field
    const value = parseIntDataset(event?.currentTarget?.dataset?.value)
    const delta = parseIntDataset(event?.currentTarget?.dataset?.delta)
    const bounds = {
      repetitions: [CONFIG_LIMITS.MIN_REPETITIONS, CONFIG_LIMITS.MAX_REPETITIONS],
      distanceMeters: [CONFIG_LIMITS.MIN_DISTANCE_METERS, CONFIG_LIMITS.MAX_DISTANCE_METERS],
      restSeconds: [CONFIG_LIMITS.MIN_REST_SECONDS, CONFIG_LIMITS.MAX_REST_SECONDS],
      staggerSeconds: [CONFIG_LIMITS.MIN_STAGGER_SECONDS, CONFIG_LIMITS.MAX_STAGGER_SECONDS]
    }[field]
    if (!bounds) return
    const next = value !== null ? value : (delta !== null ? this._draft[field] + delta : null)
    if (next === null) return
    this._draft[field] = clampInt(next, bounds[0], bounds[1])
    this._savePreferencesSafe()
    this.setData(this._idleConfigPatch({ notice: '' }))
  },

  // --- Unified Config Edit Modals (Rest Time Wheel & Custom Distance Input) ---
  _resetConfigModalState() {
    this._configModalGen = (this._configModalGen || 0) + 1
    this._configModal = null
  },

  _buildConfigModalView() {
    const m = this._configModal
    if (!m) return null
    if (m.kind === 'rest') {
      return {
        kind: 'rest',
        gen: m.gen,
        pickerValue: m.pickerValue.slice(),
        totalSeconds: m.totalSeconds,
        preview: m.preview,
        canConfirm: Boolean(m.canConfirm),
        error: m.error || ''
      }
    }
    if (m.kind === 'distance') {
      return {
        kind: 'distance',
        gen: m.gen,
        input: m.input,
        error: m.error || ''
      }
    }
    return null
  },

  _isConfigModalEventValid(expectedKind, event) {
    if (!this._canOperate() || this._engine) return false
    const modal = this._configModal
    if (!modal || modal.kind !== expectedKind) return false
    if (modal.gen !== this._configModalGen) return false
    if (modal.epoch !== this._epoch || modal.authRound !== this._authRound) return false
    const dsGen = parseIntDataset(event?.currentTarget?.dataset?.gen)
    if (dsGen !== null && dsGen !== this._configModalGen) return false
    return true
  },

  onOpenRestModal() {
    if (!this._canOperate() || this._engine) return false
    if (this.data.rosterOpen || this.data.historyOpen || this.data.manageOpen) return false
    const curSec = clampInt(
      this._draft.restSeconds,
      CONFIG_LIMITS.MIN_REST_SECONDS,
      CONFIG_LIMITS.MAX_REST_SECONDS
    )
    const evaluated = evaluateRestWheel(Math.floor(curSec / 60), curSec % 60)
    const gen = ++this._configModalGen
    this._configModal = {
      kind: 'rest',
      gen,
      epoch: this._epoch,
      authRound: this._authRound,
      pickerValue: evaluated.pickerValue,
      totalSeconds: evaluated.totalSeconds,
      preview: evaluated.preview,
      canConfirm: evaluated.valid,
      error: evaluated.error
    }
    const patch = { configModal: this._buildConfigModalView() }
    if (this.data.v2InfoVisible || this.data.v2InfoKey) {
      Object.assign(patch, { v2InfoVisible: false, v2InfoKey: '', v2InfoTitle: '', v2InfoLines: [] })
    }
    if (this.data.v2ActionMenu) patch.v2ActionMenu = ''
    this.setData(patch)
    return true
  },

  onRestWheelChange(event) {
    if (!this._isConfigModalEventValid('rest', event)) return false
    const raw = Array.isArray(event?.detail?.value) ? event.detail.value : null
    if (!raw || raw.length < 2) return false
    const minIdx = parseIntDataset(raw[0])
    const secIdx = parseIntDataset(raw[1])
    if (minIdx === null || secIdx === null) return false
    if (minIdx < 0 || minIdx > REST_WHEEL_MAX_MIN || secIdx < 0 || secIdx > 59) return false
    const evaluated = evaluateRestWheel(minIdx, secIdx)
    this._configModal = {
      ...this._configModal,
      pickerValue: evaluated.pickerValue,
      totalSeconds: evaluated.totalSeconds,
      preview: evaluated.preview,
      canConfirm: evaluated.valid,
      error: evaluated.error
    }
    this.setData({ configModal: this._buildConfigModalView() })
    return true
  },

  onConfirmRestModal(event) {
    if (!this._isConfigModalEventValid('rest', event)) return false
    const modal = this._configModal
    const pickerVal = Array.isArray(modal.pickerValue) ? modal.pickerValue : []
    if (pickerVal.length < 2) return false
    const evaluated = evaluateRestWheel(pickerVal[0], pickerVal[1])
    if (
      !evaluated.valid ||
      !Number.isSafeInteger(evaluated.totalSeconds) ||
      evaluated.totalSeconds < CONFIG_LIMITS.MIN_REST_SECONDS ||
      evaluated.totalSeconds > CONFIG_LIMITS.MAX_REST_SECONDS
    ) {
      this._configModal = {
        ...modal,
        pickerValue: evaluated.pickerValue,
        totalSeconds: evaluated.totalSeconds,
        preview: evaluated.preview,
        canConfirm: false,
        error: evaluated.error
      }
      this.setData({ configModal: this._buildConfigModalView() })
      return false
    }
    this._draft.restSeconds = evaluated.totalSeconds
    this._savePreferencesSafe()
    this._resetConfigModalState()
    this.setData(this._idleConfigPatch({
      configModal: null,
      notice: ''
    }))
    return true
  },

  onOpenDistanceModal() {
    if (!this._canOperate() || this._engine) return false
    if (this.data.rosterOpen || this.data.historyOpen || this.data.manageOpen) return false
    const gen = ++this._configModalGen
    this._configModal = {
      kind: 'distance',
      gen,
      epoch: this._epoch,
      authRound: this._authRound,
      input: String(this._draft.distanceMeters),
      error: ''
    }
    const patch = { configModal: this._buildConfigModalView() }
    if (this.data.v2InfoVisible || this.data.v2InfoKey) {
      Object.assign(patch, { v2InfoVisible: false, v2InfoKey: '', v2InfoTitle: '', v2InfoLines: [] })
    }
    if (this.data.v2ActionMenu) patch.v2ActionMenu = ''
    this.setData(patch)
    return true
  },

  onDistanceModalInput(event) {
    if (!this._isConfigModalEventValid('distance', event)) return false
    const value = event?.detail?.value !== undefined && event?.detail?.value !== null
      ? String(event.detail.value)
      : ''
    this._configModal = {
      ...this._configModal,
      input: value,
      error: ''
    }
    this.setData({ configModal: this._buildConfigModalView() })
    return true
  },

  onConfirmDistanceModal(event) {
    if (!this._isConfigModalEventValid('distance', event)) return false
    const rawInput = (event?.detail && typeof event.detail.value === 'string')
      ? event.detail.value
      : this._configModal.input
    const validated = validateCustomDistanceInput(rawInput)
    if (!validated.ok) {
      this._configModal = {
        ...this._configModal,
        input: String(rawInput ?? ''),
        error: validated.error
      }
      this.setData({ configModal: this._buildConfigModalView() })
      return false
    }
    this._draft.distanceMeters = validated.meters
    this._savePreferencesSafe()
    this._resetConfigModalState()
    this.setData(this._idleConfigPatch({
      configModal: null,
      notice: ''
    }))
    return true
  },

  onCloseConfigModal() {
    if (!this._configModal && !this.data.configModal) return false
    this._resetConfigModalState()
    if (this._unloading || this._unloaded) {
      this.data.configModal = null
    } else {
      this.setData({ configModal: null })
    }
    return true
  },

  _canOpenV2ConfigOverlay() {
    if (!this._canOperate() || this._engine) return false
    if (this._handoffPreview || this.data.hostPreview === true) return false
    if (this.data.guardVisible || this.data.access !== 'allowed') return false
    if (this._storeProtected || this.data.storeProtected) return false
    if (
      this.data.st !== SESSION_STATUS.IDLE ||
      !this.data.cfg ||
      typeof this.data.cfg !== 'object' ||
      this._pendingRecovery ||
      (this.data.recovery && this.data.recovery.visible)
    ) {
      return false
    }
    if (
      this._configModal ||
      this.data.configModal ||
      this.data.rosterOpen ||
      this.data.historyOpen ||
      this.data.manageOpen ||
      this.data.v2InfoVisible
    ) {
      return false
    }
    return true
  },

  _canOpenV2ActionMenu() {
    if (!this._canOpenV2ConfigOverlay()) return false
    if (this.data.v2MoreOpen) return false
    return true
  },

  _canSyncV2OverlayClose() {
    return Boolean(
      this._visible &&
      !this._unloading &&
      !this._unloaded &&
      !this._hostDetached &&
      !this._leavingAssistant &&
      !this._modeBlocked &&
      !this._engine &&
      !this._handoffPreview &&
      this.data.hostPreview !== true &&
      !this.data.guardVisible &&
      this.data.access === 'allowed' &&
      this.data.st === SESSION_STATUS.IDLE &&
      !this._isRelayedAuthExpired() &&
      this._hasScope()
    )
  },

  onToggleV2ActionMenu(event) {
    if (this._unloading || this._unloaded || this._hostDetached) {
      if (this.data.v2ActionMenu) this.data.v2ActionMenu = ''
      return false
    }
    const menu = typeof event?.currentTarget?.dataset?.menu === 'string'
      ? event.currentTarget.dataset.menu.trim()
      : ''
    if (menu !== 'lane') return false
    if (this.data.v2ActionMenu === menu) {
      if (!this._canSyncV2OverlayClose()) {
        this.data.v2ActionMenu = ''
      } else {
        this.setData({ v2ActionMenu: '' })
      }
      return true
    }
    if (!this._canOpenV2ActionMenu()) return false
    this.setData({ v2ActionMenu: menu })
    return true
  },

  onCloseV2ActionMenu() {
    if (!this.data.v2ActionMenu) return false
    if (!this._canSyncV2OverlayClose()) {
      this.data.v2ActionMenu = ''
    } else {
      this.setData({ v2ActionMenu: '' })
    }
    return true
  },

  onToggleV2More() {
    if (this._unloading || this._unloaded || this._hostDetached) {
      if (this.data.v2MoreOpen) this.data.v2MoreOpen = false
      if (this.data.v2ActionMenu) this.data.v2ActionMenu = ''
      return false
    }
    if (this.data.v2MoreOpen) {
      const patch = { v2MoreOpen: false }
      if (this.data.v2ActionMenu) patch.v2ActionMenu = ''
      if (!this._canSyncV2OverlayClose()) {
        Object.assign(this.data, patch)
      } else {
        this.setData(patch)
      }
      return false
    }
    if (!this._canOpenV2ConfigOverlay()) return false
    const patch = { v2MoreOpen: true }
    if (this.data.v2ActionMenu) patch.v2ActionMenu = ''
    this.setData(patch)
    return true
  },

  onOpenV2Info(event) {
    if (!this._canOperate() || this._engine) return false
    if (this._handoffPreview || this.data.hostPreview === true) return false
    if (
      this.data.st !== SESSION_STATUS.IDLE ||
      !this.data.cfg ||
      typeof this.data.cfg !== 'object' ||
      this._pendingRecovery ||
      (this.data.recovery && this.data.recovery.visible)
    ) {
      return false
    }
    if (this._configModal || this.data.configModal || this.data.rosterOpen || this.data.historyOpen || this.data.manageOpen) {
      return false
    }
    const key = typeof event?.currentTarget?.dataset?.key === 'string'
      ? event.currentTarget.dataset.key.trim()
      : ''
    const tip = getConfigV2Tip(key)
    if (!tip) return false
    const patch = {
      v2InfoVisible: true,
      v2InfoKey: tip.key,
      v2InfoTitle: tip.title,
      v2InfoLines: tip.lines.slice()
    }
    if (this.data.v2ActionMenu) patch.v2ActionMenu = ''
    this.setData(patch)
    return true
  },

  onCloseV2Info() {
    if (!this.data.v2InfoVisible && !this.data.v2InfoKey) return false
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

  onToggleSilentCue(event) {
    if (!this._canOperate() || this._engine) return
    if (event?.detail && typeof event.detail.value === 'boolean') {
      // Switch checked === !silentCue (true = audio cues ON, false = silent)
      this._draft.staggerCueMode = event.detail.value ? 'countdown_all' : 'silent'
    } else {
      this._draft.staggerCueMode = this._draft.staggerCueMode === 'silent' ? 'countdown_all' : 'silent'
    }
    this._resetAudioSchedule()
    this._configureAudio()
    this._savePreferencesSafe()
    this.setData(this._idleConfigPatch({
      silentCue: this._draft.staggerCueMode === 'silent'
    }))
  },

  _setActiveLaneSwimmerCount(targetCount) {
    const lane = this._draft.lanes[this._draft.activeLaneNo - 1]
    if (!lane) return
    const target = clampInt(targetCount, CONFIG_LIMITS.MIN_SWIMMERS_PER_LANE, CONFIG_LIMITS.MAX_SWIMMERS_PER_LANE)
    if (target === lane.swimmers.length) return
    if (target > lane.swimmers.length) {
      while (lane.swimmers.length < target) {
        const idx = lane.swimmers.length
        lane.swimmers.push({
          slotId: `L${lane.laneNo}-S${idx + 1}`,
          swimmerId: null,
          teamId: '',
          name: `${idx + 1}号`,
          order: idx
        })
      }
    } else {
      lane.swimmers = lane.swimmers.slice(0, target).map((sw, idx) => ({ ...sw, order: idx }))
    }
    this.setData(this._idleConfigPatch({ notice: '' }))
  },

  onChangeSwimmerCount(event) {
    if (!this._canOperate() || this._engine) return
    const delta = parseIntDataset(event?.currentTarget?.dataset?.delta)
    if (delta === null || delta === 0) return
    const lane = this._draft.lanes[this._draft.activeLaneNo - 1]
    if (!lane) return
    this._setActiveLaneSwimmerCount(lane.swimmers.length + delta)
  },

  onRemoveLaneSwimmer(event) {
    if (!this._canOperate() || this._engine) return
    const slotId = event?.currentTarget?.dataset?.slot
    const lane = this._draft.lanes[this._draft.activeLaneNo - 1]
    if (!lane || lane.swimmers.length <= CONFIG_LIMITS.MIN_SWIMMERS_PER_LANE) return
    lane.swimmers = lane.swimmers
      .filter(sw => sw.slotId !== slotId)
      .map((sw, idx) => ({ ...sw, slotId: `L${lane.laneNo}-S${idx + 1}`, order: idx }))
    this.setData(this._idleConfigPatch())
  },

  onResetLaneManual() {
    if (!this._canOperate() || this._engine) return
    const lane = this._draft.lanes[this._draft.activeLaneNo - 1]
    if (!lane) return
    lane.swimmers = makeManualSwimmers(lane.laneNo, lane.swimmers.length)
    this.setData(this._idleConfigPatch({ notice: '' }))
  },

  // --- Recovery Handlers ---
  onRestoreRecovery() {
    if (!this._canOperate() || this._engine || !this._pendingRecovery) return false
    if (this._configModal || this.data.configModal) {
      this._toast('请先完成或关闭当前参数弹窗')
      return false
    }
    try {
      const snap = this._pendingRecovery
      const restored = restoreFromSnapshot(snap)
      const restoredState = restored.getState()
      const isFinished = restoredState.status === SESSION_STATUS.FINISHED
      if (restoredState.status === SESSION_STATUS.RUNNING) {
        restored.pause(restoredState.activeMs, { reason: 'restore' })
      }
      this._resetAudioSchedule(restoredState.activeMs)
      this._engine = restored
      this._clock = isFinished ? null : createClock({ initialTime: restored.getState().activeMs })
      this._pendingRecovery = null
      this._focusLaneNo = 1
      this._focusSlotId = ''
      this._archivedSessionId = ''
      if (!(isFinished && this._storageFailureKind === 'clear' && this._storeProtected)) {
        this._storageFailureKind = ''
      }
      this._pendingArchiveSnapshot = null
      this._pauseBanner = isFinished ? '' : '已恢复上次训练进度，请确认后继续。'
      const curState = restored.getState()
      this._lastSavedSessionId = curState.sessionId || ''
      this._lastSavedRevision = curState.revision
      if (!isFinished) {
        this._saveSnapshotSafe()
      }
      this._publishAllState()
    } catch (err) {
      const cleared = this._clearActiveSnapshotVerified({
        unconfirmedMessage: '损坏快照清理未确认，请先重试清理或放弃后再开启新训练。',
        errorMessage: '损坏快照清理失败，请先重试清理或放弃后再开启新训练。'
      })
      if (!cleared.ok) {
        this._storeProtected = true
        this._storageFailureKind = 'clear'
        this._storageError = cleared.message
        if (cleared.snapshot) this._pendingRecovery = cleared.snapshot
        this._notice = cleared.message
        this._publishAllState()
        return false
      }
      this._pendingRecovery = null
      this._storeProtected = false
      this._storageError = ''
      this._storageFailureKind = ''
      this._notice = '未完成快照已损坏，已清理并回到新建配置。'
      this._publishAllState()
      return false
    }
  },

  onDiscardRecovery() {
    if (!this._canOperate() || this._engine) return false
    const cleared = this._clearActiveSnapshotVerified({
      unconfirmedMessage: '清理旧快照未确认，请重试放弃后再开启新训练。',
      errorMessage: '清理旧快照失败，请重试放弃后再开启新训练。'
    })
    if (!cleared.ok) {
      this._storeProtected = true
      this._storageFailureKind = 'clear'
      this._storageError = cleared.message
      if (cleared.snapshot && !this._pendingRecovery) {
        this._pendingRecovery = cleared.snapshot
      }
      if (!this._unloading && !this._unloaded) {
        const patch = {
          storeProtected: true,
          storageError: this._storageError,
          recovery: this._buildRecoveryProjection()
        }
        if (patch.recovery || this._pendingRecovery) {
          if (this.data.v2InfoVisible || this.data.v2InfoKey) {
            Object.assign(patch, { v2InfoVisible: false, v2InfoKey: '', v2InfoTitle: '', v2InfoLines: [] })
          }
          patch.v2MoreOpen = false
          Object.assign(patch, clearedIntervalV3Display())
          if (this.data.cfg && typeof this.data.cfg === 'object') {
            patch.cfg = this._buildDraftProjection({ clearFormula: true })
          }
        }
        this.setData(patch)
      }
      return false
    }
    this._pendingRecovery = null
    this._storeProtected = false
    this._storageError = ''
    this._storageFailureKind = ''
    this._pendingArchiveSnapshot = null
    this._lastSavedSessionId = ''
    this._lastSavedRevision = -1
    this._notice = ''
    this.setData(this._idleConfigPatch({ recovery: null, notice: '', storeProtected: false, storageError: '' }))
    return true
  },

  // --- Session Lifecycle Handlers ---
  onStartInterval() {
    if (!this._canOperate() || this._engine) return false
    if (this._configModal || this.data.configModal) {
      this._toast('请先完成或关闭当前参数弹窗')
      return false
    }
    if (this.data.v2InfoVisible || this.data.v2InfoKey) {
      this.onCloseV2Info()
    }
    if (this.data.v2ActionMenu) {
      this.onCloseV2ActionMenu()
    }
    if (this._pendingRecovery) {
      this._notice = '检测到未处理的历史训练快照，请先选择「恢复上次训练」或「放弃并新建」。'
      this.setData({ notice: this._notice })
      this._toast('请先恢复或放弃上次训练记录')
      return false
    }
    if (this._storeProtected) {
      this._notice = this._storageError || '本机旧快照清理未确认，请先重试清理后再开启新训练。'
      this.setData({ notice: this._notice, storeProtected: true, storageError: this._storageError })
      this._toast('请先重试清理旧快照')
      return false
    }
    const rawConfig = {
      laneCount: this._draft.laneCount,
      repetitions: this._draft.repetitions,
      distanceMeters: this._draft.distanceMeters,
      restMode: this._draft.restMode,
      restSeconds: this._draft.restSeconds,
      staggerSeconds: this._draft.staggerSeconds,
      lanes: this._draft.lanes.slice(0, this._draft.laneCount).map(lane => ({
        laneNo: lane.laneNo,
        label: lane.label,
        swimmers: lane.swimmers.map((sw, idx) => ({
          slotId: sw.slotId || `L${lane.laneNo}-S${idx + 1}`,
          swimmerId: sw.swimmerId || null,
          name: sw.name || `${idx + 1}号`,
          order: idx
        }))
      }))
    }
    const validation = validateIntervalConfig(rawConfig)
    if (!validation.valid) {
      this._notice = validation.errors[0] || '间歇配置无效。'
      this.setData({ notice: this._notice })
      return false
    }
    this._notice = ''
    this._pauseBanner = ''
    this._confirmAbandon = false
    this._archivedSessionId = ''
    this._storageFailureKind = ''
    this._pendingArchiveSnapshot = null
    this._lastSavedSessionId = ''
    this._lastSavedRevision = -1
    this._focusLaneNo = 1
    this._focusSlotId = ''
    this._resetAudioSchedule()
    this._configureAudio()

    this._engine = createIntervalEngine(validation.config)
    this._clock = createClock({ initialTime: 0 })
    const res = this._engine.start(0)
    if (!res.ok) {
      this._engine = null
      this._clock = null
      this._notice = res.message || '启动间歇训练失败。'
      this.setData({ notice: this._notice })
      return false
    }
    this._dispatchEngineEvents(res.events, 0)
    this._saveSnapshotSafe()
    this._publishAllState()
    this._startTickTimer()
    return true
  },

  onSelectFocusLane(event) {
    if (!this._canOperate() || !this._engine) return
    const laneNo = parseIntDataset(event?.currentTarget?.dataset?.lane)
    const st = this._engine.getState()
    if (laneNo === null || laneNo < 1 || laneNo > st.lanes.length) return
    this._focusLaneNo = laneNo
    this._focusSlotId = ''
    this._emitViewDiff({ highFreq: st.status === SESSION_STATUS.RUNNING, state: st })
  },

  onSelectFocus(event) {
    if (!this._canOperate() || !this._engine) return
    const laneNo = parseIntDataset(event?.currentTarget?.dataset?.lane)
    const slotId = typeof event?.currentTarget?.dataset?.slot === 'string'
      ? event.currentTarget.dataset.slot.trim()
      : ''
    if (laneNo !== null && slotId && this._focusLaneNo === laneNo && this._focusSlotId === slotId) {
      // Tap locked swimmer again to release explicit lock back to auto-tracking.
      this._focusSlotId = ''
    } else {
      if (laneNo !== null) this._focusLaneNo = laneNo
      this._focusSlotId = slotId
    }
    const st = this._engine.getState()
    this._emitViewDiff({ highFreq: st.status === SESSION_STATUS.RUNNING, state: st })
  },

  onClearExplicitFocus() {
    if (!this._canOperate() || !this._engine) return
    if (!this._focusSlotId) return
    this._focusSlotId = ''
    const st = this._engine.getState()
    this._emitViewDiff({ highFreq: st.status === SESSION_STATUS.RUNNING, state: st })
  },

  _resolveSinglePadTarget(st) {
    const explicitSlotId = typeof this._focusSlotId === 'string' ? this._focusSlotId.trim() : ''
    if (explicitSlotId) {
      let matchedLane = null
      let matchedSwimmer = null
      for (let i = 0; i < st.lanes.length; i++) {
        const lane = st.lanes[i]
        if (Number.isSafeInteger(this._focusLaneNo) && lane.laneNo !== this._focusLaneNo) continue
        const found = lane.swimmers.find(s => s.slotId === explicitSlotId)
        if (found) {
          matchedLane = lane
          matchedSwimmer = found
          break
        }
      }
      if (!matchedSwimmer) {
        return { ok: false, explicit: true, reason: '当前选中队员无效，无法触壁', laneNo: null, slotId: '', round: 0 }
      }
      if (matchedSwimmer.phase !== SWIMMER_PHASE.SWIMMING) {
        return {
          ok: false,
          explicit: true,
          reason: untouchableToastMessage(matchedSwimmer.phase, st.config.restMode),
          laneNo: matchedLane.laneNo,
          slotId: matchedSwimmer.slotId,
          round: matchedSwimmer.round
        }
      }
      return {
        ok: true,
        explicit: true,
        laneNo: matchedLane.laneNo,
        slotId: matchedSwimmer.slotId,
        round: matchedSwimmer.round
      }
    }

    // Auto mode: prioritize earliest swimming swimmer in focus lane, then across lanes.
    if (Number.isSafeInteger(this._focusLaneNo)) {
      const focusLane = st.lanes.find(l => l.laneNo === this._focusLaneNo)
      const picked = pickEarliestSwimming(focusLane)
      if (picked) {
        return { ok: true, explicit: false, laneNo: focusLane.laneNo, slotId: picked.slotId, round: picked.round }
      }
    }
    for (let i = 0; i < st.lanes.length; i++) {
      const picked = pickEarliestSwimming(st.lanes[i])
      if (picked) {
        return { ok: true, explicit: false, laneNo: st.lanes[i].laneNo, slotId: picked.slotId, round: picked.round }
      }
    }
    return { ok: false, explicit: false, reason: '当前无游进中队员', laneNo: null, slotId: '', round: 0 }
  },

  _resolvePadTargetForLane(st, laneNo) {
    const lane = st.lanes.find(l => l.laneNo === laneNo)
    if (!lane) return { ok: false, explicit: false, reason: '无效泳道', laneNo: null, slotId: '', round: 0 }
    const explicitSlotId = typeof this._focusSlotId === 'string' ? this._focusSlotId.trim() : ''
    if (explicitSlotId && this._focusLaneNo === laneNo) {
      const found = lane.swimmers.find(s => s.slotId === explicitSlotId)
      if (!found) {
        return { ok: false, explicit: true, reason: '当前选中队员无效，无法触壁', laneNo, slotId: '', round: 0 }
      }
      if (found.phase !== SWIMMER_PHASE.SWIMMING) {
        return {
          ok: false,
          explicit: true,
          reason: untouchableToastMessage(found.phase, st.config.restMode),
          laneNo,
          slotId: found.slotId,
          round: found.round
        }
      }
      return { ok: true, explicit: true, laneNo, slotId: found.slotId, round: found.round }
    }
    const picked = pickEarliestSwimming(lane)
    if (!picked) {
      return { ok: false, explicit: false, reason: `${laneNo}道当前无游进中队员`, laneNo, slotId: '', round: 0 }
    }
    return { ok: true, explicit: false, laneNo, slotId: picked.slotId, round: picked.round }
  },

  _clearLaneTouchLocks() {
    this._laneTouchLocks?.clear()
  },

  _armLaneTouchLock(laneNo, activeMs) {
    if (!this._laneTouchLocks) this._laneTouchLocks = new Map()
    const token = ++this._laneTouchLockSeq
    this._laneTouchLocks.set(laneNo, {
      token,
      wallMs: Date.now(),
      activeMs: Number.isFinite(activeMs) ? activeMs : 0
    })
    return token
  },

  _releaseLaneTouchLock(laneNo, token) {
    const lock = this._laneTouchLocks?.get(laneNo)
    if (lock && lock.token === token) {
      this._laneTouchLocks.delete(laneNo)
    }
  },

  _isLaneTouchLocked(laneNo, currentActiveMs) {
    const lock = this._laneTouchLocks?.get(laneNo)
    if (!lock) return false
    const wallElapsed = Date.now() - lock.wallMs
    const activeElapsed = Number.isFinite(currentActiveMs) && Number.isFinite(lock.activeMs)
      ? currentActiveMs - lock.activeMs
      : 0
    if (
      wallElapsed < 0 ||
      wallElapsed >= LANE_TOUCH_LOCK_TIMEOUT_MS ||
      activeElapsed >= LANE_TOUCH_LOCK_TIMEOUT_MS
    ) {
      this._laneTouchLocks.delete(laneNo)
      return false
    }
    return true
  },

  _handlePadTouchStart(event, isPerLane) {
    if (!this._canOperate() || !this._engine) return false
    if (this.data.manageOpen || this.data.rosterOpen || this.data.historyOpen || this._configModal || this.data.configModal || this._confirmAbandon) return false
    const st0 = this._engine.getState()
    if (st0.status !== SESSION_STATUS.RUNNING) return false

    const ds = event?.currentTarget?.dataset || {}
    const laneNo = isPerLane ? parseIntDataset(ds.lane) : null
    if (isPerLane && laneNo === null) return false
    const key = isPerLane ? `lane:${laneNo}` : 'single'

    const rawTouch = (Array.isArray(event?.changedTouches) && event.changedTouches[0]) ||
      (Array.isArray(event?.touches) && event.touches[0]) || null
    const point = extractTouchPoint(rawTouch)
    if (!point) return false

    if ((!isPerLane && Array.isArray(event?.touches) && event.touches.length > 1) || this._padContacts.has(key)) {
      const existing = this._padContacts.get(key)
      if (existing) existing.cancelled = true
      this._padContacts.delete(key)
      return false
    }

    const sample = this._sampleActionMs()
    if (!sample.ok) return false
    const tickRes = this._engine.tick(sample.activeMs)
    if (tickRes.ok && tickRes.events && tickRes.events.length) {
      this._dispatchEngineEvents(tickRes.events, tickRes.activeMs)
    }
    if (tickRes.status === SESSION_STATUS.FINISHED) {
      this._onSessionFinished()
      return false
    }

    const st = this._engine.getState()
    if (st.status !== SESSION_STATUS.RUNNING) return false
    const resolved = isPerLane
      ? this._resolvePadTargetForLane(st, laneNo)
      : this._resolveSinglePadTarget(st)
    if (!resolved.ok) {
      if (resolved.explicit && resolved.reason) this._toast(resolved.reason)
      return false
    }

    const dsLaneForLock = isPerLane ? laneNo : parseIntDataset(ds.lane)
    if (
      this._isLaneTouchLocked(resolved.laneNo, st.activeMs) ||
      (dsLaneForLock !== null && this._isLaneTouchLocked(dsLaneForLock, st.activeMs))
    ) {
      return false
    }

    const rawSlotId = ds.slotId !== undefined ? ds.slotId : ds['slot-id']
    const hasBoundTarget =
      rawSlotId !== undefined ||
      ds.round !== undefined ||
      (!isPerLane && ds.lane !== undefined)
    if (hasBoundTarget) {
      const boundLane = isPerLane ? laneNo : parseIntDataset(ds.lane)
      const boundSlotId = typeof rawSlotId === 'string' ? rawSlotId.trim() : ''
      const boundRound = parseIntDataset(ds.round)
      if (
        boundLane !== resolved.laneNo ||
        !boundSlotId ||
        boundSlotId !== resolved.slotId ||
        boundRound === null ||
        boundRound <= 0 ||
        boundRound !== resolved.round
      ) {
        return false
      }
    }

    const renderedPad = isPerLane
      ? (Array.isArray(this.data.pads) ? this.data.pads.find(p => p && p.no === laneNo) : null)
      : this.data.fp
    if (renderedPad) {
      const renderedLane = isPerLane ? renderedPad.no : renderedPad.l
      if (
        !renderedPad.ok ||
        renderedLane !== resolved.laneNo ||
        renderedPad.id !== resolved.slotId ||
        renderedPad.rd !== resolved.round
      ) {
        return false
      }
    }

    this._padContacts.set(key, {
      key,
      isPerLane,
      laneNo: resolved.laneNo,
      slotId: resolved.slotId,
      round: resolved.round,
      point,
      sessionId: st.sessionId,
      generation: this._generation,
      authRound: this._authRound,
      cancelled: false
    })
    return true
  },

  _handlePadTouchMove(event, isPerLane) {
    const laneNo = isPerLane ? parseIntDataset(event?.currentTarget?.dataset?.lane) : null
    const key = isPerLane ? (laneNo !== null ? `lane:${laneNo}` : '') : 'single'
    if (!key) return
    const contact = this._padContacts.get(key)
    if (!contact) return
    if (!isPerLane && Array.isArray(event?.touches) && event.touches.length > 1) {
      contact.cancelled = true
      this._padContacts.delete(key)
      return
    }
    const touches = Array.isArray(event?.changedTouches) && event.changedTouches.length
      ? event.changedTouches
      : (Array.isArray(event?.touches) ? event.touches : [])
    const matched = touches.find(t => t && t.identifier === contact.point.id)
    if (matched && !isSameTouch(contact.point, extractTouchPoint(matched))) {
      contact.cancelled = true
      this._padContacts.delete(key)
    }
  },

  _handlePadTouchCancel(event, isPerLane) {
    const laneNo = isPerLane ? parseIntDataset(event?.currentTarget?.dataset?.lane) : null
    const key = isPerLane ? (laneNo !== null ? `lane:${laneNo}` : '') : 'single'
    if (!key) return
    const contact = this._padContacts.get(key)
    if (contact) {
      contact.cancelled = true
      this._padContacts.delete(key)
    }
  },

  _handlePadTouchEnd(event, isPerLane) {
    const laneNo = isPerLane ? parseIntDataset(event?.currentTarget?.dataset?.lane) : null
    const key = isPerLane ? (laneNo !== null ? `lane:${laneNo}` : '') : 'single'
    if (!key) return false
    const contact = this._padContacts.get(key)
    if (!contact) return false
    this._padContacts.delete(key)
    if (contact.cancelled) return false

    const changed = Array.isArray(event?.changedTouches) ? event.changedTouches : []
    if (changed.length > 0) {
      const ended = changed.find(t => t && t.identifier === contact.point.id)
      if (!ended || !isSameTouch(contact.point, extractTouchPoint(ended))) {
        return false
      }
    }

    if (!this._canOperate() || !this._engine) return false
    if (this.data.manageOpen || this.data.rosterOpen || this.data.historyOpen || this._configModal || this.data.configModal || this._confirmAbandon) return false
    if (contact.generation !== this._generation || contact.authRound !== this._authRound) return false

    const st = this._engine.getState()
    if (st.status !== SESSION_STATUS.RUNNING || st.sessionId !== contact.sessionId) return false
    if (this._isLaneTouchLocked(contact.laneNo, st.activeMs)) return false

    // Re-verify locked target has not changed between press and release.
    const resolved = isPerLane
      ? this._resolvePadTargetForLane(st, contact.laneNo)
      : this._resolveSinglePadTarget(st)
    if (
      !resolved.ok ||
      resolved.laneNo !== contact.laneNo ||
      resolved.slotId !== contact.slotId ||
      resolved.round !== contact.round
    ) {
      return false
    }

    return this._performTouch(contact.laneNo, contact.slotId)
  },

  onPrimaryTouchStart(event) {
    return this._handlePadTouchStart(event, false)
  },

  onPrimaryTouchMove(event) {
    this._handlePadTouchMove(event, false)
  },

  onPrimaryTouchEnd(event) {
    return this._handlePadTouchEnd(event, false)
  },

  onPrimaryTouchCancel(event) {
    this._handlePadTouchCancel(event, false)
  },

  onLanePadTouchStart(event) {
    return this._handlePadTouchStart(event, true)
  },

  onLanePadTouchMove(event) {
    this._handlePadTouchMove(event, true)
  },

  onLanePadTouchEnd(event) {
    return this._handlePadTouchEnd(event, true)
  },

  onLanePadTouchCancel(event) {
    this._handlePadTouchCancel(event, true)
  },

  onFocusTouch() {
    if (!this._canOperate() || !this._engine) return false
    const st = this._engine.getState()
    if (st.status !== SESSION_STATUS.RUNNING) return false
    const resolved = this._resolveSinglePadTarget(st)
    if (!resolved.ok) {
      if (resolved.explicit && resolved.reason) this._toast(resolved.reason)
      return false
    }
    return this._performTouch(resolved.laneNo, resolved.slotId)
  },

  onSwimmerTouch(event) {
    if (!this._canOperate() || !this._engine) return false
    const laneNo = parseIntDataset(event?.currentTarget?.dataset?.lane)
    const slotId = event?.currentTarget?.dataset?.slot
    if (laneNo === null || !slotId) return false
    return this._performTouch(laneNo, slotId)
  },

  _performTouch(laneNo, slotId) {
    const sample = this._sampleActionMs()
    if (!sample.ok) return false
    const res = this._engine.recordTouch({ laneNo, slotId, activeMs: sample.activeMs })
    if (!res.ok) {
      this._toast(res.message || '当前不可触壁')
      return false
    }
    try { wx.vibrateShort?.({ type: 'light' }) } catch (err) { /* Optional. */ }
    this._dispatchEngineEvents(res.events, res.activeMs)
    this._saveSnapshotSafe()
    if (res.sessionFinished) {
      this._onSessionFinished()
    } else {
      const lockToken = this._armLaneTouchLock(laneNo, res.activeMs)
      this._emitViewDiff({
        highFreq: true,
        onRendered: () => this._releaseLaneTouchLock(laneNo, lockToken)
      })
    }
    return true
  },

  // --- Poolside Manage Drawer (High-risk actions isolated from poolside touch pads) ---
  onNoop() {},

  _buildManageProjection(state) {
    if (!state || !Array.isArray(state.lanes) || state.lanes.length === 0) return null
    const lane = state.lanes.find(l => l.laneNo === this._manageLaneNo) || state.lanes[0]
    this._manageLaneNo = lane.laneNo
    let selectedSw = lane.swimmers.find(s => s.slotId === this._manageSlotId) || null
    if (!selectedSw && lane.swimmers.length > 0) {
      selectedSw = lane.swimmers.find(s => s.phase === SWIMMER_PHASE.SWIMMING || s.phase === SWIMMER_PHASE.WAITING) || lane.swimmers[0]
      this._manageSlotId = selectedSw.slotId
    }
    const isRunning = state.status === SESSION_STATUS.RUNNING
    const isUnifiedRest = lane.restUntilMs !== null && !lane.done
    const labels = phaseLabelsFor(state.config.restMode)
    const selectedPhase = selectedSw?.phase === SWIMMER_PHASE.WAIT_LANE
      ? '本趟已处理，' + labels.WAIT_LANE
      : labels[selectedSw?.phase]
    const pendingCount = lane.swimmers.filter(
      s => s.phase === SWIMMER_PHASE.WAITING || s.phase === SWIMMER_PHASE.SWIMMING
    ).length
    const canSkip = Boolean(
      isRunning &&
      selectedSw &&
      (selectedSw.phase === SWIMMER_PHASE.WAITING || selectedSw.phase === SWIMMER_PHASE.SWIMMING)
    )
    const canWithdraw = Boolean(
      isRunning &&
      selectedSw &&
      !selectedSw.withdrawn &&
      selectedSw.phase !== SWIMMER_PHASE.DONE &&
      selectedSw.phase !== SWIMMER_PHASE.WITHDRAWN
    )
    const canFinishLane = Boolean(isRunning && !lane.done && !isUnifiedRest && pendingCount > 0)

    return {
      laneNo: lane.laneNo,
      laneLabel: lane.label || `${lane.laneNo}道`,
      pendingCount,
      canSkip,
      canWithdraw,
      canFinishLane,
      lanes: state.lanes.map(l => ({
        no: l.laneNo,
        lb: l.label || `${l.laneNo}道`,
        bc: `iv-lane-badge-${l.laneNo}`,
        selected: l.laneNo === lane.laneNo
      })),
      swimmers: lane.swimmers.map(sw => ({
        id: sw.slotId,
        nm: sw.name,
        rd: `${sw.round}/${state.config.repetitions}`,
        ph: sw.phase,
        lb: labels[sw.phase],
        selected: Boolean(selectedSw && sw.slotId === selectedSw.slotId)
      })),
      selectedSummary: selectedSw
        ? `${lane.laneNo}道 · ${selectedSw.name}（第${selectedSw.round}/${state.config.repetitions}趟 · ${selectedPhase}）`
        : '请选择队员'
    }
  },

  onOpenManageDrawer() {
    if (!this._canOperate() || !this._engine) return false
    const st = this._engine.getState()
    if (st.status !== SESSION_STATUS.RUNNING && st.status !== SESSION_STATUS.PAUSED) return false
    this._padContacts?.clear()
    this._clearLaneTouchLocks()
    this._manageLaneNo = Number.isSafeInteger(this._focusLaneNo) && this._focusLaneNo >= 1 && this._focusLaneNo <= st.lanes.length
      ? this._focusLaneNo
      : 1
    this._manageSlotId = this._focusSlotId || ''
    this._manageConfirm = null
    const manageState = this._buildManageProjection(st)
    this.setData({
      manageOpen: true,
      manageLaneNo: this._manageLaneNo,
      manageSlotId: this._manageSlotId,
      manageState,
      manageConfirm: null
    })
    return true
  },

  onCloseManageDrawer() {
    this._padContacts?.clear()
    this._clearLaneTouchLocks()
    this._manageConfirm = null
    this.setData({
      manageOpen: false,
      manageState: null,
      manageConfirm: null
    })
  },

  onSelectManageLane(event) {
    if (!this._canOperate() || !this._engine || !this.data.manageOpen) return
    const laneNo = parseIntDataset(event?.currentTarget?.dataset?.lane)
    const st = this._engine.getState()
    if (laneNo === null || laneNo < 1 || laneNo > st.lanes.length) return
    this._manageLaneNo = laneNo
    this._manageSlotId = ''
    this._manageConfirm = null
    const manageState = this._buildManageProjection(st)
    this.setData({
      manageLaneNo: this._manageLaneNo,
      manageSlotId: this._manageSlotId,
      manageState,
      manageConfirm: null
    })
  },

  onSelectManageSwimmer(event) {
    if (!this._canOperate() || !this._engine || !this.data.manageOpen) return
    const slotId = typeof event?.currentTarget?.dataset?.slot === 'string'
      ? event.currentTarget.dataset.slot.trim()
      : ''
    if (!slotId) return
    this._manageSlotId = slotId
    this._manageConfirm = null
    const manageState = this._buildManageProjection(this._engine.getState())
    this.setData({
      manageSlotId: this._manageSlotId,
      manageState,
      manageConfirm: null
    })
  },

  onManageSkip() {
    if (!this._canOperate() || !this._engine || !this.data.manageOpen) return false
    const st = this._engine.getState()
    if (st.status !== SESSION_STATUS.RUNNING) {
      this._toast('请先恢复训练再跳过本趟')
      return false
    }
    const lane = st.lanes.find(l => l.laneNo === this._manageLaneNo)
    const sw = lane?.swimmers.find(s => s.slotId === this._manageSlotId)
    if (!sw || (sw.phase !== SWIMMER_PHASE.WAITING && sw.phase !== SWIMMER_PHASE.SWIMMING)) {
      this._toast('仅待发令或游进中队员可跳过本趟')
      this.setData({ manageState: this._buildManageProjection(st) })
      return false
    }
    const ok = this.onSkipSwimmer({ currentTarget: { dataset: { lane: lane.laneNo, slot: sw.slotId } } })
    if (ok && this._engine && this._engine.getState().status !== SESSION_STATUS.FINISHED) {
      this.onCloseManageDrawer()
      this._toast(`已跳过 ${lane.laneNo}道 · ${sw.name} 本趟`)
    }
    return ok
  },

  onManageRequestWithdraw() {
    if (!this._canOperate() || !this._engine || !this.data.manageOpen) return false
    const st = this._engine.getState()
    if (st.status !== SESSION_STATUS.RUNNING) return false
    const lane = st.lanes.find(l => l.laneNo === this._manageLaneNo)
    const sw = lane?.swimmers.find(s => s.slotId === this._manageSlotId)
    if (!sw || sw.withdrawn || sw.phase === SWIMMER_PHASE.DONE || sw.phase === SWIMMER_PHASE.WITHDRAWN) {
      this._toast('该队员当前状态不可退水')
      this.setData({ manageState: this._buildManageProjection(st) })
      return false
    }
    this._manageConfirm = {
      type: 'withdraw',
      laneNo: lane.laneNo,
      slotId: sw.slotId,
      name: sw.name,
      title: '确认中途退水',
      desc: `确认让 ${lane.laneNo}道 · ${sw.name} 中途退水？退水后不再参与后续趟次。`
    }
    this.setData({ manageConfirm: this._manageConfirm })
    return true
  },

  onManageRequestFinishLane() {
    if (!this._canOperate() || !this._engine || !this.data.manageOpen) return false
    const st0 = this._engine.getState()
    if (st0.status !== SESSION_STATUS.RUNNING) return false
    const sample = this._sampleActionMs()
    if (!sample.ok) return false
    const tickRes = this._engine.tick(sample.activeMs)
    if (tickRes.ok && tickRes.events && tickRes.events.length) {
      this._dispatchEngineEvents(tickRes.events, tickRes.activeMs)
    }
    if (tickRes.status === SESSION_STATUS.FINISHED) {
      this._onSessionFinished()
      return false
    }
    const st = this._engine.getState()
    if (st.status !== SESSION_STATUS.RUNNING) return false
    const lane = st.lanes.find(l => l.laneNo === this._manageLaneNo)
    const isUnifiedRest = lane?.restUntilMs !== null && !lane?.done
    const targets = collectFinishLaneTargets(lane)
    if (!lane || lane.done || isUnifiedRest || targets.length <= 0) {
      this._toast('该道暂无待收尾队员')
      this.setData({ manageState: this._buildManageProjection(st) })
      return false
    }
    this._manageConfirm = buildFinishLaneConfirm(lane.laneNo, targets)
    this._emitViewDiff({ highFreq: true, state: st })
    this.setData({
      manageConfirm: this._manageConfirm,
      manageState: this._buildManageProjection(st)
    })
    return true
  },

  onManageCancelConfirm() {
    this._manageConfirm = null
    this.setData({ manageConfirm: null })
  },

  onManageConfirmAction() {
    if (!this._canOperate() || !this._engine || !this.data.manageOpen || !this._manageConfirm) return false
    const action = this._manageConfirm
    const st = this._engine.getState()
    if (st.status !== SESSION_STATUS.RUNNING) {
      this._manageConfirm = null
      this.setData({ manageConfirm: null, manageState: this._buildManageProjection(st) })
      this._toast('请先恢复训练后再执行')
      return false
    }

    if (action.type === 'withdraw') {
      const lane = st.lanes.find(l => l.laneNo === action.laneNo)
      const sw = lane?.swimmers.find(s => s.slotId === action.slotId)
      if (!sw || sw.withdrawn || sw.phase === SWIMMER_PHASE.DONE || sw.phase === SWIMMER_PHASE.WITHDRAWN) {
        this._manageConfirm = null
        this.setData({ manageConfirm: null, manageState: this._buildManageProjection(st) })
        this._toast('目标状态已变更，无法退水')
        return false
      }
      const ok = this.onWithdrawSwimmer({ currentTarget: { dataset: { lane: action.laneNo, slot: action.slotId } } })
      if (ok && this._engine && this._engine.getState().status !== SESSION_STATUS.FINISHED) {
        this.onCloseManageDrawer()
        this._toast(`${action.laneNo}道 · ${sw.name} 已退水`)
      }
      return ok
    }

    if (action.type === 'finishLane') {
      const sample = this._sampleActionMs()
      if (!sample.ok) {
        this._manageConfirm = null
        this.setData({ manageConfirm: null, manageState: this._buildManageProjection(this._engine.getState()) })
        return false
      }
      const tickRes = this._engine.tick(sample.activeMs)
      if (tickRes.ok && tickRes.events && tickRes.events.length) {
        this._dispatchEngineEvents(tickRes.events, tickRes.activeMs)
      }
      if (tickRes.status === SESSION_STATUS.FINISHED) {
        this._onSessionFinished()
        return false
      }
      const stNow = this._engine.getState()
      if (stNow.status !== SESSION_STATUS.RUNNING) {
        this._manageConfirm = null
        this.setData({ manageConfirm: null, manageState: this._buildManageProjection(stNow) })
        this._toast('请先恢复训练后再执行')
        return false
      }
      const lane = stNow.lanes.find(l => l.laneNo === action.laneNo)
      const isUnifiedRest = lane?.restUntilMs !== null && !lane?.done
      const liveTargets = collectFinishLaneTargets(lane)
      if (!lane || lane.done || isUnifiedRest || liveTargets.length <= 0) {
        this._manageConfirm = null
        this.setData({ manageConfirm: null, manageState: this._buildManageProjection(stNow) })
        this._toast('该道已无待收尾队员')
        return false
      }
      if (!sameFinishLaneTargets(action.targets, liveTargets)) {
        this._manageConfirm = buildFinishLaneConfirm(lane.laneNo, liveTargets, { changed: true })
        this._emitViewDiff({ highFreq: true, state: stNow })
        this.setData({
          manageConfirm: this._manageConfirm,
          manageState: this._buildManageProjection(stNow)
        })
        this._toast('该道待收尾队员已变化，请核对后再次确认')
        return false
      }
      const ok = this._executeFinishLaneRound(action.laneNo, sample.activeMs)
      if (ok && this._engine && this._engine.getState().status !== SESSION_STATUS.FINISHED) {
        this.onCloseManageDrawer()
        this._toast(`${action.laneNo}道 已收尾（${liveTargets.length}人记跳过）`)
      }
      return ok
    }

    return false
  },

  onSkipSwimmer(event) {
    if (!this._canOperate() || !this._engine) return false
    const laneNo = parseIntDataset(event?.currentTarget?.dataset?.lane)
    const slotId = event?.currentTarget?.dataset?.slot
    if (laneNo === null || !slotId) return false
    const sample = this._sampleActionMs()
    if (!sample.ok) return false
    const res = this._engine.skipRep({ laneNo, slotId, activeMs: sample.activeMs })
    if (!res.ok) {
      this._toast(res.message || '当前不可跳过')
      return false
    }
    this._dispatchEngineEvents(res.events, res.activeMs)
    this._saveSnapshotSafe()
    if (res.sessionFinished) {
      this._onSessionFinished()
    } else {
      const stNow = this._engine.getState()
      this._emitViewDiff({ highFreq: stNow.status === SESSION_STATUS.RUNNING, state: stNow })
    }
    return true
  },

  onWithdrawSwimmer(event) {
    if (!this._canOperate() || !this._engine) return false
    const laneNo = parseIntDataset(event?.currentTarget?.dataset?.lane)
    const slotId = event?.currentTarget?.dataset?.slot
    if (laneNo === null || !slotId) return false
    const sample = this._sampleActionMs()
    if (!sample.ok) return false
    const res = this._engine.withdrawSwimmer({ laneNo, slotId, activeMs: sample.activeMs })
    if (!res.ok) {
      this._toast(res.message || '当前不可退水')
      return false
    }
    this._dispatchEngineEvents(res.events, res.activeMs)
    this._saveSnapshotSafe()
    if (res.sessionFinished) {
      this._onSessionFinished()
    } else {
      const stNow = this._engine.getState()
      this._emitViewDiff({ highFreq: stNow.status === SESSION_STATUS.RUNNING, state: stNow })
    }
    return true
  },

  _executeFinishLaneRound(laneNo, activeMs) {
    const res = this._engine.finishLaneRound({ laneNo, activeMs })
    if (!res.ok) {
      this._toast(res.message || '该道暂无待收尾队员')
      return false
    }
    this._dispatchEngineEvents(res.events, res.activeMs)
    this._saveSnapshotSafe()
    if (res.sessionFinished) {
      this._onSessionFinished()
    } else {
      const stNow = this._engine.getState()
      this._emitViewDiff({ highFreq: stNow.status === SESSION_STATUS.RUNNING, state: stNow })
    }
    return true
  },

  onFinishLaneRound(event) {
    if (!this._canOperate() || !this._engine) return false
    const laneNo = parseIntDataset(event?.currentTarget?.dataset?.lane)
    if (laneNo === null) return false
    const sample = this._sampleActionMs()
    if (!sample.ok) return false
    return this._executeFinishLaneRound(laneNo, sample.activeMs)
  },

  onUndoAction() {
    if (!this._canOperate() || !this._engine) return false
    const stBefore = this._engine.getState()
    let tickRes = null
    let checkActiveMs
    if (stBefore.status === SESSION_STATUS.RUNNING) {
      const sample = this._sampleActionMs()
      if (!sample.ok) return false
      tickRes = this._engine.tick(sample.activeMs)
      if (!tickRes.ok) return false
      if (tickRes.status === SESSION_STATUS.FINISHED) {
        this._dispatchEngineEvents(tickRes.events, tickRes.activeMs)
        this._onSessionFinished()
        return false
      }
      checkActiveMs = sample.activeMs
    }
    const res = checkActiveMs !== undefined
      ? this._engine.undoLastAction(checkActiveMs)
      : this._engine.undoLastAction()
    if (!res.ok) {
      if (tickRes) {
        const stAfter = this._engine.getState()
        this._dispatchEngineEvents(tickRes.events, tickRes.activeMs, stAfter)
        if (tickRes.revision !== stBefore.revision) {
          this._saveSnapshotSafe()
        }
        this._emitViewDiff({ highFreq: stAfter.status === SESSION_STATUS.RUNNING, state: stAfter })
      }
      this._toast(res.message || '无法撤销')
      return false
    }
    const prevLastGoMs = this._lastGoMs
    this._resetAudioSchedule(res.activeMs)
    this._padContacts?.clear()
    this._clearLaneTouchLocks()
    this._saveSnapshotSafe()
    const stNow = this._engine.getState()
    if (tickRes && tickRes.events && tickRes.events.length > 0) {
      this._lastGoMs = prevLastGoMs
      this._dispatchEngineEvents(tickRes.events, res.activeMs, stNow)
      if (this._lastGoMs < res.activeMs) this._lastGoMs = res.activeMs
    }
    this._emitViewDiff({ highFreq: stNow.status === SESSION_STATUS.RUNNING, state: stNow })
    this._toast('已撤销上一笔操作')
    return true
  },

  onPauseInterval() {
    if (!this._canOperate() || !this._engine) return false
    if (this._engine.getState().status !== SESSION_STATUS.RUNNING) return false
    const sample = this._sampleActionMs()
    if (!sample.ok) return false
    const res = this._engine.pause(sample.activeMs, { reason: 'manual' })
    this._stopTickTimer()
    this._resetAudioSchedule(res.activeMs)
    this._padContacts?.clear()
    this._clearLaneTouchLocks()
    if (res.finished || this._engine.getState().status === SESSION_STATUS.FINISHED) {
      this._onSessionFinished()
      return true
    }
    if (!res.ok) {
      this._toast(res.message || '暂停失败')
      return false
    }
    this._pauseBanner = '训练已暂停，计时与倒计时已冻结。'
    this._saveSnapshotSafe()
    this._emitViewDiff()
    this.setData({ pauseBanner: this._pauseBanner })
    return true
  },

  onResumeInterval() {
    if (!this._canOperate() || !this._engine) return false
    const st = this._engine.getState()
    if (st.status !== SESSION_STATUS.PAUSED) return false
    const frozenMs = st.activeMs
    this._clock = createClock({ initialTime: frozenMs })
    const res = this._engine.resume(frozenMs)
    if (!res.ok) {
      this._toast(res.message || '恢复失败')
      return false
    }
    this._resetAudioSchedule(frozenMs)
    this._pauseBanner = ''
    this._confirmAbandon = false
    this._dispatchEngineEvents(res.events, res.activeMs)
    this._saveSnapshotSafe()
    this._emitViewDiff()
    this.setData({ pauseBanner: '', confirmAbandon: false })
    this._startTickTimer()
    return true
  },

  onPromptAbandon() {
    if (this._auth?.status === 'unknown' && this._engine &&
      this._visible && !this._unloading && !this._unloaded && !this._hostDetached &&
      !this._leavingAssistant && !this._modeBlocked) {
      if (isEmbeddedDrill(this)) {
        return this._requestUnknownAbandonAndExit()
      }
      return false
    }
    if (!this._canOperate() || !this._engine) return
    this._confirmAbandon = true
    this.setData({ confirmAbandon: true })
  },

  onCancelAbandon() {
    this._confirmAbandon = false
    this.setData({ confirmAbandon: false })
  },

  onConfirmAbandon() {
    if (!this._canOperate() || !this._engine) return false
    const cleared = this._clearActiveSnapshotVerified({
      unconfirmedMessage: '清理旧快照未确认，请重试放弃后再开启新训练。',
      errorMessage: '清理旧快照失败，请重试放弃后再开启新训练。'
    })
    if (!cleared.ok) {
      this._storeProtected = true
      this._storageFailureKind = 'clear'
      this._storageError = cleared.message
      if (!this._unloading && !this._unloaded) {
        this.setData({
          storeProtected: true,
          storageError: this._storageError,
          confirmAbandon: this._confirmAbandon
        })
      }
      this._toast('清理旧快照失败，请重试')
      return false
    }
    this._stopTickTimer()
    this._drillCues?.stopAll()
    this._engine = null
    this._clock = null
    this._viewDiffer = null
    this._pendingRecovery = null
    this._confirmAbandon = false
    this._pauseBanner = ''
    this._storeProtected = false
    this._storageError = ''
    this._storageFailureKind = ''
    this._pendingArchiveSnapshot = null
    this._lastSavedSessionId = ''
    this._lastSavedRevision = -1
    this._archivedSessionId = ''
    this._publishAllState()
    return true
  },

  _retryClearActiveSnapshot({ allowInUnknown = false } = {}) {
    if (!this._store) return false
    if (!allowInUnknown && !this._canOperate()) return false
    if (allowInUnknown && (!this._owner || this._unloading || this._unloaded || this._hostDetached || this._modeBlocked)) {
      return false
    }
    const cleared = this._clearActiveSnapshotVerified({
      unconfirmedMessage: '清理旧快照未确认，请重试清理后再开启新训练。',
      errorMessage: '清理旧快照失败，请重试清理后再开启新训练。'
    })
    if (!cleared.ok) {
      this._storeProtected = true
      this._storageFailureKind = 'clear'
      this._storageError = cleared.message
      if (!this._engine && cleared.snapshot && !this._pendingRecovery) {
        this._pendingRecovery = cleared.snapshot
      }
      if (!this._unloading && !this._unloaded) {
        if (allowInUnknown || !this._hasScope()) {
          this._publishGuardState()
        } else {
          const patch = { storeProtected: true, storageError: this._storageError }
          if (!this._engine) patch.recovery = this._buildRecoveryProjection()
          if (patch.recovery || this._pendingRecovery) {
            if (this.data.v2InfoVisible || this.data.v2InfoKey) {
              Object.assign(patch, { v2InfoVisible: false, v2InfoKey: '', v2InfoTitle: '', v2InfoLines: [] })
            }
            patch.v2MoreOpen = false
            Object.assign(patch, clearedIntervalV3Display())
            if (!this._engine && this.data.cfg && typeof this.data.cfg === 'object') {
              patch.cfg = this._buildDraftProjection({ clearFormula: true })
            }
          }
          this.setData(patch)
        }
      }
      return false
    }
    this._storeProtected = false
    this._storageError = ''
    this._storageFailureKind = ''
    this._lastSavedSessionId = ''
    this._lastSavedRevision = -1
    if (!this._engine) {
      this._pendingRecovery = null
      this._pendingArchiveSnapshot = null
      this._notice = ''
    }
    if (!this._unloading && !this._unloaded) {
      if (allowInUnknown || !this._hasScope()) {
        this._publishGuardState()
      } else if (!this._engine) {
        this.setData(this._idleConfigPatch({ recovery: null, notice: '', storeProtected: false, storageError: '' }))
      } else {
        this.setData({ storeProtected: false, storageError: '' })
      }
      this._toast('旧快照已清理')
    }
    return true
  },

  _retryPersistCurrentFailure({ allowInUnknown = false } = {}) {
    if (!this._store) return false
    if (!allowInUnknown && !this._canOperate()) return false
    if (allowInUnknown && (!this._owner || this._unloading || this._unloaded || this._hostDetached || this._modeBlocked)) {
      return false
    }
    if (this._storageFailureKind === 'archive') {
      return this._saveArchiveCore({ allowInUnknown })
    }
    if (this._storageFailureKind === 'clear') {
      return this._retryClearActiveSnapshot({ allowInUnknown })
    }
    if (!this._engine) return false
    return this._saveSnapshotSafe()
  },

  onRetrySave() {
    const canRetryInUnknown = Boolean(
      this._auth?.status === 'unknown' &&
      this._storeProtected &&
      this._store &&
      this._owner &&
      this._visible &&
      !this._unloading &&
      !this._unloaded &&
      !this._hostDetached &&
      !this._leavingAssistant &&
      !this._modeBlocked
    )
    if (!this._canOperate() && !canRetryInUnknown) return false
    if (this._storageFailureKind === 'clear') {
      return this._retryClearActiveSnapshot({ allowInUnknown: canRetryInUnknown })
    }
    if (!this._engine && !this._pendingArchiveSnapshot) return false
    if (this._storageFailureKind === 'archive') {
      return this._saveArchiveCore({ allowInUnknown: canRetryInUnknown })
    }
    const ok = this._saveSnapshotSafe()
    if (ok) {
      if (canRetryInUnknown) this._publishGuardState()
      this._toast('本机快照已保存')
    }
    return ok
  },

  // --- Settlement, Archive & Export Handlers ---
  _saveArchiveCore({ allowInUnknown = false } = {}) {
    if (this._saving || !this._store) return false
    if (!allowInUnknown && !this._canOperate()) return false
    if (allowInUnknown && (!this._owner || this._unloading || this._unloaded || this._hostDetached || this._modeBlocked)) {
      return false
    }
    let sourceSnapshot = null
    if (this._engine && this._engine.getState().status === SESSION_STATUS.FINISHED) {
      sourceSnapshot = this._engine.exportSnapshot()
    } else if (this._pendingArchiveSnapshot && this._pendingArchiveSnapshot.status === SESSION_STATUS.FINISHED) {
      sourceSnapshot = this._pendingArchiveSnapshot
    } else {
      return false
    }
    this._saving = true
    try {
      const prepared = prepareSnapshotForStorage(sourceSnapshot, {
        mode: 'archive',
        scopeKey: this._store?.scope?.scopeKey || ''
      })
      this._pendingArchiveSnapshot = prepared.snapshot || sourceSnapshot
      if (!prepared.ok) {
        this._storeProtected = true
        this._storageFailureKind = 'archive'
        this._storageError = '归档数据超出本机单键容量上限，请先复制成绩摘要或导出 CSV 备份。'
        if (!this._unloading && !this._unloaded) {
          this.setData({ storeProtected: true, storageError: this._storageError })
        }
        return false
      }
      const res = this._store.archiveSession(prepared.snapshot)
      if (!res || !res.ok) {
        this._storeProtected = true
        this._storageFailureKind = 'archive'
        this._storageError = '成绩归档写入失败，请重试保存或先复制成绩。'
        if (!this._unloading && !this._unloaded) {
          this.setData({ storeProtected: true, storageError: this._storageError })
        }
        return false
      }
      this._archivedSessionId = res.sessionId
      this._pendingArchiveSnapshot = null
      const cleared = this._clearActiveSnapshotVerified({
        unconfirmedMessage: '成绩已归档，但活动快照清理未确认，请先重试清理后再开启新训练。',
        errorMessage: '成绩已归档，但清理活动快照失败，请先重试清理后再开启新训练。'
      })
      if (!cleared.ok) {
        this._storeProtected = true
        this._storageFailureKind = 'clear'
        this._storageError = cleared.message
        if (!this._unloading && !this._unloaded) {
          if (!allowInUnknown && this._hasScope() && this._engine) {
            this.setData({
              storeProtected: true,
              storageError: this._storageError,
              settlement: buildSettlementProjection(this._engine, true)
            })
          } else {
            this.setData({ storeProtected: true, storageError: this._storageError })
            this._publishGuardState()
          }
        }
        return false
      }
      this._storeProtected = false
      this._storageError = ''
      this._storageFailureKind = ''
      this._lastSavedSessionId = ''
      this._lastSavedRevision = -1
      if (!this._unloading && !this._unloaded) {
        if (!allowInUnknown && this._hasScope() && this._engine) {
          this.setData({
            storeProtected: false,
            storageError: '',
            settlement: buildSettlementProjection(this._engine, true)
          })
          this._toast('成绩已归档至本机历史')
        } else {
          this.setData({ storeProtected: false, storageError: '' })
          this._publishGuardState()
          this._toast('成绩已归档至本机历史')
        }
      }
      return true
    } catch (err) {
      this._storeProtected = true
      this._storageFailureKind = 'archive'
      this._storageError = '成绩归档异常，请先复制成绩或重试。'
      if (!this._unloading && !this._unloaded) {
        this.setData({ storeProtected: true, storageError: this._storageError })
      }
      return false
    } finally {
      this._saving = false
    }
  },

  onSaveArchive() {
    if (!this._canOperate() || !this._engine || this._saving) return false
    if (this._engine.getState().status !== SESSION_STATUS.FINISHED) return false
    return this._saveArchiveCore({ allowInUnknown: false })
  },

  onCopySummary() {
    if (!this._canOperate() || this._exporting) return false
    const source = this._historyDetailSnapshot || this._engine
    if (!source) return false
    this._exporting = true
    try {
      const text = exportIntervalSummaryText(source)
      wx.setClipboardData?.({
        data: text,
        success: () => { if (!this._unloading && this._visible) this._toast('成绩摘要已复制') },
        fail: () => { if (!this._unloading && this._visible) this._toast('复制失败，请重试') }
      })
      return text
    } catch (err) {
      this._toast('生成成绩摘要失败')
      return false
    } finally {
      this._exporting = false
    }
  },

  onExportCsv() {
    if (!this._canOperate() || this._exporting) return false
    const source = this._historyDetailSnapshot || this._engine
    if (!source) return false
    this._exporting = true
    try {
      const csv = exportIntervalCsv(source)
      wx.setClipboardData?.({
        data: csv,
        success: () => { if (!this._unloading && this._visible) this._toast('CSV 成绩已复制到剪贴板') },
        fail: () => { if (!this._unloading && this._visible) this._toast('导出 CSV 失败，请重试') }
      })
      return csv
    } catch (err) {
      this._toast('生成 CSV 失败')
      return false
    } finally {
      this._exporting = false
    }
  },

  onNewConfig() {
    if (!this._canOperate()) return false
    const cleared = this._clearActiveSnapshotVerified({
      unconfirmedMessage: '清理旧快照未确认，请重试清理后再新建训练。',
      errorMessage: '清理旧快照失败，请重试清理后再新建训练。'
    })
    if (!cleared.ok) {
      this._storeProtected = true
      this._storageFailureKind = 'clear'
      this._storageError = cleared.message
      if (!this._engine && cleared.snapshot && !this._pendingRecovery) {
        this._pendingRecovery = cleared.snapshot
      }
      if (!this._unloading && !this._unloaded) {
        const patch = { storeProtected: true, storageError: this._storageError }
        if (!this._engine) patch.recovery = this._buildRecoveryProjection()
        if (patch.recovery || this._pendingRecovery) {
          if (this.data.v2InfoVisible || this.data.v2InfoKey) {
            Object.assign(patch, { v2InfoVisible: false, v2InfoKey: '', v2InfoTitle: '', v2InfoLines: [] })
          }
          patch.v2MoreOpen = false
          Object.assign(patch, clearedIntervalV3Display())
          if (!this._engine && this.data.cfg && typeof this.data.cfg === 'object') {
            patch.cfg = this._buildDraftProjection({ clearFormula: true })
          }
        }
        this.setData(patch)
      }
      this._toast('清理旧快照失败，请重试')
      return false
    }
    this._stopTickTimer()
    this._drillCues?.stopAll()
    this._engine = null
    this._clock = null
    this._viewDiffer = null
    this._pendingRecovery = null
    this._archivedSessionId = ''
    this._confirmAbandon = false
    this._pauseBanner = ''
    this._storeProtected = false
    this._storageError = ''
    this._storageFailureKind = ''
    this._pendingArchiveSnapshot = null
    this._lastSavedSessionId = ''
    this._lastSavedRevision = -1
    this._publishAllState()
    return true
  },

  // --- History Drawer ---
  onOpenHistory() {
    if (!this._canOperate() || this._configModal || this.data.configModal) return false
    const items = this._store.listHistory().map(item => ({
      sessionId: item.sessionId,
      title: item.title,
      when: formatSavedWhen(item.savedAtMs),
      meta: `${REST_MODE_LABELS[item.restMode].title} · 有效${item.validCount}趟 · ${item.totalDistanceMeters}m`
    }))
    this._historyDetailSnapshot = null
    this._historyDetailEntry = null
    const patch = {
      historyOpen: true,
      hasHistory: items.length > 0,
      historyList: items,
      historyDetail: null,
      historyDetailTitle: ''
    }
    if (this.data.v2InfoVisible || this.data.v2InfoKey) {
      Object.assign(patch, { v2InfoVisible: false, v2InfoKey: '', v2InfoTitle: '', v2InfoLines: [] })
    }
    if (this.data.v2ActionMenu) patch.v2ActionMenu = ''
    this.setData(patch)
  },

  onCloseHistory() {
    this._historyDetailSnapshot = null
    this._historyDetailEntry = null
    this.setData({
      historyOpen: false,
      historyDetail: null,
      historyDetailTitle: ''
    })
  },

  onReadHistory(event) {
    if (!this._canOperate()) return
    const sessionId = event?.currentTarget?.dataset?.id
    if (!sessionId) return
    const res = this._store.loadArchive(sessionId)
    if (!res.ok || !res.archive?.snapshot) {
      this._toast('该条归档已损坏或不存在')
      return
    }
    this._historyDetailSnapshot = res.archive.snapshot
    this._historyDetailEntry = res.archive.entry
    this.setData({
      historyDetail: buildSettlementProjection(res.archive.snapshot, true),
      historyDetailTitle: res.archive.entry?.title || '间歇归档详情'
    })
  },

  onDeleteHistory(event) {
    if (!this._canOperate()) return
    const sessionId = event?.currentTarget?.dataset?.id
    if (!sessionId) return
    this._store.deleteArchive(sessionId)
    if (this._historyDetailEntry?.sessionId === sessionId) {
      this._historyDetailSnapshot = null
      this._historyDetailEntry = null
    }
    this.onOpenHistory()
  },

  // --- Coach Team Roster Import (Targeted Slot Binding / Rebinding / Unbinding) ---
  onOpenRoster(event) {
    if (!this._canOperate() || this._engine || this._configModal || this.data.configModal) return false
    const teams = Array.isArray(this._auth?.teams) ? this._auth.teams : []
    if (!teams.length) {
      this._toast('当前暂无可导入的授权队伍')
      return false
    }
    const ds = event?.currentTarget?.dataset || {}
    const laneNo = parseIntDataset(ds.lane, this._draft.activeLaneNo)
    const lane = this._draft.lanes[laneNo - 1]
    if (!lane || !Array.isArray(lane.swimmers) || lane.swimmers.length === 0) return false

    const rawSlotId = typeof ds.slot === 'string' ? ds.slot.trim() : ''
    const rawOrder = parseIntDataset(ds.order)
    let slotIdx = -1
    if (rawSlotId) {
      slotIdx = lane.swimmers.findIndex(s => s.slotId === rawSlotId)
      if (slotIdx === -1) return false
    } else if (rawOrder !== null) {
      if (rawOrder < 1 || rawOrder > lane.swimmers.length) return false
      slotIdx = rawOrder - 1
    } else {
      const unboundIdx = lane.swimmers.findIndex(s => !s.swimmerId)
      slotIdx = unboundIdx !== -1 ? unboundIdx : 0
    }

    const targetSw = lane.swimmers[slotIdx]
    this._rosterTarget = {
      laneNo: lane.laneNo,
      slotId: targetSw.slotId,
      orderNo: slotIdx + 1
    }
    const teamOptions = teams.map(t => t.name)
    this._rosterRequest++
    this._rosterRows = []
    this._rosterPage = emptyRosterPage()
    const patch = {
      rosterOpen: true,
      rosterTargetLane: lane.laneNo,
      rosterTargetSlotId: targetSw.slotId,
      rosterTargetOrder: slotIdx + 1,
      rosterTargetBound: Boolean(targetSw.swimmerId),
      rosterTargetName: targetSw.swimmerId ? targetSw.name : '',
      teamOptions,
      hasTeams: true,
      rosterTeamIndex: 0,
      rosterTeamId: teams[0].id,
      rosterQuery: '',
      rosterRows: [],
      hasRosterRows: false,
      rosterBusy: false,
      rosterMore: false,
      matching: false,
      rosterNote: ''
    }
    if (this.data.v2InfoVisible || this.data.v2InfoKey) {
      Object.assign(patch, { v2InfoVisible: false, v2InfoKey: '', v2InfoTitle: '', v2InfoLines: [] })
    }
    if (this.data.v2ActionMenu) patch.v2ActionMenu = ''
    this.setData(patch)
    return this._loadRosterPage({ reset: true })
  },

  onCloseRoster() {
    this._rosterRequest++
    this._rosterTarget = null
    this._matching = false
    this._rosterRows = []
    this._rosterPage = emptyRosterPage()
    this.setData({
      rosterOpen: false,
      rosterTargetLane: 0,
      rosterTargetSlotId: '',
      rosterTargetOrder: 0,
      rosterTargetBound: false,
      rosterTargetName: '',
      rosterRows: [],
      hasRosterRows: false,
      rosterBusy: false,
      rosterMore: false,
      matching: false,
      rosterNote: ''
    })
  },

  onUnbindRosterSlot() {
    if (!this._canOperate() || this._engine || this._matching || !this._rosterTarget) return false
    const target = this._rosterTarget
    const lane = this._draft.lanes[target.laneNo - 1]
    if (!lane) return false
    const slotIdx = lane.swimmers.findIndex(s => s.slotId === target.slotId)
    if (slotIdx === -1) return false
    lane.swimmers[slotIdx] = {
      slotId: lane.swimmers[slotIdx].slotId,
      swimmerId: null,
      teamId: '',
      name: `${slotIdx + 1}号`,
      order: slotIdx
    }
    this.setData(this._idleConfigPatch({ notice: '' }))
    this.onCloseRoster()
    return true
  },

  onRosterTeamChange(event) {
    if (!this._canOperate() || this._matching) return
    const teams = Array.isArray(this._auth?.teams) ? this._auth.teams : []
    const idx = parseIntDataset(event?.detail?.value, 0)
    const team = teams[idx]
    if (!team) return
    this._rosterRequest++
    this._rosterRows = []
    this._rosterPage = emptyRosterPage()
    this.setData({
      rosterTeamIndex: idx,
      rosterTeamId: team.id,
      rosterQuery: '',
      rosterRows: [],
      hasRosterRows: false,
      rosterMore: false,
      rosterNote: ''
    })
    return this._loadRosterPage({ reset: true })
  },

  onRosterInput(event) {
    if (!this._canOperate()) return
    this.setData({ rosterQuery: String(event?.detail?.value || '') })
  },

  onSearchRoster() {
    if (!this._canOperate() || this._matching) return
    return this._loadRosterPage({ reset: true })
  },

  onMoreRoster() {
    if (!this._canOperate() || this._matching || this.data.rosterBusy || !this.data.rosterMore) return
    return this._loadRosterPage({ reset: false })
  },

  async _loadRosterPage({ reset = false } = {}) {
    if (!this._canOperate() || !this.data.rosterTeamId || !this._rosterTarget) return null
    const auth = this._auth
    const teamId = this.data.rosterTeamId
    const keyword = (this.data.rosterQuery || '').trim()
    const targetSnap = { ...this._rosterTarget }
    const token = ++this._rosterRequest
    const epoch = this._epoch
    const authRound = this._authRound
    const current = () => this._visible && !this._unloading && !this._unloaded && !this._hostDetached &&
      this._epoch === epoch && this._authRound === authRound && this._rosterRequest === token &&
      Boolean(this._rosterTarget && this._rosterTarget.laneNo === targetSnap.laneNo && this._rosterTarget.slotId === targetSnap.slotId)
    const page = reset ? emptyRosterPage() : this._rosterPage
    this.setData({ rosterBusy: true, rosterNote: '' })
    try {
      const result = await readRoster({ auth, teamId, keyword }, page, current)
      if (!result || !current()) return null
      this._rosterPage = { swimmers: result.swimmers, visited: result.visited, cursor: result.cursor }
      this._rosterRows = reset ? result.rows : this._rosterRows.concat(result.rows)
      const lane = this._draft.lanes[targetSnap.laneNo - 1]
      const usedSet = new Set((lane?.swimmers || []).map(s => s.swimmerId).filter(Boolean))
      const viewRows = this._rosterRows.map(r => ({
        id: r.id,
        name: r.name,
        teamId: r.teamId,
        swimmerNo: r.swimmerNo || '',
        used: usedSet.has(r.id)
      }))
      this.setData({
        rosterBusy: false,
        rosterRows: viewRows,
        hasRosterRows: viewRows.length > 0,
        rosterMore: result.hasMore === true,
        rosterNote: viewRows.length === 0 ? '未查到匹配的在训队员' : ''
      })
      return viewRows
    } catch (err) {
      const sameAuthWindow = this._visible && !this._unloading && !this._unloaded && !this._hostDetached &&
        this._epoch === epoch && this._authRound === authRound
      if (!sameAuthWindow) return null
      if (!current() && !isRosterAuthError(err)) return null
      this._handleRosterAuthChanged({ triggerReverify: true })
      return null
    }
  },

  async onPickRosterSwimmer(event) {
    if (!this._canOperate() || this._engine || this._matching || !this._rosterTarget) return false
    const target = { ...this._rosterTarget }
    const swimmerId = event?.currentTarget?.dataset?.id
    const candidate = this._rosterRows.find(r => r.id === swimmerId)
    if (!candidate) return false
    const lane = this._draft.lanes[target.laneNo - 1]
    if (!lane) return false
    const slotIdx = lane.swimmers.findIndex(s => s.slotId === target.slotId)
    if (slotIdx === -1) return false
    if (lane.swimmers.some(s => s.swimmerId === candidate.id)) {
      this._toast('该队员已在本泳道中')
      return false
    }
    const auth = this._auth
    if (!permits(auth, auth, [candidate])) {
      this._toast('无权导入该队伍队员')
      return false
    }
    const token = ++this._rosterRequest
    const epoch = this._epoch
    const authRound = this._authRound
    const current = () => this._visible && !this._unloading && !this._unloaded && !this._hostDetached &&
      this._epoch === epoch && this._authRound === authRound && this._rosterRequest === token &&
      Boolean(this._rosterTarget && this._rosterTarget.laneNo === target.laneNo && this._rosterTarget.slotId === target.slotId)
    this._matching = true
    this.setData({ matching: true, rosterNote: '' })
    try {
      const verified = await verifyAthlete(auth, candidate, current)
      if (!verified || !current()) return false
      const liveLane = this._draft.lanes[target.laneNo - 1]
      if (!liveLane) return false
      const liveIdx = liveLane.swimmers.findIndex(s => s.slotId === target.slotId)
      if (liveIdx === -1) return false
      if (liveLane.swimmers.some(s => s.swimmerId === verified.id)) {
        this._toast('该队员已在本泳道中')
        return false
      }
      // Strictly in-place replacement on the locked slot (supports full 20-swimmer lane rebinding).
      liveLane.swimmers[liveIdx] = {
        slotId: liveLane.swimmers[liveIdx].slotId,
        swimmerId: verified.id,
        teamId: verified.teamId,
        name: verified.name,
        order: liveIdx
      }
      this.setData(this._idleConfigPatch({ notice: '' }))
      this.onCloseRoster()
      return true
    } catch (err) {
      const sameAuthWindow = this._visible && !this._unloading && !this._unloaded && !this._hostDetached &&
        this._epoch === epoch && this._authRound === authRound
      if (!sameAuthWindow) return false
      if (isRosterAuthError(err)) {
        this._handleRosterAuthChanged({ triggerReverify: true })
        return false
      }
      if (!current()) return false
      this.setData({ rosterNote: err?.message || '队员核验失败，请重试。' })
      return false
    } finally {
      if (current()) {
        this._matching = false
        this.setData({ matching: false })
      } else {
        this._matching = false
      }
    }
  },

  // --- Shared Host Contract: Leave Guard, Mode Switch, Strong Back Approval ---
  _clearRuntimeForUnknownExit({ clearActiveDisk = false } = {}) {
    if (clearActiveDisk) {
      const cleared = this._clearActiveSnapshotVerified({
        unconfirmedMessage: '清理旧快照未确认，请重试放弃退出。',
        errorMessage: '清理旧快照失败，请重试放弃退出。'
      })
      if (!cleared.ok) {
        this._storeProtected = true
        this._storageFailureKind = 'clear'
        this._storageError = cleared.message
        this._publishGuardState()
        this._toast('清理旧快照失败，请重试放弃退出')
        return false
      }
    }
    this._stopTickTimer()
    this._drillCues?.stopAll()
    this._drillCues?.release()
    this._engine = null
    this._clock = null
    this._viewDiffer = null
    this._deferredTickPatch = null
    this._confirmAbandon = false
    this._pauseBanner = ''
    this._storeProtected = false
    this._storageError = ''
    this._storageFailureKind = ''
    this._pendingArchiveSnapshot = null
    this._archivedSessionId = ''
    this._lastSavedSessionId = ''
    this._lastSavedRevision = -1
    this._clearSensitiveRuntimeState({ keepEngine: false })
    this._publishGuardState()
    return true
  },

  _handleUnknownSafeExit(proceed) {
    if (this._leaveModalOpen) return false
    if (this._engine && this._engine.getState().status === SESSION_STATUS.RUNNING) {
      this._pauseEngineSafe('auth-unknown')
    }

    if (!this._engine && !this._storeProtected) {
      if (typeof proceed === 'function') proceed()
      return true
    }

    if (this._engine && !this._storeProtected && !this._isCurrentSnapshotConfirmed() && this._store && this._owner) {
      const st = this._engine.getState()
      if (st.status === SESSION_STATUS.PAUSED || (st.status === SESSION_STATUS.FINISHED && !this._archivedSessionId)) {
        this._saveSnapshotSafe()
      }
    }

    const st = this._engine ? this._engine.getState() : null
    const isFinishedArchived = Boolean(st && st.status === SESSION_STATUS.FINISHED && this._archivedSessionId && !this._storeProtected)
    if (isFinishedArchived) {
      if (typeof proceed === 'function') proceed()
      return true
    }

    const hasUnconfirmedFailure = Boolean(
      this._storeProtected ||
      (this._engine && !this._isCurrentSnapshotConfirmed())
    )

    if (typeof wx.showModal !== 'function') {
      this._toast('确认弹窗不可用，请重试返回。')
      return false
    }

    const snapEpoch = this._epoch
    const snapAuthRound = this._authRound
    const snapEngine = this._engine
    const snapLeaveGen = this._leaveGen
    const isStillCurrent = () => Boolean(
      this._visible &&
      !this._unloading &&
      !this._unloaded &&
      !this._hostDetached &&
      !this._leavingAssistant &&
      this._auth?.status === 'unknown' &&
      this._epoch === snapEpoch &&
      this._authRound === snapAuthRound &&
      this._engine === snapEngine &&
      this._leaveGen === snapLeaveGen
    )

    this._leaveModalOpen = true
    try {
      if (!hasUnconfirmedFailure) {
        wx.showModal({
          title: '保留暂存并退出？',
          content: '当前网络异常或身份待重新核验，训练进度已安全暂存到本机。确认退出后将保留已暂存记录，下次进入可继续恢复。',
          confirmText: '确认退出',
          cancelText: '留在页面',
          showCancel: true,
          success: ({ confirm } = {}) => {
            this._leaveModalOpen = false
            if (!confirm || !isStillCurrent()) return
            if (typeof proceed === 'function') proceed()
          },
          fail: () => {
            this._leaveModalOpen = false
            this._toast('确认弹窗打开失败，请重试返回。')
          }
        })
      } else {
        wx.showModal({
          title: '放弃未保存内容并退出？',
          content: '当前网络异常且训练进度暂存未确认。可选择「重试保存」先尝试重新落盘，或选择「放弃退出」清理当前运行态后返回。',
          confirmText: '放弃退出',
          cancelText: '重试保存',
          showCancel: true,
          success: ({ confirm } = {}) => {
            this._leaveModalOpen = false
            if (!isStillCurrent()) return
            if (confirm) {
              this._clearRuntimeForUnknownExit({ clearActiveDisk: false })
              if (typeof proceed === 'function') proceed()
              return
            }
            const saved = this._retryPersistCurrentFailure({ allowInUnknown: true })
            if (saved) {
              this._publishGuardState()
              this._toast('本机快照已保存，再次点击返回可保留暂存退出')
            } else {
              this._toast('重新保存仍失败，可再次点击返回选择放弃退出')
            }
          },
          fail: () => {
            this._leaveModalOpen = false
            this._toast('确认弹窗打开失败，请重试返回。')
          }
        })
      }
    } catch (err) {
      this._leaveModalOpen = false
      this._toast('确认弹窗打开失败，请重试返回。')
    }
    return false
  },

  _requestUnknownAbandonAndExit() {
    if (this._leaveModalOpen || this._unloading || this._unloaded || this._hostDetached ||
      this._leavingAssistant || this._hostIsLocked?.()) return false
    if (typeof wx.showModal !== 'function') {
      this._toast('确认弹窗不可用，请重试。')
      return false
    }
    const leaveGen = ++this._leaveGen
    const snapEpoch = this._epoch
    const snapAuthRound = this._authRound
    const snapEngine = this._engine
    this._approvedHostBack = null
    const isStillCurrent = () => Boolean(
      this._visible &&
      !this._unloading &&
      !this._unloaded &&
      !this._hostDetached &&
      !this._leavingAssistant &&
      !this._hostIsLocked?.() &&
      isEmbeddedDrill(this) &&
      this._auth?.status === 'unknown' &&
      this._epoch === snapEpoch &&
      this._authRound === snapAuthRound &&
      this._engine === snapEngine &&
      this._leaveGen === leaveGen
    )

    this._leaveModalOpen = true
    try {
      wx.showModal({
        title: '放弃未保存内容并退出？',
        content: '当前处于断网或未核验状态，确认后将放弃当前未完成训练并安全返回首页。',
        confirmText: '放弃退出',
        cancelText: '留在页面',
        showCancel: true,
        success: ({ confirm } = {}) => {
          this._leaveModalOpen = false
          if (!confirm || !isStillCurrent()) return
          if (!this._clearRuntimeForUnknownExit({ clearActiveDisk: true })) return
          this._approvedHostBack = {
            leaveGen,
            epoch: snapEpoch,
            authRound: this._authRound,
            sessionId: '',
            revision: 0
          }
          this.triggerEvent?.('hostback', {
            hostGen: this._hostGen,
            instanceId: this._hostInstanceId,
            leaveGen
          })
        },
        fail: () => {
          this._leaveModalOpen = false
          this._toast('确认弹窗打开失败，请重试。')
        }
      })
    } catch (err) {
      this._leaveModalOpen = false
      this._toast('确认弹窗打开失败，请重试。')
    }
    return false
  },

  _guardActiveLeave(reason, proceed) {
    if (this._unloading || this._unloaded || this._hostDetached || this._leavingAssistant) return false
    if (reason === 'modeSwitch') {
      if (this._modeBlocked || !this._enforceRelayedAuthFreshness() || !this._hasScope()) return false
    }
    if (this._saving || this._exporting || this._matching) {
      this._toast('正在处理数据，请稍候再离开')
      return false
    }
    if (this.data.rosterOpen || this.data.historyOpen || this.data.manageOpen || this._configModal || this.data.configModal || this._confirmAbandon) {
      this._toast('请先关闭当前弹窗再离开')
      return false
    }
    if (reason === 'back' && this._auth?.status === 'unknown') {
      return this._handleUnknownSafeExit(proceed)
    }
    if (this._storeProtected) {
      this._toast('本机暂存未确认，请先重试保存或导出成绩')
      return false
    }
    const status = this._engine ? this._engine.getState().status : SESSION_STATUS.IDLE
    if (status === SESSION_STATUS.RUNNING) {
      this._toast('间歇训练进行中，请先暂停并结束当前训练')
      return false
    }
    if (status === SESSION_STATUS.PAUSED) {
      this._toast('训练已暂停未结束，请先完成或放弃后再离开')
      return false
    }
    if (status === SESSION_STATUS.FINISHED) {
      this._toast('请先归档或点击新建配置返回空闲态后再离开')
      return false
    }
    if (typeof proceed === 'function') proceed()
    return true
  },

  onSwitchToSession() {
    return this._requestModeSwitch('session')
  },

  onSwitchToDrill() {
    return this._requestModeSwitch('drill')
  },

  _requestModeSwitch(targetMode) {
    if (targetMode !== 'session' && targetMode !== 'drill') return false
    if (!this._enforceRelayedAuthFreshness()) return false
    if (!this._visible || this._unloading || this._unloaded || this._hostDetached || this._hostIsLocked?.()) return false
    if (!isEmbeddedDrill(this)) {
      this._toast('请从训练助手顶部进入间歇模式')
      return false
    }
    let allowed = false
    this._guardActiveLeave('modeSwitch', () => { allowed = true })
    if (!allowed) return false
    if (this.data.v2InfoVisible || this.data.v2InfoKey || this.data.v2ActionMenu || this.data.v2MoreOpen) {
      const closePatch = {}
      if (this.data.v2InfoVisible || this.data.v2InfoKey) {
        Object.assign(closePatch, { v2InfoVisible: false, v2InfoKey: '', v2InfoTitle: '', v2InfoLines: [] })
      }
      if (this.data.v2ActionMenu) closePatch.v2ActionMenu = ''
      if (this.data.v2MoreOpen) closePatch.v2MoreOpen = false
      this.setData(closePatch)
    }
    this.triggerEvent?.('hostswitch', {
      hostGen: this._hostGen,
      instanceId: this._hostInstanceId,
      targetMode
    })
    return true
  },

  onBack() {
    if (this._unloaded) return
    if (!isEmbeddedDrill(this)) {
      this._toast('请从训练助手顶部进入间歇模式')
      return
    }
    if (!this._visible || this._unloading || this._hostDetached || this._leavingAssistant || this._hostIsLocked?.()) return
    const leaveGen = ++this._leaveGen
    const epoch = this._epoch
    this._approvedHostBack = null
    this._guardActiveLeave('back', () => {
      if (!this._visible || this._unloaded || this._hostDetached ||
        this._leaveGen !== leaveGen || this._epoch !== epoch ||
        !isEmbeddedDrill(this) || this._hostIsLocked?.()) return
      const snap = this._engine ? this._engine.getState() : null
      this._approvedHostBack = {
        leaveGen,
        epoch,
        authRound: this._authRound,
        sessionId: snap ? snap.sessionId : '',
        revision: snap ? snap.revision : 0
      }
      this.triggerEvent?.('hostback', {
        hostGen: this._hostGen,
        instanceId: this._hostInstanceId,
        leaveGen
      })
    })
  },

  _verifyHostBack(detail) {
    const approved = this._approvedHostBack
    if (!approved || !detail || typeof detail !== 'object') return false
    const snap = this._engine ? this._engine.getState() : null
    const curSessionId = snap ? snap.sessionId : ''
    const curRevision = snap ? snap.revision : 0
    if (
      !Number.isSafeInteger(detail.leaveGen) ||
      approved.leaveGen !== detail.leaveGen ||
      this._leaveGen !== detail.leaveGen ||
      approved.epoch !== this._epoch ||
      approved.authRound !== this._authRound ||
      approved.sessionId !== curSessionId ||
      approved.revision !== curRevision ||
      !this._visible || this._unloading || this._unloaded || this._hostDetached
    ) {
      return false
    }
    this._approvedHostBack = null
    return {
      leaveGen: approved.leaveGen,
      epoch: approved.epoch,
      authRound: approved.authRound,
      sessionId: approved.sessionId,
      revision: approved.revision,
      hadUnverifiedRelay: Boolean(
        this._relayedAuthActive ||
        (Number.isFinite(this._handoffAuthExpiresAt) && this._handoffAuthExpiresAt > 0)
      )
    }
  },

  _prepareHostBack(approval) {
    const leaveEpoch = ++this._epoch
    if (approval && typeof approval === 'object') {
      approval.leaveEpoch = leaveEpoch
    }
    this._authorization = null
    this._authorizationMeta = null
    this._clearHandoffExpiryTimer()
    this._handoffAuthExpiresAt = 0
    this._relayedAuthActive = false
    this._handoffSessionGeneration = 0
    this._stopTickTimer()
    this._drillCues?.stopAll()
    this._drillCues?.release()
    this._closeModalsSilently()
    if (approval?.hadUnverifiedRelay) {
      this._auth = null
      this._authVerifiedAt = 0
      this._authExpiresAt = 0
      this._handoffPreview = false
      this._publishGuardState()
    }
  },

  _onHostBackFailed(approval, state) {
    if (this._unloaded || this._hostDetached) return
    if (approval && Number.isSafeInteger(approval.leaveGen) && this._leaveGen !== approval.leaveGen) return
    this._leavingAssistant = false
    if (approval && Number.isSafeInteger(approval.leaveEpoch) && this._epoch !== approval.leaveEpoch) return
    if (state?.visible && state?.isTop) {
      this._publishAllState()
      this._toast('请再按一次返回首页。')
      if (approval?.hadUnverifiedRelay || !this._hasScope()) {
        this._verifyAuthorization()
      }
    }
  },

  _toast(title) {
    try { wx.showToast?.({ title, icon: 'none' }) } catch (err) { /* Optional. */ }
  }
}

registerEmbeddedMode(intervalPage, {
  instanceIdKey: '_hostInstanceId',
  loadedKey: '_intervalLoaded',
  initialDataFactory: createIntervalInitialData,
  bindErrorMessage: 'Invalid interval mount',
  onAttached() {
    this._measure()
  }
})

Object.defineProperty(intervalPage, 'createIntervalInitialData', {
  value: createIntervalInitialData,
  enumerable: false,
  configurable: true
})

Object.defineProperty(intervalPage, '_v3Helpers', {
  value: Object.freeze({
    V3_REST_MODE_META,
    formatV3RestCompact,
    formatV3RestFormulaToken,
    isIntervalV3AdvancedDefault,
    buildIntervalV3Display,
    clearedIntervalV3Display
  }),
  enumerable: false,
  configurable: true
})

module.exports = intervalPage
