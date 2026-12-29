const Engine = require('./frozen-engine.cjs')
const { createClock } = require('../core/clock')
const { openStore } = require('../storage/session-store')
const { authorize, permits, sameIdentity, sameOwner } = require('../adapters/club-roster')
const { createCues } = require('../audio/cues')
const { getNextNavMetrics } = require('../../utils/next-nav-metrics')
const { configuration, configurationState, distanceOptions, durationView, initialDraft, modeOptions, releaseOptions } = require('./frozen-configuration.cjs')
const { currentCue, displayPatch, projectRun, projectResults, renderRecord, scoreText } = require('./frozen-projection.cjs')

const WAKE_MS = 400
const DISPLAY_MS = 160
const RECHECK_MS = 60000
const DUPLICATE_STOP_MS = 400
const MOVE_LIMIT = 12
const RESULT_PAGE = 24

function touchPoint(touch) {
  if (!touch) return null
  const x = Number.isFinite(touch.clientX) ? touch.clientX : touch.pageX
  const y = Number.isFinite(touch.clientY) ? touch.clientY : touch.pageY
  return Number.isFinite(x) && Number.isFinite(y) ? { id: touch.identifier, x, y } : null
}

function sameTouch(start, end) {
  return end && start.id === end.id && Math.hypot(start.x - end.x, start.y - end.y) <= MOVE_LIMIT
}

function localDate(wall) {
  const date = new Date(wall)
  return date.getFullYear() + '-' + String(date.getMonth() + 1).padStart(2, '0') + '-' + String(date.getDate()).padStart(2, '0')
}

function different(before, after) {
  return before !== after && JSON.stringify(before) !== JSON.stringify(after)
}

// Kept as a regression fixture for the frozen pace mode. The registered page only mounts the test timer.
const pacePage = {
  data: {
    screen: 'loading', draft: initialDraft(), durations: durationView(initialDraft()), advanced: false,
    modeOptions, releaseOptions, distanceOptions, distanceChoice: 0, progress: configurationState(initialDraft(), {}),
    modeNote: '', duration: null, starting: false,
    configError: '', accessNote: '', legacyReview: false, navStyle: '', navTitleStyle: '', bodyStyle: '',
    laneOptions: ['请选择', 1, 2, 3, 4, 5, 6], peopleOptions: ['请选择', 1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
    roundOptions: ['请选择', ...Array.from({ length: 40 }, (_, i) => i + 1)],
    capacityOptions: ['沿用固定规则', '1', '2', '3', '4'], preferenceOptions: ['沿用固定规则', '开启', '关闭'],
    rosterOpen: false, rosterLane: 0, rosterTeam: -1, rosterSelected: [], teamOptions: ['请选择'],
    rosterRows: [], rosterBusy: false, moreRoster: false, rosterNote: '', rosterQuery: '',
    lanes: [], recent: [], results: null, cue: {}, runSettings: {}, control: {}, slotPanel: null, scorePanel: null,
    sessionId: '', foreground: 0, groupTime: '00:00.00', groupReady: true, runPane: '', moreScores: false, alertLabel: '', clockNote: '',
    notice: '', storageError: '', saveText: '', archiveOpen: false, archives: [], archiveError: '', compact: false
  },

  ...configuration,

  onLoad() {
    this._foreground = 0
    this._networkRevision = 0
    this._rosterRequest = 0
    this._draftRevision = 0
    this._assignments = {}
    this._recentStops = new Map()
    this._continuations = new Map()
    this._rendered = {}
    this._cues = createCues(wx)
    this._measureNav()
    this._resetRoster(true)
  },

  onResize() {
    this._measureNav()
  },

  _measureNav() {
    const { navStyle, navTitleStyle, bodyStyle, metrics } = getNextNavMetrics({ contentGap: 8 })
    const overhang = Math.max(0, (44 - metrics.menuHeight) / 2)
    let compact = true
    try {
      const info = typeof wx.getWindowInfo === 'function' ? wx.getWindowInfo() : wx.getSystemInfoSync()
      compact = info.windowHeight < 620
    } catch (err) {
      // Use the compact layout when viewport metrics are unavailable.
    }
    this.setData({ navStyle: navStyle + 'margin-bottom:' + Math.ceil(overhang) + 'px;', navTitleStyle, bodyStyle, compact })
  },

  onShow() {
    this._visible = true
    this._foreground++
    this._foregroundApproved = false
    this._showSession = false
    this._auth = null
    this._updateScreen()
    this._watchNetwork()
    this._verifyAuthorization()
    clearInterval(this._authTimer)
    this._authTimer = setInterval(() => {
      if (this._visible && this._session && this._showSession && !Engine.terminal(this._session.state)) {
        this._verifyAuthorization()
      }
    }, RECHECK_MS)
  },

  onHide() {
    if (!this._visible) return
    if (this._session && this._foregroundApproved) {
      const state = this._session.state
      if (!Engine.terminal(state) && state.reason !== 'clock') {
        const sample = this._sample()
        if (state.reason !== 'clock') this._commit({ type: 'INTERRUPT' }, sample)
      } else if (this._saveError || this._archiveError) this._persist()
      this._checkBackground = !Engine.terminal(state)
    }
    this._visible = false
    this._foreground++
    this._authPending = null
    this._unwatchNetwork()
    this._foregroundApproved = false
    this._showSession = false
    this._auth = null
    this._cancelTouch()
    this._disconnectPads()
    this._resetRoster(true)
    this._panel = null
    this._score = null
    this._runPane = ''
    this._recentLimit = 3
    if (this._runCache) {
      // Keep only anonymous pad positions across a foreground check.
      this._runCache = { padOrder: this._runCache.padOrder }
    }
    this._signal = null
    this._continuations.clear()
    this._dialog = null
    this.setData({ starting: false, teamOptions: ['请选择'], archiveOpen: false, archives: [], duration: null })
    clearInterval(this._authTimer)
    this._runTimers()
    this._updateScreen()
  },

  onUnload() {
    this.onHide()
    this._closeLocal()
  },

  onBack() {
    wx.navigateBack({ delta: 1, fail: () => wx.redirectTo({ url: '/pages/index/index' }) })
  },

  _openLocal(auth) {
    this._storageOwner = { account: auth.account, scope: auth.scope }
    try {
      this._store = openStore(wx, this._storageOwner)
      this._session = this._store.session
      this._index = this._session ? Engine.history(this._session.records) : null
      this._clock = createClock({ initialTime: this._session?.state.at || 0 })
      this._localError = this._store.review ? '本机快照的归属或计划锚点待确认，原记录已保留。' : ''
      if (this._store.recoveredOlder) this._notice = '已读取上一份可用的本机快照。'
      this._prepareView()
      return true
    } catch (err) {
      this._localError = err.message || '无法读取本机训练记录。'
      return false
    }
  },

  _closeLocal() {
    if (this._store) this._store.close()
    this._store = null
    this._storageOwner = null
    this._session = null
    this._index = null
    this._clock = null
    this._localError = ''
    this._saveError = ''
    this._archiveError = ''
    this._notice = ''
    this._scopeBlocked = false
    this._checkBackground = false
    this._showingConfig = false
    this._showSession = false
    this._foregroundApproved = false
    this._dialog = null
    this._signal = null
    this._warned = null
    this._cancelTouch()
    this._cues.stop()
    this._prepareView()
  },

  async _verifyAuthorization() {
    if (!this._visible) return null
    if (this._authPending) return this._authPending
    const foreground = this._foreground
    const network = this._networkRevision
    const current = () => this._visible && this._foreground === foreground && this._networkRevision === network
    const pending = (async () => {
      let result
      try {
        result = await authorize(current)
      } catch (err) {
        result = { status: 'unknown' }
      }
      if (!current() || !result) return null
      this._acceptAuthorization(result)
      return result
    })()
    this._authPending = pending
    try {
      return await pending
    } finally {
      if (this._authPending === pending) this._authPending = null
    }
  },

  _acceptAuthorization(auth) {
    const previous = this._auth
    const allowed = auth.status === 'allowed'
    const refreshRoster = !sameIdentity(previous, auth) || different(previous?.teams || [], auth.teams || [])
    this._auth = auth
    if (!allowed && this._gesture) {
      this._gesture.canLaunch = false
      if (this._gesture.kind !== 'finish') this._cancelTouch()
    }
    if (refreshRoster) {
      this._resetRoster(true)
      this.onCloseArchives()
      if (this.data.duration && (!allowed || !sameOwner(previous, auth))) this.onDurationClose()
    }

    if (allowed) {
      if (this._draftOwner && !permits(auth, this._draftOwner, Object.values(this._assignments))) {
        this._resetConfiguration()
      }
      this._draftOwner = { account: auth.account, scope: auth.scope }
      if (this._storageOwner && !sameOwner(auth, this._storageOwner)) this._closeLocal()
      const opened = !this._store && this._openLocal(auth)
      const state = this._session?.state
      this._scopeBlocked = !!state && !permits(auth, state.owner, state.slots.map(slot => slot.person))
      if (this._scopeBlocked) {
        this._foregroundApproved = false
        this._showSession = false
        this._cancelTouch()
        this._cues.stop()
        this._signal = null
        this._prepareView()
      } else {
        this._foregroundApproved = true
        this._showSession = !!state && !this._showingConfig
        if (state && opened) {
          if (Engine.terminal(state)) this._persist()
          else this._commit({ type: 'REVIEW_CLOCK', reason: 'cold' }, this._clock.sample())
        } else if (state && this._checkBackground && !Engine.terminal(state)) {
          this._sample({ background: true })
        }
        this._checkBackground = false
      }
    } else if (auth.status === 'denied' || auth.changed) {
      this._closeLocal()
      this._resetConfiguration()
      this._draftOwner = null
    }

    if (refreshRoster) {
      this.setData({ teamOptions: ['请选择', ...(auth.teams || []).map(team => team.name)] })
    }
    this._updateScreen()
    this._runTimers()
  },

  _updateScreen() {
    const status = this._auth?.status
    const allowed = status === 'allowed'
    const localError = allowed && (this._localError || (this._scopeBlocked ? '这组训练的队伍权限待确认。' : ''))
    const screen = !this._visible ? 'loading' : localError ? 'error' : this._showSession
      ? (Engine.terminal(this._session.state) ? 'results' : 'session')
      : allowed ? 'config' : status || 'loading'
    const accessNote = !this._visible ? '' : localError || (status === 'denied' ? '仅当前俱乐部的管理员和教练可以使用训练助手。'
      : status === 'unknown' ? (this._foregroundApproved && this._showSession
        ? '授权待核验，可用号位记录在途到边。' : '请联网核验当前账号和俱乐部。')
        : !status ? '正在校验俱乐部身份…' : '')
    this._publish(null, { screen, accessNote, legacyReview: !!(allowed && this._store?.legacyReview) })
  },

  onVerify() {
    this._verifyAuthorization()
  },

  _watchNetwork() {
    if (this._networkListener || typeof wx.onNetworkStatusChange !== 'function' ||
      typeof wx.offNetworkStatusChange !== 'function') return
    const listener = status => {
      if (!this._visible || this._networkListener !== listener) return
      this._networkRevision++
      this._authPending = null
      this._acceptAuthorization({ status: 'unknown' })
      if (status.isConnected) this._verifyAuthorization()
    }
    try {
      wx.onNetworkStatusChange(listener)
      this._networkListener = listener
    } catch (err) {
      // Foreground checks can still verify the current identity.
    }
  },

  _unwatchNetwork() {
    const listener = this._networkListener
    this._networkListener = null
    if (!listener) return
    try {
      wx.offNetworkStatusChange(listener)
    } catch (err) {
      // Detached callbacks bail out at the top of the listener.
    }
  },

  _sample(options) {
    const sample = this._clock.sample(options)
    if (!sample.fault) return sample
    this._cancelTouch()
    this._cues.stop()
    this._signal = null
    if (!Engine.terminal(this._session.state)) {
      this._commit({ type: 'REVIEW_CLOCK' }, sample)
    }
    if (sample.mode === 'monotonic' && ['monotonic-reset', 'clock-gap'].includes(sample.fault)) {
      this._useWallClock = true
    }
    this._clock = this._useWallClock
      ? createClock({ initialTime: sample.time, monotonicNow: null })
      : createClock({ initialTime: sample.time })
    return this._clock.sample()
  },

  _prepareView() {
    this._disconnectPads()
    this._panel = null
    this._score = null
    this._continuations = new Map()
    this._zeroAttempt = ''
    this._runPane = ''
    this._recentLimit = 3
    this._runCache = {}
    this._resultLane = 0
    this._resultSlot = ''
    this._resultLimit = RESULT_PAGE
    this._resultView = null
  },

  _startSession(config, assignments, auth, byLane) {
    const clock = this._useWallClock ? createClock({ monotonicNow: null }) : createClock()
    const sample = clock.sample()
    const id = 'ta-' + sample.wall.toString(36) + '-' + Math.random().toString(36).slice(2, 12)
    let session
    try {
      session = Engine.createSession(id, { account: auth.account, scope: auth.scope }, config, assignments, sample, byLane)
    } catch (err) {
      this.setData({ configError: err.message })
      return
    }
    const begun = this._store.begin(session)
    if (begun.error === 'writer') {
      this.setData({ configError: '请先保存并归档上一组训练。' })
      return
    }
    this._clock = clock
    this._session = session
    this._index = Engine.history(session.records)
    this._showingConfig = false
    this._showSession = true
    this._recentStops.clear()
    this._signal = null
    this._warned = null
    this._notice = ''
    this._saveError = begun.error || ''
    this._archiveError = ''
    if (!begun.ok) Engine.apply(session, { type: 'PAUSE', reason: 'storage' }, sample)
    this._resetRoster(true)
    this.onCloseArchives()
    this._prepareView()
    this._updateScreen()
    this._runTimers()
  },

  onReconfigure() {
    if (this._auth?.status !== 'allowed' || !this._showSession) return
    if (Engine.terminal(this._session.state)) {
      this._confirm('重新配置', '开始新一组，训练选项将清空。', () => this.onNewSession())
    } else if (this._canFinish()) {
      this._confirm('重新配置', '将先保存并结束当前训练。', () => {
        this._command({ type: 'END' })
        this.onNewSession()
      })
    }
  },

  onNewSession() {
    if (!this._session || !Engine.terminal(this._session.state) || this._auth?.status !== 'allowed') return
    if (!this._store.isArchived(this._session) && (!this._persist() || !this._store.isArchived(this._session))) {
      this._publish()
      return
    }
    this._showingConfig = true
    this._showSession = false
    this._notice = ''
    this._resetConfiguration()
    this._prepareView()
    this._updateScreen()
    this._runTimers()
  },

  _canLaunch() {
    return this._visible && this._foregroundApproved && this._showSession && this._auth?.status === 'allowed' &&
      !this._saveError && this._session.state.phase === 'LIVE'
  },

  _canResume() {
    return this._visible && this._showSession && this._auth?.status === 'allowed' && !this._saveError
  },

  _canFinish() {
    return this._visible && this._showSession && this._foregroundApproved && !this._dialog &&
      this._session && !Engine.terminal(this._session.state)
  },

  _canCorrect() {
    return this._visible && this._showSession && !this._dialog && this._auth?.status === 'allowed'
  },

  _persist() {
    const saved = this._store.save(this._session)
    this._saveError = saved.error || ''
    this._archiveError = ''
    if (saved.ok && Engine.terminal(this._session.state)) {
      const archived = this._store.archive(this._session)
      this._archiveError = archived.error || ''
    }
    return saved.ok
  },

  onRetryStorage() {
    if (this._auth?.status !== 'allowed') return
    if (this._scopeBlocked) {
      this._verifyAuthorization()
      return
    }
    if (!this._store || this._store.review) {
      this._closeLocal()
      this._acceptAuthorization(this._auth)
      return
    }
    if (!this._session) return
    this._persist()
    this._publish()
    this._runTimers()
  },

  _commit(command, sample) {
    const session = this._session
    const count = session.records.length
    const result = Engine.apply(session, command, sample)
    if (!result.changed) return result
    if (session.records.length !== count) this._index = Engine.history(session.records)
    const saved = this._persist()
    if (!saved && session.state.phase === 'LIVE') Engine.apply(session, { type: 'PAUSE', reason: 'storage' }, sample)
    if (session.state.phase !== 'LIVE' || !session.state.config.sound) {
      this._cues.stop()
      this._warned = null
      if (session.state.phase !== 'LIVE') this._signal = null
    }
    if (result.launch) this._onRelease(result.launch, saved)
    if (result.continued) {
      this._zeroAttempt = result.continued.id
      this._continuations.set(result.continued.slotId, { id: result.continued.id, until: sample.time + 2500,
        text: '上趟 ' + scoreText(result.finish.elapsedMs) + ' 已记' })
    }
    if (result.finish) this._vibrate()
    if (command.type === 'END') {
      this._signal = null
      this._prepareView()
      this._runTimers()
    }
    return result
  },

  _command(command) {
    if (!this._visible || !this._showSession || !this._session) return { changed: false }
    const result = this._commit(command, this._sample())
    this._updateScreen()
    this._armWake()
    return result
  },

  _runTimers() {
    const running = this._visible && this._showSession && this._session && !Engine.terminal(this._session.state)
    this._setAwake(!!(running && this._session.state.config.keepAwake))
    if (!running) {
      clearInterval(this._displayTimer)
      clearTimeout(this._wakeTimer)
      this._displayTimer = null
      return
    }
    if (!this._displayTimer) this._displayTimer = setInterval(() => {
      if (this._visible && this._showSession) this._refreshDisplay(this._sample())
    }, DISPLAY_MS)
    this._armWake()
  },

  _armWake() {
    clearTimeout(this._wakeTimer)
    if (!this._visible || !this._showSession || !this._session || Engine.terminal(this._session.state)) return
    const sample = this._clock.sample()
    let delay = WAKE_MS
    if (sample.fault) delay = 0
    else if (this._canLaunch()) {
      const state = this._session.state
      const plan = Engine.nextWake(state, sample.time)
      const warning = Engine.warningAt(state, sample.time)
      if (plan === null) return
      delay = Math.min(delay, Math.max(0, plan - sample.time))
      if (warning !== null && this._warned !== warning) {
        delay = Math.min(delay, Math.max(0, warning - Engine.LEAD_MS - sample.time))
      }
    } else return
    this._wakeTimer = setTimeout(() => {
      if (!this._visible || !this._showSession) return
      const time = this._sample()
      if (this._canLaunch()) {
        this._commit({ type: 'WAKE' }, time)
        const warning = Engine.warningAt(this._session.state, time.time)
        if (this._canLaunch() && warning !== null && this._warned !== warning && warning - time.time <= Engine.LEAD_MS) {
          this._warned = warning
          this._cues.play('warning')
        }
      }
      if (this._runCache.revision !== this._session.state.revision || time.time >= this._runCache.nextBoundary) {
        this._publish(time)
      }
      this._armWake()
    }, delay)
  },

  _refreshDisplay(sample) {
    if (!this._visible || !this._showSession || this.data.screen !== 'session') return
    const state = this._session.state
    const cache = this._runCache
    if (cache.revision !== state.revision || sample.time >= cache.nextBoundary || !this._rendered.lanes?.length) {
      this._publish(sample)
      return
    }
    const patch = displayPatch(state, cache, this._rendered, sample.time, this._runSettings())
    if (Object.keys(patch).length) this.setData(patch)
  },

  _runSettings() {
    return {
      names: this._auth?.status === 'allowed', canLaunch: this._canLaunch(), canResume: this._canResume(),
      canPause: this._foregroundApproved, canFinish: this._canFinish(), canSkip: this._canResume(),
      slotPanel: this._panel, signal: this._signal, continuations: this._continuations, zeroAttempt: this._zeroAttempt,
      hiddenPads: this._hiddenPads,
      recentLimit: this._runPane === 'recent' ? this._recentLimit : 1
    }
  },

  _publish(sample, extra = {}) {
    const screen = extra.screen || this.data.screen
    const visibleSession = this._visible && this._showSession && this._session
    const status = this._saveError || this._archiveError
    const data = {
      ...extra, lanes: [], recent: [], results: null, slotPanel: null, scorePanel: null,
      cue: {}, control: {}, runSettings: {}, sessionId: '', foreground: this._foreground,
      groupTime: '00:00.00', groupReady: true, runPane: '', moreScores: false,
      clockNote: '', alertLabel: '',
      notice: this._auth?.status === 'allowed' ? this._notice || '' : '',
      storageError: visibleSession && status ? (this._archiveError ? '快照已保存，归档失败。' :
        status === 'capacity' ? '保存失败，本机存储空间不足。' : '本机保存失败。') : '',
      saveText: visibleSession ? (this._saveError ? '保存失败' : this._archiveError ? '待归档' : '已保存') : ''
    }
    if (visibleSession) {
      const names = this._auth?.status === 'allowed'
      if (screen === 'session') {
        const time = sample || this._sample()
        data.runPane = this._runPane
        if (['clock', 'cold'].includes(this._session.state.reason)) data.clockNote = '时钟待复核，请核对在途趟次后继续排程。'
        const access = extra.accessNote ?? this.data.accessNote
        const alerts = [data.storageError && data.saveText, access && '授权待核验', data.clockNote && '时钟待复核',
          data.notice && !data.clockNote && '训练提醒', this._signal?.status === 'failed' && '发令音未确认'].filter(Boolean)
        data.alertLabel = alerts.length ? alerts[0] + (alerts.length > 1 ? ' +' + (alerts.length - 1) : '') : ''
        Object.assign(data, projectRun(this._session, this._index, time.time, this._runSettings(), this._runCache))
        this._zeroAttempt = ''
      } else if (screen === 'results') {
        const key = [this._session.state.revision, names, this._resultLane, this._resultSlot, this._resultLimit].join('|')
        if (this._resultView?.key !== key) {
          this._resultView = {
            key, data: projectResults(this._session, this._index, {
              names, resultLane: this._resultLane, resultSlot: this._resultSlot, resultLimit: this._resultLimit
            })
          }
        }
        data.results = this._resultView.data
      }
      if (this._score) {
        const record = this._score
        const slot = this._session.state.slots.find(item => item.id === record.slotId)
        data.scorePanel = {
          ...renderRecord(record, slot, names),
          ms: record.elapsedMs, correctable: this._canCorrect() && this._index.scores[0] === record
        }
      }
    }

    const patch = {}
    Object.keys(data).forEach(key => {
      const before = this._rendered[key]
      const after = data[key]
      if (before === after) return
      if (key === 'lanes' && after.length && before?.length === after.length) {
        after.forEach((lane, index) => {
          if (before[index] === lane) return
          const path = 'lanes[' + index + ']'
          for (const field of ['header', 'main', 'alternate', 'pads']) {
            if (different(before[index][field], lane[field])) patch[path + '.' + field] = lane[field]
          }
          if (before[index].people === lane.people) return
          if (before[index].people.length !== lane.people.length) {
            patch[path + '.people'] = lane.people
            return
          }
          lane.people.forEach((person, i) => {
            const oldPerson = before[index].people[i]
            const personPath = path + '.people[' + i + ']'
            Object.keys(person).forEach(field => {
              if (oldPerson[field] !== person[field]) patch[personPath + '.' + field] = person[field]
            })
          })
        })
      } else if (key === 'cue' && before?.phase && after.phase) {
        Object.keys(after).forEach(field => {
          if (different(before[field], after[field])) patch['cue.' + field] = after[field]
        })
      } else if (different(before, after)) patch[key] = after
      this._rendered[key] = after
    })
    if (Object.keys(patch).length) {
      const observe = screen === 'session' && !this._padObserver && typeof wx.createIntersectionObserver === 'function'
      const session = this._session
      const foreground = this._foreground
      this.setData(patch, observe ? () => this._watchPads(session, foreground) : undefined)
    }
  },

  _watchPads(session, foreground) {
    if (this._padObserver || !this._visible || !this._showSession || this.data.screen !== 'session' ||
      this._session !== session || this._foreground !== foreground) return
    try {
      const observer = wx.createIntersectionObserver(this, { observeAll: true, initialRatio: 1, thresholds: [0.001] })
      this._padObserver = observer
      this._hiddenPads = new Set()
      observer.relativeTo('.timer-run-scroll').observe('.timer-touch', entry => {
        if (this._padObserver !== observer || !entry.id) return
        if (entry.intersectionRatio >= 0.001) this._hiddenPads.delete(entry.id)
        else this._hiddenPads.add(entry.id)
      })
    } catch (err) {
      // Without geometry reports, all mounted in-flight clocks remain readable.
      this._disconnectPads()
    }
  },

  _disconnectPads() {
    const observer = this._padObserver
    this._padObserver = null
    this._hiddenPads = null
    if (observer) {
      try { observer.disconnect() } catch (err) { /* Detached callbacks check the observer identity. */ }
    }
  },

  _setAwake(value) {
    if (this._awake === value) return
    this._awake = value
    try {
      wx.setKeepScreenOn({ keepScreenOn: value, fail() {} })
    } catch (err) {
      // Keep-awake is independent of the training clock.
    }
  },

  _vibrate() {
    try {
      wx.vibrateShort({ type: 'light', fail() {} })
    } catch (err) {
      // Haptics are independent of the training clock.
    }
  },

  _onRelease(launch, saved) {
    const signal = { id: launch.id, at: launch.at, groups: {}, status: 'muted' }
    launch.attempts.forEach(attempt => {
      const slot = Engine.findActive(this._session.state, attempt.id)
      if (!signal.groups[slot.lane]) signal.groups[slot.lane] = []
      if (!signal.groups[slot.lane].includes(slot.id)) signal.groups[slot.lane].push(slot.id)
    })
    this._signal = signal
    this._vibrate()
    if (!this._session.state.config.sound) return
    signal.status = 'failed'
    if (saved) this._playStart(signal)
  },

  _playStart(signal) {
    signal.status = 'pending'
    this._cues.play('start', ok => {
      if (!this._visible || this._signal !== signal || signal.status === 'confirmed') return
      const sample = this._sample()
      if (this._signal !== signal) return
      signal.status = currentCue(signal, signal.id, sample.time) ? (ok ? 'playing' : 'failed') : 'expired'
      this._publish(sample)
    })
  },

  onReplayCue(event) {
    this._actOnCue(event.currentTarget.dataset.id, true)
  },

  onConfirmCue(event) {
    this._actOnCue(event.currentTarget.dataset.id, false)
  },

  _actOnCue(id, replay) {
    if (!this._canLaunch() || this._dialog) return
    const sample = this._sample()
    const signal = this._signal
    if (this._canLaunch() && currentCue(signal, id, sample.time)) {
      if (replay && signal.status === 'failed' && this._session.state.config.sound) this._playStart(signal)
      if (!replay && ['failed', 'muted'].includes(signal.status)) signal.status = 'confirmed'
    }
    this._publish(sample)
  },

  onRunPreference(event) {
    if (!this._canResume()) return
    const field = event.currentTarget.dataset.field
    if (this._command({ type: 'PREFERENCES', field, value: event.detail.value }).changed) this._runTimers()
  },

  onRunPane(event) {
    const pane = event.currentTarget.dataset.pane
    if (this.data.screen !== 'session' || !['', 'status', 'recent', 'manage'].includes(pane)) return
    this._cancelTouch()
    this._runPane = this._runPane === pane ? '' : pane
    this._recentLimit = 3
    this._publish()
  },

  onMoreScores() {
    if (this._runPane !== 'recent') return
    this._recentLimit += RESULT_PAGE
    this._publish()
  },

  onResultLane(event) {
    const lane = Number(event.currentTarget.dataset.lane)
    this._resultLane = lane === this._resultLane ? 0 : lane
    this._resultSlot = ''
    this._resultLimit = RESULT_PAGE
    this._publish()
  },

  onResultSlot(event) {
    const id = event.currentTarget.dataset.id
    this._resultSlot = id === this._resultSlot ? '' : id
    this._resultLimit = RESULT_PAGE
    this._publish()
  },

  onMoreResults() {
    this._resultLimit += RESULT_PAGE
    this._publish()
  },

  onOpenSlot(event) {
    this._cancelTouch()
    this._panel = event.currentTarget.dataset.id
    this._publish()
  },

  onPanelSlot(event) {
    const choice = this.data.slotPanel?.choices[Number(event.detail.value)]
    if (choice) {
      this._panel = choice.id
      this._publish()
    }
  },

  onClosePanel() {
    this._cancelTouch()
    this._panel = null
    this._score = null
    this._publish()
  },

  onScore(event) {
    const { id, revision } = event.currentTarget.dataset
    this._cancelTouch()
    this._score = this._session.records.find(record => record.id === id && record.revision === Number(revision) &&
      Number.isSafeInteger(record.elapsedMs))
    this._publish()
  },

  onCorrect() {
    if (!this._canCorrect() || !this._score) return
    const result = this._command({ type: 'CORRECT', attemptId: this._score.id, revision: this._score.revision })
    this.onClosePanel()
    this._toast(result.correction === 'UNDONE' ? '到边已撤销，继续原计时'
      : result.correction === 'VOID' ? '成绩已作废' : '成绩状态已变化')
  },

  onSkip() {
    const panel = this.data.slotPanel
    if (!panel || !panel.skip) return
    this._confirm('跳过本轮', panel.title + '将跳过第 ' + panel.nextRound + ' 趟。', () => {
      if (!this._canResume()) return
      const result = this._command({ type: 'SKIP', slotId: panel.id, round: panel.nextRound })
      this.onClosePanel()
      if (!result.changed) this._toast('该趟状态已变化')
    })
  },

  onPause() {
    if (!this._canFinish()) return
    this._cancelTouch()
    this._command({ type: 'PAUSE' })
  },

  onResume() {
    if (!this._canResume() || this._dialog) return
    this._cancelTouch()
    this._command({ type: 'RESUME' })
  },

  onTogglePause() {
    if (!this._showSession) return
    if (this._session.state.phase === 'LIVE') this.onPause()
    else this.onResume()
  },

  onRecall() {
    if (!this._canFinish() || this._auth?.status !== 'allowed') return
    this._confirm('紧急召回', '当前游进将记为中止。需要重游时请手动补发。', () => this._command({ type: 'RECALL' }))
  },

  onEnd() {
    if (!this._canFinish() || this._auth?.status !== 'allowed') return
    this._confirm('确认结组', '将保存并归档已记录成绩，在途趟次记为中止。', () => this._command({ type: 'END' }))
  },

  _confirm(title, content, callback) {
    this._cancelTouch()
    const foreground = this._foreground
    const session = this._session
    const store = this._store
    const dialog = {}
    this._dialog = dialog
    wx.showModal({
      title, content, confirmColor: '#1769bf',
      success: res => {
        if (this._dialog !== dialog) return
        this._dialog = null
        if (res.confirm && this._visible && this._foreground === foreground && this._store === store &&
          this._session === session && this._auth?.status === 'allowed') callback()
        else if (this._visible) this._publish()
      },
      fail: () => {
        if (this._dialog !== dialog) return
        this._dialog = null
        if (this._visible) this._publish()
      }
    })
  },

  onTouchGuard(event) {
    if (event.touches && event.touches.length > 1) this._cancelTouch()
  },

  _boundAction(data, now) {
    const state = this._session.state
    const number = Number(data.lane)
    if (data.sessionId !== state.id || Number(data.foreground) !== this._foreground || !Number.isInteger(number)) return null
    const lane = this._rendered.lanes[number - 1]
    if (!lane) return null
    let action
    if (data.source === 'main') action = lane.main
    else if (data.source === 'offer') action = lane.alternate
    else if (data.source === 'panel') action = this._rendered.slotPanel?.launch
    else if (data.source === 'card') {
      const slot = Engine.findActive(state, data.attemptId)
      if (!slot || slot.lane !== number) return null
      const person = lane.people[slot.position - 1]
      action = { kind: 'finish', lane: number, slotId: slot.id, key: person.key, attemptId: person.attemptId }
    }
    if (!action || action.disabled || !action.kind || action.lane !== number || action.kind !== data.kind ||
      action.key !== data.key || (action.slotId || '') !== (data.slotId || '') ||
      (action.attemptId || '') !== (data.attemptId || '') ||
      String(action.version ?? action.key) !== String(data.version)) return null
    if (action.kind === 'finish') {
      const target = Engine.findActive(state, action.attemptId)
      if (!target || target.id !== action.slotId || target.lane !== number ||
        (data.source === 'main' && Engine.finishTarget(state, number) !== target)) return null
    } else {
      if (!this._canLaunch()) return null
      if (action.kind === 'arm') {
        if (!Engine.canArm(state, number)) return null
      } else {
        const target = data.source === 'panel' ? action.slotId : undefined
        if (Engine.launchOffer(state, now, { lane: number, kind: action.kind, target })?.key !== action.key) return null
      }
    }
    return action
  },

  onStopStart(event) {
    if (event.touches?.length !== 1) return this._cancelTouch()
    if (!this._canFinish() || this._gesture) return
    const point = touchPoint(event.touches[0])
    const sample = this._sample()
    this._refreshDisplay(sample)
    const data = event.currentTarget.dataset
    const action = this._boundAction(data, sample.time)
    if (!point || !action) return
    this._gesture = { ...action, source: data.source, point, sample, session: this._session,
      foreground: this._foreground, canLaunch: this._canLaunch(),
      laneRevision: this._session.state.lanes[action.lane - 1].launchRevision }
  },

  onStopMove(event) {
    if (this._gesture && (!event.touches || event.touches.length !== 1 ||
      !sameTouch(this._gesture.point, touchPoint(event.touches[0])))) this._cancelTouch()
  },

  onStopEnd(event) {
    const gesture = this._gesture
    this._cancelTouch()
    if (!gesture || !this._canFinish() || gesture.foreground !== this._foreground || gesture.session !== this._session ||
      (event.touches && event.touches.length) || event.changedTouches?.length !== 1 ||
      !sameTouch(gesture.point, touchPoint(event.changedTouches[0]))) return
    const sample = this._sample()
    this._refreshDisplay(sample)
    const data = event.currentTarget.dataset
    const action = this._boundAction(data, sample.time)
    if (!action || gesture.source !== data.source || gesture.kind !== action.kind || gesture.lane !== action.lane ||
      gesture.slotId !== action.slotId || gesture.key !== action.key || gesture.version !== action.version ||
      gesture.attemptId !== action.attemptId) return
    if (action.kind === 'finish') {
      this._recentStops.forEach((time, key) => {
        if (sample.time - time >= DUPLICATE_STOP_MS) this._recentStops.delete(key)
      })
      if (this._recentStops.has(action.attemptId)) return
      const result = this._commit({ type: 'FINISH', attemptId: action.attemptId, sample: gesture.sample,
        canContinue: gesture.canLaunch && this._canLaunch(), laneRevision: gesture.laneRevision }, sample)
      if (result.finish) this._recentStops.set(action.attemptId, sample.time)
    } else {
      const target = gesture.source === 'panel' ? action.slotId : undefined
      const result = this._commit({ type: action.kind === 'arm' ? 'ARM' : 'LAUNCH',
        kind: action.kind, key: action.key, lane: action.lane, target }, sample)
      if (result.launch && gesture.source === 'panel') this._panel = null
    }
    this._publish(sample)
    this._armWake()
  },

  _cancelTouch() {
    this._gesture = null
  },

  onArchives() {
    if (this._auth?.status !== 'allowed' || !this._store) return
    try {
      const archives = this._store.listArchives().map(item => ({ ...item, date: localDate(item.date) }))
      this.setData({ archiveOpen: true, archives, archiveError: '' })
    } catch (err) {
      this.setData({ archiveOpen: true, archives: [], archiveError: '本机归档读取失败。' })
    }
  },

  onCloseArchives() {
    if (this.data.archiveOpen || this.data.archives.length) this.setData({ archiveOpen: false, archives: [], archiveError: '' })
  },

  onRemoveArchive(event) {
    const id = event.currentTarget.dataset.id
    if (this._auth?.status !== 'allowed' || !this._store) return
    this._confirm('删除这组本机归档', '确认后将永久移除这组本机记录。', () => {
      try {
        if (!this._store.removeArchive(id)) this._toast('这组记录正在用于恢复')
        this.onArchives()
      } catch (err) {
        this.setData({ archiveError: '清理未完成，请重试。' })
      }
    })
  },

  _toast(title) {
    wx.showToast({ title, icon: 'none' })
  }
}

module.exports = pacePage
