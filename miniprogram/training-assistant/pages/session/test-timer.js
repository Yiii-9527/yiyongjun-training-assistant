const { DISTANCES } = require('../../../utils/constants')
const { isKickStroke, isValidResultStroke, splitStrokeSelection, composeStrokeValue, getStrokeOptions, getStrokeLabel } =
  require('../../../utils/stroke')
const cloud = require('../../../utils/cloud')
const { getNextNavMetrics } = require('../../../utils/next-nav-metrics')
const Session = require('../../core/test-session')
const { createClock } = require('../../core/clock')
const { createCues, createAnnouncer } = require('../../audio/cues')
const { authorize, permits, sameOwner, sameIdentity, emptyRosterPage, readRoster, verifyAthlete, predictPB } =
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
const { createModeHost, navigateBackWithFallback } = require('../../adapters/mode-host')
const { openStore, equalJSON } = require('../../storage/session-store')
const { clockText, projectTest, appendLiveRow } = require('./projection')
const { copyResults, shareResults, exportResults, cleanExportFiles } = require('./export')

const { PHASE, SOURCE, DEFAULT_CONFIG } = Session
const STROKE_TYPES = ['完整', '打腿']
const MOVE_LIMIT_PX = 12
const SNAPSHOT_DELAY_MS = 24
const DISPLAY_MS = 50
const RECHECK_MS = 60000
const START_STEPS = [
  { cue: 'shorts', label: '短哨' }, { cue: 'long', label: '长哨' },
  { cue: 'ready', label: '各就位' }, { cue: 'start', label: '发令' }
]
const SAVE_ERRORS = {
  SWIMMER_NOT_ACTIVE: '运动员已离队或停用。',
  CLUB_SCOPE_MISMATCH: '运动员已不在当前俱乐部。',
  TEAM_SCOPE_MISMATCH: '当前队伍权限或运动员归属已变更。',
  TEAM_NOT_ACTIVE: '当前队伍已停用。',
  ACTIVE_MEMBER_NOT_FOUND: '当前俱乐部成员权限已失效。',
  IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_PAYLOAD: '原请求的成绩或归属已变化，请核查现有档案。',
  RESULT_SAVE_RETRYABLE: '入档结果未确认，可用原请求重试。',
  TIME_SECONDS_INVALID: '成绩超出现有入档范围。'
}

function touchPoint(touch) {
  if (!touch || touch.identifier === undefined) return null
  const x = Number.isFinite(touch.clientX) ? touch.clientX : touch.pageX
  const y = Number.isFinite(touch.clientY) ? touch.clientY : touch.pageY
  return Number.isFinite(x) && Number.isFinite(y) ? { id: touch.identifier, x, y } : null
}

function sameTeams(left, right) {
  const a = Array.isArray(left?.teams) ? left.teams.map(t => t.id).filter(Boolean).sort() : []
  const b = Array.isArray(right?.teams) ? right.teams.map(t => t.id).filter(Boolean).sort() : []
  return a.length === b.length && a.every((id, i) => id === b[i])
}

function sameTouch(start, end) {
  return end && start.id === end.id && Math.hypot(start.x - end.x, start.y - end.y) <= MOVE_LIMIT_PX
}

function strokePicker(stroke, kickPending = false) {
  const { isKick, baseStroke } = splitStrokeSelection(stroke)
  const isKickMode = kickPending || isKick
  return { isKickMode, kickPending, baseStroke: kickPending ? '' : baseStroke, strokeOptions: getStrokeOptions(isKickMode) }
}

const SESSION_V2_TIPS = Object.freeze({
  sessionCore: Object.freeze({
    key: 'sessionCore',
    title: '测验参数与发令说明',
    lines: Object.freeze([
      '测验项目由池长、距离、类型与泳姿共同确定；完整泳包含 5 种泳姿，打腿仅支持自由泳、蛙泳、仰泳、蝶泳。',
      '当前为混合泳并切换到打腿时，需先选择一种打腿泳姿后才能发令计时。',
      '手动按表按下底部大按钮立即起表；语音发令将依次播放短哨、长哨、各就位与发令音，发令音起播瞬间自动起表。',
      '成绩播报开关及音频署名收纳在下方「更多设置」中，可随时展开查看或调整。'
    ])
  })
})

function buildSessionV2Formula(config, kickPending = false) {
  const safe = config && typeof config === 'object' && !Array.isArray(config) ? config : {}
  const distance = typeof safe.distanceMeters === 'number' && DISTANCES.includes(safe.distanceMeters)
    ? safe.distanceMeters : null
  const poolLength = (safe.poolLength === 25 || safe.poolLength === 50) ? safe.poolLength : null
  const startMode = safe.startMode === 'manual' ? 'manual' : (safe.startMode === 'voice' ? 'voice' : '')
  const distanceText = distance !== null ? distance + 'm' : '—'
  let formulaMain
  if (kickPending === true) {
    formulaMain = distanceText + ' 打腿 · 待选泳姿'
  } else {
    const stroke = typeof safe.stroke === 'string' && isValidResultStroke(safe.stroke) ? safe.stroke : ''
    formulaMain = distanceText + ' ' + (stroke || '泳姿待确认')
  }
  const poolText = poolLength !== null ? poolLength + 'm池' : '池长待确认'
  const startModeText = startMode === 'manual' ? '手动按表' : startMode === 'voice' ? '语音发令' : '发令待确认'
  return {
    formulaMain,
    formulaMeta: poolText + ' · ' + startModeText
  }
}

function buildSessionV2MoreSummary(config) {
  const safe = config && typeof config === 'object' && !Array.isArray(config) ? config : {}
  const announce = typeof safe.announce === 'boolean' ? safe.announce : DEFAULT_CONFIG.announce
  const moreIsDefault = announce === DEFAULT_CONFIG.announce
  return {
    moreSummary: announce ? '成绩播报已开启 · 音频署名与说明' : '成绩播报已关闭 · 音频署名与说明',
    moreIsDefault
  }
}

function getSessionV2Tip(key) {
  const cleanKey = typeof key === 'string' ? key.trim() : ''
  if (!cleanKey || !Object.prototype.hasOwnProperty.call(SESSION_V2_TIPS, cleanKey)) return null
  const tip = SESSION_V2_TIPS[cleanKey]
  return { key: tip.key, title: tip.title, lines: tip.lines.slice() }
}

const timerPage = {
  data: {
    activeMode: 'session', hostMountGen: 0,
    phase: PHASE.IDLE, generation: 0, config: DEFAULT_CONFIG,
    distanceOptions: DISTANCES, strokeTypes: STROKE_TYPES, ...strokePicker(DEFAULT_CONFIG.stroke),
    access: 'checking', accessNote: '', timingAvailable: false, navStyle: '', navTitleStyle: '', capsuleLeft: 0, compact: false,
    clock: '00:00.00', arrivalCount: 0, board: [], results: [], revoked: [], revokedOpen: false,
    confirmEnd: false, notice: '', storageError: '', audioNote: '', submitting: false, exporting: false, leaving: false,
    primaryLabel: '发令', canKeepLocal: false, hasArchiveCandidates: false, archiveComplete: false,
    rosterOpen: false, teamOptions: [], rosterTeamId: '', rosterTeamIndex: 0, rosterQuery: '', rosterRows: [],
    rosterBusy: false, rosterMore: false, matching: false, rosterNote: '', matchFocus: null,
    historyOpen: false, archives: [], historyResult: null, historyTitle: '', historyRetry: false,
    v2FormulaMain: '', v2FormulaMeta: '', v2MoreOpen: false, v2MoreSummary: '', v2MoreIsDefault: true,
    v2InfoVisible: false, v2InfoKey: '', v2InfoTitle: '', v2InfoLines: [], v2HandoffPreview: false
  },

  onLoad() {
    this._epoch = 0
    this._generation = 0
    this._rosterRequest = 0
    this._leaving = null
    this._unloading = false
    this._unloaded = false
    this._leaveGen = 0
    this._archiveNotice = false
    this._v2NativeModalCount = 0
    this._clearPendingKick()
    this._config = Session.normalizeConfig()
    this._predictions = new Map()
    this._seenTouches = new WeakSet()
    this._cues = createCues(wx)
    this._announcer = createAnnouncer(wx, () => {
      if (!this._unloading && this._visible && this._announceEnabled()) this.setData({ audioNote: '当前设备暂无法播放成绩语音。' })
    })
    this._closeRoster()
    this._measure()
    cleanExportFiles(wx)
    this._handoffPreview = false
    this._handoffFromLoad = false
    this._handoffRelayFromLoad = null
    this._handoffSessionGeneration = 0
    this._handoffAuthExpiresAt = 0
    this._handoffExpiryTimer = null
    this._relayedAuthActive = false
    this._leavingAssistant = false
    const consumed = consumeModeHandoffWithSession('swim-test')
    if (consumed && consumed.sessionGeneration > 0) {
      this._handoffRelayFromLoad = consumed
    } else if (consumed) {
      this._handoffPreview = true
      this._handoffFromLoad = true
      this._publish()
    }
    const pages = typeof getCurrentPages === 'function' ? (getCurrentPages() || []) : []
    this._hostPageRef = pages.length ? pages[pages.length - 1] : this
    this.data.activeMode = 'session'
    this._host = typeof this.selectComponent === 'function' ? createModeHost(this) : null
    if (this._host) this._host.onHostPageLoad()
  },

  onResize(res) {
    if (this._host && this._host.forwardResize(res)) return
    this._measure()
  },

  _measure() {
    const { navStyle, navTitleStyle, metrics } = getNextNavMetrics()
    let compact = false
    let capsuleLeft = 0
    try {
      const info = typeof wx.getWindowInfo === 'function' ? wx.getWindowInfo() : wx.getSystemInfoSync()
      compact = info.windowHeight < 620
      const menu = wx.getMenuButtonBoundingClientRect?.()
      if (info.windowWidth && menu?.left) capsuleLeft = Math.max(0, Math.ceil(info.windowWidth - menu.left))
    } catch (err) { /* The default navigation layout uses a reserved right margin. */ }
    const overhang = Math.max(0, (44 - metrics.menuHeight) / 2)
    if (!this._unloading) this.setData({ navStyle: navStyle + 'margin-bottom:' + Math.ceil(overhang) + 'px;', navTitleStyle, compact, capsuleLeft })
  },

  onShow() {
    if (this._host && this._host.forwardShow()) return
    if (!this._keepScreenRequested) {
      this._keepScreenRequested = true
      try { wx.setKeepScreenOn?.({ keepScreenOn: true, fail() {} }) } catch (err) { /* Page remains operable. */ }
    }
    this._visible = true
    this._offline = false
    this._audioInterrupted = false
    this._epoch++
    this._generation++
    this._auth = null
    this._relayedAuthActive = false
    this._leavingAssistant = false
    this._clearHandoffExpiryTimer()
    this._handoffAuthExpiresAt = 0
    let relayProof = null
    if (this._handoffRelayFromLoad) {
      relayProof = this._handoffRelayFromLoad
      this._handoffRelayFromLoad = null
      this._handoffFromLoad = false
      this._handoffPreview = false
    } else if (this._handoffFromLoad) {
      this._handoffFromLoad = false
      this._handoffPreview = this._phase() === PHASE.IDLE && !this._session
    } else if (this._phase() === PHASE.IDLE && !this._session) {
      const consumed = consumeModeHandoffWithSession('swim-test')
      if (consumed && consumed.sessionGeneration > 0) {
        relayProof = consumed
        this._handoffPreview = false
      } else {
        this._handoffPreview = Boolean(consumed)
      }
    } else {
      this._handoffPreview = false
    }
    if (relayProof && this._phase() === PHASE.IDLE && !this._session) {
      const relayed = claimAssistantAuthSession('swim-test', relayProof)
      if (relayed && relayed.auth) {
        this._handoffSessionGeneration = relayed.sessionGeneration
        this._relayedAuthActive = true
        this._armHandoffExpiry(relayed.expiresAt)
        this._applyAuthorization(relayed.auth, { fromRelay: true })
      } else {
        this._handoffSessionGeneration = 0
      }
    }
    if (this._handoffPreview) {
      this._predictions.clear()
      this._closeRoster()
      this.onCloseHistory()
    }
    if (this._phase() === PHASE.RUNNING) this._announcer.setEnabled(this._announceEnabled())
    if (!this._relayedAuthActive) this._publish()
    this._watchDevice()
    this._verifyAuthorization()
    clearInterval(this._recheckTimer)
    this._recheckTimer = setInterval(() => this._verifyAuthorization(), RECHECK_MS)
  },

  onHide() {
    if (this._host && !this._unloading && this._host.forwardHide()) return
    if (this._keepScreenRequested) {
      this._keepScreenRequested = false
      try { wx.setKeepScreenOn?.({ keepScreenOn: false, fail() {} }) } catch (err) { /* Hidden pages release screen lock. */ }
    }
    if (!this._visible) return
    markAssistantHidden({ mode: 'swim-test', sessionGeneration: this._handoffSessionGeneration })
    if (this._phase() === PHASE.RUNNING && !this._needsResume) {
      const sample = this._readRunClock()
      if (sample) Session.checkpoint(this._session, sample)
      this._needsResume = this._phase() === PHASE.RUNNING
      this._persist()
    }
    if (this._phase() === PHASE.FINISHED && this._storageError) this._persistAndConfirm()
    if (this._phase() === PHASE.PREPARING) this._cancelStart()
    this._visible = false
    this._epoch++
    this._generation++
    this._contact = null
    this._auth = null
    this._handoffPreview = false
    this._handoffFromLoad = false
    this._handoffRelayFromLoad = null
    this._relayedAuthActive = false
    this._clearHandoffExpiryTimer()
    this._handoffAuthExpiresAt = 0
    this._authorization = null
    this._submitRun = null
    this._exportRun = null
    this._endPrompt = false
    this._predictions.clear()
    this._closeRoster()
    this.onCloseHistory()
    this._stopDisplay()
    this._cues.close()
    this._announcer.release()
    this._unwatchDevice()
    clearInterval(this._recheckTimer)
    this._publish()
  },

  onUnload() {
    if (this._unloaded) return
    this._unloading = true
    this._unloaded = true
    // Abort any in-flight mount before discarding the source generation. The host
    // owns child teardown, including its one visible-page save.
    this._host?.forwardUnload()
    this._leaveGen = (this._leaveGen || 0) + 1
    this._leaving = null
    this._handoffPreview = false
    this._handoffFromLoad = false
    this._handoffRelayFromLoad = null
    this._relayedAuthActive = false
    this._clearHandoffExpiryTimer()
    this._handoffAuthExpiresAt = 0
    onAssistantPageUnload({ mode: 'swim-test', sessionGeneration: this._handoffSessionGeneration })
    this._handoffSessionGeneration = 0
    this.onHide()
    this._clearPendingKick()
    if (this._saveTimer) this._persist()
    this._store?.close()
    this._store = null
    this._announcer.close()
    this._v2NativeModalCount = 0
    Object.assign(this.data, {
      v2FormulaMain: '',
      v2FormulaMeta: '',
      v2MoreOpen: false,
      v2MoreSummary: '',
      v2MoreIsDefault: true,
      v2InfoVisible: false,
      v2InfoKey: '',
      v2InfoTitle: '',
      v2InfoLines: [],
      v2HandoffPreview: false
    })
  },

  _watchDevice() {
    this._networkListener = info => {
      if (!this._visible) return
      this._offline = info?.isConnected === false
      this._epoch++
      this._authorization = null
      this._applyAuthorization({ status: 'unknown' })
      if (info?.isConnected) this._verifyAuthorization()
    }
    this._interruptionListener = () => {
      if (!this._visible) return
      this._audioInterrupted = typeof wx.onAudioInterruptionEnd === 'function'
      if (this._phase() === PHASE.PREPARING) this._cancelStart('发令音中断，请重新发令。')
      this._cues.stop()
      if (this._audioInterrupted) this._announcer.setEnabled(false)
      else this._announcer.stop()
      this._publish()
    }
    this._interruptionEnded = () => {
      if (!this._visible) return
      this._audioInterrupted = false
      if (this._hasScope() || this._phase() === PHASE.RUNNING) this._warmAudio()
      this._publish()
    }
    try { wx.onNetworkStatusChange?.(this._networkListener) } catch (err) { /* Periodic authorization is still available. */ }
    try { wx.onAudioInterruptionBegin?.(this._interruptionListener) } catch (err) { /* Audio errors still cancel preparation. */ }
    try { wx.onAudioInterruptionEnd?.(this._interruptionEnded) } catch (err) { /* Reopening the page resets audio. */ }
  },

  _unwatchDevice() {
    try { wx.offNetworkStatusChange?.(this._networkListener) } catch (err) { /* Hidden pages ignore network events. */ }
    try { wx.offAudioInterruptionBegin?.(this._interruptionListener) } catch (err) { /* No audio stays active when hidden. */ }
    try { wx.offAudioInterruptionEnd?.(this._interruptionEnded) } catch (err) { /* Hidden pages ignore audio events. */ }
  },

  async _verifyAuthorization() {
    if (!this._visible) return null
    if (this._authorization) return this._authorization
    const epoch = this._epoch
    const current = () => this._visible && !this._leavingAssistant && !this._leaving && this._epoch === epoch
    const pending = (async () => {
      let auth
      try { auth = await authorize(current) } catch (err) { auth = { status: 'unknown' } }
      if (!auth || !current()) return null
      this._applyAuthorization(auth)
      return auth
    })()
    this._authorization = pending
    try { return await pending } finally {
      if (this._authorization === pending) this._authorization = null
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
    if (this._auth?.status === 'allowed') {
      this._applyAuthorization({ status: 'unknown' })
    } else {
      this._publish()
    }
  },

  _enforceRelayedAuthFreshness() {
    if (!this._isRelayedAuthExpired()) return true
    this._expireRelayedAuth()
    return false
  },

  _applyAuthorization(auth, { fromRelay = false } = {}) {
    this._handoffPreview = false
    this._handoffFromLoad = false
    this._handoffRelayFromLoad = null
    const prior = this._auth
    const sameAsPrior = sameIdentity(prior, auth) && sameTeams(prior, auth)
    if (!fromRelay) {
      this._clearHandoffExpiryTimer()
      this._handoffAuthExpiresAt = 0
      this._relayedAuthActive = false
      const mayEstablishRelay = !this._leavingAssistant && !this._leaving && this._visible && !this._unloading
      if (mayEstablishRelay && auth.status === 'allowed' && (prior?.status !== 'allowed' || sameAsPrior)) {
        const stored = setAssistantAuthSession(auth, {
          mode: 'swim-test',
          preserveGeneration: sameAsPrior ? this._handoffSessionGeneration : 0
        })
        this._handoffSessionGeneration = stored ? stored.sessionGeneration : 0
      } else {
        clearAssistantAuthSession()
        this._handoffSessionGeneration = 0
      }
    }
    this._auth = auth
    if (!sameAsPrior) {
      this._closeRoster()
      this.onCloseHistory()
      this._predictions.clear()
    }
    if (auth.status === 'allowed') {
      if (this._owner && !sameOwner(this._owner, auth)) this._detachScope()
      if (!this._store) this._openScope(auth)
      if (this._needsResume && this._phase() === PHASE.RUNNING) {
        this._needsResume = false
        const sample = this._readRunClock({ background: true })
        if (sample) {
          Session.checkpoint(this._session, sample)
          this._persist()
          this._startDisplay()
        }
      }
      if (this._phase() === PHASE.IDLE) this._warmAudio()
    } else {
      if (this._phase() === PHASE.PREPARING && !this._admittedOfflineStart()) {
        this._cancelStart('俱乐部身份待核验，请重新发令。')
      }
      if (auth.status === 'denied' || auth.changed) this._detachScope()
    }
    this._publish({ resetV2: !sameAsPrior })
  },

  _openScope(auth) {
    this._owner = { account: auth.account, scope: auth.scope }
    if (!sameOwner(this._pendingKickDraft, this._owner)) this._clearPendingKick()
    this._archiveNotice = false
    try {
      this._store = openStore(wx, this._owner, { mode: 'swim-test' })
      this._storeProblem = this._store.review ? '本机快照归属待确认，原记录已保留。' : ''
      let preferences
      try { preferences = this._store.readPreferences() } catch (err) { preferences = null }
      const saved = this._store.session
      this._config = Session.normalizeConfig(preferences?.config || saved?.state.config)
      this._lastTeam = typeof preferences?.teamId === 'string' ? preferences.teamId : ''
      this._clock = createClock()
      let closedArchive
      if (saved?.state.closed) {
        try { closedArchive = this._store.readArchive(saved.state.id) } catch (err) { /* Keep the settlement available. */ }
      }
      if (saved && equalJSON(saved, closedArchive)) {
        // Keep the writer's session object and the archive's order for its next begin check.
        Object.assign(saved, closedArchive)
      } else if (saved) {
        this._adoptSavedSession(saved)
        if (saved.state.phase === PHASE.RUNNING) {
          Session.finish(saved, null, 'cold')
          this._notice = '上组计时已中断，已保留最后一次可确认的样本。'
          this._persist()
        }
      }
      if (this._store.recoveredOlder) this._notice = '已读取上一份可用快照。'
    } catch (err) {
      this._storeProblem = err.message || '本机测验历史读取失败。'
    }
    if (this._pendingKickDraft && this._phase() === PHASE.IDLE) {
      this._config = { ...this._pendingKickDraft.config }
      this._kickPending = true
    }
  },

  _detachScope() {
    this._generation++
    this._contact = null
    this._submitRun = null
    this._exportRun = null
    this._endPrompt = false
    this._needsResume = false
    if (this._saveTimer) this._persist()
    this._stopDisplay()
    this._cues.close()
    this._announcer.release()
    this._store?.close()
    this._store = null
    this._session = null
    this._owner = null
    this._storageError = ''
    this._storeProblem = ''
    this._preferenceError = ''
    this._archiveNotice = false
    this._notice = ''
    this._lastTeam = ''
    this._config = Session.normalizeConfig()
    // 暂停待选状态，等下次确认账号和俱乐部后再决定是否恢复草稿。
    this._kickPending = false
  },

  _rememberPendingKick() {
    this._pendingKickDraft = { ...this._owner, config: { ...this._config } }
    this._kickPending = true
  },

  _clearPendingKick() {
    this._pendingKickDraft = null
    this._kickPending = false
  },

  _adoptSavedSession(session) {
    this._session = session
    const adopted = Session.normalizeConfig(session.state.config)
    let announce = this._config?.announce
    if (this._kickPending) {
      // 待选草稿即将丢弃，播报沿用当前归属已保存的偏好。
      try { announce = this._store.readPreferences()?.config?.announce } catch (err) { announce = undefined }
    }
    if (typeof announce === 'boolean') adopted.announce = announce
    this._config = adopted
    if (this._pendingKickDraft) this._clearPendingKick()
  },

  _phase() {
    return this._session?.state.phase || PHASE.IDLE
  },

  _hasScope() {
    if (this._leavingAssistant || !this._enforceRelayedAuthFreshness()) return false
    return this._visible && this._auth?.status === 'allowed' && sameOwner(this._auth, this._owner)
  },

  _rejectIfHandoffSyncing() {
    if (!this._enforceRelayedAuthFreshness()) return true
    if (this._handoffPreview && !this._hasScope()) {
      this._toast('正在同步权限，请稍候')
      return true
    }
    return false
  },

  _admittedOfflineStart() {
    // Only the current foreground group has already passed the original club check.
    return this._visible && this._offline && this._phase() === PHASE.PREPARING &&
      this._auth?.status === 'unknown' && !this._auth.changed
  },

  _canTime() {
    if (!this._visible || this._needsResume || this._leaving || this._unloading) return false
    const phase = this._phase()
    if (phase === PHASE.RUNNING) return true
    if (!this._store || this._storeProblem) return false
    if (phase === PHASE.PREPARING) return !this._cuePlaying && !this._audioInterrupted &&
      (this._hasScope() || this._admittedOfflineStart())
    return phase === PHASE.IDLE && this._hasScope() && !this._kickPending && isValidResultStroke(this._config.stroke) &&
      (this._config.startMode === 'manual' || !this._audioInterrupted)
  },

  _canSeeName(record) {
    return this._hasScope() && permits(this._auth, this._owner, [record])
  },

  _isCompletedGroup() {
    return this._phase() === PHASE.FINISHED && !!this._session &&
      this._session.records.some(record => record.archiveStatus === 'submitted') &&
      !this._session.records.some(Session.needsConfirmation) &&
      !this._session.records.some(record => !!Session.resultRequest(this._session, record))
  },

  _hasV2InfoOpen() {
    return Boolean(
      this.data.v2InfoVisible ||
      this.data.v2InfoKey ||
      this.data.v2InfoTitle ||
      (Array.isArray(this.data.v2InfoLines) && this.data.v2InfoLines.length > 0)
    )
  },

  _v2InfoClosedPatch() {
    return {
      v2InfoVisible: false,
      v2InfoKey: '',
      v2InfoTitle: '',
      v2InfoLines: []
    }
  },

  _canOpenV2Info({ checkStoreSession = true } = {}) {
    if (!this._visible || this._unloading || this._unloaded) return false
    if (this.data.activeMode !== 'session') return false
    if (this._host && (this._host.getActiveMode() !== 'session' || this._host.isLocked())) return false
    if (this._drillNavigating) return false
    if (this._phase() !== PHASE.IDLE || this._session) return false
    if (!this._hasScope() || this._auth?.status !== 'allowed') return false
    if (this._handoffPreview || this.data.v2HandoffPreview) return false
    if (this._needsResume || this._storeProblem || this._storageError || this._preferenceError || this._saveTimer || this.data.storageError) {
      return false
    }
    if (!this._store || this._store.review) return false
    if (checkStoreSession) {
      const storeSession = this._store.session
      if (storeSession && (storeSession.state?.closed !== true ||
        (typeof this._store.isArchived === 'function' && !this._store.isArchived(storeSession)))) {
        return false
      }
    }
    if (this._kickPending || this._pendingKickDraft) return false
    if (this.data.rosterOpen || this.data.historyOpen || this.data.confirmEnd || this._endPrompt) return false
    if (this._submitRun || this._exportRun || this._matchRun ||
      this.data.rosterBusy || this.data.matching || this.data.submitting || this.data.exporting ||
      this._leaving || this._leavingAssistant || this.data.leaving || this._contact) {
      return false
    }
    if ((this._v2NativeModalCount || 0) > 0) return false
    return true
  },

  _showTrackedModal(options) {
    let settled = false
    const release = () => {
      if (settled) return
      settled = true
      this._v2NativeModalCount = Math.max(0, (this._v2NativeModalCount || 0) - 1)
    }
    this._v2NativeModalCount = (this._v2NativeModalCount || 0) + 1
    try {
      wx.showModal({
        ...options,
        success: res => {
          release()
          options.success?.(res)
        },
        fail: err => {
          release()
          options.fail?.(err)
        },
        complete: res => {
          release()
          options.complete?.(res)
        }
      })
    } catch (err) {
      release()
      throw err
    }
  },

  onNoop() {},

  onToggleV2More() {
    if (this._rejectIfHandoffSyncing()) return false
    if (!this._visible || this._unloading || this._unloaded) return false
    if (this.data.activeMode !== 'session') return false
    if (this._host && (this._host.getActiveMode() !== 'session' || this._host.isLocked())) return false
    if (this._drillNavigating) return false
    if (this._phase() !== PHASE.IDLE || this._session || !this._hasScope() || !this._store) return false
    if (this._handoffPreview || this.data.v2HandoffPreview) return false
    if (this._leaving || this._leavingAssistant || this.data.leaving) return false
    if (this._submitRun || this._exportRun || this._matchRun ||
      this.data.rosterOpen || this.data.historyOpen || this.data.confirmEnd || this._endPrompt) return false
    const patch = { v2MoreOpen: !this.data.v2MoreOpen }
    if (this._hasV2InfoOpen()) Object.assign(patch, this._v2InfoClosedPatch())
    this.setData(patch)
    return true
  },

  onOpenV2Info(event) {
    if (!this._canOpenV2Info()) return false
    const key = typeof event?.currentTarget?.dataset?.key === 'string'
      ? event.currentTarget.dataset.key.trim()
      : ''
    const tip = getSessionV2Tip(key)
    if (!tip) return false
    this.setData({
      v2InfoVisible: true,
      v2InfoKey: tip.key,
      v2InfoTitle: tip.title,
      v2InfoLines: tip.lines
    })
    return true
  },

  onCloseV2Info() {
    if (!this._hasV2InfoOpen()) return false
    const cleared = this._v2InfoClosedPatch()
    const canSyncUi =
      !this._unloading &&
      !this._unloaded &&
      this._visible &&
      !this._leavingAssistant &&
      this.data.activeMode === 'session' &&
      (!this._host || (this._host.getActiveMode() === 'session' && !this._host.isLocked?.())) &&
      this._phase() === PHASE.IDLE &&
      !this._session &&
      !this._handoffPreview &&
      !this.data.v2HandoffPreview &&
      !this._isRelayedAuthExpired() &&
      this._auth?.status === 'allowed' &&
      Boolean(this._auth.account && this._auth.scope && sameOwner(this._auth, this._owner))
    if (!canSyncUi) {
      Object.assign(this.data, cleared)
    } else {
      this.setData(cleared)
    }
    return true
  },

  _publish({ resetV2 = false, resetV2Info = false } = {}) {
    if (this._unloading) return
    if (this._host && this._host.getActiveMode() !== 'session') return
    const phase = this._phase()
    const handoffPreview = Boolean(this._handoffPreview && !this._auth && phase === PHASE.IDLE && !this._session)
    const access = handoffPreview ? 'allowed' : (this._auth?.status || 'checking')
    const finished = phase === PHASE.FINISHED
    const archiveComplete = this._isCompletedGroup()
    const summary = finished ? projectTest(this._session, record => this._canSeeName(record), this._predictions) : null
    const config = handoffPreview
      ? Session.normalizeConfig()
      : (this._session ? { ...this._session.state.config, announce: this._announceEnabled() } : this._config)
    let v2IdlePatch = null
    if (phase === PHASE.IDLE) {
      if (handoffPreview) {
        const formula = buildSessionV2Formula(config, false)
        const more = buildSessionV2MoreSummary(config)
        v2IdlePatch = {
          v2FormulaMain: formula.formulaMain,
          v2FormulaMeta: formula.formulaMeta,
          v2MoreSummary: more.moreSummary,
          v2MoreIsDefault: more.moreIsDefault,
          v2HandoffPreview: true,
          v2MoreOpen: false,
          ...this._v2InfoClosedPatch()
        }
      } else if (access === 'allowed' && this._visible) {
        const formula = buildSessionV2Formula(config, this._kickPending === true)
        const more = buildSessionV2MoreSummary(config)
        const closeInfo = resetV2 || resetV2Info || !this._canOpenV2Info({ checkStoreSession: false })
        v2IdlePatch = {
          v2FormulaMain: formula.formulaMain,
          v2FormulaMeta: formula.formulaMeta,
          v2MoreSummary: more.moreSummary,
          v2MoreIsDefault: more.moreIsDefault,
          v2HandoffPreview: false,
          ...(resetV2 && this.data.v2MoreOpen ? { v2MoreOpen: false } : {}),
          ...(closeInfo && this._hasV2InfoOpen() ? this._v2InfoClosedPatch() : {})
        }
      } else {
        v2IdlePatch = {
          v2FormulaMain: '',
          v2FormulaMeta: '',
          v2MoreSummary: '',
          v2MoreIsDefault: true,
          v2HandoffPreview: false,
          v2MoreOpen: false,
          ...this._v2InfoClosedPatch()
        }
      }
    }
    this.setData({
      phase, generation: this._generation, access, timingAvailable: handoffPreview ? false : this._canTime(),
      config, ...strokePicker(config.stroke, !handoffPreview && phase === PHASE.IDLE && this._kickPending),
      primaryLabel: handoffPreview
        ? (config.startMode === 'voice' ? '短哨' : '发令')
        : phase === PHASE.RUNNING ? '到达' : phase === PHASE.PREPARING
          ? (this._cuePlaying ? '播放中' : START_STEPS[this._startStep].label)
          : this._kickPending ? '请选择打腿泳姿' : this._config.startMode === 'voice' ? '短哨' : '发令',
      accessNote: access === 'allowed' ? '' : access === 'denied' ? '仅当前俱乐部管理员和教练可使用测验计时。'
        : access === 'checking' ? '正在校验俱乐部身份…' : '俱乐部身份待核验。',
      confirmEnd: !!this._endPrompt, notice: handoffPreview ? '' : (this._notice || ''),
      storageError: handoffPreview ? '' : (this._storeProblem || this._storageError || this._preferenceError || ''),
      submitting: !!this._submitRun, exporting: !!this._exportRun, leaving: !!this._leaving,
      canKeepLocal: !handoffPreview && this._hasScope() && finished,
      archiveComplete,
      hasArchiveCandidates: !handoffPreview && this._hasScope() && finished &&
        this._session.records.some(record => this._canSeeName(record) && !!Session.resultRequest(this._session, record)),
      ...(phase !== PHASE.RUNNING ? { arrivalCount: summary?.arrivalCount || 0 } : {}),
      ...(phase !== PHASE.RUNNING && this.data.board.length ? { board: [] } : {}),
      ...(finished || this.data.results.length ? { results: summary?.results || [] } : {}),
      ...(finished || this.data.revoked.length ? { revoked: summary?.revoked || [] } : {}),
      ...(handoffPreview ? {
        audioNote: '',
        rosterOpen: false, teamOptions: [], rosterRows: [], rosterTeamId: '', rosterTeamIndex: 0, rosterQuery: '',
        rosterBusy: false, rosterMore: false, matching: false, rosterNote: '', matchFocus: null,
        historyOpen: false, archives: [], historyResult: null, historyTitle: '', historyRetry: false
      } : {}),
      ...(v2IdlePatch || {})
    })
  },

  onVerify() {
    return this._verifyAuthorization()
  },

  onOption(event) {
    if (this._rejectIfHandoffSyncing()) return
    if (this._phase() !== PHASE.IDLE || !this._hasScope() || !this._store) return
    let { field, value } = event.currentTarget.dataset
    if (field === 'strokeType') {
      if (!STROKE_TYPES.includes(value)) return
      const { baseStroke } = splitStrokeSelection(this._config.stroke)
      field = 'stroke'
      value = composeStrokeValue(baseStroke, value === '打腿')
      if (!value) {
        // 混合泳没有打腿项目。保留合法配置，待选状态只存在于本页。
        this._rememberPendingKick()
        this._contact = null
        this._publish()
        return
      }
    } else if (field === 'stroke' && this.data.isKickMode && !isKickStroke(value)) {
      value = composeStrokeValue(value, true)
    }
    if (!Object.prototype.hasOwnProperty.call(DEFAULT_CONFIG, field) || field === 'announce') return
    if (field === 'stroke' && (typeof value !== 'string' || !isValidResultStroke(value))) return
    const config = Session.normalizeConfig({ ...this._config, [field]: value })
    if (config[field] !== value) return
    if (field === 'stroke') {
      this._clearPendingKick()
      this._contact = null
    }
    this._config = config
    this._savePreferences()
    this._warmAudio()
    this._publish()
  },

  onAnnounceChange(event) {
    if (this._rejectIfHandoffSyncing()) return
    if (!this._store || !(this._phase() === PHASE.RUNNING ? this._canTime() : this._phase() === PHASE.IDLE && this._hasScope())) return
    this._config = Session.normalizeConfig({ ...this._config, announce: event.detail.value === true })
    this.setData({ audioNote: '' })
    this._warmAudio()
    this._savePreferences()
    this._publish()
  },

  _savePreferences() {
    if (this._kickPending) return this._rememberPendingKick()
    const saved = this._store.savePreferences({ config: this._config, teamId: this._lastTeam })
    this._preferenceError = saved.ok ? '' : '本次设置未保存到本机。'
  },

  _announceEnabled() {
    return this._config.announce
  },

  _warmAudio() {
    if (this._phase() === PHASE.IDLE) {
      if (this._config.startMode === 'voice') this._cues.preload('shorts', 'start')
      else this._cues.close()
    }
    this._announcer.setEnabled(this._announceEnabled() && !this._audioInterrupted)
  },

  onTouchGuard(event) {
    if (event.touches?.length > 1 && this._contact) this._contact.cancelled = true
  },

  onPrimaryTouchStart(event) {
    if (this._rejectIfHandoffSyncing()) return
    if (!this._canTime() || this._seenTouches.has(event)) return
    this._seenTouches.add(event)
    const phase = this._phase()
    const target = event.currentTarget.dataset
    if (Number(target.generation) !== this._generation || target.phase !== phase) return
    if (event.touches?.length !== 1) {
      if (this._contact) this._contact.cancelled = true
      return
    }
    if (this._contact) return
    const point = touchPoint(event.touches[0])
    if (!point) return
    const manual = phase === PHASE.IDLE && this._config.startMode === 'manual'
    if (manual) this._clock = createClock()
    const sample = phase === PHASE.RUNNING ? this._readRunClock() : manual ? this._clock.sample() : null
    if (phase === PHASE.RUNNING && !sample) return
    this._contact = { point, phase, sample, generation: this._generation, startStamp: event.timeStamp, cancelled: false, consumed: false }
    if (manual) this.onPrimaryTrigger(SOURCE.SCREEN)
  },

  onPrimaryTouchMove(event) {
    if (this._contact && (event.touches?.length !== 1 ||
      !sameTouch(this._contact.point, touchPoint(event.touches[0])))) this._contact.cancelled = true
  },

  onPrimaryTouchEnd(event) {
    const contact = this._contact
    if (!contact || this._seenTouches.has(event)) return
    this._seenTouches.add(event)
    const target = event.currentTarget?.dataset
    if (!contact.consumed && (Number(target?.generation) !== contact.generation || target?.phase !== contact.phase)) return
    if (Number.isFinite(event.timeStamp) && Number.isFinite(contact.startStamp) && event.timeStamp < contact.startStamp) return
    const ended = event.changedTouches?.find(touch => touch.identifier === contact.point.id)
    if (!ended && event.touches?.length) return
    if (!contact.cancelled && !event.touches?.length && event.changedTouches?.length === 1 &&
      sameTouch(contact.point, touchPoint(ended))) this.onPrimaryTrigger(SOURCE.SCREEN)
    this._contact = null
  },

  onPrimaryTouchCancel(event) {
    const generation = Number(event?.currentTarget?.dataset?.generation)
    if (Number.isFinite(generation) && this._contact && !this._contact.consumed && generation !== this._contact.generation) return
    this._contact = null
  },

  onPrimaryTrigger(source) {
    if (this._rejectIfHandoffSyncing()) return
    const contact = this._contact
    if (source !== SOURCE.SCREEN || !this._canTime() || !contact || contact.consumed || contact.cancelled ||
      contact.generation !== this._generation || contact.phase !== this._phase()) return
    contact.consumed = true
    if (contact.phase === PHASE.IDLE) {
      this._archiveNotice = false
      this._notice = ''
      this._endPrompt = false
      this.setData({
        audioNote: '', revokedOpen: false, clock: '00:00.00',
        ...(this.data.v2MoreOpen ? { v2MoreOpen: false } : {}),
        ...(this._hasV2InfoOpen() ? this._v2InfoClosedPatch() : {})
      })
      const session = Session.createSession('r4-' + cloud.createResultRequestId(), this._owner, this._config)
      if (session.state.config.startMode === 'voice') {
        Session.prepare(session)
        this._session = session
        this._startStep = 0
        this._playStartStep()
      } else this._beginRun(session, contact.sample)
      return
    }
    if (contact.phase === PHASE.PREPARING) return this._playStartStep()
    const record = Session.arrive(this._session, contact.sample, source)
    if (!record) return
    this._queueSnapshot()
    const board = this.data.board
    this.setData({ ['board[' + board.length + ']']: appendLiveRow(record, board), arrivalCount: board.length + 1 })
    try { wx.vibrateShort?.({ type: 'light', fail() {} }) } catch (err) { /* Haptics are independent of capture. */ }
    this._announcer.announce(record.elapsedMs)
  },

  _playStartStep() {
    const session = this._session
    const generation = ++this._generation
    const { cue, label } = START_STEPS[this._startStep]
    const current = () => this._generation === generation && this._session === session &&
      this._phase() === PHASE.PREPARING && (this._hasScope() || this._admittedOfflineStart()) && this._cuePlaying
    this._cuePlaying = true
    this._notice = ''
    this._publish()
    this._cues.play(cue, ok => {
      if (!current()) return
      if (!ok) {
        this._generation++
        this._cuePlaying = false
        this._notice = label + '播放失败，请重试。'
        this._publish()
      } else if (cue === 'start') {
        this._clock = createClock()
        this._beginRun(session, this._clock.sample())
      }
    }, () => {
      if (!current() || cue === 'start') return
      this._generation++
      this._cuePlaying = false
      this._startStep++
      this._publish()
    })
  },

  _cancelStart(message = '') {
    if (this._phase() !== PHASE.PREPARING) return
    this._generation++
    this._cuePlaying = false
    this._contact = null
    this._cues.stop()
    this._session = null
    this._clock = createClock()
    this._notice = message
    this._publish()
  },

  onCancelStart() {
    if (this._rejectIfHandoffSyncing()) return
    this._cancelStart()
    if (this._hasScope()) this._warmAudio()
  },

  _beginRun(session, sample) {
    if (!Session.start(session, sample)) {
      this._cancelStart('时钟无法确认，请重新发令。')
      this._clock = createClock()
      this._notice = '时钟无法确认，请重新发令。'
      this._publish()
      return
    }
    this._cuePlaying = false
    this._generation++
    const begun = this._store.begin(session)
    if (begun.error === 'writer') {
      this._cues.stop()
      this._session = null
      this._notice = '请先处理上一组本机快照。'
      this._publish()
      return
    }
    this._session = session
    this._setStorageError(begun)
    this._startDisplay()
    this._publish()
  },

  _readRunClock(options) {
    const sample = this._clock.sample(options)
    if (!sample.fault) return sample
    if (Session.finish(this._session, null, sample.fault)) {
      this._archiveNotice = false
      this._notice = '时钟连续性无法确认，测验已停止并保留已采成绩。'
      this._finishEffects()
    }
    return null
  },

  _startDisplay() {
    clearInterval(this._displayTimer)
    this._displayTimer = setInterval(() => {
      if (!this._canTime() || this._phase() !== PHASE.RUNNING) return
      const sample = this._readRunClock()
      if (sample) this.setData({ clock: clockText(sample.time - this._session.state.startedAt, true) })
    }, DISPLAY_MS)
  },

  _stopDisplay() {
    if (!this._displayTimer) return
    clearInterval(this._displayTimer)
    this._displayTimer = null
  },

  _queueSnapshot() {
    if (!this._saveTimer) this._saveTimer = setTimeout(() => {
      if (this._unloading || !this._store) {
        this._saveTimer = null
        return
      }
      this._persist()
      if (!this._unloading) this.setData({ storageError: this._storageError || this._preferenceError || '' })
    }, SNAPSHOT_DELAY_MS)
  },

  _clearSaveTimer() {
    clearTimeout(this._saveTimer)
    this._saveTimer = null
  },

  _setStorageError(result) {
    this._storageError = result.ok ? '' : result.error === 'capacity'
      ? '本机存储空间不足，成绩尚未确认保存。' : '本机成绩尚未确认保存，请重试。'
  },

  _persist() {
    this._clearSaveTimer()
    if (!this._store || !this._session) return false
    let result = this._store.save(this._session)
    if (result.ok && Session.terminal(this._session.state)) result = this._store.archive(this._session)
    this._setStorageError(result)
    return result.ok
  },

  _persistAndConfirm({ closeGroup = false, advancing = false } = {}) {
    this._clearSaveTimer()
    const session = this._session
    if (!this._store || !session) return false
    const result = this._store.confirm(session, { close: closeGroup })
    this._setStorageError(result)
    if (result.ok) {
      if (advancing && result.archive) Object.assign(session, result.archive)
      this._refreshArchiveNotice()
    }
    return result.ok
  },

  _formatArchiveNotice(session, { storageFailed = false, invalid, includeRemaining = false } = {}) {
    if (!session) return ''
    const submittedCount = session.records.filter(record => record.archiveStatus === 'submitted').length
    const unconfirmedCount = session.records.filter(Session.needsConfirmation).length
    const remainingCount = includeRemaining ? session.records.filter(record =>
      record.archiveStatus === 'unsubmitted' && !Session.needsConfirmation(record) && !!Session.resultRequest(session, record)
    ).length : 0
    const invalidCount = invalid ?? session.records.filter(record =>
      record.status === 'valid' && record.athleteId && record.archiveStatus !== 'submitted' &&
      !Session.needsConfirmation(record) && !Session.resultRequest(session, record)
    ).length
    const parts = []
    if (storageFailed) {
      if (submittedCount) parts.push('云端已确认入档 ' + submittedCount + ' 条，本机保存尚未成功，请重试保存。')
      else parts.push('本机保存尚未成功，请先重试保存。')
    } else if (submittedCount) {
      parts.push('已入档 ' + submittedCount + ' 条。')
    }
    if (unconfirmedCount) parts.push(unconfirmedCount + ' 条未确认的成绩已留在本组，可重试。')
    if (remainingCount) parts.push('仍有 ' + remainingCount + ' 条待入档成绩留在本组。')
    if (invalidCount) parts.push(invalidCount + ' 条成绩超出现有入档范围，保留在本机。')
    return parts.join('')
  },

  _refreshArchiveNotice() {
    if (!this._archiveNotice || this._phase() !== PHASE.FINISHED) return
    this._notice = this._formatArchiveNotice(this._session, { includeRemaining: true })
    this._archiveNotice = !!this._notice
  },

  onRetryStorage() {
    if (this._rejectIfHandoffSyncing()) return
    if (this._session && [PHASE.RUNNING, PHASE.FINISHED].includes(this._phase())) {
      this._persistAndConfirm()
    } else if (this._storeProblem && this._hasScope()) {
      if (this._kickPending) this._rememberPendingKick()
      this._store?.close()
      this._store = null
      this._openScope(this._auth)
    }
    else if (this._store && this._hasScope()) this._savePreferences()
    else this._verifyAuthorization()
    this._publish({ resetV2Info: true })
  },

  onEndPrompt() {
    if (this._rejectIfHandoffSyncing()) return
    if (this._phase() !== PHASE.RUNNING || !this._canTime()) return
    this._endPrompt = true
    this._publish()
  },

  onKeepTiming() {
    if (this._rejectIfHandoffSyncing()) return
    this._endPrompt = false
    this._publish()
  },

  onEndConfirm() {
    if (this._rejectIfHandoffSyncing()) return
    if (!this._endPrompt || this._phase() !== PHASE.RUNNING || !this._canTime()) return
    const sample = this._readRunClock()
    if (sample && Session.finish(this._session, sample)) this._finishEffects()
  },

  _finishEffects() {
    this._generation++
    this._contact = null
    this._needsResume = false
    this._endPrompt = false
    this._stopDisplay()
    this._cues.stop()
    this._announcer.stop()
    this._session.state.closed = false
    this._persist()
    this._publish()
  },

  onUndo() {
    if (this._rejectIfHandoffSyncing()) return
    if (!this._canTime() || this._phase() !== PHASE.RUNNING) return
    const sample = this._readRunClock()
    if (sample && Session.undo(this._session, sample.wall)) {
      this._announcer.stop()
      this._queueSnapshot()
      this.setData(projectTest(this._session))
    }
  },

  onToggleRevoked() {
    if (this._rejectIfHandoffSyncing()) return
    this.setData({ revokedOpen: !this.data.revokedOpen })
  },

  onRestoreRecord(event) {
    if (this._rejectIfHandoffSyncing()) return
    if (!this._hasScope() || this._submitRun || this._leaving || this._unloading || this._phase() !== PHASE.FINISHED) return
    if (Session.restore(this._session, event.currentTarget.dataset.id, Date.now())) {
      if (this._session.state.closed) this._session.state.closed = false
      this._persist()
      this._publish()
    }
  },

  _closeRoster() {
    this._rosterRequest++
    this._rosterRows = []
    this._rosterPage = emptyRosterPage()
    this._focusId = ''
    this._matchRun = null
    if (!this._unloading) this.setData({
      rosterOpen: false, teamOptions: [], rosterRows: [], rosterTeamId: '', rosterTeamIndex: 0, rosterQuery: '',
      rosterBusy: false, rosterMore: false, matching: false, rosterNote: '', matchFocus: null
    })
  },

  onCloseRoster() {
    this._closeRoster()
  },

  onOpenRoster(event) {
    if (this._rejectIfHandoffSyncing()) return
    if (!this._hasScope() || this._submitRun || this._leaving || this._unloading || this._phase() !== PHASE.FINISHED) return
    const session = this._session
    const { id } = event.currentTarget.dataset
    const choice = this.data.results.find(record => record.canMatch && (id ? record.id === id : record.name === '待匹配'))
    if (!choice || !session) return
    const teams = this._auth.teams
    this._closeRoster()
    this._focusId = choice.id
    const index = Math.max(0, teams.findIndex(team => team.id === this._lastTeam))
    this.setData({
      rosterOpen: true, teamOptions: teams.map(team => team.name), rosterTeamId: teams[index]?.id || '',
      rosterTeamIndex: index, matchFocus: choice, rosterNote: teams.length ? '' : '暂无获授权的在用队伍。'
    })
    return this._loadRoster()
  },

  _resetRosterQuery(patch) {
    this._rosterRequest++
    this._rosterRows = []
    this._rosterPage = emptyRosterPage()
    this.setData({ rosterRows: [], rosterMore: false, rosterBusy: false, rosterNote: '', ...patch })
  },

  onRosterTeam(event) {
    if (this._rejectIfHandoffSyncing()) return
    if (!this._hasScope() || this._matchRun) return
    const rosterTeamIndex = Number(event.detail.value)
    const rosterTeamId = this._auth.teams[rosterTeamIndex]?.id
    if (!rosterTeamId) return
    if (this._lastTeam !== rosterTeamId) {
      this._lastTeam = rosterTeamId
      this._savePreferences()
    }
    this._resetRosterQuery({ rosterTeamIndex, rosterTeamId, rosterQuery: '' })
    return this._loadRoster()
  },

  onRosterInput(event) {
    if (this._rejectIfHandoffSyncing()) return
    if (!this._matchRun) this._resetRosterQuery({ rosterQuery: event.detail.value })
  },

  onSearchRoster() {
    if (this._rejectIfHandoffSyncing()) return
    if (this._matchRun) return
    this._resetRosterQuery()
    return this._loadRoster()
  },

  onMoreRoster() {
    if (this._rejectIfHandoffSyncing()) return
    if (this.data.rosterMore) return this._loadRoster()
  },

  async _loadRoster() {
    const auth = this._auth
    const teamId = this.data.rosterTeamId
    if (this._handoffPreview || !this._hasScope() || !this.data.rosterOpen || !teamId || this.data.rosterBusy) return
    const epoch = this._epoch
    const request = ++this._rosterRequest
    const current = () => this._hasScope() && this._epoch === epoch && this._rosterRequest === request &&
      this.data.rosterOpen && this.data.rosterTeamId === teamId && sameIdentity(this._auth, auth)
    this.setData({ rosterBusy: true, rosterNote: '' })
    try {
      const next = await readRoster({ auth, teamId, keyword: this.data.rosterQuery.trim() }, this._rosterPage, current)
      if (!current() || !next) return
      this._rosterPage = next
      this._rosterRows = this._rosterRows.concat(next.rows)
      this._showRosterRows({ rosterMore: next.hasMore, rosterNote: this._rosterRows.length ? '' : '未找到运动员。' })
    } catch (err) {
      if (current()) {
        this._resetRosterQuery({ rosterNote: err.message || '名单读取失败，请重试。' })
        this._verifyAuthorization()
      }
    } finally {
      if (current()) this.setData({ rosterBusy: false })
    }
  },

  _showRosterRows(extra = {}) {
    const used = new Set(this._session.records.map(record => record.athleteId).filter(Boolean))
    const team = this._auth.teams.find(item => item.id === this.data.rosterTeamId)
    const names = new Map()
    this._rosterRows.forEach(row => names.set(row.name, (names.get(row.name) || 0) + 1))
    this.setData({ ...extra, rosterRows: this._rosterRows.map(row => ({
      id: row.id, name: row.name, used: used.has(row.id), team: team?.name || '',
      number: row.swimmerNo || (names.get(row.name) > 1 ? '编号缺失 · ' + row.id.slice(-6) : '')
    })) })
  },

  async onChooseAthlete(event) {
    if (this._rejectIfHandoffSyncing()) return
    if (!this._hasScope() || !this.data.rosterOpen || this._matchRun || this._submitRun || !this._focusId) return
    const candidate = this._rosterRows.find(row => row.id === event.currentTarget.dataset.id)
    if (!candidate || this._session.records.some(record => record.athleteId === candidate.id)) return
    const auth = this._auth
    const session = this._session
    const focus = this._focusId
    const epoch = this._epoch
    const match = {}
    this._matchRun = match
    const current = () => this._hasScope() && this._epoch === epoch && this._session === session &&
      sameIdentity(this._auth, auth) && this._matchRun === match && this._focusId === focus
    this.setData({ matching: true, rosterNote: '' })
    try {
      const athlete = await verifyAthlete(auth, candidate, current)
      if (!current() || !athlete) return
      const rematching = session.records.some(record => record.recordId === focus && record.athleteId)
      const record = Session.bind(session, focus, athlete, Date.now())
      if (!record) return
      if (session.state.closed) session.state.closed = false
      if (this._lastTeam !== athlete.teamId) {
        this._lastTeam = athlete.teamId
        this._savePreferences()
      }
      this._predictions.delete(focus)
      this._persist()
      this._publish()
      const next = this.data.results.find(row => row.canMatch && row.name === '待匹配')
      this._focusId = next?.id || ''
      const rosterUpdate = {
        matchFocus: next || null, rosterNote: next ? '' : '已匹配全部可配名的成绩。'
      }
      if (rematching) this._showRosterRows(rosterUpdate)
      else {
        const rowIndex = this._rosterRows.indexOf(candidate)
        this.setData({ ...rosterUpdate, ['rosterRows[' + rowIndex + '].used']: true })
      }
      this._estimatePB(session, record, auth, epoch)
    } catch (err) {
      if (current()) {
        this.setData({ rosterNote: err.message || '运动员匹配失败。' })
        if (err.code === 'ROSTER_AUTH_CHANGED') this._recheckChangedIdentity()
      }
    } finally {
      if (this._matchRun === match) {
        this._matchRun = null
        this.setData({ matching: false })
      }
    }
  },

  async _estimatePB(session, record, auth, epoch) {
    const request = Session.resultRequest(session, record)
    if (!request) return
    const current = () => this._hasScope() && this._epoch === epoch && this._session === session &&
      sameIdentity(this._auth, auth) && request.swimmerId === record.athleteId && record.archiveStatus === 'unsubmitted'
    try {
      const prediction = await predictPB(record.athleteId, request, current)
      if (current() && prediction !== null) {
        this._predictions.set(record.recordId, prediction)
        this._publish()
      }
    } catch (err) { /* PB remains pending until a confirmed write. */ }
  },

  _recheckChangedIdentity() {
    this._epoch++
    this._authorization = null
    this._applyAuthorization({ status: 'unknown' })
    this._verifyAuthorization()
  },

  async onSubmit(event) {
    if (this._rejectIfHandoffSyncing()) return
    if (!this._hasScope() || this._phase() !== PHASE.FINISHED || this._submitRun || this._exportRun || this._leaving || this._unloading) return
    const session = this._session
    const auth = this._auth
    const { destination } = event.currentTarget.dataset
    if (destination === 'next' && this._isCompletedGroup()) {
      this._completeGroup(0, { fromArchive: true })
      return
    }
    if (!this._persistAndConfirm()) {
      this._publish()
      return
    }
    this._closeRoster()
    const epoch = this._epoch
    const run = {}
    this._submitRun = run
    const current = () => this._hasScope() && this._epoch === epoch && this._submitRun === run &&
      this._session === session && sameIdentity(this._auth, auth)
    let cloudFailed = 0
    let storageFailed = false
    let saved = 0
    let invalid = 0
    let authorizationChanged = false
    this._archiveNotice = false
    this._notice = ''
    this._publish()
    try {
      for (const record of session.records) {
        if (!current()) return
        if (record.status !== 'valid' || !record.athleteId || record.archiveStatus === 'submitted') continue
        if (!Session.resultRequest(session, record)) {
          invalid++
          continue
        }
        try {
          const athlete = await verifyAthlete(auth, { id: record.athleteId, teamId: record.teamId }, current)
          if (!current() || !athlete) return
          Session.markPending(session, record, Date.now())
          if (!this._persistAndConfirm()) {
            storageFailed = true
            cloudFailed++
            break
          }
          const response = await cloud.callSaveResult(record.submission)
          if (!current()) return
          const result = response?.result
          if (response?.ok !== true || result?.ok !== true || !result.result?._id || result.result.swimmerId !== record.athleteId) {
            throw new Error(SAVE_ERRORS[result?.error?.code] || '入档未确认，可用原请求重试。')
          }
          Session.markSaved(session, record, { resultId: result.result._id, isPersonalBest: result.isPersonalBest }, Date.now())
          saved++
        } catch (err) {
          if (!current()) return
          cloudFailed++
          Session.markFailed(session, record, err.message || '入档未确认，可用原请求重试。', Date.now())
          authorizationChanged = err.code === 'ROSTER_AUTH_CHANGED'
        }
        if (!this._persistAndConfirm()) {
          storageFailed = true
          break
        }
        this._publish()
        if (authorizationChanged) break
      }
      if (!current()) return
      if (cloudFailed || storageFailed || (invalid && !this._isCompletedGroup())) {
        this._notice = this._formatArchiveNotice(session, {
          storageFailed, invalid, includeRemaining: storageFailed || authorizationChanged
        })
        this._archiveNotice = !!this._notice
        if (authorizationChanged) this._recheckChangedIdentity()
        return
      }
      if (destination === 'next' && this._isCompletedGroup()) {
        this._completeGroup(saved, { fromArchive: true })
      } else {
        this._notice = this._formatArchiveNotice(session, { storageFailed: false, invalid })
        this._archiveNotice = !!this._notice
      }
    } finally {
      if (this._submitRun === run) {
        this._submitRun = null
        this._publish()
      }
    }
  },

  onKeepLocal() {
    if (this._rejectIfHandoffSyncing()) return
    if (this._phase() !== PHASE.FINISHED || !this._hasScope() || this._exportRun || this._leaving || this._unloading) return
    const session = this._session
    const epoch = this._epoch
    if (!session.records.some(Session.needsConfirmation)) return this._completeGroup(0, { fromArchive: false })
    this._showTrackedModal({
      title: '保存本机并结束本组？',
      content: '待确认的入档请求将保留。可在本机历史中返回本组处理。',
      success: ({ confirm }) => {
        if (confirm && this._hasScope() && this._epoch === epoch && this._session === session && !this._exportRun && !this._leaving && !this._unloading) {
          this._completeGroup(0, { fromArchive: false })
        }
      }
    })
  },

  _persistClosedGroup({ advancing = false } = {}) {
    if (!this._session) return true
    if (this._persistAndConfirm({ closeGroup: true, advancing })) return true
    this._publish()
    return false
  },

  _completeGroup(saved, { fromArchive = false } = {}) {
    if (this._persistClosedGroup({ advancing: true })) this._advance(saved, fromArchive)
  },

  _closeSessionSafely() {
    if (this._phase() !== PHASE.FINISHED || !this._session) return true
    if (this._isCompletedGroup()) return this._persistClosedGroup()
    if (this._persistAndConfirm()) return true
    this._publish()
    return false
  },

  _advance(saved, fromArchive = false) {
    this._generation++
    this._submitRun = null
    this._closeRoster()
    this.onCloseHistory()
    this._session = null
    this._clock = createClock()
    this._predictions.clear()
    this._archiveNotice = false
    this._notice = ''
    if (!this._unloading) this.setData({ clock: '00:00.00', audioNote: '', revokedOpen: false })
    this._warmAudio()
    this._publish()
    this._toast(saved ? '已入档 ' + saved + ' 条。' : fromArchive ? '已完成本组。' : '已保留本机历史。')
  },

  _isActiveSettlement(id) {
    return this._phase() === PHASE.FINISHED && !!this._session && this._session.state.id === id
  },

  onOpenDrill() {
    if (this._host) return this._host.switchToDrill()
    if (this._rejectIfHandoffSyncing()) return
    if (!this._visible || this._unloading || this._leaving || this._submitRun || this._exportRun ||
      this._phase() !== PHASE.IDLE || !this._hasScope() || this.data.historyOpen || this.data.rosterOpen ||
      (this._drillNavigating && this._drillNavigating.epoch === this._epoch)) return
    const navigate = typeof wx.redirectTo === 'function'
      ? wx.redirectTo
      : (typeof wx.navigateTo === 'function' ? wx.navigateTo : null)
    if (!navigate) return
    const lock = { epoch: this._epoch }
    this._drillNavigating = lock
    if (this._hasV2InfoOpen()) this.onCloseV2Info()
    issueModeHandoff({
      fromMode: 'swim-test',
      targetMode: 'send-off',
      sessionGeneration: this._handoffSessionGeneration || 0
    })
    try {
      navigate({
        url: '/training-assistant/pages/drill/drill?mode=send-off',
        fail: () => {
          cancelModeHandoff()
          if (this._drillNavigating === lock) this._drillNavigating = null
          if (!this._unloading && this._visible) this._toast('无法打开包干模式，请重试。')
        },
        complete: () => {
          if (this._drillNavigating === lock) this._drillNavigating = null
        }
      })
    } catch (err) {
      cancelModeHandoff()
      if (this._drillNavigating === lock) this._drillNavigating = null
      if (!this._unloading && this._visible) this._toast('无法打开包干模式，请重试。')
    }
  },

  onOpenInterval() {
    if (!this._visible || this._unloading) return false
    if (this._host) return this._host.switchToMode('interval')
    this._toast('请从训练助手顶部进入间歇模式')
    return false
  },

  onHostDrillReady(event) {
    return this._host?.onDrillReady(event)
  },

  onHostIntervalReady(event) {
    return this._host?.onModeReady('interval', event)
  },

  onHostModeSwitch(event) {
    const targetMode = event?.detail?.targetMode
    if (targetMode !== 'session' && targetMode !== 'drill' && targetMode !== 'interval') {
      return false
    }
    return this._host?.switchToMode(targetMode, event) ?? false
  },

  onHostSwitchToSession(event) {
    return this._host?.switchToSession(event)
  },

  onHostChildBack(event) {
    return this._host?.handleChildBack(event)
  },

  _hostDeactivateSession() {
    this.onHide()
    this._clearSaveTimer()
    this._store?.close()
    this._store = null
    this._session = null
    this._owner = null
    this._storageError = ''
    this._storeProblem = ''
    this._preferenceError = ''
    this._archiveNotice = false
    this._notice = ''
    this._lastTeam = ''
    this._drillNavigating = null
    this._v2NativeModalCount = 0
    this.setData({
      board: [],
      results: [],
      revoked: [],
      rosterOpen: false,
      teamOptions: [],
      rosterRows: [],
      rosterTeamId: '',
      rosterTeamIndex: 0,
      rosterQuery: '',
      rosterBusy: false,
      rosterMore: false,
      matching: false,
      rosterNote: '',
      matchFocus: null,
      historyOpen: false,
      archives: [],
      historyResult: null,
      historyTitle: '',
      historyRetry: false,
      audioNote: '',
      notice: '',
      storageError: '',
      confirmEnd: false,
      v2FormulaMain: '',
      v2FormulaMeta: '',
      v2MoreOpen: false,
      v2MoreSummary: '',
      v2MoreIsDefault: true,
      v2InfoVisible: false,
      v2InfoKey: '',
      v2InfoTitle: '',
      v2InfoLines: [],
      v2HandoffPreview: false
    })
  },

  _hostReactivateSession({ shouldShow = true } = {}) {
    this._leaving = null
    this._leavingAssistant = false
    this._drillNavigating = null
    this._measure()
    this._handoffPreview = false
    this._handoffFromLoad = false
    this._handoffRelayFromLoad = null
    const consumed = consumeModeHandoffWithSession('swim-test')
    if (consumed && consumed.sessionGeneration > 0) {
      this._handoffRelayFromLoad = consumed
    } else if (consumed) {
      this._handoffPreview = true
      this._handoffFromLoad = true
      this._publish()
    }
    if (shouldShow) {
      this.onShow()
    }
  },

  onHistory() {
    if (this._rejectIfHandoffSyncing()) return
    if (!this._hasScope() || !this._store || this._submitRun || this._leaving || this._unloading ||
      ![PHASE.IDLE, PHASE.FINISHED].includes(this._phase())) return
    try {
      const archives = this._store.listArchives().reverse().map(item => {
        const deleteReason = item.deleteReason || (this._isActiveSettlement(item.id) ? '当前结算仍在本页，暂不可删除。' : '')
        return {
          ...item, deleteReason, protectedArchive: !!deleteReason,
          label: item.distance + '米' + getStrokeLabel(item.stroke), when: Session.chinaTimestamp(item.date)
        }
      })
      this.setData({
        historyOpen: true, archives,
        ...(this._phase() === PHASE.IDLE && this._hasV2InfoOpen() ? this._v2InfoClosedPatch() : {})
      })
    } catch (err) { this._toast('本机历史暂不可读。') }
  },

  onReadHistory(event) {
    if (this._rejectIfHandoffSyncing()) return
    if (!this._hasScope() || !this.data.historyOpen || !this._store) return
    try {
      this._history = this._store.readArchive(event.currentTarget.dataset.id)
      if (!this._history) return this._toast('本机历史暂不可读。')
      const { config, startTimestamp } = this._history.state
      this.setData({
        historyTitle: config.distanceMeters + '米' + getStrokeLabel(config.stroke) + ' · ' + Session.chinaTimestamp(startTimestamp),
        historyRetry: this._phase() === PHASE.IDLE && this._history.state.closed === true &&
          this._history.records.some(Session.needsConfirmation),
        historyResult: projectTest(this._history, record => this._canSeeName(record))
      })
    } catch (err) { this._toast('本机历史暂不可读。') }
  },

  onResumeHistory() {
    if (this._rejectIfHandoffSyncing()) return
    if (!this._hasScope() || this._phase() !== PHASE.IDLE || !this.data.historyOpen || !this._history || this._exportRun) return
    try {
      const session = this._store.reopenArchive(this._history.state.id)
      if (!session) return this._toast('本组暂无法恢复，请核验本机存储。')
      if (this.data.v2MoreOpen || this._hasV2InfoOpen()) {
        this._history = null
        if (!this._unloading && this.data.historyOpen) {
          this.setData({
            historyOpen: false, archives: [], historyResult: null, historyTitle: '', historyRetry: false,
            ...(this.data.v2MoreOpen ? { v2MoreOpen: false } : {}),
            ...(this._hasV2InfoOpen() ? this._v2InfoClosedPatch() : {})
          })
        }
      } else {
        this.onCloseHistory()
      }
      this._adoptSavedSession(session)
      this._archiveNotice = false
      this._notice = '已返回原组，可用原请求重试入档。'
      this._persist()
      this._publish()
    } catch (err) { this._toast('本机历史暂不可读。') }
  },

  onCloseHistory() {
    this._history = null
    if (!this._unloading && this.data.historyOpen) this.setData({ historyOpen: false, archives: [], historyResult: null, historyTitle: '', historyRetry: false })
  },

  onRemoveHistory(event) {
    if (this._rejectIfHandoffSyncing()) return
    if (!this._hasScope() || !this.data.historyOpen || !this._store || this._submitRun || this._leaving || this._unloading) return
    const id = event.currentTarget.dataset.id
    if (!id || this._isActiveSettlement(id)) {
      this._toast('当前结算仍在本页，暂不可删除。')
      return
    }
    const store = this._store
    const epoch = this._epoch
    this._showTrackedModal({
      title: '删除本机历史',
      content: '这组本机计时记录将永久删除，俱乐部已入档成绩和 PB 会保留。',
      success: ({ confirm }) => {
        if (!confirm || !this._hasScope() || this._store !== store || this._epoch !== epoch ||
          this._submitRun || this._leaving || this._unloading) return
        if (this._isActiveSettlement(id)) {
          this._toast('当前结算仍在本页，暂不可删除。')
          if (this.data.historyOpen) this.onHistory()
          return
        }
        try {
          if (!store.removeArchive(id, this._auth)) this._toast('删除未确认，请查看本组状态。')
          else if (this._history?.state.id === id) {
            this._history = null
            this.setData({ historyResult: null, historyTitle: '', historyRetry: false })
          }
          if (this.data.historyOpen) this.onHistory()
        } catch (err) { this._toast('本机历史清理失败。') }
      }
    })
  },

  onCopyResults() {
    return this._export(false)
  },

  onShareResults() {
    return this._export(true)
  },

  async _export(asFile) {
    if (this._rejectIfHandoffSyncing()) return
    if (!this._hasScope() || this._exportRun || this._submitRun || this._leaving || this._unloading) return
    const session = this._history || this._session
    if (!session || !Session.terminal(session.state)) return
    const epoch = this._epoch
    const auth = this._auth
    const run = {}
    this._exportRun = run
    const current = () => this._hasScope() && this._epoch === epoch && this._exportRun === run &&
      sameIdentity(this._auth, auth) && (this._history || this._session) === session
    this._publish()
    try {
      const verified = await this._verifyAuthorization()
      if (!current() || !sameIdentity(auth, verified)) return
      const output = exportResults(session, record => this._canSeeName(record))
      if (asFile) await shareResults(wx, output.csv, current)
      else await copyResults(wx, output.text)
    } catch (err) {
      if (current() && !/cancel/i.test(err?.errMsg || '')) this._toast(asFile ? '文件分享失败，可复制文本成绩单。' : '复制成绩单失败。')
    } finally {
      if (this._exportRun === run) {
        this._exportRun = null
        this._publish()
      }
    }
  },

  _isTopSessionPage() {
    if (typeof getCurrentPages !== 'function') return true
    const pages = getCurrentPages() || []
    if (!pages.length) return true
    const top = pages[pages.length - 1]
    return top === this || (!!this._hostPageRef && top === this._hostPageRef)
  },

  onBack() {
    if (this._host) return this._host.handleSessionBack()
    if (this._submitRun || this._exportRun || this._leaving || this._unloading) return
    if (this._phase() === PHASE.RUNNING && this._canTime()) return this.onEndPrompt()
    if (!this._closeSessionSafely()) return
    if (this._phase() === PHASE.PREPARING) this._cancelStart()
    this._navigateBack()
  },

  _navigateBack() {
    if (this._leaving || this._unloading) return
    const hadUnverifiedRelay = Boolean(
      this._relayedAuthActive ||
      (Number.isFinite(this._handoffAuthExpiresAt) && this._handoffAuthExpiresAt > 0)
    )
    const leaveGen = (this._leaveGen = (this._leaveGen || 0) + 1)
    const token = {}
    this._leaving = token
    this._leavingAssistant = true
    this._epoch++
    this._authorization = null
    this._clearHandoffExpiryTimer()
    this._handoffAuthExpiresAt = 0
    this._relayedAuthActive = false
    this._handoffSessionGeneration = 0
    clearModeHandoff()
    if (hadUnverifiedRelay) {
      this._auth = null
      this._handoffPreview = false
      this._closeRoster()
      this.onCloseHistory()
      this._predictions.clear()
    }
    const current = () => !this._unloaded && this._leaveGen === leaveGen && this._leaving === token
    const finish = ok => {
      if (!current()) return
      this._leaving = null
      if (ok) return
      this._leavingAssistant = false
      if (!this._unloading && this._visible && this._isTopSessionPage()) {
        this._publish()
        this._toast('请再按一次返回首页。')
        if (hadUnverifiedRelay || !this._hasScope()) {
          this._verifyAuthorization()
        }
      }
    }
    this._publish()
    if (this._host) {
      this._host.startBack('session', finish)
    } else {
      navigateBackWithFallback({
        current, finish,
        canRedirect: () => !this._unloading && this._visible && this._isTopSessionPage()
      })
    }
  },

  _toast(title) {
    wx.showToast({ title, icon: 'none' })
  }
}

Object.defineProperty(timerPage, '_v2Helpers', {
  value: Object.freeze({
    buildSessionV2Formula,
    buildSessionV2MoreSummary,
    getSessionV2Tip
  }),
  enumerable: false,
  configurable: false,
  writable: false
})

module.exports = timerPage
