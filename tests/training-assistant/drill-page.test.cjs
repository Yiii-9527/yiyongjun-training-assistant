const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const Config = require('../../miniprogram/training-assistant/core/drill-config')
const { formatDurationMs, formatPeriodShort } = require('../../miniprogram/training-assistant/core/send-off')
const { diffViewModel, packRowMeta, formatLiveOvertimeMs, formatScheduleLagText } = require('../../miniprogram/training-assistant/pages/drill/view-model')
const { exportDrillReport } = require('../../miniprogram/training-assistant/pages/drill/export')
const {
  issueModeHandoff,
  consumeModeHandoff,
  consumeModeHandoffWithSession,
  claimAssistantAuthSession,
  clearModeHandoff,
  setAssistantAuthSession,
  getAssistantAuthSession,
  clearAssistantAuthSession,
  AUTH_SESSION_TTL_MS,
  MAX_AUTH_TTL_MS,
  AUTH_HIDE_TTL_MS,
  DEFAULT_TTL_MS
} = require('../../miniprogram/training-assistant/adapters/mode-handoff')
const drillPageDef = require('../../miniprogram/training-assistant/pages/drill/drill')
const sessionPageDef = require('../../miniprogram/training-assistant/pages/session/test-timer')

const WALL = Date.UTC(2026, 11, 20, 14, 0, 0)
const OWNER = { account: 'coach-A', scope: 'club-A' }
const flush = () => new Promise(r => setImmediate(r))

function createMockWx({ owner = OWNER, role = 'coach', currentMode = 'club', clubStatus = 'active', teamIds = ['t-1', 't-2'], roster = [] } = {}) {
  const memory = new Map()
  const navs = []
  const toasts = []
  const calls = []
  const awakeLog = []
  const wx = {
    memory, navs, toasts, calls, awakeLog,
    env: { USER_DATA_PATH: 'wxfile://usr' },
    getWindowInfo: () => ({ windowWidth: 375, windowHeight: 667, statusBarHeight: 20 }),
    getMenuButtonBoundingClientRect: () => ({ top: 24, height: 32, bottom: 56, left: 280 }),
    setKeepScreenOn({ keepScreenOn }) { awakeLog.push(keepScreenOn) },
    vibrateShort() {},
    showToast({ title }) { toasts.push(title) },
    navigateTo(opts) { navs.push(opts); opts.success?.() },
    navigateBack(opts) { navs.push({ back: true }); opts?.success?.() },
    redirectTo(opts) { navs.push({ redirect: opts.url }) },
    setClipboardData({ data, success }) { wx.clipboard = data; success?.() },
    shareFileMessage({ fileName, success }) { wx.sharedFileName = fileName; success?.() },
    onNetworkStatusChange() {},
    offNetworkStatusChange() {},
    onAudioInterruptionBegin() {},
    offAudioInterruptionBegin() {},
    onAudioInterruptionEnd() {},
    offAudioInterruptionEnd() {},
    getStorageSync(k) { return memory.get(k) ?? '' },
    getStorageInfoSync() { return { keys: Array.from(memory.keys()) } },
    setStorageSync(k, v) { memory.set(k, v) },
    removeStorageSync(k) { memory.delete(k) },
    getFileSystemManager() {
      return {
        readdir({ success }) { success({ files: [] }) },
        writeFile({ filePath, data, success }) { memory.set('file:' + filePath, data); success() },
        unlink({ filePath }) { memory.delete('file:' + filePath) },
        readFile({ success }) { success({ data: new ArrayBuffer(8) }) }
      }
    },
    createInnerAudioContext() {
      return { onPlay() {}, onEnded() {}, onError() {}, offPlay() {}, offEnded() {}, offError() {}, play() {}, stop() {}, destroy() {} }
    },
    createWebAudioContext() {
      return {
        state: 'running',
        destination: {},
        decodeAudioData(_d, ok) { ok({ sampleRate: 16000, getChannelData: () => new Float32Array(57912).fill(0.1) }) },
        createBuffer(_c, len, rate) { return { length: len, sampleRate: rate, getChannelData: () => new Float32Array(len) } },
        createBufferSource() { return { connect() {}, disconnect() {}, start() {}, stop() {} } },
        close() {}
      }
    },
    cloud: {
      callFunction({ name, data, success }) {
        calls.push({ name, data })
        const ctx = { currentClubId: owner.scope, role, status: 'active', teamIds }
        const teams = teamIds.map(id => ({ _id: id, clubId: owner.scope, teamName: '队伍 ' + id, status: 'active' }))
        let result
        if (name === 'getUserContext') {
          result = {
            ok: true,
            currentMode,
            user: { _id: owner.account, currentClubId: owner.scope, status: 'active' },
            club: { _id: owner.scope, status: clubStatus },
            member: { clubId: owner.scope, status: 'active', role, teamIds },
            context: ctx
          }
        } else if (name === 'listTeams') {
          result = { ok: true, teams }
        } else if (name === 'listSwimmers') {
          result = {
            ok: true,
            swimmers: roster.filter(r => r.teamId === data.teamId).map(r => ({ ...r, clubId: owner.scope })),
            hasMore: false,
            nextCursor: '',
            context: { ...ctx, currentTeamId: data.teamId }
          }
        } else if (name === 'getSwimmerDetail') {
          const found = roster.find(r => r._id === data.swimmerId)
          result = found
            ? { ok: true, swimmer: { ...found, clubId: owner.scope }, team: teams.find(t => t._id === found.teamId), context: ctx }
            : { ok: false, error: { code: 'NOT_FOUND' } }
        } else {
          throw new Error('Unexpected cloud call: ' + name)
        }
        Promise.resolve({ result }).then(success)
      }
    }
  }
  let showModalHandler = opts => opts?.success?.({ confirm: false })
  Object.defineProperty(wx, 'showModal', {
    configurable: true,
    enumerable: true,
    get() {
      return opts => {
        if (typeof opts?.confirmText === 'string' && opts.confirmText.length > 4) {
          throw new Error(`wx.showModal confirmText exceeds 4 chars: "${opts.confirmText}" (${opts.confirmText.length})`)
        }
        if (typeof opts?.cancelText === 'string' && opts.cancelText.length > 4) {
          throw new Error(`wx.showModal cancelText exceeds 4 chars: "${opts.cancelText}" (${opts.cancelText.length})`)
        }
        return showModalHandler(opts)
      }
    },
    set(fn) {
      showModalHandler = fn
    }
  })
  return wx
}

function makePage(def) {
  const patches = []
  const instance = {
    ...def,
    data: structuredClone(def.data),
    setData(patch) {
      patches.push(patch)
      for (const [k, v] of Object.entries(patch)) {
        const parts = k.replace(/\[(\d+)\]/g, '.$1').split('.')
        let cur = this.data
        for (let i = 0; i < parts.length - 1; i++) {
          const p = parts[i]
          if (cur[p] === undefined || cur[p] === null) cur[p] = /^\d+$/.test(parts[i + 1]) ? [] : {}
          cur = cur[p]
        }
        cur[parts[parts.length - 1]] = v
      }
    },
    _patches: patches
  }
  return instance
}

function snapshotDescriptor(target, prop) {
  return { target, prop, desc: Object.getOwnPropertyDescriptor(target, prop) }
}

function restoreDescriptor(snap) {
  if (snap.desc) Object.defineProperty(snap.target, snap.prop, snap.desc)
  else delete snap.target[snap.prop]
}

const mountCleanupStacks = new WeakMap()

function mountDrill(t, options = {}, wxOpts = {}) {
  const perfSnap = snapshotDescriptor(globalThis, 'performance')
  const wxSnap = snapshotDescriptor(global, 'wx')
  let page = null
  let stack = mountCleanupStacks.get(t)
  if (!stack) {
    stack = []
    mountCleanupStacks.set(t, stack)
    t.after(() => {
      let firstErr = null
      while (stack.length > 0) {
        const frame = stack.pop()
        try {
          frame.unload()
        } catch (err) {
          if (!firstErr) firstErr = err
        } finally {
          restoreDescriptor(frame.perfSnap)
          restoreDescriptor(frame.wxSnap)
        }
      }
      if (firstErr) throw firstErr
    })
  }
  const frame = { unload: () => page?.onUnload?.(), perfSnap, wxSnap }
  stack.push(frame)

  const wx = createMockWx(wxOpts)
  let nowMono = 0
  Object.defineProperty(globalThis, 'performance', { configurable: true, value: { timeOrigin: WALL, now: () => nowMono } })
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: WALL })
  global.wx = wx
  page = makePage(drillPageDef)
  page.onLoad(options)
  return {
    wx, page,
    advance(ms) {
      nowMono += ms
      t.mock.timers.tick(ms)
    }
  }
}

test('new drill runtime files contain zero callSaveResult, predictPB, session-store, or tests/ references', () => {
  const root = path.join(__dirname, '../../miniprogram/training-assistant')
  const files = [
    'core/drill-config.js', 'core/send-off.js', 'core/drill-records.js', 'core/drill-engine.js',
    'adapters/mode-handoff.js',
    'audio/drill-cues.js', 'storage/drill-store.js',
    'pages/drill/view-model.js', 'pages/drill/export.js', 'pages/drill/drill.js'
  ]
  for (const rel of files) {
    const src = fs.readFileSync(path.join(root, rel), 'utf8')
    assert.doesNotMatch(src, /callSaveResult/, rel)
    assert.doesNotMatch(src, /predictPB/, rel)
    assert.doesNotMatch(src, /session-store/, rel)
    assert.doesNotMatch(src, /frozen-[\w-]+\.cjs/, rel)
    assert.doesNotMatch(src, /['"]\.\.\/.*tests\//, rel)
    assert.doesNotMatch(src, /clearStorageSync/, rel)
  }
  const handoffSrc = fs.readFileSync(path.join(root, 'adapters/mode-handoff.js'), 'utf8')
  assert.doesNotMatch(handoffSrc, /Storage/, 'mode-handoff must never use Storage')
  assert.doesNotMatch(handoffSrc, /getApp|globalData/, 'mode-handoff must never use globalData')
})

test('page intercepts personal, guest, parent, swimmer, disabled club, and ?mode=interval', async t => {
  const cases = [
    { name: 'personal', wxOpts: { currentMode: 'personal', role: 'coach' }, opt: { mode: 'send-off' } },
    { name: 'guest', wxOpts: { role: 'guest' }, opt: { mode: 'send-off' } },
    { name: 'parent', wxOpts: { role: 'parent' }, opt: { mode: 'send-off' } },
    { name: 'swimmer', wxOpts: { role: 'swimmer' }, opt: { mode: 'send-off' } },
    { name: 'disabled-club', wxOpts: { clubStatus: 'disabled', role: 'coach' }, opt: { mode: 'send-off' } },
    { name: 'interval-mode', wxOpts: { role: 'coach' }, opt: { mode: 'interval' } }
  ]
  for (const c of cases) {
    const env = mountDrill(t, c.opt, c.wxOpts)
    env.page.onShow()
    await flush()
    if (c.name === 'interval-mode') {
      assert.equal(env.page.data.modeBlocked, true, c.name)
      assert.match(env.page.data.modeBlockedNote, /v2\.0\.17/)
    } else {
      assert.equal(env.page.data.access, 'denied', c.name)
    }
    assert.equal(env.page.data.idleConfig, null, c.name)
    env.page.onUnload()
    t.mock.timers.reset()
  }
})

test('full page flow: 0ms consecutive touches, elapsed/remaining toggle, no danger buttons in RUNNING, onHide auto-pause, two-step finish', async t => {
  const env = mountDrill(t, { mode: 'send-off' }, { role: 'coach' })
  env.page.onShow()
  await flush()
  assert.equal(env.page.data.phase, 'IDLE')
  env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
  env.page.onStartDrill()
  assert.equal(env.page.data.phase, 'RUNNING')
  assert.equal(env.page.data.dock.visible, true)

  // Toggle clock display without resetting.
  env.advance(10000)
  assert.equal(env.page.data.clockPanel.mode, 'elapsed')
  env.page.onToggleClockDisplay()
  assert.equal(env.page.data.clockPanel.mode, 'remaining')

  // Two consecutive touches at the EXACT same millisecond (zero 300ms debounce).
  const touch1Start = { touches: [{ identifier: 1, clientX: 100, clientY: 500 }] }
  const touch1End = { touches: [], changedTouches: [{ identifier: 1, clientX: 101, clientY: 500 }] }
  env.page.onPrimaryTouchStart(touch1Start)
  env.page.onPrimaryTouchEnd(touch1End)

  const touch2Start = { touches: [{ identifier: 2, clientX: 100, clientY: 500 }] }
  const touch2End = { touches: [], changedTouches: [{ identifier: 2, clientX: 100, clientY: 500 }] }
  env.page.onPrimaryTouchStart(touch2Start)
  env.page.onPrimaryTouchEnd(touch2End)
  assert.equal(env.page._session.records.length, 2)

  // Multi-finger / swipe cancelled.
  const swipeStart = { touches: [{ identifier: 3, clientX: 10, clientY: 10 }] }
  const swipeMove = { touches: [{ identifier: 3, clientX: 50, clientY: 10 }] }
  const swipeEnd = { touches: [], changedTouches: [{ identifier: 3, clientX: 50, clientY: 10 }] }
  env.page.onPrimaryTouchStart(swipeStart)
  env.page.onPrimaryTouchMove(swipeMove)
  env.page.onPrimaryTouchEnd(swipeEnd)
  assert.equal(env.page._session.records.length, 2)

  // onHide freezes active session & releases keepScreenOn.
  env.page.onHide()
  assert.equal(env.page.data.phase, 'PAUSED')
  assert.equal(env.wx.awakeLog.at(-1), false)
  assert.match(env.page.data.pausePanel.autoPauseBanner, /已于 \d{2}:\d{2} 自动暂停/)

  // onShow keeps PAUSED with banner (never auto-resumes).
  env.page.onShow()
  await flush()
  assert.equal(env.page.data.phase, 'PAUSED')

  // Two-step finish confirmation in PAUSED.
  env.page.onRequestFinish()
  assert.equal(env.page.data.pausePanel.confirmFinishOpen, true)
  env.page.onConfirmFinish()
  assert.equal(env.page.data.phase, 'FINISHED')
  assert.equal(env.page.data.settlement.visible, true)
  assert.equal(env.wx.calls.some(c => c.name === 'saveResult'), false)

  // Export WXML safety check: zero reset/finish buttons in RUNNING phase.
  const wxml = fs.readFileSync(path.join(__dirname, '../../miniprogram/training-assistant/pages/drill/drill.wxml'), 'utf8')
  assert.equal(wxml.includes('bindtap="onReset"'), false)
  const dockStart = wxml.indexOf('wx:if="{{dock.visible}}"')
  const finishStart = wxml.indexOf("access === 'allowed' && !modeBlocked && phase === 'FINISHED' && settlement.visible")
  assert.notEqual(dockStart, -1, 'dock block marker must exist in drill.wxml')
  assert.notEqual(finishStart, -1, 'settlement block marker must exist in drill.wxml')
  assert.ok(finishStart > dockStart, 'settlement block must follow running dock block')
  const dockBlock = wxml.slice(dockStart, finishStart)
  assert.equal(dockBlock.includes('onConfirmFinish'), false)
  assert.equal(dockBlock.includes('onRequestFinish'), false)
})

test('ViewModel diffViewModel generates minimal path-level patches on real 4 lanes x 10 swimmers x 3 sets VM', () => {
  let cfg = Config.createDefaultConfig()
  cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 10, staggerMs: 5000 })
  cfg = Config.setLaneCount(cfg, 4, 1)
  cfg = Config.addSet(cfg, 0)
  cfg = Config.addSet(cfg, 0)
  cfg.countdownSec = 0
  const s = Engine.createDrillSession({ id: 'vm-diff-real', owner: OWNER, config: cfg, wallNow: WALL })
  Engine.advanceClock(s, { time: 0, wall: WALL })
  Engine.advanceClock(s, { time: 5000, wall: WALL + 5000 })
  const prev = buildDrillViewModel({ session: s, config: cfg, auth: { status: 'allowed' }, activeMs: 5000, maySeeName: () => false })
  const next = buildDrillViewModel({ session: s, config: cfg, auth: { status: 'allowed' }, activeMs: 5050, maySeeName: () => false })
  const patch = diffViewModel(prev, next)
  assert.equal(patch['clockPanel.mainText'], '00:05.05')
  assert.equal(Object.prototype.hasOwnProperty.call(patch, 'focusLane.rows'), false)
  assert.equal(Object.prototype.hasOwnProperty.call(patch, 'laneCards'), false)
  const patchBytes = Buffer.byteLength(JSON.stringify(patch), 'utf8')
  assert.ok(patchBytes < 1024, `expected compact UTF-8 patch, got ${patchBytes} bytes`)
})

test('session page onOpenDrill works even with kickPending and locks double-tap', () => {
  const navs = []
  const wxSnap = snapshotDescriptor(global, 'wx')
  global.wx = {
    navigateTo(opts) { navs.push(opts) },
    showToast() {}
  }
  try {
    const page = makePage(sessionPageDef)
    page._visible = true
    page._unloading = false
    page._leaving = null
    page._submitRun = null
    page._exportRun = null
    page._epoch = 3
    page._auth = { status: 'allowed', account: 'a', scope: 'c', role: 'coach', teamScope: ['t1'], teams: [{ id: 't1', name: 'T1' }] }
    page._owner = { account: 'a', scope: 'c' }
    page._kickPending = true // Must NOT be blocked by _canTime().
    page.onOpenDrill()
    page.onOpenDrill() // Double-tap locked in same epoch.
    assert.equal(navs.length, 1)
    assert.equal(navs[0].url, '/training-assistant/pages/drill/drill?mode=send-off')
    navs[0].fail()
    page.onOpenDrill() // Unlocked after fail.
    assert.equal(navs.length, 2)
  } finally {
    try { clearModeHandoff() } finally { restoreDescriptor(wxSnap) }
  }

  // Session WXML entry button check.
  const sessionWxml = fs.readFileSync(path.join(__dirname, '../../miniprogram/training-assistant/pages/session/session.wxml'), 'utf8')
  assert.match(sessionWxml, /bindtap="onOpenDrill">包干模式<\/button>/)
})

// --- v2.0.16 P0 / P1 / P2 / UI Full Regression Suite ---

const { buildDrillViewModel, resolvePersonDisplay } = require('../../miniprogram/training-assistant/pages/drill/view-model')
const Engine = require('../../miniprogram/training-assistant/core/drill-engine')

test('P0-01 page-level: held touch 150ms across 3 discrete 50ms ticks + focus lane switch still records exact touchstart sampleMs', async t => {
  const env = mountDrill(t, { mode: 'send-off' }, { role: 'coach' })
  env.page.onShow()
  await flush()
  env.page.onAddLane()
  env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
  env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'touchScope', value: 'focus_lane' } } })
  env.page.onStartDrill()
  env.advance(10000)

  const pressMs = env.page._activeMs
  const observedSamples = []
  const origAdvance = Engine.advanceClock
  Engine.advanceClock = (session, sample, opts) => {
    observedSamples.push(sample.time)
    return origAdvance(session, sample, opts)
  }
  try {
    env.page.onPrimaryTouchStart({ touches: [{ identifier: 7, clientX: 120, clientY: 500 }] })
    // Discrete 50ms stepping across 3 independent ticks AND switch focus lane to lane 2!
    env.advance(50)
    env.advance(50)
    env.page.onSelectFocusLane({ currentTarget: { dataset: { lane: 2 } } })
    env.advance(50)
    env.page.onPrimaryTouchEnd({ touches: [], changedTouches: [{ identifier: 7, clientX: 120, clientY: 500 }] })
  } finally {
    Engine.advanceClock = origAdvance
  }

  assert.ok(observedSamples.includes(pressMs + 50), 'tick at +50ms must execute')
  assert.ok(observedSamples.includes(pressMs + 100), 'tick at +100ms must execute')
  assert.ok(observedSamples.includes(pressMs + 150), 'tick at +150ms must execute')
  assert.equal(new Set([pressMs + 50, pressMs + 100, pressMs + 150].filter(v => observedSamples.includes(v))).size, 3)

  assert.equal(env.page._session.records.length, 1)
  const rec = env.page._session.records[0]
  assert.equal(rec.laneNo, 1, 'must commit locked lane 1 target even after focus switched to lane 2')
  assert.equal(rec.sampleMs, pressMs, 'sampleMs must equal touchstart moment')
  assert.equal(env.page._session.state.activeMs >= pressMs + 150, true)
})

test('P0-03 page-level: archive failure blocks onReturnToSetup clearing _session; preferences save NEVER clears sessionStorageError', async t => {
  const env = mountDrill(t, { mode: 'send-off' }, { role: 'coach' })
  env.page.onShow()
  await flush()
  env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
  env.page.onStartDrill()
  env.advance(5000)
  env.page.onPrimaryTouchStart({ touches: [{ identifier: 1, clientX: 100, clientY: 500 }] })
  env.page.onPrimaryTouchEnd({ touches: [], changedTouches: [{ identifier: 1, clientX: 100, clientY: 500 }] })
  env.page.onPause()
  env.page.onRequestFinish()

  // Simulate quota exceeded on archive write!
  const origSet = env.wx.setStorageSync
  const archPrefix = env.page._store.prefix + 'archive:'
  env.wx.setStorageSync = (k, v) => {
    if (k.startsWith(archPrefix)) throw new Error('storage quota exceeded')
    return origSet(k, v)
  }
  env.page.onConfirmFinish()
  assert.equal(env.page.data.phase, 'FINISHED')
  assert.equal(env.page.data.unsavedBanner, true)
  assert.match(env.page.data.storageError, /存储空间不足|未确认/)

  // Calling _savePreferences() successfully MUST NOT wipe sessionStorageError!
  env.page._savePreferences()
  assert.ok(env.page._sessionStorageError.length > 0)

  // Attempting to return to setup MUST stay on settlement page and keep _session intact!
  env.page.onReturnToSetup()
  assert.ok(env.page._session !== null)
  assert.equal(env.page.data.phase, 'FINISHED')

  // CSV export stays enabled during unsaved state!
  await env.page.onShareCsv()
  assert.ok(env.wx.sharedFileName && env.wx.sharedFileName.endsWith('.csv'))

  // Once storage recovers, onRetrySave confirms archive and onReturnToSetup succeeds cleanly.
  env.wx.setStorageSync = origSet
  env.page.onRetrySave()
  assert.equal(env.page.data.unsavedBanner, false)
  env.page.onReturnToSetup()
  assert.equal(env.page._session, null)
  assert.equal(env.page.data.phase, 'IDLE')
})

test('P0-05 page-level: onHide redacts ALL names/scores/matrices/roster state; club switch isolates scope; WXML guards all bodies', async t => {
  const roster = [{ _id: 'sw-1', name: '张绝密', teamId: 't-1', status: 'active' }]
  const env = mountDrill(t, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'], roster })
  env.page.onShow()
  await flush()
  await env.page.onOpenRoster({ currentTarget: { dataset: { slot: 1 } } })
  await env.page.onChooseSwimmerForSlot({ currentTarget: { dataset: { id: 'sw-1' } } })
  env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
  env.page.onStartDrill()
  env.advance(10000)
  env.page.onPrimaryTouchStart({ touches: [{ identifier: 1, clientX: 100, clientY: 500 }] })
  env.page.onPrimaryTouchEnd({ touches: [], changedTouches: [{ identifier: 1, clientX: 100, clientY: 500 }] })
  assert.ok(JSON.stringify(env.page.data).includes('张绝密'))

  // Hide page -> ALL names, scores, matrices, roster arrays MUST be cleared immediately!
  env.page.onHide()
  const hiddenDump = JSON.stringify(env.page.data)
  assert.equal(hiddenDump.includes('张绝密'), false)
  assert.equal(env.page.data.focusLane.rows.length, 0)
  assert.equal(env.page.data.settlement.matrices.length, 0)
  assert.equal(env.page.data.teamOptions.length, 0)
  assert.equal(env.page.data.rosterTeamId, '')
  assert.equal(env.page.data.rosterQuery, '')
  assert.equal(env.page._rosterRows.length, 0)

  // Switch clubId on return -> previous club session MUST be detached!
  const origCall = env.wx.cloud.callFunction
  env.wx.cloud.callFunction = ({ name, success }) => {
    let result
    if (name === 'getUserContext') {
      result = {
        ok: true,
        currentMode: 'club',
        user: { _id: OWNER.account, currentClubId: 'club-B', status: 'active' },
        club: { _id: 'club-B', status: 'active' },
        member: { clubId: 'club-B', status: 'active', role: 'coach', teamIds: ['t-B'] },
        context: { currentClubId: 'club-B', role: 'coach', status: 'active', teamIds: ['t-B'] }
      }
    } else if (name === 'listTeams') {
      result = { ok: true, teams: [{ _id: 't-B', clubId: 'club-B', teamName: 'B队', status: 'active' }] }
    }
    Promise.resolve({ result }).then(success)
  }
  env.page.onShow()
  await flush()
  env.wx.cloud.callFunction = origCall
  assert.equal(env.page._session, null)
  assert.equal(JSON.stringify(env.page.data).includes('张绝密'), false)

  // Verify WXML hard guards on IDLE, RUNNING/PAUSED, and FINISHED containers.
  const wxml = fs.readFileSync(path.join(__dirname, '../../miniprogram/training-assistant/pages/drill/drill.wxml'), 'utf8')
  assert.ok(wxml.includes("access === 'allowed' && !modeBlocked && phase === 'IDLE'"))
  assert.ok(wxml.includes("access === 'allowed' && !modeBlocked && (phase === 'PREPARING'"))
  assert.ok(wxml.includes("access === 'allowed' && !modeBlocked && phase === 'FINISHED'"))
})

test('P1-02: PREPARING hides manual next set; RESTING advances directly; RUNNING requires showModal confirm', async t => {
  const env = mountDrill(t, { mode: 'send-off' }, { role: 'coach' })
  let modalCalls = 0
  let modalConfirm = false
  env.wx.showModal = opts => {
    modalCalls++
    opts.success?.({ confirm: modalConfirm })
  }
  env.page.onShow()
  await flush()
  env.page.onAddSet()
  env.page.onSetRest({ currentTarget: { dataset: { value: 30000 } } })
  env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 3 } } })
  env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'setSyncMode', value: 'independent' } } })
  env.page.onAddLane()
  env.page.onStartDrill()

  // PREPARING -> strictly hidden and blocked.
  assert.equal(env.page.data.phase, 'PREPARING')
  assert.equal(env.page.data.dock.showManualNextSet, false)
  env.page.onManualNextSet()
  assert.equal(env.page._session.state.lanes[0].setIndex, 0)

  // Enter RUNNING -> requires confirmation modal.
  env.advance(3000)
  assert.equal(env.page.data.phase, 'RUNNING')
  assert.equal(env.page.data.dock.showManualNextSet, true)
  assert.equal(env.page.data.dock.manualNextNeedsConfirm, true)
  env.page.onManualNextSet()
  assert.equal(modalCalls, 1)
  assert.equal(env.page._session.state.lanes[0].setIndex, 0)
  // Confirm advances ONLY focus lane (lane 1) in independent mode!
  modalConfirm = true
  env.page.onManualNextSet()
  assert.equal(env.page._session.state.lanes[0].setIndex, 1)
  assert.equal(env.page._session.state.lanes[1].setIndex, 0)
  // Switch to lane 2 (still set 0) and let it enter RESTING -> advances directly with NO modal!
  env.page.onSelectFocusLane({ currentTarget: { dataset: { lane: 2 } } })
  env.page._session.state.lanes[1].lanePhase = 'RESTING'
  env.page.onManualNextSet()
  assert.equal(modalCalls, 2) // unchanged
  assert.equal(env.page._session.state.lanes[1].setIndex, 1)
})

test('P1-04: concurrent roster team switches never deadlock rosterBusy', async t => {
  const env = mountDrill(t, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1', 't-2'] })
  const resolvers = []
  const origCall = env.wx.cloud.callFunction
  env.wx.cloud.callFunction = opts => {
    if (opts.name === 'listSwimmers') {
      return new Promise(resolve => resolvers.push({ opts, resolve }))
    }
    return origCall(opts)
  }
  env.page.onShow()
  await flush()
  const p1 = env.page.onOpenRoster({ currentTarget: { dataset: { slot: 1 } } })
  await flush()
  assert.equal(env.page.data.rosterBusy, true)
  // Switch team while first request is still pending!
  const p2 = env.page.onRosterTeam({ detail: { value: 1 } })
  await flush()
  // Resolve the SECOND request first.
  const req2 = resolvers.find(r => r.opts.data.teamId === 't-2')
  req2.opts.success({
    result: {
      ok: true,
      swimmers: [{ _id: 'sw-b', name: '乙队员', clubId: OWNER.scope, teamId: 't-2' }],
      hasMore: false,
      nextCursor: '',
      context: { currentClubId: OWNER.scope, role: 'coach', status: 'active', teamIds: ['t-1', 't-2'], currentTeamId: 't-2' }
    }
  })
  await p2
  assert.equal(env.page.data.rosterBusy, false)
  // Resolving stale first request must NOT re-lock or overwrite rows.
  const req1 = resolvers.find(r => r.opts.data.teamId === 't-1')
  req1.opts.success({
    result: {
      ok: true,
      swimmers: [{ _id: 'sw-a', name: '甲队员', clubId: OWNER.scope, teamId: 't-1' }],
      hasMore: false,
      nextCursor: '',
      context: { currentClubId: OWNER.scope, role: 'coach', status: 'active', teamIds: ['t-1', 't-2'], currentTeamId: 't-1' }
    }
  })
  await p1
  assert.equal(env.page.data.rosterBusy, false)
  assert.equal(env.page.data.rosterRows[0].name, '乙队员')
})

test('P1-05: onHide during in-flight CSV export resets exporting back to false immediately', async t => {
  const env = mountDrill(t, { mode: 'send-off' }, { role: 'coach' })
  env.page.onShow()
  await flush()
  env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
  env.page.onStartDrill()
  env.page.onPause()
  env.page.onRequestFinish()
  env.page.onConfirmFinish()

  let finishShare
  env.wx.shareFileMessage = opts => { finishShare = () => opts.success?.() }
  const expPromise = env.page.onShareCsv()
  await flush()
  assert.equal(env.page.data.exporting, true)
  env.page.onHide()
  assert.equal(env.page.data.exporting, false)
  finishShare?.()
  await expPromise
  env.page.onShow()
  await flush()
  assert.equal(env.page.data.exporting, false)
})

test('P1-07 & P1-09: onHide releases WebAudio, switching focus stops announce even under all-lane policy, and pure single-swimmer 12s checkpoint persists', async t => {
  const env = mountDrill(t, { mode: 'send-off' }, { role: 'coach' })
  let webCloses = 0
  const origWeb = env.wx.createWebAudioContext
  env.wx.createWebAudioContext = () => {
    const ctx = origWeb()
    ctx.close = () => { webCloses++ }
    return ctx
  }
  let announceStops = 0
  env.page.onShow()
  await flush()
  const origStopAnnounce = env.page._drillCues.stopAnnounce
  env.page._drillCues.stopAnnounce = () => { announceStops++; return origStopAnnounce() }

  // Pure single-lane, 1-swimmer, 120s period, zero-touch, zero-state-change 12s checkpoint verification.
  env.page.onChangeSwimmerCount({ currentTarget: { dataset: { delta: -3 } } })
  env.page.onSetPeriod({ currentTarget: { dataset: { value: 120000 } } })
  env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
  env.page.onStartDrill()
  const startRev = env.page._session.state.revision
  // Step clock in 100ms increments up to 12200ms so the 12000ms checkpoint and its 80ms debounce timer both fire naturally.
  for (let ms = 0; ms < 12200; ms += 100) {
    env.advance(100)
  }
  assert.equal(env.page._session.state.revision, startRev, 'no state mutation should happen during pure 12s checkpoint window')
  const rawA = env.wx.memory.get(env.page._store.prefix + 'a')
  const rawB = env.wx.memory.get(env.page._store.prefix + 'b')
  const maxActive = Math.max(
    rawA ? JSON.parse(rawA).state.activeMs : 0,
    rawB ? JSON.parse(rawB).state.activeMs : 0
  )
  assert.equal(maxActive >= 12000, true, `expected pure 12s checkpoint >= 12000ms, got ${maxActive}`)

  // Stop-announce check on focus lane switch under 'all' policy (separate clean pause/restart).
  env.page.onPause()
  env.page.onRequestFinish()
  env.page.onConfirmFinish()
  env.page.onReturnToSetup()
  env.page.onAddLane()
  env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'multiLaneSoundPolicy', value: 'all' } } })
  env.page.onStartDrill()
  env.page.onSelectFocusLane({ currentTarget: { dataset: { lane: 2 } } })
  assert.equal(announceStops >= 1, true)

  // onHide calls release() closing WebAudio context.
  env.page.onHide()
  assert.equal(webCloses >= 1, true)
})

test('P2-01 & UI-1: session onOpenDrill releases lock via complete, onOpenInterval shows versionless fallback without host, and WXML/WXSS match unified mode bar', () => {
  const navs = []
  const toasts = []
  const wxSnap = snapshotDescriptor(global, 'wx')
  global.wx = {
    navigateTo(opts) { navs.push(opts) },
    showToast({ title }) { toasts.push(title) }
  }
  try {
    const page = makePage(sessionPageDef)
    page._visible = true
    page._unloading = false
    page._leaving = null
    page._submitRun = null
    page._exportRun = null
    page._epoch = 1
    page._auth = { status: 'allowed', account: 'a', scope: 'c', role: 'coach', teamScope: ['t1'], teams: [{ id: 't1', name: 'T1' }] }
    page._owner = { account: 'a', scope: 'c' }
    page.onOpenDrill()
    assert.equal(navs.length, 1)
    assert.equal(typeof navs[0].complete, 'function')
    navs[0].complete()
    // Unlocked via complete even without fail!
    page.onOpenDrill()
    assert.equal(navs.length, 2)
    page.onOpenInterval()
    assert.equal(toasts[0], '请从训练助手顶部进入间歇模式')
    assert.doesNotMatch(toasts[0], /v2\.0\.|v1\./i)
  } finally {
    try { clearModeHandoff() } finally { restoreDescriptor(wxSnap) }
  }

  const sessionWxml = fs.readFileSync(path.join(__dirname, '../../miniprogram/training-assistant/pages/session/session.wxml'), 'utf8')
  const sessionWxss = fs.readFileSync(path.join(__dirname, '../../miniprogram/training-assistant/pages/session/session.wxss'), 'utf8')
  assert.ok(sessionWxml.includes('class="ta-mode-bar"'))
  assert.ok(sessionWxml.includes('bindtap="onOpenInterval"'))
  assert.equal((sessionWxml.match(/onOpenDrill/g) || []).length, 1, 'old isolated bottom button must be removed')
  assert.ok(sessionWxss.includes('.ta-mode-bar'))
  assert.equal(/#0B5FE8/i.test(sessionWxss), false)
})

test('UI-2/3/4/5/6/7: gentle loading card, collapsed advanced drawer, ms period & custom distance modals, single-lane hides override, zero "1号 1号", pause outside nav', async t => {
  const env = mountDrill(t, { mode: 'send-off' }, { role: 'coach' })
  // Before auth resolves -> gentle loading card, NOT blocking card!
  env.page.onShow()
  assert.equal(env.page.data.loadingGuard, true)
  assert.equal(env.page.data.guardVisible, false)
  assert.match(env.page.data.loadingTitle, /正在准备包干模式/)
  await flush()

  assert.equal(env.page.data.loadingGuard, false)
  assert.equal(env.page.data.advancedOpen, false)
  assert.equal(env.page.data.idleConfig.showLaneOverrides, false, 'single lane hides lane override section')
  assert.ok(env.page.data.idleConfig.advancedSummary.includes('准备3s'))

  // Expand advanced settings drawer.
  env.page.onToggleAdvanced()
  assert.equal(env.page.data.advancedOpen, true)

  // Custom millisecond period via modal (01:27.550 = 87550ms).
  env.page.onOpenPeriodModal({ currentTarget: { dataset: { target: 'set' } } })
  env.page.onPeriodInput({ currentTarget: { dataset: { part: 'min' } }, detail: { value: '1' } })
  env.page.onPeriodInput({ currentTarget: { dataset: { part: 'sec' } }, detail: { value: '27' } })
  env.page.onPeriodInput({ currentTarget: { dataset: { part: 'ms' } }, detail: { value: '550' } })
  env.page.onConfirmPeriodModal()
  assert.equal(env.page._config.sets[0].periodMs, 87550)
  assert.equal(env.page.data.idleConfig.activeSet.periodPreciseText, '01:27.550')

  // Unlimited distance via modal (5000m).
  env.page.onOpenDistanceModal()
  env.page.onDistanceInput({ detail: { value: '5000' } })
  env.page.onConfirmDistanceModal()
  assert.equal(env.page._config.sets[0].distanceMeters, 5000)

  // Adding lane 2 reveals "各道单独包干（选填）".
  env.page.onAddLane()
  assert.equal(env.page.data.idleConfig.showLaneOverrides, true)

  // Check zero "1号 1号" in view-model output and check resolvePersonDisplay missing teamId redaction.
  assert.equal(JSON.stringify(env.page.data).includes('1号 1号'), false)
  assert.equal(resolvePersonDisplay({ slotNo: 1, athleteId: 'x', name: '秘密', teamId: '' }, () => true).text, '1号')

  // Verify WXML puts pause OUTSIDE .drill-nav and removes redundant slot prefixes.
  const wxml = fs.readFileSync(path.join(__dirname, '../../miniprogram/training-assistant/pages/drill/drill.wxml'), 'utf8')
  const navBlock = wxml.slice(wxml.indexOf('class="drill-nav"'), wxml.indexOf('</view>', wxml.indexOf('drill-nav-title')) + 7)
  assert.equal(navBlock.includes('onPause'), false, 'pause button must NOT live inside nav bar near WeChat capsule')
  assert.ok(wxml.includes('class="drill-top-ctrl-bar"'))
  assert.equal(wxml.includes('差异周期'), false)
  assert.ok(wxml.includes('各道单独包干'))
  assert.equal(/\{\{item\.slotNo\}\}号 \{\{item\.name\}\}/.test(wxml), false)
  assert.equal(/\{\{row\.slotNo\}\}号 \{\{row\.name\}\}/.test(wxml), false)
})

test('P1-10 perf benchmark: 4 lanes x 10 swimmers x 3 sets distributed across sets with monotonic timestamps stays compact', () => {
  let cfg = Config.createDefaultConfig()
  cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 10, staggerMs: 5000 })
  cfg = Config.setLaneCount(cfg, 4, 1)
  cfg = Config.updateSet(cfg, 0, { periodMs: 90000, repetitions: 2, restMs: 0 })
  cfg = Config.addSet(cfg, 0)
  cfg = Config.updateSet(cfg, 1, { periodMs: 90000, repetitions: 2, restMs: 0 })
  cfg = Config.addSet(cfg, 0)
  cfg = Config.updateSet(cfg, 2, { periodMs: 90000, repetitions: 4, restMs: 0 })
  cfg.countdownSec = 0
  cfg.graceMs = 15000
  const s = Engine.createDrillSession({ id: 'perf-4x10x3', owner: OWNER, config: cfg, wallNow: WALL })
  Engine.advanceClock(s, { time: 0, wall: WALL })

  // Strictly monotonic timestamps distributed across all 3 sets.
  let tCursor = 0
  for (let globalRound = 0; globalRound < 6; globalRound++) {
    const base = globalRound * 90000 + (globalRound >= 2 ? 45000 : 0) + (globalRound >= 4 ? 45000 : 0)
    for (let sl = 1; sl <= 10; sl++) {
      for (let l = 1; l <= 4; l++) {
        tCursor = Math.max(tCursor + 10, base + (sl - 1) * 5000 + 48000 + l * 20)
        const r = Engine.recordTouch(s, { time: tCursor, wall: WALL + tCursor }, { laneNo: l, slotNo: sl })
        assert.equal(r.ok, true, `round=${globalRound} lane=${l} slot=${sl} t=${tCursor}`)
      }
    }
  }
  assert.equal(s.records.length, 240)
  assert.equal(new Set(s.records.map(r => r.setIndex)).size, 3, 'records must span all 3 sets')

  const startWall = Date.now()
  let maxPatchBytes = 0
  let prev = buildDrillViewModel({ session: s, config: cfg, auth: { status: 'allowed' }, activeMs: tCursor, maySeeName: () => false })
  for (let i = 1; i <= 100; i++) {
    const next = buildDrillViewModel({ session: s, config: cfg, auth: { status: 'allowed' }, activeMs: tCursor + i * 50, maySeeName: () => false })
    const patch = diffViewModel(prev, next)
    assert.equal(Object.prototype.hasOwnProperty.call(patch, 'focusLane.rows'), false, 'ordinary tick must not resend full rows array')
    assert.equal(Object.prototype.hasOwnProperty.call(patch, 'laneCards'), false, 'ordinary tick must not resend full laneCards array')
    maxPatchBytes = Math.max(maxPatchBytes, Buffer.byteLength(JSON.stringify(patch), 'utf8'))
    prev = next
  }
  const elapsedMs = Date.now() - startWall
  assert.ok(elapsedMs < 2000, `100 view-model+diff cycles took too long: ${elapsedMs}ms`)
  assert.ok(maxPatchBytes < 1024, `ordinary tick patch too large: ${maxPatchBytes} bytes`)
})

// --- v2.0.16 Round-2 High-Risk Counterexample Tests (13 tests) ---

const Records = require('../../miniprogram/training-assistant/core/drill-records')

function startOneSwimmerSingleRound(env, { periodMs = 60000, graceMs = 10000, reps = 1 } = {}) {
  env.page.onChangeSwimmerCount({ currentTarget: { dataset: { delta: -3 } } })
  env.page.onSetPeriod({ currentTarget: { dataset: { value: periodMs } } })
  if (reps !== 10) {
    env.page.onChangeReps({ currentTarget: { dataset: { delta: reps - 10 } } })
  }
  env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
  env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'graceMs', value: graceMs === null ? -1 : graceMs } } })
  env.page.onStartDrill()
}

test('P0-01: final-round held touch pressed at 69950ms crosses 70050ms grace expiry to 70100ms release and records LATE', async t => {
  const env = mountDrill(t, { mode: 'send-off' }, { role: 'coach' })
  env.page.onShow()
  await flush()
  startOneSwimmerSingleRound(env, { periodMs: 60000, graceMs: 10000, reps: 1 })
  env.advance(69950)

  env.page.onPrimaryTouchStart({ touches: [{ identifier: 11, clientX: 100, clientY: 500 }] })
  assert.ok(env.page._contact && env.page._contact.target)
  env.advance(50) // 70000
  env.advance(50) // 70050 — past grace deadline! Must stay RUNNING and protect attempt!
  assert.equal(env.page._session.state.phase, 'RUNNING')
  assert.equal(env.page._session.records.filter(r => r.status === 'UNRECORDED').length, 0)
  env.advance(50) // 70100
  env.page.onPrimaryTouchEnd({ touches: [], changedTouches: [{ identifier: 11, clientX: 100, clientY: 500 }] })

  assert.equal(env.page._session.state.phase, 'FINISHED')
  const valid = env.page._session.records.filter(r => r.status === 'LATE')
  assert.equal(valid.length, 1)
  assert.equal(valid[0].sampleMs, 69950)
  assert.equal(valid[0].netMs, 69950)
  assert.equal(valid[0].overtimeMs, 9950)
  assert.equal(env.page._session.records.filter(r => r.status === 'UNRECORDED').length, 0)
})

test('P0-01: pressing at 70020ms after 70000ms grace expiry (before next tick) syncs engine first and refuses stale lock', async t => {
  const env = mountDrill(t, { mode: 'send-off' }, { role: 'coach' })
  env.page.onShow()
  await flush()
  startOneSwimmerSingleRound(env, { periodMs: 60000, graceMs: 10000, reps: 1 })
  // Advance to 69980ms, then jump clock directly via sample without running _tick first.
  env.advance(69980)
  assert.equal(env.page._session.state.phase, 'RUNNING')
  const origSample = env.page._clock.sample.bind(env.page._clock)
  env.page._clock.sample = () => ({ time: 70020, wall: WALL + 70020, mode: 'monotonic', fault: '' })
  env.page.onPrimaryTouchStart({ touches: [{ identifier: 12, clientX: 100, clientY: 500 }] })
  env.page._clock.sample = origSample

  assert.equal(env.page._contact, null, 'must NOT lock an expired attempt')
  assert.equal(env.page._session.state.phase, 'FINISHED')
  assert.equal(env.page._session.records.filter(r => r.status === 'UNRECORDED').length, 1)
})

test('P0-01: real multi-finger touch guard cancels held contact, releases protection lock, and settles UNRECORDED/FINISHED', async t => {
  const env = mountDrill(t, { mode: 'send-off' }, { role: 'coach' })
  env.page.onShow()
  await flush()
  startOneSwimmerSingleRound(env, { periodMs: 60000, graceMs: 10000, reps: 1 })
  env.advance(69950)
  env.page.onPrimaryTouchStart({ touches: [{ identifier: 21, clientX: 100, clientY: 500 }] })
  env.advance(50)
  env.advance(50) // 70050 (protected)
  assert.equal(env.page._session.state.phase, 'RUNNING')

  // Second finger touches page -> capture-bind:touchstart fires onTouchGuard with 2 touches.
  env.page.onTouchGuard({
    touches: [
      { identifier: 21, clientX: 100, clientY: 500 },
      { identifier: 22, clientX: 200, clientY: 500 }
    ]
  })
  assert.equal(env.page._contact, null)
  assert.equal(env.page._session.state.phase, 'FINISHED')
  assert.equal(env.page._session.records.filter(r => r.status === 'UNRECORDED').length, 1)
})

test('P0-01: touchcancel releases protection lock and immediately settles UNRECORDED/FINISHED', async t => {
  const env = mountDrill(t, { mode: 'send-off' }, { role: 'coach' })
  env.page.onShow()
  await flush()
  startOneSwimmerSingleRound(env, { periodMs: 60000, graceMs: 10000, reps: 1 })
  env.advance(69950)
  env.page.onPrimaryTouchStart({ touches: [{ identifier: 31, clientX: 100, clientY: 500 }] })
  env.advance(50)
  env.advance(50) // 70050 (protected)
  assert.equal(env.page._session.state.phase, 'RUNNING')

  env.page.onPrimaryTouchCancel()
  assert.equal(env.page._contact, null)
  assert.equal(env.page._session.state.phase, 'FINISHED')
  assert.equal(env.page._session.records.filter(r => r.status === 'UNRECORDED').length, 1)
})

test('P0-01: pausing during held contact releases protection lock cleanly and settles terminal or paused state', async t => {
  const env = mountDrill(t, { mode: 'send-off' }, { role: 'coach' })
  env.page.onShow()
  await flush()
  startOneSwimmerSingleRound(env, { periodMs: 60000, graceMs: 10000, reps: 1 })
  env.advance(69950)
  env.page.onPrimaryTouchStart({ touches: [{ identifier: 41, clientX: 100, clientY: 500 }] })
  env.advance(50)
  env.advance(50) // 70050 (protected)
  assert.equal(env.page._session.state.phase, 'RUNNING')

  env.page.onPause()
  assert.equal(env.page._contact, null)
  assert.equal(env.page._session.state.phase, 'FINISHED')
  assert.equal(env.page._session.records.filter(r => r.status === 'UNRECORDED').length, 1)
})

test('P0-03: archive/pause save failure blocks onBack() and onSwitchToTestTimer(), keeps export, and timerless onHide/onUnload attempts sync save', async t => {
  const env = mountDrill(t, { mode: 'send-off' }, { role: 'coach' })
  const modals = []
  env.wx.showModal = opts => modals.push(opts)
  env.page.onShow()
  await flush()
  startOneSwimmerSingleRound(env, { periodMs: 60000, graceMs: 10000, reps: 2 })
  env.advance(5000)
  env.page.onPrimaryTouchStart({ touches: [{ identifier: 1, clientX: 100, clientY: 500 }] })
  env.page.onPrimaryTouchEnd({ touches: [], changedTouches: [{ identifier: 1, clientX: 100, clientY: 500 }] })

  // 1. Pause save failure blocks onBack() & onSwitchToTestTimer().
  const origSet = env.wx.setStorageSync
  env.wx.setStorageSync = () => { throw new Error('storage quota exceeded') }
  env.page.onPause()
  assert.equal(env.page._saveFailureKind, 'snapshot_failed')
  assert.equal(env.page._saveTimer, null)
  env.wx.navs.length = 0
  env.page.onBack()
  assert.equal(env.wx.navs.length, 0, 'onBack must be blocked when pause snapshot fails')
  env.page.onSwitchToTestTimer()
  assert.equal(env.wx.navs.length, 0, 'onSwitchToTestTimer must be blocked when pause snapshot fails')
  assert.ok(modals.length >= 2)

  // Copy summary & CSV remain usable during failure banner.
  await env.page.onCopySummary()
  assert.ok(env.wx.clipboard && env.wx.clipboard.includes('包干模式训练记录'))

  // 2. Finish & archive failure blocks onBack() and still tries sync save on timerless onHide/onUnload!
  env.page.onRequestFinish()
  env.page.onConfirmFinish()
  assert.equal(env.page.data.phase, 'FINISHED')
  assert.equal(env.page._saveFailureKind, 'archive_failed')
  assert.equal(env.page._saveTimer, null)
  env.page.onBack()
  assert.equal(env.wx.navs.length, 0, 'onBack must be blocked when archive fails')
  assert.ok(env.page._session !== null)

  let syncSaveCalls = 0
  const origArchive = env.page._store.archive.bind(env.page._store)
  env.page._store.archive = sess => {
    syncSaveCalls++
    return origArchive(sess)
  }
  env.wx.setStorageSync = origSet
  env.page.onHide()
  assert.ok(syncSaveCalls >= 1, 'timerless onHide must still attempt synchronous save for dirty/failed state')
  assert.equal(env.page._store.isArchivedConfirmed(env.page._session), true)
})

test('P1-07: first begin() real storage quota failure and retire_failed real slot write failure both recover cleanly via onRetrySave()', async t => {
  const env = mountDrill(t, { mode: 'send-off' }, { role: 'coach' })
  env.page.onShow()
  await flush()
  env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
  env.page.onSetPeriod({ currentTarget: { dataset: { value: 120000 } } })

  // Real storage quota error on first begin() slot write.
  const origSet = env.wx.setStorageSync
  let failSlotWrite = true
  const slotPrefix = env.page._store.prefix
  env.wx.setStorageSync = (k, v) => {
    if (failSlotWrite && (k === slotPrefix + 'a' || k === slotPrefix + 'b')) {
      failSlotWrite = false
      throw new Error('storage quota exceeded on begin')
    }
    return origSet(k, v)
  }
  env.page.onStartDrill()
  assert.equal(env.page._session, null)
  assert.equal(env.page._saveFailureKind, 'begin_failed')
  assert.equal(env.page.data.unsavedBanner, true)

  // Clicking onRetrySave() MUST really retry begin() and preserve 120000ms config!
  env.page.onRetrySave()
  assert.ok(env.page._session !== null)
  assert.equal(env.page._session.state.config.sets[0].periodMs, 120000)
  assert.equal(env.page._saveFailureKind, '')
  assert.equal(env.page.data.phase, 'RUNNING')

  // Real storage quota error on retireSession slot write, then recover via onRetrySave().
  env.page.onPause()
  env.page.onRequestFinish()
  env.page.onConfirmFinish()
  let failRetireWrite = true
  env.wx.setStorageSync = (k, v) => {
    if (failRetireWrite && (k === slotPrefix + 'a' || k === slotPrefix + 'b') &&
      typeof v === 'string' && v.includes('"closed-drill-slot"')) {
      failRetireWrite = false
      throw new Error('storage quota exceeded on retire')
    }
    return origSet(k, v)
  }
  env.page.onReturnToSetup()
  assert.equal(env.page._saveFailureKind, 'retire_failed')
  assert.ok(env.page._session !== null)
  env.page.onRetrySave()
  assert.equal(env.page._saveFailureKind, '')
  assert.equal(env.page.data.unsavedBanner, false)
  env.page.onReturnToSetup()
  assert.equal(env.page._session, null)
  assert.equal(env.page.data.phase, 'IDLE')
  env.wx.setStorageSync = origSet
})

test('P0-05: same-team disabled/transferred athlete in recovered session never echoes old name, and team-list change closes modals', async t => {
  const roster = [
    { _id: 'sw-live', name: '张在队', teamId: 't-1', status: 'active' },
    { _id: 'sw-gone', name: '李已停用', teamId: 't-1', status: 'active' }
  ]
  const env = mountDrill(t, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1', 't-2'], roster })
  env.page.onShow()
  await flush()

  // Bind both swimmers and start a session.
  await env.page.onOpenRoster({ currentTarget: { dataset: { slot: 1 } } })
  await env.page.onChooseSwimmerForSlot({ currentTarget: { dataset: { id: 'sw-live' } } })
  await env.page.onOpenRoster({ currentTarget: { dataset: { slot: 2 } } })
  await env.page.onChooseSwimmerForSlot({ currentTarget: { dataset: { id: 'sw-gone' } } })
  env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
  env.page.onStartDrill()
  assert.ok(JSON.stringify(env.page.data).includes('李已停用'))

  // Hide page, disable sw-gone (same teamId t-1!), and open roster before re-show.
  env.page.onHide()
  roster[1].status = 'disabled'

  // On next onShow(), verifyAthlete rejects sw-gone -> MUST NEVER echo old name '李已停用', only slot label '2号'!
  env.page.onShow()
  await flush()
  await flush()
  const dumpAfter = JSON.stringify(env.page.data)
  assert.equal(dumpAfter.includes('李已停用'), false, 'disabled athlete old name must never echo after recovery')
  assert.ok(dumpAfter.includes('张在队'))

  // Verify team list change immediately closes open reassign modal.
  env.page.onOpenReassign = () => env.page.setData({ reassignOpen: true })
  env.page.onOpenReassign()
  assert.equal(env.page.data.reassignOpen, true)
  env.page._applyAuthorization({
    status: 'allowed',
    account: OWNER.account,
    scope: OWNER.scope,
    role: 'coach',
    teamScope: ['t-1'],
    teams: [{ id: 't-1', name: '队伍 t-1' }]
  })
  assert.equal(env.page.data.reassignOpen, false)
})

test('P0-05: ROSTER_AUTH_CHANGED during export aborts entire task immediately with zero share/clipboard output', async t => {
  const roster = [{ _id: 'sw-e1', name: '王核验', teamId: 't-1', status: 'active' }]
  const env = mountDrill(t, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'], roster })
  env.page.onShow()
  await flush()
  await env.page.onOpenRoster({ currentTarget: { dataset: { slot: 1 } } })
  await env.page.onChooseSwimmerForSlot({ currentTarget: { dataset: { id: 'sw-e1' } } })
  env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
  env.page.onStartDrill()
  env.page.onPause()
  env.page.onRequestFinish()
  env.page.onConfirmFinish()

  // Simulate identity/role shift between getSwimmerDetail and follow-up readIdentity -> adapter throws ROSTER_AUTH_CHANGED!
  const origCloud = env.wx.cloud.callFunction
  let detailSeen = false
  env.wx.cloud.callFunction = opts => {
    if (opts.name === 'getSwimmerDetail') detailSeen = true
    if (opts.name === 'getUserContext' && detailSeen) {
      Promise.resolve({
        result: {
          ok: true,
          currentMode: 'club',
          user: { _id: OWNER.account, currentClubId: OWNER.scope, status: 'active' },
          club: { _id: OWNER.scope, status: 'active' },
          member: { clubId: OWNER.scope, status: 'active', role: 'coach', teamIds: ['t-other'] },
          context: { currentClubId: OWNER.scope, role: 'coach', status: 'active', teamIds: ['t-other'] }
        }
      }).then(opts.success)
      return
    }
    return origCloud(opts)
  }

  let shared = false
  let copied = false
  env.wx.shareFileMessage = () => { shared = true }
  env.wx.setClipboardData = () => { copied = true }
  await env.page.onShareCsv()
  assert.equal(shared, false, 'CSV share must abort on ROSTER_AUTH_CHANGED')
  assert.equal(copied, false)
  assert.equal(env.page.data.exporting, false)
  assert.equal(env.page._auth.status, 'unknown')
})

test('P1-04: async roster re-verification return never overwrites coach newer period/lane edits or cleared slot', async t => {
  const roster = [{ _id: 'sw-race', name: '陈旧名', teamId: 't-1', status: 'active' }]
  const env = mountDrill(t, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'], roster })
  const pendingDetails = []
  const origCloud = env.wx.cloud.callFunction
  env.wx.cloud.callFunction = opts => {
    if (opts.name === 'getSwimmerDetail') {
      pendingDetails.push(opts)
      return
    }
    return origCloud(opts)
  }
  env.page.onShow()
  await flush()

  // Seed bound athlete in config and kick off async re-verification.
  const cfg = Config.assignSwimmerToSlot(env.page._config, 1, 1, { id: 'sw-race', name: '陈旧名', teamId: 't-1' }).config
  env.page._updateConfig(cfg)
  const verifyPromise = env.page._sanitizeAndReverifyBoundSlots(env.page._auth)
  await flush()
  assert.equal(pendingDetails.length, 1)

  // While verifyAthlete is in flight, coach changes period to 120s and clears slot 1!
  env.page.onSetPeriod({ currentTarget: { dataset: { value: 120000 } } })
  env.page.onClearLaneRoster()
  const revBeforeResolve = env.page._configRevision

  // Resolve stale verifyAthlete with old athlete record.
  pendingDetails[0].success({
    result: {
      ok: true,
      swimmer: { _id: 'sw-race', name: '陈新名', clubId: OWNER.scope, teamId: 't-1', status: 'active' },
      team: { _id: 't-1', clubId: OWNER.scope, status: 'active' },
      context: { currentClubId: OWNER.scope, role: 'coach', status: 'active', teamIds: ['t-1'] }
    }
  })
  await verifyPromise
  assert.equal(env.page._config.sets[0].periodMs, 120000, 'newer period edit must survive async re-verification')
  assert.equal(env.page._config.lanes[0].slots[0].athleteId, '', 'cleared slot must NOT be restored by stale verify')
  assert.equal(env.page._configRevision, revBeforeResolve)
})

test('P1-01: manual next-set modal locks context against auto-advance (never jumps to set 3) and clarifies synchronized mode wording', async t => {
  const env = mountDrill(t, { mode: 'send-off' }, { role: 'coach' })
  let savedModal = null
  env.wx.showModal = opts => { savedModal = opts }
  env.page.onShow()
  await flush()
  env.page.onChangeSwimmerCount({ currentTarget: { dataset: { delta: -3 } } }) // 1 swimmer per lane -> group end = 20000ms
  env.page.onAddLane()
  env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
  env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'setSyncMode', value: 'synchronized' } } })
  env.page.onSetPeriod({ currentTarget: { dataset: { value: 20000 } } })
  env.page.onChangeReps({ currentTarget: { dataset: { delta: -9 } } }) // 1 rep
  env.page.onAddSet()
  env.page.onSetRest({ currentTarget: { dataset: { value: 0 } } })
  env.page.onAddSet()
  env.page.onSetRest({ currentTarget: { dataset: { value: 0 } } })
  // Make set 0 rest 0 too.
  env.page._config.sets[0].restMs = 0
  env.page._config.sets[1].restMs = 0
  env.page.onStartDrill()
  env.advance(5000)

  env.page.onManualNextSet()
  assert.ok(savedModal && savedModal.content.includes('全部泳道将同步进入下一组'))
  assert.equal(env.page._session.state.lanes[0].setIndex, 0)

  // Auto-transition to set 1 happens while modal is open!
  env.advance(21000)
  assert.equal(env.page._session.state.lanes[0].setIndex, 1)

  // Coach now clicks confirm on stale modal -> MUST cancel instead of skipping straight to set 2 (3rd set)!
  savedModal.success({ confirm: true })
  assert.equal(env.page._session.state.lanes[0].setIndex, 1, 'must NOT double-jump to set 3')
  assert.ok(env.wx.toasts.some(msg => msg.includes('状态已变化')))
})

test('P1-08: unknown/offline authorization immediately pauses running training, stops audio, and stays paused on recovery', async t => {
  const env = mountDrill(t, { mode: 'send-off' }, { role: 'coach' })
  let stopAllCount = 0
  env.page.onShow()
  await flush()
  const origStopAll = env.page._drillCues.stopAll
  env.page._drillCues.stopAll = () => { stopAllCount++; return origStopAll() }

  env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
  env.page.onStartDrill()
  env.advance(5000)
  assert.equal(env.page.data.phase, 'RUNNING')

  // Simulate weak-network / unknown re-authorization.
  env.page._applyAuthorization({ status: 'unknown' })
  assert.equal(env.page._session.state.phase, 'PAUSED')
  assert.equal(env.page._session.state.pauseReason, 'auth-unknown')
  assert.equal(env.page._tickTimer, null, 'tick timer must stop immediately')
  assert.ok(stopAllCount >= 1, 'all audio must stop immediately')
  const frozenAt = env.page._session.state.frozenActiveMs

  // Advancing timers while unknown must NOT advance clock or emit cues.
  env.advance(10000)
  assert.equal(env.page._session.state.activeMs, frozenAt)

  // Re-authorizing restores PAUSED state for explicit coach resume (never auto-resumes).
  env.page._applyAuthorization({
    status: 'allowed',
    account: OWNER.account,
    scope: OWNER.scope,
    role: 'coach',
    teamScope: ['t-1', 't-2'],
    teams: [{ id: 't-1', name: '队伍 t-1' }, { id: 't-2', name: '队伍 t-2' }]
  })
  assert.equal(env.page.data.phase, 'PAUSED')
  assert.equal(env.page._session.state.activeMs, frozenAt)
})

test('P1-06 & P1-10: 1200-record 4x10x3 cache rebuild + VM delta stays fast, and club switch resets _activeLaneNo/_activeSetIndex', async t => {
  // 1. 1200-record cache rebuild + VM diff benchmark (4 lanes x 10 swimmers x 3 sets x 10 reps).
  let cfg = Config.createDefaultConfig()
  cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 10, staggerMs: 5000 })
  cfg = Config.setLaneCount(cfg, 4, 1)
  cfg = Config.updateSet(cfg, 0, { periodMs: 90000, repetitions: 10, restMs: 0 })
  cfg = Config.addSet(cfg, 0)
  cfg = Config.addSet(cfg, 0)
  cfg.countdownSec = 0
  const s = Engine.createDrillSession({ id: 'perf-1200', owner: OWNER, config: cfg, wallNow: WALL })
  let seq = 0
  for (let setIdx = 0; setIdx < 3; setIdx++) {
    for (let rep = 1; rep <= 10; rep++) {
      for (let l = 1; l <= 4; l++) {
        for (let sl = 1; sl <= 10; sl++) {
          seq++
          const start = setIdx * 900000 + (rep - 1) * 90000 + (sl - 1) * 5000
          s.records.push(Records.createDrillRecord({
            id: `p.${seq}`,
            seq,
            setIndex: setIdx,
            setNo: setIdx + 1,
            laneNo: l,
            slotNo: sl,
            round: rep,
            periodMs: 90000,
            plannedStartMs: start,
            sampleMs: start + 50000,
            netMs: 50000 + (sl % 5) * 100,
            overtimeMs: 0,
            status: 'COMPLETED',
            createdAtWall: WALL + start + 50000
          }))
        }
      }
    }
  }
  s.state.nextSeq = seq
  s.state.revision = 10
  assert.equal(s.records.length, 1200)

  const t0 = Date.now()
  const idxA = Records.getSessionPaceIndex(s)
  s.state.revision = 11 // Force full cache rebuild on 1200 records.
  const idxB = Records.getSessionPaceIndex(s)
  assert.notEqual(idxA, idxB)
  const vm1 = buildDrillViewModel({ session: s, config: cfg, auth: { status: 'allowed' }, activeMs: 120000, maySeeName: () => false })
  const vm2 = buildDrillViewModel({ session: s, config: cfg, auth: { status: 'allowed' }, activeMs: 120050, maySeeName: () => false })
  const vm3 = buildDrillViewModel({ session: s, config: cfg, auth: { status: 'allowed' }, activeMs: 120100, maySeeName: () => false })
  // 120000 -> 120050 crosses exact liveNetMs === periodMs (90000) across all 4 lanes simultaneously: stays path-level (no full arrays).
  const boundaryPatch = diffViewModel(vm1, vm2)
  // 120050 -> 120100 is the steady-state 50ms tick after boundary transition: stays < 1024B UTF-8.
  const patch = diffViewModel(vm2, vm3)
  const elapsed = Date.now() - t0
  assert.ok(elapsed < 500, `1200-record cache rebuild + diff took ${elapsed}ms`)
  assert.equal(Object.prototype.hasOwnProperty.call(boundaryPatch, 'focusLane.rows'), false)
  assert.equal(Object.prototype.hasOwnProperty.call(boundaryPatch, 'laneCards'), false)
  assert.equal(Object.prototype.hasOwnProperty.call(patch, 'focusLane.rows'), false)
  assert.equal(Object.prototype.hasOwnProperty.call(patch, 'laneCards'), false)
  assert.ok(Buffer.byteLength(JSON.stringify(patch), 'utf8') < 1024)

  // 2. P1-06: switching club/detach resets _activeLaneNo to 1 and _activeSetIndex to 0.
  const env = mountDrill(t, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'] })
  env.page.onShow()
  await flush()
  env.page.onAddLane()
  env.page.onAddSet()
  assert.equal(env.page._activeLaneNo, 2)
  assert.equal(env.page._activeSetIndex, 1)

  env.page._applyAuthorization({
    status: 'allowed',
    account: OWNER.account,
    scope: 'club-Z',
    role: 'coach',
    teamScope: ['t-Z'],
    teams: [{ id: 't-Z', name: 'Z队' }]
  })
  assert.equal(env.page._activeLaneNo, 1)
  assert.equal(env.page._activeSetIndex, 0)
})

// --- v2.0.16 Round-3 High-Risk Counterexample Tests (10 tests: P0-B, P0-C, P0-D, P1-A..P1-E, UTF-8 Perf) ---

const DrillStore = require('../../miniprogram/training-assistant/storage/drill-store')

test('P0-C: open reassign modal auto-closes and invalidates token across auto-FINISHED tick; stale confirm rejected', async t => {
  const env = mountDrill(t, { mode: 'send-off' }, { role: 'coach' })
  env.page.onShow()
  await flush()
  env.page.onChangeSwimmerCount({ currentTarget: { dataset: { delta: -2 } } }) // 2 swimmers
  env.page.onSetPeriod({ currentTarget: { dataset: { value: 20000 } } })
  env.page.onChangeReps({ currentTarget: { dataset: { delta: -9 } } }) // 1 rep
  env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
  env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'graceMs', value: 10000 } } })
  env.page.onStartDrill()

  env.advance(10000)
  env.page.onPrimaryTouchStart({ touches: [{ identifier: 1, clientX: 100, clientY: 500 }] })
  env.page.onPrimaryTouchEnd({ touches: [], changedTouches: [{ identifier: 1, clientX: 100, clientY: 500 }] })
  assert.equal(env.page._session.records.length, 1)

  env.page.onOpenReassign()
  assert.equal(env.page.data.reassignOpen, true)
  const staleToken = env.page._reassignToken

  // Advance past swimmer 2 grace deadline (5000 + 20000 + 10000 = 35000) -> auto-FINISHED!
  for (let ms = 0; ms < 26000; ms += 1000) {
    env.advance(1000)
  }
  assert.equal(env.page._session.state.phase, 'FINISHED')
  assert.equal(env.page.data.reassignOpen, false, 'reassign modal must close immediately on auto-FINISHED')
  assert.notEqual(env.page._reassignToken, staleToken)

  // Stale confirm click must NOT reopen session or mutate records.
  const recCountBefore = env.page._session.records.length
  env.page.onConfirmReassign({ currentTarget: { dataset: { lane: 1, slot: 2 } } })
  assert.equal(env.page._session.state.phase, 'FINISHED')
  assert.equal(env.page._session.records.length, recCountBefore)
})

test('P0-B: 60s same-identity recheck detecting deactivated same-team athlete immediately closes and redacts open reassign modal', async t => {
  const roster = [
    { _id: 'sw-ok', name: '甲在队', teamId: 't-1', status: 'active' },
    { _id: 'sw-off', name: '乙将停用', teamId: 't-1', status: 'active' }
  ]
  const env = mountDrill(t, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'], roster })
  env.page.onShow()
  await flush()
  await env.page.onOpenRoster({ currentTarget: { dataset: { slot: 1 } } })
  await env.page.onChooseSwimmerForSlot({ currentTarget: { dataset: { id: 'sw-ok' } } })
  await env.page.onOpenRoster({ currentTarget: { dataset: { slot: 2 } } })
  await env.page.onChooseSwimmerForSlot({ currentTarget: { dataset: { id: 'sw-off' } } })
  env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
  env.page.onStartDrill()
  env.advance(8000)
  env.page.onPrimaryTouchStart({ touches: [{ identifier: 1, clientX: 100, clientY: 500 }] })
  env.page.onPrimaryTouchEnd({ touches: [], changedTouches: [{ identifier: 1, clientX: 100, clientY: 500 }] })

  env.page.onOpenReassign()
  assert.equal(env.page.data.reassignOpen, true)
  assert.ok(JSON.stringify(env.page.data.reassignGroups).includes('乙将停用'))
  assert.equal(env.page.data.reassignTargets, undefined)

  // Disable athlete on SAME team and run periodic same-identity re-authorization!
  roster[1].status = 'disabled'
  await env.page._verifyAuthorization()
  await flush()
  await flush()

  assert.equal(env.page.data.reassignOpen, false)
  assert.equal(env.page.data.reassignSource, null)
  assert.deepEqual(env.page.data.reassignGroups, [])
  assert.equal(env.page.data.reassignFeedback, '')
  assert.equal(env.page._reassignPreviewMap.size, 0)
  assert.equal(env.page._reassignFeedbackTimer, null)
  assert.equal(env.page.data.reassignTargets, undefined)
  assert.equal(JSON.stringify(env.page.data).includes('乙将停用'), false, 'stale disabled athlete name must vanish from page.data')
})

test('P0-B: async CSV writeFile interrupted by new _authRound aborts shareFileMessage, unlinks temp file, and clears exporting', async t => {
  const roster = [{ _id: 'sw-c1', name: '周导出', teamId: 't-1', status: 'active' }]
  const env = mountDrill(t, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'], roster })
  env.page.onShow()
  await flush()
  await env.page.onOpenRoster({ currentTarget: { dataset: { slot: 1 } } })
  await env.page.onChooseSwimmerForSlot({ currentTarget: { dataset: { id: 'sw-c1' } } })
  env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
  env.page.onStartDrill()
  env.page.onPause()
  env.page.onRequestFinish()
  env.page.onConfirmFinish()

  let finishWrite
  let shared = false
  const unlinked = []
  const origGetFs = env.wx.getFileSystemManager.bind(env.wx)
  env.wx.getFileSystemManager = () => {
    const fsApi = origGetFs()
    return {
      ...fsApi,
      writeFile(opts) {
        finishWrite = () => fsApi.writeFile(opts)
      },
      unlink(opts) {
        unlinked.push(opts.filePath)
        fsApi.unlink?.(opts)
      }
    }
  }
  env.wx.shareFileMessage = () => { shared = true }

  const expPromise = env.page.onShareCsv()
  await flush()
  await flush()
  assert.equal(typeof finishWrite, 'function')

  // Same-identity 60s recheck bumps _authRound while writeFile is in flight!
  env.page._applyAuthorization({
    status: 'allowed',
    account: OWNER.account,
    scope: OWNER.scope,
    role: 'coach',
    teamScope: ['t-1'],
    teams: [{ id: 't-1', name: '队伍 t-1' }]
  }, { skipAutoVerify: true })
  finishWrite()
  await expPromise

  assert.equal(shared, false, 'shareFileMessage must abort when _authRound changed mid-writeFile')
  assert.ok(unlinked.length >= 1, 'temp CSV file MUST be deleted via unlink in finally')
  assert.equal(env.page.data.exporting, false)
})

test('P0-B: standalone onCopySummary aborts with zero clipboard output on mid-export identity change', async t => {
  const roster = [{ _id: 'sw-cp', name: '吴摘要', teamId: 't-1', status: 'active' }]
  const env = mountDrill(t, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'], roster })
  env.page.onShow()
  await flush()
  await env.page.onOpenRoster({ currentTarget: { dataset: { slot: 1 } } })
  await env.page.onChooseSwimmerForSlot({ currentTarget: { dataset: { id: 'sw-cp' } } })
  env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
  env.page.onStartDrill()
  env.page.onPause()
  env.page.onRequestFinish()
  env.page.onConfirmFinish()

  let copied = false
  env.wx.setClipboardData = () => { copied = true }
  const origCloud = env.wx.cloud.callFunction
  let detailSeen = false
  env.wx.cloud.callFunction = opts => {
    if (opts.name === 'getSwimmerDetail') detailSeen = true
    if (opts.name === 'getUserContext' && detailSeen) {
      Promise.resolve({
        result: {
          ok: true,
          currentMode: 'club',
          user: { _id: 'other-account', currentClubId: OWNER.scope, status: 'active' },
          club: { _id: OWNER.scope, status: 'active' },
          member: { clubId: OWNER.scope, status: 'active', role: 'coach', teamIds: ['t-1'] },
          context: { currentClubId: OWNER.scope, role: 'coach', status: 'active', teamIds: ['t-1'] }
        }
      }).then(opts.success)
      return
    }
    return origCloud(opts)
  }

  await env.page.onCopySummary()
  assert.equal(copied, false, 'copy summary must abort when identity changes mid-export')
  assert.equal(env.page.data.exporting, false)
})

test('P0-D: unknown + changed with unsaved touch preserves original-owner data in original store before detach and leaks zero to new scope', async t => {
  const roster = [{ _id: 'sw-pd', name: '郑保密', teamId: 't-1', status: 'active' }]
  const env = mountDrill(t, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'], roster })
  env.page.onShow()
  await flush()
  await env.page.onOpenRoster({ currentTarget: { dataset: { slot: 1 } } })
  await env.page.onChooseSwimmerForSlot({ currentTarget: { dataset: { id: 'sw-pd' } } })
  env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
  env.page.onStartDrill()
  const origPrefix = env.page._store.prefix

  // Record a touch and DO NOT wait for 80ms debounce snapshot flush!
  env.advance(5000)
  env.page.onPrimaryTouchStart({ touches: [{ identifier: 1, clientX: 100, clientY: 500 }] })
  env.page.onPrimaryTouchEnd({ touches: [], changedTouches: [{ identifier: 1, clientX: 100, clientY: 500 }] })
  assert.equal(env.page._session.records.length, 1)
  assert.ok(env.page._saveTimer !== null)

  // Receive unknown + changed authorization (e.g. account/club shifted mid-session).
  env.page._applyAuthorization({ status: 'unknown', changed: true })
  assert.equal(env.page._session, null)
  assert.equal(env.page.data.guardVisible, true)
  assert.equal(JSON.stringify(env.page.data).includes('郑保密'), false)

  // Original owner's store MUST have persisted the paused session WITH the unsaved touch!
  const rawA = env.wx.memory.get(origPrefix + 'a')
  const rawB = env.wx.memory.get(origPrefix + 'b')
  const docs = [rawA, rawB].filter(Boolean).map(r => JSON.parse(r)).filter(d => d.state)
  const newest = docs.sort((a, b) => b.sequence - a.sequence)[0]
  assert.ok(newest, 'original owner store must hold saved snapshot')
  assert.equal(newest.state.owner.scope, OWNER.scope)
  assert.equal(newest.state.phase, 'PAUSED')
  assert.equal(newest.tail.length, 1, 'unsaved touch record must be persisted into original owner store')

  // Switching to club-B MUST leak zero names or scores from club-1!
  env.page._applyAuthorization({
    status: 'allowed',
    account: OWNER.account,
    scope: 'club-B',
    role: 'coach',
    teamScope: ['t-B'],
    teams: [{ id: 't-B', name: 'B队' }]
  })
  assert.equal(env.page._session, null)
  assert.equal(JSON.stringify(env.page.data).includes('郑保密'), false)
  assert.notEqual(env.page._store.prefix, origPrefix)
})

test('P1-A: onHide finally guarantees WebAudio release, exporting false, keepScreenOn false, and UI redaction even when storage throws', async t => {
  const roster = [{ _id: 'sw-ha', name: '孙清理', teamId: 't-1', status: 'active' }]
  const env = mountDrill(t, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'], roster })
  let webCloses = 0
  const origWeb = env.wx.createWebAudioContext
  env.wx.createWebAudioContext = () => {
    const ctx = origWeb()
    ctx.close = () => { webCloses++ }
    return ctx
  }
  env.page.onShow()
  await flush()
  await env.page.onOpenRoster({ currentTarget: { dataset: { slot: 1 } } })
  await env.page.onChooseSwimmerForSlot({ currentTarget: { dataset: { id: 'sw-ha' } } })
  env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
  env.page.onStartDrill()
  env.page.setData({ exporting: true, rosterOpen: true, reassignOpen: true })

  // Force _persistWithTornHeal to throw directly during onHide!
  env.page._persistWithTornHeal = () => { throw new Error('hard synchronous crash during hide persist') }
  assert.doesNotThrow(() => env.page.onHide())
  assert.equal(env.page.data.exporting, false)
  assert.equal(env.page.data.rosterOpen, false)
  assert.equal(env.page.data.reassignOpen, false)
  assert.equal(env.wx.awakeLog.at(-1), false)
  assert.equal(JSON.stringify(env.page.data).includes('孙清理'), false)
  assert.ok(webCloses >= 1)
})

test('P1-B: page-level onRetrySave() heals both real begin() prefix truncation (without closing store) and running snapshot truncation after activeMs advance', async t => {
  const env = mountDrill(t, { mode: 'send-off' }, { role: 'coach' })
  env.page.onShow()
  await flush()
  const storeRef = env.page._store
  env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
  env.page.onSetPeriod({ currentTarget: { dataset: { value: 90000 } } })

  // 1. Real prefix truncation on first begin().
  const origSet = env.wx.setStorageSync
  let truncateNext = true
  env.wx.setStorageSync = (k, v) => {
    if (truncateNext && (k === storeRef.prefix + 'a' || k === storeRef.prefix + 'b')) {
      truncateNext = false
      origSet(k, v.slice(0, 12))
      return
    }
    return origSet(k, v)
  }
  env.page.onStartDrill()
  assert.equal(env.page._session, null)
  assert.equal(env.page._saveFailureKind, 'begin_failed')
  assert.equal(storeRef.unconfirmed, true)

  // onRetrySave() MUST keep the exact same store instance and heal via retryUnconfirmed()!
  env.page.onRetrySave()
  assert.equal(env.page._store, storeRef, 'must NOT close/reopen store while unconfirmed torn proof exists')
  assert.equal(storeRef.unconfirmed, false)
  assert.ok(env.page._session !== null)
  assert.equal(env.page.data.phase, 'RUNNING')

  // 2. Real prefix truncation on running snapshot, followed by activeMs advance before retry.
  env.advance(5000)
  truncateNext = true
  env.page._persist()
  assert.equal(storeRef.unconfirmed, true)
  assert.equal(env.page._saveFailureKind, 'snapshot_failed')
  env.advance(3000)
  env.page._session.state.activeMs = env.page._activeMs
  env.page._session.state.revision++

  env.page.onRetrySave()
  assert.equal(storeRef.unconfirmed, false)
  assert.equal(env.page._saveFailureKind, '')
  const rawA = env.wx.memory.get(storeRef.prefix + 'a')
  const rawB = env.wx.memory.get(storeRef.prefix + 'b')
  const maxSavedMs = Math.max(
    rawA ? JSON.parse(rawA).state.activeMs : 0,
    rawB ? JSON.parse(rawB).state.activeMs : 0
  )
  assert.ok(maxSavedMs >= 8000, `expected latest activeMs >= 8000 saved after heal, got ${maxSavedMs}`)
  env.wx.setStorageSync = origSet
})

test('P1-D: holding contact lock across real audible 59950->60050 GO boundary emits sound in control and ZERO dispatches on pause/hide/unknown/detach', async t => {
  // Non-silent control proves the 60000ms boundary truly produces an audible GO whistle cue.
  await t.test('control_non_silent', async st => {
    const env = mountDrill(st, { mode: 'send-off' }, { role: 'coach' })
    env.page.onShow()
    await flush()
    startOneSwimmerSingleRound(env, { periodMs: 60000, graceMs: 10000, reps: 2 })
    env.advance(59950)
    env.page.onPrimaryTouchStart({ touches: [{ identifier: 50, clientX: 100, clientY: 500 }] })
    assert.ok(env.page._contact)

    const dispatchedCues = []
    const origDispatch = env.page._drillCues.dispatchScheduledCues
    env.page._drillCues.dispatchScheduledCues = (cues, ...rest) => {
      dispatchedCues.push(...cues)
      return origDispatch(cues, ...rest)
    }
    env.page._clock.sample = () => ({ time: 60050, wall: WALL + 60050, mode: 'monotonic', fault: '' })
    env.page._releaseContact({ settle: true, silent: false })
    const goCue = dispatchedCues.find(c => c.kind === 'go' && c.atMs === 60000)
    assert.ok(goCue, 'control must emit audible 60000ms GO whistle')
    assert.equal(goCue.audible, true, 'control 60000ms GO cue must be audible')
    assert.equal(goCue.stale, false, 'control 60000ms GO cue must NOT be stale')
  })

  for (const trigger of ['pause', 'hide', 'unknown', 'detach']) {
    await t.test(trigger, async st => {
      const env = mountDrill(st, { mode: 'send-off' }, { role: 'coach' })
      env.page.onShow()
      await flush()
      startOneSwimmerSingleRound(env, { periodMs: 60000, graceMs: 10000, reps: 2 })
      env.advance(59950)
      env.page.onPrimaryTouchStart({ touches: [{ identifier: 51, clientX: 100, clientY: 500 }] })
      assert.ok(env.page._contact)

      const sessionRef = env.page._session
      let dispatches = 0
      const origDispatch = env.page._drillCues.dispatchScheduledCues
      env.page._drillCues.dispatchScheduledCues = (...args) => {
        dispatches++
        return origDispatch(...args)
      }
      env.page._clock.sample = () => ({ time: 60050, wall: WALL + 60050, mode: 'monotonic', fault: '' })
      if (trigger === 'pause') env.page.onPause()
      else if (trigger === 'hide') env.page.onHide()
      else if (trigger === 'unknown') env.page._applyAuthorization({ status: 'unknown' })
      else env.page._preserveOriginalScopeBeforeDetach('auth-unknown')

      assert.equal(env.page._contact, null, `${trigger} must release contact`)
      assert.equal(dispatches, 0, `${trigger} silent settlement must emit ZERO audio dispatches`)
      assert.ok(sessionRef.state.cueCursorMs >= 60050, `${trigger} must still advance cueCursorMs past 60000ms GO boundary`)
      assert.equal(sessionRef.state.phase, 'PAUSED')
    })
  }
})

test('P1-C: clearing slot and immediately rebinding same athlete prevents stale verify failure from wiping new binding', async t => {
  const roster = [{ _id: 'sw-rebind', name: '钱重绑', teamId: 't-1', status: 'active' }]
  const env = mountDrill(t, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'], roster })
  const pendingDetails = []
  const origCloud = env.wx.cloud.callFunction
  let interceptDetail = false
  env.wx.cloud.callFunction = opts => {
    if (interceptDetail && opts.name === 'getSwimmerDetail') {
      pendingDetails.push(opts)
      return
    }
    return origCloud(opts)
  }
  env.page.onShow()
  await flush()

  // Seed bound athlete and start stale async re-verification.
  env.page._updateConfig(Config.assignSwimmerToSlot(env.page._config, 1, 1, { id: 'sw-rebind', name: '钱重绑', teamId: 't-1' }).config)
  interceptDetail = true
  const stalePromise = env.page._sanitizeAndReverifyBoundSlots(env.page._auth)
  await flush()
  assert.equal(pendingDetails.length, 1)

  // Clear slot, then immediately rebind the exact SAME athlete synchronously via normal roster choose path!
  env.page.onClearLaneRoster()
  assert.equal(env.page._config.lanes[0].slots[0].athleteId, '')
  interceptDetail = false
  await env.page.onOpenRoster({ currentTarget: { dataset: { slot: 1 } } })
  await env.page.onChooseSwimmerForSlot({ currentTarget: { dataset: { id: 'sw-rebind' } } })
  assert.equal(env.page._config.lanes[0].slots[0].athleteId, 'sw-rebind')

  // Now fail the stale first verifyAthlete callback -> MUST NOT clear or revoke the new binding!
  pendingDetails[0].fail({ errMsg: 'network error' })
  await stalePromise
  assert.equal(env.page._config.lanes[0].slots[0].athleteId, 'sw-rebind')
  assert.equal(env.page._revokedAthleteIds.has('sw-rebind'), false)
  assert.equal(env.page._canSeeName({ athleteId: 'sw-rebind', teamId: 't-1' }), true)
})

test('P1-E & P1-10: page-level skip after grace expiry marks UNRECORDED, and real engine+store 4x10x3 run keeps UTF-8 patch < 1024B', async t => {
  // 1. Page-level skip after grace expiry before next tick.
  const env = mountDrill(t, { mode: 'send-off' }, { role: 'coach' })
  env.page.onShow()
  await flush()
  startOneSwimmerSingleRound(env, { periodMs: 60000, graceMs: 10000, reps: 1 })
  env.advance(69980)
  env.page._clock.sample = () => ({ time: 70020, wall: WALL + 70020, mode: 'monotonic', fault: '' })
  env.page.onSkipCandidate()
  assert.equal(env.page._session.state.phase, 'FINISHED')
  assert.equal(env.page._session.records.filter(r => r.status === 'SKIPPED').length, 0)
  assert.equal(env.page._session.records.filter(r => r.status === 'UNRECORDED').length, 1)

  // 2. Real full-engine + drill-store high-pressure 4x10x3 run verifying UTF-8 patch < 1024B.
  let cfg = Config.createDefaultConfig()
  cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 10, staggerMs: 5000 })
  cfg = Config.setLaneCount(cfg, 4, 1)
  cfg = Config.updateSet(cfg, 0, { periodMs: 90000, repetitions: 10, restMs: 0 })
  cfg = Config.addSet(cfg, 0)
  cfg = Config.addSet(cfg, 0)
  cfg.countdownSec = 0
  cfg.graceMs = 15000
  const mem = new Map()
  const storage = {
    getStorageSync: k => mem.get(k) ?? '',
    getStorageInfoSync: () => ({ keys: Array.from(mem.keys()) }),
    setStorageSync: (k, v) => mem.set(k, v),
    removeStorageSync: k => mem.delete(k)
  }
  const store = DrillStore.openDrillStore(storage, OWNER)
  const s = Engine.createDrillSession({ id: 'hp-engine-store', owner: OWNER, config: cfg, wallNow: WALL })
  assert.equal(store.begin(s).ok, true)
  let tMs = 0
  for (let rep = 1; rep <= 5; rep++) {
    const base = (rep - 1) * 90000
    for (let sl = 1; sl <= 10; sl++) {
      for (let l = 1; l <= 4; l++) {
        tMs = Math.max(tMs + 10, base + (sl - 1) * 5000 + 42000 + l * 15)
        const r = Engine.recordTouch(s, { time: tMs, wall: WALL + tMs }, { laneNo: l, slotNo: sl })
        assert.equal(r.ok, true)
      }
    }
    s.state.revision++
    assert.equal(store.save(s).ok, true)
  }
  assert.equal(s.records.length, 200)
  assert.equal(store.minMutableRecordIndex, 128)
  const vm1 = buildDrillViewModel({ session: s, config: cfg, auth: { status: 'allowed' }, activeMs: tMs + 50, maySeeName: () => false })
  const vm2 = buildDrillViewModel({ session: s, config: cfg, auth: { status: 'allowed' }, activeMs: tMs + 100, maySeeName: () => false })
  const patch = diffViewModel(vm1, vm2)
  assert.equal(Object.prototype.hasOwnProperty.call(patch, 'focusLane.rows'), false)
  assert.equal(Object.prototype.hasOwnProperty.call(patch, 'laneCards'), false)
  assert.ok(Buffer.byteLength(JSON.stringify(patch), 'utf8') < 1024)
  store.close()
})

test('R4-03: readRoster plain Error on page 2 after club/auth shift immediately clears page-1 names, closes modal, and triggers re-auth', async t => {
  const roster = [{ _id: 'sw-p1', name: '第一页旧名', teamId: 't-1', status: 'active' }]
  const env = mountDrill(t, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'], roster })
  const origCall = env.wx.cloud.callFunction
  let listCount = 0
  let authCallCount = 0
  let clubShifted = false
  env.wx.cloud.callFunction = opts => {
    if (opts.name === 'getUserContext') authCallCount++
    if (opts.name === 'listSwimmers') {
      listCount++
      if (listCount === 1) {
        const result = {
          ok: true,
          swimmers: [{ _id: 'sw-p1', name: '第一页旧名', teamId: 't-1', clubId: OWNER.scope, status: 'active' }],
          hasMore: true,
          nextCursor: 'cursor-p2',
          context: { currentClubId: OWNER.scope, role: 'coach', status: 'active', teamIds: ['t-1'], currentTeamId: 't-1' }
        }
        Promise.resolve({ result }).then(opts.success)
        return
      }
      if (clubShifted) {
        // Real club-roster.js throws a plain Error (no .code) when context.currentClubId mismatches.
        const result = {
          ok: true,
          swimmers: [{ _id: 'sw-p2', name: '第二页越权', teamId: 't-1', clubId: 'club-OTHER', status: 'active' }],
          hasMore: false,
          nextCursor: '',
          context: { currentClubId: 'club-OTHER', role: 'coach', status: 'active', teamIds: ['t-1'], currentTeamId: 't-1' }
        }
        Promise.resolve({ result }).then(opts.success)
        return
      }
    }
    return origCall(opts)
  }

  env.page.onShow()
  await flush()
  await env.page.onOpenRoster({ currentTarget: { dataset: { slot: 1 } } })
  await flush()
  assert.equal(env.page.data.rosterOpen, true)
  assert.equal(env.page.data.rosterRows.length, 1)
  assert.equal(env.page.data.rosterRows[0].name, '第一页旧名')
  assert.equal(env.page.data.rosterMore, true)

  const authBefore = authCallCount
  let page2Returned = false
  let verifyAuthCallsAfterPage2 = 0
  const eventLog = []
  const origCloud2 = env.wx.cloud.callFunction
  env.wx.cloud.callFunction = opts => {
    if (opts.name === 'listSwimmers' && clubShifted) {
      const origSuccess = opts.success
      opts.success = res => {
        page2Returned = true
        eventLog.push('listSwimmers_p2_returned')
        return origSuccess(res)
      }
    }
    return origCloud2(opts)
  }
  const origVerifyAuth = env.page._verifyAuthorization.bind(env.page)
  env.page._verifyAuthorization = (...args) => {
    if (page2Returned) {
      verifyAuthCallsAfterPage2++
      eventLog.push('verifyAuthorization_called')
    }
    return origVerifyAuth(...args)
  }

  clubShifted = true
  await env.page.onMoreRoster()
  await flush()
  await flush()

  assert.equal(env.page.data.rosterOpen, false)
  assert.deepEqual(env.page.data.rosterRows, [])
  assert.deepEqual(env.page._rosterRows, [])
  assert.equal(JSON.stringify(env.page.data).includes('第一页旧名'), false, 'page-1 stale name must be wiped immediately')
  assert.ok(authCallCount > authBefore, 'must trigger re-authorization after readRoster auth Error')
  assert.ok(verifyAuthCallsAfterPage2 >= 1, 'must call a new _verifyAuthorization() strictly AFTER readRoster page-2 auth Error')
  const errIdx = eventLog.indexOf('listSwimmers_p2_returned')
  const reauthIdx = eventLog.indexOf('verifyAuthorization_called')
  assert.ok(errIdx >= 0 && reauthIdx > errIdx, 'new _verifyAuthorization() must occur strictly after readRoster page-2 failure')
})

test('R4-04: reassign directly triggering FINISHED closes modal, sync-archives, invalidates token, and blocks stale data-token', async t => {
  const env = mountDrill(t, { mode: 'send-off' }, { role: 'coach' })
  env.page.onShow()
  await flush()
  env.page.onChangeSwimmerCount({ currentTarget: { dataset: { delta: -2 } } }) // 2 swimmers
  env.page.onSetStagger({ currentTarget: { dataset: { value: 5000 } } })
  env.page.onSetPeriod({ currentTarget: { dataset: { value: 10000 } } })
  env.page.onChangeReps({ currentTarget: { dataset: { delta: -9 } } }) // 1 rep
  env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
  env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'graceMs', value: 10000 } } })
  env.page.onStartDrill()

  // Swimmer 1: start 0, deadline 10s, grace 20s; Swimmer 2: start 5s, deadline 15s, grace 25s.
  env.advance(15000)
  env.page.onPrimaryTouchStart({ touches: [{ identifier: 1, clientX: 100, clientY: 500 }] })
  env.page.onPrimaryTouchEnd({ touches: [], changedTouches: [{ identifier: 1, clientX: 100, clientY: 500 }] })
  assert.equal(env.page._session.records.length, 1)

  // Stale data-token must be rejected even while modal is open.
  env.page.onOpenReassign()
  const staleToken = env.page._reassignToken
  env.page.onConfirmReassign({ currentTarget: { dataset: { lane: 1, slot: 2, token: staleToken - 1 } } })
  assert.equal(env.page.data.reassignOpen, false)
  assert.equal(env.page._session.records.length, 1)
  assert.equal(env.page._session.state.phase, 'RUNNING')

  // Reopen with valid token, jump clock to 20050ms without ticking -> reassign expires swimmer 1 and finishes session!
  env.page.onOpenReassign()
  const validToken = env.page._reassignToken
  env.page._clock.sample = () => ({ time: 20050, wall: WALL + 20050, mode: 'monotonic', fault: '' })
  env.page.onConfirmReassign({ currentTarget: { dataset: { lane: 1, slot: 2, token: validToken } } })

  assert.equal(env.page._session.state.phase, 'FINISHED')
  assert.equal(env.page.data.reassignOpen, false)
  assert.notEqual(env.page._reassignToken, validToken)
  // Must be synchronously archived immediately (no 80ms timer wait!) with exact 20050ms everywhere.
  assert.equal(env.page._store.isArchivedConfirmed(env.page._session), true)
  const r404Id = env.page._session.state.id
  const r404Arch = env.page._store.readHistory(r404Id)
  const r404Meta = env.page._store.listHistory().find(item => item.id === r404Id)
  assert.equal(env.page._activeMs, 20050)
  assert.equal(r404Arch.state.activeMs, 20050)
  assert.equal(r404Arch.state.frozenActiveMs, 20050)
  assert.equal(r404Meta.totalActiveMs, 20050)
  assert.equal(env.page.data.clockPanel.mainText, '00:20.05')
  assert.equal(env.page.data.settlement.overview.totalActiveText, '00:20.05')
  assert.ok(exportDrillReport(r404Arch).csv.includes('总有效耗时,00:20.05'))
})

test('R4-05: undo directly triggering FINISHED closes reassign modal, invalidates token, and sync-archives immediately', async t => {
  const env = mountDrill(t, { mode: 'send-off' }, { role: 'coach' })
  env.page.onShow()
  await flush()
  env.page.onChangeSwimmerCount({ currentTarget: { dataset: { delta: -2 } } }) // 2 swimmers
  env.page.onSetStagger({ currentTarget: { dataset: { value: 5000 } } })
  env.page.onSetPeriod({ currentTarget: { dataset: { value: 10000 } } })
  env.page.onChangeReps({ currentTarget: { dataset: { delta: -9 } } }) // 1 rep
  env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
  env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'graceMs', value: 10000 } } })
  env.page.onStartDrill()

  env.advance(8000)
  env.page.onPrimaryTouchStart({ touches: [{ identifier: 2, clientX: 100, clientY: 500 }] })
  env.page.onPrimaryTouchEnd({ touches: [], changedTouches: [{ identifier: 2, clientX: 100, clientY: 500 }] })

  env.page.onOpenReassign()
  const staleToken = env.page._reassignToken
  // Jump clock past BOTH swimmers' grace deadlines (20s & 25s) without ticking, then undo swimmer 1!
  env.page._clock.sample = () => ({ time: 25050, wall: WALL + 25050, mode: 'monotonic', fault: '' })
  env.page.onUndo()

  assert.equal(env.page._session.state.phase, 'FINISHED')
  assert.equal(env.page.data.reassignOpen, false)
  assert.notEqual(env.page._reassignToken, staleToken)
  assert.equal(env.page._store.isArchivedConfirmed(env.page._session), true)
  const r405Id = env.page._session.state.id
  const r405Arch = env.page._store.readHistory(r405Id)
  const r405Meta = env.page._store.listHistory().find(item => item.id === r405Id)
  assert.equal(env.page._activeMs, 25050)
  assert.equal(r405Arch.state.activeMs, 25050)
  assert.equal(r405Arch.state.frozenActiveMs, 25050)
  assert.equal(r405Meta.totalActiveMs, 25050)
  assert.equal(env.page.data.clockPanel.mainText, '00:25.05')
  assert.equal(env.page.data.settlement.overview.totalActiveText, '00:25.05')
  assert.ok(exportDrillReport(r405Arch).csv.includes('总有效耗时,00:25.05'))
})

test('R4-06: FINISHED session rejects setFocusLane, setClockDisplay, setAnnounceScore, and setTouchScope with revision unchanged', async t => {
  const env = mountDrill(t, { mode: 'send-off' }, { role: 'coach' })
  env.page.onShow()
  await flush()
  env.page.onAddLane()
  env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
  env.page.onStartDrill()
  env.page.onPause()
  env.page.onRequestFinish()
  env.page.onConfirmFinish()

  const s = env.page._session
  assert.equal(s.state.phase, 'FINISHED')
  const revBefore = s.state.revision
  const focusBefore = s.state.focusLaneNo
  const clockBefore = s.state.config.clockDisplay
  const announceBefore = s.state.config.announceScore
  const scopeBefore = s.state.config.touchScope

  // Engine level
  assert.equal(Engine.setFocusLane(s, 2), false)
  assert.equal(Engine.setClockDisplay(s, clockBefore === 'elapsed' ? 'remaining' : 'elapsed'), false)
  assert.equal(Engine.setAnnounceScore(s, !announceBefore), false)
  assert.equal(Engine.setTouchScope(s, scopeBefore === 'all_lanes' ? 'focus_lane' : 'all_lanes'), false)

  // Page handler level
  env.page.onSelectFocusLane({ currentTarget: { dataset: { lane: 2 } } })
  env.page.onToggleClockDisplay()
  env.page.onToggleSwitch({ currentTarget: { dataset: { field: 'announceScore' } }, detail: { value: !announceBefore } })
  env.page.onToggleTouchScope()

  assert.equal(s.state.revision, revBefore)
  assert.equal(s.state.focusLaneNo, focusBefore)
  assert.equal(s.state.config.clockDisplay, clockBefore)
  assert.equal(s.state.config.announceScore, announceBefore)
  assert.equal(s.state.config.touchScope, scopeBefore)
})

test('R4-07: unknown+changed while holding lock at 69950->70050 completes redaction+detach even when persist throws and enforces owner check', async t => {
  await t.test('same_owner_persist_throws', async st => {
    const env = mountDrill(st, { mode: 'send-off' }, { role: 'coach' })
    env.page.onShow()
    await flush()
    startOneSwimmerSingleRound(env, { periodMs: 60000, graceMs: 10000, reps: 1 })
    env.advance(69950)
    env.page.onPrimaryTouchStart({ touches: [{ identifier: 71, clientX: 100, clientY: 500 }] })
    assert.ok(env.page._contact)

    let dispatches = 0
    const origDispatch = env.page._drillCues.dispatchScheduledCues
    env.page._drillCues.dispatchScheduledCues = (...args) => { dispatches++; return origDispatch(...args) }
    let persistAttempts = 0
    env.page._store.save = () => { persistAttempts++; throw new Error('disk boom') }
    env.page._store.archive = () => { persistAttempts++; throw new Error('disk boom') }
    env.page._clock.sample = () => ({ time: 70050, wall: WALL + 70050, mode: 'monotonic', fault: '' })
    env.page._applyAuthorization({ status: 'unknown', changed: true })

    assert.equal(dispatches, 0)
    assert.ok(persistAttempts >= 1, 'same-owner unsaved data should attempt original-store persist before detach')
    assert.equal(env.page._store, null)
    assert.equal(env.page._session, null)
    assert.equal(env.page._owner, null)
    assert.equal(env.page._lastVm, null)
    assert.deepEqual(env.page.data.rosterRows, [])
    assert.deepEqual(env.page.data.focusLane.rows, [])
    assert.equal(env.page.data.exporting, false)
  })

  await t.test('mismatched_owner_skips_persist', async st => {
    const env2 = mountDrill(st, { mode: 'send-off' }, { role: 'coach' })
    env2.page.onShow()
    await flush()
    startOneSwimmerSingleRound(env2, { periodMs: 60000, graceMs: 10000, reps: 1 })
    env2.advance(69950)
    env2.page.onPrimaryTouchStart({ touches: [{ identifier: 72, clientX: 100, clientY: 500 }] })
    env2.page._session.state.owner = { account: 'foreign-acc', scope: 'foreign-club' }
    let foreignPersistCalls = 0
    env2.page._store.save = () => { foreignPersistCalls++; return { ok: false } }
    env2.page._store.archive = () => { foreignPersistCalls++; return { ok: false } }
    env2.page._clock.sample = () => ({ time: 70050, wall: WALL + 70050, mode: 'monotonic', fault: '' })
    env2.page._applyAuthorization({ status: 'unknown', changed: true })

    assert.equal(foreignPersistCalls, 0, 'mismatched owner MUST NOT write to open store')
    assert.equal(env2.page._store, null)
    assert.equal(env2.page._session, null)
    assert.equal(env2.page._owner, null)
  })
})

test('R4-08: direct onUnload() with throwing persist still clears dock real names, internal sensitive caches, and _session/_config refs', async t => {
  const roster = [{ _id: 'sw-secret-real', name: '机密实名甲', teamId: 't-1', status: 'active' }]
  const env = mountDrill(t, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'], roster })
  env.page.onShow()
  await flush()
  await env.page.onOpenRoster({ currentTarget: { dataset: { slot: 1 } } })
  await env.page.onChooseSwimmerForSlot({ currentTarget: { dataset: { id: 'sw-secret-real' } } })
  startOneSwimmerSingleRound(env, { periodMs: 60000, graceMs: 10000, reps: 1 })
  env.advance(5000)
  assert.ok(env.page.data.dock.primarySubtitle.includes('机密实名甲'), 'dock.primarySubtitle must hold real athlete name before unload')

  env.page._rosterRows = [{ id: 'sw-secret', name: '机密姓名' }]
  env.page.data.rosterOpen = true
  env.page.data.rosterRows = [{ id: 'sw-secret', name: '机密姓名' }]
  env.page.data.reassignOpen = true
  env.page.data.reassignSource = {
    sampleText: '00:05.00',
    laneNo: 1,
    slotNo: 1,
    setNo: 1,
    round: 1,
    personLabel: '机密姓名',
    netText: '00:05.00'
  }
  env.page.data.reassignGroups = [{
    laneNo: 1,
    laneLabel: '1道',
    targets: [{
      key: 'l1-s2',
      laneNo: 1,
      slotNo: 2,
      displayLabel: '机密乙',
      previewSetNo: 1,
      previewRound: 1,
      previewTag: '记为 R1',
      disabled: false,
      reasonText: '',
      recommended: false
    }]
  }]
  env.page.data.reassignFeedback = '已修正：1道 1号 → 1道 2号（R1 00:05.00）'
  env.page._reassignPreviewMap = new Map([['1:2', { ok: true, setNo: 1, round: 1 }]])
  env.page._reassignFeedbackTimer = setTimeout(() => {}, 3000)
  env.page.data.exporting = true
  env.page._store.save = () => { throw new Error('unload persist failed') }
  env.page.onUnload()

  assert.equal(env.page._lastVm, null)
  assert.equal(env.page._session, null, 'onUnload must release _session reference')
  assert.equal(env.page._config, null, 'onUnload must release _config reference')
  assert.deepEqual(env.page._rosterRows, [])
  assert.deepEqual(env.page.data.rosterRows, [])
  assert.equal(env.page.data.rosterOpen, false)
  assert.equal(env.page.data.reassignOpen, false)
  assert.equal(env.page.data.reassignSource, null)
  assert.deepEqual(env.page.data.reassignGroups, [])
  assert.equal(env.page.data.reassignFeedback, '')
  assert.equal(env.page._reassignPreviewMap.size, 0)
  assert.equal(env.page._reassignFeedbackTimer, null)
  assert.equal(env.page.data.reassignTargets, undefined)
  assert.equal(env.page.data.exporting, false)
  assert.equal(env.page.data.dock.primarySubtitle, '')
  assert.equal(env.page.data.dock.skipAttemptKey, '')
  assert.deepEqual(env.page.data.focusLane.rows, [])
  assert.equal(env.page.data.settlement.visible, false)
  const dump = JSON.stringify(env.page.data)
  assert.equal(dump.includes('机密实名甲'), false, 'serialized page.data must contain zero residual real athlete name')
  assert.equal(dump.includes('机密姓名'), false)
  assert.equal(dump.includes('机密乙'), false)
})

test('R4-10: first begin() torn then waiting 71s before retry rebuilds clock from 0ms without auto-expiring', async t => {
  const env = mountDrill(t, { mode: 'send-off' }, { role: 'coach' })
  env.page.onShow()
  await flush()
  env.page.onChangeSwimmerCount({ currentTarget: { dataset: { delta: -3 } } })
  env.page.onSetPeriod({ currentTarget: { dataset: { value: 60000 } } })
  env.page.onChangeReps({ currentTarget: { dataset: { delta: -9 } } }) // 1 rep
  env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
  env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'graceMs', value: 10000 } } })

  const origSet = env.wx.setStorageSync
  let truncateNext = true
  env.wx.setStorageSync = (k, v) => {
    if (truncateNext && /:[ab]$/.test(k)) {
      truncateNext = false
      origSet(k, v.slice(0, 12))
      return
    }
    origSet(k, v)
  }
  env.page.onStartDrill()
  env.wx.setStorageSync = origSet
  assert.equal(env.page._session, null)
  assert.equal(env.page._saveFailureKind, 'begin_failed')
  assert.equal(env.page._store.unconfirmed, true)

  // Wait 71 seconds (> 60s period + 10s grace!) before clicking retry.
  env.advance(71000)
  env.page.onRetrySave()

  assert.ok(env.page._session !== null)
  assert.equal(env.page._session.state.phase, 'RUNNING')
  assert.equal(env.page._session.state.activeMs, 0)
  assert.equal(env.page._activeMs, 0)
  assert.equal(env.page._session.records.length, 0)

  // Advance 50ms to trigger the first real _tick(): activeMs must advance by ONLY 50ms, never +71000ms.
  env.advance(50)
  assert.equal(env.page._session.state.phase, 'RUNNING')
  assert.equal(env.page._session.state.activeMs, 50)
  assert.equal(env.page._activeMs, 50)
  assert.equal(env.page._session.records.length, 0)
})

test('R4-11: first begin() torn with _session===null blocks onBack() via leave gate to preserve torn evidence', async t => {
  const env = mountDrill(t, { mode: 'send-off' }, { role: 'coach' })
  const modals = []
  env.wx.showModal = opts => modals.push(opts)
  env.page.onShow()
  await flush()

  const origSet = env.wx.setStorageSync
  let truncateNext = true
  env.wx.setStorageSync = (k, v) => {
    if (truncateNext && /:[ab]$/.test(k)) {
      truncateNext = false
      origSet(k, v.slice(0, 12))
      return
    }
    origSet(k, v)
  }
  env.page.onStartDrill()
  env.wx.setStorageSync = origSet
  assert.equal(env.page._session, null)
  assert.equal(env.page._saveFailureKind, 'begin_failed')
  assert.equal(env.page._store.unconfirmed, true)

  env.page.onBack()
  assert.equal(env.wx.navs.length, 0, 'MUST block leaving while begin torn evidence is unconfirmed')
  assert.ok(modals.length >= 1)
  assert.ok(modals[0].content.includes('重试保存'))
  assert.equal(env.page._store.unconfirmed, true)
})

test('R4-12: stale async history preview verify failure does NOT revoke or wipe newly rebound active athlete', async t => {
  const roster = [{ _id: 'sw-hist-same', name: '林同名', teamId: 't-1', status: 'active' }]
  const env = mountDrill(t, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'], roster })
  const pendingDetails = []
  const origCall = env.wx.cloud.callFunction
  let interceptDetail = false
  env.wx.cloud.callFunction = opts => {
    if (interceptDetail && opts.name === 'getSwimmerDetail') {
      pendingDetails.push(opts)
      return
    }
    return origCall(opts)
  }

  env.page.onShow()
  await flush()
  // Bind athlete, run and archive a history session.
  await env.page.onOpenRoster({ currentTarget: { dataset: { slot: 1 } } })
  await env.page.onChooseSwimmerForSlot({ currentTarget: { dataset: { id: 'sw-hist-same' } } })
  env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
  env.page.onStartDrill()
  const histId = env.page._session.state.id
  env.page.onPause()
  env.page.onRequestFinish()
  env.page.onConfirmFinish()
  env.page.onReturnToSetup()
  assert.equal(env.page._session, null)

  // Open history and trigger async verification (kept pending).
  env.page.onOpenHistory()
  interceptDetail = true
  const histPromise = env.page.onReadHistory({ currentTarget: { dataset: { id: histId } } })
  await flush()
  assert.equal(pendingDetails.length, 1)

  // Close history, clear slot 1, rebind the SAME athlete and verify succeeds!
  env.page.onCloseHistory()
  env.page.onClearLaneRoster()
  interceptDetail = false
  await env.page.onOpenRoster({ currentTarget: { dataset: { slot: 1 } } })
  await env.page.onChooseSwimmerForSlot({ currentTarget: { dataset: { id: 'sw-hist-same' } } })
  assert.equal(env.page._config.lanes[0].slots[0].athleteId, 'sw-hist-same')
  assert.equal(env.page._canSeeName({ athleteId: 'sw-hist-same', teamId: 't-1' }), true)

  // Fail the stale history verify callback -> MUST NOT affect active verified map or _revokedAthleteIds!
  pendingDetails[0].fail({ errMsg: 'history verify failed' })
  await histPromise
  assert.equal(env.page._config.lanes[0].slots[0].athleteId, 'sw-hist-same')
  assert.equal(env.page._verifiedAthletes.has('sw-hist-same'), true)
  assert.equal(env.page._revokedAthleteIds.has('sw-hist-same'), false)
  assert.equal(env.page._canSeeName({ athleteId: 'sw-hist-same', teamId: 't-1' }), true)
})

test('R4-13: 2 staggered swimmers across grace boundary skip with stale attemptKey marks A UNRECORDED and never skips B', async t => {
  const env = mountDrill(t, { mode: 'send-off' }, { role: 'coach' })
  env.page.onShow()
  await flush()
  env.page.onChangeSwimmerCount({ currentTarget: { dataset: { delta: -2 } } }) // 2 swimmers
  env.page.onSetStagger({ currentTarget: { dataset: { value: 5000 } } })
  env.page.onSetPeriod({ currentTarget: { dataset: { value: 60000 } } })
  env.page.onChangeReps({ currentTarget: { dataset: { delta: -9 } } }) // 1 rep
  env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
  env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'graceMs', value: 10000 } } })
  env.page.onStartDrill()

  // At 69980ms swimmer 1 (A) is shown as candidate with skipAttemptKey.
  env.advance(69980)
  const keyA = env.page.data.dock.skipAttemptKey
  assert.ok(keyA && keyA.endsWith(':L1:S1:R1'), `expected swimmer 1 attemptKey, got ${keyA}`)

  // Clock jumps to 70020ms (A expired at 70000ms, B still valid until 75000ms), user taps skip with A's key.
  env.page._clock.sample = () => ({ time: 70020, wall: WALL + 70020, mode: 'monotonic', fault: '' })
  env.page.onSkipCandidate({ currentTarget: { dataset: { attemptKey: keyA } } })

  const recs = env.page._session.records
  assert.equal(recs.filter(r => r.status === 'SKIPPED').length, 0, 'B MUST NOT be mis-skipped when A expired')
  assert.equal(recs.filter(r => r.slotNo === 1 && r.status === 'UNRECORDED').length, 1, 'A must be marked UNRECORDED')
  assert.equal(recs.filter(r => r.slotNo === 2).length, 0, 'B must remain untouched')
  assert.ok(env.wx.toasts.some(t => t.includes('原候选已变化')))
})

// --- v2.0.16 Round-6 P1-04, P1-06, P2-01, P2-02 Counterexample Tests ---

test('P1-04: real archiveConflict cold recovery allows export and safe confirmed exit to IDLE without overwriting archive; transient read_error recovers', async t => {
  const env = mountDrill(t, { mode: 'send-off' }, { role: 'coach' })
  env.page.onShow()
  await flush()
  startOneSwimmerSingleRound(env, { periodMs: 60000, graceMs: 10000, reps: 2 })
  const prefix = env.page._store.prefix
  const sid = env.page._session.state.id
  env.advance(5000)
  env.page.onPrimaryTouchStart({ touches: [{ identifier: 1, clientX: 100, clientY: 500 }] })
  env.page.onPrimaryTouchEnd({ touches: [], changedTouches: [{ identifier: 1, clientX: 100, clientY: 500 }] })
  env.page.onPause()
  const rawOldSlot = env.wx.memory.get(prefix + 'a') || env.wx.memory.get(prefix + 'b')
  const oldSnapshotDoc = JSON.parse(rawOldSlot)
  const newerRawA = env.wx.memory.get(prefix + 'a')
  const newerRawB = env.wx.memory.get(prefix + 'b')
  const newerTopDoc = [newerRawA, newerRawB].filter(Boolean).map(r => JSON.parse(r)).sort((a, b) => b.sequence - a.sequence)[0]
  env.page.onRequestFinish()
  env.page.onConfirmFinish()
  const archKey = prefix + 'archive:' + sid
  const origArchRaw = env.wx.memory.get(archKey)
  assert.ok(origArchRaw)
  env.page.onHide()
  env.page._store.close()
  env.page._store = null
  env.page._session = null

  // Reset live slots to the older PAUSED snapshot while keeping the newer FINISHED archive on disk.
  env.wx.memory.set(prefix + 'a', JSON.stringify(oldSnapshotDoc))
  env.wx.memory.delete(prefix + 'b')
  void newerTopDoc

  const modals = []
  env.wx.showModal = opts => modals.push(opts)
  env.page.onShow()
  await flush()
  assert.equal(env.page._store.archiveConflict, true)
  assert.ok(env.page._session !== null)

  // Resume is strictly blocked; CSV/Summary export remain usable.
  env.page.onResume()
  assert.equal(env.page._session.state.phase, 'PAUSED')
  await env.page.onShareCsv()
  await env.page.onCopySummary()
  assert.ok(env.wx.sharedFileName && env.wx.sharedFileName.endsWith('.csv'))
  assert.ok(env.wx.clipboard && env.wx.clipboard.includes('包干模式训练记录'))

  // Safe exit via confirmation modal: test cancel, fail callback (resets lock allowing retry), and confirm discard.
  env.page.onBack()
  assert.equal(modals.length, 1)
  assert.equal(modals[0].confirmText, '确认放弃')
  assert.equal(modals[0].cancelText, '先去导出')
  modals[0].success({ confirm: false })
  assert.ok(env.page._session !== null)
  assert.equal(env.page._leaveModalOpen, false)

  // Fail path: toasts and unlocks _leaveModalOpen so coach can retry exiting.
  env.page.onBack()
  assert.equal(modals.length, 2)
  modals[1].fail({ errMsg: 'modal failed' })
  assert.equal(env.page._leaveModalOpen, false)
  assert.ok(env.page._session !== null)
  assert.ok(env.wx.toasts.some(msg => msg.includes('弹窗打开失败')))

  // Confirm path: discards old snapshot safely while keeping disk archive untouched.
  env.page.onBack()
  assert.equal(modals.length, 3)
  modals[2].success({ confirm: true })
  assert.equal(env.page._session, null)
  assert.equal(env.page.data.phase, 'IDLE')
  assert.equal(env.page._store.archiveConflict, false)
  assert.equal(env.wx.memory.get(archKey), origArchRaw, 'disk archive must stay untouched')
  assert.ok(env.page._store.readHistory(sid))

  // Subcase: transient archiveReadError during cold recovery recovers cleanly on onRetrySave().
  const origGet = env.wx.getStorageSync.bind(env.wx)
  env.page.onHide()
  env.page._store.close()
  env.page._store = null
  env.wx.memory.set(prefix + 'a', JSON.stringify(oldSnapshotDoc))
  env.wx.memory.delete(prefix + 'b')
  let failReadArch = true
  env.wx.getStorageSync = k => {
    if (failReadArch && k === archKey) throw new Error('transient read io')
    return origGet(k)
  }
  env.page.onShow()
  await flush()
  assert.equal(env.page._store.archiveReadError, true)
  assert.equal(env.page._store.archiveConflict, false)

  // Storage recovers without conflict -> onRetrySave clears protection & persists cleanly.
  env.wx.memory.delete(archKey)
  failReadArch = false
  env.page.onRetrySave()
  assert.equal(env.page._store.archiveReadError, false)
  assert.equal(env.page._store.writeProtected, false)
  env.page.onResume()
  assert.equal(env.page._session.state.phase, 'RUNNING')
  env.wx.getStorageSync = origGet
})

test('P1-06: late athlete verification failure from a retired session never deletes or revokes a newly rebound athlete', async t => {
  const roster = [{ _id: 'sw-s1', name: '周退役', teamId: 't-1', status: 'active' }]
  const env = mountDrill(t, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'], roster })
  const pendingDetails = []
  const origCloud = env.wx.cloud.callFunction
  let interceptDetail = false
  env.wx.cloud.callFunction = opts => {
    if (interceptDetail && opts.name === 'getSwimmerDetail') {
      pendingDetails.push(opts)
      return
    }
    return origCloud(opts)
  }

  env.page.onShow()
  await flush()
  await env.page.onOpenRoster({ currentTarget: { dataset: { slot: 1 } } })
  await env.page.onChooseSwimmerForSlot({ currentTarget: { dataset: { id: 'sw-s1' } } })
  startOneSwimmerSingleRound(env, { periodMs: 60000, graceMs: 10000, reps: 2 })
  const s1 = env.page._session

  // Start periodic session verification with getSwimmerDetail held in flight.
  interceptDetail = true
  const s1VerifyPromise = env.page._verifySessionAthletes(s1)
  await flush()
  assert.equal(pendingDetails.length, 1)

  // Pause, finish, and retire S1 back to IDLE configuration.
  env.page.onPause()
  env.page.onRequestFinish()
  env.page.onConfirmFinish()
  env.page.onReturnToSetup()
  assert.equal(env.page._session, null)

  // Clear slot and rebind the exact same athlete successfully.
  env.page.onClearLaneRoster()
  interceptDetail = false
  await env.page.onOpenRoster({ currentTarget: { dataset: { slot: 1 } } })
  await env.page.onChooseSwimmerForSlot({ currentTarget: { dataset: { id: 'sw-s1' } } })
  assert.equal(env.page._verifiedAthletes.has('sw-s1'), true)
  assert.equal(env.page._canSeeName({ athleteId: 'sw-s1', teamId: 't-1' }), true)

  // Fail S1's late verification callback -> MUST NOT delete or revoke the new binding!
  pendingDetails[0].fail({ errMsg: 'late session verify failure' })
  await s1VerifyPromise
  assert.equal(env.page._verifiedAthletes.has('sw-s1'), true)
  assert.equal(env.page._revokedAthleteIds.has('sw-s1'), false)
  assert.equal(env.page._canSeeName({ athleteId: 'sw-s1', teamId: 't-1' }), true)
})

test('P2-05 (was P2-01): history export re-auth re-verifies A, copies A, isolates maps bidirectionally, and preserves B binding on transient failure', async t => {
  const roster = [
    { _id: 'sw-hist', name: '甲历史队员', teamId: 't-1', status: 'active' },
    { _id: 'sw-idle', name: '乙配置队员', teamId: 't-1', status: 'active' }
  ]
  const env = mountDrill(t, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'], roster })
  env.page.onShow()
  await flush()

  // Archive a history session bound to athlete A (sw-hist).
  await env.page.onOpenRoster({ currentTarget: { dataset: { slot: 1 } } })
  await env.page.onChooseSwimmerForSlot({ currentTarget: { dataset: { id: 'sw-hist' } } })
  startOneSwimmerSingleRound(env, { periodMs: 60000, graceMs: 10000, reps: 1 })
  const histId = env.page._session.state.id
  env.page.onPause()
  env.page.onRequestFinish()
  env.page.onConfirmFinish()
  env.page.onReturnToSetup()

  // Return to IDLE, clear slot 1, and bind athlete B (sw-idle).
  env.page.onClearLaneRoster()
  await env.page.onOpenRoster({ currentTarget: { dataset: { slot: 1 } } })
  await env.page.onChooseSwimmerForSlot({ currentTarget: { dataset: { id: 'sw-idle' } } })
  assert.ok(JSON.stringify(env.page.data.idleConfig).includes('乙配置队员'))
  const prefKey = env.page._store.prefix + 'preferences'
  const origPrefRaw = env.wx.memory.get(prefKey)

  // Open history, inspect athlete A's session, export summary (triggers _verifyAuthorization({ skipAutoVerify: true })).
  env.page.onOpenHistory()
  await env.page.onReadHistory({ currentTarget: { dataset: { id: histId } } })
  assert.equal(env.page._historyVerifiedAthletes.has('sw-hist'), true)
  assert.equal(env.page._config.lanes[0].slots[0].athleteId, 'sw-idle')

  const callsBeforeExport = env.wx.calls.length
  const roundBeforeExport = env.page._authRound
  env.wx.clipboard = ''
  await env.page.onCopySummary()
  await flush()
  await flush()
  await flush()
  const exportDetailCalls = env.wx.calls.slice(callsBeforeExport).filter(c => c.name === 'getSwimmerDetail').map(c => c.data.swimmerId)
  assert.ok(exportDetailCalls.includes('sw-hist'), 'history athlete A must genuinely re-verify in new _authRound')
  assert.ok(exportDetailCalls.includes('sw-idle'), 'IDLE config athlete B must re-verify independently')
  assert.ok(env.page._authRound > roundBeforeExport, 'export re-auth must start a fresh _authRound')
  assert.equal(env.page._historyVerifiedAthletes.get('sw-hist')?.authRound, env.page._authRound)
  assert.ok(env.wx.clipboard.includes('甲历史队员'), 'actual copied summary must contain verified athlete A')
  assert.equal(env.wx.clipboard.includes('乙配置队员'), false)
  // Strict bidirectional map isolation!
  assert.equal(env.page._historyVerifiedAthletes.has('sw-idle'), false, 'config B must NOT enter history verified map')
  assert.equal(env.page._verifiedAthletes.has('sw-hist'), false, 'history A must NOT enter config verified map')

  // Closing history shows IDLE config with athlete B's name automatically restored!
  env.page.onCloseHistory()
  assert.equal(env.page._historyVerifiedAthletes.size, 0)
  assert.equal(env.page._verifiedAthletes.has('sw-idle'), true)
  assert.ok(JSON.stringify(env.page.data.idleConfig).includes('乙配置队员'))

  // Subcase: transient detail query failure for Config B hides display name temporarily but PRESERVES binding & preferences!
  const origCloud = env.wx.cloud.callFunction
  env.wx.cloud.callFunction = opts => {
    if (opts.name === 'getSwimmerDetail' && opts.data?.swimmerId === 'sw-idle') {
      opts.fail({ errMsg: 'request:fail timeout' })
      return
    }
    return origCloud(opts)
  }
  env.page.onOpenHistory()
  await env.page.onReadHistory({ currentTarget: { dataset: { id: histId } } })
  env.wx.clipboard = ''
  await env.page.onCopySummary()
  await flush()
  await flush()
  await flush()
  env.wx.cloud.callFunction = origCloud

  assert.ok(env.wx.clipboard.includes('甲历史队员'), 'history A export must still succeed')
  env.page.onCloseHistory()
  assert.equal(env.page._config.lanes[0].slots[0].athleteId, 'sw-idle', 'transient failure must NOT clear B slot binding')
  assert.equal(env.wx.memory.get(prefKey), origPrefRaw, 'transient failure must NOT overwrite local preferences')
  assert.equal(env.page.data.idleConfig.activeLane.slots[0].name, '1号', 'unverified B name must fall back to slot label')
  assert.equal(JSON.stringify(env.page.data.idleConfig).includes('乙配置队员'), false)
})

test('P2-02: last candidate expiring on skip triggering FINISHED executes sync archive -> publish -> showToast in exact order', async t => {
  const env = mountDrill(t, { mode: 'send-off' }, { role: 'coach' })
  env.page.onShow()
  await flush()
  startOneSwimmerSingleRound(env, { periodMs: 60000, graceMs: 10000, reps: 1 })
  env.advance(69980)
  const key = env.page.data.dock.skipAttemptKey
  assert.ok(key && key.endsWith(':L1:S1:R1'))

  const callOrder = []
  const origArchive = env.page._store.archive.bind(env.page._store)
  env.page._store.archive = sess => {
    const r = origArchive(sess)
    callOrder.push('archive')
    return r
  }
  const origPublish = env.page._publish.bind(env.page)
  env.page._publish = (...args) => {
    const r = origPublish(...args)
    if (env.page._session?.state?.phase === 'FINISHED') callOrder.push('publish_finished')
    return r
  }
  const origToast = env.wx.showToast
  env.wx.showToast = opts => {
    callOrder.push('toast')
    return origToast(opts)
  }

  env.page._clock.sample = () => ({ time: 70020, wall: WALL + 70020, mode: 'monotonic', fault: '' })
  env.page.onSkipCandidate({ currentTarget: { dataset: { attemptKey: key } } })

  assert.equal(env.page._session.state.phase, 'FINISHED')
  assert.equal(env.page._session.state.activeMs, 70020)
  assert.equal(env.page._activeMs, 70020)
  assert.equal(env.page._session.records.filter(r => r.status === 'SKIPPED').length, 0)
  assert.equal(env.page._session.records.filter(r => r.status === 'UNRECORDED').length, 1)
  assert.equal(env.page._store.isArchivedConfirmed(env.page._session), true)
  assert.deepEqual(callOrder, ['archive', 'publish_finished', 'toast'])
  assert.ok(env.wx.toasts.some(msg => msg.includes('原候选已超出宽限，本场训练已结束')))
})

// --- v2.0.16 Round-7 Final Closure Counterexample Tests ---

test('P1-04 page: unarchived immutable_block_conflict keeps export usable and exits to IDLE via risk confirm without calling discardConflictedSession or mutating disk', async t => {
  const env = mountDrill(t, { mode: 'send-off' }, { role: 'coach' })
  env.page.onShow()
  await flush()
  startOneSwimmerSingleRound(env, { periodMs: 60000, graceMs: 10000, reps: 2 })
  const sid = env.page._session.state.id
  const prefix = env.page._store.prefix
  const b0Key = prefix + 'records:' + sid + ':0'

  // Seed conflicting unarchived immutable block 0 (no archive exists).
  const tmpMem = new Map()
  const tmpStore = DrillStore.openDrillStore({
    getStorageSync: k => tmpMem.get(k) ?? '',
    getStorageInfoSync: () => ({ keys: Array.from(tmpMem.keys()) }),
    setStorageSync: (k, v) => tmpMem.set(k, v),
    removeStorageSync: k => tmpMem.delete(k)
  }, OWNER)
  const full = Engine.createDrillSession({ id: sid, owner: OWNER, config: env.page._session.state.config, wallNow: WALL })
  for (let i = 1; i <= 152; i++) {
    full.records.push(Records.createDrillRecord({
      id: `${sid}.r${i}`, seq: i, setIndex: 0, setNo: 1, laneNo: 1, slotNo: 1,
      round: i, periodMs: 60000, plannedStartMs: (i - 1) * 60000, sampleMs: (i - 1) * 60000 + 50000,
      netMs: 50000, overtimeMs: 0, status: 'COMPLETED', source: 'screen_touch', createdAtWall: WALL + i * 1000
    }))
  }
  full.state.nextSeq = 152
  assert.equal(tmpStore.begin(full).ok, true)
  const badBlk = JSON.parse(tmpMem.get(b0Key))
  badBlk.records[0].netMs = 12345
  tmpStore.close()
  const badBlkRaw = JSON.stringify(badBlk)
  env.wx.memory.set(b0Key, badBlkRaw)

  env.page._session.records = full.records.map(r => ({ ...r }))
  env.page._session.state.nextSeq = 152
  env.page._session.state.revision += 2
  env.page._persist()

  assert.equal(env.page._store.archiveConflict, false)
  assert.equal(env.page._store.protectionReason, 'immutable_block_conflict')
  assert.equal(env.page._store.writeProtected, true)

  // Export CSV and copy summary remain usable!
  await env.page.onShareCsv()
  await env.page.onCopySummary()
  assert.ok(env.wx.sharedFileName && env.wx.sharedFileName.endsWith('.csv'))
  assert.ok(env.wx.clipboard && env.wx.clipboard.includes('包干模式训练记录'))

  // Ensure discardConflictedSession is NEVER invoked for unarchived hard fault.
  let discardCalls = 0
  const origDiscard = env.page._store.discardConflictedSession.bind(env.page._store)
  env.page._store.discardConflictedSession = (...args) => { discardCalls++; return origDiscard(...args) }

  const modals = []
  env.wx.showModal = opts => modals.push(opts)

  // Test cancel, fail, and confirm paths independently.
  env.page.onBack()
  assert.equal(modals.length, 1)
  assert.equal(modals[0].confirmText, '确认放弃')
  modals[0].success({ confirm: false })
  assert.ok(env.page._session !== null)
  assert.equal(env.page._leaveModalOpen, false)

  env.page.onBack()
  assert.equal(modals.length, 2)
  modals[1].fail({ errMsg: 'modal failed' })
  assert.equal(env.page._leaveModalOpen, false)
  assert.ok(env.page._session !== null)

  const diskBefore = new Map(env.wx.memory)
  env.page.onBack()
  assert.equal(modals.length, 3)
  modals[2].success({ confirm: true })
  assert.equal(discardCalls, 0, 'unarchived hard fault must NOT call discardConflictedSession')
  assert.equal(env.page._session, null)
  assert.equal(env.page.data.phase, 'IDLE')
  assert.equal(env.wx.memory.get(b0Key), badBlkRaw)
  assert.deepEqual(Array.from(env.wx.memory.entries()), Array.from(diskBefore.entries()), 'no disk key may be modified or deleted')
})

test('P1-05 page: cold read_error -> first onResume detects foreign_owner (review=true, store.session=null) -> second onResume stays blocked with no timer', async t => {
  const env = mountDrill(t, { mode: 'send-off' }, { role: 'coach' })
  env.page.onShow()
  await flush()
  startOneSwimmerSingleRound(env, { periodMs: 60000, graceMs: 10000, reps: 2 })
  const prefix = env.page._store.prefix
  const bKey = prefix + 'b'
  env.page.onPause()
  env.page.onHide()
  env.page._store.close()
  env.page._store = null
  env.page._session = null

  // Cold open with Slot A valid (PAUSED) and Slot B throwing transient read_error.
  const origGet = env.wx.getStorageSync.bind(env.wx)
  let failSlotB = true
  env.wx.getStorageSync = k => {
    if (failSlotB && k === bKey) throw new Error('transient IO on B')
    return origGet(k)
  }
  env.page.onShow()
  await flush()
  assert.equal(env.page._store.writeProtected, true)
  assert.equal(env.page._store.protectionReason, 'read_error')
  assert.ok(env.page._session !== null)
  assert.equal(env.page._session.state.phase, 'PAUSED')

  // Slot B stops throwing and reveals a foreign_owner doc!
  env.wx.memory.set(bKey, JSON.stringify({
    schemaVersion: 1,
    sequence: 9,
    state: { owner: { account: 'foreign-acc', scope: 'foreign-club' } },
    blockCount: 0,
    tail: []
  }))
  failSlotB = false
  env.wx.getStorageSync = origGet

  // First onResume() calls reverify() -> escalates to review=true, clears store.session, does NOT start timer.
  env.page.onResume()
  assert.equal(env.page._store.review, true)
  assert.equal(env.page._store.session, null)
  assert.equal(env.page._tickTimer, null)
  assert.equal(env.page._session.state.phase, 'PAUSED')

  // Even after removing foreign slot B, second onResume() MUST remain strictly blocked!
  env.wx.memory.delete(bKey)
  env.page.onResume()
  assert.equal(env.page._tickTimer, null)
  assert.equal(env.page._session.state.phase, 'PAUSED')
})

test('P2-01 page view: after Lane 2 R2 30s and cross-lane rescued R1 50s, focusLane "上趟" displays 00:30.00 (max valid round) not 00:50.00', async t => {
  const env = mountDrill(t, { mode: 'send-off' }, { role: 'coach' })
  env.page.onShow()
  await flush()
  env.page.onChangeSwimmerCount({ currentTarget: { dataset: { delta: -3 } } }) // 1 swimmer per lane
  env.page.onAddLane() // 2 lanes
  env.page.onSetPeriod({ currentTarget: { dataset: { value: 60000 } } })
  env.page.onChangeReps({ currentTarget: { dataset: { delta: -7 } } }) // 3 reps
  env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
  env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'graceMs', value: 10000 } } })
  env.page.onStartDrill()

  // 50s: Lane 1 R1; 70.05s: Lane 2 R1 expires; 90s: Lane 2 R2 (30.00s).
  const wrong = Engine.recordTouch(env.page._session, { time: 50000, wall: WALL + 50000 }, { laneNo: 1, slotNo: 1 })
  Engine.advanceClock(env.page._session, { time: 70050, wall: WALL + 70050 })
  const r2 = Engine.recordTouch(env.page._session, { time: 90000, wall: WALL + 90000 }, { laneNo: 2, slotNo: 1 })
  assert.equal(wrong.ok, true)
  assert.equal(r2.record.netMs, 30000)

  // 91s: cross-lane reassign Lane 1 50s -> Lane 2 R1 (appended after R2!).
  const moved = Engine.reassignTouchRecord(env.page._session, {
    recordId: wrong.record.id,
    targetLaneNo: 2,
    targetSlotNo: 1,
    activeMs: 91000,
    wallNow: WALL + 91000
  })
  assert.equal(moved.ok, true)
  assert.ok(env.page._session.records.indexOf(moved.record) > env.page._session.records.indexOf(r2.record))
  const rawOrderIds = env.page._session.records.map(r => r.id)

  // Focus Lane 2 in R3 waiting period (activeMs = 95000).
  Engine.setFocusLane(env.page._session, 2)
  env.page._activeMs = 95000
  env.page._publish(true)

  assert.equal(env.page.data.focusLane.rows[0].lastNetText, '00:30.00')
  assert.deepEqual(env.page._session.records.map(r => r.id), rawOrderIds, 'records array order must remain unchanged')
})

test('P2-04 page: retire_failed retry success increments _sessionVerifyToken so late delayed ROSTER_AUTH_CHANGED rejection enters catch without re-auth or polluting new binding', async t => {
  const rosterAdapterPath = require.resolve('../../miniprogram/training-assistant/adapters/club-roster')
  const drillPagePath = require.resolve('../../miniprogram/training-assistant/pages/drill/drill')
  const origAdapterEntry = require.cache[rosterAdapterPath]
  const origDrillEntry = require.cache[drillPagePath]
  const origAdapter = require(rosterAdapterPath)

  let deferredVerifyReject = null
  let verifyInjectCount = 0
  let authChangedErrorCount = 0
  let rejectNextSessionVerify = false

  const wrappedAdapter = {
    ...origAdapter,
    verifyAthlete(auth, candidate, current, client) {
      if (rejectNextSessionVerify) {
        rejectNextSessionVerify = false
        verifyInjectCount++
        return new Promise((_resolve, reject) => {
          deferredVerifyReject = err => {
            authChangedErrorCount++
            reject(err)
          }
        })
      }
      return origAdapter.verifyAthlete(auth, candidate, current, client)
    }
  }
  const adapterCacheSnap = snapshotDescriptor(require.cache, rosterAdapterPath)
  const drillCacheSnap = snapshotDescriptor(require.cache, drillPagePath)
  let isolatedDrillDef
  try {
    require.cache[rosterAdapterPath] = { id: rosterAdapterPath, filename: rosterAdapterPath, loaded: true, exports: wrappedAdapter }
    delete require.cache[drillPagePath]
    isolatedDrillDef = require(drillPagePath)
  } finally {
    restoreDescriptor(adapterCacheSnap)
    restoreDescriptor(drillCacheSnap)
  }
  assert.deepEqual(Object.getOwnPropertyDescriptor(require.cache, rosterAdapterPath), adapterCacheSnap.desc)
  assert.deepEqual(Object.getOwnPropertyDescriptor(require.cache, drillPagePath), drillCacheSnap.desc)

  const roster = [{ _id: 'sw-rfail', name: '陈重退', teamId: 't-1', status: 'active' }]
  const wx = createMockWx({ role: 'coach', teamIds: ['t-1'], roster })
  let nowMono = 0
  const perfSnap = snapshotDescriptor(globalThis, 'performance')
  const wxSnap = snapshotDescriptor(global, 'wx')
  let page = null
  t.after(() => {
    try {
      page?.onUnload?.()
    } finally {
      restoreDescriptor(perfSnap)
      restoreDescriptor(wxSnap)
    }
  })
  Object.defineProperty(globalThis, 'performance', { configurable: true, value: { timeOrigin: WALL, now: () => nowMono } })
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: WALL })
  global.wx = wx
  page = makePage(isolatedDrillDef)
  page.onLoad({ mode: 'send-off' })
  const env = { wx, page, advance(ms) { nowMono += ms; t.mock.timers.tick(ms) } }

  env.page.onShow()
  await flush()
  await env.page.onOpenRoster({ currentTarget: { dataset: { slot: 1 } } })
  await env.page.onChooseSwimmerForSlot({ currentTarget: { dataset: { id: 'sw-rfail' } } })
  startOneSwimmerSingleRound(env, { periodMs: 60000, graceMs: 10000, reps: 2 })
  const s1 = env.page._session

  // Kick off in-flight session verification whose verifyAthlete will reject AFTER retirement.
  rejectNextSessionVerify = true
  const s1Verify = env.page._verifySessionAthletes(s1, { throwOnAuthChanged: true })
  await flush()
  assert.equal(verifyInjectCount, 1)
  assert.equal(typeof deferredVerifyReject, 'function')

  // Pause & finish, then fail retireSession once to enter retire_failed.
  env.page.onPause()
  env.page.onRequestFinish()
  env.page.onConfirmFinish()
  const origSet = env.wx.setStorageSync
  const slotPrefix = env.page._store.prefix
  let failRetire = true
  env.wx.setStorageSync = (k, v) => {
    if (failRetire && (k === slotPrefix + 'a' || k === slotPrefix + 'b') &&
      typeof v === 'string' && v.includes('"closed-drill-slot"')) {
      failRetire = false
      throw new Error('storage quota exceeded on retire')
    }
    return origSet(k, v)
  }
  env.page.onReturnToSetup()
  env.wx.setStorageSync = origSet
  assert.equal(env.page._saveFailureKind, 'retire_failed')

  // Retry retire succeeds -> MUST increment _sessionVerifyToken!
  const tokenBeforeRetry = env.page._sessionVerifyToken
  env.page.onRetrySave()
  assert.equal(env.page._saveFailureKind, '')
  assert.ok(env.page._sessionVerifyToken > tokenBeforeRetry, 'retire_failed retry success must bump _sessionVerifyToken')

  // Return to setup and rebind same athlete cleanly.
  env.page.onReturnToSetup()
  await env.page.onOpenRoster({ currentTarget: { dataset: { slot: 1 } } })
  await env.page.onChooseSwimmerForSlot({ currentTarget: { dataset: { id: 'sw-rfail' } } })
  const authRoundBeforeLate = env.page._authRound

  let handleAuthChangedCalls = 0
  let verifyAuthCalls = 0
  const origHandle = env.page._handleRosterAuthChanged.bind(env.page)
  const origVerifyAuth = env.page._verifyAuthorization.bind(env.page)
  env.page._handleRosterAuthChanged = (...args) => { handleAuthChangedCalls++; return origHandle(...args) }
  env.page._verifyAuthorization = (...args) => { verifyAuthCalls++; return origVerifyAuth(...args) }

  // Reject late S1 verification with genuine ROSTER_AUTH_CHANGED error -> enters catch, stopped by current() guard.
  const lateErr = new Error('俱乐部身份或队伍权限待重新核验。')
  lateErr.code = 'ROSTER_AUTH_CHANGED'
  deferredVerifyReject(lateErr)
  const s1Result = await s1Verify

  assert.equal(authChangedErrorCount, 1, 'ROSTER_AUTH_CHANGED rejection must actually have fired')
  assert.deepEqual(s1Result, { ok: false, authChanged: true }, 'catch block must exit cleanly via current() without rethrowing')
  assert.equal(handleAuthChangedCalls, 0, 'expired callback must NOT trigger _handleRosterAuthChanged')
  assert.equal(verifyAuthCalls, 0, 'expired callback must NOT trigger re-authorization')
  assert.equal(env.page._authRound, authRoundBeforeLate)
  assert.equal(env.page._auth.status, 'allowed')
  assert.equal(env.page._verifiedAthletes.has('sw-rfail'), true)
  assert.equal(env.page._revokedAthleteIds.has('sw-rfail'), false)
  assert.equal(env.page._canSeeName({ athleteId: 'sw-rfail', teamId: 't-1' }), true)
})

// --- v2.0.16 Round-8 Final Closure Counterexample Tests ---

test('P1-04 R8 page: all 3 extreme exit paths succeed cleanly via confirmed pure-in-memory modals with zero disk mutation and <=4 char buttons', async t => {
  // 1. First begin() non-prefix corrupt (_session === null, unconfirmed === true) -> hard fault modal (cancel/fail/confirm).
  await t.test('begin_non_prefix_corrupt', async st => {
    const env = mountDrill(st, { mode: 'send-off' }, { role: 'coach' })
    env.page.onShow()
    await flush()
    const origSet = env.wx.setStorageSync
    env.wx.setStorageSync = k => { origSet(k, '<<<CORRUPT_BEGIN>>>') }
    env.page.onStartDrill()
    env.wx.setStorageSync = origSet

    assert.equal(env.page._session, null)
    assert.equal(env.page._saveFailureKind, 'begin_failed')
    assert.equal(env.page._store.unconfirmed, true)
    assert.equal(env.page._store.protectionReason, 'corrupt')

    const modals = []
    env.wx.showModal = opts => modals.push(opts)
    const diskBefore = new Map(env.wx.memory)

    env.page.onBack()
    assert.equal(modals.length, 1)
    assert.equal(modals[0].confirmText, '确认放弃')
    assert.equal(modals[0].cancelText, '取消')
    modals[0].success({ confirm: false })
    assert.equal(env.wx.navs.length, 0)
    assert.equal(env.page._leaveModalOpen, false)

    env.page.onBack()
    assert.equal(modals.length, 2)
    modals[1].fail({ errMsg: 'modal failed' })
    assert.equal(env.page._leaveModalOpen, false)

    env.page.onBack()
    assert.equal(modals.length, 3)
    modals[2].success({ confirm: true })
    assert.equal(env.wx.navs.length, 1)
    assert.equal(env.page._saveFailureKind, '')
    assert.deepEqual(Array.from(env.wx.memory.entries()), Array.from(diskBefore.entries()))
  })

  // 2. Real archiveConflict -> archive disappears / corrupts (or reloadRequired) right before confirm discard -> independent 2nd pure-in-memory exit modal.
  for (const subcase of ['archive_missing', 'archive_corrupt', 'reload_required']) {
    await t.test('archive_conflict_' + subcase, async st => {
      const env = mountDrill(st, { mode: 'send-off' }, { role: 'coach' })
      env.page.onShow()
      await flush()
      startOneSwimmerSingleRound(env, { periodMs: 60000, graceMs: 10000, reps: 2 })
      const prefix = env.page._store.prefix
      const sid = env.page._session.state.id
      env.page.onPause()
      const oldRaw = env.wx.memory.get(prefix + 'a') || env.wx.memory.get(prefix + 'b')
      const oldDoc = JSON.parse(oldRaw)
      env.page.onRequestFinish()
      env.page.onConfirmFinish()
      const archKey = prefix + 'archive:' + sid
      env.page.onHide()
      env.page._store.close()
      env.page._store = null
      env.page._session = null

      env.wx.memory.set(prefix + 'a', JSON.stringify(oldDoc))
      env.wx.memory.delete(prefix + 'b')

      const modals = []
      env.wx.showModal = opts => modals.push(opts)
      env.page.onShow()
      await flush()
      assert.equal(env.page._store.archiveConflict, true)

      // First confirmation modal opens for archive conflict.
      env.page.onBack()
      assert.equal(modals.length, 1)
      assert.equal(modals[0].confirmText, '确认放弃')
      assert.equal(modals[0].cancelText, '先去导出')

      // Mutate disk right before user taps confirm on first modal.
      if (subcase === 'archive_missing') env.wx.memory.delete(archKey)
      else if (subcase === 'archive_corrupt') env.wx.memory.set(archKey, '{bad-archive')
      else env.wx.memory.set(prefix + 'b', '{new-unobserved-corrupt')
      const diskSnapshot = new Map(env.wx.memory)

      modals[0].success({ confirm: true })
      // Must NOT deadlock! Immediately opens independent second pure-in-memory confirmation modal.
      assert.equal(modals.length, 2, `${subcase} must open independent 2nd exit modal`)
      assert.equal(modals[1].confirmText, '确认放弃')
      assert.equal(modals[1].cancelText, '先去导出')
      assert.ok(env.page._session !== null)
      assert.equal(env.wx.navs.length, 0)

      modals[1].success({ confirm: true })
      assert.equal(env.page._session, null)
      assert.equal(env.page.data.phase, 'IDLE')
      assert.equal(env.wx.navs.length, 1)
      assert.deepEqual(Array.from(env.wx.memory.entries()), Array.from(diskSnapshot.entries()), 'zero disk writes allowed')
    })
  }

  // 3. Pending unconfirmed target slot replaced by valid higher-sequence snapshot -> hard fault modal exits cleanly without overwriting higher slot.
  await t.test('unconfirmed_replaced_by_higher_seq', async st => {
    const env = mountDrill(st, { mode: 'send-off' }, { role: 'coach' })
    env.page.onShow()
    await flush()
    startOneSwimmerSingleRound(env, { periodMs: 60000, graceMs: 10000, reps: 2 })
    const prefix = env.page._store.prefix
    const sid = env.page._session.state.id
    const cfg = env.page._session.state.config
    const bKey = prefix + 'b'

    const origSet = env.wx.setStorageSync
    let truncateOnce = true
    env.wx.setStorageSync = (k, v) => {
      if (truncateOnce && k === bKey) {
        truncateOnce = false
        origSet(k, v.slice(0, 12))
        return
      }
      return origSet(k, v)
    }
    env.page._session.state.revision++
    env.page._session.state.activeMs = 2000
    env.page._persist()
    env.wx.setStorageSync = origSet
    assert.equal(env.page._store.unconfirmed, true)

    // Replace Slot B with a valid seq=5 snapshot.
    const tmpMem = new Map()
    const tmpW = DrillStore.openDrillStore({
      getStorageSync: k => tmpMem.get(k) ?? '',
      getStorageInfoSync: () => ({ keys: Array.from(tmpMem.keys()) }),
      setStorageSync: (k, v) => tmpMem.set(k, v),
      removeStorageSync: k => tmpMem.delete(k)
    }, OWNER)
    const sHigh = Engine.createDrillSession({ id: sid, owner: OWNER, config: cfg, wallNow: WALL + 1000 })
    for (let i = 1; i <= 5; i++) {
      sHigh.state.revision = i
      sHigh.state.activeMs = i * 1000
      if (i === 1) assert.equal(tmpW.begin(sHigh).ok, true)
      else assert.equal(tmpW.save(sHigh).ok, true)
    }
    const highRaw = tmpMem.get(prefix + 'a')
    tmpW.close()
    assert.equal(JSON.parse(highRaw).sequence, 5)
    env.wx.memory.set(bKey, highRaw)

    env.page.onRetrySave()
    assert.equal(env.page._store.reloadRequired, true)
    assert.equal(env.page._store.protectionReason, 'newer_slot_detected')

    const modals = []
    env.wx.showModal = opts => modals.push(opts)
    const diskBefore = new Map(env.wx.memory)

    env.page.onBack()
    assert.equal(modals.length, 1)
    assert.equal(modals[0].confirmText, '确认放弃')
    modals[0].success({ confirm: true })
    assert.equal(env.page._session, null)
    assert.equal(env.page.data.phase, 'IDLE')
    assert.equal(env.wx.navs.length, 1)
    assert.equal(env.wx.memory.get(bKey), highRaw)
    assert.deepEqual(Array.from(env.wx.memory.entries()), Array.from(diskBefore.entries()))
  })
})

test('P1-05 R8 page: normal pause sudden foreign_owner, post-persist quota failure rollback, and mid-run _tick() guard never run timer', async t => {
  const spyAudioCalls = page => {
    const counts = { dispatchScheduledCues: 0, announceArrival: 0, configure: 0, setInterrupted: 0 }
    const cues = page._drillCues
    if (!cues) return counts
    for (const key of Object.keys(counts)) {
      if (typeof cues[key] === 'function') {
        const orig = cues[key].bind(cues)
        cues[key] = (...args) => { counts[key]++; return orig(...args) }
      }
    }
    return counts
  }

  // 1. Healthy PAUSED session -> disk slot suddenly replaced by foreign_owner -> onResume() blocks & leaves disk untouched.
  await t.test('pause_sudden_foreign_owner', async st => {
    const env = mountDrill(st, { mode: 'send-off' }, { role: 'coach' })
    env.page.onShow()
    await flush()
    startOneSwimmerSingleRound(env, { periodMs: 60000, graceMs: 10000, reps: 2 })
    env.advance(3000)
    env.page.onPause()
    assert.equal(env.page._store.writeProtected, false)
    assert.equal(env.page._store.review, false)
    assert.equal(env.page._session.state.phase, 'PAUSED')
    const pausedMeta = {
      phaseBeforePause: env.page._session.state.phaseBeforePause,
      pauseReason: env.page._session.state.pauseReason,
      pausedAtWall: env.page._session.state.pausedAtWall,
      frozenActiveMs: env.page._session.state.frozenActiveMs,
      activeMs: env.page._session.state.activeMs
    }
    assert.equal(pausedMeta.phaseBeforePause, 'RUNNING')
    assert.equal(pausedMeta.pauseReason, 'manual')
    assert.ok(Number.isSafeInteger(pausedMeta.pausedAtWall) && pausedMeta.pausedAtWall > 0)
    assert.equal(pausedMeta.activeMs, pausedMeta.frozenActiveMs)

    const bKey = env.page._store.prefix + 'b'
    const foreignRaw = JSON.stringify({
      schemaVersion: 1,
      sequence: 9,
      state: { owner: { account: 'foreign-acc', scope: 'foreign-club' } },
      blockCount: 0,
      tail: []
    })
    env.wx.memory.set(bKey, foreignRaw)

    const audioCounts = spyAudioCalls(env.page)
    env.page.onResume()
    assert.equal(env.page._store.review, true)
    assert.equal(env.page._store.session, null)
    assert.equal(env.page._tickTimer, null)
    assert.equal(env.page._session.state.phase, 'PAUSED')
    env.advance(5000)
    assert.equal(env.page._activeMs, pausedMeta.frozenActiveMs)
    assert.equal(env.page._session.state.phaseBeforePause, pausedMeta.phaseBeforePause)
    assert.equal(env.page._session.state.pauseReason, pausedMeta.pauseReason)
    assert.equal(env.page._session.state.pausedAtWall, pausedMeta.pausedAtWall)
    assert.equal(env.page._session.state.frozenActiveMs, pausedMeta.frozenActiveMs)
    assert.equal(env.page._session.state.activeMs, pausedMeta.activeMs)
    assert.deepEqual(audioCounts, { dispatchScheduledCues: 0, announceArrival: 0, configure: 0, setInterrupted: 0 })
    assert.equal(env.wx.memory.get(bKey), foreignRaw)
  })

  // 2. Post-_persist() quota failure rolls engine cleanly back to PAUSED with _tickTimer === null.
  await t.test('post_persist_failure_rollback', async st => {
    const env = mountDrill(st, { mode: 'send-off' }, { role: 'coach' })
    env.page.onShow()
    await flush()
    startOneSwimmerSingleRound(env, { periodMs: 60000, graceMs: 10000, reps: 2 })
    env.advance(4000)
    env.page.onPause()
    const pausedMeta = {
      phaseBeforePause: env.page._session.state.phaseBeforePause,
      pauseReason: env.page._session.state.pauseReason,
      pausedAtWall: env.page._session.state.pausedAtWall,
      frozenActiveMs: env.page._session.state.frozenActiveMs,
      activeMs: env.page._session.state.activeMs,
      revision: env.page._session.state.revision
    }
    assert.equal(pausedMeta.phaseBeforePause, 'RUNNING')
    assert.equal(pausedMeta.pauseReason, 'manual')
    assert.ok(Number.isSafeInteger(pausedMeta.pausedAtWall) && pausedMeta.pausedAtWall > 0)

    const audioCounts = spyAudioCalls(env.page)
    const origSet = env.wx.setStorageSync
    env.wx.setStorageSync = () => { throw new Error('storage quota exceeded') }
    env.page.onResume()
    env.wx.setStorageSync = origSet

    assert.equal(env.page._tickTimer, null)
    assert.equal(env.page._session.state.phase, 'PAUSED')
    assert.equal(env.page._session.state.phaseBeforePause, pausedMeta.phaseBeforePause)
    assert.equal(env.page._session.state.pauseReason, pausedMeta.pauseReason)
    assert.equal(env.page._session.state.pausedAtWall, pausedMeta.pausedAtWall)
    assert.equal(env.page._session.state.frozenActiveMs, pausedMeta.frozenActiveMs)
    assert.equal(env.page._session.state.activeMs, pausedMeta.activeMs)
    assert.equal(env.page._session.state.revision, pausedMeta.revision)
    env.advance(5000)
    assert.equal(env.page._activeMs, pausedMeta.frozenActiveMs)
    assert.deepEqual(audioCounts, { dispatchScheduledCues: 0, announceArrival: 0, configure: 0, setInterrupted: 0 })
  })

  // 3. Mid-run _tick() fallback guard stops timer & pauses silently if store enters review/detach mid-run.
  await t.test('tick_guard_stops_on_mid_run_fault', async st => {
    const env = mountDrill(st, { mode: 'send-off' }, { role: 'coach' })
    env.page.onShow()
    await flush()
    startOneSwimmerSingleRound(env, { periodMs: 60000, graceMs: 10000, reps: 2 })
    env.advance(2000)
    assert.ok(env.page._tickTimer !== null)
    const beforeMs = env.page._activeMs

    // Simulate store suddenly flagged with review / foreign_owner mid-run.
    const audioCounts = spyAudioCalls(env.page)
    const origStore = env.page._store
    env.page._store = { ...origStore, review: true, protectionReason: 'foreign_owner', session: null, close() { origStore.close() } }
    env.advance(100)

    assert.equal(env.page._tickTimer, null)
    assert.equal(env.page._session.state.phase, 'PAUSED')
    const pausedAt = env.page._activeMs
    env.advance(5000)
    assert.equal(env.page._activeMs, pausedAt)
    assert.equal(env.page._session.state.phaseBeforePause, 'RUNNING')
    assert.equal(env.page._session.state.pauseReason, 'storage-protected')
    assert.ok(Number.isSafeInteger(env.page._session.state.pausedAtWall) && env.page._session.state.pausedAtWall > 0)
    assert.equal(env.page._session.state.frozenActiveMs, pausedAt)
    assert.equal(env.page._session.state.activeMs, pausedAt)
    assert.deepEqual(audioCounts, { dispatchScheduledCues: 0, announceArrival: 0, configure: 0, setInterrupted: 0 })
    assert.ok(pausedAt >= beforeMs)
  })
})

test('P2-05 R8 page: definitive revocation clears binding/prefs, transient error keeps binding, and hung old export across hide->show->reauth never triggers recovery on new round', async t => {
  const roster = [
    { _id: 'sw-hist', name: '甲历史队员', teamId: 't-1', status: 'active' },
    { _id: 'sw-idle', name: '乙配置队员', teamId: 't-1', status: 'active' }
  ]

  // 1. Definitive revocation codes (SWIMMER_NOT_ACTIVE / TEAM_SCOPE_MISMATCH) clear slot & update prefs even during history-export recovery.
  for (const revCode of ['SWIMMER_NOT_ACTIVE', 'TEAM_SCOPE_MISMATCH']) {
    await t.test('definitive_' + revCode, async st => {
      const env = mountDrill(st, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'], roster })
      env.page.onShow()
      await flush()
      await env.page.onOpenRoster({ currentTarget: { dataset: { slot: 1 } } })
      await env.page.onChooseSwimmerForSlot({ currentTarget: { dataset: { id: 'sw-hist' } } })
      startOneSwimmerSingleRound(env, { periodMs: 60000, graceMs: 10000, reps: 1 })
      const histId = env.page._session.state.id
      env.page.onPause()
      env.page.onRequestFinish()
      env.page.onConfirmFinish()
      env.page.onReturnToSetup()

      env.page.onClearLaneRoster()
      await env.page.onOpenRoster({ currentTarget: { dataset: { slot: 1 } } })
      await env.page.onChooseSwimmerForSlot({ currentTarget: { dataset: { id: 'sw-idle' } } })
      const prefKey = env.page._store.prefix + 'preferences'
      assert.ok(env.wx.memory.get(prefKey).includes('sw-idle'))

      env.page.onOpenHistory()
      await env.page.onReadHistory({ currentTarget: { dataset: { id: histId } } })

      const origCloud = env.wx.cloud.callFunction
      env.wx.cloud.callFunction = opts => {
        if (opts.name === 'getSwimmerDetail' && opts.data?.swimmerId === 'sw-idle') {
          Promise.resolve({ result: { ok: false, error: { code: revCode, message: 'revoked' } } }).then(opts.success)
          return
        }
        return origCloud(opts)
      }
      env.wx.clipboard = ''
      await env.page.onCopySummary()
      await flush()
      await flush()
      await flush()
      env.wx.cloud.callFunction = origCloud

      assert.ok(env.wx.clipboard.includes('甲历史队员'))
      env.page.onCloseHistory()
      assert.equal(env.page._config.lanes[0].slots[0].athleteId, '', `${revCode} must clear slot binding`)
      assert.equal(env.wx.memory.get(prefKey).includes('sw-idle'), false, `${revCode} must update persisted preferences`)
      assert.equal(env.page.data.idleConfig.activeLane.slots[0].name, '1号')
    })
  }

  // 2. Transient network failure keeps binding and preferences untouched.
  await t.test('transient_keeps_binding', async st => {
    const env = mountDrill(st, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'], roster })
    env.page.onShow()
    await flush()
    await env.page.onOpenRoster({ currentTarget: { dataset: { slot: 1 } } })
    await env.page.onChooseSwimmerForSlot({ currentTarget: { dataset: { id: 'sw-hist' } } })
    startOneSwimmerSingleRound(env, { periodMs: 60000, graceMs: 10000, reps: 1 })
    const histId = env.page._session.state.id
    env.page.onPause()
    env.page.onRequestFinish()
    env.page.onConfirmFinish()
    env.page.onReturnToSetup()

    env.page.onClearLaneRoster()
    await env.page.onOpenRoster({ currentTarget: { dataset: { slot: 1 } } })
    await env.page.onChooseSwimmerForSlot({ currentTarget: { dataset: { id: 'sw-idle' } } })
    const prefKey = env.page._store.prefix + 'preferences'
    const origPrefRaw = env.wx.memory.get(prefKey)

    env.page.onOpenHistory()
    await env.page.onReadHistory({ currentTarget: { dataset: { id: histId } } })
    const origCloud = env.wx.cloud.callFunction
    env.wx.cloud.callFunction = opts => {
      if (opts.name === 'getSwimmerDetail' && opts.data?.swimmerId === 'sw-idle') {
        opts.fail({ errMsg: 'request:fail timeout' })
        return
      }
      return origCloud(opts)
    }
    env.wx.clipboard = ''
    await env.page.onCopySummary()
    await flush()
    await flush()
    await flush()
    env.wx.cloud.callFunction = origCloud

    env.page.onCloseHistory()
    assert.equal(env.page._config.lanes[0].slots[0].athleteId, 'sw-idle')
    assert.equal(env.wx.memory.get(prefKey), origPrefRaw)
    assert.equal(env.page.data.idleConfig.activeLane.slots[0].name, '1号')
  })

  // 3. Hung old export spanning onHide -> onShow -> re-auth MUST NOT trigger IDLE recovery on new auth round.
  await t.test('hung_export_crosses_hide_show_reauth', async st => {
    const env = mountDrill(st, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'], roster })
    env.page.onShow()
    await flush()
    await env.page.onOpenRoster({ currentTarget: { dataset: { slot: 1 } } })
    await env.page.onChooseSwimmerForSlot({ currentTarget: { dataset: { id: 'sw-hist' } } })
    startOneSwimmerSingleRound(env, { periodMs: 60000, graceMs: 10000, reps: 1 })
    const histId = env.page._session.state.id
    env.page.onPause()
    env.page.onRequestFinish()
    env.page.onConfirmFinish()
    env.page.onReturnToSetup()

    env.page.onClearLaneRoster()
    await env.page.onOpenRoster({ currentTarget: { dataset: { slot: 1 } } })
    await env.page.onChooseSwimmerForSlot({ currentTarget: { dataset: { id: 'sw-idle' } } })

    env.page.onOpenHistory()
    await env.page.onReadHistory({ currentTarget: { dataset: { id: histId } } })

    // Hold old export's clipboard write in flight (after _verifyAuthorization succeeded & set shouldRecoverIdleDisplay=true).
    let finishOldClipboard = null
    env.wx.setClipboardData = opts => {
      finishOldClipboard = () => {
        env.wx.clipboard = opts.data
        opts.success?.()
      }
    }
    const oldExportPromise = env.page.onCopySummary()
    await flush()
    await flush()
    await flush()
    assert.equal(typeof finishOldClipboard, 'function', 'old export must be suspended inside clipboard step')

    // Hide -> Show -> re-auth into a fresh epoch & _authRound.
    env.page.onHide()
    env.page.onShow()
    await flush()
    await flush()

    let recoveryCallsAfterReauth = 0
    let detailCallsAfterReauth = 0
    const origRecover = env.page._sanitizeAndReverifyBoundSlots.bind(env.page)
    env.page._sanitizeAndReverifyBoundSlots = (...args) => {
      recoveryCallsAfterReauth++
      return origRecover(...args)
    }
    const origCloud = env.wx.cloud.callFunction
    env.wx.cloud.callFunction = opts => {
      if (opts.name === 'getSwimmerDetail') detailCallsAfterReauth++
      return origCloud(opts)
    }

    // Complete the hung old export now -> MUST NOT invoke _sanitizeAndReverifyBoundSlots on new _auth!
    finishOldClipboard()
    await oldExportPromise
    await flush()
    await flush()

    assert.equal(recoveryCallsAfterReauth, 0, 'hung old export finally must NOT call _sanitizeAndReverifyBoundSlots on new auth round')
    assert.equal(detailCallsAfterReauth, 0, 'hung old export finally must NOT issue getSwimmerDetail on new auth round')
    env.wx.cloud.callFunction = origCloud
  })
})

// --- v2.0.16 Round-9 Final Closure Counterexample Tests ---

test('P1-04 R9 page: begin_failed + unconfirmed upgraded to archiveConflict exits via pure-in-memory confirmation with zero disk mutation', async t => {
  const env = mountDrill(t, { mode: 'send-off' }, { role: 'coach' })
  env.page.onShow()
  await flush()
  const prefix = env.page._store.prefix
  const aKey = prefix + 'a'

  // Simulate first begin() writing Slot A successfully, then readback throwing.
  const origSet = env.wx.setStorageSync
  const origGet = env.wx.getStorageSync
  let failNextReadbackOnA = false
  env.wx.setStorageSync = (k, v) => {
    origSet(k, v)
    if (k === aKey) failNextReadbackOnA = true
  }
  env.wx.getStorageSync = k => {
    if (failNextReadbackOnA && k === aKey) {
      failNextReadbackOnA = false
      throw new Error('simulated readback error on first begin')
    }
    return origGet(k)
  }
  env.page.onStartDrill()
  env.wx.setStorageSync = origSet
  env.wx.getStorageSync = origGet

  assert.equal(env.page._session, null)
  assert.equal(env.page._saveFailureKind, 'begin_failed')
  assert.equal(env.page._store.unconfirmed, true)

  const beginDoc = JSON.parse(env.wx.memory.get(aKey))
  const sid = beginDoc.state.id
  const archKey = prefix + 'archive:' + sid
  const idxKey = prefix + 'history-index'

  // Plant a complete conflicting same-ID FINISHED archive onto disk.
  const tmpMem = new Map()
  const tmpStore = DrillStore.openDrillStore({
    getStorageSync: k => tmpMem.get(k) ?? '',
    getStorageInfoSync: () => ({ keys: Array.from(tmpMem.keys()) }),
    setStorageSync: (k, v) => tmpMem.set(k, v),
    removeStorageSync: k => tmpMem.delete(k)
  }, OWNER)
  const archSess = Engine.createDrillSession({ id: sid, owner: OWNER, config: beginDoc.state.config, wallNow: WALL })
  archSess.state.revision = beginDoc.state.revision + 1
  archSess.state.activeMs = 15000
  archSess.state.phase = Engine.DRILL_PHASE.FINISHED
  assert.equal(tmpStore.begin(archSess).ok, true)
  assert.equal(tmpStore.archive(archSess).ok, true)
  const archRaw = tmpMem.get(archKey)
  const idxRaw = tmpMem.get(idxKey)
  tmpStore.close()
  env.wx.memory.set(archKey, archRaw)
  if (idxRaw) env.wx.memory.set(idxKey, idxRaw)

  // Retry escalates to archiveConflict while keeping _session === null and unconfirmed === true.
  env.page.onRetrySave()
  assert.equal(env.page._session, null)
  assert.equal(env.page._saveFailureKind, 'begin_failed')
  assert.equal(env.page._store.unconfirmed, true)
  assert.equal(env.page._store.archiveConflict, true)
  assert.equal(env.page._store.protectionReason, 'archive_conflict')

  const diskBefore = Array.from(env.wx.memory.entries())
  let writes = 0
  let deletes = 0
  env.wx.setStorageSync = (k, v) => { writes++; return origSet(k, v) }
  const origRemove = env.wx.removeStorageSync
  env.wx.removeStorageSync = k => { deletes++; return origRemove(k) }

  const modals = []
  env.wx.showModal = opts => modals.push(opts)

  env.page.onBack()
  assert.equal(modals.length, 1)
  assert.equal(modals[0].confirmText, '确认放弃')
  assert.equal(modals[0].cancelText, '取消')
  assert.ok(modals[0].confirmText.length <= 4 && modals[0].cancelText.length <= 4)

  modals[0].success({ confirm: false })
  assert.equal(env.wx.navs.length, 0)
  assert.equal(env.page._leaveModalOpen, false)

  env.page.onBack()
  assert.equal(modals.length, 2)
  modals[1].fail({ errMsg: 'modal failed' })
  assert.equal(env.page._leaveModalOpen, false)

  env.page.onBack()
  assert.equal(modals.length, 3)
  modals[2].success({ confirm: true })
  assert.equal(env.wx.navs.length, 1)
  assert.equal(env.page._session, null)
  assert.equal(env.page._saveFailureKind, '')
  assert.equal(writes, 0)
  assert.equal(deletes, 0)
  assert.equal(env.wx.memory.get(aKey), JSON.stringify(beginDoc))
  assert.equal(env.wx.memory.get(archKey), archRaw)
  assert.deepEqual(Array.from(env.wx.memory.entries()), diskBefore)
  env.wx.setStorageSync = origSet
  env.wx.removeStorageSync = origRemove
})

test('P1-04 R9 page: real archiveConflict with persistent read_error, empty string, or non-string alt slot opens independent pure-in-memory exit modal', async t => {
  for (const slotMode of ['throw_read_error', 'empty_string_slot', 'non_string_slot']) {
    await t.test(slotMode, async st => {
      const env = mountDrill(st, { mode: 'send-off' }, { role: 'coach' })
      env.page.onShow()
      await flush()
      startOneSwimmerSingleRound(env, { periodMs: 60000, graceMs: 10000, reps: 2 })
      const prefix = env.page._store.prefix
      const aKey = prefix + 'a'
      const bKey = prefix + 'b'
      const sid = env.page._session.state.id
      const archKey = prefix + 'archive:' + sid
      const idxKey = prefix + 'history-index'

      env.page.onPause()
      const oldRaw = env.wx.memory.get(aKey) || env.wx.memory.get(bKey)
      env.page.onRequestFinish()
      env.page.onConfirmFinish()
      env.page.onHide()
      env.page._store.close()
      env.page._store = null
      env.page._session = null

      env.wx.memory.set(aKey, oldRaw)
      const origGet = env.wx.getStorageSync
      if (slotMode === 'throw_read_error') {
        env.wx.memory.set(bKey, 'unreadable-placeholder')
        env.wx.getStorageSync = k => {
          if (k === bKey) throw new Error('persistent IO read_error on B')
          return origGet(k)
        }
      } else if (slotMode === 'empty_string_slot') {
        env.wx.memory.set(bKey, '')
      } else {
        env.wx.memory.set(bKey, { invalidType: true })
      }

      const modals = []
      env.wx.showModal = opts => modals.push(opts)
      env.page.onShow()
      await flush()

      assert.equal(env.page._store.archiveConflict, true)
      const dual = env.page._store.inspectDualSlots()
      assert.equal(dual.slots[1].status, 'read_error', `${slotMode} must remain protected as read_error, never absent`)
      assert.equal(dual.slots[1].existed, true)

      const origSet = env.wx.setStorageSync
      const origRemove = env.wx.removeStorageSync
      const origArch = env.wx.memory.get(archKey)
      const origIdx = env.wx.memory.get(idxKey)
      const diskBefore = Array.from(env.wx.memory.entries())
      let writes = 0
      let deletes = 0
      env.wx.setStorageSync = (k, v) => { writes++; return origSet(k, v) }
      env.wx.removeStorageSync = k => { deletes++; return origRemove(k) }

      env.page.onBack()
      assert.equal(modals.length, 1)
      assert.equal(modals[0].confirmText, '确认放弃')
      assert.equal(modals[0].cancelText, '先去导出')

      // Confirm first modal -> discardConflictedSession returns read_error -> opens independent 2nd modal!
      modals[0].success({ confirm: true })
      assert.equal(modals.length, 2, `${slotMode} must immediately open 2nd pure-in-memory confirmation modal`)
      assert.equal(modals[1].confirmText, '确认放弃')
      assert.equal(modals[1].cancelText, '先去导出')
      assert.ok(env.page._session !== null)
      assert.equal(env.wx.navs.length, 0)

      // Verify fail callback on 2nd modal resets _leaveModalOpen cleanly.
      modals[1].fail({ errMsg: 'modal failed' })
      assert.equal(env.page._leaveModalOpen, false)

      // Re-run and confirm both modals -> exits to IDLE cleanly with zero disk writes/deletes.
      env.page.onBack()
      assert.equal(modals.length, 3)
      modals[2].success({ confirm: true })
      assert.equal(modals.length, 4)
      modals[3].success({ confirm: true })

      assert.equal(env.page._session, null)
      assert.equal(env.page.data.phase, 'IDLE')
      assert.equal(env.wx.navs.length, 1)
      assert.equal(writes, 0)
      assert.equal(deletes, 0)
      assert.equal(env.wx.memory.get(aKey), oldRaw)
      assert.equal(env.wx.memory.get(archKey), origArch)
      assert.equal(env.wx.memory.get(idxKey), origIdx)
      assert.deepEqual(Array.from(env.wx.memory.entries()), diskBefore)
      env.wx.getStorageSync = origGet
      env.wx.setStorageSync = origSet
      env.wx.removeStorageSync = origRemove
    })
  }
})

test('P2-05 R9 page: multi-slot definitive revocation persists immediately before awaiting next slot, invokes recovery before clearing _exportRun, and treats SWIMMER_NOT_FOUND conservatively', async t => {
  const roster = [
    { _id: 'sw-hist', name: '甲历史队员', teamId: 't-1', status: 'active' },
    { _id: 'sw-a', name: '乙失权队员', teamId: 't-1', status: 'active' },
    { _id: 'sw-b', name: '丙保留队员', teamId: 't-1', status: 'active' }
  ]

  // 1. Multi-slot interruption during onHide and onUnload.
  for (const interrupt of ['onHide', 'onUnload']) {
    await t.test('immediate_persist_before_' + interrupt, async st => {
      const env = mountDrill(st, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'], roster })
      env.page.onShow()
      await flush()
      await env.page.onOpenRoster({ currentTarget: { dataset: { slot: 1 } } })
      await env.page.onChooseSwimmerForSlot({ currentTarget: { dataset: { id: 'sw-hist' } } })
      startOneSwimmerSingleRound(env, { periodMs: 60000, graceMs: 10000, reps: 1 })
      const histId = env.page._session.state.id
      env.page.onPause()
      env.page.onRequestFinish()
      env.page.onConfirmFinish()
      env.page.onReturnToSetup()

      env.page.onClearLaneRoster()
      env.page.onChangeSwimmerCount({ currentTarget: { dataset: { delta: 1 } } })
      await env.page.onOpenRoster({ currentTarget: { dataset: { slot: 1 } } })
      await env.page.onChooseSwimmerForSlot({ currentTarget: { dataset: { id: 'sw-a' } } })
      await env.page.onOpenRoster({ currentTarget: { dataset: { slot: 2 } } })
      await env.page.onChooseSwimmerForSlot({ currentTarget: { dataset: { id: 'sw-b' } } })
      const prefKey = env.page._store.prefix + 'preferences'
      assert.ok(env.wx.memory.get(prefKey).includes('sw-a'))
      assert.ok(env.wx.memory.get(prefKey).includes('sw-b'))

      env.page.onOpenHistory()
      await env.page.onReadHistory({ currentTarget: { dataset: { id: histId } } })

      // Confirm _sanitizeAndReverifyBoundSlots is triggered strictly inside _exportRun === run BEFORE _exportRun = null.
      let recoveryExportRunActive = null
      const origRecover = env.page._sanitizeAndReverifyBoundSlots.bind(env.page)
      env.page._sanitizeAndReverifyBoundSlots = (...args) => {
        if (args[1]?.displayRecoveryOnly) {
          recoveryExportRunActive = env.page._exportRun !== null
        }
        return origRecover(...args)
      }

      let finishLateB = null
      const origCloud = env.wx.cloud.callFunction
      env.wx.cloud.callFunction = opts => {
        if (opts.name === 'getSwimmerDetail' && opts.data?.swimmerId === 'sw-a') {
          Promise.resolve({ result: { ok: false, error: { code: 'SWIMMER_NOT_ACTIVE', message: 'revoked' } } }).then(opts.success)
          return
        }
        if (opts.name === 'getSwimmerDetail' && opts.data?.swimmerId === 'sw-b') {
          finishLateB = () => opts.success({ result: { ok: false, error: { code: 'SWIMMER_NOT_ACTIVE', message: 'late revoked' } } })
          return
        }
        return origCloud(opts)
      }

      await env.page.onCopySummary()
      assert.equal(recoveryExportRunActive, true, 'recovery must be called inside if (this._exportRun === run) before clearing _exportRun')
      assert.equal(env.page._exportRun, null, '_exportRun must be cleared synchronously after triggering recovery')

      for (let i = 0; i < 6 && !finishLateB; i++) await flush()
      assert.equal(typeof finishLateB, 'function', 'must be awaiting swimmer B after swimmer A revocation')

      // Even before onHide/onUnload, A must already be removed from disk preferences and B preserved!
      const midPref = env.wx.memory.get(prefKey)
      assert.equal(midPref.includes('sw-a'), false, 'A must be persisted as cleared before awaiting B')
      assert.equal(midPref.includes('sw-b'), true, 'B must remain preserved in disk preferences')

      // Interrupt with onHide() or onUnload() while B is still in flight.
      env.page[interrupt]()
      const afterInterruptPref = env.wx.memory.get(prefKey)
      assert.equal(afterInterruptPref.includes('sw-a'), false, `${interrupt}: A must stay cleared in disk preferences`)
      assert.equal(afterInterruptPref.includes('sw-b'), true, `${interrupt}: B must stay preserved in disk preferences`)

      // Late B callback after interrupt must not alter disk preferences.
      finishLateB()
      await flush()
      await flush()
      const finalPref = env.wx.memory.get(prefKey)
      assert.equal(finalPref.includes('sw-a'), false)
      assert.equal(finalPref.includes('sw-b'), true)
      env.wx.cloud.callFunction = origCloud
    })
  }

  // 2. SWIMMER_NOT_FOUND treated conservatively: hides display name only, keeps slot binding & disk preferences intact.
  await t.test('swimmer_not_found_conservative', async st => {
    const env = mountDrill(st, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'], roster })
    env.page.onShow()
    await flush()
    await env.page.onOpenRoster({ currentTarget: { dataset: { slot: 1 } } })
    await env.page.onChooseSwimmerForSlot({ currentTarget: { dataset: { id: 'sw-hist' } } })
    startOneSwimmerSingleRound(env, { periodMs: 60000, graceMs: 10000, reps: 1 })
    const histId = env.page._session.state.id
    env.page.onPause()
    env.page.onRequestFinish()
    env.page.onConfirmFinish()
    env.page.onReturnToSetup()

    env.page.onClearLaneRoster()
    await env.page.onOpenRoster({ currentTarget: { dataset: { slot: 1 } } })
    await env.page.onChooseSwimmerForSlot({ currentTarget: { dataset: { id: 'sw-b' } } })
    const prefKey = env.page._store.prefix + 'preferences'
    const origPrefRaw = env.wx.memory.get(prefKey)

    env.page.onOpenHistory()
    await env.page.onReadHistory({ currentTarget: { dataset: { id: histId } } })

    const origCloud = env.wx.cloud.callFunction
    env.wx.cloud.callFunction = opts => {
      if (opts.name === 'getSwimmerDetail' && opts.data?.swimmerId === 'sw-b') {
        Promise.resolve({ result: { ok: false, error: { code: 'SWIMMER_NOT_FOUND', message: 'Swimmer not found.' } } }).then(opts.success)
        return
      }
      return origCloud(opts)
    }
    env.wx.clipboard = ''
    await env.page.onCopySummary()
    await flush()
    await flush()
    await flush()
    env.wx.cloud.callFunction = origCloud

    assert.ok(env.wx.clipboard.includes('甲历史队员'))
    env.page.onCloseHistory()
    assert.equal(env.page._config.lanes[0].slots[0].athleteId, 'sw-b', 'SWIMMER_NOT_FOUND must preserve slot binding')
    assert.equal(env.wx.memory.get(prefKey), origPrefRaw, 'SWIMMER_NOT_FOUND must preserve disk preferences untouched')
    assert.equal(env.page._revokedAthleteIds.has('sw-b'), false, 'SWIMMER_NOT_FOUND must not mark athlete definitively revoked')
    assert.equal(env.page.data.idleConfig.activeLane.slots[0].name, '1号', 'SWIMMER_NOT_FOUND must hide display name in IDLE')
  })
})

// --- v2.0.16 Round-10 Final Closure Counterexample Tests ---

test('P1-04 R10 page: first begin() empty-string or non-string target slot exits cleanly via pure-in-memory confirmation with zero disk writes or deletes', async t => {
  for (const [caseName, plantedValue] of [
    ['begin_empty_string_slot', ''],
    ['begin_non_string_slot', { invalidSlot: true }]
  ]) {
    for (const exitFlow of ['direct_back', 'retry_then_switch']) {
      await t.test(`${caseName}_${exitFlow}`, async st => {
        const env = mountDrill(st, { mode: 'send-off' }, { role: 'coach' })
        env.page.onShow()
        await flush()
        const aKey = env.page._store.prefix + 'a'

        const origSet = env.wx.setStorageSync
        const origRemove = env.wx.removeStorageSync
        env.wx.setStorageSync = k => {
          if (k === aKey) origSet(k, plantedValue)
          else origSet(k, plantedValue)
        }
        env.page.onStartDrill()
        env.wx.setStorageSync = origSet

        assert.equal(env.page._session, null)
        assert.equal(env.page._saveFailureKind, 'begin_failed')
        assert.equal(env.page._store.unconfirmed, true)
        assert.equal(env.page._store.unconfirmedNonReplayable, true)
        assert.equal(env.page._store.protectionReason, 'invalid_slot_value')

        const dual = env.page._store.inspectDualSlots()
        assert.equal(dual.slots[0].existed, true)
        assert.equal(dual.slots[0].status, 'read_error')
        assert.equal(dual.slots[0].invalidSlotValue, true)

        let writes = 0
        let deletes = 0
        env.wx.setStorageSync = (k, v) => { writes++; return origSet(k, v) }
        env.wx.removeStorageSync = k => { deletes++; return origRemove(k) }
        const diskBefore = Array.from(env.wx.memory.entries())

        const modals = []
        env.wx.showModal = opts => modals.push(opts)

        if (exitFlow === 'retry_then_switch') {
          env.page.onRetrySave()
          assert.equal(env.page._store.protectionReason, 'invalid_slot_value')
          assert.equal(writes, 0)
          assert.equal(deletes, 0)
          env.page.onSwitchToTestTimer()
        } else {
          env.page.onBack()
        }

        assert.equal(modals.length, 1)
        assert.equal(modals[0].confirmText, '确认放弃')
        assert.equal(modals[0].cancelText, '取消')
        assert.ok(modals[0].confirmText.length <= 4 && modals[0].cancelText.length <= 4)

        modals[0].success({ confirm: true })
        assert.equal(env.wx.navs.length, 1)
        assert.equal(env.page._session, null)
        assert.equal(env.page._saveFailureKind, '')
        assert.equal(writes, 0)
        assert.equal(deletes, 0)
        assert.equal(env.wx.memory.has(aKey), true)
        assert.equal(env.wx.memory.get(aKey), plantedValue)
        assert.deepEqual(Array.from(env.wx.memory.entries()), diskBefore)

        env.wx.setStorageSync = origSet
        env.wx.removeStorageSync = origRemove
      })
    }
  }
})

test('P2-1 R10 page: _notifyLeaveBlocked and onManualNextSet handle wx.showModal fail callbacks and sync throws safely', async t => {
  // 1. _notifyLeaveBlocked via recoverable prefix-truncated begin_failed.
  for (const mode of ['fail_callback', 'sync_throw']) {
    await t.test('notify_leave_blocked_' + mode, async st => {
      const env = mountDrill(st, { mode: 'send-off' }, { role: 'coach' })
      env.page.onShow()
      await flush()

      const origSet = env.wx.setStorageSync
      let truncateOnce = true
      env.wx.setStorageSync = (k, v) => {
        if (truncateOnce && /:[ab]$/.test(k)) {
          truncateOnce = false
          origSet(k, v.slice(0, 12))
          return
        }
        origSet(k, v)
      }
      env.page.onStartDrill()
      env.wx.setStorageSync = origSet
      assert.equal(env.page._saveFailureKind, 'begin_failed')
      assert.equal(env.page._store.unconfirmed, true)
      assert.equal(env.page._store.unconfirmedNonReplayable, false)

      const toastsBefore = env.wx.toasts.length
      env.wx.showModal = opts => {
        if (mode === 'sync_throw') throw new Error('showModal exploded')
        opts.fail?.({ errMsg: 'showModal:fail' })
      }
      assert.doesNotThrow(() => env.page.onBack())
      assert.ok(env.wx.toasts.length > toastsBefore)
      assert.equal(env.wx.navs.length, 0)
      assert.equal(env.page._leaveModalOpen, false)
      assert.equal(env.page._store.unconfirmed, true)
    })
  }

  // 2. onManualNextSet in RUNNING with 2 sets.
  for (const mode of ['fail_callback', 'sync_throw']) {
    await t.test('manual_next_set_' + mode, async st => {
      const env = mountDrill(st, { mode: 'send-off' }, { role: 'coach' })
      env.page.onShow()
      await flush()
      env.page.onAddSet()
      env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
      env.page.onStartDrill()
      env.advance(1000)
      assert.equal(env.page.data.phase, 'RUNNING')
      assert.equal(env.page._session.state.lanes[0].setIndex, 0)

      const toastsBefore = env.wx.toasts.length
      env.wx.showModal = opts => {
        if (mode === 'sync_throw') throw new Error('showModal exploded')
        opts.fail?.({ errMsg: 'showModal:fail' })
      }
      assert.doesNotThrow(() => env.page.onManualNextSet())
      assert.ok(env.wx.toasts.length > toastsBefore)
      assert.equal(env.page._session.state.lanes[0].setIndex, 0)
      assert.equal(env.page.data.phase, 'RUNNING')
      assert.equal(env.page._leaveModalOpen, false)
    })
  }
})

test('P2-04 R10 fixture: mountDrill restores absent global.wx and performance descriptor even when onLoad or onUnload throws', t => {
  const outerWxSnap = snapshotDescriptor(global, 'wx')
  const outerPerfSnap = snapshotDescriptor(globalThis, 'performance')
  const origOnLoad = drillPageDef.onLoad
  try {
    delete global.wx
    const baselinePerfDesc = Object.getOwnPropertyDescriptor(globalThis, 'performance')

    // Case 1: onLoad throws.
    const hooks1 = []
    const fakeT1 = { after(fn) { hooks1.push(fn) }, mock: t.mock }
    drillPageDef.onLoad = () => { throw new Error('onLoad boom') }
    try {
      assert.throws(() => mountDrill(fakeT1, { mode: 'send-off' }, { role: 'coach' }), /onLoad boom/)
    } finally {
      drillPageDef.onLoad = origOnLoad
    }
    assert.equal(hooks1.length, 1)
    for (const fn of hooks1) fn()
    assert.equal(Object.prototype.hasOwnProperty.call(global, 'wx'), false, 'temporary global.wx must be deleted when originally absent')
    assert.deepEqual(Object.getOwnPropertyDescriptor(globalThis, 'performance'), baselinePerfDesc)
    t.mock.timers.reset()

    // Case 2: onUnload throws.
    const hooks2 = []
    const fakeT2 = { after(fn) { hooks2.push(fn) }, mock: t.mock }
    const env = mountDrill(fakeT2, { mode: 'send-off' }, { role: 'coach' })
    assert.equal(Object.prototype.hasOwnProperty.call(global, 'wx'), true)
    env.page.onUnload = () => { throw new Error('onUnload boom') }
    assert.throws(() => {
      for (const fn of hooks2) fn()
    }, /onUnload boom/)
    assert.equal(Object.prototype.hasOwnProperty.call(global, 'wx'), false, 'temporary global.wx must be deleted even after onUnload throws')
    assert.deepEqual(Object.getOwnPropertyDescriptor(globalThis, 'performance'), baselinePerfDesc)
    t.mock.timers.reset()
  } finally {
    drillPageDef.onLoad = origOnLoad
    restoreDescriptor(outerPerfSnap)
    restoreDescriptor(outerWxSnap)
    t.mock.timers.reset()
  }
})

test('P2-05 R10 page: concurrent periodic re-auth upgraded by history export skips normal verify and SWIMMER_NOT_FOUND stays conservative everywhere', async t => {
  const roster = [
    { _id: 'sw-hist', name: '甲历史队员', teamId: 't-1', status: 'active' },
    { _id: 'sw-idle', name: '乙配置队员', teamId: 't-1', status: 'active' }
  ]

  // 1. Concurrent 60s periodic re-auth (skipAutoVerify: false) overlapped by history export (skipAutoVerify: true).
  await t.test('concurrent_periodic_auth_and_history_export', async st => {
    const env = mountDrill(st, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'], roster })
    env.page.onShow()
    await flush()
    await env.page.onOpenRoster({ currentTarget: { dataset: { slot: 1 } } })
    await env.page.onChooseSwimmerForSlot({ currentTarget: { dataset: { id: 'sw-hist' } } })
    startOneSwimmerSingleRound(env, { periodMs: 60000, graceMs: 10000, reps: 1 })
    const histId = env.page._session.state.id
    env.page.onPause()
    env.page.onRequestFinish()
    env.page.onConfirmFinish()
    env.page.onReturnToSetup()

    env.page.onClearLaneRoster()
    await env.page.onOpenRoster({ currentTarget: { dataset: { slot: 1 } } })
    await env.page.onChooseSwimmerForSlot({ currentTarget: { dataset: { id: 'sw-idle' } } })
    const prefKey = env.page._store.prefix + 'preferences'
    const origPrefRaw = env.wx.memory.get(prefKey)

    env.page.onOpenHistory()
    await env.page.onReadHistory({ currentTarget: { dataset: { id: histId } } })

    let normalVerifyCalls = 0
    let displayRecoveryCalls = 0
    const origSanitize = env.page._sanitizeAndReverifyBoundSlots.bind(env.page)
    env.page._sanitizeAndReverifyBoundSlots = (auth, opts) => {
      if (opts?.displayRecoveryOnly) displayRecoveryCalls++
      else normalVerifyCalls++
      return origSanitize(auth, opts)
    }

    let holdNextContext = true
    let releaseContext = null
    let heldContextCalls = 0
    const origCloud = env.wx.cloud.callFunction
    env.wx.cloud.callFunction = opts => {
      if (holdNextContext && opts.name === 'getUserContext') {
        holdNextContext = false
        heldContextCalls++
        releaseContext = () => origCloud(opts)
        return
      }
      if (opts.name === 'getSwimmerDetail' && opts.data?.swimmerId === 'sw-idle') {
        Promise.resolve({ result: { ok: false, error: { code: 'SWIMMER_NOT_FOUND', message: 'Swimmer not found.' } } }).then(opts.success)
        return
      }
      return origCloud(opts)
    }

    // Trigger 60s periodic re-auth (skipAutoVerify: false) and hold its getUserContext call.
    env.advance(60000)
    assert.equal(heldContextCalls, 1)
    assert.equal(typeof releaseContext, 'function')
    const sharedPromise = env.page._authorization
    assert.ok(sharedPromise)
    assert.equal(env.page._authorizationMeta.skipAutoVerify, false)

    // Before periodic auth resolves, start history export (skipAutoVerify: true) -> must share and upgrade meta!
    env.wx.clipboard = ''
    const exportPromise = env.page.onCopySummary()
    assert.equal(env.page._authorization, sharedPromise, 'history export must reuse in-flight authorization promise')
    assert.equal(env.page._authorizationMeta.skipAutoVerify, true, 'shared auth meta must upgrade to skipAutoVerify=true')

    // Release periodic auth and finish export.
    releaseContext()
    await exportPromise
    for (let i = 0; i < 6; i++) await flush()
    env.wx.cloud.callFunction = origCloud

    assert.equal(normalVerifyCalls, 0, 'periodic auth must NOT kick off normal _sanitizeAndReverifyBoundSlots')
    assert.equal(displayRecoveryCalls, 1, 'history export must perform exactly 1 displayRecoveryOnly pass')
    assert.ok(env.wx.clipboard.includes('甲历史队员'))
    env.page.onCloseHistory()
    assert.equal(env.page._config.lanes[0].slots[0].athleteId, 'sw-idle')
    assert.equal(env.wx.memory.get(prefKey), origPrefRaw)
    assert.equal(env.page._revokedAthleteIds.has('sw-idle'), false)
    assert.equal(env.page.data.idleConfig.activeLane.slots[0].name, '1号')
  })

  // 2. Non-displayRecoveryOnly IDLE re-verification also keeps binding on SWIMMER_NOT_FOUND / NOT_FOUND / TEAM_NOT_FOUND, while clearing on SWIMMER_NOT_ACTIVE.
  for (const code of ['SWIMMER_NOT_FOUND', 'NOT_FOUND', 'TEAM_NOT_FOUND']) {
    await t.test('normal_reverify_conservative_' + code, async st => {
      const env = mountDrill(st, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'], roster })
      env.page.onShow()
      await flush()
      await env.page.onOpenRoster({ currentTarget: { dataset: { slot: 1 } } })
      await env.page.onChooseSwimmerForSlot({ currentTarget: { dataset: { id: 'sw-idle' } } })
      const prefKey = env.page._store.prefix + 'preferences'
      const origPrefRaw = env.wx.memory.get(prefKey)

      const origCloud = env.wx.cloud.callFunction
      env.wx.cloud.callFunction = opts => {
        if (opts.name === 'getSwimmerDetail' && opts.data?.swimmerId === 'sw-idle') {
          Promise.resolve({ result: { ok: false, error: { code, message: 'ambiguous lookup' } } }).then(opts.success)
          return
        }
        return origCloud(opts)
      }
      await env.page._sanitizeAndReverifyBoundSlots(env.page._auth)
      env.wx.cloud.callFunction = origCloud

      assert.equal(env.page._config.lanes[0].slots[0].athleteId, 'sw-idle', `${code} must preserve slot binding`)
      assert.equal(env.wx.memory.get(prefKey), origPrefRaw, `${code} must preserve disk preferences`)
      assert.equal(env.page._revokedAthleteIds.has('sw-idle'), false)
      assert.equal(env.page.data.idleConfig.activeLane.slots[0].name, '1号')
    })
  }
})

// --- v2.0.16 Round-11 Final Closure Counterexample Tests ---

test('P2-R10-02 R11 page: normal 60s periodic reverify preserves binding/prefs on team:null and timeout/outer ok:false while clearing definitive revocation', async t => {
  const roster = [
    { _id: 'sw-idle', name: '乙周期核验队员', teamId: 't-1', status: 'active' }
  ]

  // Scenario A: real getSwimmerDetail shape returns ok:true with team:null (transient DB read error).
  await t.test('team_null_periodic', async st => {
    const env = mountDrill(st, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'], roster })
    env.page.onShow()
    await flush()
    await env.page.onOpenRoster({ currentTarget: { dataset: { slot: 1 } } })
    await env.page.onChooseSwimmerForSlot({ currentTarget: { dataset: { id: 'sw-idle' } } })
    const prefKey = env.page._store.prefix + 'preferences'
    const origPrefRaw = env.wx.memory.get(prefKey)
    assert.ok(env.page.data.idleConfig.activeLane.slots[0].name.includes('乙周期核验队员'))

    const origCloud = env.wx.cloud.callFunction
    env.wx.cloud.callFunction = opts => {
      if (opts.name === 'getSwimmerDetail' && opts.data?.swimmerId === 'sw-idle') {
        Promise.resolve({
          result: {
            ok: true,
            swimmer: { _id: 'sw-idle', clubId: OWNER.scope, teamId: 't-1', name: '乙周期核验队员', status: 'active' },
            club: { _id: OWNER.scope, status: 'active' },
            team: null,
            trainingLinkStats: null,
            context: { currentClubId: OWNER.scope, role: 'coach', status: 'active', teamIds: ['t-1'] }
          }
        }).then(opts.success)
        return
      }
      return origCloud(opts)
    }

    env.advance(60000)
    for (let i = 0; i < 8; i++) await flush()
    env.wx.cloud.callFunction = origCloud

    assert.equal(env.page._config.lanes[0].slots[0].athleteId, 'sw-idle')
    assert.equal(env.page._config.lanes[0].slots[0].teamId, 't-1')
    assert.equal(env.wx.memory.get(prefKey), origPrefRaw)
    assert.equal(env.page._revokedAthleteIds.has('sw-idle'), false)
    assert.equal(env.page.data.idleConfig.activeLane.slots[0].name, '1号')
    assert.equal(JSON.stringify(env.page.data).includes('乙周期核验队员'), false)
  })

  // Scenario B: request timeout wrapped by cloud.js as outer ok:false while follow-up identity recheck succeeds.
  await t.test('timeout_outer_ok_false_periodic', async st => {
    const env = mountDrill(st, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'], roster })
    env.page.onShow()
    await flush()
    await env.page.onOpenRoster({ currentTarget: { dataset: { slot: 1 } } })
    await env.page.onChooseSwimmerForSlot({ currentTarget: { dataset: { id: 'sw-idle' } } })
    const prefKey = env.page._store.prefix + 'preferences'
    const origPrefRaw = env.wx.memory.get(prefKey)

    const origCloud = env.wx.cloud.callFunction
    let detailFailed = false
    let identityAfterDetail = 0
    env.wx.cloud.callFunction = opts => {
      if (opts.name === 'getSwimmerDetail' && opts.data?.swimmerId === 'sw-idle') {
        detailFailed = true
        opts.fail({ errMsg: 'request:fail timeout' })
        return
      }
      if (detailFailed && opts.name === 'getUserContext') identityAfterDetail++
      return origCloud(opts)
    }

    env.advance(60000)
    for (let i = 0; i < 8; i++) await flush()
    env.wx.cloud.callFunction = origCloud

    assert.equal(detailFailed, true)
    assert.ok(identityAfterDetail >= 1, 'follow-up identity recheck must have run and succeeded')
    assert.equal(env.page._config.lanes[0].slots[0].athleteId, 'sw-idle')
    assert.equal(env.page._config.lanes[0].slots[0].teamId, 't-1')
    assert.equal(env.wx.memory.get(prefKey), origPrefRaw)
    assert.equal(env.page._revokedAthleteIds.has('sw-idle'), false)
    assert.equal(env.page.data.idleConfig.activeLane.slots[0].name, '1号')
    assert.equal(JSON.stringify(env.page.data).includes('乙周期核验队员'), false)
  })

  // Scenario C: definitive revocation codes still immediately clear slot and persist updated preferences on normal 60s reverify.
  for (const revCode of ['SWIMMER_NOT_ACTIVE', 'TEAM_SCOPE_MISMATCH']) {
    await t.test('definitive_periodic_' + revCode, async st => {
      const env = mountDrill(st, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'], roster })
      env.page.onShow()
      await flush()
      await env.page.onOpenRoster({ currentTarget: { dataset: { slot: 1 } } })
      await env.page.onChooseSwimmerForSlot({ currentTarget: { dataset: { id: 'sw-idle' } } })
      const prefKey = env.page._store.prefix + 'preferences'
      assert.ok(env.wx.memory.get(prefKey).includes('sw-idle'))

      const origCloud = env.wx.cloud.callFunction
      env.wx.cloud.callFunction = opts => {
        if (opts.name === 'getSwimmerDetail' && opts.data?.swimmerId === 'sw-idle') {
          Promise.resolve({ result: { ok: false, error: { code: revCode, message: 'revoked' } } }).then(opts.success)
          return
        }
        return origCloud(opts)
      }

      env.advance(60000)
      for (let i = 0; i < 8; i++) await flush()
      env.wx.cloud.callFunction = origCloud

      assert.equal(env.page._config.lanes[0].slots[0].athleteId, '')
      assert.equal(env.wx.memory.get(prefKey).includes('sw-idle'), false)
      assert.equal(env.page._revokedAthleteIds.has('sw-idle'), true)
      assert.equal(env.page.data.idleConfig.activeLane.slots[0].name, '1号')
    })
  }
})

test('P2-R10-03 R11 page: concurrent export team contraction purges revoked team binding immediately and blocks carrying it into new session', async t => {
  const roster = [
    { _id: 'sw-a', name: '甲一队队员', teamId: 't-1', status: 'active' },
    { _id: 'sw-b', name: '乙二队队员', teamId: 't-2', status: 'active' }
  ]

  await t.test('concurrent_export_team_contraction', async st => {
    const env = mountDrill(st, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1', 't-2'], roster })
    let serverTeamIds = ['t-1', 't-2']
    let holdNextContext = false
    let releaseContext = null
    const baseCloud = env.wx.cloud.callFunction
    env.wx.cloud.callFunction = opts => {
      const dispatch = () => {
        const ctx = { currentClubId: OWNER.scope, role: 'coach', status: 'active', teamIds: serverTeamIds.slice() }
        const teams = serverTeamIds.map(id => ({ _id: id, clubId: OWNER.scope, teamName: '队伍 ' + id, status: 'active' }))
        if (opts.name === 'getUserContext') {
          Promise.resolve({
            result: {
              ok: true,
              currentMode: 'club',
              user: { _id: OWNER.account, currentClubId: OWNER.scope, status: 'active' },
              club: { _id: OWNER.scope, status: 'active' },
              member: { clubId: OWNER.scope, status: 'active', role: 'coach', teamIds: serverTeamIds.slice() },
              context: ctx
            }
          }).then(opts.success)
          return
        }
        if (opts.name === 'listTeams') {
          Promise.resolve({ result: { ok: true, teams } }).then(opts.success)
          return
        }
        if (opts.name === 'listSwimmers') {
          Promise.resolve({
            result: {
              ok: true,
              swimmers: roster.filter(r => r.teamId === opts.data.teamId).map(r => ({ ...r, clubId: OWNER.scope })),
              hasMore: false,
              nextCursor: '',
              context: { ...ctx, currentTeamId: opts.data.teamId }
            }
          }).then(opts.success)
          return
        }
        if (opts.name === 'getSwimmerDetail') {
          const found = roster.find(r => r._id === opts.data.swimmerId)
          Promise.resolve({
            result: found && serverTeamIds.includes(found.teamId)
              ? { ok: true, swimmer: { ...found, clubId: OWNER.scope }, team: teams.find(tm => tm._id === found.teamId), context: ctx }
              : { ok: false, error: { code: 'TEAM_SCOPE_MISMATCH', message: 'team revoked' } }
          }).then(opts.success)
          return
        }
        return baseCloud(opts)
      }
      if (holdNextContext && opts.name === 'getUserContext') {
        holdNextContext = false
        releaseContext = dispatch
        return
      }
      return dispatch()
    }

    env.page.onShow()
    await flush()

    // Create 1 archived history session with athlete A (t-1).
    await env.page.onOpenRoster({ currentTarget: { dataset: { slot: 1 } } })
    await env.page.onChooseSwimmerForSlot({ currentTarget: { dataset: { id: 'sw-a' } } })
    startOneSwimmerSingleRound(env, { periodMs: 60000, graceMs: 10000, reps: 1 })
    const histId = env.page._session.state.id
    env.page.onPause()
    env.page.onRequestFinish()
    env.page.onConfirmFinish()
    env.page.onReturnToSetup()

    // In IDLE, bind athlete B belonging to team t-2.
    env.page.onClearLaneRoster()
    env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
    await env.page.onOpenRoster({ currentTarget: { dataset: { slot: 1 } } })
    env.page.onRosterTeam({ detail: { value: 1 } })
    await flush()
    await env.page.onChooseSwimmerForSlot({ currentTarget: { dataset: { id: 'sw-b' } } })
    const prefKey = env.page._store.prefix + 'preferences'
    assert.equal(env.page._config.lanes[0].slots[0].athleteId, 'sw-b')
    assert.equal(env.page._config.lanes[0].slots[0].teamId, 't-2')
    assert.ok(env.wx.memory.get(prefKey).includes('sw-b'))
    const revBefore = env.page._configRevision
    const bindVerBefore = env.page._getSlotBindVersion(1, 1)

    // Open history and load archived session.
    env.page.onOpenHistory()
    await env.page.onReadHistory({ currentTarget: { dataset: { id: histId } } })
    assert.equal(env.page.data.historyOpen, true)

    // Team scope shrinks to ['t-1'] (same account & club); overlap 60s periodic auth with history export!
    serverTeamIds = ['t-1']
    holdNextContext = true
    env.advance(60000)
    assert.equal(typeof releaseContext, 'function')
    const sharedPromise = env.page._authorization
    assert.ok(sharedPromise)
    assert.equal(env.page._authorizationMeta.skipAutoVerify, false)

    env.wx.clipboard = ''
    const exportPromise = env.page.onCopySummary()
    assert.equal(env.page._authorization, sharedPromise)
    assert.equal(env.page._authorizationMeta.skipAutoVerify, true)

    releaseContext()
    await exportPromise
    for (let i = 0; i < 6; i++) await flush()

    // (1) History export aborted and history modal closed.
    assert.equal(env.wx.clipboard, '')
    assert.equal(env.page.data.exporting, false)
    assert.equal(env.page.data.historyOpen, false)
    assert.equal(env.page._historySession, null)
    // (2) B immediately cleared from IDLE config, versions bumped, removed from _verifiedAthletes, view refreshed.
    assert.equal(env.page._config.lanes[0].slots[0].athleteId, '')
    assert.equal(env.page._config.lanes[0].slots[0].teamId, '')
    assert.equal(env.page._config.lanes[0].slots[0].name, '1号')
    assert.ok(env.page._configRevision > revBefore)
    assert.ok(env.page._getSlotBindVersion(1, 1) > bindVerBefore)
    assert.equal(env.page._verifiedAthletes.has('sw-b'), false)
    assert.equal(env.page.data.idleConfig.activeLane.slots[0].name, '1号')
    assert.equal(JSON.stringify(env.page.data).includes('乙二队队员'), false)
    // (3) Disk preferences immediately updated without B in saved config slots.
    const updatedPrefRaw = env.wx.memory.get(prefKey)
    assert.equal(updatedPrefRaw.includes('sw-b'), false)
    assert.equal(updatedPrefRaw.includes('乙二队队员'), false)
    const updatedPref = JSON.parse(updatedPrefRaw)
    assert.equal(JSON.stringify(updatedPref.config).includes('t-2'), false)
    assert.deepEqual(updatedPref.config.lanes[0].slots[0], { slotNo: 1, athleteId: '', name: '1号', teamId: '' })

    // (4) Immediately start a new session and record a touch -> zero B info in session snapshot or records.
    env.page.onStartDrill()
    assert.ok(env.page._session !== null)
    env.advance(5000)
    env.page.onPrimaryTouchStart({ touches: [{ identifier: 1, clientX: 100, clientY: 500 }] })
    env.page.onPrimaryTouchEnd({ touches: [], changedTouches: [{ identifier: 1, clientX: 100, clientY: 500 }] })
    env.advance(200)
    assert.equal(env.page._session.records.length, 1)

    const sessionDump = JSON.stringify(env.page._session)
    assert.equal(sessionDump.includes('sw-b'), false)
    assert.equal(sessionDump.includes('t-2'), false)
    assert.equal(sessionDump.includes('乙二队队员'), false)

    const slotARaw = env.wx.memory.get(env.page._store.prefix + 'a') || ''
    const slotBRaw = env.wx.memory.get(env.page._store.prefix + 'b') || ''
    assert.equal((slotARaw + slotBRaw).includes('sw-b'), false)
    assert.equal((slotARaw + slotBRaw).includes('t-2'), false)
  })

  await t.test('onStartDrill_local_fallback_guard', async st => {
    const env = mountDrill(st, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1', 't-2'], roster })
    env.page.onShow()
    await flush()
    env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
    await env.page.onOpenRoster({ currentTarget: { dataset: { slot: 1 } } })
    env.page.onRosterTeam({ detail: { value: 1 } })
    await flush()
    await env.page.onChooseSwimmerForSlot({ currentTarget: { dataset: { id: 'sw-b' } } })
    const prefKey = env.page._store.prefix + 'preferences'
    assert.ok(env.wx.memory.get(prefKey).includes('sw-b'))

    // Start Session 1 while B is permitted, then shrink local _auth teams to ['t-1'] only during Session 1.
    env.page.onStartDrill()
    env.page._auth = {
      status: 'allowed',
      account: OWNER.account,
      scope: OWNER.scope,
      role: 'coach',
      teamScope: ['t-1'],
      teams: [{ id: 't-1', name: '队伍 t-1' }]
    }
    env.page.onPause()
    env.page.onRequestFinish()
    env.page.onConfirmFinish()
    env.page.onReturnToSetup()
    assert.equal(env.page._session, null)
    // Simulate residual stale t-2 binding remaining before onStartDrill()!
    assert.equal(env.page._config.lanes[0].slots[0].athleteId, 'sw-b')

    env.page.onStartDrill()
    assert.equal(env.page._config.lanes[0].slots[0].athleteId, '')
    assert.equal(env.wx.memory.get(prefKey).includes('sw-b'), false)
    assert.ok(env.page._session !== null)
    env.advance(5000)
    env.page.onPrimaryTouchStart({ touches: [{ identifier: 1, clientX: 100, clientY: 500 }] })
    env.page.onPrimaryTouchEnd({ touches: [], changedTouches: [{ identifier: 1, clientX: 100, clientY: 500 }] })
    env.advance(200)
    assert.equal(env.page._session.records.length, 1)
    assert.equal(JSON.stringify(env.page._session).includes('sw-b'), false)
    assert.equal(JSON.stringify(env.page._session).includes('t-2'), false)
  })
})

// --- v2.0.16 Round-12 Final Closure Counterexample Tests ---

test('P2-R11-02 R12 page: pending unconfirmed first begin blocks replay and activation after team contraction and exits safely via in-memory modal', async t => {
  const roster = [
    { _id: 'sw-a', name: '甲一队队员', teamId: 't-1', status: 'active' },
    { _id: 'sw-b', name: '乙二队队员', teamId: 't-2', status: 'active' }
  ]

  function setupDynamicAuth(env, getTeams) {
    const baseCloud = env.wx.cloud.callFunction
    env.wx.cloud.callFunction = opts => {
      const teamIds = getTeams()
      const ctx = { currentClubId: OWNER.scope, role: 'coach', status: 'active', teamIds: teamIds.slice() }
      const teams = teamIds.map(id => ({ _id: id, clubId: OWNER.scope, teamName: '队伍 ' + id, status: 'active' }))
      if (opts.name === 'getUserContext') {
        Promise.resolve({
          result: {
            ok: true,
            currentMode: 'club',
            user: { _id: OWNER.account, currentClubId: OWNER.scope, status: 'active' },
            club: { _id: OWNER.scope, status: 'active' },
            member: { clubId: OWNER.scope, status: 'active', role: 'coach', teamIds: teamIds.slice() },
            context: ctx
          }
        }).then(opts.success)
        return
      }
      if (opts.name === 'listTeams') {
        Promise.resolve({ result: { ok: true, teams } }).then(opts.success)
        return
      }
      if (opts.name === 'listSwimmers') {
        Promise.resolve({
          result: {
            ok: true,
            swimmers: roster.filter(r => r.teamId === opts.data.teamId).map(r => ({ ...r, clubId: OWNER.scope })),
            hasMore: false,
            nextCursor: '',
            context: { ...ctx, currentTeamId: opts.data.teamId }
          }
        }).then(opts.success)
        return
      }
      if (opts.name === 'getSwimmerDetail') {
        const found = roster.find(r => r._id === opts.data.swimmerId)
        Promise.resolve({
          result: found && teamIds.includes(found.teamId)
            ? { ok: true, swimmer: { ...found, clubId: OWNER.scope }, team: teams.find(tm => tm._id === found.teamId), context: ctx }
            : { ok: false, error: { code: 'TEAM_SCOPE_MISMATCH', message: 'team revoked' } }
        }).then(opts.success)
        return
      }
      return baseCloud(opts)
    }
  }

  // Subtest 1: transient empty readback -> team contraction -> onRetrySave refused -> onBack pure-in-memory exit.
  await t.test('transient_empty_then_team_contraction_blocks_retry_and_allows_memory_exit', async st => {
    const env = mountDrill(st, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1', 't-2'], roster })
    let serverTeamIds = ['t-1', 't-2']
    setupDynamicAuth(env, () => serverTeamIds)
    env.page.onShow()
    await flush()

    env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
    await env.page.onOpenRoster({ currentTarget: { dataset: { slot: 1 } } })
    env.page.onRosterTeam({ detail: { value: 1 } })
    await flush()
    await env.page.onChooseSwimmerForSlot({ currentTarget: { dataset: { id: 'sw-b' } } })
    assert.equal(env.page._config.lanes[0].slots[0].athleteId, 'sw-b')

    const aKey = env.page._store.prefix + 'a'
    const prefKey = env.page._store.prefix + 'preferences'
    const origGet = env.wx.getStorageSync
    let transientEmptyOnce = true
    env.wx.getStorageSync = k => {
      if (transientEmptyOnce && k === aKey && env.wx.memory.has(aKey)) {
        transientEmptyOnce = false
        return ''
      }
      return origGet(k)
    }
    env.page.onStartDrill()
    env.wx.getStorageSync = origGet

    assert.equal(transientEmptyOnce, false)
    assert.equal(env.page._session, null)
    assert.equal(env.page._saveFailureKind, 'begin_failed')
    assert.equal(env.page._store.unconfirmed, true)
    assert.ok(env.page._store.pendingBeginConfig)
    assert.equal(env.page._store.pendingBeginConfig.lanes[0].slots[0].athleteId, 'sw-b')

    const slotABeforeContract = env.wx.memory.get(aKey)
    assert.equal(JSON.parse(slotABeforeContract).sequence, 1)

    // Contract teams to ['t-1'] via 60s periodic re-auth.
    serverTeamIds = ['t-1']
    env.advance(60000)
    for (let i = 0; i < 8; i++) await flush()

    assert.equal(env.page._config.lanes[0].slots[0].athleteId, '')
    assert.equal(env.wx.memory.get(prefKey).includes('sw-b'), false)
    assert.equal(env.page._hasRevokedPendingBegin(env.page._auth), true)
    assert.equal(env.page._pendingBeginAuthRevoked, true)

    const diskBefore = Array.from(env.wx.memory.entries())
    let writes = 0
    let deletes = 0
    const origSet = env.wx.setStorageSync
    const origRemove = env.wx.removeStorageSync
    env.wx.setStorageSync = (k, v) => { writes++; return origSet(k, v) }
    env.wx.removeStorageSync = k => { deletes++; return origRemove(k) }

    env.page.onRetrySave()
    assert.equal(env.page._session, null)
    assert.equal(env.page._tickTimer, null)
    assert.equal(env.page.data.phase, 'IDLE')
    assert.equal(env.page._store.lastError?.reason, 'pending_begin_auth_revoked')
    assert.equal(writes, 0)
    assert.equal(deletes, 0)
    assert.equal(env.wx.memory.get(aKey), slotABeforeContract)
    assert.deepEqual(Array.from(env.wx.memory.entries()), diskBefore)

    // onBack opens pure-in-memory confirmation modal (<= 4 chars); cancel/fail reset lock; confirm exits cleanly.
    const modals = []
    env.wx.showModal = opts => modals.push(opts)
    env.page.onBack()
    assert.equal(modals.length, 1)
    assert.equal(modals[0].showCancel, true)
    assert.ok(modals[0].confirmText.length <= 4 && modals[0].cancelText.length <= 4)
    modals[0].success({ confirm: false })
    assert.equal(env.page._leaveModalOpen, false)
    assert.equal(env.wx.navs.length, 0)

    env.page.onBack()
    assert.equal(modals.length, 2)
    modals[1].fail({ errMsg: 'showModal:fail' })
    assert.equal(env.page._leaveModalOpen, false)

    env.page.onBack()
    assert.equal(modals.length, 3)
    modals[2].success({ confirm: true })
    assert.equal(env.wx.navs.length, 1)
    assert.equal(env.page._session, null)
    assert.equal(env.page._saveFailureKind, '')
    assert.equal(env.page._pendingBeginAuthRevoked, false)
    assert.equal(writes, 0)
    assert.equal(deletes, 0)
    assert.deepEqual(Array.from(env.wx.memory.entries()), diskBefore)

    env.wx.setStorageSync = origSet
    env.wx.removeStorageSync = origRemove
  })

  // Subtest 2: real non-empty prefix truncation -> team contraction -> onRetrySave refused -> onBack pure-in-memory exit.
  await t.test('prefix_truncation_then_team_contraction_blocks_retry_and_allows_memory_exit', async st => {
    const env = mountDrill(st, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1', 't-2'], roster })
    let serverTeamIds = ['t-1', 't-2']
    setupDynamicAuth(env, () => serverTeamIds)
    env.page.onShow()
    await flush()

    env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
    await env.page.onOpenRoster({ currentTarget: { dataset: { slot: 1 } } })
    env.page.onRosterTeam({ detail: { value: 1 } })
    await flush()
    await env.page.onChooseSwimmerForSlot({ currentTarget: { dataset: { id: 'sw-b' } } })

    const aKey = env.page._store.prefix + 'a'
    const prefKey = env.page._store.prefix + 'preferences'
    const origSet = env.wx.setStorageSync
    const origRemove = env.wx.removeStorageSync
    let truncateOnce = true
    env.wx.setStorageSync = (k, v) => {
      if (truncateOnce && k === aKey) {
        truncateOnce = false
        origSet(k, v.slice(0, 16))
        return
      }
      return origSet(k, v)
    }
    env.page.onStartDrill()
    env.wx.setStorageSync = origSet

    const tornRaw = env.wx.memory.get(aKey)
    assert.equal(tornRaw.length, 16)
    assert.equal(env.page._session, null)
    assert.equal(env.page._saveFailureKind, 'begin_failed')
    assert.equal(env.page._store.unconfirmed, true)
    assert.equal(env.page._store.unconfirmedNonReplayable, false)

    // Contract teams to ['t-1'] via 60s periodic re-auth.
    serverTeamIds = ['t-1']
    env.advance(60000)
    for (let i = 0; i < 8; i++) await flush()

    assert.equal(env.page._config.lanes[0].slots[0].athleteId, '')
    assert.equal(env.wx.memory.get(prefKey).includes('sw-b'), false)
    assert.equal(env.page._hasRevokedPendingBegin(env.page._auth), true)
    assert.equal(env.page._pendingBeginAuthRevoked, true)

    const diskBefore = Array.from(env.wx.memory.entries())
    let writes = 0
    let deletes = 0
    env.wx.setStorageSync = (k, v) => { writes++; return origSet(k, v) }
    env.wx.removeStorageSync = k => { deletes++; return origRemove(k) }

    env.page.onRetrySave()
    assert.equal(env.page._session, null)
    assert.equal(env.page._tickTimer, null)
    assert.equal(env.page.data.phase, 'IDLE')
    assert.equal(env.page._store.lastError?.reason, 'pending_begin_auth_revoked')
    assert.equal(writes, 0)
    assert.equal(deletes, 0)
    assert.equal(env.wx.memory.get(aKey), tornRaw)
    assert.deepEqual(Array.from(env.wx.memory.entries()), diskBefore)

    const modals = []
    env.wx.showModal = opts => modals.push(opts)
    env.page.onBack()
    assert.equal(modals.length, 1)
    assert.equal(modals[0].showCancel, true)
    assert.ok(modals[0].confirmText.length <= 4 && modals[0].cancelText.length <= 4)
    modals[0].success({ confirm: true })
    assert.equal(env.wx.navs.length, 1)
    assert.equal(env.page._session, null)
    assert.equal(env.page._saveFailureKind, '')
    assert.equal(writes, 0)
    assert.equal(deletes, 0)
    assert.equal(env.wx.memory.get(aKey), tornRaw)
    assert.deepEqual(Array.from(env.wx.memory.entries()), diskBefore)

    env.wx.setStorageSync = origSet
    env.wx.removeStorageSync = origRemove
  })

  // Subtest 3: positive control - unchanged teams allow both transient empty readback (zero write/delete) and prefix truncation recovery.
  for (const mode of ['transient_empty_readback', 'prefix_truncation']) {
    await t.test('unchanged_teams_allows_' + mode, async st => {
      const env = mountDrill(st, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1', 't-2'], roster })
      setupDynamicAuth(env, () => ['t-1', 't-2'])
      env.page.onShow()
      await flush()

      env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
      await env.page.onOpenRoster({ currentTarget: { dataset: { slot: 1 } } })
      env.page.onRosterTeam({ detail: { value: 1 } })
      await flush()
      await env.page.onChooseSwimmerForSlot({ currentTarget: { dataset: { id: 'sw-b' } } })

      const aKey = env.page._store.prefix + 'a'
      const origGet = env.wx.getStorageSync
      const origSet = env.wx.setStorageSync
      const origRemove = env.wx.removeStorageSync
      if (mode === 'transient_empty_readback') {
        let once = true
        env.wx.getStorageSync = k => {
          if (once && k === aKey && env.wx.memory.has(aKey)) {
            once = false
            return ''
          }
          return origGet(k)
        }
      } else {
        let once = true
        env.wx.setStorageSync = (k, v) => {
          if (once && k === aKey) {
            once = false
            origSet(k, v.slice(0, 16))
            return
          }
          return origSet(k, v)
        }
      }
      env.page.onStartDrill()
      env.wx.getStorageSync = origGet
      env.wx.setStorageSync = origSet

      assert.equal(env.page._session, null)
      assert.equal(env.page._saveFailureKind, 'begin_failed')
      assert.equal(env.page._store.unconfirmed, true)

      // 60s re-auth succeeds with unchanged teams ['t-1', 't-2'].
      env.advance(60000)
      for (let i = 0; i < 8; i++) await flush()
      assert.equal(env.page._hasRevokedPendingBegin(env.page._auth), false)
      assert.equal(env.page._pendingBeginAuthRevoked, false)

      let writes = 0
      let deletes = 0
      env.wx.setStorageSync = (k, v) => { writes++; return origSet(k, v) }
      env.wx.removeStorageSync = k => { deletes++; return origRemove(k) }
      env.page.onRetrySave()
      env.wx.setStorageSync = origSet
      env.wx.removeStorageSync = origRemove

      assert.ok(env.page._session !== null)
      assert.equal(env.page.data.phase, 'RUNNING')
      assert.ok(env.page._tickTimer !== null)
      assert.equal(env.page._store.unconfirmed, false)
      assert.equal(env.page._saveFailureKind, '')
      assert.equal(env.page._session.state.config.lanes[0].slots[0].athleteId, 'sw-b')
      if (mode === 'transient_empty_readback') {
        assert.equal(writes, 0)
        assert.equal(deletes, 0)
      } else {
        assert.equal(writes, 1)
        assert.equal(deletes, 0)
      }
    })
  }
})

// --- v2.0.16 Real-Device 5-Item UX Refinement Regression Suite ---

test('UX-1: centisecond live overtime, carryover prefix preservation, RESTING overdue coexistence, dock subtitle, CSS priority, <1024B diff, and unload redaction', async t => {
  t.after(() => { clearModeHandoff() })
  // 1. Unit format checks for < 60s and >= 60s.
  assert.equal(formatLiveOvertimeMs(3370), '03.37s')
  assert.equal(formatLiveOvertimeMs(63370), '01:03.37')
  assert.equal(formatLiveOvertimeMs(3663370), '1:01:03.37')

  // 2. RESTING set transition with carryover overdue attempt in set 1.
  let cfg = Config.createDefaultConfig()
  cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 1, staggerMs: 0 })
  cfg = Config.updateSet(cfg, 0, { periodMs: 45000, repetitions: 1, restMs: 30000 })
  cfg = Config.addSet(cfg, 0)
  cfg = Config.updateSet(cfg, 1, { periodMs: 45000, repetitions: 1, restMs: 0 })
  cfg.countdownSec = 0
  cfg.graceMs = 10000
  const s = Engine.createDrillSession({ id: 'ux1-overtime-rest', owner: OWNER, config: cfg, wallNow: WALL })
  Engine.advanceClock(s, { time: 0, wall: WALL })
  Engine.advanceClock(s, { time: 48370, wall: WALL + 48370 })
  // Force set 1 lane phase into RESTING while swimmer 1 from set 1 remains open & overdue.
  s.state.lanes[0].setIndex = 1
  s.state.lanes[0].lanePhase = 'RESTING'
  s.state.lanes[0].restStartMs = 45000
  s.state.lanes[0].restEndMs = 75000

  const vm = buildDrillViewModel({
    session: s,
    config: cfg,
    auth: { status: 'allowed' },
    activeMs: 48370,
    maySeeName: () => false
  })
  assert.equal(vm.focusLane.rows[0].status, 'OVERDUE')
  assert.equal(vm.focusLane.rows[0].statusText, '第1组 · 超时 +03.37s')
  assert.equal(vm.clockPanel.overdueText, '宽限中(超时1人) 1号 +03.37s · 剩6.6s')
  assert.equal(vm.laneCards[0].statusText, '休整中 · 超时1人')
  assert.ok(vm.dock.primarySubtitle.includes('超时 +03.37s'), vm.dock.primarySubtitle)

  // Infinite grace omits remaining seconds.
  const cfgInf = { ...cfg, graceMs: null }
  const sInf = Engine.createDrillSession({ id: 'ux1-overtime-inf', owner: OWNER, config: cfgInf, wallNow: WALL })
  Engine.advanceClock(sInf, { time: 0, wall: WALL })
  Engine.advanceClock(sInf, { time: 48370, wall: WALL + 48370 })
  const vmInf = buildDrillViewModel({
    session: sInf,
    config: cfgInf,
    auth: { status: 'allowed' },
    activeMs: 48370,
    maySeeName: () => false
  })
  assert.equal(vmInf.clockPanel.overdueText, '宽限中(超时1人) 1号 +03.37s')
  assert.equal(vmInf.clockPanel.overdueText.includes('剩'), false)

  // 50ms incremental diff with active overdue stays compact (< 1024B UTF-8, no full arrays).
  const vmNext = buildDrillViewModel({
    session: s,
    config: cfg,
    auth: { status: 'allowed' },
    activeMs: 48420,
    maySeeName: () => false
  })
  const patch = diffViewModel(vm, vmNext)
  assert.equal(Object.prototype.hasOwnProperty.call(patch, 'focusLane.rows'), false)
  assert.equal(Object.prototype.hasOwnProperty.call(patch, 'laneCards'), false)
  assert.equal(patch['focusLane.rows[0].statusText'], '第1组 · 超时 +03.42s')
  assert.ok(Buffer.byteLength(JSON.stringify(patch), 'utf8') < 1024)

  // 3. CSS selector specificity check in drill.wxss.
  const wxss = fs.readFileSync(path.join(__dirname, '../../miniprogram/training-assistant/pages/drill/drill.wxss'), 'utf8')
  const liveNetIdx = wxss.indexOf('.drill-live-net {')
  const redOverrideIdx = wxss.indexOf('.drill-live-net.drill-status-red')
  assert.ok(liveNetIdx !== -1 && redOverrideIdx > liveNetIdx, '.drill-live-net.drill-status-red must follow .drill-live-net')
  assert.ok(wxss.includes('.drill-clock-overdue-bar'))

  // 4. Page-level carryover lastNetText lookup still works with centisecond overtime prefix + onUnload scrubs overdueText.
  const roster = [{ _id: 'sw-ot-1', name: '超机密甲', teamId: 't-1', status: 'active' }]
  const env = mountDrill(t, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'], roster })
  env.page.onShow()
  await flush()
  await env.page.onOpenRoster({ currentTarget: { dataset: { slot: 1 } } })
  await env.page.onChooseSwimmerForSlot({ currentTarget: { dataset: { id: 'sw-ot-1' } } })
  env.page.onChangeSwimmerCount({ currentTarget: { dataset: { delta: -3 } } })
  env.page.onSetPeriod({ currentTarget: { dataset: { value: 45000 } } })
  env.page.onChangeReps({ currentTarget: { dataset: { delta: -8 } } }) // 2 reps
  env.page.onAddSet()
  env.page.onSetPeriod({ currentTarget: { dataset: { value: 45000 } } })
  env.page.onChangeReps({ currentTarget: { dataset: { delta: -9 } } }) // 1 rep
  env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
  env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'graceMs', value: 10000 } } })
  env.page.onStartDrill()
  env.advance(30000)
  env.page.onPrimaryTouchStart({ touches: [{ identifier: 1, clientX: 100, clientY: 500 }] })
  env.page.onPrimaryTouchEnd({ touches: [], changedTouches: [{ identifier: 1, clientX: 100, clientY: 500 }] })
  // Move to round 2 of set 1 and go overdue past 45s (at 93370ms -> overtime 3370ms).
  env.advance(63370)
  // Also simulate carryover into set 2 RESTING so _patchFocusLaneLastNet parses "第1组 · ".
  env.page._session.state.lanes[0].setIndex = 1
  env.page._session.state.lanes[0].lanePhase = 'RESTING'
  env.page._publish(true)
  assert.equal(env.page.data.focusLane.rows[0].statusText, '第1组 · 超时 +03.37s')
  assert.equal(env.page.data.focusLane.rows[0].lastNetText, '00:30.00')
  assert.ok(env.page.data.clockPanel.overdueText.includes('超机密甲'))
  assert.ok(env.page.data.clockPanel.overdueText.includes('+03.37s'))

  env.page.onUnload()
  assert.equal(env.page.data.clockPanel.overdueText, '')
  assert.equal(JSON.stringify(env.page.data).includes('超机密甲'), false)
})

test('UX-2: drill.wxss and drill.wxml 100% aligned to pure water-blue palette and switch color #1769BF', t => {
  t.after(() => { clearModeHandoff() })
  const wxss = fs.readFileSync(path.join(__dirname, '../../miniprogram/training-assistant/pages/drill/drill.wxss'), 'utf8')
  const wxml = fs.readFileSync(path.join(__dirname, '../../miniprogram/training-assistant/pages/drill/drill.wxml'), 'utf8')
  for (const oldHex of [/#0e7490/i, /#0c4a6e/i, /#edf7fb/i, /#e1f4fb/i, /#ecfeff/i, /#22d3ee/i, /#0f766e/i]) {
    assert.doesNotMatch(wxss, oldHex, `drill.wxss still contains old teal color ${oldHex}`)
    assert.doesNotMatch(wxml, oldHex, `drill.wxml still contains old teal color ${oldHex}`)
  }
  const switches = wxml.match(/<switch\b[^>]*>/g) || []
  assert.equal(switches.length, 3, 'expected exactly 3 switches in drill.wxml')
  for (const tag of switches) {
    assert.match(tag, /color="#1769BF"/, `switch tag missing #1769BF: ${tag}`)
  }
  assert.match(wxml, /<picker-view\b[^>]*bindchange="onPeriodPickerChange"/)
})

test('UX-3: peer switching prefers redirectTo with navigateTo fallback, and drill.onBack goes straight home', async t => {
  t.after(() => { clearModeHandoff() })
  // 1. test-timer.onOpenDrill prefers redirectTo when available.
  const sessNavs = []
  const wxSnap = snapshotDescriptor(global, 'wx')
  try {
    global.wx = {
      redirectTo(opts) { sessNavs.push({ type: 'redirectTo', opts }) },
      navigateTo(opts) { sessNavs.push({ type: 'navigateTo', opts }) },
      showToast() {}
    }
    const page = makePage(sessionPageDef)
    page._visible = true
    page._unloading = false
    page._leaving = null
    page._submitRun = null
    page._exportRun = null
    page._epoch = 1
    page._auth = { status: 'allowed', account: 'a', scope: 'c', role: 'coach', teamScope: ['t1'], teams: [{ id: 't1', name: 'T1' }] }
    page._owner = { account: 'a', scope: 'c' }
    page.onOpenDrill()
    page.onOpenDrill() // double-tap locked
    assert.equal(sessNavs.length, 1)
    assert.equal(sessNavs[0].type, 'redirectTo')
    assert.equal(sessNavs[0].opts.url, '/training-assistant/pages/drill/drill?mode=send-off')
    sessNavs[0].opts.fail()
    assert.equal(consumeModeHandoff('send-off'), null, 'fail must clear handoff ticket')
    page.onOpenDrill()
    assert.equal(sessNavs.length, 2)
    sessNavs[1].opts.complete()
    assert.ok(consumeModeHandoff('send-off'))
  } finally {
    try { clearModeHandoff() } finally { restoreDescriptor(wxSnap) }
  }

  // 2. drill.onSwitchToTestTimer prefers redirectTo (never calls navigateBack), falls back to navigateTo only if redirectTo missing.
  const env = mountDrill(t, { mode: 'send-off' }, { role: 'coach' })
  env.page.onShow()
  await flush()
  const drillNavs = []
  env.wx.redirectTo = opts => drillNavs.push({ type: 'redirectTo', opts })
  env.wx.navigateTo = opts => drillNavs.push({ type: 'navigateTo', opts })
  env.wx.navigateBack = opts => drillNavs.push({ type: 'navigateBack', opts })
  env.page.onSwitchToTestTimer()
  env.page.onSwitchToTestTimer() // double-tap locked
  assert.equal(drillNavs.length, 1)
  assert.equal(drillNavs[0].type, 'redirectTo')
  assert.equal(drillNavs[0].opts.url, '/training-assistant/pages/session/session')
  drillNavs[0].opts.fail()
  assert.equal(consumeModeHandoff('swim-test'), null, 'fail must clear handoff ticket')
  env.page.onSwitchToTestTimer()
  assert.equal(drillNavs.length, 2)
  drillNavs[1].opts.complete()
  clearModeHandoff()

  delete env.wx.redirectTo
  drillNavs.length = 0
  env.page.onSwitchToTestTimer()
  assert.equal(drillNavs.length, 1)
  assert.equal(drillNavs[0].type, 'navigateTo')
  assert.equal(drillNavs[0].opts.url, '/training-assistant/pages/session/session')
  drillNavs[0].opts.complete()
  clearModeHandoff()

  // 3. drill.onBack navigates back, and on fail falls back to /pages/index/index (reLaunch preferred, else redirectTo), NEVER session.
  const backEvents = []
  env.wx.navigateBack = opts => { backEvents.push({ type: 'navigateBack' }); opts.fail?.() }
  env.wx.reLaunch = opts => backEvents.push({ type: 'reLaunch', url: opts.url })
  env.wx.redirectTo = opts => backEvents.push({ type: 'redirectTo', url: opts.url })
  env.page.onBack()
  assert.deepEqual(backEvents, [
    { type: 'navigateBack' },
    { type: 'reLaunch', url: '/pages/index/index' }
  ])
  backEvents.length = 0
  delete env.wx.reLaunch
  env.page.onBack()
  assert.deepEqual(backEvents, [
    { type: 'navigateBack' },
    { type: 'redirectTo', url: '/pages/index/index' }
  ])
})

test('UX-4: pluginized mode-handoff lifecycle, TTL expiry, and strict zero-privilege preview gates', async t => {
  t.after(() => {
    try { clearModeHandoff() } finally { t.mock.timers.reset() }
  })
  clearModeHandoff()
  // 1. Unit tests: one-shot, wrong target, invalid modes, TTL clamp/fallback, exact >= expiry boundary, clock skew, extra fields dropped.
  t.mock.timers.enable({ apis: ['Date'], now: WALL })
  assert.equal(issueModeHandoff({ fromMode: 'swim-test', targetMode: 'swim-test' }), null)
  assert.equal(issueModeHandoff({ fromMode: 'unknown', targetMode: 'send-off' }), null)
  const issued = issueModeHandoff({
    fromMode: 'swim-test',
    targetMode: 'send-off',
    openid: 'secret-openid',
    clubId: 'secret-club',
    name: '绝密'
  })
  assert.deepEqual(Object.keys(issued).sort(), ['createdAt', 'fromMode', 'targetMode', 'ttlMs'])
  assert.equal(issued.ttlMs, DEFAULT_TTL_MS)
  assert.equal(consumeModeHandoff('swim-test'), null, 'wrong target must not consume')
  const consumed = consumeModeHandoff('send-off')
  assert.equal(consumed.fromMode, 'swim-test')
  assert.equal(consumeModeHandoff('send-off'), null, 'second consume must return null')

  // Strict 30s ceiling clamp and invalid/non-positive/fractional fallback.
  assert.equal(issueModeHandoff({ fromMode: 'swim-test', targetMode: 'send-off', ttlMs: 60000 }).ttlMs, 30000)
  for (const badTtl of [0, -5, Number.NaN, Number.POSITIVE_INFINITY, 0.5, '60000']) {
    assert.equal(issueModeHandoff({ fromMode: 'swim-test', targetMode: 'send-off', ttlMs: badTtl }).ttlMs, 30000, `badTtl=${String(badTtl)}`)
  }
  clearModeHandoff()

  // Exact boundary: 29999ms succeeds; 30000ms (>=) expires and destroys ticket.
  issueModeHandoff({ fromMode: 'send-off', targetMode: 'swim-test', ttlMs: 30000 })
  t.mock.timers.setTime(WALL + 29999)
  assert.equal(consumeModeHandoff('swim-test')?.fromMode, 'send-off', '29999ms must still be consumable')

  const t1 = WALL + 50000
  t.mock.timers.setTime(t1)
  issueModeHandoff({ fromMode: 'send-off', targetMode: 'swim-test', ttlMs: 60000 })
  t.mock.timers.setTime(t1 + 30000)
  assert.equal(consumeModeHandoff('swim-test'), null, 'exact 30000ms must expire')
  t.mock.timers.setTime(t1 + 29999)
  assert.equal(consumeModeHandoff('swim-test'), null, 'expired ticket must stay destroyed')

  const t2 = WALL + 100000
  t.mock.timers.setTime(t2)
  issueModeHandoff({ fromMode: 'swim-test', targetMode: 'send-off', ttlMs: 30000 })
  t.mock.timers.setTime(t2 - 1000)
  assert.equal(consumeModeHandoff('send-off'), null, 'backward clock skew must invalidate ticket')
})

test('UX-4b: mode-handoff preview gates in drill and test-timer', async t => {
  t.after(() => { clearModeHandoff() })
  // 2. drill handoff preview: skips loadingGuard, sanitizes shell, blocks privileged actions until allowed, intercepts denied.
  const roster = [{ _id: 'sw-h1', name: '隐私名甲', teamId: 't-1', status: 'active' }]
  await t.test('drill_handoff_allowed_and_blocked_actions', async st => {
    st.after(() => { clearModeHandoff() })
    clearModeHandoff()
    const env = mountDrill(st, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'], roster })
    issueModeHandoff({ fromMode: 'swim-test', targetMode: 'send-off' })
    let resolveCtxs = []
    const origCloud = env.wx.cloud.callFunction
    env.wx.cloud.callFunction = opts => {
      if (opts.name === 'getUserContext') {
        resolveCtxs.push(() => origCloud(opts))
        return
      }
      return origCloud(opts)
    }
    env.page.onShow()
    assert.equal(env.page.data.handoffPreview, true)
    assert.equal(env.page.data.loadingGuard, false)
    assert.equal(env.page.data.guardVisible, false)
    assert.ok(env.page.data.idleConfig !== null)
    assert.equal(JSON.stringify(env.page.data).includes('隐私名甲'), false)
    assert.equal(env.wx.memory.size, 0, 'mode-handoff must write zero Storage keys')

    // All privileged actions strictly blocked while silent auth is pending.
    env.page.onStartDrill()
    env.page.onOpenHistory()
    env.page.onOpenRoster({ currentTarget: { dataset: { slot: 1 } } })
    await env.page.onShareCsv()
    env.page.onAddLane()
    assert.equal(env.page._session, null)
    assert.equal(env.page.data.historyOpen, false)
    assert.equal(env.page.data.rosterOpen, false)
    assert.equal(env.page._config.lanes.length, 1)
    assert.ok(env.wx.toasts.every(m => m === '正在同步权限，请稍候') && env.wx.toasts.length >= 4)

    // Auth resolves allowed (may perform multiple getUserContext calls inside authorize()) -> silently unlocks.
    env.wx.cloud.callFunction = origCloud
    assert.ok(resolveCtxs.length >= 1, 'getUserContext must have been called')
    while (resolveCtxs.length) resolveCtxs.shift()()
    for (let i = 0; i < 8; i++) await flush()
    assert.equal(env.page.data.handoffPreview, false)
    assert.equal(env.page.data.access, 'allowed')
    assert.equal(env.page.data.loadingGuard, false)
    env.page.onAddLane()
    assert.equal(env.page._config.lanes.length, 2)
  })

  await t.test('drill_handoff_denied_switches_to_guard', async st => {
    st.after(() => { clearModeHandoff() })
    clearModeHandoff()
    const env = mountDrill(st, { mode: 'send-off' }, { role: 'parent', teamIds: ['t-1'] })
    issueModeHandoff({ fromMode: 'swim-test', targetMode: 'send-off' })
    env.page.onShow()
    assert.equal(env.page.data.handoffPreview, true)
    assert.equal(env.page.data.loadingGuard, false)
    await flush()
    assert.equal(env.page.data.handoffPreview, false)
    assert.equal(env.page.data.access, 'denied')
    assert.equal(env.page.data.guardVisible, true)
    assert.equal(env.page.data.idleConfig, null)
  })

  await t.test('drill_cold_start_without_ticket_shows_loadingGuard', async st => {
    st.after(() => { clearModeHandoff() })
    clearModeHandoff()
    const env = mountDrill(st, { mode: 'send-off' }, { role: 'coach' })
    env.page.onShow()
    assert.equal(env.page.data.handoffPreview, false)
    assert.equal(env.page.data.loadingGuard, true)
    assert.equal(env.page.data.idleConfig, null)
    await flush()
    assert.equal(env.page.data.loadingGuard, false)
  })

  // 3. test-timer handoff preview security tests (always clean up pages, ticket, perf, and wx in st.after try/finally).
  const setupSessionEnv = (st, wxOpts = {}) => {
    const wxSnap = snapshotDescriptor(global, 'wx')
    const perfSnap = snapshotDescriptor(globalThis, 'performance')
    const pages = []
    st.after(() => {
      try {
        while (pages.length) {
          try { pages.pop()?.onUnload?.() } catch (err) { /* Continue cleanup. */ }
        }
      } finally {
        try { clearModeHandoff() } finally {
          try { restoreDescriptor(perfSnap) } finally { restoreDescriptor(wxSnap) }
        }
      }
    })
    const wx = createMockWx(wxOpts)
    global.wx = wx
    Object.defineProperty(globalThis, 'performance', { configurable: true, value: { timeOrigin: WALL, now: () => 0 } })
    const origCloud = wx.cloud.callFunction
    const resolveCtxs = []
    const holdCtx = opts => {
      if (opts.name === 'getUserContext') {
        resolveCtxs.push(() => origCloud(opts))
        return
      }
      return origCloud(opts)
    }
    const releaseAll = async () => {
      wx.cloud.callFunction = origCloud
      while (resolveCtxs.length) resolveCtxs.shift()()
      for (let i = 0; i < 8; i++) await flush()
    }
    const createPage = () => {
      const p = makePage(sessionPageDef)
      pages.push(p)
      return p
    }
    return { wx, origCloud, resolveCtxs, holdCtx, releaseAll, createPage }
  }

  await t.test('test_timer_handoff_pending_blocks_all_entries_and_unlocks_on_allowed', async st => {
    const secRoster = [{ _id: 'sw-sec', name: '机密实名乙', teamId: 't-1', status: 'active' }]
    const env = setupSessionEnv(st, { role: 'coach', teamIds: ['t-1'], roster: secRoster })
    let saveResultCalled = false
    env.wx.cloud.callFunction = opts => {
      if (opts.name === 'saveResult') saveResultCalled = true
      return env.holdCtx(opts)
    }
    let copied = false
    let shared = false
    const origCopy = env.wx.setClipboardData
    const origShare = env.wx.shareFileMessage
    env.wx.setClipboardData = opts => { copied = true; return origCopy(opts) }
    env.wx.shareFileMessage = opts => { shared = true; return origShare(opts) }

    issueModeHandoff({ fromMode: 'send-off', targetMode: 'swim-test' })
    const p = env.createPage()
    p.onLoad()
    p.onShow()

    // Sanitized preview shell with zero sensitive data and timingAvailable strictly false.
    assert.equal(p._handoffPreview, true)
    assert.equal(p.data.access, 'allowed')
    assert.equal(p.data.accessNote, '')
    assert.equal(p.data.timingAvailable, false)
    assert.equal(p.data.rosterOpen, false)
    assert.equal(p.data.historyOpen, false)
    assert.equal(p.data.results.length, 0)
    assert.equal(p.data.archives.length, 0)
    assert.equal(p.data.rosterRows.length, 0)
    assert.equal(JSON.stringify(p.data).includes('机密实名乙'), false)
    assert.equal(env.wx.memory.size, 0, 'handoff preview must write zero Storage keys')

    const initialPool = p.data.config.poolLength
    // Exercise every interactive entry during pending real auth.
    p.onPrimaryTouchStart({ touches: [{ identifier: 1, clientX: 10, clientY: 10 }] })
    p.onPrimaryTrigger('screen')
    p.onOption({ currentTarget: { dataset: { field: 'poolLength', value: 25 } } })
    p.onAnnounceChange({ detail: { value: false } })
    p.onOpenRoster({ currentTarget: { dataset: { id: 'x' } } })
    p.onRosterTeam({ detail: { value: 0 } })
    p.onRosterInput({ detail: { value: '机密' } })
    p.onSearchRoster()
    p.onMoreRoster()
    await p.onChooseAthlete({ currentTarget: { dataset: { id: 'sw-sec' } } })
    p.onHistory()
    p.onReadHistory({ currentTarget: { dataset: { id: 'arch-1' } } })
    p.onResumeHistory()
    p.onRemoveHistory({ currentTarget: { dataset: { id: 'arch-1' } } })
    await p.onCopyResults()
    await p.onShareResults()
    p.onOpenDrill()
    await p.onSubmit({ currentTarget: { dataset: { destination: 'stay' } } })
    p.onKeepLocal()
    p.onRetryStorage()

    assert.equal(p._session || null, null)
    assert.equal(p.data.rosterOpen, false)
    assert.equal(p.data.historyOpen, false)
    assert.equal(p.data.config.poolLength, initialPool)
    assert.equal(copied, false)
    assert.equal(shared, false)
    assert.equal(saveResultCalled, false)
    assert.equal(env.wx.navs.length, 0)
    assert.equal(env.wx.calls.some(c => c.name === 'listSwimmers'), false)
    assert.ok(env.wx.toasts.length >= 20)
    assert.ok(env.wx.toasts.every(m => m === '正在同步权限，请稍候'))

    // Real auth returns allowed -> clears preview and unlocks cleanly.
    assert.ok(env.resolveCtxs.length >= 1)
    await env.releaseAll()
    assert.equal(p._handoffPreview, false)
    assert.equal(p.data.access, 'allowed')
    assert.equal(p.data.timingAvailable, true)
    p.onOption({ currentTarget: { dataset: { field: 'poolLength', value: 25 } } })
    assert.equal(p.data.config.poolLength, 25)
    p.onHistory()
    assert.equal(p.data.historyOpen, true)
  })

  await t.test('test_timer_handoff_denied_exits_preview', async st => {
    for (const deniedOpts of [
      { label: 'parent', wxOpts: { role: 'parent', teamIds: ['t-1'] } },
      { label: 'personal', wxOpts: { role: 'coach', currentMode: 'personal', teamIds: ['t-1'] } }
    ]) {
      await st.test(deniedOpts.label, async sst => {
        const env = setupSessionEnv(sst, deniedOpts.wxOpts)
        env.wx.cloud.callFunction = env.holdCtx
        issueModeHandoff({ fromMode: 'send-off', targetMode: 'swim-test' })
        const p = env.createPage()
        p.onLoad()
        p.onShow()
        assert.equal(p._handoffPreview, true)
        assert.equal(p.data.timingAvailable, false)
        await env.releaseAll()
        assert.equal(p._handoffPreview, false)
        assert.equal(p.data.access, 'denied')
        assert.match(p.data.accessNote, /仅当前俱乐部管理员和教练/)
        assert.equal(p.data.timingAvailable, false)
        assert.equal(p._store, null)
      })
    }
  })

  await t.test('test_timer_handoff_unknown_exits_preview', async st => {
    const env = setupSessionEnv(st, { role: 'coach', teamIds: ['t-1'] })
    const holdFail = opts => {
      if (opts.name === 'getUserContext') {
        env.resolveCtxs.push(() => Promise.resolve({ result: { ok: false } }).then(opts.success))
        return
      }
      return env.origCloud(opts)
    }
    env.wx.cloud.callFunction = holdFail
    issueModeHandoff({ fromMode: 'send-off', targetMode: 'swim-test' })
    const p = env.createPage()
    p.onLoad()
    p.onShow()
    assert.equal(p._handoffPreview, true)
    assert.equal(p.data.timingAvailable, false)
    while (env.resolveCtxs.length) env.resolveCtxs.shift()()
    for (let i = 0; i < 8; i++) await flush()
    assert.equal(p._handoffPreview, false)
    assert.equal(p.data.access, 'unknown')
    assert.match(p.data.accessNote, /待核验/)
    assert.equal(p.data.timingAvailable, false)
  })

  await t.test('test_timer_handoff_identity_or_club_change_detaches_old_scope', async st => {
    const env = setupSessionEnv(st, { role: 'coach', teamIds: ['t-1'] })
    issueModeHandoff({ fromMode: 'send-off', targetMode: 'swim-test' })
    const p = env.createPage()
    p.onLoad()
    p.onShow()
    for (let i = 0; i < 8; i++) await flush()
    assert.equal(p._owner?.scope, OWNER.scope)
    p.onOption({ currentTarget: { dataset: { field: 'poolLength', value: 50 } } })
    assert.equal(p.data.config.poolLength, 50)
    p.onHide()

    // Re-enter via handoff while cloud returns club-B (held pending first).
    const clubBCtxs = []
    const respondClubB = opts => {
      if (opts.name === 'getUserContext') {
        return Promise.resolve({
          result: {
            ok: true,
            currentMode: 'club',
            user: { _id: OWNER.account, currentClubId: 'club-B', status: 'active' },
            club: { _id: 'club-B', status: 'active' },
            member: { clubId: 'club-B', status: 'active', role: 'coach', teamIds: ['t-B'] },
            context: { currentClubId: 'club-B', role: 'coach', status: 'active', teamIds: ['t-B'] }
          }
        }).then(opts.success)
      }
      if (opts.name === 'listTeams') {
        return Promise.resolve({
          result: { ok: true, teams: [{ _id: 't-B', clubId: 'club-B', teamName: 'B队', status: 'active' }] }
        }).then(opts.success)
      }
      return env.origCloud(opts)
    }
    env.wx.cloud.callFunction = opts => {
      if (opts.name === 'getUserContext') {
        clubBCtxs.push(() => respondClubB(opts))
        return
      }
      return respondClubB(opts)
    }
    issueModeHandoff({ fromMode: 'send-off', targetMode: 'swim-test' })
    p.onShow()
    assert.equal(p._handoffPreview, true)
    assert.equal(p.data.config.poolLength, 25, 'preview must render sanitized default config (25m), not prior club config (50m)')
    assert.equal(p.data.timingAvailable, false)

    env.wx.cloud.callFunction = respondClubB
    while (clubBCtxs.length) clubBCtxs.shift()()
    for (let i = 0; i < 8; i++) await flush()
    assert.equal(p._handoffPreview, false)
    assert.equal(p._owner?.scope, 'club-B')
    assert.equal(p.data.config.poolLength, 25)

    // Mid-preview unknown+changed also detaches scope immediately.
    p.onHide()
    env.wx.cloud.callFunction = env.holdCtx
    issueModeHandoff({ fromMode: 'send-off', targetMode: 'swim-test' })
    p.onShow()
    assert.equal(p._handoffPreview, true)
    p._applyAuthorization({ status: 'unknown', changed: true })
    assert.equal(p._handoffPreview, false)
    assert.equal(p._owner, null)
    assert.equal(p._store, null)
    assert.equal(p.data.access, 'unknown')
    assert.equal(p.data.timingAvailable, false)
  })

  await t.test('test_timer_cold_start_without_ticket_keeps_checking', async st => {
    const env = setupSessionEnv(st, { role: 'coach', teamIds: ['t-1'] })
    env.wx.cloud.callFunction = env.holdCtx
    clearModeHandoff()
    const p = env.createPage()
    p.onLoad()
    p.onShow()
    assert.equal(p._handoffPreview, false)
    assert.equal(p.data.access, 'checking')
    assert.match(p.data.accessNote, /校验/)
    assert.equal(p.data.timingAvailable, false)
    await env.releaseAll()
    assert.equal(p.data.access, 'allowed')
    assert.equal(p.data.timingAvailable, true)
  })
})

test('UX-5: 3-column native wheel period picker initial sync, selection, boundaries, and onPeriodInput compatibility', async t => {
  t.after(() => { clearModeHandoff() })
  const env = mountDrill(t, { mode: 'send-off' }, { role: 'coach' })
  env.page.onShow()
  await flush()

  // Initial options and default 90000ms -> [1, 30, 0].
  assert.equal(env.page.data.periodMinOptions.length, 61)
  assert.equal(env.page.data.periodSecOptions.length, 60)
  assert.equal(env.page.data.periodCsOptions.length, 100)
  env.page.onOpenPeriodModal({ currentTarget: { dataset: { target: 'set' } } })
  assert.deepEqual(env.page.data.periodPickerValue, [1, 30, 0])

  // Select [1, 27, 55] -> 01:27.550 (87550ms).
  env.page.onPeriodPickerChange({ detail: { value: [1, 27, 55] } })
  assert.deepEqual(env.page.data.periodPickerValue, [1, 27, 55])
  assert.equal(env.page.data.periodModalMin, '01')
  assert.equal(env.page.data.periodModalSec, '27')
  assert.equal(env.page.data.periodModalMs, '550')
  assert.equal(env.page.data.periodModalPreview, '01:27.550')
  assert.equal(env.page.data.periodModalError, '')
  env.page.onConfirmPeriodModal()
  assert.equal(env.page._config.sets[0].periodMs, 87550)
  assert.equal(env.page.data.idleConfig.activeSet.periodPreciseText, '01:27.550')

  // Boundary checks: < 5s and > 60:00.000 rejected; exact 60:00.000 accepted.
  env.page.onOpenPeriodModal({ currentTarget: { dataset: { target: 'set' } } })
  assert.deepEqual(env.page.data.periodPickerValue, [1, 27, 55])

  env.page.onPeriodPickerChange({ detail: { value: [0, 4, 99] } })
  assert.ok(env.page.data.periodModalError.length > 0)
  env.page.onConfirmPeriodModal()
  assert.equal(env.page._config.sets[0].periodMs, 87550, '<5s must not overwrite')

  env.page.onPeriodPickerChange({ detail: { value: [60, 0, 1] } })
  assert.ok(env.page.data.periodModalError.length > 0)
  env.page.onConfirmPeriodModal()
  assert.equal(env.page._config.sets[0].periodMs, 87550, '>60:00.000 must not overwrite')

  env.page.onPeriodPickerChange({ detail: { value: [60, 0, 0] } })
  assert.equal(env.page.data.periodModalError, '')
  env.page.onConfirmPeriodModal()
  assert.equal(env.page._config.sets[0].periodMs, 3600000)

  // Compatibility entry onPeriodInput still syncs periodPickerValue.
  env.page.onOpenPeriodModal({ currentTarget: { dataset: { target: 'set' } } })
  env.page.onPeriodInput({ currentTarget: { dataset: { part: 'min' } }, detail: { value: '1' } })
  env.page.onPeriodInput({ currentTarget: { dataset: { part: 'sec' } }, detail: { value: '27' } })
  env.page.onPeriodInput({ currentTarget: { dataset: { part: 'ms' } }, detail: { value: '550' } })
  assert.deepEqual(env.page.data.periodPickerValue, [1, 27, 55])
  env.page.onConfirmPeriodModal()
  assert.equal(env.page._config.sets[0].periodMs, 87550)
})

// --- v2.0.16 Round-2 Refinements: Auth Relay, Typography, Config Layering, Timing Hierarchy & 10-Overdue Patch Stress ---

test('Auth relay: test-timer <-> drill instant unlock, silent recheck revocation, no infinite renewal, hide/back expiry, zero sensitive fields', async t => {
  t.after(() => {
    try { clearModeHandoff() } finally { t.mock.timers.reset() }
  })
  const setupSess = (st, wxOpts = {}) => {
    const wxSnap = snapshotDescriptor(global, 'wx')
    const perfSnap = snapshotDescriptor(globalThis, 'performance')
    const pages = []
    st.after(() => {
      try {
        while (pages.length) {
          try { pages.pop()?.onUnload?.() } catch (err) { /* Cleanup. */ }
        }
      } finally {
        try { clearModeHandoff() } finally {
          try { restoreDescriptor(perfSnap) } finally { restoreDescriptor(wxSnap) }
        }
      }
    })
    const wx = createMockWx(wxOpts)
    global.wx = wx
    Object.defineProperty(globalThis, 'performance', { configurable: true, value: { timeOrigin: WALL, now: () => 0 } })
    const origCloud = wx.cloud.callFunction
    const held = []
    const holdCtx = opts => {
      if (opts.name === 'getUserContext') {
        held.push(() => origCloud(opts))
        return
      }
      return origCloud(opts)
    }
    return {
      wx,
      origCloud,
      held,
      holdCtx,
      createPage() {
        const p = makePage(sessionPageDef)
        pages.push(p)
        return p
      }
    }
  }

  await t.test('whitelist_zero_sensitive_fields_and_invalid_roles', st => {
    clearModeHandoff()
    const polluted = {
      status: 'allowed',
      account: 'acc-1',
      scope: 'club-1',
      role: 'coach',
      teamScope: ['t-1'],
      teams: [{ id: 't-1', name: '一队', clubId: 'club-1', extraSecret: 'leak' }],
      openid: 'secret-openid',
      ownerOpenid: 'secret-owner',
      unionid: 'secret-union',
      appid: 'secret-app',
      phone: '13800000000',
      avatarUrl: 'https://example.com/a.png',
      token: 'secret-token',
      idCard: '110101',
      password: 'pwd',
      roster: [{ name: '隐私' }],
      scores: [123],
      user: { _id: 'u' },
      member: { _id: 'm' },
      context: { currentClubId: 'club-1' },
      page: {},
      store: {}
    }
    const stored = setAssistantAuthSession(polluted, { mode: 'swim-test' })
    assert.ok(stored)
    assert.deepEqual(
      Object.keys(stored).sort(),
      ['account', 'expiresAt', 'hiddenAt', 'role', 'scope', 'sessionGeneration', 'status', 'teamScope', 'teams', 'verifiedAt']
    )
    assert.equal(stored.expiresAt, stored.verifiedAt + MAX_AUTH_TTL_MS)
    assert.deepEqual(Object.keys(stored.teams[0]).sort(), ['id', 'name'])
    const raw = JSON.stringify(getAssistantAuthSession())
    for (const bad of ['secret-openid', 'secret-owner', 'secret-union', 'secret-app', '13800000000', 'secret-token', '110101', 'pwd', '隐私', 'extraSecret']) {
      assert.equal(raw.includes(bad), false, `relay leaked ${bad}`)
    }
    assert.equal(setAssistantAuthSession({ ...polluted, currentMode: 'personal' }), null)
    assert.equal(setAssistantAuthSession({ ...polluted, role: 'parent' }), null)
    assert.equal(setAssistantAuthSession({ ...polluted, role: 'swimmer' }), null)
    assert.equal(setAssistantAuthSession({ ...polluted, role: 'guest' }), null)
    assert.equal(setAssistantAuthSession({ ...polluted, status: 'denied' }), null)
    clearModeHandoff()
  })

  await t.test('test_timer_to_drill_redirectTo_and_navigateTo_instant_unlock', async st => {
    for (const useRedirect of [true, false]) {
      await st.test(useRedirect ? 'redirectTo' : 'navigateTo', async sst => {
        clearModeHandoff()
        const sEnv = setupSess(sst, { role: 'coach', teamIds: ['t-1'] })
        const sp = sEnv.createPage()
        sp.onLoad()
        sp.onShow()
        for (let i = 0; i < 8; i++) await flush()
        assert.equal(sp.data.timingAvailable, true)
        assert.ok(getAssistantAuthSession(), 'test-timer allowed must establish relay session')

        if (!useRedirect) delete sEnv.wx.redirectTo
        let navUrl = ''
        const navCb = opts => { navUrl = opts.url; opts.complete?.() }
        if (useRedirect) sEnv.wx.redirectTo = navCb
        else sEnv.wx.navigateTo = navCb
        sp.onOpenDrill()
        assert.equal(navUrl, '/training-assistant/pages/drill/drill?mode=send-off')

        // Simulate redirectTo unloading source page or navigateTo hiding source page before target opens.
        if (useRedirect) sp.onUnload()
        else sp.onHide()
        assert.ok(getAssistantAuthSession(), 'internal mode switch must not destroy relay session')

        const dPage = makePage(drillPageDef)
        dPage.onLoad({ mode: 'send-off' })
        sst.after(() => { try { dPage.onUnload() } catch (err) { /* Cleanup. */ } })
        sEnv.wx.cloud.callFunction = opts => {
          if (opts.name === 'getUserContext') return
          return sEnv.origCloud(opts)
        }
        dPage.onShow()
        // Immediately operable with zero loading card and zero waiting toast!
        assert.equal(dPage.data.loadingGuard, false)
        assert.equal(dPage.data.handoffPreview, false)
        assert.equal(dPage.data.access, 'allowed')
        assert.ok(dPage.data.idleConfig !== null)
        assert.ok(dPage._store !== null)
        dPage.onAddLane()
        assert.equal(dPage._config.lanes.length, 2)
        assert.equal(sEnv.wx.toasts.includes('正在同步权限，请稍候'), false)
      })
    }
  })

  await t.test('p1_02_claim_requires_consumed_ticket_and_is_strictly_one_shot', () => {
    clearModeHandoff()
    const sess = setAssistantAuthSession({
      status: 'allowed', account: OWNER.account, scope: OWNER.scope, role: 'coach',
      teamScope: ['t-1'], teams: [{ id: 't-1', name: '一队' }]
    }, { mode: 'swim-test' })
    assert.ok(sess)
    assert.equal(claimAssistantAuthSession('send-off', sess.sessionGeneration), null, 'raw generation without ticket must fail')
    assert.equal(claimAssistantAuthSession('send-off'), null, 'missing proof must fail')

    const ticket = issueModeHandoff({ fromMode: 'swim-test', targetMode: 'send-off', sessionGeneration: sess.sessionGeneration })
    assert.equal(claimAssistantAuthSession('send-off', { ticket, sessionGeneration: sess.sessionGeneration }), null, 'unconsumed ticket must fail')

    const consumed = consumeModeHandoffWithSession('send-off')
    assert.ok(consumed && consumed.sessionGeneration === sess.sessionGeneration)
    assert.equal(claimAssistantAuthSession('swim-test', consumed), null, 'wrong targetMode must fail')
    const claimed = claimAssistantAuthSession('send-off', consumed)
    assert.ok(claimed && claimed.auth.status === 'allowed')
    assert.equal(claimed.expiresAt, sess.verifiedAt + MAX_AUTH_TTL_MS)
    assert.equal(claimAssistantAuthSession('send-off', consumed), null, 'replayed claim must fail')
    clearModeHandoff()
  })

  await t.test('drill_to_test_timer_instant_unlock_and_real_silent_recheck_revocation', async st => {
    const cases = [
      { label: 'denied', mode: 'denied' },
      { label: 'unknown', mode: 'unknown' },
      { label: 'club_change', mode: 'club-B' },
      { label: 'team_contraction', mode: 'team-shrink' }
    ]
    for (const item of cases) {
      await st.test(item.label, async sst => {
        clearModeHandoff()
        const dEnv = mountDrill(sst, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1', 't-2'] })
        dEnv.page.onShow()
        for (let i = 0; i < 8; i++) await flush()
        assert.ok(getAssistantAuthSession())
        dEnv.wx.redirectTo = opts => { opts.complete?.() }
        dEnv.page.onSwitchToTestTimer()
        dEnv.page.onUnload()
        assert.ok(getAssistantAuthSession())

        const sEnv = setupSess(sst, { role: 'coach', teamIds: ['t-1', 't-2'] })
        let authReqCount = 0
        const deferred = []
        sEnv.wx.cloud.callFunction = opts => {
          if (opts.name === 'getUserContext') {
            authReqCount++
            deferred.push(() => {
              if (item.mode === 'denied') {
                return Promise.resolve({
                  result: {
                    ok: true, currentMode: 'club',
                    user: { _id: OWNER.account, currentClubId: OWNER.scope, status: 'active' },
                    club: { _id: OWNER.scope, status: 'active' },
                    member: { clubId: OWNER.scope, status: 'active', role: 'parent', teamIds: [] },
                    context: { currentClubId: OWNER.scope, role: 'parent', status: 'active', teamIds: [] }
                  }
                }).then(opts.success)
              }
              if (item.mode === 'unknown') {
                return Promise.resolve({ result: { ok: false } }).then(opts.success)
              }
              if (item.mode === 'club-B') {
                return Promise.resolve({
                  result: {
                    ok: true, currentMode: 'club',
                    user: { _id: OWNER.account, currentClubId: 'club-B', status: 'active' },
                    club: { _id: 'club-B', status: 'active' },
                    member: { clubId: 'club-B', status: 'active', role: 'coach', teamIds: ['t-B'] },
                    context: { currentClubId: 'club-B', role: 'coach', status: 'active', teamIds: ['t-B'] }
                  }
                }).then(opts.success)
              }
              return Promise.resolve({
                result: {
                  ok: true, currentMode: 'club',
                  user: { _id: OWNER.account, currentClubId: OWNER.scope, status: 'active' },
                  club: { _id: OWNER.scope, status: 'active' },
                  member: { clubId: OWNER.scope, status: 'active', role: 'coach', teamIds: ['t-1'] },
                  context: { currentClubId: OWNER.scope, role: 'coach', status: 'active', teamIds: ['t-1'] }
                }
              }).then(opts.success)
            })
            return
          }
          if (opts.name === 'listTeams') {
            if (item.mode === 'club-B') {
              return Promise.resolve({
                result: { ok: true, teams: [{ _id: 't-B', clubId: 'club-B', teamName: 'B队', status: 'active' }] }
              }).then(opts.success)
            }
            if (item.mode === 'team-shrink') {
              return Promise.resolve({
                result: { ok: true, teams: [{ _id: 't-1', clubId: OWNER.scope, teamName: '一队', status: 'active' }] }
              }).then(opts.success)
            }
          }
          return sEnv.origCloud(opts)
        }

        const sp = sEnv.createPage()
        sp.onLoad()
        sp.onShow()
        assert.ok(authReqCount >= 1, 'real background getUserContext must be issued')
        assert.equal(sp.data.access, 'allowed')
        assert.equal(sp.data.timingAvailable, true)
        assert.ok(sp._store !== null)
        assert.equal(sEnv.wx.toasts.includes('正在同步权限，请稍候'), false)

        // Release real held cloud response(s) (authorize may invoke getUserContext twice).
        for (let round = 0; round < 4 && deferred.length; round++) {
          while (deferred.length) deferred.shift()()
          for (let i = 0; i < 8; i++) await flush()
        }
        assert.equal(getAssistantAuthSession(), null, `${item.label} must clear relay session`)
        if (item.mode === 'denied') {
          assert.equal(sp.data.access, 'denied')
          assert.equal(sp.data.timingAvailable, false)
          assert.equal(sp._store, null)
        } else if (item.mode === 'unknown') {
          assert.equal(sp.data.access, 'unknown')
          assert.equal(sp.data.timingAvailable, false)
        } else if (item.mode === 'club-B') {
          assert.equal(sp._owner?.scope, 'club-B')
        } else {
          assert.deepEqual(sp._auth.teamScope, ['t-1'])
        }
      })
    }

    // Drill-side real silent recheck revocation on denied & team contraction.
    await st.test('drill_real_recheck_denied_and_team_shrink', async sst => {
      for (const mode of ['denied', 'team-shrink']) {
        await sst.test(mode, async ssst => {
          clearModeHandoff()
          const sEnv = setupSess(ssst, { role: 'coach', teamIds: ['t-1', 't-2'] })
          const sp = sEnv.createPage()
          sp.onLoad()
          sp.onShow()
          for (let i = 0; i < 8; i++) await flush()
          sEnv.wx.redirectTo = opts => { opts.complete?.() }
          sp.onOpenDrill()
          sp.onUnload()

          let authReqCount = 0
          const deferred = []
          sEnv.wx.cloud.callFunction = opts => {
            if (opts.name === 'getUserContext') {
              authReqCount++
              deferred.push(() => Promise.resolve({
                result: {
                  ok: true, currentMode: 'club',
                  user: { _id: OWNER.account, currentClubId: OWNER.scope, status: 'active' },
                  club: { _id: OWNER.scope, status: 'active' },
                  member: { clubId: OWNER.scope, status: 'active', role: mode === 'denied' ? 'parent' : 'coach', teamIds: mode === 'denied' ? [] : ['t-1'] },
                  context: { currentClubId: OWNER.scope, role: mode === 'denied' ? 'parent' : 'coach', status: 'active', teamIds: mode === 'denied' ? [] : ['t-1'] }
                }
              }).then(opts.success))
              return
            }
            if (opts.name === 'listTeams' && mode === 'team-shrink') {
              return Promise.resolve({
                result: { ok: true, teams: [{ _id: 't-1', clubId: OWNER.scope, teamName: '一队', status: 'active' }] }
              }).then(opts.success)
            }
            return sEnv.origCloud(opts)
          }
          const dPage = makePage(drillPageDef)
          dPage.onLoad({ mode: 'send-off' })
          ssst.after(() => { try { dPage.onUnload() } catch (err) { /* Cleanup. */ } })
          dPage.onShow()
          assert.ok(authReqCount >= 1)
          assert.equal(dPage.data.access, 'allowed')
          assert.equal(dPage.data.loadingGuard, false)

          for (let round = 0; round < 4 && deferred.length; round++) {
            while (deferred.length) deferred.shift()()
            for (let i = 0; i < 8; i++) await flush()
          }
          assert.equal(getAssistantAuthSession(), null)
          if (mode === 'denied') {
            assert.equal(dPage.data.access, 'denied')
            assert.equal(dPage.data.guardVisible, true)
            assert.equal(dPage.data.idleConfig, null)
          } else {
            assert.deepEqual(dPage._auth.teamScope, ['t-1'])
          }
        })
      }
    })
  })

  await t.test('p1_01_absolute_60s_expiry_revokes_pending_relay_and_blocks_all_actions', async st => {
    await st.test('drill_idle_and_running_expire_at_60s', async sst => {
      clearModeHandoff()
      const env = mountDrill(sst, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'] })
      const sess = setAssistantAuthSession({
        status: 'allowed', account: OWNER.account, scope: OWNER.scope, role: 'coach',
        teamScope: ['t-1'], teams: [{ id: 't-1', name: '一队' }]
      }, { mode: 'swim-test' })
      sst.mock.timers.setTime(WALL + 20000)
      issueModeHandoff({ fromMode: 'swim-test', targetMode: 'send-off', sessionGeneration: sess.sessionGeneration })
      // Hold background getUserContext forever so relay remains unconfirmed.
      const origCloud = env.wx.cloud.callFunction
      env.wx.cloud.callFunction = opts => {
        if (opts.name === 'getUserContext') return
        return origCloud(opts)
      }
      const dPage = makePage(drillPageDef)
      dPage.onLoad({ mode: 'send-off' })
      sst.after(() => { try { dPage.onUnload() } catch (err) { /* Cleanup. */ } })
      dPage.onShow()
      assert.equal(dPage.data.access, 'allowed')
      assert.equal(dPage._handoffAuthExpiresAt, WALL + AUTH_SESSION_TTL_MS)

      // Advance to exact absolute expiry (remaining 40s, NOT 60s from switch!).
      sst.mock.timers.tick(40000)
      assert.equal(getAssistantAuthSession(), null)
      assert.equal(dPage._handoffAuthExpiresAt, 0)
      assert.equal(dPage.data.access, 'unknown')
      assert.equal(dPage.data.guardVisible, true)
      assert.equal(dPage.data.idleConfig, null)

      // All privileged actions must be strictly rejected.
      dPage.onAddLane()
      dPage.onStartDrill()
      dPage.onOpenHistory()
      dPage.onOpenRoster({ currentTarget: { dataset: { slot: 1 } } })
      assert.equal(dPage._config.lanes.length, 1)
      assert.equal(dPage._session, null)
      assert.equal(dPage.data.historyOpen, false)
      assert.equal(dPage.data.rosterOpen, false)
    })

    await st.test('drill_running_expires_at_60s', async sst => {
      clearModeHandoff()
      const env = mountDrill(sst, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'] })
      const sess2 = setAssistantAuthSession({
        status: 'allowed', account: OWNER.account, scope: OWNER.scope, role: 'coach',
        teamScope: ['t-1'], teams: [{ id: 't-1', name: '一队' }]
      }, { mode: 'swim-test' })
      issueModeHandoff({ fromMode: 'swim-test', targetMode: 'send-off', sessionGeneration: sess2.sessionGeneration })
      const origCloud = env.wx.cloud.callFunction
      env.wx.cloud.callFunction = opts => {
        if (opts.name === 'getUserContext') return
        return origCloud(opts)
      }
      const dRun = makePage(drillPageDef)
      dRun.onLoad({ mode: 'send-off' })
      sst.after(() => { try { dRun.onUnload() } catch (err) { /* Cleanup. */ } })
      dRun.onShow()
      dRun.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
      dRun.onStartDrill()
      assert.ok(dRun._session, `expected running session, err=${dRun._sessionStorageError} problem=${dRun._storeProblem} notice=${dRun._notice}`)
      assert.equal(dRun._session.state.phase, 'RUNNING')
      env.advance(AUTH_SESSION_TTL_MS)
      assert.equal(dRun._session.state.phase, 'PAUSED')
      assert.equal(dRun._session.state.pauseReason, 'auth-unknown')
      assert.equal(dRun.data.access, 'unknown')
      assert.equal(getAssistantAuthSession(), null)
    })

    await st.test('test_timer_expires_at_60s_without_recheck', async sst => {
      clearModeHandoff()
      const env = mountDrill(sst, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'] })
      const sess = setAssistantAuthSession({
        status: 'allowed', account: OWNER.account, scope: OWNER.scope, role: 'coach',
        teamScope: ['t-1'], teams: [{ id: 't-1', name: '一队' }]
      }, { mode: 'send-off' })
      sst.mock.timers.setTime(WALL + 25000)
      issueModeHandoff({ fromMode: 'send-off', targetMode: 'swim-test', sessionGeneration: sess.sessionGeneration })
      const origCloud = env.wx.cloud.callFunction
      env.wx.cloud.callFunction = opts => {
        if (opts.name === 'getUserContext') return
        return origCloud(opts)
      }
      const sp = makePage(sessionPageDef)
      sp.onLoad()
      sst.after(() => { try { sp.onUnload() } catch (err) { /* Cleanup. */ } })
      sp.onShow()
      assert.equal(sp.data.timingAvailable, true)
      assert.equal(sp._handoffAuthExpiresAt, WALL + AUTH_SESSION_TTL_MS)

      // Advance clock past expiry without relying only on timer (also exercises guard path).
      sst.mock.timers.setTime(WALL + AUTH_SESSION_TTL_MS)
      sp.onOption({ currentTarget: { dataset: { field: 'poolLength', value: 50 } } })
      assert.equal(sp.data.config.poolLength, 25)
      assert.equal(getAssistantAuthSession(), null)
      assert.equal(sp.data.access, 'unknown')
      assert.equal(sp.data.timingAvailable, false)
      sp.onHistory()
      assert.equal(sp.data.historyOpen, false)
      sp.onOpenDrill()
      assert.equal(env.wx.navs.length, 0)
    })
  })

  await t.test('p2_01_onBack_clears_relay_before_navigation_and_blocks_inflight_resurrection', async st => {
    await st.test('test_timer_onBack', async sst => {
      clearModeHandoff()
      const sEnv = setupSess(sst, { role: 'coach', teamIds: ['t-1'] })
      const sp = sEnv.createPage()
      sp.onLoad()
      sp.onShow()
      for (let i = 0; i < 8; i++) await flush()
      assert.ok(getAssistantAuthSession())

      // Queue a slow in-flight _verifyAuthorization() that resolves AFTER onBack().
      const deferred = []
      sEnv.wx.cloud.callFunction = opts => {
        if (opts.name === 'getUserContext') {
          deferred.push(() => sEnv.origCloud(opts))
          return
        }
        return sEnv.origCloud(opts)
      }
      const inFlight = sp._verifyAuthorization()
      const snapshots = []
      sEnv.wx.navigateBack = () => {
        // Record read-only snapshot; assert outside mock callback so try/catch can never swallow failures.
        snapshots.push({ stage: 'navigateBack', relayLive: getAssistantAuthSession() !== null })
      }
      sp.onBack()
      assert.equal(snapshots.length, 1)
      assert.deepEqual(snapshots[0], { stage: 'navigateBack', relayLive: false })
      assert.equal(getAssistantAuthSession(), null)

      while (deferred.length) deferred.shift()()
      await inFlight
      for (let i = 0; i < 6; i++) await flush()
      assert.equal(getAssistantAuthSession(), null, 'stale in-flight allowed response must NEVER resurrect relay')
    })

    await st.test('drill_onBack', async sst => {
      clearModeHandoff()
      const dEnv = mountDrill(sst, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'] })
      dEnv.page.onShow()
      for (let i = 0; i < 8; i++) await flush()
      assert.ok(getAssistantAuthSession())

      const origCloud = dEnv.wx.cloud.callFunction
      const deferred = []
      dEnv.wx.cloud.callFunction = opts => {
        if (opts.name === 'getUserContext') {
          deferred.push(() => origCloud(opts))
          return
        }
        return origCloud(opts)
      }
      const inFlight = dEnv.page._verifyAuthorization()
      const snapshots = []
      dEnv.wx.navigateBack = () => {
        snapshots.push({ stage: 'navigateBack', relayLive: getAssistantAuthSession() !== null })
      }
      dEnv.page.onBack()
      assert.equal(snapshots.length, 1)
      assert.deepEqual(snapshots[0], { stage: 'navigateBack', relayLive: false })
      assert.equal(getAssistantAuthSession(), null)

      while (deferred.length) deferred.shift()()
      await inFlight
      for (let i = 0; i < 6; i++) await flush()
      assert.equal(getAssistantAuthSession(), null, 'stale in-flight allowed response must NEVER resurrect relay')
    })
  })

  await t.test('onBack_clears_relay_and_personal_parent_never_create_relay', async st => {
    clearModeHandoff()
    for (const [label, badOpts] of [
      ['personal', { currentMode: 'personal', role: 'coach' }],
      ['parent', { currentMode: 'club', role: 'parent' }],
      ['swimmer', { currentMode: 'club', role: 'swimmer' }],
      ['disabled_club', { currentMode: 'club', role: 'coach', clubStatus: 'disabled' }]
    ]) {
      await st.test(label, async sst => {
        const env = mountDrill(sst, { mode: 'send-off' }, badOpts)
        env.page.onShow()
        await flush()
        assert.equal(getAssistantAuthSession(), null)
      })
    }

    await st.test('onBack_destroys_relay', async sst => {
      const dEnv = mountDrill(sst, { mode: 'send-off' }, { role: 'coach' })
      dEnv.page.onShow()
      await flush()
      assert.ok(getAssistantAuthSession())
      dEnv.page.onBack()
      assert.equal(getAssistantAuthSession(), null)
    })
  })

  await t.test('no_infinite_renewal_and_hide_30s_expiry', st => {
    st.after(() => {
      try { clearModeHandoff() } finally { st.mock.timers.reset() }
    })
    clearModeHandoff()
    const env = mountDrill(st, { mode: 'send-off' }, { role: 'coach' })
    const sess = setAssistantAuthSession({
      status: 'allowed', account: OWNER.account, scope: OWNER.scope, role: 'coach',
      teamScope: ['t-1'], teams: [{ id: 't-1', name: '一队' }]
    }, { mode: 'swim-test' })
    // Repeated switch at 40s must NOT extend verifiedAt or expiresAt past 60s.
    st.mock.timers.setTime(WALL + 40000)
    issueModeHandoff({ fromMode: 'swim-test', targetMode: 'send-off', sessionGeneration: sess.sessionGeneration })
    const dPage = makePage(drillPageDef)
    st.after(() => { try { dPage.onUnload() } catch (_) {} })
    dPage.onLoad({ mode: 'send-off' })
    dPage.onShow()
    assert.equal(dPage.data.access, 'allowed')
    assert.equal(getAssistantAuthSession().verifiedAt, WALL)
    assert.equal(getAssistantAuthSession().expiresAt, WALL + AUTH_SESSION_TTL_MS)
    st.mock.timers.setTime(WALL + AUTH_SESSION_TTL_MS)
    assert.equal(getAssistantAuthSession(), null)
    dPage.onUnload()

    // onHide exceeding 30s expires relay session automatically.
    const t2 = WALL + 100000
    st.mock.timers.setTime(t2)
    const s2 = setAssistantAuthSession({
      status: 'allowed', account: OWNER.account, scope: OWNER.scope, role: 'coach',
      teamScope: ['t-1'], teams: [{ id: 't-1', name: '一队' }]
    }, { mode: 'send-off' })
    env.page._visible = true
    env.page._handoffSessionGeneration = s2.sessionGeneration
    env.page.onHide()
    st.mock.timers.setTime(t2 + AUTH_HIDE_TTL_MS - 1)
    assert.ok(getAssistantAuthSession())
    st.mock.timers.setTime(t2 + AUTH_HIDE_TTL_MS)
    assert.equal(getAssistantAuthSession(), null)
  })

  await t.test('p1_01_post_expiry_paused_blocks_skip_undo_reassign_and_authorized_pause_keeps_working', async st => {
    clearModeHandoff()
    const env = mountDrill(st, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'] })
    const sess = setAssistantAuthSession({
      status: 'allowed', account: OWNER.account, scope: OWNER.scope, role: 'coach',
      teamScope: ['t-1'], teams: [{ id: 't-1', name: '一队' }]
    }, { mode: 'swim-test' })
    issueModeHandoff({ fromMode: 'swim-test', targetMode: 'send-off', sessionGeneration: sess.sessionGeneration })
    const origCloud = env.wx.cloud.callFunction
    env.wx.cloud.callFunction = opts => {
      if (opts.name === 'getUserContext') return
      return origCloud(opts)
    }
    const dPage = makePage(drillPageDef)
    st.after(() => { try { dPage.onUnload() } catch (_) {} })
    dPage.onLoad({ mode: 'send-off' })
    dPage.onShow()
    dPage.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
    dPage.onStartDrill()
    env.advance(5000)
    assert.equal(dPage._session.state.phase, 'RUNNING')
    dPage.onPrimaryTouchStart({ touches: [{ identifier: 1, clientX: 100, clientY: 500 }] })
    dPage.onPrimaryTouchEnd({ touches: [], changedTouches: [{ identifier: 1, clientX: 100, clientY: 500 }] })
    assert.equal(dPage._session.records.length, 1)

    // Open reassign modal before expiry so we also capture a valid token.
    dPage.onOpenReassign()
    assert.equal(dPage.data.reassignOpen, true)
    const preExpiryToken = dPage._reassignToken

    // Advance to exact 60s absolute expiry -> PAUSED (auth-unknown) with _handoffAuthExpiresAt cleared to 0.
    env.advance(AUTH_SESSION_TTL_MS - 5000)
    assert.equal(dPage._session.state.phase, 'PAUSED')
    assert.equal(dPage._session.state.pauseReason, 'auth-unknown')
    assert.equal(dPage._handoffAuthExpiresAt, 0)
    assert.equal(dPage._hasScope(), false)
    assert.equal(dPage.data.reassignOpen, false)
    assert.equal(getAssistantAuthSession(), null)

    const snapState = structuredClone(dPage._session.state)
    const snapRecords = structuredClone(dPage._session.records)
    const toastStart = env.wx.toasts.length

    // Repeated calls in expired PAUSED state MUST all be blocked with zero state/record mutation.
    for (let i = 0; i < 2; i++) {
      dPage.onSkipCandidate()
      dPage.onUndo()
      dPage.onOpenReassign()
      dPage.onConfirmReassign({ currentTarget: { dataset: { lane: 1, slot: 2, token: preExpiryToken } } })
    }
    assert.equal(dPage.data.reassignOpen, false)
    assert.deepEqual(dPage._session.state, snapState)
    assert.deepEqual(dPage._session.records, snapRecords)
    const newToasts = env.wx.toasts.slice(toastStart)
    assert.ok(newToasts.filter(m => m.includes('跳过')).length >= 2)
    assert.ok(newToasts.filter(m => m.includes('撤销')).length >= 2)
    assert.ok(newToasts.filter(m => m.includes('修正归属')).length >= 4)

    // Authorized PAUSED state MUST preserve existing reassign / skip / undo functionality.
    dPage._applyAuthorization({
      status: 'allowed', account: OWNER.account, scope: OWNER.scope, role: 'coach',
      teamScope: ['t-1'], teams: [{ id: 't-1', name: '一队' }]
    })
    assert.equal(dPage._session.state.phase, 'PAUSED')
    assert.equal(dPage._hasScope(), true)

    dPage.onOpenReassign()
    assert.equal(dPage.data.reassignOpen, true)
    dPage.onConfirmReassign({ currentTarget: { dataset: { lane: 1, slot: 2, token: dPage._reassignToken } } })
    assert.equal(dPage.data.reassignOpen, false)
    assert.equal(dPage._session.records.some(r => r.slotNo === 2 && r.status === 'COMPLETED'), true)

    const beforeSkipLen = dPage._session.records.length
    dPage.onSkipCandidate()
    assert.equal(dPage._session.records.length, beforeSkipLen + 1)
    assert.equal(dPage._session.records.at(-1).status, 'SKIPPED')

    dPage.onUndo()
    assert.equal(dPage._session.records.at(-1).status, 'REVOKED')
  })

  await t.test('p1_02_test_timer_unverified_relay_onBack_fail_revokes_auth_and_reverifies', async st => {
    for (const singlePage of [false, true]) {
      await st.test(singlePage ? 'single_page_stack' : 'multi_page_stack', async sst => {
        clearModeHandoff()
        const sEnv = setupSess(sst, { role: 'coach', teamIds: ['t-1'] })
        const pagesSnap = snapshotDescriptor(global, 'getCurrentPages')
        sst.after(() => restoreDescriptor(pagesSnap))

        const dEnvAuth = setAssistantAuthSession({
          status: 'allowed', account: OWNER.account, scope: OWNER.scope, role: 'coach',
          teamScope: ['t-1'], teams: [{ id: 't-1', name: '一队' }]
        }, { mode: 'send-off' })
        issueModeHandoff({ fromMode: 'send-off', targetMode: 'swim-test', sessionGeneration: dEnvAuth.sessionGeneration })

        let ctxCalls = 0
        const deferred = []
        sEnv.wx.cloud.callFunction = opts => {
          if (opts.name === 'getUserContext') {
            const idx = ++ctxCalls
            deferred.push({ idx, run: () => sEnv.origCloud(opts) })
            return
          }
          return sEnv.origCloud(opts)
        }

        const sp = sEnv.createPage()
        if (singlePage) {
          global.getCurrentPages = () => [sp]
        } else {
          global.getCurrentPages = () => [{}, sp]
        }
        sp.onLoad()
        sp.onShow()
        assert.equal(sp.data.access, 'allowed')
        assert.equal(sp.data.timingAvailable, true)
        assert.ok(sp._handoffAuthExpiresAt > 0)
        assert.equal(ctxCalls, 1)

        const navEvents = []
        const snapshots = []
        sEnv.wx.navigateBack = opts => {
          navEvents.push('navigateBack')
          snapshots.push({
            stage: 'navigateBack',
            auth: sp._auth,
            expiresAt: sp._handoffAuthExpiresAt,
            relayedAuthActive: sp._relayedAuthActive,
            hasScope: sp._hasScope(),
            access: sp.data.access,
            timingAvailable: sp.data.timingAvailable,
            leavingAssistant: sp._leavingAssistant,
            relayLive: getAssistantAuthSession() !== null
          })
          opts.fail?.({ errMsg: 'navigateBack:fail' })
        }
        sEnv.wx.redirectTo = opts => {
          navEvents.push('redirectTo')
          snapshots.push({
            stage: 'redirectTo',
            auth: sp._auth,
            expiresAt: sp._handoffAuthExpiresAt,
            relayedAuthActive: sp._relayedAuthActive,
            hasScope: sp._hasScope(),
            access: sp.data.access,
            timingAvailable: sp.data.timingAvailable,
            leavingAssistant: sp._leavingAssistant,
            relayLive: getAssistantAuthSession() !== null
          })
          opts.fail?.({ errMsg: 'redirectTo:fail' })
        }

        const callsBeforeBack = ctxCalls
        sp.onBack()
        assert.deepEqual(navEvents, singlePage ? ['navigateBack', 'redirectTo'] : ['navigateBack'])
        assert.equal(snapshots.length, singlePage ? 2 : 1)
        for (const [i, stage] of navEvents.entries()) {
          assert.deepEqual(snapshots[i], {
            stage,
            auth: null,
            expiresAt: 0,
            relayedAuthActive: false,
            hasScope: false,
            access: 'checking',
            timingAvailable: false,
            leavingAssistant: true,
            relayLive: false
          })
        }
        assert.equal(sp._leaving, null)
        assert.equal(sp._leavingAssistant, false)
        assert.equal(sp.data.leaving, false)
        assert.equal(sp._auth, null)
        assert.equal(sp._hasScope(), false)
        assert.equal(sp.data.timingAvailable, false)
        assert.ok(ctxCalls > callsBeforeBack, 'failed back from unverified relay must re-trigger cloud verification')

        // Subsequent privileged actions must stay blocked until new cloud check succeeds.
        sp.onOption({ currentTarget: { dataset: { field: 'poolLength', value: 50 } } })
        assert.equal(sp.data.config.poolLength, 25)
        sp.onPrimaryTouchStart({
          currentTarget: { dataset: { generation: sp._generation, phase: sp.data.phase } },
          touches: [{ identifier: 1, clientX: 100, clientY: 500 }]
        })
        assert.equal(sp._session || null, null)
        assert.equal(sp._contact || null, null)
        sp.onOpenDrill()
        assert.equal(sEnv.wx.navs.length, 0)

        // Release stale pre-back response: MUST NOT resurrect auth.
        const stale = deferred.filter(d => d.idx === 1)
        stale.forEach(d => d.run())
        for (let i = 0; i < 6; i++) await flush()
        assert.equal(sp._auth, null)
        assert.equal(sp._hasScope(), false)

        // Release fresh post-failure verification response(s): formal auth succeeds with _handoffAuthExpiresAt === 0.
        for (let round = 0; round < 4; round++) {
          const batch = deferred.filter(d => d.idx > 1 && !d.done)
          if (!batch.length) break
          batch.forEach(d => { d.done = true; d.run() })
          for (let i = 0; i < 8; i++) await flush()
        }
        assert.equal(sp.data.access, 'allowed')
        assert.equal(sp._hasScope(), true)
        assert.equal(sp._handoffAuthExpiresAt, 0)
        assert.equal(sp._relayedAuthActive, false)
      })
    }
  })

  await t.test('p2_01_drill_onBack_all_fallback_fail_resets_lock_revokes_relay_and_reverifies', async st => {
    await st.test('unverified_relay_all_nav_fail', async sst => {
      clearModeHandoff()
      const env = mountDrill(sst, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'] })
      const sess = setAssistantAuthSession({
        status: 'allowed', account: OWNER.account, scope: OWNER.scope, role: 'coach',
        teamScope: ['t-1'], teams: [{ id: 't-1', name: '一队' }]
      }, { mode: 'swim-test' })
      issueModeHandoff({ fromMode: 'swim-test', targetMode: 'send-off', sessionGeneration: sess.sessionGeneration })

      const origCloud = env.wx.cloud.callFunction
      let ctxCalls = 0
      const deferred = []
      env.wx.cloud.callFunction = opts => {
        if (opts.name === 'getUserContext') {
          const idx = ++ctxCalls
          deferred.push({ idx, run: () => origCloud(opts) })
          return
        }
        return origCloud(opts)
      }

      const dPage = makePage(drillPageDef)
      sst.after(() => { try { dPage.onUnload() } catch (_) {} })
      dPage.onLoad({ mode: 'send-off' })
      dPage.onShow()
      assert.equal(dPage.data.access, 'allowed')
      assert.ok(dPage._handoffAuthExpiresAt > 0)
      assert.equal(ctxCalls, 1)

      const navEvents = []
      const snapshots = []
      const snap = stage => snapshots.push({
        stage,
        authStatus: dPage._auth ? dPage._auth.status : null,
        expiresAt: dPage._handoffAuthExpiresAt,
        relayedAuthActive: dPage._relayedAuthActive,
        hasScope: dPage._hasScope(),
        access: dPage.data.access,
        leavingAssistant: dPage._leavingAssistant,
        relayLive: getAssistantAuthSession() !== null
      })
      env.wx.navigateBack = opts => {
        navEvents.push('navigateBack')
        snap('navigateBack')
        opts.fail?.({ errMsg: 'navigateBack:fail' })
      }
      env.wx.reLaunch = opts => {
        navEvents.push('reLaunch')
        snap('reLaunch')
        opts.fail?.({ errMsg: 'reLaunch:fail' })
      }
      env.wx.redirectTo = opts => {
        navEvents.push('redirectTo')
        snap('redirectTo')
        opts.fail?.({ errMsg: 'redirectTo:fail' })
      }

      dPage.onBack()
      assert.deepEqual(navEvents, ['navigateBack', 'reLaunch', 'redirectTo'])
      assert.equal(snapshots.length, 3)
      for (const [i, stage] of ['navigateBack', 'reLaunch', 'redirectTo'].entries()) {
        assert.deepEqual(snapshots[i], {
          stage,
          authStatus: null,
          expiresAt: 0,
          relayedAuthActive: false,
          hasScope: false,
          access: 'checking',
          leavingAssistant: true,
          relayLive: false
        })
      }
      assert.equal(dPage._leavingAssistant, false)
      assert.equal(dPage._auth, null)
      assert.equal(dPage._hasScope(), false)
      assert.ok(ctxCalls > 1, 'failed back from unverified relay must re-trigger cloud verification')

      // Stale pre-back response must NOT resurrect auth.
      deferred.filter(d => d.idx === 1).forEach(d => d.run())
      for (let i = 0; i < 6; i++) await flush()
      assert.equal(dPage._auth, null)

      // Fresh verification unlocks page and allows interacting & navigating back again.
      for (let round = 0; round < 4; round++) {
        const batch = deferred.filter(d => d.idx > 1 && !d.done)
        if (!batch.length) break
        batch.forEach(d => { d.done = true; d.run() })
        for (let i = 0; i < 8; i++) await flush()
      }
      assert.equal(dPage.data.access, 'allowed')
      assert.equal(dPage._handoffAuthExpiresAt, 0)
      dPage.onAddLane()
      assert.equal(dPage._config.lanes.length, 2)
      navEvents.length = 0
      snapshots.length = 0
      dPage.onBack()
      assert.deepEqual(navEvents, ['navigateBack', 'reLaunch', 'redirectTo'])
      assert.equal(snapshots.length, 3)
      for (const [i, stage] of ['navigateBack', 'reLaunch', 'redirectTo'].entries()) {
        assert.deepEqual(snapshots[i], {
          stage,
          authStatus: 'allowed',
          expiresAt: 0,
          relayedAuthActive: false,
          hasScope: false,
          access: 'allowed',
          leavingAssistant: true,
          relayLive: false
        })
      }
      assert.equal(dPage._leavingAssistant, false)
      assert.equal(dPage._hasScope(), true)
    })

    await st.test('authorized_reLaunch_throws_and_no_redirectTo_recovers_lock', async sst => {
      clearModeHandoff()
      const dEnv = mountDrill(sst, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'] })
      dEnv.page.onShow()
      for (let i = 0; i < 8; i++) await flush()
      assert.equal(dEnv.page._handoffAuthExpiresAt, 0)
      assert.equal(dEnv.page._hasScope(), true)

      dEnv.wx.navigateBack = opts => opts.fail?.({ errMsg: 'navigateBack:fail' })
      dEnv.wx.reLaunch = () => { throw new Error('reLaunch sync error') }
      delete dEnv.wx.redirectTo

      assert.doesNotThrow(() => dEnv.page.onBack())
      assert.equal(dEnv.page._leavingAssistant, false)
      assert.equal(dEnv.wx.toasts.at(-1), '请再按一次返回首页。')
      dEnv.page.onAddLane()
      assert.equal(dEnv.page._config.lanes.length, 2)
    })
  })

  await t.test('p2_01_drill_onBack_unload_before_async_fail_blocks_home_fallback_and_reverify', async st => {
    await st.test('unload_before_navigateBack_fail', async sst => {
      clearModeHandoff()
      const env = mountDrill(sst, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'] })
      const sess = setAssistantAuthSession({
        status: 'allowed', account: OWNER.account, scope: OWNER.scope, role: 'coach',
        teamScope: ['t-1'], teams: [{ id: 't-1', name: '一队' }]
      }, { mode: 'swim-test' })
      issueModeHandoff({ fromMode: 'swim-test', targetMode: 'send-off', sessionGeneration: sess.sessionGeneration })
      const origCloud = env.wx.cloud.callFunction
      let ctxCalls = 0
      env.wx.cloud.callFunction = opts => {
        if (opts.name === 'getUserContext') { ctxCalls++; return }
        return origCloud(opts)
      }
      const dPage = makePage(drillPageDef)
      sst.after(() => { try { dPage.onUnload() } catch (_) {} })
      dPage.onLoad({ mode: 'send-off' })
      dPage.onShow()
      assert.equal(ctxCalls, 1)

      let navBackOpts = null
      const fallbackCalls = []
      env.wx.navigateBack = opts => { navBackOpts = opts }
      env.wx.reLaunch = opts => fallbackCalls.push({ api: 'reLaunch', opts })
      env.wx.redirectTo = opts => fallbackCalls.push({ api: 'redirectTo', opts })

      dPage.onBack()
      assert.ok(navBackOpts)
      dPage.onUnload()
      navBackOpts.fail?.({ errMsg: 'navigateBack:fail' })
      assert.deepEqual(fallbackCalls, [])
      assert.equal(ctxCalls, 1)
    })

    await st.test('unload_before_reLaunch_fail', async sst => {
      clearModeHandoff()
      const env = mountDrill(sst, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'] })
      const origCloud = env.wx.cloud.callFunction
      let ctxCalls = 0
      env.wx.cloud.callFunction = opts => {
        if (opts.name === 'getUserContext') { ctxCalls++; return origCloud(opts) }
        return origCloud(opts)
      }
      const dPage = makePage(drillPageDef)
      sst.after(() => { try { dPage.onUnload() } catch (_) {} })
      dPage.onLoad({ mode: 'send-off' })
      dPage.onShow()
      for (let i = 0; i < 8; i++) await flush()
      const callsBefore = ctxCalls

      let reLaunchOpts = null
      const redirectCalls = []
      env.wx.navigateBack = opts => opts.fail?.({ errMsg: 'navigateBack:fail' })
      env.wx.reLaunch = opts => { reLaunchOpts = opts }
      env.wx.redirectTo = opts => redirectCalls.push(opts)

      dPage.onBack()
      assert.ok(reLaunchOpts)
      dPage.onUnload()
      reLaunchOpts.fail?.({ errMsg: 'reLaunch:fail' })
      assert.deepEqual(redirectCalls, [])
      assert.equal(ctxCalls, callsBefore)
    })
  })

  await t.test('p2_01_test_timer_onBack_stale_success_and_unload_fail_guards', async st => {
    await st.test('stale_navigateBack_success_does_not_clear_new_session', async sst => {
      clearModeHandoff()
      const sEnv = setupSess(sst, { role: 'coach', teamIds: ['t-1'] })
      const sp = sEnv.createPage()
      sp.onLoad()
      sp.onShow()
      for (let i = 0; i < 8; i++) await flush()
      assert.ok(getAssistantAuthSession())

      let navBackOpts = null
      sEnv.wx.navigateBack = opts => { navBackOpts = opts }
      sp.onBack()
      assert.ok(navBackOpts)
      assert.equal(getAssistantAuthSession(), null)

      // Establish a brand-new relay session before stale navigateBack.success fires.
      const newSess = setAssistantAuthSession({
        status: 'allowed', account: OWNER.account, scope: OWNER.scope, role: 'coach',
        teamScope: ['t-1'], teams: [{ id: 't-1', name: '一队' }]
      }, { mode: 'send-off' })
      assert.ok(newSess)

      navBackOpts.success?.()
      const liveAfter = getAssistantAuthSession()
      assert.ok(liveAfter, 'stale navigateBack.success must NOT clear a newer auth session')
      assert.equal(liveAfter.sessionGeneration, newSess.sessionGeneration)
    })

    await st.test('stale_redirectTo_success_and_unload_before_fail', async sst => {
      clearModeHandoff()
      const sEnv = setupSess(sst, { role: 'coach', teamIds: ['t-1'] })
      const pagesSnap = snapshotDescriptor(global, 'getCurrentPages')
      sst.after(() => restoreDescriptor(pagesSnap))
      const sp = sEnv.createPage()
      global.getCurrentPages = () => [sp]
      sp.onLoad()
      sp.onShow()
      for (let i = 0; i < 8; i++) await flush()

      let redirectOpts = null
      sEnv.wx.navigateBack = opts => opts.fail?.({ errMsg: 'navigateBack:fail' })
      sEnv.wx.redirectTo = opts => { redirectOpts = opts }
      sp.onBack()
      assert.ok(redirectOpts)
      assert.equal(getAssistantAuthSession(), null)

      const newer = setAssistantAuthSession({
        status: 'allowed', account: OWNER.account, scope: OWNER.scope, role: 'coach',
        teamScope: ['t-1'], teams: [{ id: 't-1', name: '一队' }]
      }, { mode: 'send-off' })
      redirectOpts.success?.()
      assert.equal(getAssistantAuthSession()?.sessionGeneration, newer.sessionGeneration)

      // Now verify onUnload() before navigateBack.fail blocks redirectTo and _verifyAuthorization().
      const sp2 = sEnv.createPage()
      global.getCurrentPages = () => [sp2]
      let ctxCalls = 0
      sEnv.wx.cloud.callFunction = opts => {
        if (opts.name === 'getUserContext') { ctxCalls++; return sEnv.origCloud(opts) }
        return sEnv.origCloud(opts)
      }
      sp2.onLoad()
      sp2.onShow()
      for (let i = 0; i < 8; i++) await flush()
      const callsBefore = ctxCalls

      let nav2Opts = null
      const redirectCalls = []
      sEnv.wx.navigateBack = opts => { nav2Opts = opts }
      sEnv.wx.redirectTo = opts => redirectCalls.push(opts)
      sp2.onBack()
      assert.ok(nav2Opts)
      sp2.onUnload()
      nav2Opts.fail?.({ errMsg: 'navigateBack:fail' })
      assert.deepEqual(redirectCalls, [])
      assert.equal(ctxCalls, callsBefore)
    })
  })

  await t.test('p2_01_drill_onBack_leaveGen_captured_before_async_guard_modal', async st => {
    const setupGuardedDrill = async sst => {
      clearModeHandoff()
      const env = mountDrill(sst, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'] })
      env.page.onShow()
      for (let i = 0; i < 8; i++) await flush()
      env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
      const origSet = env.wx.setStorageSync
      env.wx.setStorageSync = k => { origSet(k, '<<<CORRUPT_BEGIN>>>') }
      env.page.onStartDrill()
      env.wx.setStorageSync = origSet
      assert.equal(env.page._session, null)
      assert.equal(env.page._saveFailureKind, 'begin_failed')
      assert.equal(env.page._store.unconfirmed, true)
      assert.equal(env.page._store.protectionReason, 'corrupt')
      const modals = []
      const navCalls = []
      env.wx.showModal = opts => modals.push(opts)
      env.wx.navigateBack = opts => navCalls.push({ api: 'navigateBack', opts })
      env.wx.reLaunch = opts => navCalls.push({ api: 'reLaunch', opts })
      env.wx.redirectTo = opts => navCalls.push({ api: 'redirectTo', opts })
      return { env, modals, navCalls }
    }

    await st.test('unload_while_leave_modal_pending', async sst => {
      const { env, modals, navCalls } = await setupGuardedDrill(sst)
      env.page.onBack()
      assert.equal(modals.length, 1)

      env.page.onUnload()
      const newSess = setAssistantAuthSession({
        status: 'allowed', account: OWNER.account, scope: OWNER.scope, role: 'coach',
        teamScope: ['t-1'], teams: [{ id: 't-1', name: '一队' }]
      }, { mode: 'swim-test' })
      assert.ok(newSess)

      modals[0].success?.({ confirm: true })
      assert.equal(getAssistantAuthSession()?.sessionGeneration, newSess.sessionGeneration)
      assert.deepEqual(navCalls, [])
    })

    await st.test('newer_leave_bumps_leaveGen_while_modal_pending', async sst => {
      const { env, modals, navCalls } = await setupGuardedDrill(sst)
      const genBefore = env.page._leaveGen
      env.page.onBack()
      assert.equal(modals.length, 1)
      const gen1 = env.page._leaveGen
      assert.ok(gen1 > genBefore)

      // Trigger another onBack() while modal 1 is still pending (modal 1 stays open via _leaveModalOpen,
      // while _leaveGen increments before _guardActiveLeave).
      env.page.onBack()
      assert.equal(modals.length, 1)
      const gen2 = env.page._leaveGen
      assert.ok(gen2 > gen1)

      const newSess = setAssistantAuthSession({
        status: 'allowed', account: OWNER.account, scope: OWNER.scope, role: 'coach',
        teamScope: ['t-1'], teams: [{ id: 't-1', name: '一队' }]
      }, { mode: 'send-off' })
      assert.ok(newSess)

      // Confirming modal 1 enters the async release callback, where the first-line leaveGen guard MUST block it.
      modals[0].success?.({ confirm: true })
      assert.equal(getAssistantAuthSession()?.sessionGeneration, newSess.sessionGeneration)
      assert.deepEqual(navCalls, [])
      assert.equal(env.page._leavingAssistant, false)
    })

    await st.test('cancel_modal_then_retry_onBack_works', async sst => {
      const { env, modals, navCalls } = await setupGuardedDrill(sst)
      env.page.onBack()
      assert.equal(modals.length, 1)
      const gen1 = env.page._leaveGen
      modals[0].success?.({ confirm: false })
      assert.equal(env.page._leaveModalOpen, false)
      assert.deepEqual(navCalls, [])

      env.page.onBack()
      assert.equal(modals.length, 2)
      assert.ok(env.page._leaveGen > gen1)
      modals[1].success?.({ confirm: true })
      assert.equal(navCalls.length, 1)
      assert.equal(navCalls[0].api, 'navigateBack')
    })
  })
})

test('Goal 3/4/6: unified typography, config color layering, timing page graceLabel/hasSwimming/isTouchTarget, 4-tier hierarchy, and 10-overdue <1024B patch', () => {
  const drillWxss = fs.readFileSync(path.join(__dirname, '../../miniprogram/training-assistant/pages/drill/drill.wxss'), 'utf8')
  const drillWxml = fs.readFileSync(path.join(__dirname, '../../miniprogram/training-assistant/pages/drill/drill.wxml'), 'utf8')
  const sessionWxss = fs.readFileSync(path.join(__dirname, '../../miniprogram/training-assistant/pages/session/session.wxss'), 'utf8')

  // Goal 3: zero monospace overrides, narrowed tabular-nums (P2-05: inspect full declaration blocks).
  assert.doesNotMatch(drillWxss, /monospace/i)
  assert.doesNotMatch(sessionWxss, /monospace/i)
  const hasTabularInSelectorBlock = (css, selectorPattern) => {
    const blockRe = /([^{}]+)\{([^{}]*)\}/g
    let match
    while ((match = blockRe.exec(css)) !== null) {
      if (selectorPattern.test(match[1]) && /font-variant-numeric\s*:\s*[^;]*tabular-nums/i.test(match[2])) {
        return true
      }
    }
    return false
  }
  const gapSelectorRe = /\.swim-gaps\b|\.swim-gap-leader\b|\.swim-gap-adjacent\b/
  assert.equal(hasTabularInSelectorBlock(sessionWxss, gapSelectorRe), false, 'gap selectors must not declare tabular-nums')
  assert.equal(hasTabularInSelectorBlock('.swim-gaps { font-variant-numeric: tabular-nums; }', gapSelectorRe), true)
  assert.match(sessionWxss, /\.swim-clock\s*\{[^}]*tabular-nums/)
  assert.match(drillWxss, /\.drill-num\s*\{\s*font-family:\s*inherit;\s*\}/)
  assert.match(drillWxss, /\.drill-clock-main\s*\{[^}]*tabular-nums/)
  assert.match(drillWxss, /\.drill-total-clock-val\s*\{[^}]*tabular-nums/)
  assert.match(drillWxss, /\.drill-live-net\s*\{[^}]*tabular-nums/)

  // Goal 4: config color layering and -1s/+1s tool button classes.
  assert.match(drillWxss, /\.drill-page \.drill-pill\s*\{[^}]*#f3f6fa/i)
  assert.match(drillWxss, /\.drill-page \.drill-pill-active\s*\{[^}]*#dceeff/i)
  assert.match(drillWxss, /\.drill-page \.drill-chip-btn\s*\{[^}]*#ffffff/i)
  assert.match(drillWxss, /\.drill-page \.drill-slot-chip\s*\{[^}]*#f8fafc/i)
  assert.match(drillWxss, /\.drill-page \.drill-slot-bound\s*\{[^}]*#ecfdf5/i)
  assert.match(drillWxml, /class="drill-chip-btn"[^>]*data-delta="-1000"[^>]*bindtap="onAdjustStagger"/)
  assert.match(drillWxml, /class="drill-chip-btn"[^>]*data-delta="1000"[^>]*bindtap="onAdjustStagger"/)

  // Goal 6: WXML/WXSS 4-tier hierarchy and constant grace badge.
  assert.match(drillWxml, /clockPanel\.graceLabel/)
  assert.match(drillWxml, /drill-mini-lane-swimming/)
  assert.match(drillWxml, /drill-mini-lane-target/)
  assert.match(drillWxml, /drill-mini-target-tag/)
  assert.match(drillWxml, /drill-row-waiting/)
  assert.match(drillWxml, /drill-row-swimming/)
  assert.match(drillWxml, /drill-badge-swimming/)
  assert.match(drillWxml, /drill-badge-target/)
  assert.match(drillWxml, /drill-badge-target-sm/)
  const swimNetIdx = drillWxss.indexOf('.drill-row-swimming .drill-live-net')
  const redNetIdx = drillWxss.indexOf('.drill-live-net.drill-status-red')
  assert.ok(swimNetIdx !== -1 && redNetIdx > swimNetIdx, '.drill-live-net.drill-status-red must override .drill-row-swimming .drill-live-net')

  // ViewModel fields: clockPanel.graceLabel, laneCards.hasSwimming, laneCards.isTouchTarget (all_lanes & focus_lane).
  let cfg = Config.createDefaultConfig()
  cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 1, staggerMs: 0 })
  cfg = Config.addLane(cfg, 1)
  cfg = Config.updateSet(cfg, 0, { periodMs: 60000, repetitions: 2, restMs: 0 })
  cfg = Config.setLaneOverride(cfg, 0, 2, { periodMs: 40000 })
  cfg.countdownSec = 0
  cfg.graceMs = 10000
  cfg.touchScope = 'all_lanes'
  const sLane = Engine.createDrillSession({ id: 'vm-lane-flags', owner: OWNER, config: cfg, wallNow: WALL })
  Engine.advanceClock(sLane, { time: 0, wall: WALL })
  const vmAll = buildDrillViewModel({ session: sLane, config: cfg, auth: { status: 'allowed' }, activeMs: 10000, maySeeName: () => false })
  assert.equal(vmAll.clockPanel.graceLabel, '宽限 10s')
  assert.equal(vmAll.laneCards[0].hasSwimming, true)
  assert.equal(vmAll.laneCards[1].hasSwimming, true)
  assert.equal(vmAll.laneCards[0].isTouchTarget, false)
  assert.equal(vmAll.laneCards[1].isTouchTarget, true)

  Engine.setTouchScope(sLane, 'focus_lane')
  const vmFocus = buildDrillViewModel({ session: sLane, config: sLane.state.config, auth: { status: 'allowed' }, activeMs: 10000, maySeeName: () => false })
  assert.equal(vmFocus.laneCards[0].isTouchTarget, true)
  assert.equal(vmFocus.laneCards[1].isTouchTarget, false)

  // Infinite grace label.
  const cfgInf = { ...cfg, graceMs: null }
  const sInf = Engine.createDrillSession({ id: 'vm-grace-inf', owner: OWNER, config: cfgInf, wallNow: WALL })
  Engine.advanceClock(sInf, { time: 0, wall: WALL })
  const vmInf = buildDrillViewModel({ session: sInf, config: cfgInf, auth: { status: 'allowed' }, activeMs: 10000, maySeeName: () => false })
  assert.equal(vmInf.clockPanel.graceLabel, '不限宽限')

  // Stress test: 10 swimmers simultaneously OVERDUE with carryover prefix, regular 50ms & second-boundary 50ms patch < 1024B UTF-8!
  let cfg10 = Config.createDefaultConfig()
  cfg10 = Config.updateLaneSettings(cfg10, 1, { swimmerCount: 10, staggerMs: 1000 })
  cfg10 = Config.updateSet(cfg10, 0, { periodMs: 20000, repetitions: 1, restMs: 0 })
  cfg10 = Config.addSet(cfg10, 0)
  cfg10 = Config.updateSet(cfg10, 1, { periodMs: 20000, repetitions: 1, restMs: 0 })
  cfg10.countdownSec = 0
  cfg10.graceMs = 15000
  const s10 = Engine.createDrillSession({ id: 'stress-10-overdue', owner: OWNER, config: cfg10, wallNow: WALL })
  Engine.advanceClock(s10, { time: 0, wall: WALL })
  // All 10 swimmers start in [0..9000], deadlines [20000..29000], carry over into set 2 at 29000; at 30000 all 10 are OVERDUE!
  Engine.advanceClock(s10, { time: 30000, wall: WALL + 30000 })
  const vmPrev = buildDrillViewModel({ session: s10, config: cfg10, auth: { status: 'allowed' }, activeMs: 30980, maySeeName: () => false })
  const vmNext = buildDrillViewModel({ session: s10, config: cfg10, auth: { status: 'allowed' }, activeMs: 31030, maySeeName: () => false })
  const drillFmtStress = loadInlineDrillFmt()
  assert.equal(vmPrev.focusLane.rows.filter(r => drillFmtStress.isOverdue(r, vmPrev.focusLane.useClockDerived, vmPrev.focusLane.clockMs, vmPrev.focusLane.baseT)).length, 10)
  assert.equal(vmNext.focusLane.rows.filter(r => drillFmtStress.isOverdue(r, vmNext.focusLane.useClockDerived, vmNext.focusLane.clockMs, vmNext.focusLane.baseT)).length, 10)
  assert.ok(vmNext.focusLane.rows.every(r => r.statusText === '' && drillFmtStress.statusText(r, true, vmNext.focusLane.clockMs, vmNext.focusLane.baseT).startsWith('第1组 · ')))
  const patch10 = diffViewModel(vmPrev, vmNext)
  assert.equal(Object.prototype.hasOwnProperty.call(patch10, 'focusLane.rows'), false)
  const patch10Bytes = Buffer.byteLength(JSON.stringify(patch10), 'utf8')
  assert.ok(patch10Bytes < 1024, `10-overdue 50ms patch exceeded 1024B: ${patch10Bytes}B`)
})

test('UI-1: stagger interval stepper clearly displays current seconds (5s -> 6s -> 同时 (0s) -> 10s)', async t => {
  const drillWxml = fs.readFileSync(path.join(__dirname, '../../miniprogram/training-assistant/pages/drill/drill.wxml'), 'utf8')
  const drillWxss = fs.readFileSync(path.join(__dirname, '../../miniprogram/training-assistant/pages/drill/drill.wxss'), 'utf8')

  // Verify two-row symmetric structure: row 1 stepper (-1s, staggerText, +1s), row 2 preset pills.
  const staggerBlock = drillWxml.match(/错峰间隔[\s\S]*?idleConfig\.presets\.stagger[\s\S]*?<\/view>/)
  assert.ok(staggerBlock, 'missing stagger interval section in drill.wxml')
  assert.match(staggerBlock[0], /class="drill-stepper"/)
  assert.match(staggerBlock[0], /class="drill-step-val drill-stagger-val drill-num"[^>]*>\{\{idleConfig\.activeLane\.staggerText\}\}/)
  assert.match(staggerBlock[0], /data-delta="-1000"[^>]*bindtap="onAdjustStagger"/)
  assert.match(staggerBlock[0], /data-delta="1000"[^>]*bindtap="onAdjustStagger"/)
  assert.match(drillWxss, /\.drill-stagger-val\s*\{/)
  assert.doesNotMatch(drillWxss, /monospace/i)

  const env = mountDrill(t, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'] })
  env.page.onShow()
  await flush()

  // Default 5s
  assert.equal(env.page.data.idleConfig.activeLane.staggerMs, 5000)
  assert.equal(env.page.data.idleConfig.activeLane.staggerText, '5s')

  // +1s -> 6s (non-preset value: presets all inactive, reading shows '6s')
  env.page.onAdjustStagger({ currentTarget: { dataset: { delta: 1000 } } })
  assert.equal(env.page.data.idleConfig.activeLane.staggerMs, 6000)
  assert.equal(env.page.data.idleConfig.activeLane.staggerText, '6s')
  assert.equal(
    env.page.data.idleConfig.presets.stagger.some(p => p.value === env.page.data.idleConfig.activeLane.staggerMs),
    false
  )

  // Step down 6 times -> 0s ('同时 (0s)', preset 0 active)
  for (let i = 0; i < 6; i++) {
    env.page.onAdjustStagger({ currentTarget: { dataset: { delta: -1000 } } })
  }
  assert.equal(env.page.data.idleConfig.activeLane.staggerMs, 0)
  assert.equal(env.page.data.idleConfig.activeLane.staggerText, '同时 (0s)')
  assert.equal(
    env.page.data.idleConfig.presets.stagger.some(p => p.value === env.page.data.idleConfig.activeLane.staggerMs),
    true
  )

  // Select 10s preset -> '10s'
  env.page.onSetStagger({ currentTarget: { dataset: { value: 10000 } } })
  assert.equal(env.page.data.idleConfig.activeLane.staggerMs, 10000)
  assert.equal(env.page.data.idleConfig.activeLane.staggerText, '10s')
})

// --- v2.0.17 17-A: Chasing Display, Lag Text, Settlement & Template Contracts ---

test('17-A: formatScheduleLagText, live chasing vs net-overdue states, carryover prefix parsing, 5 settlement outlets, WXML/WXSS rules, and redaction', async t => {
  // 1. Lag text boundaries (<60s vs >=60s).
  assert.equal(formatScheduleLagText(0), '')
  assert.equal(formatScheduleLagText(-10), '')
  assert.equal(formatScheduleLagText(null), '')
  assert.equal(formatScheduleLagText(840), '滞后 0.84s')
  assert.equal(formatScheduleLagText(1840), '滞后 1.84s')
  assert.equal(formatScheduleLagText(59994), '滞后 59.99s')
  assert.equal(formatScheduleLagText(59995), '滞后 01:00.00')
  assert.equal(formatScheduleLagText(61840), '滞后 01:01.84')

  // 2. Live chasing visual state (R2 62840 -> 90500 chasing -> 92840 boundary -> 93100 net overdue).
  let cfg = Config.createDefaultConfig()
  cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 1, staggerMs: 0 })
  cfg = Config.updateSet(cfg, 0, { periodMs: 30000, repetitions: 5, restMs: 0 })
  cfg.countdownSec = 0
  cfg.graceMs = 10000
  const s = Engine.createDrillSession({ id: 'page-17a-live', owner: OWNER, config: cfg, wallNow: WALL })
  Engine.advanceClock(s, { time: 0, wall: WALL })
  Engine.recordTouch(s, { time: 24640, wall: WALL + 24640 })
  Engine.recordTouch(s, { time: 62840, wall: WALL + 62840 })

  const vmChase = buildDrillViewModel({ session: s, config: cfg, auth: { status: 'allowed' }, activeMs: 90500, maySeeName: () => false })
  assert.equal(vmChase.focusLane.rows[0].isOverdue, true)
  assert.equal(vmChase.focusLane.rows[0].isNetOverdue, false)
  assert.equal(vmChase.focusLane.rows[0].statusText, '追表中')
  assert.equal(vmChase.clockPanel.overdueText, '')
  assert.equal(vmChase.laneCards[0].overdueCount, 0)
  assert.equal(vmChase.laneCards[0].hasSwimming, true)
  assert.equal(vmChase.laneCards[0].statusText, '追表中')
  assert.ok(vmChase.dock.primarySubtitle.includes('追表中'), vmChase.dock.primarySubtitle)
  assert.equal(vmChase.dock.primarySubtitle.includes('超时'), false)

  // Exact netMs === periodMs (92840) stays non-red chasing.
  const vmEq = buildDrillViewModel({ session: s, config: cfg, auth: { status: 'allowed' }, activeMs: 92840, maySeeName: () => false })
  assert.equal(vmEq.focusLane.rows[0].isNetOverdue, false)
  assert.equal(vmEq.clockPanel.overdueText, '')

  // Past periodMs at 93100 (liveNet 30260 > 30000): turns red with net overtime +00.26s and real grace remaining 6.9s.
  const vmNetLate = buildDrillViewModel({ session: s, config: cfg, auth: { status: 'allowed' }, activeMs: 93100, maySeeName: () => false })
  assert.equal(vmNetLate.focusLane.rows[0].isNetOverdue, true)
  assert.equal(vmNetLate.focusLane.rows[0].statusText, '超时 +00.26s')
  assert.equal(vmNetLate.clockPanel.overdueText, '宽限中(超时1人) 1号 +00.26s · 剩6.9s')
  assert.equal(vmNetLate.clockPanel.overdueText.includes('+03.10s'), false)
  assert.equal(vmNetLate.laneCards[0].overdueCount, 1)
  assert.ok(vmNetLate.dock.primarySubtitle.includes('超时 +00.26s'), vmNetLate.dock.primarySubtitle)

  // 50ms diff stays compact (<1024B UTF-8).
  const vmNetLateNext = buildDrillViewModel({ session: s, config: cfg, auth: { status: 'allowed' }, activeMs: 93150, maySeeName: () => false })
  const patchChase = diffViewModel(vmNetLate, vmNetLateNext)
  assert.equal(Object.prototype.hasOwnProperty.call(patchChase, 'focusLane.rows'), false)
  assert.ok(Buffer.byteLength(JSON.stringify(patchChase), 'utf8') < 1024)

  // 2b. Mixed same-lane & carryover scenario: 1 chasing net-ok swimmer + 1 net-overdue swimmer.
  let cfgMix = Config.createDefaultConfig()
  cfgMix = Config.updateLaneSettings(cfgMix, 1, { swimmerCount: 2, staggerMs: 0 })
  cfgMix = Config.updateSet(cfgMix, 0, { periodMs: 30000, repetitions: 3, restMs: 0 })
  cfgMix.countdownSec = 0
  cfgMix.graceMs = 10000
  const sMix = Engine.createDrillSession({ id: 'page-17a-mix', owner: OWNER, config: cfgMix, wallNow: WALL })
  Engine.advanceClock(sMix, { time: 0, wall: WALL })
  Engine.recordTouch(sMix, { time: 25000, wall: WALL + 25000 }, { slotNo: 2 }) // slot 2 R1 on time -> R2 starts 30000
  Engine.recordTouch(sMix, { time: 34000, wall: WALL + 34000 }, { slotNo: 1 }) // slot 1 R1 late -> R2 starts 34000
  const vmMix = buildDrillViewModel({ session: sMix, config: cfgMix, auth: { status: 'allowed' }, activeMs: 62500, maySeeName: () => false })
  const mixChase = vmMix.focusLane.rows.find(r => r.slotNo === 1)
  const mixLate = vmMix.focusLane.rows.find(r => r.slotNo === 2)
  assert.equal(mixChase.isOverdue, true)
  assert.equal(mixChase.isNetOverdue, false)
  assert.equal(mixChase.statusText, '追表中')
  assert.equal(mixLate.isOverdue, true)
  assert.equal(mixLate.isNetOverdue, true)
  assert.equal(mixLate.statusText, '超时 +02.50s')
  assert.equal(vmMix.clockPanel.overdueText, '宽限中(超时1人) 2号 +02.50s · 剩7.5s')
  assert.equal(vmMix.laneCards[0].overdueCount, 1)
  assert.equal(vmMix.laneCards[0].statusText, '超时 1人')

  // Carryover mixed scenario: set 1 (2 reps, rest 30s) -> set 2 (1 rep), both R2 attempts carry over at 62500ms.
  let cfgMixCo = Config.createDefaultConfig()
  cfgMixCo = Config.updateLaneSettings(cfgMixCo, 1, { swimmerCount: 2, staggerMs: 0 })
  cfgMixCo = Config.updateSet(cfgMixCo, 0, { periodMs: 30000, repetitions: 2, restMs: 30000 })
  cfgMixCo = Config.addSet(cfgMixCo, 0)
  cfgMixCo = Config.updateSet(cfgMixCo, 1, { periodMs: 30000, repetitions: 1, restMs: 0 })
  cfgMixCo.countdownSec = 0
  cfgMixCo.graceMs = 10000
  const sMixCo = Engine.createDrillSession({ id: 'page-17a-mix-co', owner: OWNER, config: cfgMixCo, wallNow: WALL })
  Engine.advanceClock(sMixCo, { time: 0, wall: WALL })
  Engine.recordTouch(sMixCo, { time: 25000, wall: WALL + 25000 }, { slotNo: 2 })
  Engine.recordTouch(sMixCo, { time: 34000, wall: WALL + 34000 }, { slotNo: 1 })
  Engine.advanceClock(sMixCo, { time: 62500, wall: WALL + 62500 })
  sMixCo.state.lanes[0].setIndex = 1
  sMixCo.state.lanes[0].lanePhase = 'RESTING'
  sMixCo.state.lanes[0].restStartMs = 60000
  sMixCo.state.lanes[0].restEndMs = 90000
  const vmMixCo = buildDrillViewModel({ session: sMixCo, config: cfgMixCo, auth: { status: 'allowed' }, activeMs: 62500, maySeeName: () => false })
  const mixCoChase = vmMixCo.focusLane.rows.find(r => r.slotNo === 1)
  const mixCoLate = vmMixCo.focusLane.rows.find(r => r.slotNo === 2)
  assert.equal(mixCoChase.isOverdue, true)
  assert.equal(mixCoChase.isNetOverdue, false)
  assert.equal(mixCoChase.statusText, '第1组 · 追表中')
  assert.equal(mixCoLate.isOverdue, true)
  assert.equal(mixCoLate.isNetOverdue, true)
  assert.equal(mixCoLate.statusText, '第1组 · 超时 +02.50s')
  assert.equal(vmMixCo.clockPanel.overdueText, '宽限中(超时1人) 2号 +02.50s · 剩7.5s')
  assert.equal(vmMixCo.laneCards[0].overdueCount, 1)
  assert.equal(vmMixCo.laneCards[0].statusText, '休整中 · 超时1人')

  // 3. Settlement 3-round classic chase + repeat overtime view-model checks.
  const sSettle = Engine.createDrillSession({ id: 'page-17a-settle', owner: OWNER, config: cfg, wallNow: WALL })
  Engine.advanceClock(sSettle, { time: 0, wall: WALL })
  Engine.recordTouch(sSettle, { time: 24640, wall: WALL + 24640 })
  Engine.recordTouch(sSettle, { time: 62840, wall: WALL + 62840 })
  Engine.recordTouch(sSettle, { time: 91840, wall: WALL + 91840 })
  Engine.recordTouch(sSettle, { time: 120840, wall: WALL + 120840 })
  Engine.finishSession(sSettle, { activeMs: 121000, wallNow: WALL + 121000 })
  const vmEnd = buildDrillViewModel({ session: sSettle, config: cfg, auth: { status: 'allowed' }, activeMs: 121000, maySeeName: () => false })
  assert.equal(vmEnd.settlement.overview.completed, 3)
  assert.equal(vmEnd.settlement.overview.late, 1)
  const cells = vmEnd.settlement.matrices[0].rows[0].cells
  assert.deepEqual(cells[0], { round: 1, text: '00:24.64', lagText: '', tone: 'ok' })
  assert.deepEqual(cells[1], { round: 2, text: '00:32.84 +00:02.84', lagText: '', tone: 'late' })
  assert.deepEqual(cells[2], { round: 3, text: '00:29.00', lagText: '滞后 1.84s', tone: 'ok' })
  assert.deepEqual(cells[3], { round: 4, text: '00:29.00', lagText: '滞后 0.84s', tone: 'ok' })
  const r3Log = vmEnd.settlement.recentLogs.find(l => l.round === 3)
  assert.equal(r3Log.status, 'COMPLETED')
  assert.equal(r3Log.statusLabel, '完成')
  assert.equal(r3Log.overtimeText, '')
  assert.equal(r3Log.lagText, '滞后 1.84s')

  // Repeat overtime while chasing shows +00:01.00 (not +00:03.84).
  const sRep = Engine.createDrillSession({ id: 'page-17a-rep', owner: OWNER, config: cfg, wallNow: WALL })
  Engine.advanceClock(sRep, { time: 0, wall: WALL })
  Engine.recordTouch(sRep, { time: 24640, wall: WALL + 24640 })
  Engine.recordTouch(sRep, { time: 62840, wall: WALL + 62840 })
  Engine.recordTouch(sRep, { time: 93840, wall: WALL + 93840 })
  Engine.finishSession(sRep, { activeMs: 94000, wallNow: WALL + 94000 })
  const vmRep = buildDrillViewModel({ session: sRep, config: cfg, auth: { status: 'allowed' }, activeMs: 94000, maySeeName: () => false })
  const repCell = vmRep.settlement.matrices[0].rows[0].cells[2]
  assert.equal(repCell.tone, 'late')
  assert.equal(repCell.text, '00:31.00 +00:01.00')
  assert.equal(repCell.lagText, '')

  // 4. Mounted page carryover chasing prefix ("第1组 · 追表中") preserves _patchFocusLaneLastNet lookup + unauth redaction.
  const roster = [{ _id: 'sw-chase-1', name: '隐秘追表甲', teamId: 't-1', status: 'active' }]
  const env = mountDrill(t, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'], roster })
  env.page.onShow()
  await flush()
  await env.page.onOpenRoster({ currentTarget: { dataset: { slot: 1 } } })
  await env.page.onChooseSwimmerForSlot({ currentTarget: { dataset: { id: 'sw-chase-1' } } })
  env.page.onChangeSwimmerCount({ currentTarget: { dataset: { delta: -3 } } })
  env.page.onSetPeriod({ currentTarget: { dataset: { value: 30000 } } })
  env.page.onChangeReps({ currentTarget: { dataset: { delta: -8 } } }) // 2 reps
  env.page.onAddSet()
  env.page.onSetPeriod({ currentTarget: { dataset: { value: 30000 } } })
  env.page.onChangeReps({ currentTarget: { dataset: { delta: -9 } } }) // 1 rep
  env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
  env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'graceMs', value: 10000 } } })
  env.page.onStartDrill()
  env.advance(32840)
  env.page.onPrimaryTouchStart({ touches: [{ identifier: 1, clientX: 100, clientY: 500 }] })
  env.page.onPrimaryTouchEnd({ touches: [], changedTouches: [{ identifier: 1, clientX: 100, clientY: 500 }] })
  env.advance(27660) // 60500ms: R2 deadline 60s passed, liveNet=27660 <= 30000
  env.page._session.state.lanes[0].setIndex = 1
  env.page._session.state.lanes[0].lanePhase = 'RESTING'
  env.page._publish(true)
  assert.equal(env.page.data.focusLane.rows[0].statusText, '第1组 · 追表中')
  assert.equal(env.page.data.focusLane.rows[0].isOverdue, true)
  assert.equal(env.page.data.focusLane.rows[0].isNetOverdue, false)
  assert.equal(env.page.data.focusLane.rows[0].lastNetText, '00:32.84')
  assert.equal(env.page.data.clockPanel.overdueText, '')
  env.page.onUnload()
  assert.equal(JSON.stringify(env.page.data).includes('隐秘追表甲'), false)

  // 5. WXML & WXSS contract checks.
  const wxml = fs.readFileSync(path.join(__dirname, '../../miniprogram/training-assistant/pages/drill/drill.wxml'), 'utf8')
  const wxss = fs.readFileSync(path.join(__dirname, '../../miniprogram/training-assistant/pages/drill/drill.wxss'), 'utf8')
  assert.match(wxml, /drill-cell-lag/)
  assert.match(wxml, /drill-log-lag/)
  assert.match(wxml, /settlement\.overview\.late > 0 \? 'drill-kpi-late' : ''/)
  assert.match(wxml, /item\.isNetOverdue \? 'drill-row-overdue' : ''/)
  assert.match(wxml, /item\.isNetOverdue \? 'drill-status-red' : ''/)
  assert.match(wxss, /\.drill-cell-lag\s*\{[^}]*#94a3b8/i)
  assert.match(wxss, /\.drill-log-lag\s*\{[^}]*#94a3b8/i)
  for (const oldHex of [/#0e7490/i, /#0c4a6e/i, /#edf7fb/i, /#e1f4fb/i, /#ecfeff/i, /#22d3ee/i, /#0f766e/i]) {
    assert.doesNotMatch(wxss, oldHex)
  }
  assert.doesNotMatch(wxss, /monospace/i)
})

// --- v2.0.17 17-B: Grouped Reassignment Modal, Freshness Guard, Privacy Feedback & Template Contracts ---

test('17-B: grouped reassign modal uses record.sampleMs, highlights only adjacent-lane same-slot, redacts unverified names, and tags carryover', async t => {
  const roster = [
    { _id: 'sw-l1-s1', name: '一队甲', teamId: 't-1', status: 'active' },
    { _id: 'sw-l2-s1', name: '一队乙', teamId: 't-1', status: 'active' },
    { _id: 'sw-l2-s2', name: '一队丙', teamId: 't-1', status: 'active' },
    { _id: 'sw-l3-s1', name: '一队丁', teamId: 't-1', status: 'active' }
  ]
  const env = mountDrill(t, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'], roster })
  env.page.onShow()
  await flush()

  // Configure 3 lanes x 2 swimmers (stagger 5s), 2 sets so we can verify cross-set previewTag too.
  env.page.onChangeSwimmerCount({ currentTarget: { dataset: { delta: -2 } } }) // L1: 2
  env.page.onSetStagger({ currentTarget: { dataset: { value: 5000 } } })
  env.page.onAddLane() // L2: 2
  env.page.onAddLane() // L3: 2
  env.page.onSetPeriod({ currentTarget: { dataset: { value: 20000 } } })
  env.page.onChangeReps({ currentTarget: { dataset: { delta: -9 } } }) // Set 1: 1 rep
  env.page.onAddSet()
  env.page.onSetPeriod({ currentTarget: { dataset: { value: 20000 } } })
  env.page.onChangeReps({ currentTarget: { dataset: { delta: -8 } } }) // Set 2: 2 reps
  env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
  env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'graceMs', value: 15000 } } })

  // Bind names on L1S1, L2S1, L2S2, L3S1.
  env.page.onSelectConfigLane({ currentTarget: { dataset: { lane: 1 } } })
  await env.page.onOpenRoster({ currentTarget: { dataset: { slot: 1 } } })
  await env.page.onChooseSwimmerForSlot({ currentTarget: { dataset: { id: 'sw-l1-s1' } } })
  env.page.onSelectConfigLane({ currentTarget: { dataset: { lane: 2 } } })
  await env.page.onOpenRoster({ currentTarget: { dataset: { slot: 1 } } })
  await env.page.onChooseSwimmerForSlot({ currentTarget: { dataset: { id: 'sw-l2-s1' } } })
  await env.page.onOpenRoster({ currentTarget: { dataset: { slot: 2 } } })
  await env.page.onChooseSwimmerForSlot({ currentTarget: { dataset: { id: 'sw-l2-s2' } } })
  env.page.onSelectConfigLane({ currentTarget: { dataset: { lane: 3 } } })
  await env.page.onOpenRoster({ currentTarget: { dataset: { slot: 1 } } })
  await env.page.onChooseSwimmerForSlot({ currentTarget: { dataset: { id: 'sw-l3-s1' } } })

  env.page.onStartDrill()
  // Touch at 3000ms (< slot 2 stagger start 5000ms) so slot 2 candidates are disabled with 未到起算时刻.
  env.advance(3000)
  env.page.onPrimaryTouchStart({ touches: [{ identifier: 1, clientX: 100, clientY: 500 }] })
  env.page.onPrimaryTouchEnd({ touches: [], changedTouches: [{ identifier: 1, clientX: 100, clientY: 500 }] })
  const srcRec = env.page._session.records[0]
  assert.equal(srcRec.laneNo, 1)
  assert.equal(srcRec.slotNo, 1)
  assert.equal(srcRec.sampleMs, 3000)

  // Advance clock by 9000ms (open modal at 12000ms) to verify sampleText uses original 00:03.00, not 00:12.00.
  env.advance(9000)
  // Revoke sw-l2-s2 in current authRound map to verify redaction inside reassignGroups.
  env.page._verifiedAthletes.delete('sw-l2-s2')
  env.page.onOpenReassign()

  assert.equal(env.page.data.reassignOpen, true)
  assert.equal(env.page.data.reassignTargets, undefined)
  assert.deepEqual(env.page.data.reassignSource, {
    sampleText: '00:03.00',
    laneNo: 1,
    slotNo: 1,
    setNo: 1,
    round: 1,
    personLabel: '一队甲',
    netText: '00:03.00'
  })
  assert.equal(env.page.data.reassignGroups.length, 3)
  assert.equal(env.page.data.reassignGroups[0].laneNo, 1)
  assert.equal(env.page.data.reassignGroups[0].targets.length, 1) // excludes source L1S1
  assert.equal(env.page.data.reassignGroups[1].targets.length, 2)
  assert.equal(env.page.data.reassignGroups[2].targets.length, 2)

  // Adjacent lane (|2-1|===1) same slot (1===1) & preview.ok -> recommended: true; never auto-selected/committed.
  const l1s2 = env.page.data.reassignGroups[0].targets[0]
  const l2s1 = env.page.data.reassignGroups[1].targets.find(x => x.slotNo === 1)
  const l2s2 = env.page.data.reassignGroups[1].targets.find(x => x.slotNo === 2)
  const l3s1 = env.page.data.reassignGroups[2].targets.find(x => x.slotNo === 1)
  assert.equal(l1s2.disabled, true)
  assert.equal(l1s2.reasonText, '未到起算时刻')
  assert.equal(l1s2.recommended, false)
  assert.equal(l2s1.disabled, false)
  assert.equal(l2s1.recommended, true)
  assert.equal(l2s1.previewTag, '记为 R1')
  assert.equal(l2s1.displayLabel, '一队乙')
  assert.equal(l2s2.displayLabel, '2号')
  assert.equal(JSON.stringify(env.page.data.reassignGroups).includes('一队丙'), false)
  assert.equal(l3s1.disabled, false)
  assert.equal(l3s1.recommended, false, '|3-1|===2 must NOT be recommended')
  assert.equal(env.page._session.records.length, 1, 'opening reassign modal must never auto-commit')

  // Verify cross-set previewTag format: move source record into set 2 while L2S1 still carries unfinished set 1.
  // Default rest between sets is 60s; explicitly configure restMs=0 on set 1 so set 2 starts at 25000ms (1 rep, 2 swimmers, 5s stagger).
  env.page.onCloseReassign()
  env.page._session.state.config.sets[0].restMs = 0
  env.advance(16000) // now 28000ms: in set 2 (anchor 25000ms), set 1 R1 still within grace (<=40000ms)
  const s2Rec = Engine.recordTouch(env.page._session, { time: 28000, wall: WALL + 28000 }, { laneNo: 1, slotNo: 1 })
  assert.equal(s2Rec.ok, true)
  assert.equal(s2Rec.record.setNo, 2)
  env.page.onOpenReassign()
  const l2s1Co = env.page.data.reassignGroups[1].targets.find(x => x.slotNo === 1)
  assert.equal(l2s1Co.disabled, false)
  assert.equal(l2s1Co.previewSetNo, 1)
  assert.equal(l2s1Co.previewTag, '记为 第1组 R1')
})

test('17-B: onConfirmReassign rejects malformed dataset lane/slot and refreshes without committing when preview drifts', async t => {
  const env = mountDrill(t, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'] })
  env.page.onShow()
  await flush()
  env.page.onChangeSwimmerCount({ currentTarget: { dataset: { delta: -2 } } }) // L1: 2
  env.page.onSetStagger({ currentTarget: { dataset: { value: 0 } } })
  env.page.onAddLane() // L2: 2
  env.page.onSetPeriod({ currentTarget: { dataset: { value: 20000 } } })
  env.page.onChangeReps({ currentTarget: { dataset: { delta: -7 } } }) // 3 reps
  env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
  env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'graceMs', value: 10000 } } })
  env.page.onStartDrill()

  env.advance(10000)
  env.page.onPrimaryTouchStart({ touches: [{ identifier: 1, clientX: 100, clientY: 500 }] })
  env.page.onPrimaryTouchEnd({ touches: [], changedTouches: [{ identifier: 1, clientX: 100, clientY: 500 }] })
  const srcId = env.page._session.records[0].id
  env.page.onOpenReassign()
  const token = env.page._reassignToken

  // Malformed lane/slot inputs must ALL be rejected with zero mutation (never coerced to null/source lane).
  const badPairs = [
    ['abc', 2],
    [0, 2],
    [-1, 2],
    [99, 1],
    [null, 2],
    [undefined, 2],
    [true, 2],
    [2, 'abc'],
    [2, 0],
    [2, 99],
    [1, 1] // source itself
  ]
  const snapBad = structuredClone({ state: env.page._session.state, records: env.page._session.records })
  for (const [lane, slot] of badPairs) {
    env.page.onConfirmReassign({ currentTarget: { dataset: { lane, slot, token } } })
    assert.deepEqual({ state: env.page._session.state, records: env.page._session.records }, snapBad, `bad (${lane}, ${slot}) must not mutate`)
    assert.equal(env.page.data.reassignOpen, true)
  }

  // Drift scenario A: L2S1 R1 is recorded elsewhere so preview changes from R1 -> R2 while modal is open.
  env.page._session.records[0].sampleMs = 25000 // valid for L2S1 R1 (grace <=30000) and R2 (start 20000)
  env.page.onCloseReassign()
  env.page.onOpenReassign()
  const tokDrift1 = env.page._reassignToken
  const cachedBefore = env.page._reassignPreviewMap.get('2:1')
  assert.deepEqual(cachedBefore, { ok: true, setNo: 1, round: 1 })
  Engine.recordTouch(env.page._session, { time: 18000, wall: WALL + 18000 }, { laneNo: 2, slotNo: 1 }) // occupies L2S1 R1
  const toastsBefore1 = env.wx.toasts.length
  env.page.onConfirmReassign({ currentTarget: { dataset: { lane: 2, slot: 1, token: tokDrift1 } } })
  assert.equal(env.page.data.reassignOpen, true, 'drifted target must refresh modal instead of silently writing R2')
  assert.notEqual(env.page._reassignToken, tokDrift1)
  assert.equal(env.wx.toasts[toastsBefore1], '目标趟次已变化，请重新确认')
  assert.equal(env.page._reassignPreviewMap.get('2:1').round, 2)
  assert.equal(env.page._session.records.find(r => r.id === srcId).status, 'COMPLETED')

  // Drift scenario B: L2S1 R2 also gets recorded so target becomes disabled while modal is open.
  const tokDrift2 = env.page._reassignToken
  env.page._session.records.find(r => r.id === srcId).sampleMs = 25000
  Engine.recordTouch(env.page._session, { time: 26000, wall: WALL + 26000 }, { laneNo: 2, slotNo: 1 }) // occupies L2S1 R2
  Engine.recordTouch(env.page._session, { time: 45000, wall: WALL + 45000 }, { laneNo: 2, slotNo: 1 }) // occupies L2S1 R3
  const toastsBefore2 = env.wx.toasts.length
  env.page.onConfirmReassign({ currentTarget: { dataset: { lane: 2, slot: 1, token: tokDrift2 } } })
  assert.equal(env.page.data.reassignOpen, true)
  assert.notEqual(env.page._reassignToken, tokDrift2)
  assert.equal(env.wx.toasts[toastsBefore2], '目标趟次已变化，请重新确认')
  assert.equal(env.page._reassignPreviewMap.get('2:1').ok, false)
  assert.equal(env.page.data.reassignGroups[1].targets.find(x => x.slotNo === 1).disabled, true)

  // Clicking a disabled candidate card directly (bypassing UI disabled attr) must NOT mutate state/records or show feedback.
  const snapDisabled = structuredClone({ state: env.page._session.state, records: env.page._session.records })
  const disabledRecordCount = env.page._session.records.length
  env.page.onConfirmReassign({ currentTarget: { dataset: { lane: 2, slot: 1, token: env.page._reassignToken } } })
  assert.deepEqual({ state: env.page._session.state, records: env.page._session.records }, snapDisabled)
  assert.equal(env.page._session.records.length, disabledRecordCount)
  assert.equal(env.page.data.reassignFeedback, '')
  assert.equal(env.page._reassignFeedbackTimer, null)
  assert.equal(env.page.data.reassignOpen, true)
  assert.equal(env.page.data.reassignGroups[1].targets.find(x => x.slotNo === 1).disabled, true)
})

test('17-B: reassignFeedback is real-name-free, reflects res.record, auto-clears after 3000ms, clears on lifecycle events, and adds 0 bytes to 50ms tick', async t => {
  const roster = [
    { _id: 'sw-fb-1', name: '敏感队员甲', teamId: 't-1', status: 'active' },
    { _id: 'sw-fb-2', name: '敏感队员乙', teamId: 't-1', status: 'active' }
  ]
  const env = mountDrill(t, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'], roster })
  env.page.onShow()
  await flush()
  env.page.onChangeSwimmerCount({ currentTarget: { dataset: { delta: -2 } } })
  env.page.onSetStagger({ currentTarget: { dataset: { value: 0 } } })
  env.page.onAddLane()
  env.page.onSetPeriod({ currentTarget: { dataset: { value: 30000 } } })
  env.page.onChangeReps({ currentTarget: { dataset: { delta: -8 } } }) // 2 reps
  env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
  env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'graceMs', value: 10000 } } })
  await env.page.onOpenRoster({ currentTarget: { dataset: { slot: 1 } } })
  await env.page.onChooseSwimmerForSlot({ currentTarget: { dataset: { id: 'sw-fb-1' } } })
  env.page.onSelectConfigLane({ currentTarget: { dataset: { lane: 2 } } })
  await env.page.onOpenRoster({ currentTarget: { dataset: { slot: 1 } } })
  await env.page.onChooseSwimmerForSlot({ currentTarget: { dataset: { id: 'sw-fb-2' } } })
  env.page.onStartDrill()

  // Single-set feedback + 3000ms auto-clear + 0 new patch bytes in 50ms tick.
  env.advance(12340)
  env.page.onPrimaryTouchStart({ touches: [{ identifier: 1, clientX: 100, clientY: 500 }] })
  env.page.onPrimaryTouchEnd({ touches: [], changedTouches: [{ identifier: 1, clientX: 100, clientY: 500 }] })
  const src = env.page._session.records[0]
  const fromLane = src.laneNo
  const fromSlot = src.slotNo
  const toLane = fromLane === 1 ? 2 : 1

  env.page.onOpenReassign()
  env.page.onConfirmReassign({ currentTarget: { dataset: { lane: toLane, slot: 1, token: env.page._reassignToken } } })
  assert.equal(env.page.data.reassignFeedback, `已修正：${fromLane}道 ${fromSlot}号 → ${toLane}道 1号（R1 00:12.34）`)
  assert.equal(env.page.data.reassignFeedback.includes('敏感队员'), false)
  assert.ok(env.page._reassignFeedbackTimer !== null)

  // Verify 50ms tick emits zero reassign keys and cumulative UTF-8 patch size stays under 1024B.
  const patches = []
  const origSetData = env.page.setData
  env.page.setData = function (p) { patches.push(p); return origSetData.call(this, p) }
  try {
    env.advance(50)
  } finally {
    env.page.setData = origSetData
  }
  assert.ok(patches.length >= 1)
  let totalPatchBytes = 0
  for (const p of patches) {
    assert.equal(Object.keys(p).some(k => k.startsWith('reassign')), false)
    totalPatchBytes += Buffer.byteLength(JSON.stringify(p), 'utf8')
  }
  assert.ok(totalPatchBytes < 1024, `50ms cumulative patch bytes exceeded 1024B: ${totalPatchBytes}B`)

  // Wait remaining 2950ms -> auto-cleared.
  env.advance(2950)
  assert.equal(env.page.data.reassignFeedback, '')
  assert.equal(env.page._reassignFeedbackTimer, null)

  // Immediate clear on authRound bump (same-identity recheck).
  env.page.onOpenReassign()
  env.page.onConfirmReassign({ currentTarget: { dataset: { lane: fromLane, slot: 1, token: env.page._reassignToken } } })
  assert.ok(env.page.data.reassignFeedback.includes('已修正：'))
  env.page._applyAuthorization({
    status: 'allowed',
    account: OWNER.account,
    scope: OWNER.scope,
    role: 'coach',
    teamScope: ['t-1'],
    teams: [{ id: 't-1', name: '队伍 t-1' }]
  }, { skipAutoVerify: true })
  assert.equal(env.page.data.reassignFeedback, '')
  assert.equal(env.page._reassignFeedbackTimer, null)

  // Immediate clear on onHide.
  env.page.onOpenReassign()
  env.page.onConfirmReassign({ currentTarget: { dataset: { lane: toLane, slot: 1, token: env.page._reassignToken } } })
  assert.ok(env.page.data.reassignFeedback.includes('已修正：'))
  env.page.onHide()
  assert.equal(env.page.data.reassignFeedback, '')
  assert.equal(env.page._reassignFeedbackTimer, null)

  // Immediate clear on manual finish.
  env.page.onShow()
  await flush()
  env.page.onOpenReassign()
  env.page.onConfirmReassign({ currentTarget: { dataset: { lane: fromLane, slot: 1, token: env.page._reassignToken } } })
  assert.ok(env.page.data.reassignFeedback.includes('已修正：'))
  env.page.onRequestFinish()
  env.page.onConfirmFinish()
  assert.equal(env.page.data.reassignFeedback, '')
  assert.equal(env.page._reassignFeedbackTimer, null)

  // Multi-set feedback includes 第X组 (WXML & WXSS contract checks verified below).
  const wxml = fs.readFileSync(path.join(__dirname, '../../miniprogram/training-assistant/pages/drill/drill.wxml'), 'utf8')
  const wxss = fs.readFileSync(path.join(__dirname, '../../miniprogram/training-assistant/pages/drill/drill.wxss'), 'utf8')
  assert.match(wxml, /reassignSource\.sampleText/)
  assert.match(wxml, /reassignGroups/)
  assert.match(wxml, /drill-reassign-rec-badge/)
  assert.match(wxml, /drill-reassign-feedback/)
  assert.equal(wxml.includes('reassignTargets'), false)
  assert.equal(wxml.includes('reassignRecordLabel'), false)
  assert.match(wxss, /\.drill-reassign-grid\s*\{[^}]*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/)
  assert.match(wxss, /\.drill-reassign-card-rec\s*\{[^}]*#f59e0b/i)
  assert.match(wxss, /\.drill-reassign-card-rec\s*\{[^}]*#fffbeb/i)
  assert.match(wxss, /\.drill-reassign-feedback\s*\{[^}]*#ecfdf5/i)
  for (const oldHex of [/#0e7490/i, /#0c4a6e/i, /#edf7fb/i, /#e1f4fb/i, /#ecfeff/i, /#22d3ee/i, /#0f766e/i]) {
    assert.doesNotMatch(wxss, oldHex)
  }
  assert.doesNotMatch(wxss, /monospace/i)
  assert.ok(wxss.indexOf('.drill-live-net.drill-status-red') > wxss.indexOf('.drill-row-swimming .drill-live-net'))
})

test('17-B: multi-set reassignFeedback includes set number and stays real-name-free', async t => {
  const roster = [
    { _id: 'sw-m-1', name: '多组队员甲', teamId: 't-1', status: 'active' },
    { _id: 'sw-m-2', name: '多组队员乙', teamId: 't-1', status: 'active' }
  ]
  const envMulti = mountDrill(t, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'], roster })
  envMulti.page.onShow()
  await flush()
  envMulti.page.onChangeSwimmerCount({ currentTarget: { dataset: { delta: -2 } } })
  envMulti.page.onSetStagger({ currentTarget: { dataset: { value: 0 } } })
  envMulti.page.onAddSet()
  envMulti.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
  await envMulti.page.onOpenRoster({ currentTarget: { dataset: { slot: 1 } } })
  await envMulti.page.onChooseSwimmerForSlot({ currentTarget: { dataset: { id: 'sw-m-1' } } })
  await envMulti.page.onOpenRoster({ currentTarget: { dataset: { slot: 2 } } })
  await envMulti.page.onChooseSwimmerForSlot({ currentTarget: { dataset: { id: 'sw-m-2' } } })
  envMulti.page.onStartDrill()
  envMulti.advance(8000)
  envMulti.page.onPrimaryTouchStart({ touches: [{ identifier: 1, clientX: 100, clientY: 500 }] })
  envMulti.page.onPrimaryTouchEnd({ touches: [], changedTouches: [{ identifier: 1, clientX: 100, clientY: 500 }] })
  const src = envMulti.page._session.records[0]
  const toSlot = src.slotNo === 1 ? 2 : 1
  envMulti.page.onOpenReassign()
  envMulti.page.onConfirmReassign({ currentTarget: { dataset: { lane: 1, slot: toSlot, token: envMulti.page._reassignToken } } })
  assert.equal(envMulti.page.data.reassignFeedback, `已修正：1道 ${src.slotNo}号 → 1道 ${toSlot}号（第1组 R1 00:08.00）`)
  assert.equal(envMulti.page.data.reassignFeedback.includes('多组队员'), false)
})

// --- v2.0.17 17-C: Multi-Lane Concurrent Touch Pads & <1024B Patch Governance ---

function makeLaneTouchEvent(laneNo, changedTouches, touches = changedTouches) {
  return {
    currentTarget: { dataset: { lane: laneNo } },
    changedTouches,
    touches
  }
}

test('17-C: dual-lane concurrent press, out-of-order release, 0ms simultaneous press, no focus jump, and voice untouched', async t => {
  const env = mountDrill(t, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'] })
  env.page.onShow()
  await flush()
  env.page.onChangeSwimmerCount({ currentTarget: { dataset: { delta: -2 } } }) // L1: 2
  env.page.onSetStagger({ currentTarget: { dataset: { value: 0 } } })
  env.page.onAddLane() // L2: 2, default per_lane
  env.page.onSetPeriod({ currentTarget: { dataset: { value: 60000 } } })
  env.page.onChangeReps({ currentTarget: { dataset: { delta: -7 } } }) // 3 reps
  env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
  env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'graceMs', value: 10000 } } })
  env.page.onStartDrill()

  assert.equal(env.page.data.dock.mode, 'per_lane')
  assert.equal(env.page.data.dock.lanePads.length, 2)
  assert.equal(env.page.data.dock.hasPlaceholder, false)
  assert.equal(env.page._session.state.focusLaneNo, 1)

  let stopAnnounceCalls = 0
  const origStopAnnounce = env.page._drillCues.stopAnnounce.bind(env.page._drillCues)
  env.page._drillCues.stopAnnounce = () => {
    stopAnnounceCalls++
    return origStopAnnounce()
  }

  // 1. L1 pressed at 25000ms (id=1), L2 pressed at 25150ms (id=2).
  env.advance(25000)
  env.page.onTouchGuard({ touches: [{ identifier: 1, clientX: 60, clientY: 700 }] })
  env.page.onLanePadTouchStart(makeLaneTouchEvent(1, [{ identifier: 1, clientX: 60, clientY: 700 }]))
  assert.equal(env.page._contactsById.size, 1)
  assert.equal(env.page._contactByLane.get(1), 1)
  assert.equal(env.page._session.state.focusLaneNo, 1)

  env.advance(150) // 25150ms
  // Capture-phase touchguard fires with 2 fingers when 2nd thumb presses L2 -> MUST NOT cancel L1!
  env.page.onTouchGuard({
    touches: [
      { identifier: 1, clientX: 60, clientY: 700 },
      { identifier: 2, clientX: 280, clientY: 700 }
    ]
  })
  env.page.onLanePadTouchStart(makeLaneTouchEvent(
    2,
    [{ identifier: 2, clientX: 280, clientY: 700 }],
    [{ identifier: 1, clientX: 60, clientY: 700 }, { identifier: 2, clientX: 280, clientY: 700 }]
  ))
  assert.equal(env.page._contactsById.size, 2)
  assert.equal(env.page._contactByLane.get(1), 1)
  assert.equal(env.page._contactByLane.get(2), 2)
  assert.equal(env.page._session.state.focusLaneNo, 1, 'pressing lane 2 pad must NOT switch focusLaneNo')
  assert.equal(stopAnnounceCalls, 0, 'pressing lane 2 pad must NOT interrupt ongoing voice announcement')

  // Out-of-order release: release L2 FIRST while L1 is still held (touches.length === 1).
  env.advance(100) // 25250ms
  env.page.onLanePadTouchEnd(makeLaneTouchEvent(
    2,
    [{ identifier: 2, clientX: 280, clientY: 700 }],
    [{ identifier: 1, clientX: 60, clientY: 700 }]
  ))
  assert.equal(env.page._contactsById.size, 1)
  assert.equal(env.page._contactByLane.has(2), false)
  assert.equal(env.page._contactByLane.get(1), 1)
  assert.equal(env.page._session.records.length, 1)
  assert.equal(env.page._session.records[0].laneNo, 2)
  assert.equal(env.page._session.records[0].sampleMs, 25150)

  // Now release L1 later at 25400ms -> records L1 at its press time 25000ms.
  env.advance(150) // 25400ms
  env.page.onLanePadTouchEnd(makeLaneTouchEvent(1, [{ identifier: 1, clientX: 60, clientY: 700 }], []))
  assert.equal(env.page._contactsById.size, 0)
  assert.equal(env.page._contactByLane.size, 0)
  assert.equal(env.page._contact, null)
  assert.equal(env.page._session.records.length, 2)
  assert.equal(env.page._session.records[1].laneNo, 1)
  assert.equal(env.page._session.records[1].sampleMs, 25000)

  // 2. Simultaneous 0ms press & release on both lanes.
  env.advance(5000) // 30400ms
  env.page.onLanePadTouchStart(makeLaneTouchEvent(2, [{ identifier: 10, clientX: 280, clientY: 700 }]))
  env.page.onLanePadTouchStart(makeLaneTouchEvent(
    1,
    [{ identifier: 11, clientX: 60, clientY: 700 }],
    [{ identifier: 10, clientX: 280, clientY: 700 }, { identifier: 11, clientX: 60, clientY: 700 }]
  ))
  env.page.onLanePadTouchEnd(makeLaneTouchEvent(
    1,
    [{ identifier: 11, clientX: 60, clientY: 700 }],
    [{ identifier: 10, clientX: 280, clientY: 700 }]
  ))
  env.page.onLanePadTouchEnd(makeLaneTouchEvent(2, [{ identifier: 10, clientX: 280, clientY: 700 }], []))
  assert.equal(env.page._session.records.length, 4)
  assert.equal(env.page._session.records[2].laneNo, 1)
  assert.equal(env.page._session.records[2].sampleMs, 30400)
  assert.equal(env.page._session.records[3].laneNo, 2)
  assert.equal(env.page._session.records[3].sampleMs, 30400)
})

test('17-C: lane 2 first arrival records lane 2 slot 1, never lane 1 slot 1', async t => {
  const env = mountDrill(t, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'] })
  env.page.onShow()
  await flush()
  env.page.onChangeSwimmerCount({ currentTarget: { dataset: { delta: -2 } } })
  env.page.onSetStagger({ currentTarget: { dataset: { value: 0 } } })
  env.page.onAddLane()
  env.page.onSetPeriod({ currentTarget: { dataset: { value: 60000 } } })
  env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
  env.page.onStartDrill()

  env.advance(28000)
  env.page.onPrimaryTouchStart(makeLaneTouchEvent(2, [{ identifier: 5, clientX: 280, clientY: 700 }]))
  env.page.onPrimaryTouchEnd(makeLaneTouchEvent(2, [{ identifier: 5, clientX: 280, clientY: 700 }], []))
  assert.equal(env.page._session.records.length, 1)
  assert.equal(env.page._session.records[0].laneNo, 2)
  assert.equal(env.page._session.records[0].slotNo, 1)
  assert.equal(env.page._session.records[0].sampleMs, 28000)
})

test('17-C: cross-grace concurrent two-thumb protection keeps both lanes LATE and finishes cleanly', async t => {
  const env = mountDrill(t, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'] })
  env.page.onShow()
  await flush()
  env.page.onChangeSwimmerCount({ currentTarget: { dataset: { delta: -3 } } }) // L1: 1
  env.page.onAddLane() // L2: 1
  env.page.onSetPeriod({ currentTarget: { dataset: { value: 60000 } } })
  env.page.onChangeReps({ currentTarget: { dataset: { delta: -9 } } }) // 1 rep
  env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
  env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'graceMs', value: 10000 } } })
  env.page.onStartDrill()

  env.advance(69950)
  env.page.onLanePadTouchStart(makeLaneTouchEvent(1, [{ identifier: 1, clientX: 60, clientY: 700 }]))
  env.page.onLanePadTouchStart(makeLaneTouchEvent(
    2,
    [{ identifier: 2, clientX: 280, clientY: 700 }],
    [{ identifier: 1, clientX: 60, clientY: 700 }, { identifier: 2, clientX: 280, clientY: 700 }]
  ))
  env.advance(50) // 70000
  env.advance(50) // 70050 (past grace)
  assert.equal(env.page._session.state.phase, 'RUNNING')
  assert.equal(env.page._session.records.filter(r => r.status === 'UNRECORDED').length, 0)

  env.advance(50) // 70100: release L2 first
  env.page.onLanePadTouchEnd(makeLaneTouchEvent(
    2,
    [{ identifier: 2, clientX: 280, clientY: 700 }],
    [{ identifier: 1, clientX: 60, clientY: 700 }]
  ))
  assert.equal(env.page._session.state.phase, 'RUNNING')
  assert.equal(env.page._session.records.filter(r => r.status === 'UNRECORDED').length, 0)
  assert.equal(env.page._session.records.filter(r => r.laneNo === 2 && r.status === 'LATE').length, 1)

  env.advance(50) // 70150: release L1
  env.page.onLanePadTouchEnd(makeLaneTouchEvent(1, [{ identifier: 1, clientX: 60, clientY: 700 }], []))
  assert.equal(env.page._session.state.phase, 'FINISHED')
  assert.equal(env.page._session.records.filter(r => r.status === 'UNRECORDED').length, 0)
  const lates = env.page._session.records.filter(r => r.status === 'LATE')
  assert.equal(lates.length, 2)
  assert.ok(lates.every(r => r.sampleMs === 69950))
})

test('17-C: single-lane swipe >12px cancel does NOT affect other held lane (including past-grace settlement)', async t => {
  const env = mountDrill(t, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'] })
  env.page.onShow()
  await flush()
  env.page.onChangeSwimmerCount({ currentTarget: { dataset: { delta: -3 } } })
  env.page.onAddLane()
  env.page.onSetPeriod({ currentTarget: { dataset: { value: 60000 } } })
  env.page.onChangeReps({ currentTarget: { dataset: { delta: -9 } } }) // 1 rep
  env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
  env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'graceMs', value: 10000 } } })
  env.page.onStartDrill()

  env.advance(69950)
  env.page.onLanePadTouchStart(makeLaneTouchEvent(1, [{ identifier: 1, clientX: 60, clientY: 700 }]))
  env.page.onLanePadTouchStart(makeLaneTouchEvent(
    2,
    [{ identifier: 2, clientX: 280, clientY: 700 }],
    [{ identifier: 1, clientX: 60, clientY: 700 }, { identifier: 2, clientX: 280, clientY: 700 }]
  ))
  env.advance(100) // 70050ms past grace

  // Slide lane 1 finger by 20px (>12px) -> cancels ONLY lane 1 and settles lane 1 UNRECORDED.
  env.page.onLanePadTouchMove(makeLaneTouchEvent(
    1,
    [{ identifier: 1, clientX: 80, clientY: 700 }],
    [{ identifier: 1, clientX: 80, clientY: 700 }, { identifier: 2, clientX: 280, clientY: 700 }]
  ))
  assert.equal(env.page._contactByLane.has(1), false)
  assert.equal(env.page._contactByLane.get(2), 2)
  assert.equal(env.page._session.state.phase, 'RUNNING')
  const unrec = env.page._session.records.filter(r => r.status === 'UNRECORDED')
  assert.equal(unrec.length, 1)
  assert.equal(unrec[0].laneNo, 1)

  // Release lane 2 -> still commits LATE at 69950ms and finishes session.
  env.page.onLanePadTouchEnd(makeLaneTouchEvent(2, [{ identifier: 2, clientX: 280, clientY: 700 }], []))
  assert.equal(env.page._session.state.phase, 'FINISHED')
  const lates = env.page._session.records.filter(r => r.status === 'LATE')
  assert.equal(lates.length, 1)
  assert.equal(lates[0].laneNo, 2)
  assert.equal(lates[0].sampleMs, 69950)
})

test('17-C: same-lane multi-finger guard, invalid lane rejection, 3-lane placeholder, and active-contact mutex', async t => {
  const env = mountDrill(t, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'] })
  env.page.onShow()
  await flush()
  env.page.onChangeSwimmerCount({ currentTarget: { dataset: { delta: -2 } } }) // 2 swimmers
  env.page.onAddLane() // L2
  env.page.onAddLane() // L3
  env.page.onSetPeriod({ currentTarget: { dataset: { value: 60000 } } })
  env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
  env.page.onStartDrill()

  // 3 lanes -> 3 pads + non-interactive placeholder in 4th slot.
  assert.equal(env.page.data.dock.mode, 'per_lane')
  assert.equal(env.page.data.dock.lanePads.length, 3)
  assert.equal(env.page.data.dock.hasPlaceholder, true)

  // Invalid lane dataset values rejected cleanly.
  env.advance(10000)
  for (const badLane of [0, -1, 'abc', 99, null, undefined]) {
    env.page.onLanePadTouchStart(makeLaneTouchEvent(badLane, [{ identifier: 99, clientX: 50, clientY: 700 }]))
  }
  assert.equal(env.page._contactsById.size, 0)

  // Simultaneous 2 changedTouches on L1 rejected & locked without touching L2.
  env.page.onLanePadTouchStart(makeLaneTouchEvent(2, [{ identifier: 2, clientX: 280, clientY: 700 }]))
  env.page.onLanePadTouchStart(makeLaneTouchEvent(1, [
    { identifier: 3, clientX: 50, clientY: 700 },
    { identifier: 4, clientX: 70, clientY: 700 }
  ]))
  assert.equal(env.page._contactByLane.has(1), false)
  assert.equal(env.page._contactByLane.get(2), 2)
  assert.equal(env.page._laneMultiTouchLocked.has(1), true)
  // Lift both locked fingers on L1 so L1 unlocks before clean single-finger test.
  env.page.onLanePadTouchEnd(makeLaneTouchEvent(1, [{ identifier: 3, clientX: 50, clientY: 700 }], []))
  env.page.onLanePadTouchEnd(makeLaneTouchEvent(1, [{ identifier: 4, clientX: 70, clientY: 700 }], []))
  assert.equal(env.page._laneMultiTouchLocked.has(1), false)

  // Hold L1 (id=5) and L2 (id=2); 2nd finger on L1 cancels ONLY L1 and leaves L2 held.
  env.page.onLanePadTouchStart(makeLaneTouchEvent(1, [{ identifier: 5, clientX: 50, clientY: 700 }]))
  assert.equal(env.page._contactByLane.get(1), 5)
  env.page.onLanePadTouchStart(makeLaneTouchEvent(1, [{ identifier: 6, clientX: 60, clientY: 700 }]))
  assert.equal(env.page._contactByLane.has(1), false)
  assert.equal(env.page._contactByLane.get(2), 2)

  // Active contact mutex blocks skip/undo/reassign/mode switch while L2 is held.
  const snapBefore = structuredClone({ state: env.page._session.state, records: env.page._session.records })
  env.page.onSkipCandidate()
  env.page.onUndo()
  env.page.onOpenReassign()
  env.page.onConfirmReassign({ currentTarget: { dataset: { lane: 1, slot: 1, token: env.page._reassignToken } } })
  env.page.onToggleTouchScope()
  env.page.onSetTouchMode({ currentTarget: { dataset: { mode: 'single_all' } } })
  assert.deepEqual({ state: env.page._session.state, records: env.page._session.records }, snapBefore)
  assert.equal(env.page.data.reassignOpen, false)
  assert.equal(env.page.data.dock.mode, 'per_lane')

  // Release L2 -> record commits cleanly and undo works with clear lane/slot toast.
  env.page.onLanePadTouchEnd(makeLaneTouchEvent(2, [{ identifier: 2, clientX: 280, clientY: 700 }], []))
  assert.equal(env.page._session.records.length, 1)
  assert.equal(env.page._session.records[0].laneNo, 2)
  env.page.onUndo()
  assert.match(env.wx.toasts.at(-1), /已撤销 2道 1号 R1/)
})

test('17-C: 3-state layout switching, privacy redaction in dock.lanePads, and lifecycle cleanup', async t => {
  const roster = [
    { _id: 'sw-pad-1', name: '机密泳者甲', teamId: 't-1', status: 'active' },
    { _id: 'sw-pad-2', name: '机密泳者乙', teamId: 't-1', status: 'active' }
  ]
  const env = mountDrill(t, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'], roster })
  env.page.onShow()
  await flush()

  // Single lane defaults to single mode (touchMode: single_all).
  assert.equal(env.page.data.idleConfig.audio.touchMode, 'single_all')
  assert.equal(env.page.data.idleConfig.audio.padLayout, 'single')

  // Adding 2nd lane defaults to per_lane.
  env.page.onAddLane()
  assert.equal(env.page.data.idleConfig.audio.touchMode, 'per_lane')
  assert.equal(env.page.data.idleConfig.audio.padLayout, 'per_lane')

  // Cycle modes via onSetTouchMode & onToggleTouchScope.
  env.page.onSetTouchMode({ currentTarget: { dataset: { mode: 'single_all' } } })
  assert.equal(env.page.data.idleConfig.audio.touchMode, 'single_all')
  env.page.onSetTouchMode({ currentTarget: { dataset: { mode: 'focus_lane' } } })
  assert.equal(env.page.data.idleConfig.audio.touchMode, 'focus_lane')
  env.page.onToggleTouchScope()
  assert.equal(env.page.data.idleConfig.audio.touchMode, 'per_lane')

  // Bind athletes on L1 and L2 and start.
  env.page.onSelectConfigLane({ currentTarget: { dataset: { lane: 1 } } })
  await env.page.onOpenRoster({ currentTarget: { dataset: { slot: 1 } } })
  await env.page.onChooseSwimmerForSlot({ currentTarget: { dataset: { id: 'sw-pad-1' } } })
  env.page.onSelectConfigLane({ currentTarget: { dataset: { lane: 2 } } })
  await env.page.onOpenRoster({ currentTarget: { dataset: { slot: 1 } } })
  await env.page.onChooseSwimmerForSlot({ currentTarget: { dataset: { id: 'sw-pad-2' } } })
  env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
  env.page.onStartDrill()
  env.advance(5000)

  const drillFmt = loadInlineDrillFmt()
  assert.equal(env.page.data.dock.mode, 'per_lane')
  assert.equal(env.page.data.dock.ps.includes('机密泳者'), false)
  assert.equal(drillFmt.padCandText(env.page.data.dock.lanePads[0], env.page.data.laneCards[0], env.page.data.laneStrip, env.page.data.dock.ps, 0, 2), '机密泳者甲 · R1')
  assert.equal(drillFmt.padCandText(env.page.data.dock.lanePads[1], env.page.data.laneCards[1], env.page.data.laneStrip, env.page.data.dock.ps, 1, 2), '机密泳者乙 · R1')

  // Revoke sw-pad-2 in verified map -> redacted to 1号 via WXS padCandText and absent from page data.
  env.page._verifiedAthletes.delete('sw-pad-2')
  env.page._publish()
  assert.equal(drillFmt.padCandText(env.page.data.dock.lanePads[1], env.page.data.laneCards[1], env.page.data.laneStrip, env.page.data.dock.ps, 1, 2), '1号 · R1')
  assert.equal(JSON.stringify(env.page.data).includes('机密泳者乙'), false)

  // Low-swimmer 2-lane (1/1, useClockDerived === false) keeps unpacked dock.lanePads candidateText and redacts directly.
  let cfg11 = Config.createDefaultConfig()
  cfg11 = Config.updateLaneSettings(cfg11, 1, { swimmerCount: 1, staggerMs: 0 })
  cfg11 = Config.addLane(cfg11, 1)
  cfg11 = Config.assignSwimmerToSlot(cfg11, 1, 1, { id: 'sw-pad-1', name: '机密泳者甲', teamId: 't-1' }).config
  cfg11 = Config.assignSwimmerToSlot(cfg11, 2, 1, { id: 'sw-pad-2', name: '机密泳者乙', teamId: 't-1' }).config
  cfg11.countdownSec = 0
  const s11 = Engine.createDrillSession({ id: '17c-pad-11', owner: OWNER, config: cfg11, wallNow: WALL })
  Engine.advanceClock(s11, { time: 5000, wall: WALL + 5000 })
  const vm11 = buildDrillViewModel({
    session: s11, config: cfg11, auth: { status: 'allowed' }, activeMs: 5000,
    maySeeName: person => person.athleteId === 'sw-pad-1', padLayout: 'per_lane'
  })
  assert.equal(vm11.focusLane.useClockDerived, false)
  assert.equal(vm11.dock.ps, '')
  assert.equal(vm11.dock.lanePads[0].candidateText, '机密泳者甲 · R1')
  assert.equal(vm11.dock.lanePads[1].candidateText, '1号 · R1')

  // Switching in-run between per_lane -> single_all -> focus_lane keeps compatibility.
  env.page.onToggleTouchScope()
  assert.equal(env.page.data.dock.mode, 'single')
  assert.equal(env.page.data.dock.lanePads.length, 0)
  env.page.onToggleTouchScope()
  assert.equal(env.page.data.topBar.touchMode, 'focus_lane')
  env.page.onToggleTouchScope()
  assert.equal(env.page.data.dock.mode, 'per_lane')

  // Hold both thumbs then trigger onHide -> wipes contacts & dock.lanePads with zero real name residue.
  env.page.onLanePadTouchStart(makeLaneTouchEvent(1, [{ identifier: 1, clientX: 60, clientY: 700 }]))
  env.page.onLanePadTouchStart(makeLaneTouchEvent(
    2,
    [{ identifier: 2, clientX: 280, clientY: 700 }],
    [{ identifier: 1, clientX: 60, clientY: 700 }, { identifier: 2, clientX: 280, clientY: 700 }]
  ))
  env.page.onHide()
  assert.equal(env.page._contactsById.size, 0)
  assert.equal(env.page._contactByLane.size, 0)
  assert.equal(env.page._contact, null)
  assert.deepEqual(env.page.data.dock.lanePads, [])
  assert.equal(JSON.stringify(env.page.data).includes('机密泳者'), false)

  // Resume, hold contact, then trigger auth revocation -> wipes contacts & lanePads.
  env.page.onShow()
  await flush()
  env.page.onResume()
  env.page.onLanePadTouchStart(makeLaneTouchEvent(1, [{ identifier: 3, clientX: 60, clientY: 700 }]))
  env.page._applyAuthorization({ status: 'denied' })
  assert.equal(env.page._contactsById.size, 0)
  assert.equal(env.page._contactByLane.size, 0)
  assert.deepEqual(env.page.data.dock.lanePads, [])
  assert.equal(JSON.stringify(env.page.data).includes('机密泳者'), false)
})

test('17-C: <1024B patch budget on 2-lane/4-lane 50ms ticks (0B dock delta) and 10-swimmer 0s-stagger cross-line frames', async t => {
  const measureTick = async (st, laneCount) => {
    const env = mountDrill(st, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'] })
    env.page.onShow()
    await flush()
    for (let i = 1; i < laneCount; i++) env.page.onAddLane()
    env.page.onSetPeriod({ currentTarget: { dataset: { value: 90000 } } })
    env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
    env.page.onStartDrill()
    env.advance(50000)
    assert.equal(env.page.data.dock.mode, 'per_lane')

    const patches = []
    const origSetData = env.page.setData
    env.page.setData = function (p) { patches.push(p); return origSetData.call(this, p) }
    try { env.advance(50) } finally { env.page.setData = origSetData }
    let totalBytes = 0
    let dockBytes = 0
    for (const p of patches) {
      totalBytes += Buffer.byteLength(JSON.stringify(p), 'utf8')
      for (const [k, v] of Object.entries(p)) {
        if (k === 'dock' || k.startsWith('dock.')) {
          dockBytes += Buffer.byteLength(JSON.stringify({ [k]: v }), 'utf8')
        }
      }
    }
    assert.equal(dockBytes, 0, `${laneCount}-lane per_lane 50ms dock delta must be 0B`)
    assert.ok(patches.length > 0 && totalBytes > 0 && totalBytes < 1024, `${laneCount}-lane per_lane 50ms tick invalid/exceeded: count=${patches.length} bytes=${totalBytes}B`)
    env.page.onUnload()
    return { patchCount: patches.length, totalBytes, dockBytes }
  }

  // 1-lane 10 swimmers 0s stagger crossing periodMs simultaneously (period-50 -> period, period -> period+50, period-30 -> period+20).
  const measureCross = async (st, preMs) => {
    const env = mountDrill(st, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'] })
    env.page.onShow()
    await flush()
    env.page.onChangeSwimmerCount({ currentTarget: { dataset: { delta: 6 } } }) // 4 -> 10
    env.page.onSetStagger({ currentTarget: { dataset: { value: 0 } } })
    env.page.onSetPeriod({ currentTarget: { dataset: { value: 30000 } } })
    env.page.onChangeReps({ currentTarget: { dataset: { delta: -8 } } }) // 2 reps
    env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
    env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'graceMs', value: 10000 } } })
    env.page.onStartDrill()
    env.advance(preMs)

    const patches = []
    const origSetData = env.page.setData
    env.page.setData = function (p) { patches.push(p); return origSetData.call(this, p) }
    try { env.advance(50) } finally { env.page.setData = origSetData }
    let totalBytes = 0
    for (const p of patches) {
      totalBytes += Buffer.byteLength(JSON.stringify(p), 'utf8')
    }
    assert.ok(patches.length > 0 && totalBytes > 0 && totalBytes < 1024, `10-swimmer 0s cross ${preMs}->${preMs + 50} invalid/exceeded: count=${patches.length} bytes=${totalBytes}B`)
    env.page.onUnload()
    return { patchCount: patches.length, totalBytes }
  }

  // P1-05 Counterexample A: 4 lanes (3,3,2,2), 0s stagger, 30s period, 2 reps, 29970 -> 30020ms.
  const measureCounterexampleA = async (st) => {
    const env = mountDrill(st, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'] })
    env.page.onShow()
    await flush()
    env.page.onChangeSwimmerCount({ currentTarget: { dataset: { delta: -1 } } }) // L1: 3
    env.page.onSetStagger({ currentTarget: { dataset: { value: 0 } } })
    env.page.onAddLane() // L2: 3
    env.page.onAddLane() // L3: 3
    env.page.onSelectConfigLane({ currentTarget: { dataset: { lane: 3 } } })
    env.page.onChangeSwimmerCount({ currentTarget: { dataset: { delta: -1 } } }) // L3: 2
    env.page.onAddLane() // L4: 2
    env.page.onSelectConfigLane({ currentTarget: { dataset: { lane: 1 } } })
    env.page.onSetPeriod({ currentTarget: { dataset: { value: 30000 } } })
    env.page.onChangeReps({ currentTarget: { dataset: { delta: -8 } } }) // 2 reps
    env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
    env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'graceMs', value: 10000 } } })
    env.page.onStartDrill()
    env.advance(29970)
    assert.equal(env.page.data.dock.mode, 'per_lane')

    const patches = []
    const origSetData = env.page.setData
    env.page.setData = function (p) { patches.push(p); return origSetData.call(this, p) }
    try { env.advance(50) } finally { env.page.setData = origSetData }
    let totalBytes = 0
    for (const p of patches) totalBytes += Buffer.byteLength(JSON.stringify(p), 'utf8')
    assert.ok(patches.length > 0 && totalBytes > 0 && totalBytes < 1024, `counterexample A exceeded: count=${patches.length} bytes=${totalBytes}B`)
    env.page.onUnload()
    return { patchCount: patches.length, totalBytes }
  }

  // P1-05 Counterexample B: 1 lane 10 swimmers, 1s stagger, 90s period, 3x50s samples, R4 289970 -> 290020ms.
  const measureCounterexampleB = async (st) => {
    const env = mountDrill(st, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'] })
    env.page.onShow()
    await flush()
    env.page.onChangeSwimmerCount({ currentTarget: { dataset: { delta: 6 } } }) // 10
    env.page.onSetStagger({ currentTarget: { dataset: { value: 1000 } } })
    env.page.onSetPeriod({ currentTarget: { dataset: { value: 90000 } } })
    env.page.onChangeReps({ currentTarget: { dataset: { delta: -4 } } }) // 6 reps
    env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
    env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'graceMs', value: 10000 } } })
    env.page.onStartDrill()
    for (let round = 1; round <= 3; round++) {
      const base = (round - 1) * 90000
      for (let slot = 1; slot <= 10; slot++) {
        const t = base + (slot - 1) * 1000 + 50000
        env.advance(t - env.page._session.state.activeMs)
        const s = { time: t, wall: WALL + t, mode: 'mono', fault: '' }
        const recRes = Engine.recordTouch(env.page._session, s, { nowMs: t, wallNow: WALL + t, laneNo: 1 })
        assert.equal(recRes.ok, true, `Counterexample B touch R${round} S${slot} must succeed`)
      }
    }
    const paceIdx = Records.getSessionPaceIndex(env.page._session)
    for (let slot = 1; slot <= 10; slot++) {
      const info = paceIdx.getPaceInfo(0, 1, slot)
      assert.equal(info.sampleCount, 3, `slot ${slot} must have 3 pace samples`)
      assert.equal(info.medianMs, 50000, `slot ${slot} median pace must be 50000ms`)
    }
    env.advance(289970 - env.page._session.state.activeMs)

    const patches = []
    const origSetData = env.page.setData
    env.page.setData = function (p) { patches.push(p); return origSetData.call(this, p) }
    try { env.advance(50) } finally { env.page.setData = origSetData }
    let totalBytes = 0
    for (const p of patches) totalBytes += Buffer.byteLength(JSON.stringify(p), 'utf8')
    assert.ok(patches.length > 0 && totalBytes > 0 && totalBytes < 1024, `counterexample B exceeded: count=${patches.length} bytes=${totalBytes}B`)

    // P2-01: ALL 10 swimmers (including non-priority slots 3..10) keep complete real-time ETA via inline WXS.
    const drillFmt = loadInlineDrillFmt()
    const fl = env.page.data.focusLane
    assert.equal(fl.useClockDerived, true)
    assert.equal(fl.rows.length, 10)
    const resolveRawPacked = (row, baseT) => (row.t || baseT || '')
    for (const r of fl.rows) {
      const parts = resolveRawPacked(r, fl.baseT).split('|')
      assert.ok(parts.length >= 7 && parts[4] !== '' && Number.isFinite(Number(parts[4])), `slot ${r.slotNo} must retain packed etaMs`)
      assert.match(drillFmt.etaHintText(r, fl.useClockDerived, fl.clockMs, fl.baseT), /^预计还有 \d+s$/)
    }
    env.page.onUnload()
    return { patchCount: patches.length, totalBytes }
  }

  // Round 3 P1-03 Counterexample: 1 lane 10 swimmers, 1s stagger, 30s period, 2 reps, 10s grace, no touches, 34970 -> 35020ms (5 -> 6 overdue).
  const measureCounterexampleP103 = async (st) => {
    const drillFmt = loadInlineDrillFmt()
    const env = mountDrill(st, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'] })
    env.page.onShow()
    await flush()
    env.page.onChangeSwimmerCount({ currentTarget: { dataset: { delta: 6 } } }) // 10
    env.page.onSetStagger({ currentTarget: { dataset: { value: 1000 } } })
    env.page.onSetPeriod({ currentTarget: { dataset: { value: 30000 } } })
    env.page.onChangeReps({ currentTarget: { dataset: { delta: -8 } } }) // 2 reps
    env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
    env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'graceMs', value: 10000 } } })
    env.page.onStartDrill()
    env.advance(34970)
    const beforeOverdue = env.page.data.focusLane.rows.filter(r => drillFmt.isNetOverdue(r, env.page.data.focusLane.useClockDerived, env.page.data.focusLane.clockMs, env.page.data.focusLane.baseT)).length
    assert.equal(beforeOverdue, 5, 'must have 5 overdue swimmers at 34970ms')

    const patches = []
    const origSetData = env.page.setData
    env.page.setData = function (p) { patches.push(p); return origSetData.call(this, p) }
    try { env.advance(50) } finally { env.page.setData = origSetData }
    let totalBytes = 0
    for (const p of patches) totalBytes += Buffer.byteLength(JSON.stringify(p), 'utf8')
    assert.ok(patches.length > 0 && totalBytes > 0 && totalBytes < 1024, `counterexample P1-03 exceeded: count=${patches.length} bytes=${totalBytes}B`)

    const fl = env.page.data.focusLane
    const overdueRows = fl.rows.filter(r => drillFmt.isNetOverdue(r, fl.useClockDerived, fl.clockMs, fl.baseT))
    const swimRows = fl.rows.filter(r => drillFmt.rowStatus(r, fl.useClockDerived, fl.clockMs, fl.baseT) === 'SWIMMING')
    assert.equal(overdueRows.length, 6, 'must flip to 6 overdue swimmers at 35020ms')
    assert.equal(swimRows.length, 4)
    for (const r of overdueRows) {
      assert.match(drillFmt.statusText(r, fl.useClockDerived, fl.clockMs, fl.baseT), /超时 \+\d\d\.\d\ds$/)
      assert.match(drillFmt.liveNetText(r, fl.useClockDerived, fl.clockMs, fl.baseT), /^00:\d\d\.\d\d$/)
    }
    for (const r of swimRows) {
      assert.match(drillFmt.liveNetText(r, fl.useClockDerived, fl.clockMs, fl.baseT), /^00:\d\d\.\d\d$/)
    }
    env.page.onUnload()
    return { patchCount: patches.length, totalBytes }
  }

  const assertSingleAnchor = fl => {
    assert.equal(typeof fl.baseT, 'string')
    assert.equal(fl.baseT.includes(';'), false, 'single-mode baseT must never contain ";"')
    assert.equal(fl.baseT.includes('^'), false, 'single-mode baseT must never contain "^"')
    assert.equal(fl.rows.every(r => typeof r.t === 'string' && !r.t.includes(';') && !r.t.includes('^')), true, 'single-mode rows must never contain ";" or "^"')
  }
  const unpackCarryField = (row, baseT) => {
    const raw = (row && typeof row.t === 'string' && row.t) ? row.t : (typeof baseT === 'string' ? baseT : '')
    const seg = raw ? raw.split('|')[5] : ''
    return /^[1-9]\d*$/.test(seg) ? Number(seg) : null
  }
  const assertEarlyTouchBefore = (fl, drillFmt, earlySlot) => {
    assert.equal(fl.useClockDerived, true)
    assert.equal(fl.rows.length, 10)
    assertSingleAnchor(fl)
    const r2Ok = fl.rows.filter(r =>
      drillFmt.roundText(r, true, fl.baseT) === 'R2' &&
      !drillFmt.isOverdue(r, true, fl.clockMs, fl.baseT)
    )
    const r1Over = fl.rows.filter(r =>
      drillFmt.roundText(r, true, fl.baseT) === 'R1' &&
      drillFmt.isOverdue(r, true, fl.clockMs, fl.baseT)
    )
    assert.equal(r2Ok.length, 1, `expected exactly 1 swimmer on R2 non-overdue before transition (slot ${earlySlot})`)
    assert.equal(r2Ok[0].slotNo, earlySlot)
    assert.equal(r1Over.length, 9, 'expected exactly 9 swimmers on R1 overdue before transition')
  }
  const assertAllR2After = (fl, drillFmt) => {
    assert.equal(fl.useClockDerived, true)
    assert.equal(fl.rows.length, 10)
    assertSingleAnchor(fl)
    assert.ok(fl.rows.every(r =>
      drillFmt.roundText(r, true, fl.baseT) === 'R2' &&
      !drillFmt.isOverdue(r, true, fl.clockMs, fl.baseT) &&
      r.t === ''
    ))
  }

  // Round 4 P1-03a: 1 lane 10 swimmers, 0s stagger, 30s period, 2 reps, 10s grace, 39970 -> 40020ms (all R1 -> R2 grace expiry), plus slot-1 early-touch control.
  const measureCounterexampleP103a = async (st) => {
    const drillFmt = loadInlineDrillFmt()
    const env = mountDrill(st, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'] })
    env.page.onShow()
    await flush()
    env.page.onChangeSwimmerCount({ currentTarget: { dataset: { delta: 6 } } }) // 10
    env.page.onSetStagger({ currentTarget: { dataset: { value: 0 } } })
    env.page.onSetPeriod({ currentTarget: { dataset: { value: 30000 } } })
    env.page.onChangeReps({ currentTarget: { dataset: { delta: -8 } } }) // 2 reps
    env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
    env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'graceMs', value: 10000 } } })
    env.page.onStartDrill()
    env.advance(39970)
    const flBefore = env.page.data.focusLane
    assert.equal(flBefore.useClockDerived, true)
    assert.equal(flBefore.rows.length, 10)
    assertSingleAnchor(flBefore)
    assert.ok(flBefore.rows.every(r => drillFmt.roundText(r, true, flBefore.baseT) === 'R1' && drillFmt.isOverdue(r, true, flBefore.clockMs, flBefore.baseT) === true))

    const patches = []
    const origSetData = env.page.setData
    env.page.setData = function (p) { patches.push(p); return origSetData.call(this, p) }
    try { env.advance(50) } finally { env.page.setData = origSetData }
    let totalBytes = 0
    for (const p of patches) totalBytes += Buffer.byteLength(JSON.stringify(p), 'utf8')
    assert.ok(patches.length > 0 && totalBytes > 0 && totalBytes < 1024, `P1-03a mounted exceeded: count=${patches.length} bytes=${totalBytes}B`)

    const flAfter = env.page.data.focusLane
    assertAllR2After(flAfter, drillFmt)
    env.page.onUnload()

    // Direct VM diff (39970 -> 40020ms)
    let cfgA = Config.createDefaultConfig()
    cfgA = Config.updateLaneSettings(cfgA, 1, { swimmerCount: 10, staggerMs: 0 })
    cfgA = Config.updateSet(cfgA, 0, { periodMs: 30000, repetitions: 2, restMs: 0 })
    cfgA.countdownSec = 0
    cfgA.graceMs = 10000
    const sA = Engine.createDrillSession({ id: '17c-p103a-direct', owner: OWNER, config: cfgA, wallNow: WALL })
    Engine.advanceClock(sA, { time: 39970, wall: WALL + 39970 })
    const vmA1 = buildDrillViewModel({ session: sA, config: cfgA, auth: { status: 'allowed' }, activeMs: 39970, maySeeName: () => false })
    Engine.advanceClock(sA, { time: 40020, wall: WALL + 40020 })
    const vmA2 = buildDrillViewModel({ session: sA, config: cfgA, auth: { status: 'allowed' }, activeMs: 40020, maySeeName: () => false })
    const patchA = diffViewModel(vmA1, vmA2)
    const bytesA = Buffer.byteLength(JSON.stringify(patchA), 'utf8')
    assert.ok(Object.keys(patchA).length > 0 && bytesA > 0 && bytesA < 1024, `P1-03a direct exceeded: ${bytesA}B`)
    assert.equal(vmA1.focusLane.useClockDerived, true)
    assert.equal(vmA1.focusLane.rows.length, 10)
    assertSingleAnchor(vmA1.focusLane)
    assert.ok(vmA1.focusLane.rows.every(r => drillFmt.roundText(r, true, vmA1.focusLane.baseT) === 'R1' && drillFmt.isOverdue(r, true, vmA1.focusLane.clockMs, vmA1.focusLane.baseT)))
    assertAllR2After(vmA2.focusLane, drillFmt)

    // Slot-1 early touch control (direct)
    const sAD = Engine.createDrillSession({ id: '17c-p103a-ctrl-direct', owner: OWNER, config: cfgA, wallNow: WALL })
    Engine.advanceClock(sAD, { time: 25000, wall: WALL + 25000 })
    assert.equal(Engine.recordTouch(sAD, { time: 25000, wall: WALL + 25000, mode: 'mono', fault: '' }, { nowMs: 25000, wallNow: WALL + 25000, laneNo: 1, slotNo: 1 }).ok, true)
    Engine.advanceClock(sAD, { time: 39970, wall: WALL + 39970 })
    const vmAD1 = buildDrillViewModel({ session: sAD, config: cfgA, auth: { status: 'allowed' }, activeMs: 39970, maySeeName: () => false })
    assertEarlyTouchBefore(vmAD1.focusLane, drillFmt, 1)
    Engine.advanceClock(sAD, { time: 40020, wall: WALL + 40020 })
    const vmAD2 = buildDrillViewModel({ session: sAD, config: cfgA, auth: { status: 'allowed' }, activeMs: 40020, maySeeName: () => false })
    const patchAD = diffViewModel(vmAD1, vmAD2)
    const bytesAD = Buffer.byteLength(JSON.stringify(patchAD), 'utf8')
    assert.ok(Object.keys(patchAD).length > 0 && bytesAD > 0 && bytesAD < 1024, `P1-03a slot-1 control direct exceeded: ${bytesAD}B`)
    assertAllR2After(vmAD2.focusLane, drillFmt)
  }

  // Round 4 P1-03a Slot-1 early touch control (mounted) — sibling subtest so mock timers stay isolated.
  const measureCounterexampleP103aSlot1Ctrl = async (st) => {
    const drillFmt = loadInlineDrillFmt()
    const envCtrl = mountDrill(st, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'] })
    envCtrl.page.onShow()
    await flush()
    envCtrl.page.onChangeSwimmerCount({ currentTarget: { dataset: { delta: 6 } } }) // 10
    envCtrl.page.onSetStagger({ currentTarget: { dataset: { value: 0 } } })
    envCtrl.page.onSetPeriod({ currentTarget: { dataset: { value: 30000 } } })
    envCtrl.page.onChangeReps({ currentTarget: { dataset: { delta: -8 } } }) // 2 reps
    envCtrl.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
    envCtrl.page.onSetAudioOption({ currentTarget: { dataset: { field: 'graceMs', value: 10000 } } })
    envCtrl.page.onStartDrill()
    envCtrl.advance(25000)
    const sCtrlTouch = Engine.recordTouch(envCtrl.page._session, { time: 25000, wall: WALL + 25000, mode: 'mono', fault: '' }, { nowMs: 25000, wallNow: WALL + 25000, laneNo: 1, slotNo: 1 })
    assert.equal(sCtrlTouch.ok, true)
    envCtrl.advance(39970 - envCtrl.page._session.state.activeMs)
    assertEarlyTouchBefore(envCtrl.page.data.focusLane, drillFmt, 1)
    const ctrlPatches = []
    const origCtrlSetData = envCtrl.page.setData
    envCtrl.page.setData = function (p) { ctrlPatches.push(p); return origCtrlSetData.call(this, p) }
    try { envCtrl.advance(50) } finally { envCtrl.page.setData = origCtrlSetData }
    let ctrlBytes = 0
    for (const p of ctrlPatches) ctrlBytes += Buffer.byteLength(JSON.stringify(p), 'utf8')
    assert.ok(ctrlPatches.length > 0 && ctrlBytes > 0 && ctrlBytes < 1024, `P1-03a slot-1 control mounted exceeded: count=${ctrlPatches.length} bytes=${ctrlBytes}B`)
    assertAllR2After(envCtrl.page.data.focusLane, drillFmt)
    envCtrl.page.onUnload()
  }

  // Round 5 P1-03c: 4 lanes (10/1/1/1), focus L1, 0s stagger, 30s x 2, 10s grace, early touch on L1 slot 2 (or slot 1) at 25000ms, 39970 -> 40020ms.
  const measureCounterexampleP103c = async (st, earlySlot) => {
    const drillFmt = loadInlineDrillFmt()
    const env = mountDrill(st, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'] })
    env.page.onShow()
    await flush()
    env.page.onChangeSwimmerCount({ currentTarget: { dataset: { delta: 6 } } }) // L1: 10
    env.page.onSetStagger({ currentTarget: { dataset: { value: 0 } } })
    env.page.onAddLane() // L2
    env.page.onSelectConfigLane({ currentTarget: { dataset: { lane: 2 } } })
    env.page.onChangeSwimmerCount({ currentTarget: { dataset: { delta: -9 } } }) // L2: 1
    env.page.onAddLane() // L3: 1
    env.page.onAddLane() // L4: 1
    env.page.onSelectConfigLane({ currentTarget: { dataset: { lane: 1 } } })
    env.page.onSetPeriod({ currentTarget: { dataset: { value: 30000 } } })
    env.page.onChangeReps({ currentTarget: { dataset: { delta: -8 } } }) // 2 reps
    env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
    env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'graceMs', value: 10000 } } })
    env.page.onStartDrill()
    assert.equal(env.page.data.dock.mode, 'per_lane')
    env.advance(25000)
    const tr = Engine.recordTouch(env.page._session, { time: 25000, wall: WALL + 25000, mode: 'mono', fault: '' }, { nowMs: 25000, wallNow: WALL + 25000, laneNo: 1, slotNo: earlySlot })
    assert.equal(tr.ok, true)
    env.advance(39970 - env.page._session.state.activeMs)
    assertEarlyTouchBefore(env.page.data.focusLane, drillFmt, earlySlot)

    const patches = []
    const origSetData = env.page.setData
    env.page.setData = function (p) { patches.push(p); return origSetData.call(this, p) }
    try { env.advance(50) } finally { env.page.setData = origSetData }
    let totalBytes = 0
    for (const p of patches) totalBytes += Buffer.byteLength(JSON.stringify(p), 'utf8')
    assert.ok(patches.length > 0 && totalBytes > 0 && totalBytes < 1024, `P1-03c slot-${earlySlot} mounted exceeded: count=${patches.length} bytes=${totalBytes}B`)
    assertAllR2After(env.page.data.focusLane, drillFmt)
    env.page.onUnload()

    // Direct VM diff (4 lanes 10/1/1/1, per_lane)
    let cfgC = Config.createDefaultConfig()
    cfgC = Config.updateLaneSettings(cfgC, 1, { swimmerCount: 10, staggerMs: 0 })
    cfgC = Config.addLane(cfgC, 1)
    cfgC = Config.updateLaneSettings(cfgC, 2, { swimmerCount: 1, staggerMs: 0 })
    cfgC = Config.addLane(cfgC, 2)
    cfgC = Config.addLane(cfgC, 3)
    cfgC = Config.updateSet(cfgC, 0, { periodMs: 30000, repetitions: 2, restMs: 0 })
    cfgC.countdownSec = 0
    cfgC.graceMs = 10000
    const sC = Engine.createDrillSession({ id: `17c-p103c-direct-s${earlySlot}`, owner: OWNER, config: cfgC, wallNow: WALL })
    Engine.advanceClock(sC, { time: 25000, wall: WALL + 25000 })
    assert.equal(Engine.recordTouch(sC, { time: 25000, wall: WALL + 25000, mode: 'mono', fault: '' }, { nowMs: 25000, wallNow: WALL + 25000, laneNo: 1, slotNo: earlySlot }).ok, true)
    Engine.advanceClock(sC, { time: 39970, wall: WALL + 39970 })
    const vmC1 = buildDrillViewModel({ session: sC, config: cfgC, auth: { status: 'allowed' }, activeMs: 39970, maySeeName: () => false, padLayout: 'per_lane' })
    assertEarlyTouchBefore(vmC1.focusLane, drillFmt, earlySlot)
    Engine.advanceClock(sC, { time: 40020, wall: WALL + 40020 })
    const vmC2 = buildDrillViewModel({ session: sC, config: cfgC, auth: { status: 'allowed' }, activeMs: 40020, maySeeName: () => false, padLayout: 'per_lane' })
    const patchC = diffViewModel(vmC1, vmC2)
    const bytesC = Buffer.byteLength(JSON.stringify(patchC), 'utf8')
    assert.ok(Object.keys(patchC).length > 0 && bytesC > 0 && bytesC < 1024, `P1-03c slot-${earlySlot} direct exceeded: ${bytesC}B`)
    assertAllR2After(vmC2.focusLane, drillFmt)
  }

  // Round 6 P1-03d: 4 lanes (10/1/1/1), focus L1, 0s stagger, Set 1 (30s x 1, rest 0s), Set 2 (30s x 2), grace 10s;
  // L1 slots 2..6 touch Set 1 early at 25000ms -> 5+5 carryover split at 39970 -> 40020ms.
  const unpackStrictMeta = (row, baseT) => {
    const raw = (row && typeof row.t === 'string' && row.t) ? row.t : (typeof baseT === 'string' ? baseT : '')
    const parts = raw ? raw.split('|') : []
    assert.equal(parts.length, 7, `expected 7-segment packed meta, got: ${raw}`)
    const strictInt = (s, min) => {
      if (typeof s !== 'string' || !s) return null
      const n = parseInt(s, 10)
      if (!Number.isSafeInteger(n) || n < min || String(n) !== s) return null
      return n
    }
    return {
      round: strictInt(parts[0], 1),
      effectiveStartMs: strictInt(parts[1], 0),
      deadlineMs: strictInt(parts[2], 0),
      periodMs: strictInt(parts[3], 1),
      etaMs: strictInt(parts[4], 0),
      carrySetNo: strictInt(parts[5], 1) || 0,
      isSetDone: parts[6] === '1'
    }
  }
  const assertP103dBefore = (fl, drillFmt) => {
    assert.equal(fl.useClockDerived, true)
    assert.equal(fl.rows.length, 10)
    assertSingleAnchor(fl)
    assert.ok(fl.rows.every(r => r.statusText === ''), 'useClockDerived rows must keep row.statusText === ""')
    const carryOver = fl.rows.filter(r =>
      unpackCarryField(r, fl.baseT) === 1 &&
      drillFmt.isOverdue(r, true, fl.clockMs, fl.baseT) === true &&
      drillFmt.statusText(r, true, fl.clockMs, fl.baseT).startsWith('第1组 · ')
    )
    const set2Swim = fl.rows.filter(r => {
      const m = unpackStrictMeta(r, fl.baseT)
      return (
        drillFmt.rowStatus(r, true, fl.clockMs, fl.baseT) === 'SWIMMING' &&
        drillFmt.roundText(r, true, fl.baseT) === 'R1' &&
        m.carrySetNo === 0 &&
        m.effectiveStartMs === 30000 &&
        drillFmt.isOverdue(r, true, fl.clockMs, fl.baseT) === false &&
        !drillFmt.statusText(r, true, fl.clockMs, fl.baseT).startsWith('第1组 · ')
      )
    })
    assert.equal(carryOver.length, 5, 'expected exactly 5 Set-1 carryover overdue swimmers at 39970ms')
    assert.deepEqual(carryOver.map(r => r.slotNo).sort((a, b) => a - b), [1, 7, 8, 9, 10])
    assert.equal(set2Swim.length, 5, 'expected exactly 5 Set-2 swimming swimmers at 39970ms')
    assert.deepEqual(set2Swim.map(r => r.slotNo).sort((a, b) => a - b), [2, 3, 4, 5, 6])
  }
  const assertP103dAfter = (fl, drillFmt) => {
    assert.equal(fl.useClockDerived, true)
    assert.equal(fl.rows.length, 10)
    assertSingleAnchor(fl)
    assert.ok(fl.rows.every(r => {
      const m = unpackStrictMeta(r, fl.baseT)
      return (
        unpackCarryField(r, fl.baseT) === null &&
        m.carrySetNo === 0 &&
        m.effectiveStartMs === 30000 &&
        drillFmt.rowStatus(r, true, fl.clockMs, fl.baseT) === 'SWIMMING' &&
        drillFmt.roundText(r, true, fl.baseT) === 'R1' &&
        drillFmt.isOverdue(r, true, fl.clockMs, fl.baseT) === false &&
        r.statusText === '' &&
        !drillFmt.statusText(r, true, fl.clockMs, fl.baseT).includes('第1组 · ') &&
        r.t === ''
      )
    }), 'all 10 rows must be on Set 2 R1 with no carryover prefix after grace expiry')
  }
  const measureCounterexampleP103d = async (st) => {
    const drillFmt = loadInlineDrillFmt()
    const env = mountDrill(st, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'] })
    env.page.onShow()
    await flush()
    env.page.onChangeSwimmerCount({ currentTarget: { dataset: { delta: 6 } } }) // L1: 10
    env.page.onSetStagger({ currentTarget: { dataset: { value: 0 } } })
    env.page.onAddLane() // L2
    env.page.onSelectConfigLane({ currentTarget: { dataset: { lane: 2 } } })
    env.page.onChangeSwimmerCount({ currentTarget: { dataset: { delta: -9 } } }) // L2: 1
    env.page.onAddLane() // L3: 1
    env.page.onAddLane() // L4: 1
    env.page.onSelectConfigLane({ currentTarget: { dataset: { lane: 1 } } })
    env.page.onSetPeriod({ currentTarget: { dataset: { value: 30000 } } })
    env.page.onChangeReps({ currentTarget: { dataset: { delta: -9 } } }) // Set 1: 1 rep
    env.page.onAddSet() // Set 2
    env.page.onSelectConfigSet({ currentTarget: { dataset: { index: 0 } } })
    env.page.onSetRest({ currentTarget: { dataset: { value: 0 } } }) // rest 0s
    env.page.onSelectConfigSet({ currentTarget: { dataset: { index: 1 } } })
    env.page.onSetPeriod({ currentTarget: { dataset: { value: 30000 } } })
    env.page.onChangeReps({ currentTarget: { dataset: { delta: 1 } } }) // Set 2: 2 reps
    env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
    env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'graceMs', value: 10000 } } })
    env.page.onStartDrill()
    assert.equal(env.page.data.dock.mode, 'per_lane')
    env.advance(25000)
    for (const slotNo of [2, 3, 4, 5, 6]) {
      const tr = Engine.recordTouch(env.page._session, { time: 25000, wall: WALL + 25000, mode: 'mono', fault: '' }, { nowMs: 25000, wallNow: WALL + 25000, laneNo: 1, slotNo })
      assert.equal(tr.ok, true)
    }
    env.advance(39970 - env.page._session.state.activeMs)
    assertP103dBefore(env.page.data.focusLane, drillFmt)

    const patches = []
    const origSetData = env.page.setData
    env.page.setData = function (p) { patches.push(p); return origSetData.call(this, p) }
    try { env.advance(50) } finally { env.page.setData = origSetData }
    let totalBytes = 0
    for (const p of patches) totalBytes += Buffer.byteLength(JSON.stringify(p), 'utf8')
    assert.ok(patches.length > 0 && totalBytes > 0 && totalBytes < 1024, `P1-03d mounted exceeded: count=${patches.length} bytes=${totalBytes}B`)
    assertP103dAfter(env.page.data.focusLane, drillFmt)
    env.page.onUnload()

    // Direct VM diff (4 lanes 10/1/1/1, per_lane, 5+5 carryover)
    let cfgD = Config.createDefaultConfig()
    cfgD = Config.updateLaneSettings(cfgD, 1, { swimmerCount: 10, staggerMs: 0 })
    cfgD = Config.addLane(cfgD, 1)
    cfgD = Config.updateLaneSettings(cfgD, 2, { swimmerCount: 1, staggerMs: 0 })
    cfgD = Config.addLane(cfgD, 2)
    cfgD = Config.addLane(cfgD, 3)
    cfgD = Config.updateSet(cfgD, 0, { periodMs: 30000, repetitions: 1, restMs: 0 })
    cfgD = Config.addSet(cfgD, 0)
    cfgD = Config.updateSet(cfgD, 1, { periodMs: 30000, repetitions: 2, restMs: 0 })
    cfgD.countdownSec = 0
    cfgD.graceMs = 10000
    const sD = Engine.createDrillSession({ id: '17c-p103d-direct', owner: OWNER, config: cfgD, wallNow: WALL })
    Engine.advanceClock(sD, { time: 25000, wall: WALL + 25000 })
    for (const slotNo of [2, 3, 4, 5, 6]) {
      assert.equal(Engine.recordTouch(sD, { time: 25000, wall: WALL + 25000, mode: 'mono', fault: '' }, { nowMs: 25000, wallNow: WALL + 25000, laneNo: 1, slotNo }).ok, true)
    }
    Engine.advanceClock(sD, { time: 39970, wall: WALL + 39970 })
    const vmD1 = buildDrillViewModel({ session: sD, config: cfgD, auth: { status: 'allowed' }, activeMs: 39970, maySeeName: () => false, padLayout: 'per_lane' })
    assertP103dBefore(vmD1.focusLane, drillFmt)
    Engine.advanceClock(sD, { time: 40020, wall: WALL + 40020 })
    const vmD2 = buildDrillViewModel({ session: sD, config: cfgD, auth: { status: 'allowed' }, activeMs: 40020, maySeeName: () => false, padLayout: 'per_lane' })
    const patchD = diffViewModel(vmD1, vmD2)
    const bytesD = Buffer.byteLength(JSON.stringify(patchD), 'utf8')
    assert.ok(Object.keys(patchD).length > 0 && bytesD > 0 && bytesD < 1024, `P1-03d direct exceeded: ${bytesD}B`)
    assertP103dAfter(vmD2.focusLane, drillFmt)
  }

  // P1-03e/f: 4 lanes (10/1/1/1), focus L1, 0s stagger, G1 30s x 1 (rest 0s), G2 30s or 45s x 2, grace 10s,
  // early touches at 25000ms -> measure 29970 -> 30020ms (mounted per_lane & direct) for both 2..6 and mirror 1..5.
  const assertP103eBefore = (vm, drillFmt, earlySlots) => {
    const fl = vm.focusLane
    assert.equal(fl.useClockDerived, true)
    assert.equal(fl.rows.length, 10)
    assertSingleAnchor(fl)
    const earlySet = new Set(earlySlots)
    const doneRows = fl.rows.filter(r =>
      drillFmt.rowStatus(r, true, fl.clockMs, fl.baseT) === 'SET_DONE' &&
      drillFmt.roundText(r, true, fl.baseT) === '完成'
    )
    const swimRows = fl.rows.filter(r => {
      const m = unpackStrictMeta(r, fl.baseT)
      return (
        drillFmt.rowStatus(r, true, fl.clockMs, fl.baseT) === 'SWIMMING' &&
        drillFmt.roundText(r, true, fl.baseT) === 'R1' &&
        m.carrySetNo === 0 &&
        m.effectiveStartMs === 0
      )
    })
    assert.equal(doneRows.length, 5, 'expected 5 SET_DONE swimmers at 29970ms')
    assert.deepEqual(doneRows.map(r => r.slotNo).sort((a, b) => a - b), earlySlots.slice().sort((a, b) => a - b))
    assert.equal(swimRows.length, 5, 'expected 5 G1 SWIMMING swimmers at 29970ms')
    assert.ok(swimRows.every(r => !earlySet.has(r.slotNo)))
    // Verify packed laneStrip.s & dock.ps WXS outputs before set transition.
    assert.equal(vm.laneCards.length, 4)
    assert.ok(vm.laneStrip.s.length > 0)
    assert.equal(drillFmt.laneRoundText(vm.laneCards[0], vm.laneStrip, vm.laneCards.length), 'G1 · R1/1')
    assert.equal(drillFmt.laneHasSwim(vm.laneCards[0], vm.laneStrip, 0, vm.laneCards.length), true)
    assert.equal(drillFmt.laneOverdue(vm.laneCards[0], vm.laneStrip, 0, vm.laneCards.length), 0)
    assert.equal(drillFmt.laneIsPoolTarget(vm.laneCards[0], vm.laneStrip, 0, vm.laneCards.length), true)
    assert.equal(drillFmt.laneIsTouchTarget(vm.laneCards[0], vm.laneStrip, 0, vm.laneCards.length), true)
    assert.equal(drillFmt.laneStatusText(vm.laneCards[0], vm.laneStrip, 0, vm.laneCards.length), '游进中')
    assert.equal(drillFmt.padCanTouch(vm.dock.lanePads[0], vm.dock.ps, 0, vm.dock.lanePads.length), true)
    assert.equal(drillFmt.padOverdue(vm.dock.lanePads[0], vm.dock.ps, 0, vm.dock.lanePads.length), false)
    assert.match(drillFmt.padCandText(vm.dock.lanePads[0], vm.laneCards[0], vm.laneStrip, vm.dock.ps, 0, vm.dock.lanePads.length), / · R1$/)
  }
  const assertP103eAfter = (vm, drillFmt, earlySlots) => {
    const fl = vm.focusLane
    assert.equal(fl.useClockDerived, true)
    assert.equal(fl.rows.length, 10)
    assertSingleAnchor(fl)
    const earlySet = new Set(earlySlots)
    const carryRows = fl.rows.filter(r => {
      const m = unpackStrictMeta(r, fl.baseT)
      return (
        m.carrySetNo === 1 &&
        drillFmt.isOverdue(r, true, fl.clockMs, fl.baseT) === true &&
        drillFmt.statusText(r, true, fl.clockMs, fl.baseT).startsWith('第1组 · ')
      )
    })
    const g2SwimRows = fl.rows.filter(r => {
      const m = unpackStrictMeta(r, fl.baseT)
      return (
        drillFmt.rowStatus(r, true, fl.clockMs, fl.baseT) === 'SWIMMING' &&
        drillFmt.roundText(r, true, fl.baseT) === 'R1' &&
        m.carrySetNo === 0 &&
        m.effectiveStartMs === 30000 &&
        drillFmt.isOverdue(r, true, fl.clockMs, fl.baseT) === false
      )
    })
    assert.equal(carryRows.length, 5, 'expected 5 G1 carryover overdue swimmers at 30020ms')
    assert.ok(carryRows.every(r => !earlySet.has(r.slotNo)))
    assert.equal(g2SwimRows.length, 5, 'expected 5 G2 SWIMMING swimmers at 30020ms')
    assert.deepEqual(g2SwimRows.map(r => r.slotNo).sort((a, b) => a - b), earlySlots.slice().sort((a, b) => a - b))
    // Verify packed laneStrip.s & dock.ps WXS outputs after set transition.
    assert.equal(drillFmt.laneRoundText(vm.laneCards[0], vm.laneStrip, vm.laneCards.length), 'G2 · R1/2')
    assert.equal(drillFmt.laneOverdue(vm.laneCards[0], vm.laneStrip, 0, vm.laneCards.length), 5)
    assert.equal(drillFmt.laneStatusText(vm.laneCards[0], vm.laneStrip, 0, vm.laneCards.length), '超时 5人')
    assert.equal(drillFmt.padCanTouch(vm.dock.lanePads[0], vm.dock.ps, 0, vm.dock.lanePads.length), true)
    assert.equal(drillFmt.padOverdue(vm.dock.lanePads[0], vm.dock.ps, 0, vm.dock.lanePads.length), true)
    assert.match(drillFmt.padCandText(vm.dock.lanePads[0], vm.laneCards[0], vm.laneStrip, vm.dock.ps, 0, vm.dock.lanePads.length), / · R1\(G1\)$/)
  }
  const measureSetSwitch = async (st, earlySlots, periodMs = 30000, namedTouches = false) => {
    const drillFmt = loadInlineDrillFmt()
    const roster = namedTouches ? ['张三丰', '李寻欢', '王重阳', '赵灵儿'].map((name, i) => ({
      _id: 'sw-f-' + i, name, teamId: 't-1', status: 'active'
    })) : []
    const touchEarly = session => {
      const touches = earlySlots.map(slot => [1, slot])
      if (namedTouches) touches.push([2, 1], [3, 1], [4, 1])
      for (const [laneNo, slotNo] of touches) {
        const sample = { time: 25000, wall: WALL + 25000, mode: 'mono', fault: '' }
        assert.equal(Engine.recordTouch(session, sample, { nowMs: sample.time, wallNow: sample.wall, laneNo, slotNo }).ok, true)
      }
    }
    const checkFrame = (vm, after, flash) => {
      if (after) assertP103eAfter(vm, drillFmt, earlySlots)
      else assertP103eBefore(vm, drillFmt, earlySlots)
      const { focusLane: fl, laneCards, laneStrip, dock } = vm
      const effectivePeriodMs = after && periodMs === 45000 ? 45000 : 30000
      const period = formatPeriodShort(effectivePeriodMs)
      assert.equal(fl.clockMs, after ? 30020 : 29970)
      assert.equal(fl.laneNo, 1)
      assert.equal(vm.clockPanel.flashActive, flash)
      assert.equal(vm.clockPanel.periodLabel, '')
      assert.equal(drillFmt.clockPeriodLabel(vm.clockPanel, fl, laneCards, laneStrip), period)
      assert.equal(vm.clockPanel.roundLabel, '')
      assert.equal(drillFmt.clockRoundLabel(vm.clockPanel, fl, laneCards, laneStrip), after ? '第1/2趟' : '第1/1趟')
      const expectedRemain = formatDurationMs(after ? (effectivePeriodMs - 20) : (30000 - 29970), false)
      assert.equal(drillFmt.clockSubText(vm.clockPanel), '剩余 ' + expectedRemain + ' · 点时钟切换倒计时')
      assert.equal(drillFmt.focusSpecText(fl, laneCards, laneStrip), `50m ${period} × ${after ? 2 : 1} · 错峰0s`)
      assert.equal(laneStrip.p, String(effectivePeriodMs))
      assert.equal('sharedPeriod' in laneStrip, false)
      assert.equal('sharedCand' in laneStrip, false)
      assert.equal(dock.mode, 'per_lane')
      assert.equal(dock.lanePads.length, 4)
      assert.equal(dock.ps.split('|').length, 4)
      assert.match(dock.ps, /^[013:|]+$/)
      for (const [i, card] of laneCards.entries()) {
        const waiting = i > 0 && namedTouches && !after
        const carry = after && (i === 0 || !namedTouches)
        const name = namedTouches ? roster[i].name : (i === 0 && earlySlots.includes(1) ? '6号' : '1号')
        const pad = dock.lanePads[i]
        assert.equal(card.periodText, '')
        assert.equal(card.candidateText, waiting ? '' : name)
        assert.equal(drillFmt.lanePeriodText(card, laneStrip, i, 4), period)
        assert.equal(drillFmt.laneRoundText(card, laneStrip, 4), after ? 'G2 · R1/2' : 'G1 · R1/1')
        assert.equal(drillFmt.laneCandText(card, laneStrip, i, 4), waiting ? '等待发令' : '下位 ' + name)
        assert.equal(drillFmt.laneHasSwim(card, laneStrip, i, 4), i === 0 || (!waiting && !carry))
        assert.equal(drillFmt.laneOverdue(card, laneStrip, i, 4), carry ? (i === 0 ? 5 : 1) : 0)
        assert.equal(drillFmt.padCanTouch(pad, dock.ps, i, 4), !waiting)
        assert.equal(drillFmt.padOverdue(pad, dock.ps, i, 4), carry)
        assert.equal(drillFmt.padCandText(pad, card, laneStrip, dock.ps, i, 4),
          waiting ? '暂无待触壁' : name + (carry ? ' · R1(G1)' : ' · R1'))
      }
      for (const [i, row] of fl.rows.entries()) {
        assert.equal(drillFmt.laneLastNetText(row, fl.lastNets, i, fl.rows.length),
          !after && earlySlots.includes(row.slotNo) ? '00:25.00' : '—')
      }
    }
    const env = mountDrill(st, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'], roster })
    env.page.onShow()
    await flush()
    env.page.onChangeSwimmerCount({ currentTarget: { dataset: { delta: 6 } } }) // L1: 10
    env.page.onSetStagger({ currentTarget: { dataset: { value: 0 } } })
    env.page.onAddLane() // L2
    env.page.onSelectConfigLane({ currentTarget: { dataset: { lane: 2 } } })
    env.page.onChangeSwimmerCount({ currentTarget: { dataset: { delta: -9 } } }) // L2: 1
    env.page.onAddLane() // L3: 1
    env.page.onAddLane() // L4: 1
    env.page.onSelectConfigLane({ currentTarget: { dataset: { lane: 1 } } })
    env.page.onSetPeriod({ currentTarget: { dataset: { value: 30000 } } })
    env.page.onChangeReps({ currentTarget: { dataset: { delta: -9 } } }) // Set 1: 1 rep
    env.page.onAddSet() // Set 2
    env.page.onSelectConfigSet({ currentTarget: { dataset: { index: 0 } } })
    env.page.onSetRest({ currentTarget: { dataset: { value: 0 } } }) // rest 0s
    env.page.onSelectConfigSet({ currentTarget: { dataset: { index: 1 } } })
    env.page.onSetPeriod({ currentTarget: { dataset: { value: periodMs } } })
    env.page.onChangeReps({ currentTarget: { dataset: { delta: 1 } } }) // Set 2: 2 reps
    for (const [i, sw] of roster.entries()) {
      env.page.onSelectConfigLane({ currentTarget: { dataset: { lane: i + 1 } } })
      await env.page.onOpenRoster({ currentTarget: { dataset: { slot: 1 } } })
      await env.page.onChooseSwimmerForSlot({ currentTarget: { dataset: { id: sw._id } } })
    }
    env.page.onSelectConfigLane({ currentTarget: { dataset: { lane: 1 } } })
    env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
    env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'graceMs', value: 10000 } } })
    env.page.onStartDrill()
    assert.equal(env.page.data.dock.mode, 'per_lane')
    env.advance(25000)
    touchEarly(env.page._session)
    env.advance(29970 - env.page._session.state.activeMs)
    checkFrame(env.page.data, false, false)

    const patches = []
    const origSetData = env.page.setData
    env.page.setData = function (p) { patches.push(p); return origSetData.call(this, p) }
    try { env.advance(50) } finally { env.page.setData = origSetData }
    let totalBytes = 0
    for (const p of patches) totalBytes += Buffer.byteLength(JSON.stringify(p), 'utf8')
    assert.ok(patches.length > 0 && totalBytes > 0 && totalBytes < 1024, `set switch mounted exceeded: count=${patches.length} bytes=${totalBytes}B`)
    checkFrame(env.page.data, true, true)
    env.page.onUnload()
    assertLanesCleared(env.page.data)

    // Direct VM diff (4 lanes 10/1/1/1, per_lane, 29970 -> 30020ms)
    let cfgE = Config.createDefaultConfig()
    cfgE = Config.updateLaneSettings(cfgE, 1, { swimmerCount: 10, staggerMs: 0 })
    cfgE = Config.addLane(cfgE, 1)
    cfgE = Config.updateLaneSettings(cfgE, 2, { swimmerCount: 1, staggerMs: 0 })
    cfgE = Config.addLane(cfgE, 2)
    cfgE = Config.addLane(cfgE, 3)
    cfgE = Config.updateSet(cfgE, 0, { periodMs: 30000, repetitions: 1, restMs: 0 })
    cfgE = Config.addSet(cfgE, 0)
    cfgE = Config.updateSet(cfgE, 1, { periodMs, repetitions: 2, restMs: 0 })
    for (const [i, sw] of roster.entries()) {
      cfgE = Config.assignSwimmerToSlot(cfgE, i + 1, 1, { id: sw._id, name: sw.name, teamId: sw.teamId }).config
    }
    cfgE.countdownSec = 0
    cfgE.graceMs = 10000
    const sE = Engine.createDrillSession({ id: `17c-p103e-direct-${earlySlots.join('_')}`, owner: OWNER, config: cfgE, wallNow: WALL })
    Engine.advanceClock(sE, { time: 25000, wall: WALL + 25000 })
    touchEarly(sE)
    const options = { session: sE, config: cfgE, auth: { status: 'allowed' }, maySeeName: () => namedTouches, padLayout: 'per_lane' }
    Engine.advanceClock(sE, { time: 29970, wall: WALL + 29970 })
    const vmE1 = buildDrillViewModel({ ...options, activeMs: 29970 })
    checkFrame(vmE1, false, false)
    Engine.advanceClock(sE, { time: 30020, wall: WALL + 30020 })
    for (const flashActive of [false, true]) {
      const vmE2 = buildDrillViewModel({ ...options, activeMs: 30020, flashActive })
      const patchE = diffViewModel(vmE1, vmE2)
      const bytesE = Buffer.byteLength(JSON.stringify(patchE), 'utf8')
      assert.ok(Object.keys(patchE).length > 0 && bytesE > 0 && bytesE < 1024, `set switch direct flash=${flashActive} exceeded: ${bytesE}B`)
      checkFrame(vmE2, true, flashActive)
    }
  }

  // Round 6: _patchFocusLaneLastNet resolves Set-1 carryover lastNetText via packed carrySetNo when useClockDerived === true (>= 3 swimmers).
  const verifyCarryoverLastNetClockDerived = async (st) => {
    const drillFmt = loadInlineDrillFmt()
    const env = mountDrill(st, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'] })
    env.page.onShow()
    await flush()
    env.page.onChangeSwimmerCount({ currentTarget: { dataset: { delta: -1 } } }) // 4 -> 3
    env.page.onSetStagger({ currentTarget: { dataset: { value: 0 } } })
    env.page.onSetPeriod({ currentTarget: { dataset: { value: 30000 } } })
    env.page.onChangeReps({ currentTarget: { dataset: { delta: -8 } } }) // Set 1: 2 reps
    env.page.onAddSet()
    env.page.onSelectConfigSet({ currentTarget: { dataset: { index: 0 } } })
    env.page.onSetRest({ currentTarget: { dataset: { value: 30000 } } })
    env.page.onSelectConfigSet({ currentTarget: { dataset: { index: 1 } } })
    env.page.onSetPeriod({ currentTarget: { dataset: { value: 30000 } } })
    env.page.onChangeReps({ currentTarget: { dataset: { delta: -1 } } }) // Set 2: 1 rep
    env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
    env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'graceMs', value: 10000 } } })
    env.page.onStartDrill()
    env.advance(24500)
    assert.equal(Engine.recordTouch(env.page._session, { time: 24500, wall: WALL + 24500, mode: 'mono', fault: '' }, { nowMs: 24500, wallNow: WALL + 24500, laneNo: 1, slotNo: 1 }).ok, true)
    env.advance(63370 - env.page._session.state.activeMs)
    env.page._session.state.lanes[0].setIndex = 1
    env.page._session.state.lanes[0].lanePhase = 'RESTING'
    env.page._publish(true)
    const fl = env.page.data.focusLane
    assert.equal(fl.useClockDerived, true)
    assertSingleAnchor(fl)
    assert.equal(fl.rows[0].statusText, '')
    assert.equal(drillFmt.statusText(fl.rows[0], true, fl.clockMs, fl.baseT).startsWith('第1组 · '), true)
    assert.equal(fl.rows[0].lastNetText, '')
    assert.equal(fl.lastNets, '00:24.50||')
    assert.equal(drillFmt.laneLastNetText(fl.rows[0], fl.lastNets, 0, fl.rows.length), '00:24.50')
    env.page.onUnload()
  }

  // Round 4 P1-03b: 1 lane 3 swimmers, 0s stagger, 30s period, 2 reps, 10s grace, 29970 -> 30020ms.
  const measureCounterexampleP103b = async (st) => {
    const drillFmt = loadInlineDrillFmt()
    const env = mountDrill(st, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'] })
    env.page.onShow()
    await flush()
    env.page.onChangeSwimmerCount({ currentTarget: { dataset: { delta: -1 } } }) // 4 -> 3
    env.page.onSetStagger({ currentTarget: { dataset: { value: 0 } } })
    env.page.onSetPeriod({ currentTarget: { dataset: { value: 30000 } } })
    env.page.onChangeReps({ currentTarget: { dataset: { delta: -8 } } }) // 2 reps
    env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
    env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'graceMs', value: 10000 } } })
    env.page.onStartDrill()
    env.advance(29970)
    assert.equal(env.page.data.focusLane.useClockDerived, true, '3 swimmers must enable useClockDerived')

    const patches = []
    const origSetData = env.page.setData
    env.page.setData = function (p) { patches.push(p); return origSetData.call(this, p) }
    try { env.advance(50) } finally { env.page.setData = origSetData }
    let totalBytes = 0
    for (const p of patches) totalBytes += Buffer.byteLength(JSON.stringify(p), 'utf8')
    assert.ok(patches.length > 0 && totalBytes > 0 && totalBytes < 1024, `P1-03b mounted exceeded: count=${patches.length} bytes=${totalBytes}B`)

    const fl = env.page.data.focusLane
    assert.equal(fl.rows.length, 3)
    assertSingleAnchor(fl)
    assert.ok(fl.rows.every(r => drillFmt.isOverdue(r, true, fl.clockMs, fl.baseT) === true && drillFmt.isNetOverdue(r, true, fl.clockMs, fl.baseT) === true))
    env.page.onUnload()

    // Direct VM diff (3 swimmers, 29970 -> 30020ms)
    let cfg3 = Config.createDefaultConfig()
    cfg3 = Config.updateLaneSettings(cfg3, 1, { swimmerCount: 3, staggerMs: 0 })
    cfg3 = Config.updateSet(cfg3, 0, { periodMs: 30000, repetitions: 2, restMs: 0 })
    cfg3.countdownSec = 0
    cfg3.graceMs = 10000
    const s3 = Engine.createDrillSession({ id: '17c-p103b-direct', owner: OWNER, config: cfg3, wallNow: WALL })
    Engine.advanceClock(s3, { time: 29970, wall: WALL + 29970 })
    const vm3_1 = buildDrillViewModel({ session: s3, config: cfg3, auth: { status: 'allowed' }, activeMs: 29970, maySeeName: () => false })
    Engine.advanceClock(s3, { time: 30020, wall: WALL + 30020 })
    const vm3_2 = buildDrillViewModel({ session: s3, config: cfg3, auth: { status: 'allowed' }, activeMs: 30020, maySeeName: () => false })
    assert.equal(vm3_1.focusLane.useClockDerived, true)
    assert.equal(vm3_2.focusLane.useClockDerived, true)
    assertSingleAnchor(vm3_1.focusLane)
    assertSingleAnchor(vm3_2.focusLane)
    const patch3 = diffViewModel(vm3_1, vm3_2)
    const bytes3 = Buffer.byteLength(JSON.stringify(patch3), 'utf8')
    assert.ok(Object.keys(patch3).length > 0 && bytes3 > 0 && bytes3 < 1024, `P1-03b direct exceeded: ${bytes3}B`)
  }

  await t.test('2lane_50ms', st => measureTick(st, 2))
  await t.test('4lane_50ms', st => measureTick(st, 4))
  await t.test('10sw_cross_29950_30000', st => measureCross(st, 29950))
  await t.test('10sw_cross_30000_30050', st => measureCross(st, 30000))
  await t.test('10sw_cross_29970_30020', st => measureCross(st, 29970))
  await t.test('counterexample_A_4lane_3322', st => measureCounterexampleA(st))
  await t.test('counterexample_B_10sw_1s_eta', st => measureCounterexampleB(st))
  await t.test('counterexample_P1_03_5_to_6_flip', st => measureCounterexampleP103(st))
  await t.test('counterexample_P1_03a_10sw_0s_grace_expiry_39970_40020', st => measureCounterexampleP103a(st))
  await t.test('counterexample_P1_03a_slot1_early_touch_ctrl', st => measureCounterexampleP103aSlot1Ctrl(st))
  await t.test('counterexample_P1_03b_3sw_0s_cross_29970_30020', st => measureCounterexampleP103b(st))
  await t.test('counterexample_P1_03c_4lane_10_1_1_1_slot2_early', st => measureCounterexampleP103c(st, 2))
  await t.test('counterexample_P1_03c_4lane_10_1_1_1_slot1_early', st => measureCounterexampleP103c(st, 1))
  await t.test('counterexample_P1_03d_4lane_10_1_1_1_carryover_5plus5', st => measureCounterexampleP103d(st))
  await t.test('counterexample_P1_03e_4lane_10_1_1_1_set_switch_2_6', st => measureSetSwitch(st, [2, 3, 4, 5, 6]))
  await t.test('counterexample_P1_03e_4lane_10_1_1_1_set_switch_1_5_mirror', st => measureSetSwitch(st, [1, 2, 3, 4, 5]))
  await t.test('P1_03f_F1_change_period', st => measureSetSwitch(st, [2, 3, 4, 5, 6], 45000))
  await t.test('P1_03f_F2_four_named_lanes_touch', st => measureSetSwitch(st, [2, 3, 4, 5, 6], 30000, true))
  await t.test('P1_03f_F3_joint_change_period_names_flash', st => measureSetSwitch(st, [2, 3, 4, 5, 6], 45000, true))
  await t.test('carryover_lastNetText_clock_derived', st => verifyCarryoverLastNetClockDerived(st))

  // P1-05 Counterexample C: direct ViewModel diff strictly on the real 50ms cross-line frame 29970 -> 30020ms.
  let cfg10 = Config.createDefaultConfig()
  cfg10 = Config.updateLaneSettings(cfg10, 1, { swimmerCount: 10, staggerMs: 0 })
  cfg10 = Config.updateSet(cfg10, 0, { periodMs: 30000, repetitions: 2, restMs: 0 })
  cfg10.countdownSec = 0
  cfg10.graceMs = 10000
  const s10 = Engine.createDrillSession({ id: '17c-10-direct', owner: OWNER, config: cfg10, wallNow: WALL })
  Engine.advanceClock(s10, { time: 29970, wall: WALL + 29970 })
  const vm29970 = buildDrillViewModel({ session: s10, config: cfg10, auth: { status: 'allowed' }, activeMs: 29970, maySeeName: () => false })
  Engine.advanceClock(s10, { time: 30020, wall: WALL + 30020 })
  const vm30020 = buildDrillViewModel({ session: s10, config: cfg10, auth: { status: 'allowed' }, activeMs: 30020, maySeeName: () => false })
  const patchC = diffViewModel(vm29970, vm30020)
  const bytesC = Buffer.byteLength(JSON.stringify(patchC), 'utf8')
  assert.ok(Object.keys(patchC).length > 0 && bytesC > 0 && bytesC < 1024, `direct counterexample C 29970->30020 exceeded: ${bytesC}B`)
  const drillFmtC = loadInlineDrillFmt()
  assert.equal(vm30020.focusLane.rows.filter(r => drillFmtC.isOverdue(r, true, vm30020.focusLane.clockMs, vm30020.focusLane.baseT)).length, 10)
})

function loadInlineDrillFmt() {
  const wxml = fs.readFileSync(path.join(__dirname, '../../miniprogram/training-assistant/pages/drill/drill.wxml'), 'utf8')
  const m = wxml.match(/<wxs module="drillFmt">([\s\S]*?)<\/wxs>/)
  assert.ok(m, 'drill.wxml must include inline <wxs module="drillFmt">')
  const src = m[1]
  assert.doesNotMatch(src, /\bconst\b|\blet\b|=>|`|padStart|Math\.trunc|Number\.isFinite|\.includes\(/, 'inline WXS must be strictly ES5')
  const sandbox = { module: { exports: {} }, Math, isNaN, Infinity }
  vm.runInNewContext(src, sandbox, { filename: 'drill.wxml#drillFmt' })
  return sandbox.module.exports
}

test('17-C Round 2 (P2-05): reverse 150ms concurrency, malformed lane events & cancel isolation, and 3-finger lane lock', async t => {
  await t.test('reverse_150ms_concurrency', async st => {
    const env = mountDrill(st, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'] })
    env.page.onShow()
    await flush()
    env.page.onChangeSwimmerCount({ currentTarget: { dataset: { delta: -2 } } })
    env.page.onSetStagger({ currentTarget: { dataset: { value: 0 } } })
    env.page.onAddLane()
    env.page.onSetPeriod({ currentTarget: { dataset: { value: 60000 } } })
    env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
    env.page.onStartDrill()

    env.advance(25000)
    env.page.onLanePadTouchStart(makeLaneTouchEvent(2, [{ identifier: 20, clientX: 280, clientY: 700 }]))
    env.advance(150) // 25150ms
    env.page.onLanePadTouchStart(makeLaneTouchEvent(
      1,
      [{ identifier: 21, clientX: 60, clientY: 700 }],
      [{ identifier: 20, clientX: 280, clientY: 700 }, { identifier: 21, clientX: 60, clientY: 700 }]
    ))
    env.advance(100) // release L1 first
    env.page.onLanePadTouchEnd(makeLaneTouchEvent(1, [{ identifier: 21, clientX: 60, clientY: 700 }], [{ identifier: 20, clientX: 280, clientY: 700 }]))
    env.advance(100) // release L2 later
    env.page.onLanePadTouchEnd(makeLaneTouchEvent(2, [{ identifier: 20, clientX: 280, clientY: 700 }], []))
    assert.equal(env.page._session.records.length, 2)
    assert.equal(env.page._session.records[0].laneNo, 1)
    assert.equal(env.page._session.records[0].sampleMs, 25150)
    assert.equal(env.page._session.records[1].laneNo, 2)
    assert.equal(env.page._session.records[1].sampleMs, 25000)
    env.page.onUnload()
  })

  await t.test('p1_01_malformed_events_and_single_cancel_isolation', async st => {
    const env = mountDrill(st, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'] })
    env.page.onShow()
    await flush()
    env.page.onChangeSwimmerCount({ currentTarget: { dataset: { delta: -2 } } })
    env.page.onAddLane()
    env.page.onSetPeriod({ currentTarget: { dataset: { value: 60000 } } })
    env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
    env.page.onStartDrill()

    env.advance(20000)
    env.page.onLanePadTouchStart(makeLaneTouchEvent(2, [{ identifier: 2, clientX: 280, clientY: 700 }]))
    assert.equal(env.page._contactByLane.get(2), 2)

    const snapTouchState = () => ({
      contactsById: Array.from(env.page._contactsById.entries())
        .sort((a, b) => String(a[0]).localeCompare(String(b[0])))
        .map(([id, c]) => [id, {
          id: c?.point?.id ?? null,
          mode: c?.mode ?? '',
          laneNo: c?.laneNo ?? null,
          authRound: c?.authRound ?? null,
          sessionId: c?.sessionId ?? '',
          generation: c?.generation ?? null,
          sampleTime: c?.sample?.time ?? null,
          sampleWall: c?.sample?.wall ?? null,
          lockedKey: c?.target?.key ?? '',
          cancelled: Boolean(c?.cancelled),
          consumed: Boolean(c?.consumed),
          startX: c?.point?.x ?? null,
          startY: c?.point?.y ?? null
        }]),
      contactByLane: Array.from(env.page._contactByLane.entries()).sort((a, b) => a[0] - b[0]),
      laneRawTouchIds: Array.from(env.page._laneRawTouchIds.entries()).sort((a, b) => a[0] - b[0]).map(([lane, ids]) => [lane, Array.from(ids).sort((a, b) => String(a).localeCompare(String(b)))]),
      laneMultiTouchLocked: Array.from(env.page._laneMultiTouchLocked).sort((a, b) => a - b)
    })
    const touchStateBefore = snapTouchState()

    const badEvents = [
      { currentTarget: { dataset: { lane: 'abc' } }, changedTouches: [{ identifier: 2, clientX: 320, clientY: 700 }], touches: [{ identifier: 2, clientX: 320, clientY: 700 }] },
      { currentTarget: { dataset: {} }, changedTouches: [{ identifier: 2, clientX: 320, clientY: 700 }], touches: [{ identifier: 2, clientX: 320, clientY: 700 }] },
      { currentTarget: { dataset: { lane: 2 } }, changedTouches: [], touches: [{ identifier: 98, clientX: 320, clientY: 700 }] },
      { currentTarget: { dataset: { lane: 2 } }, touches: [{ identifier: 99, clientX: 320, clientY: 700 }] },
      { currentTarget: { dataset: { lane: 1 } }, changedTouches: [], touches: [{ identifier: 96, clientX: 60, clientY: 700 }] },
      { currentTarget: { dataset: { lane: 1 } }, touches: [{ identifier: 97, clientX: 60, clientY: 700 }] },
      { currentTarget: { dataset: { lane: 1 } }, changedTouches: [{ identifier: 2, clientX: 320, clientY: 700 }], touches: [{ identifier: 2, clientX: 320, clientY: 700 }] }
    ]
    for (const ev of badEvents) {
      env.page.onLanePadTouchStart(ev)
      env.page.onLanePadTouchMove(ev)
      env.page.onLanePadTouchEnd(ev)
      env.page.onLanePadTouchCancel(ev)
    }
    env.page.onPrimaryTouchCancel({ currentTarget: { dataset: {} }, changedTouches: [], touches: [] })
    assert.deepEqual(snapTouchState(), touchStateBefore, 'malformed/empty/missing changedTouches with unregistered IDs must not alter _contactsById, _contactByLane, _laneRawTouchIds, or _laneMultiTouchLocked')
    assert.equal(env.page._contactByLane.get(2), 2, 'Lane 2 contact must remain untouched by malformed/slid >12px events or single cancel')
    assert.equal(env.page._session.records.length, 0)

    // Cross-lane mixed Start: L2 holds id=2, L1 receives changedTouches [id=2, id=3] -> L1 must NOT lock and id=3 works.
    env.page.onLanePadTouchStart({
      currentTarget: { dataset: { lane: 1 } },
      changedTouches: [
        { identifier: 2, clientX: 280, clientY: 700 },
        { identifier: 3, clientX: 60, clientY: 700 }
      ],
      touches: [
        { identifier: 2, clientX: 280, clientY: 700 },
        { identifier: 3, clientX: 60, clientY: 700 }
      ]
    })
    assert.equal(env.page._laneMultiTouchLocked.has(1), false, 'filtered cross-lane Start must NOT lock lane 1')
    assert.equal(env.page._contactByLane.get(1), 3)
    assert.equal(env.page._contactByLane.get(2), 2)

    env.page.onLanePadTouchEnd(makeLaneTouchEvent(1, [{ identifier: 3, clientX: 60, clientY: 700 }], [{ identifier: 2, clientX: 280, clientY: 700 }]))
    env.page.onLanePadTouchEnd(makeLaneTouchEvent(2, [{ identifier: 2, clientX: 280, clientY: 700 }], []))
    assert.equal(env.page._session.records.length, 2)
    assert.equal(env.page._session.records[0].laneNo, 1)
    assert.equal(env.page._session.records[0].sampleMs, 20000)
    assert.equal(env.page._session.records[1].laneNo, 2)
    assert.equal(env.page._session.records[1].sampleMs, 20000)
    env.page.onUnload()
  })

  await t.test('p1_02_same_lane_three_finger_lock', async st => {
    const env = mountDrill(st, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'] })
    env.page.onShow()
    await flush()
    env.page.onChangeSwimmerCount({ currentTarget: { dataset: { delta: -2 } } })
    env.page.onAddLane()
    env.page.onSetPeriod({ currentTarget: { dataset: { value: 60000 } } })
    env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
    env.page.onStartDrill()

    env.advance(15000)
    // A down on L1
    env.page.onLanePadTouchStart(makeLaneTouchEvent(1, [{ identifier: 'A', clientX: 60, clientY: 700 }]))
    assert.equal(env.page._contactByLane.get(1), 'A')
    // B down on L1 cancels A and locks L1
    env.page.onLanePadTouchStart(makeLaneTouchEvent(1, [{ identifier: 'B', clientX: 70, clientY: 700 }]))
    assert.equal(env.page._contactByLane.has(1), false)
    assert.equal(env.page._laneMultiTouchLocked.has(1), true)
    // C down and up while A & B still on screen -> blocked, 0 records
    env.page.onLanePadTouchStart(makeLaneTouchEvent(1, [{ identifier: 'C', clientX: 80, clientY: 700 }]))
    env.page.onLanePadTouchEnd(makeLaneTouchEvent(1, [{ identifier: 'C', clientX: 80, clientY: 700 }], []))
    assert.equal(env.page._session.records.length, 0)
    assert.equal(env.page._laneMultiTouchLocked.has(1), true)

    // Meanwhile L2 works cleanly!
    env.page.onLanePadTouchStart(makeLaneTouchEvent(2, [{ identifier: 'L2', clientX: 280, clientY: 700 }]))
    env.page.onLanePadTouchEnd(makeLaneTouchEvent(2, [{ identifier: 'L2', clientX: 280, clientY: 700 }], []))
    assert.equal(env.page._session.records.length, 1)
    assert.equal(env.page._session.records[0].laneNo, 2)

    // Lift A (B still down -> still locked)
    env.page.onLanePadTouchEnd(makeLaneTouchEvent(1, [{ identifier: 'A', clientX: 60, clientY: 700 }], []))
    assert.equal(env.page._laneMultiTouchLocked.has(1), true)
    // Cancel B -> all L1 fingers off screen -> lock clears
    env.page.onLanePadTouchCancel(makeLaneTouchEvent(1, [{ identifier: 'B', clientX: 70, clientY: 700 }], []))
    assert.equal(env.page._laneMultiTouchLocked.has(1), false)

    // New single finger D on L1 succeeds normally.
    env.advance(1000) // 16000ms
    env.page.onLanePadTouchStart(makeLaneTouchEvent(1, [{ identifier: 'D', clientX: 60, clientY: 700 }]))
    env.page.onLanePadTouchEnd(makeLaneTouchEvent(1, [{ identifier: 'D', clientX: 60, clientY: 700 }], []))
    assert.equal(env.page._session.records.length, 2)
    assert.equal(env.page._session.records[1].laneNo, 1)
    assert.equal(env.page._session.records[1].sampleMs, 16000)
    env.page.onUnload()
  })
})

test('17-C Round 2 (P2-05): manual next set, authRound bump & team-scope finish archive, and real-context mutex', async t => {
  await t.test('p1_03_independent_preserves_l2', async st => {
    // Independent mode: L1 advances set while L2 held contact remains protected and committable.
    const envInd = mountDrill(st, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'] })
    envInd.page.onShow()
    await flush()
    envInd.page.onChangeSwimmerCount({ currentTarget: { dataset: { delta: -3 } } }) // 1
    envInd.page.onAddLane()
    envInd.page.onSetAudioOption({ currentTarget: { dataset: { field: 'setSyncMode', value: 'independent' } } })
    envInd.page.onSetPeriod({ currentTarget: { dataset: { value: 30000 } } })
    envInd.page.onChangeReps({ currentTarget: { dataset: { delta: -9 } } }) // 1 rep
    envInd.page.onAddSet()
    envInd.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
    envInd.page.onSetAudioOption({ currentTarget: { dataset: { field: 'graceMs', value: 5000 } } })
    envInd.page.onStartDrill()

    envInd.advance(20000)
    envInd.page.onLanePadTouchStart(makeLaneTouchEvent(2, [{ identifier: 2, clientX: 280, clientY: 700 }]))
    envInd.page._executeManualNextSet()
    assert.equal(envInd.page._session.state.lanes[0].setIndex, 1)
    assert.equal(envInd.page._session.state.lanes[1].setIndex, 0)
    assert.equal(envInd.page._contactByLane.get(2), 2)
    envInd.advance(100)
    envInd.page.onLanePadTouchEnd(makeLaneTouchEvent(2, [{ identifier: 2, clientX: 280, clientY: 700 }], []))
    assert.equal(envInd.page._session.records.some(r => r.laneNo === 2 && r.setNo === 1 && r.sampleMs === 20000), true)
    envInd.page.onUnload()
  })

  await t.test('p1_02_independent_single_pad_manual_next_set', async st => {
    const env = mountDrill(st, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'] })
    env.page.onShow()
    await flush()
    env.page.onChangeSwimmerCount({ currentTarget: { dataset: { delta: -3 } } }) // 1
    env.page.onAddLane()
    env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'setSyncMode', value: 'independent' } } })
    env.page.onSetPeriod({ currentTarget: { dataset: { value: 30000 } } })
    env.page.onChangeReps({ currentTarget: { dataset: { delta: -9 } } }) // 1 rep
    env.page.onAddSet()
    env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
    env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'graceMs', value: 5000 } } })
    env.page.onSetTouchMode({ currentTarget: { dataset: { mode: 'single_all' } } })
    env.page.onStartDrill()

    // 1. Single-mode contact targeting L1 MUST be released when L1 advances manually (no carryover Set 1 commit).
    env.advance(20000)
    env.page.onPrimaryTouchStart({ touches: [{ identifier: 1, clientX: 150, clientY: 700 }], changedTouches: [{ identifier: 1, clientX: 150, clientY: 700 }] })
    assert.equal(env.page._contact?.target?.laneNo, 1)
    env.page._executeManualNextSet()
    assert.equal(env.page._session.state.lanes[0].setIndex, 1)
    assert.equal(env.page._contact, null, 'single contact targeting advancing lane must be cleared')
    env.page.onPrimaryTouchEnd({ touches: [], changedTouches: [{ identifier: 1, clientX: 150, clientY: 700 }] })
    assert.equal(env.page._session.records.some(r => r.laneNo === 1 && r.setNo === 1 && r.status === 'COMPLETED'), false)

    // 2. Single-mode contact targeting L2 MUST be preserved when L1 advances manually (switch focus to L1? L1 already setIndex=1, add one more test on fresh L2 target? Actually L1 is on Set 2 -> test L2 contact preserved when focus switches to L2? No: L1 is on Set 2 so advance L2 while contact targets L1? Better: press L2 when L2 is the only candidate in Set 1 -> switch focusLaneNo to L1 (wait: L1 is on final set), so verify L2 preserved on L1 advance when we add 3 sets!).
    env.page.onUnload()
  })

  await t.test('p1_02_independent_single_pad_preserves_other_lane', async st => {
    const env = mountDrill(st, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'] })
    env.page.onShow()
    await flush()
    env.page.onChangeSwimmerCount({ currentTarget: { dataset: { delta: -3 } } }) // 1
    env.page.onAddLane()
    env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'setSyncMode', value: 'independent' } } })
    env.page.onSetPeriod({ currentTarget: { dataset: { value: 30000 } } })
    env.page.onChangeReps({ currentTarget: { dataset: { delta: -9 } } }) // 1 rep
    env.page.onAddSet()
    env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
    env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'graceMs', value: 5000 } } })
    env.page.onSetTouchMode({ currentTarget: { dataset: { mode: 'single_all' } } })
    env.page.onStartDrill()

    // Record L1 R1 so pool single-pad default candidate becomes L2 R1, then advance L1 manually.
    env.advance(15000)
    env.page.onPrimaryTouchStart({ touches: [{ identifier: 1, clientX: 150, clientY: 700 }], changedTouches: [{ identifier: 1, clientX: 150, clientY: 700 }] })
    env.page.onPrimaryTouchEnd({ touches: [], changedTouches: [{ identifier: 1, clientX: 150, clientY: 700 }] })
    env.advance(5000) // 20000ms
    env.page.onPrimaryTouchStart({ touches: [{ identifier: 2, clientX: 150, clientY: 700 }], changedTouches: [{ identifier: 2, clientX: 150, clientY: 700 }] })
    assert.equal(env.page._contact?.target?.laneNo, 2)
    env.page._executeManualNextSet() // focusLaneNo is 1
    assert.equal(env.page._session.state.lanes[0].setIndex, 1)
    assert.equal(env.page._session.state.lanes[1].setIndex, 0)
    assert.equal(env.page._contact?.target?.laneNo, 2, 'single contact targeting non-advancing lane 2 must remain held')
    env.page.onPrimaryTouchEnd({ touches: [], changedTouches: [{ identifier: 2, clientX: 150, clientY: 700 }] })
    assert.equal(env.page._session.records.some(r => r.laneNo === 2 && r.setNo === 1 && r.sampleMs === 20000), true)
    env.page.onUnload()
  })

  await t.test('p1_03_sync_no_double_jump', async st => {
    // Synchronized 3-set cross-grace: settle auto-advances Set 0 -> Set 1, manual next set MUST NOT double jump to Set 2.
    const envSync = mountDrill(st, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'] })
    envSync.page.onShow()
    await flush()
    envSync.page.onChangeSwimmerCount({ currentTarget: { dataset: { delta: -3 } } })
    envSync.page.onSetAudioOption({ currentTarget: { dataset: { field: 'setSyncMode', value: 'synchronized' } } })
    envSync.page.onSetPeriod({ currentTarget: { dataset: { value: 20000 } } })
    envSync.page.onChangeReps({ currentTarget: { dataset: { delta: -9 } } }) // 1 rep
    envSync.page.onSetRest({ currentTarget: { dataset: { value: 0 } } })
    envSync.page.onAddSet()
    envSync.page.onAddSet()
    envSync.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
    envSync.page.onSetAudioOption({ currentTarget: { dataset: { field: 'graceMs', value: 5000 } } })
    envSync.page.onStartDrill()

    // Hold Set 0 attempt at 19950ms, then invoke _executeManualNextSet with sample time 20150ms (across set boundary).
    envSync.advance(19950)
    envSync.page.onPrimaryTouchStart({ touches: [{ identifier: 1, clientX: 150, clientY: 700 }], changedTouches: [{ identifier: 1, clientX: 150, clientY: 700 }] })
    assert.equal(envSync.page._session.state.lanes[0].setIndex, 0)
    const origSample = envSync.page._clock.sample
    envSync.page._clock.sample = () => ({ time: 20150, wall: WALL + 20150, mode: 'mono', fault: '' })
    try {
      envSync.page._executeManualNextSet()
    } finally {
      envSync.page._clock.sample = origSample
    }
    assert.equal(envSync.page._session.state.lanes[0].setIndex, 1, 'must land on Set 2 (index 1), never double-jump to index 2')
    envSync.page.onUnload()
  })

  await t.test('p1_04_and_p2_02_auth_round_bump_and_team_scope_finish_archive', async st => {
    const env = mountDrill(st, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1', 't-2'] })
    env.page.onShow()
    await flush()
    env.page.onChangeSwimmerCount({ currentTarget: { dataset: { delta: -3 } } })
    env.page.onSetPeriod({ currentTarget: { dataset: { value: 60000 } } })
    env.page.onChangeReps({ currentTarget: { dataset: { delta: -9 } } }) // 1 rep
    env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
    env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'graceMs', value: 10000 } } })
    env.page.onStartDrill()

    // 1. Same identity & same teams refresh bumps _authRound -> releases contact & rejects late End.
    env.advance(20000)
    const oldRound = env.page._authRound
    env.page.onPrimaryTouchStart({ touches: [{ identifier: 7, clientX: 150, clientY: 700 }], changedTouches: [{ identifier: 7, clientX: 150, clientY: 700 }] })
    const staleContact = env.page._contact
    assert.equal(staleContact.authRound, oldRound)
    env.page._applyAuthorization({
      ...env.page._auth,
      teams: env.page._auth.teams.slice()
    }, { skipAutoVerify: true })
    assert.ok(env.page._authRound > oldRound)
    assert.equal(env.page._contactsById.size, 0)
    env.page._commitTouch(staleContact)
    assert.equal(env.page._session.records.length, 0)

    // 2. Team-scope change releasing final-round past-grace contact triggers FINISHED EXACTLY ONCE & immediate archive().
    let archiveCalls = 0
    let finishCalls = 0
    let finishTokenDelta = 0
    const origArchive = env.page._store.archive.bind(env.page._store)
    const origFinish = env.page._onSessionFinished.bind(env.page)
    env.page._store.archive = (...args) => { archiveCalls++; return origArchive(...args) }
    env.page._onSessionFinished = (...args) => {
      finishCalls++
      const tBefore = env.page._reassignToken
      const out = origFinish(...args)
      finishTokenDelta += env.page._reassignToken - tBefore
      return out
    }
    env.advance(49950) // 69950ms
    env.page.onPrimaryTouchStart({ touches: [{ identifier: 8, clientX: 150, clientY: 700 }], changedTouches: [{ identifier: 8, clientX: 150, clientY: 700 }] })
    env.advance(100) // 70050ms past grace
    assert.equal(env.page._session.state.phase, 'RUNNING')
    const tokenBefore = env.page._reassignToken
    env.page._applyAuthorization({
      ...env.page._auth,
      teams: [{ id: 't-1', name: 'A' }]
    }, { skipAutoVerify: true })
    assert.equal(env.page._session.state.phase, 'FINISHED')
    assert.equal(finishCalls, 1, '_onSessionFinished must execute strictly once')
    assert.equal(finishTokenDelta, 1, '_onSessionFinished itself must increment reassignToken strictly once')
    assert.equal(env.page._reassignToken - tokenBefore, 3, 'total token bumps = _closeModalsSilently + _closeNameModals + single _onSessionFinished (never 4)')
    assert.ok(archiveCalls >= 1, 'team-scope change releasing terminal contact must immediately archive')
    env.page.onUnload()
  })

  await t.test('real_context_mutex_with_history_and_reassign', async st => {
    const env = mountDrill(st, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'] })
    env.page.onShow()
    await flush()
    env.page.onChangeSwimmerCount({ currentTarget: { dataset: { delta: -2 } } }) // 2 swimmers per lane
    env.page.onAddLane()
    env.page.onSetPeriod({ currentTarget: { dataset: { value: 60000 } } })
    env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
    env.page.onStartDrill()

    // Create real historical completed record on L1 slot 1.
    env.advance(25000)
    env.page.onLanePadTouchStart(makeLaneTouchEvent(1, [{ identifier: 1, clientX: 60, clientY: 700 }]))
    env.page.onLanePadTouchEnd(makeLaneTouchEvent(1, [{ identifier: 1, clientX: 60, clientY: 700 }], []))
    assert.equal(env.page._session.records.length, 1)
    assert.equal(env.page.data.dock.canUndo, true)
    assert.equal(env.page.data.dock.canReassign, true)

    // Open reassign FIRST so reassignOpen === true, _reassignRecordId & _reassignContext are genuinely valid!
    env.page.onOpenReassign()
    assert.equal(env.page.data.reassignOpen, true)
    const liveToken = env.page._reassignToken
    assert.ok(env.page._reassignRecordId)
    assert.ok(env.page._reassignContext)

    // Hold L2 contact and try confirmReassign (with real open modal + valid token/dataset), undo, openReassign, skip, and layout switch -> ALL blocked.
    env.advance(500)
    env.page.onLanePadTouchStart(makeLaneTouchEvent(2, [{ identifier: 2, clientX: 280, clientY: 700 }]))
    const before = structuredClone(env.page._session.records)
    env.page.onConfirmReassign({ currentTarget: { dataset: { lane: 1, slot: 2, token: liveToken } } })
    env.page.onUndo()
    env.page.onOpenReassign()
    env.page.onSkipCandidate()
    env.page.onToggleTouchScope()
    env.page.onSetTouchMode({ currentTarget: { dataset: { mode: 'single_all' } } })
    assert.deepEqual(env.page._session.records, before)
    assert.equal(env.page.data.reassignOpen, true, 'reassign modal must remain open & uncommitted while blocked')
    assert.equal(env.page.data.dock.mode, 'per_lane')

    // Release L2 -> confirmReassign and undo both work normally.
    env.page.onLanePadTouchEnd(makeLaneTouchEvent(2, [{ identifier: 2, clientX: 280, clientY: 700 }], []))
    assert.equal(env.page._session.records.length, 2)
    env.page.onConfirmReassign({ currentTarget: { dataset: { lane: 1, slot: 2, token: liveToken } } })
    assert.equal(env.page.data.reassignOpen, false)
    env.page.onUndo()
    assert.ok(env.page._session.records.some(r => r.status === 'REVOKED'))
    env.page.onUnload()
  })
})

test('17-C Round 3 (P2-06): real 5-state mixed focus lane & 4-lane 3+1 mixed laneCards equivalence via inline <wxs>', () => {
  const drillFmt = loadInlineDrillFmt()

  // 1. Real 5-state mixed focus lane (4 lanes total => useClockDerived === true):
  //    S1: WAITING_DEPARTURE, S2: SWIMMING (with reliable pace ETA), S3: chasing (isOverdue && !isNetOverdue),
  //    S4: isNetOverdue (non-carryover), S5: carryover + isNetOverdue.
  let cfg = Config.createDefaultConfig()
  cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 5, staggerMs: 2000 })
  cfg = Config.addLane(cfg, 1)
  cfg = Config.addLane(cfg, 1)
  cfg = Config.addLane(cfg, 1)
  cfg = Config.updateSet(cfg, 0, { periodMs: 30000, repetitions: 1, restMs: 0 })
  cfg = Config.addSet(cfg, 0)
  cfg = Config.updateSet(cfg, 1, { periodMs: 5000, repetitions: 5, restMs: 0 })
  cfg.countdownSec = 0
  cfg.graceMs = 20000
  const s = Engine.createDrillSession({ id: '17c-r3-5state', owner: OWNER, config: cfg, wallNow: WALL })
  Engine.advanceClock(s, { time: 0, wall: WALL })
  // Set 1 finishes for S1..S4 (S5 left unrecorded to carry over into Set 2 at 38000; S5 grace expires at 58000).
  const recAt = (t, slotNo) => {
    Engine.advanceClock(s, { time: t, wall: WALL + t })
    const r = Engine.recordTouch(s, { time: t, wall: WALL + t }, { nowMs: t, wallNow: WALL + t, laneNo: 1, slotNo })
    assert.equal(r.ok, true, `touch t=${t} slot=${slotNo} failed: ${r.reason}`)
  }
  recAt(20000, 1); recAt(22000, 2); recAt(24000, 3); recAt(26000, 4)
  // Set 2 starts at 38000 (period 5000, stagger 2000). Inspect at 57000 (< 58000 S5 grace expiry).
  // S1 finishes R1..R4 -> R5 starts 58000 (WAITING_DEPARTURE at 57000).
  recAt(41000, 1)
  // S2 finishes R1/R2/R3 (4000ms each = 3 in-set samples!) -> R4 starts 55000, ETA=59000 (SWIMMING + 预计还有 2s at 57000).
  recAt(44000, 2)
  recAt(45000, 3)
  recAt(46000, 1)
  recAt(49000, 2)
  recAt(51000, 1)
  // S3 finishes R2 LATE at 54000 (R3 effectiveStart=54000, deadline=57000 -> chasing at 57000).
  recAt(54000, 2)
  recAt(54000, 3)
  recAt(56000, 1)
  Engine.advanceClock(s, { time: 57000, wall: WALL + 57000 })

  const vmMix = buildDrillViewModel({ session: s, config: cfg, auth: { status: 'allowed' }, activeMs: 57000, maySeeName: () => false, padLayout: 'per_lane' })
  const fl = vmMix.focusLane
  assert.equal(fl.useClockDerived, true)
  assert.equal(fl.clockMs, 57000)

  const bySlot = new Map(fl.rows.map(r => [r.slotNo, r]))
  const unpackCarrySetNo = (row, baseT) => parseInt(((row.t || baseT || '').split('|')[5]), 10) || 0
  const refFormatDurationMs = ms => {
    const safe = Number.isFinite(ms) ? Math.trunc(ms) : 0
    const neg = safe < 0
    const abs = Math.abs(safe)
    const centis = Math.floor(abs / 10)
    const totalSec = Math.floor(centis / 100)
    const hours = Math.floor(totalSec / 3600)
    const minutes = Math.floor(totalSec / 60) % 60
    const seconds = totalSec % 60
    const cs = String(centis % 100).padStart(2, '0')
    const body = hours > 0
      ? `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
      : `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
    return (neg ? '-' : '') + body + '.' + cs
  }

  assert.equal(drillFmt.rowStatus(bySlot.get(1), true, fl.clockMs, fl.baseT), 'WAITING_DEPARTURE')
  assert.equal(drillFmt.rowStatus(bySlot.get(2), true, fl.clockMs, fl.baseT), 'SWIMMING')
  assert.match(drillFmt.etaHintText(bySlot.get(2), true, fl.clockMs, fl.baseT), /^预计还有 2s$/)
  assert.equal(drillFmt.isChasing(bySlot.get(3), true, fl.clockMs, fl.baseT), true)
  assert.equal(drillFmt.isNetOverdue(bySlot.get(3), true, fl.clockMs, fl.baseT), false)
  assert.equal(drillFmt.isNetOverdue(bySlot.get(4), true, fl.clockMs, fl.baseT), true)
  assert.equal(unpackCarrySetNo(bySlot.get(4), fl.baseT), 0)
  assert.equal(unpackCarrySetNo(bySlot.get(5), fl.baseT), 1)
  assert.equal(drillFmt.statusText(bySlot.get(5), true, fl.clockMs, fl.baseT).startsWith('第1组 · '), true)
  assert.equal(drillFmt.isNetOverdue(bySlot.get(5), true, fl.clockMs, fl.baseT), true)

  // Verify EVERY row's compiled WXS output matches independent reference evaluation from drill-records.
  const rawEval = Records.evaluateLaneSwimmers(s.state.lanes[0], cfg, s.records, 57000, { openAttempts: s.state.openAttempts, paceIndex: Records.getSessionPaceIndex(s), sessionId: s.state.id })
  for (const raw of rawEval.rows) {
    const r = bySlot.get(raw.slotNo)
    const expectedRound = raw.status === 'SET_DONE' ? '完成' : ('R' + raw.openRound)
    assert.equal(drillFmt.roundText(r, true, fl.baseT), expectedRound)
    assert.equal(drillFmt.rowStatus(r, true, fl.clockMs, fl.baseT), raw.status)
    assert.equal(drillFmt.isOverdue(r, true, fl.clockMs, fl.baseT), raw.isOverdue)
    assert.equal(drillFmt.isNetOverdue(r, true, fl.clockMs, fl.baseT), raw.isNetOverdue)
    assert.equal(drillFmt.isChasing(r, true, fl.clockMs, fl.baseT), raw.isOverdue && !raw.isNetOverdue)
    assert.equal(drillFmt.isRowSwimming(r, true, fl.clockMs, fl.baseT), raw.status === 'SWIMMING' || (raw.isOverdue && !raw.isNetOverdue))
    const expectedLive = raw.liveNetMs !== null ? refFormatDurationMs(raw.liveNetMs) : '--:--.--'
    assert.equal(expectedLive, raw.liveNetMs !== null ? formatDurationMs(raw.liveNetMs, true) : '--:--.--')
    assert.equal(drillFmt.liveNetText(r, true, fl.clockMs, fl.baseT), expectedLive)
    if (raw.isNetOverdue) {
      const expectedPrefix = raw.isCarryover ? `第${raw.setNo}组 · ` : ''
      assert.equal(drillFmt.statusText(r, true, fl.clockMs, fl.baseT), expectedPrefix + '超时 +' + formatLiveOvertimeMs(raw.netOvertimeMs))
    }
  }

  // P2-06 explicit boundary checks: 60000ms, cross-hour (>= 3600000ms), liveNetMs === periodMs, and SET_DONE roundText.
  // 1) liveNetMs === 60000 via baseT inheritance
  const b60 = { t: '', isOverdue: false, isDefaultCandidate: false, candMode: 0 }
  const base60 = '1|10000|100000|90000||0|0'
  assert.equal(drillFmt.liveNetText(b60, true, 70000, base60), '01:00.00')
  assert.equal(drillFmt.liveNetText(b60, true, 70000, base60), refFormatDurationMs(60000))
  assert.equal(drillFmt.liveNetText(b60, true, 70000, base60), formatDurationMs(60000, true))
  assert.equal(drillFmt.roundText(b60, true, base60), 'R1')
  // 2) Cross-hour boundaries: 3600000ms and 3661230ms
  const bHour = { t: '1|0|4000000|4000000||0|0', isOverdue: false, isDefaultCandidate: false, candMode: 0 }
  assert.equal(drillFmt.liveNetText(bHour, true, 3600000, ''), '1:00:00.00')
  assert.equal(drillFmt.liveNetText(bHour, true, 3600000, ''), refFormatDurationMs(3600000))
  assert.equal(drillFmt.liveNetText(bHour, true, 3600000, ''), formatDurationMs(3600000, true))
  assert.equal(drillFmt.liveNetText(bHour, true, 3661230, ''), '1:01:01.23')
  assert.equal(drillFmt.liveNetText(bHour, true, 3661230, ''), refFormatDurationMs(3661230))
  assert.equal(drillFmt.liveNetText(bHour, true, 3661230, ''), formatDurationMs(3661230, true))
  // 3) Exact liveNetMs === periodMs boundary while overdue (chasing): never red, never "超时 +..."
  const bEq = { t: '3|62840|90000|30000||0|0', isOverdue: true, isDefaultCandidate: false, candMode: 0 }
  assert.equal(drillFmt.isNetOverdue(bEq, true, 92840, ''), false)
  assert.equal(drillFmt.isChasing(bEq, true, 92840, ''), true)
  assert.equal(drillFmt.isRowSwimming(bEq, true, 92840, ''), true)
  assert.equal(drillFmt.liveNetText(bEq, true, 92840, ''), '00:30.00')
  assert.equal(drillFmt.liveNetText(bEq, true, 92840, ''), refFormatDurationMs(30000))
  assert.equal(drillFmt.statusText(bEq, true, 92840, ''), '追表中')
  assert.equal(drillFmt.statusText(bEq, true, 92840, '').includes('超时 +'), false)
  // SET_DONE roundText check via single-anchor baseT
  const bDone = { t: '', isOverdue: false, isDefaultCandidate: false, candMode: 0 }
  assert.equal(drillFmt.roundText(bDone, true, '|||30000|||1'), '完成')
  assert.equal(drillFmt.rowStatus(bDone, true, 50000, '|||30000|||1'), 'SET_DONE')

  // P2-08 / P2-08a / P2-08b: safe integer encoding rejects NaN / Infinity / negative / undefined / delimiter-injected strings,
  // enforces strict === true booleans (rejecting 'false'), and enforces openRound >= 1 (never R0).
  const badMetaCases = [
    packRowMeta({ openRound: NaN, effectiveStartMs: Infinity, deadlineMs: -1, periodMs: 0, etaMs: undefined, setNo: '|;^', isCarryover: true }, true, false),
    packRowMeta({ openRound: '|;^', effectiveStartMs: 1.5, deadlineMs: '60000', periodMs: -5, etaMs: NaN, setNo: -2, isCarryover: true }, true, false),
    packRowMeta({ openRound: 2, effectiveStartMs: 30000, deadlineMs: 60000, periodMs: 30000, etaMs: 45000, setNo: 1, isCarryover: false }, false, true),
    packRowMeta({ openRound: 2, effectiveStartMs: 30000, deadlineMs: 60000, periodMs: 30000, etaMs: 45000, setNo: 1, isCarryover: true }, true, false),
    packRowMeta({ openRound: 0, effectiveStartMs: 0, deadlineMs: 30000, periodMs: 30000, etaMs: 25000, setNo: 1, isCarryover: 'false' }, 'false', 'false')
  ]
  assert.equal(badMetaCases[0], '||||||0')
  assert.equal(badMetaCases[1], '||||||0')
  assert.equal(badMetaCases[2], '|||30000|||1')
  assert.equal(badMetaCases[3], '2|30000|60000|30000|45000|1|0')
  assert.equal(badMetaCases[4], '|0|30000|30000|||0')
  assert.equal(drillFmt.roundText({ t: badMetaCases[4], isOverdue: false, isDefaultCandidate: false, candMode: 0 }, true, ''), '')
  assert.notEqual(drillFmt.roundText({ t: badMetaCases[4], isOverdue: false, isDefaultCandidate: false, candMode: 0 }, true, ''), 'R0')
  for (const encoded of badMetaCases) {
    assert.match(encoded, /^\d*\|\d*\|\d*\|\d*\|\d*\|\d*\|[01]$/)
    assert.equal(encoded.split('|').length, 7)
    assert.doesNotMatch(encoded, /NaN|undefined|;|\^/)
    const item = { t: encoded, isOverdue: false, isDefaultCandidate: false, candMode: 0 }
    for (const out of [
      drillFmt.roundText(item, true, ''),
      drillFmt.rowStatus(item, true, 50000, ''),
      drillFmt.liveNetText(item, true, 50000, ''),
      drillFmt.etaHintText(item, true, 50000, ''),
      drillFmt.statusText(item, true, 50000, '')
    ]) {
      assert.doesNotMatch(String(out), /NaN|undefined/)
      assert.notEqual(out, 'R0')
    }
  }
  // End-to-end buildDrillViewModel sanitization on malformed session runtime fields (3 swimmers => useClockDerived === true).
  let cfgBad = Config.createDefaultConfig()
  cfgBad = Config.updateLaneSettings(cfgBad, 1, { swimmerCount: 3, staggerMs: 0 })
  cfgBad = Config.updateSet(cfgBad, 0, { periodMs: 30000, repetitions: 2, restMs: 0 })
  cfgBad.countdownSec = 0
  cfgBad.graceMs = 10000
  const sBad = Engine.createDrillSession({ id: '17c-p208-bad', owner: OWNER, config: cfgBad, wallNow: WALL })
  Engine.advanceClock(sBad, { time: 1000, wall: WALL + 1000 })
  const badClone = structuredClone(sBad)
  badClone.state.lanes[0].nextRoundBySlot[0] = NaN
  badClone.state.lanes[0].nextRoundBySlot[1] = '|;^'
  badClone.state.lanes[0].nextRoundBySlot[2] = 0
  badClone.state.lanes[0].setAnchorMs = Infinity
  const vmBad = buildDrillViewModel({ session: badClone, config: cfgBad, auth: { status: 'allowed' }, activeMs: 1000, maySeeName: () => false })
  assert.equal(vmBad.focusLane.useClockDerived, true)
  assert.equal(vmBad.focusLane.rows.length, 3)
  assert.ok(typeof vmBad.focusLane.baseT === 'string' && vmBad.focusLane.baseT.length > 0)
  const checkPackedStrict = str => {
    assert.ok(typeof str === 'string' && str.length > 0, 'resolved packed string must be non-empty')
    assert.match(str, /^\d*\|\d*\|\d*\|\d*\|\d*\|\d*\|[01]$/)
    assert.equal(str.split('|').length, 7)
    assert.doesNotMatch(str, /NaN|undefined|;|\^/)
  }
  checkPackedStrict(vmBad.focusLane.baseT)
  for (const r of vmBad.focusLane.rows) {
    assert.equal(typeof r.t, 'string')
    assert.doesNotMatch(r.t, /NaN|undefined|;|\^/)
    const resolved = r.t || vmBad.focusLane.baseT
    checkPackedStrict(resolved)
    assert.notEqual(drillFmt.roundText(r, true, vmBad.focusLane.baseT), 'R0')
  }

  // 2. 4-lane 3+1 mixed laneCards + laneStrip equivalence (3 lanes swimming + 1 lane RESTING).
  let cfg4 = Config.createDefaultConfig()
  cfg4.setSyncMode = 'independent'
  cfg4 = Config.updateLaneSettings(cfg4, 1, { swimmerCount: 1, staggerMs: 0 })
  cfg4 = Config.addLane(cfg4, 1)
  cfg4 = Config.addLane(cfg4, 1)
  cfg4 = Config.addLane(cfg4, 1)
  cfg4 = Config.updateSet(cfg4, 0, { periodMs: 30000, repetitions: 1, restMs: 30000 })
  cfg4 = Config.addSet(cfg4, 0)
  cfg4 = Config.updateSet(cfg4, 1, { periodMs: 30000, repetitions: 1, restMs: 0 })
  cfg4 = Config.setLaneOverride(cfg4, 0, 4, { periodMs: 15000 })
  cfg4.countdownSec = 0
  cfg4.graceMs = 10000
  const s4 = Engine.createDrillSession({ id: '17c-r3-3plus1', owner: OWNER, config: cfg4, wallNow: WALL })
  Engine.advanceClock(s4, { time: 20000, wall: WALL + 20000 })
  assert.equal(s4.state.lanes[0].lanePhase, 'ACTIVE')
  assert.equal(s4.state.lanes[1].lanePhase, 'ACTIVE')
  assert.equal(s4.state.lanes[2].lanePhase, 'ACTIVE')
  assert.equal(s4.state.lanes[3].lanePhase, 'RESTING')

  const vm4 = buildDrillViewModel({ session: s4, config: cfg4, auth: { status: 'allowed' }, activeMs: 20000, maySeeName: () => false, padLayout: 'per_lane' })
  assert.equal(vm4.laneStrip.bulkHasSwimming, null, '3+1 mixed swimming must NOT hoist bulkHasSwimming')
  const derivedCards = vm4.laneCards.map(c => {
    const hasSwim = c.hasSwimming === true || (c.hasSwimming === null && vm4.laneStrip.bulkHasSwimming === true)
    return {
      laneNo: c.laneNo,
      hasSwim,
      roundText: c.roundText || vm4.laneStrip.sharedRoundText,
      statusText: c.statusText || (c.overdueCount > 0 ? ('超时 ' + c.overdueCount + '人') : (hasSwim ? '游进中' : '待出发'))
    }
  })
  assert.deepEqual(derivedCards, [
    { laneNo: 1, hasSwim: true, roundText: 'G1 · R1/1', statusText: '游进中' },
    { laneNo: 2, hasSwim: true, roundText: 'G1 · R1/1', statusText: '游进中' },
    { laneNo: 3, hasSwim: true, roundText: 'G1 · R1/1', statusText: '游进中' },
    { laneNo: 4, hasSwim: false, roundText: 'G1 · R1/1', statusText: '休整中 · 超时1人' }
  ])
})

test('17-C: WXML/WXSS template contracts, placeholder non-interactivity, and style red lines', () => {
  const wxml = fs.readFileSync(path.join(__dirname, '../../miniprogram/training-assistant/pages/drill/drill.wxml'), 'utf8')
  const wxss = fs.readFileSync(path.join(__dirname, '../../miniprogram/training-assistant/pages/drill/drill.wxss'), 'utf8')

  assert.match(wxml, /onSetTouchMode/)
  assert.match(wxml, /按道独立触壁/)
  assert.match(wxml, /全池智能跟拍/)
  assert.match(wxml, /锁定焦点道/)
  assert.match(wxml, /wx:if="\{\{idleConfig\.laneCount >= 2\}\}"/)
  assert.match(wxml, /dock\.lanePads/)
  assert.match(wxml, /data-lane="\{\{item\.laneNo\}\}"/)
  assert.match(wxml, /catchtouchstart="onLanePadTouchStart"/)
  assert.match(wxml, /catchtouchmove="onLanePadTouchMove"/)
  assert.match(wxml, /catchtouchend="onLanePadTouchEnd"/)
  assert.match(wxml, /catchtouchcancel="onLanePadTouchCancel"/)

  const placeholderMatch = wxml.match(/<view[^>]*drill-lane-pad-placeholder[^>]*>[\s\S]*?<\/view>/)
  assert.ok(placeholderMatch, '3-lane placeholder view must exist')
  assert.equal(/touch|bindtap|catchtap|data-lane/i.test(placeholderMatch[0]), false, 'placeholder must have zero touch/tap bindings')

  assert.match(wxss, /\.drill-lane-pad-grid\s*\{[^}]*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/)
  assert.match(wxml, /drill-scroll-running/)
  assert.match(wxss, /\.drill-scroll-running\s*\{[^}]*min-height:\s*84px/)
  assert.match(wxss, /@media\s*\(max-height:\s*680px\)/)
  assert.match(wxss, /@media\s*\(max-height:\s*600px\)/)
  assert.match(wxss, /@media\s*\(max-height:\s*600px\)[\s\S]*\.drill-page\.drill-compact\s+\.drill-scroll-running\s*\{[^}]*min-height:\s*76px/)
  assert.match(wxss, /@media\s*\(max-height:\s*600px\)[\s\S]*\.drill-page\.drill-compact\s+\.drill-lane-pad-compact[\s\S]*min-height:\s*44px/)
  assert.match(wxss, /@media\s*\(max-height:\s*600px\)[\s\S]*\.drill-page\.drill-compact\s+\.drill-clock-main\s*\{[^}]*font-size:\s*60rpx/)
  loadInlineDrillFmt()
  for (const oldHex of [/#0e7490/i, /#0c4a6e/i, /#edf7fb/i, /#e1f4fb/i, /#ecfeff/i, /#22d3ee/i, /#0f766e/i]) {
    assert.doesNotMatch(wxss, oldHex)
    assert.doesNotMatch(wxml, oldHex)
  }
  assert.doesNotMatch(wxss, /monospace/i)
  assert.ok(wxss.indexOf('.drill-live-net.drill-status-red') > wxss.indexOf('.drill-row-swimming .drill-live-net'))
  const switches = wxml.match(/<switch\b[^>]*>/g) || []
  assert.equal(switches.length, 3)
  for (const tag of switches) assert.match(tag, /color="#1769BF"/)
})

function assertLanesCleared(data) {
  assert.equal(data.laneStrip.s, '')
  assert.equal(data.laneStrip.p, '')
  assert.equal('sharedCand' in data.laneStrip, false)
  assert.equal('sharedPeriod' in data.laneStrip, false)
  assert.deepEqual(data.laneCards, [])
  assert.equal(data.dock.ps, '')
  assert.deepEqual(data.dock.lanePads, [])
  assert.equal(data.focusLane.lastNets, '')
}

test('17-C Round 7: full k=0..10 scan (<1024B both windows), 4-lane packed privacy redaction, P2-1 WXS strict int, and P2-2 carryover bounds', async t => {
  await t.test('p1_03e_full_k_0_to_10_dual_window_scan', () => {
    let cfg = Config.createDefaultConfig()
    cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 10, staggerMs: 0 })
    cfg = Config.addLane(cfg, 1)
    cfg = Config.updateLaneSettings(cfg, 2, { swimmerCount: 1, staggerMs: 0 })
    cfg = Config.addLane(cfg, 2)
    cfg = Config.addLane(cfg, 3)
    cfg = Config.updateSet(cfg, 0, { periodMs: 30000, repetitions: 1, restMs: 0 })
    cfg = Config.addSet(cfg, 0)
    cfg = Config.updateSet(cfg, 1, { periodMs: 30000, repetitions: 2, restMs: 0 })
    cfg.countdownSec = 0
    cfg.graceMs = 10000

    for (const touchTime of [20000, 25000]) {
      for (let k = 0; k <= 10; k++) {
        const patterns = []
        if (k === 0) patterns.push([])
        else if (k === 10) patterns.push([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
        else {
          patterns.push(Array.from({ length: k }, (_, i) => i + 1))
          if (k <= 9) patterns.push(Array.from({ length: k }, (_, i) => i + 2))
          patterns.push(Array.from({ length: k }, (_, i) => 11 - k + i))
          if (k === 5) {
            patterns.push([1, 3, 5, 7, 9])
            patterns.push([2, 4, 6, 8, 10])
          }
        }
        for (const slots of patterns) {
          for (const [t1, t2, flash2] of [[29970, 30020, false], [29970, 30020, true], [39970, 40020, false]]) {
            const s = Engine.createDrillSession({ id: '17c-r7-scan', owner: OWNER, config: cfg, wallNow: WALL })
            if (slots.length) {
              Engine.advanceClock(s, { time: touchTime, wall: WALL + touchTime })
              for (const slotNo of slots) {
                assert.equal(Engine.recordTouch(s, { time: touchTime, wall: WALL + touchTime, mode: 'mono', fault: '' }, { nowMs: touchTime, wallNow: WALL + touchTime, laneNo: 1, slotNo }).ok, true)
              }
            }
            Engine.advanceClock(s, { time: t1, wall: WALL + t1 })
            const vm1 = buildDrillViewModel({ session: s, config: cfg, auth: { status: 'allowed' }, activeMs: t1, maySeeName: () => false, padLayout: 'per_lane', flashActive: false })
            Engine.advanceClock(s, { time: t2, wall: WALL + t2 })
            const vm2 = buildDrillViewModel({ session: s, config: cfg, auth: { status: 'allowed' }, activeMs: t2, maySeeName: () => false, padLayout: 'per_lane', flashActive: flash2 })
            const patch = diffViewModel(vm1, vm2)
            const patchCount = Object.keys(patch).length
            const bytes = Buffer.byteLength(JSON.stringify(patch), 'utf8')
            assert.ok(patchCount > 0 && bytes > 0 && bytes < 1024, `scan failed tt=${touchTime} k=${k} slots=[${slots}] ${t1}->${t2} flash=${flash2}: count=${patchCount} bytes=${bytes}B`)
          }
        }
      }
    }
  })

  await t.test('packed_4lane_privacy_redaction_and_lifecycle_scrub', async st => {
    const drillFmt = loadInlineDrillFmt()
    const roster = [
      { _id: 'sw-p4-1', name: '绝密四道甲', teamId: 't-1', status: 'active' }
    ]
    const env = mountDrill(st, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'], roster })
    assertLanesCleared(env.page.data)
    env.page.onShow()
    await flush()
    assertLanesCleared(env.page.data)
    env.page.onChangeSwimmerCount({ currentTarget: { dataset: { delta: 6 } } }) // L1: 10
    await env.page.onOpenRoster({ currentTarget: { dataset: { slot: 1 } } })
    await env.page.onChooseSwimmerForSlot({ currentTarget: { dataset: { id: 'sw-p4-1' } } })
    env.page.onAddLane()
    env.page.onSelectConfigLane({ currentTarget: { dataset: { lane: 2 } } })
    env.page.onChangeSwimmerCount({ currentTarget: { dataset: { delta: -9 } } }) // L2: 1
    env.page.onAddLane()
    env.page.onAddLane()
    env.page.onSelectConfigLane({ currentTarget: { dataset: { lane: 1 } } })
    env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
    env.page.onStartDrill()
    env.advance(5000)

    assert.equal(env.page.data.dock.mode, 'per_lane')
    assert.ok(env.page.data.dock.ps.length > 0)
    assert.ok(env.page.data.laneStrip.p)
    const active = { session: env.page._session, auth: { status: 'allowed' }, padLayout: 'per_lane', activeMs: 5000 }
    assertLanesCleared(buildDrillViewModel({ ...active, modeBlocked: true }))
    assertLanesCleared(buildDrillViewModel({ ...active, auth: { status: 'unknown' } }))
    const finished = structuredClone(active.session)
    finished.state.phase = 'FINISHED'
    assertLanesCleared(buildDrillViewModel({ ...active, session: finished }))
    assert.equal(env.page.data.dock.ps.includes('绝密四道甲'), false, 'dock.ps must never store athlete names')
    assert.equal(drillFmt.padCandText(env.page.data.dock.lanePads[0], env.page.data.laneCards[0], env.page.data.laneStrip, env.page.data.dock.ps, 0, env.page.data.dock.lanePads.length), '绝密四道甲 · R1')

    // Revoke verified athlete -> WXS pad text immediately redacts to 1号 · R1.
    env.page._verifiedAthletes.delete('sw-p4-1')
    env.page._publish()
    assert.equal(drillFmt.padCandText(env.page.data.dock.lanePads[0], env.page.data.laneCards[0], env.page.data.laneStrip, env.page.data.dock.ps, 0, env.page.data.dock.lanePads.length), '1号 · R1')
    assert.equal(JSON.stringify(env.page.data).includes('绝密四道甲'), false)

    // Re-verify, then onHide scrubs laneStrip.s, laneStrip.sharedCand, and dock.ps.
    env.page._verifiedAthletes.set('sw-p4-1', { teamId: 't-1', name: '绝密四道甲', authRound: env.page._authRound })
    env.page._publish()
    env.page.onHide()
    assertLanesCleared(env.page.data)
    assert.equal(JSON.stringify(env.page.data).includes('绝密四道甲'), false)

    // Show, resume, then denied scrubs laneStrip.s, laneStrip.sharedCand, and dock.ps.
    env.page.onShow()
    await flush()
    env.page.onResume()
    env.page._applyAuthorization({ status: 'denied' })
    assertLanesCleared(env.page.data)
    env.page.onUnload()
    assertLanesCleared(env.page.data)
  })

  await t.test('packed last scores keep row order and are scrubbed on identity change', async st => {
    const fmt = loadInlineDrillFmt()
    const env = mountDrill(st, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'] })
    env.page.onShow()
    await flush()
    env.page.onSetStagger({ currentTarget: { dataset: { value: 0 } } })
    env.page.onAddLane()
    env.page.onAddLane()
    env.page.onSelectConfigLane({ currentTarget: { dataset: { lane: 1 } } })
    env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
    env.page.onStartDrill()
    for (const [slotNo, time] of [[3, 20100], [1, 22400]]) {
      env.advance(time - env.page._session.state.activeMs)
      assert.equal(Engine.recordTouch(env.page._session, { time, wall: WALL + time, mode: 'mono', fault: '' },
        { nowMs: time, wallNow: WALL + time, laneNo: 1, slotNo }).ok, true)
    }
    env.advance(50)
    const fl = env.page.data.focusLane
    assert.ok(fl.lastNets)
    assert.deepEqual(fl.rows.map((r, i) => fmt.laneLastNetText(r, fl.lastNets, i, fl.rows.length)),
      ['00:22.40', '—', '00:20.10', '—'])
    assert.equal(fmt.laneLastNetText(fl.rows[0], '00:22.40|', 0, fl.rows.length), '—')
    // P2-05: 4-segment string with truncated tail ('00:2') must NOT leak partial score.
    assert.deepEqual(
      [0, 1, 2, 3].map(i => fmt.laneLastNetText({ lastNetText: '' }, '00:22.40|||00:2', i, 4)),
      ['00:22.40', '—', '—', '—']
    )
    // Malformed duration formats all fall back safely to '—'.
    for (const badDur of [
      '00:22.4', '00:60.00', '60:00.00', '0:22.40', '00:22.4x',
      '00:22.40 ', ' 00:22.40', '-00:22.40', '0:00:22.40', '01:00:22.40', '00:22'
    ]) {
      assert.equal(fmt.laneLastNetText({ lastNetText: '' }, `${badDur}|||`, 0, 4), '—', `must reject ${JSON.stringify(badDur)}`)
    }
    // Valid MM:SS.cc and cross-hour H:MM:SS.cc formats pass through verbatim.
    for (const okDur of ['59:59.99', '1:00:00.00', '1:01:01.23', '12:34:56.78']) {
      assert.equal(fmt.laneLastNetText({ lastNetText: '' }, `${okDur}|||`, 0, 4), okDur, `must accept ${okDur}`)
    }
    // P2-06: Positive period bounds [5000, 3600000] & exact parity with send-off.formatPeriodShort.
    const fbCard = { periodText: '00:30' }
    for (const ms of [5000, 5001, 30000, 45500, 50500, 55500, 60000, 60500, 3599999, 3600000]) {
      const expected = formatPeriodShort(ms)
      assert.equal(fmt.formatPeriodShortMs(ms), expected, `formatPeriodShortMs(${ms})`)
      assert.equal(fmt.lanePeriodText(fbCard, { p: String(ms) }, 0, 4), expected, `lanePeriodText(${ms})`)
    }
    for (const okStr of ['00:05', '00:05.000', '00:45.500', '01:00.500', '59:59.999', '60:00', '60:00.000']) {
      assert.equal(fmt.isValidPeriodText(okStr), true, `isValidPeriodText(${okStr}) must pass`)
      assert.equal(fmt.lanePeriodText(fbCard, { p: okStr }, 0, 4), okStr, `lanePeriodText(${okStr})`)
    }
    assert.deepEqual(
      [0, 1, 2, 3].map(i => fmt.lanePeriodText(fbCard, { p: '45500|50500|55500|60500' }, i, 4)),
      ['00:45.500', '00:50.500', '00:55.500', '01:00.500']
    )
    assert.deepEqual(
      [0, 1, 2, 3].map(i => fmt.lanePeriodText(fbCard, { p: '5000|45500|3599999|3600000' }, i, 4)),
      ['00:05', '00:45.500', '59:59.999', '60:00']
    )
    for (const badStr of [
      '00:04.999', '00:04', '00:00', '00:00.000', '60:00.001', '60:01', '100:00',
      '99:59', '00:60', '00:30.25', '00:4', ' 00:05', '00:05 '
    ]) {
      assert.equal(fmt.isValidPeriodText(badStr), false, `isValidPeriodText(${JSON.stringify(badStr)}) must reject`)
    }
    for (const badMs of [0, 4999, 3600001, 6000000, 5000.5, -5000, NaN, Infinity]) {
      assert.equal(fmt.formatPeriodShortMs(badMs), '', `formatPeriodShortMs(${String(badMs)}) must reject`)
    }
    // laneStrip.p truncated, out-of-range, or malformed strings fall back entirely to card.periodText (including lane 0).
    for (const badP of [
      '45s|30s', '45s||30s|30s', '00:45|00:30', '00:45||00:30|00:30',
      '00:45|00:45|00:30|00:3', '00:45|00:45|00:60|00:30',
      '00:45|00:45|00:30.25|00:30', '00:4', '00:00', '00:00.000',
      '00:04.999', '00:04', '60:00.001', '60:01', '100:00', '99:59', '00:60',
      '4999', '3600001', '6000000', '45500x', '045500', '45500|50500',
      '45500|50500|55500|4999', '45500|50500|55500|3600001', '45500|50500|55500|6000000',
      '45500|50500|055500|60500', '45500|50500|55500x|60500', '45500|00:50.500|55500|60500',
      '00:45|00:45|00:30|00:04.999', '00:45|00:45|00:30|60:00.001',
      '00:45|00:45|00:30|60:01', '00:45|00:45|00:30|100:00'
    ]) {
      for (let i = 0; i < 4; i++) {
        assert.equal(fmt.lanePeriodText(fbCard, { p: badP }, i, 4), '00:30', `laneStrip.p=${badP} idx=${i}`)
      }
    }
    // Tampered laneStrip.p / laneStrip.s must not leak bad periods or rounds into header/focus WXS helpers.
    const emptyCard = { periodText: '', roundText: '' }
    const badCards = [emptyCard, emptyCard, emptyCard, emptyCard]
    assert.equal(fmt.clockPeriodLabel({ periodLabel: '' }, { laneNo: 1 }, badCards, { p: '45500|50500|55500|3600001' }), '')
    assert.equal(fmt.clockPeriodLabel({ periodLabel: '' }, { laneNo: 1 }, badCards, { p: '45500|50500|55500|4999' }), '')
    assert.equal(fmt.focusSpecText({ laneNo: 1, specText: '50m |错峰0s' }, badCards, { p: '45500|50500|55500|3600001', s: 'G2 · R1/2;15519;5,0,0,0' }), '50m 错峰0s')
    assert.equal(fmt.clockRoundLabel({ roundLabel: '' }, { laneNo: 1 }, badCards, { s: 'G2 · R1/;15519;5,0,0,0' }), '')
    env.page._applyAuthorization({ status: 'unknown', changed: true })
    assertLanesCleared(env.page.data)
  })

  await t.test('p2_1_wxs_strict_int_and_segment_bounds', () => {
    const drillFmt = loadInlineDrillFmt()
    const badTokens = ['2x', '1.5', '02', ' 2', '+2', '1e2', '-1', '9007199254740992']
    for (const tok of badTokens) {
      const item = { t: `${tok}|0|30000|30000|20000|${tok}|0`, isOverdue: false, isDefaultCandidate: false, candMode: 0 }
      assert.equal(drillFmt.roundText(item, true, ''), '', `token ${JSON.stringify(tok)} must be rejected for round`)
      assert.equal(drillFmt.statusText(item, true, 10000, '').includes('第'), false, `token ${JSON.stringify(tok)} must not yield carryover prefix`)
      const badMs = { t: `1|${tok}|30000|30000|20000||0`, isOverdue: false, isDefaultCandidate: false, candMode: 0 }
      assert.equal(drillFmt.liveNetText(badMs, true, 10000, ''), '--:--.--', `token ${JSON.stringify(tok)} must be rejected for effectiveStartMs`)
      const badEta = { t: `1|0|30000|30000|${tok}||0` }
      assert.equal(drillFmt.rowStatus(badEta, true, 10000, ''), 'SWIMMING')
      assert.equal(drillFmt.etaHintText(badEta, true, 10000, ''), '', `token ${JSON.stringify(tok)} must be rejected for etaMs`)
      assert.equal(drillFmt.isNetOverdue(badMs, true, 40000, ''), false, `token ${JSON.stringify(tok)} must be rejected in isNetOverdue`)
      const badPeriod = { t: `1|0|30000|${tok}||0|0`, isOverdue: false, isDefaultCandidate: false, candMode: 0 }
      assert.equal(drillFmt.isNetOverdue(badPeriod, true, 40000, ''), false, `token ${JSON.stringify(tok)} must be rejected for periodMs`)
    }
    // Exact MAX_SAFE_INTEGER is accepted.
    const maxSafeItem = { t: '9007199254740991|0|9007199254740991|9007199254740991|20000||0' }
    assert.equal(drillFmt.roundText(maxSafeItem, true, ''), 'R9007199254740991')
    assert.equal(drillFmt.roundText({ t: '9007199254740992|0|30000|30000|20000||0' }, true, ''), '')
    assert.equal(drillFmt.etaHintText(maxSafeItem, true, 10000, ''), '预计还有 10s')
    assert.equal(drillFmt.rowStatus(maxSafeItem, true, 1000, ''), 'SWIMMING')
    assert.equal(drillFmt.isNetOverdue(maxSafeItem, true, 1000, ''), false)

    // Segment count !== 7 (6 segments and 8 segments) rejected safely.
    for (const raw of ['1|0|30000|30000||0', '1|0|30000|30000||1|0|extra']) {
      const badLen = { t: raw, isOverdue: false, isDefaultCandidate: false, candMode: 0 }
      assert.equal(drillFmt.roundText(badLen, true, ''), '')
      assert.equal(drillFmt.liveNetText(badLen, true, 10000, ''), '--:--.--')
      assert.equal(drillFmt.statusText(badLen, true, 10000, '').includes('第'), false)
      assert.equal(drillFmt.isNetOverdue(badLen, true, 40000, ''), false)
      assert.equal(drillFmt.etaHintText(badLen, true, 10000, ''), '')
    }

    // Malformed laneStrip.s and dock.ps fail safely without throwing.
    const badStrip = { s: 'G1 · R1/2;9999;0,1,2,3', sharedRoundText: '', sharedCand: '', bulkHasSwimming: null }
    assert.equal(drillFmt.laneHasSwim({ hasSwimming: false }, badStrip, 0, 4), false)
    assert.equal(drillFmt.laneOverdue({ overdueCount: 0 }, badStrip, 0, 4), 0)
    assert.equal(drillFmt.laneRoundText({ roundText: '' }, badStrip, 4), '')
    assert.equal(drillFmt.padCanTouch({ hasCandidate: false }, '9:1', 0, 1), false)
    assert.equal(drillFmt.padCanTouch({ hasCandidate: false }, '1:2x', 0, 1), false)
    assert.equal(drillFmt.padCanTouch({ hasCandidate: false }, '1:1:02', 0, 1), false)
    assert.equal(drillFmt.padCandText({ candidateText: '' }, { candidateText: '下位 1号' }, { sharedCand: '' }, '1:1:1', 0, 1), '1号 · R1(G1)')
    assert.equal(drillFmt.padCandText({ candidateText: '' }, { candidateText: '等待发令' }, { sharedCand: '' }, '1:1', 0, 1), '暂无待触壁')
  })

  await t.test('P2-1: one truncated or malformed lane invalidates every card and pad', () => {
    const fmt = loadInlineDrillFmt()
    const pad = { hasCandidate: false, isOverdue: false, candidateText: '原按键' }
    const card = { hasSwimming: false, overdueCount: 7, candidateText: '下位 原队员' }
    for (const ps of ['1:1|0', '1:1', '3:1|0|0|', '1:1|0|0|1:', '1:1|0|0|1:1:02',
      '1:1|0|0|1:2x', '1:1|0|0|2:1', '1:1|0|0|0|0', '1:1|0|0|1:1:1:1']) {
      for (let i = 0; i < 4; i++) {
        assert.equal(fmt.padCanTouch(pad, ps, i, 4), false, ps)
        assert.equal(fmt.padOverdue(pad, ps, i, 4), false, ps)
        assert.equal(fmt.padCandText(pad, card, {}, ps, i, 4), '原按键', ps)
        assert.equal(fmt.padCanTouch({ hasCandidate: true }, ps, i, 4), true, ps)
      }
    }
    for (const s of ['1:1|0', 'G1 · R1/2;15519;1,0', 'G1 · R1/2;15519;1,0,0,',
      'G1 · R1/2;15519;1,0,0,2x', 'G1 · R1/2;15519;1,0,0,0,0', 'G1 · R1/2;15519;1,0,0,0;',
      ';15519;1,0,0,0', 'G1 · R1/;15519;1,0,0,0', 'G1 · R1/2;015519;1,0,0,0']) {
      const strip = { s, sharedRoundText: '原轮次', p: '' }
      for (let i = 0; i < 4; i++) {
        assert.equal(fmt.laneHasSwim(card, strip, i, 4), false, s)
        assert.equal(fmt.laneOverdue(card, strip, i, 4), 7, s)
        assert.equal(fmt.laneIsPoolTarget(card, strip, i, 4), false, s)
        assert.equal(fmt.laneIsTouchTarget(card, strip, i, 4), false, s)
        assert.equal(fmt.laneCandText(card, strip, i, 4), '下位 原队员', s)
        assert.equal(fmt.laneStatusText(card, strip, i, 4), '超时 7人', s)
      }
      assert.equal(fmt.laneRoundText(card, strip, 4), '原轮次', s)
      assert.equal(fmt.lanePeriodText(card, strip, 0, 4), '', s)
    }
    for (const count of [undefined, 0, -1, 1.5, '4', 5]) {
      assert.equal(fmt.padCanTouch(pad, '1:1|0|0|0', 0, count), false)
      assert.equal(fmt.laneHasSwim(card, { s: 'G1 · R1/2;15519;1,0,0,0' }, 0, count), false)
    }
  })

  await t.test('P2-2: real 等待发令 and no candidate, packed and plain cards', () => {
    const fmt = loadInlineDrillFmt()
    for (const packed of [false, true]) {
      let cfg = Config.createDefaultConfig()
      cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: packed ? 2 : 1, staggerMs: 0 })
      cfg = Config.addLane(cfg, 1)
      cfg = Config.updateLaneSettings(cfg, 2, { swimmerCount: 1, staggerMs: 0 })
      cfg = Config.addLane(cfg, 2)
      cfg = Config.assignSwimmerToSlot(cfg, 2, 1, { id: 'sw-wait', name: '等待发令', teamId: 't-1' }).config
      cfg = Config.updateSet(cfg, 0, { periodMs: 30000, repetitions: 1, restMs: 0 })
      cfg.countdownSec = 0
      const session = Engine.createDrillSession({ id: '17c-wait', owner: OWNER, config: cfg, wallNow: WALL })
      const sample = { time: 25000, wall: WALL + 25000, mode: 'mono', fault: '' }
      Engine.advanceClock(session, sample)
      const render = () => buildDrillViewModel({
        session, config: cfg, auth: { status: 'allowed' }, activeMs: sample.time,
        maySeeName: person => person.athleteId === 'sw-wait', padLayout: 'per_lane'
      })
      for (const hasCandidate of [true, false]) {
        if (!hasCandidate) {
          assert.equal(Engine.recordTouch(session, sample, { nowMs: sample.time, wallNow: sample.wall, laneNo: 2, slotNo: 1 }).ok, true)
        }
        const { laneCards, laneStrip, dock } = render()
        const card = laneCards[1]
        const pad = dock.lanePads[1]
        assert.equal(!!laneStrip.s, packed)
        assert.equal(dock.hasPlaceholder, true)
        assert.equal(dock.ps.includes('等待发令'), false)
        assert.equal(card.candidateText, packed ? (hasCandidate ? '等待发令' : '') : (hasCandidate ? '下位 等待发令' : '等待发令'))
        assert.equal(fmt.laneCandText(card, laneStrip, 1, 3), hasCandidate ? '下位 等待发令' : '等待发令')
        assert.equal(fmt.padCandName(card, laneStrip, 1, 3), hasCandidate ? '等待发令' : '')
        assert.equal(fmt.padCanTouch(pad, dock.ps, 1, 3), hasCandidate)
        assert.equal(fmt.padCandText(pad, card, laneStrip, dock.ps, 1, 3), hasCandidate ? '等待发令 · R1' : '暂无待触壁')
      }
    }
  })

  await t.test('P1-03f: preserve one/two lane periods and independent packed overrides', () => {
    const fmt = loadInlineDrillFmt()
    let cfg = Config.createDefaultConfig()
    cfg.setSyncMode = 'independent'
    cfg = Config.updateSet(cfg, 0, { periodMs: 30000, repetitions: 2 })
    cfg.countdownSec = 0
    for (let n = 1; n <= 4; n++) {
      if (n > 1) cfg = Config.addLane(cfg, 1)
      if (n === 3) cfg = Config.setLaneOverride(cfg, 0, 3, { periodMs: 45000 })
      const session = Engine.createDrillSession({ id: '17c-period-' + n, owner: OWNER, config: cfg, wallNow: WALL })
      Engine.advanceClock(session, { time: 1000, wall: WALL + 1000 })
      const vm = buildDrillViewModel({ session, config: cfg, auth: { status: 'allowed' }, activeMs: 1000 })
      const { laneCards, laneStrip, clockPanel, focusLane } = vm
      assert.equal(laneCards.length, n)
      const expectedP = n === 1 ? '' : (n === 2 ? '30000' : (n === 3 ? '30000|30000|45000' : '30000|30000|45000|30000'))
      assert.equal(laneStrip.p, expectedP)
      assert.equal('sharedPeriod' in laneStrip, false)
      assert.equal(fmt.clockPeriodLabel(clockPanel, focusLane, laneCards, laneStrip), '00:30')
      assert.equal(fmt.clockRoundLabel(clockPanel, focusLane, laneCards, laneStrip), '第1/2趟')
      assert.equal(fmt.clockSubText(clockPanel), '剩余 00:29 · 点时钟切换倒计时')
      assert.equal(fmt.focusSpecText(focusLane, laneCards, laneStrip), '50m 00:30 × 2 · 错峰5s')
      for (const [i, card] of laneCards.entries()) {
        const period = i === 2 ? '00:45' : '00:30'
        assert.equal(card.periodText, n === 1 ? period : '')
        assert.equal(fmt.lanePeriodText(card, laneStrip, i, n), period)
      }
    }
    // Low-swimmer 2-lane (1/1, useClockDerived === false) keeps per-card periodText and uncompressed header/focus fields.
    let cfg11 = Config.createDefaultConfig()
    cfg11 = Config.updateLaneSettings(cfg11, 1, { swimmerCount: 1, staggerMs: 0 })
    cfg11 = Config.addLane(cfg11, 1)
    cfg11 = Config.updateSet(cfg11, 0, { periodMs: 30000, repetitions: 2 })
    cfg11.countdownSec = 0
    const s11 = Engine.createDrillSession({ id: '17c-period-11', owner: OWNER, config: cfg11, wallNow: WALL })
    Engine.advanceClock(s11, { time: 1000, wall: WALL + 1000 })
    const vm11 = buildDrillViewModel({ session: s11, config: cfg11, auth: { status: 'allowed' }, activeMs: 1000 })
    assert.equal(vm11.focusLane.useClockDerived, false)
    assert.equal(vm11.laneStrip.p, '')
    assert.equal(vm11.clockPanel.periodLabel, '00:30')
    assert.equal(vm11.clockPanel.roundLabel, '第1/2趟')
    assert.equal(vm11.focusLane.specText, '50m 00:30 × 2 · 无错峰')
    assert.equal(vm11.clockPanel.subText.startsWith('剩余 '), true)
    for (const [i, card] of vm11.laneCards.entries()) {
      assert.equal(card.periodText, '00:30')
      assert.equal(fmt.lanePeriodText(card, vm11.laneStrip, i, 2), '00:30')
    }
  })

  await t.test('p2_2_patchFocusLaneLastNet_carryover_bounds', async st => {
    const env = mountDrill(st, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'] })
    env.page.onShow()
    await flush()
    env.page.onChangeSwimmerCount({ currentTarget: { dataset: { delta: -1 } } }) // 3 swimmers
    env.page.onSetStagger({ currentTarget: { dataset: { value: 0 } } })
    env.page.onSetPeriod({ currentTarget: { dataset: { value: 30000 } } })
    env.page.onChangeReps({ currentTarget: { dataset: { delta: -9 } } }) // Set 1: 1 rep
    env.page.onAddSet()
    env.page.onSelectConfigSet({ currentTarget: { dataset: { index: 0 } } })
    env.page.onSetRest({ currentTarget: { dataset: { value: 0 } } })
    env.page.onSelectConfigSet({ currentTarget: { dataset: { index: 1 } } })
    env.page.onSetPeriod({ currentTarget: { dataset: { value: 30000 } } })
    env.page.onChangeReps({ currentTarget: { dataset: { delta: 1 } } }) // Set 2: 2 reps
    env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
    env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'graceMs', value: 10000 } } })
    env.page.onStartDrill()

    // Record Set 1 slot 1 (24500ms) and Set 2 slot 1 (26200ms).
    env.advance(24500)
    assert.equal(Engine.recordTouch(env.page._session, { time: 24500, wall: WALL + 24500, mode: 'mono', fault: '' }, { nowMs: 24500, wallNow: WALL + 24500, laneNo: 1, slotNo: 1 }).ok, true)
    env.advance(30000 - 24500)
    assert.equal(env.page._session.state.lanes[0].setIndex, 1)
    env.advance(26200)
    assert.equal(Engine.recordTouch(env.page._session, { time: 56200, wall: WALL + 56200, mode: 'mono', fault: '' }, { nowMs: 56200, wallNow: WALL + 56200, laneNo: 1, slotNo: 1 }).ok, true)

    // Inject a rogue out-of-bounds setIndex=2 (Set 3) record to confirm carrySetNo=3 never resolves to it.
    env.page._session.records.push({
      id: 'rogue-set3',
      setIndex: 2,
      setNo: 3,
      laneNo: 1,
      slotNo: 1,
      round: 1,
      status: 'COMPLETED',
      netMs: 11110
    })
    env.page._lastNetByRoundCache = null

    const drillFmt = loadInlineDrillFmt()
    const mkVm = tStr => ({
      focusLane: {
        useClockDerived: true,
        baseT: '',
        lastNets: '',
        rows: [{ slotNo: 1, t: tStr, statusText: '', lastNetText: '—' }]
      }
    })

    // carrySetNo = 3 (out of bounds), 2 (not strictly prior to setIndex=1), 6-segment, and 8-segment -> all stay on Set 2 ('00:26.20').
    for (const badT of [
      '1|0|30000|30000||3|0',
      '1|0|30000|30000||2|0',
      '1|0|30000|30000||1',
      '1|0|30000|30000||1|0|extra'
    ]) {
      const res = env.page._patchFocusLaneLastNet(mkVm(badT))
      assert.equal(res.focusLane.rows[0].lastNetText, '')
      assert.equal(res.focusLane.lastNets, '00:26.20')
      assert.equal(drillFmt.laneLastNetText(res.focusLane.rows[0], res.focusLane.lastNets, 0, 1), '00:26.20', `bad row.t=${badT} must stay on Set 2`)
    }
    // Valid 7-segment carrySetNo = 1 resolves cleanly to Set 1 ('00:24.50').
    const validCarry = env.page._patchFocusLaneLastNet(mkVm('1|0|30000|30000||1|0'))
    assert.equal(validCarry.focusLane.rows[0].lastNetText, '')
    assert.equal(validCarry.focusLane.lastNets, '00:24.50')
    assert.equal(drillFmt.laneLastNetText(validCarry.focusLane.rows[0], validCarry.focusLane.lastNets, 0, 1), '00:24.50')

    // Non-useClockDerived keeps per-row lastNetText directly with empty lastNets.
    const unpackedVm = mkVm('1|0|30000|30000||1|0')
    unpackedVm.focusLane.useClockDerived = false
    unpackedVm.focusLane.rows[0].statusText = '第1组 · 游进中'
    const unpackedRes = env.page._patchFocusLaneLastNet(unpackedVm)
    assert.equal(unpackedRes.focusLane.lastNets, '')
    assert.equal(unpackedRes.focusLane.rows[0].lastNetText, '00:24.50')

    // When currentSetIndex === 0, carryover override is ignored completely.
    env.page._session.state.lanes[0].setIndex = 0
    env.page._lastNetByRoundCache = null
    const set0Res = env.page._patchFocusLaneLastNet(mkVm('1|0|30000|30000||3|0'))
    assert.equal(set0Res.focusLane.rows[0].lastNetText, '')
    assert.equal(set0Res.focusLane.lastNets, '00:24.50')
    assert.equal(drillFmt.laneLastNetText(set0Res.focusLane.rows[0], set0Res.focusLane.lastNets, 0, 1), '00:24.50')

    // P2-3: reject invalid current indices before even rebuilding the score cache.
    const session = env.page._session
    assert.equal(session.state.config.sets.length, 2)
    assert.equal(env.page._lastNetByRoundCache.byKey.has('2:1:1'), false)
    const rogue = session.records.at(-1)
    Object.defineProperty(rogue, 'netMs', { configurable: true, get() { assert.fail('read third-set score') } })
    try {
      for (const index of [2, -1, 0.5, NaN, Number.MAX_SAFE_INTEGER + 1]) {
        session.state.lanes[0].setIndex = index
        for (const carry of ['', '3']) {
          for (const packed of [true, false]) {
            env.page._lastNetByRoundCache = null
            const model = mkVm(`1|0|30000|30000||${carry}|0`)
            model.focusLane.useClockDerived = packed
            const row = model.focusLane.rows[0]
            row.statusText = carry ? '第3组 · 游进中' : '游进中'
            row.lastNetText = '00:09.87'
            assert.doesNotThrow(() => env.page._patchFocusLaneLastNet(model))
            assert.equal(row.lastNetText, '00:09.87')
            assert.equal(env.page._lastNetByRoundCache, null)
          }
        }
      }
    } finally {
      session.state.lanes[0].setIndex = 1
      session.records.pop()
    }
    env.page.onUnload()
  })
})

test('17-C Round 9: P1-03g (G1, G1-max, G2, G3 <1024B & WXS equivalence) and laneStrip.p lifecycle scrub', async t => {
  const drillFmt = loadInlineDrillFmt()
  const NAMES = ['张三丰', '李寻欢', '王重阳', '赵灵儿']
  const EARLY_L1 = [2, 3, 4, 5, 6]
  const earlySet = new Set(EARLY_L1)
  const expectedPeriodStr = ms => formatPeriodShort(ms)

  const measureHeteroSetSwitch = async (st, { label, laneCounts, g2Periods, independent, named = true }) => {
    const lc = laneCounts.length
    const roster = named ? NAMES.slice(0, lc).map((name, i) => ({
      _id: `sw-g-${i}`, name, teamId: 't-1', status: 'active'
    })) : []
    const touchAll = session => {
      for (const slotNo of EARLY_L1) {
        const sample = { time: 25000, wall: WALL + 25000, mode: 'mono', fault: '' }
        assert.equal(Engine.recordTouch(session, sample, { nowMs: 25000, wallNow: WALL + 25000, laneNo: 1, slotNo }).ok, true)
      }
      for (let ln = 2; ln <= lc; ln++) {
        const sample = { time: 25000, wall: WALL + 25000, mode: 'mono', fault: '' }
        assert.equal(Engine.recordTouch(session, sample, { nowMs: 25000, wallNow: WALL + 25000, laneNo: ln, slotNo: 1 }).ok, true)
      }
    }
    const assertFrame = (vm, after, flash) => {
      const fl = vm.focusLane
      assert.equal(fl.useClockDerived, true)
      assert.equal(fl.rows.length, laneCounts[0])
      assert.equal(fl.clockMs, after ? 30020 : 29970)
      assert.equal(vm.clockPanel.flashActive, flash)
      assert.ok(fl.rows.every(r => r.lastNetText === ''), 'useClockDerived rows must clear row.lastNetText')
      assert.equal(fl.lastNets.length > 0, !after)
      for (let i = 0; i < fl.rows.length; i++) {
        const r = fl.rows[i]
        assert.equal(
          drillFmt.laneLastNetText(r, fl.lastNets, i, fl.rows.length),
          !after && earlySet.has(r.slotNo) ? '00:25.00' : '—'
        )
      }
      if (after) {
        const carryRows = fl.rows.filter(r => {
          const segs = (r.t || fl.baseT || '').split('|')
          return segs.length === 7 && segs[5] === '1' && drillFmt.isOverdue(r, true, fl.clockMs, fl.baseT)
        })
        const g2Rows = fl.rows.filter(r => {
          const segs = (r.t || fl.baseT || '').split('|')
          return segs.length === 7 && segs[5] === '' && segs[1] === '30000' && drillFmt.rowStatus(r, true, fl.clockMs, fl.baseT) === 'SWIMMING'
        })
        assert.equal(carryRows.length, 5)
        assert.ok(carryRows.every(r => !earlySet.has(r.slotNo)))
        assert.equal(g2Rows.length, 5)
        assert.deepEqual(g2Rows.map(r => r.slotNo).sort((a, b) => a - b), EARLY_L1)
      } else {
        const doneRows = fl.rows.filter(r => drillFmt.rowStatus(r, true, fl.clockMs, fl.baseT) === 'SET_DONE')
        const swimRows = fl.rows.filter(r => drillFmt.rowStatus(r, true, fl.clockMs, fl.baseT) === 'SWIMMING')
        assert.equal(doneRows.length, 5)
        assert.equal(swimRows.length, 5)
      }

      if (lc >= 2) {
        const rawPeriods = g2Periods.map(ms => after ? ms : 30000)
        const periods = rawPeriods.map(ms => expectedPeriodStr(ms))
        const allSame = rawPeriods.every(p => p === rawPeriods[0])
        assert.equal(vm.laneStrip.p, allSame ? String(rawPeriods[0]) : rawPeriods.join('|'), `${label} laneStrip.p mismatch`)
        assert.equal('sharedPeriod' in vm.laneStrip, false)
        assert.equal('sharedCand' in vm.laneStrip, false)
        assert.equal(vm.clockPanel.periodLabel, '')
        assert.equal(drillFmt.clockPeriodLabel(vm.clockPanel, fl, vm.laneCards, vm.laneStrip), periods[0])
        assert.equal(vm.clockPanel.roundLabel, '')
        assert.equal(drillFmt.clockRoundLabel(vm.clockPanel, fl, vm.laneCards, vm.laneStrip), after ? '第1/2趟' : '第1/1趟')
        const expectedRemain = formatDurationMs(after ? (rawPeriods[0] - 20) : (30000 - 29970), false)
        assert.equal(drillFmt.clockSubText(vm.clockPanel), '剩余 ' + expectedRemain + ' · 点时钟切换倒计时')
        assert.equal(drillFmt.focusSpecText(fl, vm.laneCards, vm.laneStrip), `50m ${periods[0]} × ${after ? 2 : 1} · 错峰0s`)
        assert.equal(vm.laneCards.length, lc)
        assert.equal(vm.dock.mode, 'per_lane')
        assert.equal(vm.dock.lanePads.length, lc)
        for (let i = 0; i < lc; i++) {
          const card = vm.laneCards[i]
          const pad = vm.dock.lanePads[i]
          assert.equal(card.periodText, '')
          assert.equal(drillFmt.lanePeriodText(card, vm.laneStrip, i, lc), periods[i])
          const waiting = i > 0 && named && !after
          const carry = after && i === 0
          const expectedName = named ? roster[i].name : '1号'
          assert.equal(card.candidateText, waiting ? '' : expectedName)
          assert.equal(drillFmt.laneCandText(card, vm.laneStrip, i, lc), waiting ? '等待发令' : '下位 ' + expectedName)
          assert.equal(drillFmt.padCandText(pad, card, vm.laneStrip, vm.dock.ps, i, lc), waiting ? '暂无待触壁' : expectedName + (carry ? ' · R1(G1)' : ' · R1'))
        }
      } else {
        assert.equal(vm.laneStrip.p, '')
        assert.equal(vm.dock.mode, 'single')
        assert.equal(fl.rows[0].name, named ? roster[0].name : '1号')
      }
    }

    // Mounted path
    const env = mountDrill(st, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'], roster })
    env.page.onShow()
    await flush()
    if (independent) {
      env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'setSyncMode', value: 'independent' } } })
    }
    env.page.onChangeSwimmerCount({ currentTarget: { dataset: { delta: laneCounts[0] - 4 } } })
    env.page.onSetStagger({ currentTarget: { dataset: { value: 0 } } })
    for (let i = 1; i < lc; i++) {
      env.page.onAddLane()
      env.page.onSelectConfigLane({ currentTarget: { dataset: { lane: i + 1 } } })
      const delta = laneCounts[i] - env.page._config.lanes[i].swimmerCount
      if (delta !== 0) env.page.onChangeSwimmerCount({ currentTarget: { dataset: { delta } } })
      env.page.onSetStagger({ currentTarget: { dataset: { value: 0 } } })
    }
    env.page.onSelectConfigLane({ currentTarget: { dataset: { lane: 1 } } })
    env.page.onSetPeriod({ currentTarget: { dataset: { value: 30000 } } })
    env.page.onChangeReps({ currentTarget: { dataset: { delta: -9 } } })
    env.page.onAddSet()
    env.page.onSelectConfigSet({ currentTarget: { dataset: { index: 0 } } })
    env.page.onSetRest({ currentTarget: { dataset: { value: 0 } } })
    env.page.onSelectConfigSet({ currentTarget: { dataset: { index: 1 } } })
    env.page.onSetPeriod({ currentTarget: { dataset: { value: g2Periods[0] } } })
    env.page.onChangeReps({ currentTarget: { dataset: { delta: 1 } } })
    for (let i = 1; i < lc; i++) {
      if (g2Periods[i] !== g2Periods[0]) {
        env.page._config = Config.setLaneOverride(env.page._config, 1, i + 1, { periodMs: g2Periods[i] })
      }
    }
    for (const [i, sw] of roster.entries()) {
      env.page.onSelectConfigLane({ currentTarget: { dataset: { lane: i + 1 } } })
      await env.page.onOpenRoster({ currentTarget: { dataset: { slot: 1 } } })
      await env.page.onChooseSwimmerForSlot({ currentTarget: { dataset: { id: sw._id } } })
    }
    env.page.onSelectConfigLane({ currentTarget: { dataset: { lane: 1 } } })
    env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
    env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'graceMs', value: 10000 } } })
    env.page.onStartDrill()
    env.advance(25000)
    touchAll(env.page._session)
    env.advance(29970 - env.page._session.state.activeMs)
    assertFrame(env.page.data, false, false)

    const patches = []
    const origSetData = env.page.setData
    env.page.setData = function (p) { patches.push(p); return origSetData.call(this, p) }
    try { env.advance(50) } finally { env.page.setData = origSetData }
    let totalBytes = 0
    for (const p of patches) totalBytes += Buffer.byteLength(JSON.stringify(p), 'utf8')
    assert.ok(patches.length > 0 && totalBytes > 0 && totalBytes < 1024, `${label} mounted exceeded: count=${patches.length} bytes=${totalBytes}B`)
    assertFrame(env.page.data, true, true)
    env.page.onUnload()
    assertLanesCleared(env.page.data)

    // Direct VM diff path
    let cfg = Config.createDefaultConfig()
    if (independent) cfg.setSyncMode = 'independent'
    cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: laneCounts[0], staggerMs: 0 })
    for (let i = 1; i < lc; i++) {
      cfg = Config.addLane(cfg, i)
      cfg = Config.updateLaneSettings(cfg, i + 1, { swimmerCount: laneCounts[i], staggerMs: 0 })
    }
    cfg = Config.updateSet(cfg, 0, { periodMs: 30000, repetitions: 1, restMs: 0 })
    cfg = Config.addSet(cfg, 0)
    cfg = Config.updateSet(cfg, 1, { periodMs: g2Periods[0], repetitions: 2, restMs: 0 })
    for (let i = 1; i < lc; i++) {
      if (g2Periods[i] !== g2Periods[0]) cfg = Config.setLaneOverride(cfg, 1, i + 1, { periodMs: g2Periods[i] })
    }
    for (const [i, sw] of roster.entries()) {
      cfg = Config.assignSwimmerToSlot(cfg, i + 1, 1, { id: sw._id, name: sw.name, teamId: sw.teamId }).config
    }
    cfg.countdownSec = 0
    cfg.graceMs = 10000
    const s = Engine.createDrillSession({ id: `17c-r9-${label}`, owner: OWNER, config: cfg, wallNow: WALL })
    Engine.advanceClock(s, { time: 25000, wall: WALL + 25000 })
    touchAll(s)
    const opts = { session: s, config: cfg, auth: { status: 'allowed' }, maySeeName: () => named, padLayout: 'per_lane' }
    Engine.advanceClock(s, { time: 29970, wall: WALL + 29970 })
    const vm1 = buildDrillViewModel({ ...opts, activeMs: 29970, flashActive: false })
    assertFrame(vm1, false, false)
    Engine.advanceClock(s, { time: 30020, wall: WALL + 30020 })
    for (const flashActive of [false, true]) {
      const vm2 = buildDrillViewModel({ ...opts, activeMs: 30020, flashActive })
      const patch = diffViewModel(vm1, vm2)
      const bytes = Buffer.byteLength(JSON.stringify(patch), 'utf8')
      assert.ok(Object.keys(patch).length > 0 && bytes > 0 && bytes < 1024, `${label} direct flash=${flashActive} exceeded: ${bytes}B`)
      assertFrame(vm2, true, flashActive)
    }
  }

  await t.test('G1_4lane_indep_45_45_30_30_joint', st => measureHeteroSetSwitch(st, {
    label: 'G1', laneCounts: [10, 1, 1, 1], g2Periods: [45000, 45000, 30000, 30000], independent: true
  }))
  await t.test('G1_max_4lane_indep_45_50_55_60_joint', st => measureHeteroSetSwitch(st, {
    label: 'G1-max', laneCounts: [10, 1, 1, 1], g2Periods: [45000, 50000, 55000, 60000], independent: true
  }))
  await t.test('G2_2lane_10_1_same_45s_joint', st => measureHeteroSetSwitch(st, {
    label: 'G2-same', laneCounts: [10, 1], g2Periods: [45000, 45000], independent: false
  }))
  await t.test('G2_2lane_10_1_diff_45_50s_joint', st => measureHeteroSetSwitch(st, {
    label: 'G2-diff', laneCounts: [10, 1], g2Periods: [45000, 50000], independent: true
  }))
  await t.test('G3_1lane_10_45s_joint', st => measureHeteroSetSwitch(st, {
    label: 'G3-1L', laneCounts: [10], g2Periods: [45000], independent: false
  }))
  await t.test('G3_3lane_10_1_1_diff_45_50_55s_joint', st => measureHeteroSetSwitch(st, {
    label: 'G3-3L', laneCounts: [10, 1, 1], g2Periods: [45000, 50000, 55000], independent: true
  }))

  await t.test('G2_2lane_high_swimmer_patchFocusLaneLastNet_and_laneStrip_p_lifecycle', async st => {
    const env = mountDrill(st, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'] })
    assertLanesCleared(env.page.data)
    env.page.onShow()
    await flush()
    assertLanesCleared(env.page.data)
    env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'setSyncMode', value: 'independent' } } })
    env.page.onChangeSwimmerCount({ currentTarget: { dataset: { delta: 6 } } }) // L1: 10
    env.page.onSetStagger({ currentTarget: { dataset: { value: 0 } } })
    env.page.onAddLane()
    env.page.onSelectConfigLane({ currentTarget: { dataset: { lane: 2 } } })
    env.page.onChangeSwimmerCount({ currentTarget: { dataset: { delta: -9 } } }) // L2: 1
    env.page.onSelectConfigLane({ currentTarget: { dataset: { lane: 1 } } })
    env.page.onSetPeriod({ currentTarget: { dataset: { value: 30000 } } })
    env.page.onChangeReps({ currentTarget: { dataset: { delta: -9 } } })
    env.page.onAddSet()
    env.page.onSelectConfigSet({ currentTarget: { dataset: { index: 0 } } })
    env.page.onSetRest({ currentTarget: { dataset: { value: 0 } } })
    env.page.onSelectConfigSet({ currentTarget: { dataset: { index: 1 } } })
    env.page.onSetPeriod({ currentTarget: { dataset: { value: 45000 } } })
    env.page.onChangeReps({ currentTarget: { dataset: { delta: 1 } } })
    env.page._config = Config.setLaneOverride(env.page._config, 1, 2, { periodMs: 50000 })
    env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
    env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'graceMs', value: 10000 } } })
    env.page.onStartDrill()

    // Record Set 1 slot 1 (24500ms), transition to Set 2 (30000ms), record Set 2 slot 1 (56200ms).
    env.advance(24500)
    assert.equal(Engine.recordTouch(env.page._session, { time: 24500, wall: WALL + 24500, mode: 'mono', fault: '' }, { nowMs: 24500, wallNow: WALL + 24500, laneNo: 1, slotNo: 1 }).ok, true)
    env.advance(30000 - 24500)
    assert.equal(env.page.data.laneStrip.p, '45000|50000')
    assert.equal(drillFmt.lanePeriodText(env.page.data.laneCards[0], env.page.data.laneStrip, 0, 2), '00:45')
    assert.equal(drillFmt.lanePeriodText(env.page.data.laneCards[1], env.page.data.laneStrip, 1, 2), '00:50')
    assert.equal(drillFmt.clockPeriodLabel(env.page.data.clockPanel, env.page.data.focusLane, env.page.data.laneCards, env.page.data.laneStrip), '00:45')
    assert.equal(env.page.data.focusLane.useClockDerived, true)
    // Slot 2 still carries over from Set 1 (unrecorded), slot 1 on Set 2 -> record Set 2 slot 1.
    env.advance(26200)
    assert.equal(Engine.recordTouch(env.page._session, { time: 56200, wall: WALL + 56200, mode: 'mono', fault: '' }, { nowMs: 56200, wallNow: WALL + 56200, laneNo: 1, slotNo: 1 }).ok, true)
    env.advance(50)
    assert.equal(env.page.data.focusLane.rows[0].lastNetText, '')
    assert.equal(drillFmt.laneLastNetText(env.page.data.focusLane.rows[0], env.page.data.focusLane.lastNets, 0, 10), '00:26.20')

    // Verify lifecycle scrub clears laneStrip.p and derived clock/focus fields in checking/unknown/denied/modeBlocked/IDLE/FINISHED/onHide/identity/onUnload.
    const assertHeaderScrubbed = data => {
      assertLanesCleared(data)
      assert.equal(data.clockPanel.periodLabel, '')
      assert.equal(data.clockPanel.roundLabel, '')
      assert.equal(data.focusLane.specText, '')
    }
    const baseOpts = { session: env.page._session, config: env.page._config, activeMs: 56250, padLayout: 'per_lane' }
    for (const auth of [{ status: 'checking' }, { status: 'unknown' }, { status: 'denied' }]) {
      const vmScrub = buildDrillViewModel({ ...baseOpts, auth })
      assertHeaderScrubbed(vmScrub)
      assert.equal(vmScrub.clockPanel.subText, '')
    }
    const vmBlocked = buildDrillViewModel({ ...baseOpts, auth: { status: 'allowed' }, modeBlocked: true })
    assertHeaderScrubbed(vmBlocked)
    assert.equal(vmBlocked.clockPanel.subText, '')
    const idleSess = structuredClone(env.page._session); idleSess.state.phase = 'IDLE'
    const vmIdle = buildDrillViewModel({ ...baseOpts, session: idleSess, auth: { status: 'allowed' } })
    assertHeaderScrubbed(vmIdle)
    assert.equal(vmIdle.clockPanel.subText, '')
    const finSess = structuredClone(env.page._session); finSess.state.phase = 'FINISHED'
    assertHeaderScrubbed(buildDrillViewModel({ ...baseOpts, session: finSess, auth: { status: 'allowed' } }))

    env.page.onHide()
    assertHeaderScrubbed(env.page.data)
    assert.equal(env.page.data.clockPanel.subText, '')
    env.page.onShow()
    await flush()
    env.page.onResume()
    assert.equal(env.page.data.laneStrip.p, '45000|50000')
    assert.equal(drillFmt.lanePeriodText(env.page.data.laneCards[0], env.page.data.laneStrip, 0, 2), '00:45')
    assert.equal(drillFmt.lanePeriodText(env.page.data.laneCards[1], env.page.data.laneStrip, 1, 2), '00:50')
    env.page._applyAuthorization({ status: 'unknown', changed: true })
    assertHeaderScrubbed(env.page.data)
    assert.equal(env.page.data.clockPanel.subText, '')
    env.page.onUnload()
    assertHeaderScrubbed(env.page.data)
    assert.equal(env.page.data.clockPanel.subText, '')
  })
})

test('17-C Round 10: P1-03h integer-ms compression, decimal periods + long real names headroom, and remaining/prep/rest WXS equivalence', async t => {
  const drillFmt = loadInlineDrillFmt()
  const EARLY_L1 = [2, 3, 4, 5, 6]
  const earlySet = new Set(EARLY_L1)

  const runP103h = async (st, { label, names, g2Periods, maxDirectBytes = 1024, maxMountedBytes = 1024 }) => {
    const lc = 4
    const roster = names.map((name, i) => ({
      _id: `sw-h-${label}-${i}`, name, teamId: 't-1', status: 'active'
    }))
    const touchAll = session => {
      for (const slotNo of EARLY_L1) {
        const sample = { time: 25000, wall: WALL + 25000, mode: 'mono', fault: '' }
        assert.equal(Engine.recordTouch(session, sample, { nowMs: 25000, wallNow: WALL + 25000, laneNo: 1, slotNo }).ok, true)
      }
      for (let ln = 2; ln <= lc; ln++) {
        const sample = { time: 25000, wall: WALL + 25000, mode: 'mono', fault: '' }
        assert.equal(Engine.recordTouch(session, sample, { nowMs: 25000, wallNow: WALL + 25000, laneNo: ln, slotNo: 1 }).ok, true)
      }
    }
    const assertFrame = (vm, after, flash) => {
      const fl = vm.focusLane
      assert.equal(fl.useClockDerived, true)
      assert.equal(fl.rows.length, 10)
      assert.equal(fl.clockMs, after ? 30020 : 29970)
      assert.equal(vm.clockPanel.flashActive, flash)
      assert.ok(fl.rows.every(r => r.lastNetText === ''))
      for (let i = 0; i < fl.rows.length; i++) {
        const r = fl.rows[i]
        assert.equal(drillFmt.laneLastNetText(r, fl.lastNets, i, fl.rows.length), !after && earlySet.has(r.slotNo) ? '00:25.00' : '—')
      }
      if (after) {
        const carryRows = fl.rows.filter(r => {
          const segs = (r.t || fl.baseT || '').split('|')
          return segs.length === 7 && segs[5] === '1' && drillFmt.isOverdue(r, true, fl.clockMs, fl.baseT)
        })
        const g2Rows = fl.rows.filter(r => {
          const segs = (r.t || fl.baseT || '').split('|')
          return segs.length === 7 && segs[5] === '' && segs[1] === '30000' && drillFmt.rowStatus(r, true, fl.clockMs, fl.baseT) === 'SWIMMING'
        })
        assert.equal(carryRows.length, 5)
        assert.equal(g2Rows.length, 5)
      } else {
        assert.equal(fl.rows.filter(r => drillFmt.rowStatus(r, true, fl.clockMs, fl.baseT) === 'SET_DONE').length, 5)
        assert.equal(fl.rows.filter(r => drillFmt.rowStatus(r, true, fl.clockMs, fl.baseT) === 'SWIMMING').length, 5)
      }
      const rawPeriods = after ? g2Periods : [30000, 30000, 30000, 30000]
      const expectedPeriods = rawPeriods.map(ms => formatPeriodShort(ms))
      assert.equal(vm.laneStrip.p, after ? g2Periods.join('|') : '30000')
      assert.equal('sharedPeriod' in vm.laneStrip, false)
      assert.equal('sharedCand' in vm.laneStrip, false)
      assert.equal(vm.clockPanel.periodLabel, '')
      assert.equal(drillFmt.clockPeriodLabel(vm.clockPanel, fl, vm.laneCards, vm.laneStrip), expectedPeriods[0])
      assert.equal(vm.clockPanel.roundLabel, '')
      assert.equal(drillFmt.clockRoundLabel(vm.clockPanel, fl, vm.laneCards, vm.laneStrip), after ? '第1/2趟' : '第1/1趟')
      const expectedRemain = formatDurationMs(after ? (g2Periods[0] - 20) : (30000 - 29970), false)
      assert.equal(drillFmt.clockSubText(vm.clockPanel), '剩余 ' + expectedRemain + ' · 点时钟切换倒计时')
      assert.equal(drillFmt.focusSpecText(fl, vm.laneCards, vm.laneStrip), `50m ${expectedPeriods[0]} × ${after ? 2 : 1} · 错峰0s`)
      for (let i = 0; i < lc; i++) {
        const card = vm.laneCards[i]
        const pad = vm.dock.lanePads[i]
        assert.equal(card.periodText, '')
        assert.equal(drillFmt.lanePeriodText(card, vm.laneStrip, i, lc), expectedPeriods[i])
        const waiting = i > 0 && !after
        const carry = after && i === 0
        assert.equal(card.candidateText, waiting ? '' : names[i])
        assert.equal(drillFmt.laneCandText(card, vm.laneStrip, i, lc), waiting ? '等待发令' : '下位 ' + names[i])
        assert.equal(drillFmt.padCandText(pad, card, vm.laneStrip, vm.dock.ps, i, lc), waiting ? '暂无待触壁' : names[i] + (carry ? ' · R1(G1)' : ' · R1'))
      }
      assert.equal(fl.rows[0].name, names[0])
    }

    // Mounted per_lane path
    const env = mountDrill(st, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'], roster })
    env.page.onShow()
    await flush()
    env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'setSyncMode', value: 'independent' } } })
    env.page.onChangeSwimmerCount({ currentTarget: { dataset: { delta: 6 } } }) // L1: 10
    env.page.onSetStagger({ currentTarget: { dataset: { value: 0 } } })
    for (let i = 1; i < lc; i++) {
      env.page.onAddLane()
      env.page.onSelectConfigLane({ currentTarget: { dataset: { lane: i + 1 } } })
      const delta = 1 - env.page._config.lanes[i].swimmerCount
      if (delta !== 0) env.page.onChangeSwimmerCount({ currentTarget: { dataset: { delta } } })
      env.page.onSetStagger({ currentTarget: { dataset: { value: 0 } } })
    }
    env.page.onSelectConfigLane({ currentTarget: { dataset: { lane: 1 } } })
    env.page.onSetPeriod({ currentTarget: { dataset: { value: 30000 } } })
    env.page.onChangeReps({ currentTarget: { dataset: { delta: -9 } } })
    env.page.onAddSet()
    env.page.onSelectConfigSet({ currentTarget: { dataset: { index: 0 } } })
    env.page.onSetRest({ currentTarget: { dataset: { value: 0 } } })
    env.page.onSelectConfigSet({ currentTarget: { dataset: { index: 1 } } })
    env.page.onSetPeriod({ currentTarget: { dataset: { value: g2Periods[0] } } })
    env.page.onChangeReps({ currentTarget: { dataset: { delta: 1 } } })
    for (let i = 1; i < lc; i++) {
      env.page._config = Config.setLaneOverride(env.page._config, 1, i + 1, { periodMs: g2Periods[i] })
    }
    for (const [i, sw] of roster.entries()) {
      env.page.onSelectConfigLane({ currentTarget: { dataset: { lane: i + 1 } } })
      await env.page.onOpenRoster({ currentTarget: { dataset: { slot: 1 } } })
      await env.page.onChooseSwimmerForSlot({ currentTarget: { dataset: { id: sw._id } } })
    }
    env.page.onSelectConfigLane({ currentTarget: { dataset: { lane: 1 } } })
    env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
    env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'graceMs', value: 10000 } } })
    env.page.onStartDrill()
    env.advance(25000)
    touchAll(env.page._session)
    env.advance(29970 - env.page._session.state.activeMs)
    assertFrame(env.page.data, false, false)

    const patches = []
    const origSetData = env.page.setData
    env.page.setData = function (p) { patches.push(p); return origSetData.call(this, p) }
    try { env.advance(50) } finally { env.page.setData = origSetData }
    let totalBytes = 0
    for (const p of patches) totalBytes += Buffer.byteLength(JSON.stringify(p), 'utf8')
    assert.ok(patches.length > 0 && totalBytes > 0 && totalBytes <= maxMountedBytes, `${label} mounted exceeded: count=${patches.length} bytes=${totalBytes}B (max=${maxMountedBytes}B)`)
    assertFrame(env.page.data, true, true)
    env.page.onUnload()
    assertLanesCleared(env.page.data)

    // Direct VM diff path (flash=false & flash=true)
    let cfg = Config.createDefaultConfig()
    cfg.setSyncMode = 'independent'
    cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 10, staggerMs: 0 })
    for (let i = 1; i < lc; i++) {
      cfg = Config.addLane(cfg, i)
      cfg = Config.updateLaneSettings(cfg, i + 1, { swimmerCount: 1, staggerMs: 0 })
    }
    cfg = Config.updateSet(cfg, 0, { periodMs: 30000, repetitions: 1, restMs: 0 })
    cfg = Config.addSet(cfg, 0)
    cfg = Config.updateSet(cfg, 1, { periodMs: g2Periods[0], repetitions: 2, restMs: 0 })
    for (let i = 1; i < lc; i++) {
      cfg = Config.setLaneOverride(cfg, 1, i + 1, { periodMs: g2Periods[i] })
    }
    for (const [i, sw] of roster.entries()) {
      cfg = Config.assignSwimmerToSlot(cfg, i + 1, 1, { id: sw._id, name: sw.name, teamId: sw.teamId }).config
    }
    cfg.countdownSec = 0
    cfg.graceMs = 10000
    const s = Engine.createDrillSession({ id: `17c-r10-${label}`, owner: OWNER, config: cfg, wallNow: WALL })
    Engine.advanceClock(s, { time: 25000, wall: WALL + 25000 })
    touchAll(s)
    const opts = { session: s, config: cfg, auth: { status: 'allowed' }, maySeeName: () => true, padLayout: 'per_lane' }
    Engine.advanceClock(s, { time: 29970, wall: WALL + 29970 })
    const vm1 = buildDrillViewModel({ ...opts, activeMs: 29970, flashActive: false })
    assertFrame(vm1, false, false)
    Engine.advanceClock(s, { time: 30020, wall: WALL + 30020 })
    for (const flashActive of [false, true]) {
      const vm2 = buildDrillViewModel({ ...opts, activeMs: 30020, flashActive })
      const patch = diffViewModel(vm1, vm2)
      const bytes = Buffer.byteLength(JSON.stringify(patch), 'utf8')
      assert.ok(Object.keys(patch).length > 0 && bytes > 0 && bytes <= maxDirectBytes, `${label} direct flash=${flashActive} exceeded: ${bytes}B (max=${maxDirectBytes}B)`)
      assertFrame(vm2, true, flashActive)
    }
  }

  await t.test('P1_03h_standard_5char_decimal_flash', st => runP103h(st, {
    label: 'P1-03h-std',
    names: ['欧阳慕容雪', '司马长空月', '上官青云鹤', '诸葛明月心'],
    g2Periods: [45500, 50500, 55500, 60500],
    maxDirectBytes: 940,
    maxMountedBytes: 940
  }))
  await t.test('P1_03h_stress_6char_3dec_5959999_flash', st => runP103h(st, {
    label: 'P1-03h-6c',
    names: ['欧阳慕容雪晴', '司马长空月华', '上官青云鹤鸣', '诸葛明月心澜'],
    g2Periods: [45555, 50555, 55555, 3599999],
    maxDirectBytes: 1023,
    maxMountedBytes: 1023
  }))
  await t.test('P1_03h_stress_8char_3dec_5959999_flash', st => runP103h(st, {
    label: 'P1-03h-8c',
    names: ['爱新觉罗慕容雪晴', '赫舍里氏长空月华', '乌拉那拉青云鹤鸣', '叶赫那拉明月心澜'],
    g2Periods: [45555, 50555, 55555, 3599999],
    maxDirectBytes: 1023,
    maxMountedBytes: 1023
  }))
  await t.test('WXS_remaining_preparing_resting_paused_and_hour_subText', () => {
    let cfg = Config.createDefaultConfig()
    cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 4, staggerMs: 0 })
    cfg = Config.addLane(cfg, 1)
    cfg = Config.addLane(cfg, 2)
    cfg = Config.updateSet(cfg, 0, { distanceMeters: 50, periodMs: 30000, repetitions: 1, restMs: 15000 })
    cfg = Config.addSet(cfg, 0)
    cfg = Config.updateSet(cfg, 1, { distanceMeters: 50, periodMs: 45500, repetitions: 2, restMs: 0 })
    cfg.countdownSec = 5
    cfg.clockDisplay = 'remaining'
    const s = Engine.createDrillSession({ id: '17c-r10-modes', owner: OWNER, config: cfg, wallNow: WALL })

    // PREPARING keeps explicit roundLabel and subText while deriving clockPeriodLabel from laneStrip.p.
    const vmPrep = buildDrillViewModel({ session: s, config: cfg, auth: { status: 'allowed' }, activeMs: 1000 })
    assert.equal(vmPrep.phase, 'PREPARING')
    assert.equal(vmPrep.clockPanel.roundLabel, '第1组 · 50m 00:30')
    assert.equal(vmPrep.clockPanel.subText, '第1组即将出发')
    assert.equal(drillFmt.clockSubText(vmPrep.clockPanel), '第1组即将出发')
    assert.equal(drillFmt.clockPeriodLabel(vmPrep.clockPanel, vmPrep.focusLane, vmPrep.laneCards, vmPrep.laneStrip), '00:30')

    // RUNNING in remaining mode compresses subText to MM:SS and WXS expands it back.
    Engine.advanceClock(s, { time: 7000, wall: WALL + 7000 })
    const vmRun = buildDrillViewModel({ session: s, config: cfg, auth: { status: 'allowed' }, activeMs: 7000 })
    assert.equal(vmRun.clockPanel.subText, '00:02')
    assert.equal(drillFmt.clockSubText(vmRun.clockPanel), '已过 00:02 · 点时钟切换正计时')
    assert.equal(drillFmt.clockSubText({ mode: 'remaining', subText: formatDurationMs(3600000, false) }), '已过 1:00:00 · 点时钟切换正计时')
    assert.equal(drillFmt.clockSubText({ mode: 'elapsed', subText: formatDurationMs(3600000, false) }), '剩余 1:00:00 · 点时钟切换倒计时')

    // RESTING keeps explicit roundLabel and subText.
    Engine.advanceClock(s, { time: 35000, wall: WALL + 35000 })
    const vmRest = buildDrillViewModel({ session: s, config: cfg, auth: { status: 'allowed' }, activeMs: 35000 })
    assert.equal(vmRest.focusLane.laneNo, 1)
    assert.equal(vmRest.clockPanel.roundLabel, '第1/2组已结束')
    assert.equal(vmRest.clockPanel.subText, '第2组即将开始')
    assert.equal(drillFmt.clockSubText(vmRest.clockPanel), '第2组即将开始')
    assert.equal(drillFmt.clockPeriodLabel(vmRest.clockPanel, vmRest.focusLane, vmRest.laneCards, vmRest.laneStrip), '00:30')

    // PAUSED retains WXS-derived period/round/subText/specText cleanly.
    Engine.advanceClock(s, { time: 52000, wall: WALL + 52000 })
    assert.equal(Engine.pauseSession(s, { activeMs: 52000, wallNow: WALL + 52000, reason: 'manual' }).ok, true)
    const vmPaused = buildDrillViewModel({ session: s, config: cfg, auth: { status: 'allowed' }, activeMs: 52000 })
    assert.equal(vmPaused.phase, 'PAUSED')
    assert.equal(drillFmt.clockPeriodLabel(vmPaused.clockPanel, vmPaused.focusLane, vmPaused.laneCards, vmPaused.laneStrip), '00:45.500')
    assert.equal(drillFmt.clockRoundLabel(vmPaused.clockPanel, vmPaused.focusLane, vmPaused.laneCards, vmPaused.laneStrip), '第1/2趟')
    assert.equal(drillFmt.clockSubText(vmPaused.clockPanel), '已过 00:02 · 点时钟切换正计时')
    assert.equal(drillFmt.focusSpecText(vmPaused.focusLane, vmPaused.laneCards, vmPaused.laneStrip), '50m 00:45.500 × 2 · 错峰0s')
  })
})

test('17-C Round 11: P2-07 clockSubText truncation guard, P2-08 focusSpecText field validation, non-first focus lane, and empty distance parity', async t => {
  const drillFmt = loadInlineDrillFmt()

  await t.test('P2-07: reject truncated/malformed compressed subText and preserve full texts', () => {
    const badSubTexts = ['00:2', '00:60', '0:05', '-00:10', '00:10x', '']
    const panels = [
      { mode: 'elapsed', modeLabel: '本趟正计时', periodLabel: '', roundLabel: '' },
      { mode: 'remaining', modeLabel: '本趟倒计时', periodLabel: '', roundLabel: '' },
      { mode: 'elapsed' },
      { mode: 'remaining' }
    ]
    for (const base of panels) {
      for (const bad of badSubTexts) {
        assert.equal(drillFmt.clockSubText({ ...base, subText: bad }), '', `must reject ${JSON.stringify(bad)} on ${JSON.stringify(base)}`)
      }
    }
    // Mismatched full text fed into compressed active clockPanel must also be rejected.
    assert.equal(drillFmt.clockSubText({
      mode: 'elapsed', modeLabel: '本趟正计时', periodLabel: '', roundLabel: '', subText: '第1组即将出发'
    }), '')
    assert.equal(drillFmt.clockSubText({
      mode: 'remaining', modeLabel: '本趟倒计时', periodLabel: '', roundLabel: '', subText: '第1组即将出发'
    }), '')

    // Positive controls: compressed valid times (elapsed, remaining, cross-hour).
    assert.equal(drillFmt.clockSubText({ mode: 'elapsed', modeLabel: '本趟正计时', periodLabel: '', roundLabel: '', subText: '00:45' }), '剩余 00:45 · 点时钟切换倒计时')
    assert.equal(drillFmt.clockSubText({ mode: 'remaining', modeLabel: '本趟倒计时', periodLabel: '', roundLabel: '', subText: '00:02' }), '已过 00:02 · 点时钟切换正计时')
    assert.equal(drillFmt.clockSubText({ mode: 'elapsed', modeLabel: '本趟正计时', periodLabel: '', roundLabel: '', subText: '1:00:00' }), '剩余 1:00:00 · 点时钟切换倒计时')
    assert.equal(drillFmt.clockSubText({ mode: 'remaining', modeLabel: '本趟倒计时', periodLabel: '', roundLabel: '', subText: '12:34:56' }), '已过 12:34:56 · 点时钟切换正计时')

    // Positive controls: PREPARING, RESTING timed/manual, FINISHED, and non-compressed full Chinese texts.
    assert.equal(drillFmt.clockSubText({ mode: 'elapsed', modeLabel: '准备倒计时', periodLabel: '', roundLabel: '第1组 · 50m 00:30', subText: '第1组即将出发' }), '第1组即将出发')
    assert.equal(drillFmt.clockSubText({ mode: 'elapsed', modeLabel: '组间休整倒计时', periodLabel: '', roundLabel: '第1/2组已结束', subText: '第2组即将开始' }), '第2组即将开始')
    assert.equal(drillFmt.clockSubText({ mode: 'elapsed', modeLabel: '组间休整（手动继续）', periodLabel: '', roundLabel: '第1/2组已结束', subText: '点击下方继续下一组' }), '点击下方继续下一组')
    assert.equal(drillFmt.clockSubText({ mode: 'elapsed', modeLabel: '总有效耗时', periodLabel: '', roundLabel: '', subText: '训练辅助记录，不计入正式成绩与 PB' }), '训练辅助记录，不计入正式成绩与 PB')
    assert.equal(drillFmt.clockSubText({ mode: 'elapsed', modeLabel: '本趟正计时', periodLabel: '00:30', roundLabel: '第1/2趟', subText: '剩余 00:29 · 点时钟切换倒计时' }), '剩余 00:29 · 点时钟切换倒计时')
    assert.equal(drillFmt.clockSubText({ mode: 'remaining', modeLabel: '本趟倒计时', periodLabel: '00:30', roundLabel: '第1/2趟', subText: '已过 00:01 · 点时钟切换正计时' }), '已过 00:01 · 点时钟切换正计时')
  })

  await t.test('P2-08: reject malformed compressed focusSpecText segments and preserve valid outputs', () => {
    const validCards = [
      { periodText: '', roundText: '' },
      { periodText: '', roundText: '' },
      { periodText: '', roundText: '' },
      { periodText: '', roundText: '' }
    ]
    const validStrip = { p: '45500|50500|55500|60500', s: 'G2 · R1/2;15519;0,0,0,0' }
    const badSpecs = [
      '50m |错峰',
      '50m |',
      '0m |错峰5s',
      '050m |错峰5s',
      '50m|错峰5s',
      '50mx |无错峰',
      'abc|错峰5s',
      '50m |错峰s',
      '50m |错峰05s',
      '50m |错峰-1s',
      '50m |错峰5x',
      '50m |错峰5s|extra',
      '50m |错峰301s',
      '|错峰301s',
      '50m |错峰999s',
      '|错峰999s',
      '',
      '50m ',
      '50m',
      '50m · ',
      '50m · 00:45',
      '50m · 00:45 · ',
      '50m · 00:45 · 错峰',
      '50m · 00:45 · 错峰301s',
      '50m 00:45 × 2 · 错峰',
      '50m 00:45 × 2 · 错峰301s',
      '00:45 × 2 · 错峰301s',
      '50m 00:04 × 2 · 错峰5s',
      '50m 60:00.001 × 2 · 错峰5s',
      '50m 00:45 × 0 · 错峰5s',
      '50m 00:45 × 100 · 错峰5s',
      '0m 00:45 × 2 · 错峰5s',
      '错峰301s',
      '错峰300s',
      'abc'
    ]
    for (const bad of badSpecs) {
      const out = drillFmt.focusSpecText({ laneNo: 1, specText: bad }, validCards, validStrip)
      assert.equal(out, '', `must reject ${JSON.stringify(bad)}`)
      assert.equal(out.includes('|'), false, `must not leak pipe for ${JSON.stringify(bad)}`)
    }

    assert.equal(drillFmt.focusSpecText({ laneNo: 1, specText: '|无错峰' }, validCards, validStrip), '00:45.500 × 2 · 无错峰')
    assert.equal(drillFmt.focusSpecText({ laneNo: 1, specText: '|错峰0s' }, validCards, validStrip), '00:45.500 × 2 · 错峰0s')
    assert.equal(drillFmt.focusSpecText({ laneNo: 1, specText: '|错峰5s' }, validCards, validStrip), '00:45.500 × 2 · 错峰5s')
    assert.equal(drillFmt.focusSpecText({ laneNo: 1, specText: '|错峰300s' }, validCards, validStrip), '00:45.500 × 2 · 错峰300s')
    assert.equal(drillFmt.focusSpecText({ laneNo: 1, specText: '50m |无错峰' }, validCards, validStrip), '50m 00:45.500 × 2 · 无错峰')
    assert.equal(drillFmt.focusSpecText({ laneNo: 1, specText: '50m |错峰5s' }, validCards, validStrip), '50m 00:45.500 × 2 · 错峰5s')
    assert.equal(drillFmt.focusSpecText({ laneNo: 1, specText: '50m |错峰300s' }, validCards, validStrip), '50m 00:45.500 × 2 · 错峰300s')
    assert.equal(drillFmt.focusSpecText({ laneNo: 1, specText: '1500m |错峰15s' }, validCards, validStrip), '1500m 00:45.500 × 2 · 错峰15s')
    assert.equal(drillFmt.focusSpecText({ laneNo: 1, specText: '50m 00:30 × 2 · 无错峰' }, validCards, validStrip), '50m 00:30 × 2 · 无错峰')
    assert.equal(drillFmt.focusSpecText({ laneNo: 1, specText: '00:30 × 2 · 无错峰' }, validCards, validStrip), '00:30 × 2 · 无错峰')

    // Real non-compressed view-model outputs (staggerMs=300000, no distance, 50m, decimal period, infinite reps) pass cleanly.
    const realCases = [
      { swimmerCount: 2, staggerMs: 300000, distanceMeters: 50, periodMs: 45500, repetitions: 2, expected: '50m 00:45.500 × 2 · 错峰300s' },
      { swimmerCount: 2, staggerMs: 300000, distanceMeters: null, periodMs: 45500, repetitions: null, expected: '00:45.500 × ∞ · 错峰300s' },
      { swimmerCount: 1, staggerMs: 300000, distanceMeters: null, periodMs: 60000, repetitions: 99, expected: '01:00 × 99 · 无错峰' },
      { swimmerCount: 2, staggerMs: 0, distanceMeters: 50, periodMs: 5000, repetitions: 1, expected: '50m 00:05 × 1 · 错峰0s' }
    ]
    for (const c of realCases) {
      let cfg = Config.createDefaultConfig()
      cfg.countdownSec = 0
      cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: c.swimmerCount, staggerMs: c.staggerMs })
      cfg = Config.updateSet(cfg, 0, { distanceMeters: c.distanceMeters, periodMs: c.periodMs, repetitions: c.repetitions, restMs: 0 })
      const s = Engine.createDrillSession({ id: '17c-r11-fullspec', owner: OWNER, config: cfg, wallNow: WALL })
      Engine.advanceClock(s, { time: 1000, wall: WALL + 1000 })
      const vm = buildDrillViewModel({ session: s, config: cfg, auth: { status: 'allowed' }, activeMs: 1000 })
      assert.equal(vm.focusLane.specText, c.expected)
      assert.equal(drillFmt.focusSpecText(vm.focusLane, vm.laneCards, vm.laneStrip), c.expected)
    }
  })

  await t.test('non-first focus lane (lane 2 and lane 3) tracks focus lane period, round, and specText', () => {
    let cfg = Config.createDefaultConfig()
    cfg.setSyncMode = 'independent'
    cfg.countdownSec = 0
    cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 4, staggerMs: 0 })
    cfg = Config.addLane(cfg, 1)
    cfg = Config.updateLaneSettings(cfg, 2, { swimmerCount: 1, staggerMs: 0 })
    cfg = Config.addLane(cfg, 2)
    cfg = Config.updateLaneSettings(cfg, 3, { swimmerCount: 3, staggerMs: 5000 })
    cfg = Config.addLane(cfg, 3)
    cfg = Config.updateLaneSettings(cfg, 4, { swimmerCount: 2, staggerMs: 0 })
    cfg = Config.updateSet(cfg, 0, { distanceMeters: 50, periodMs: 45500, repetitions: 2, restMs: 0 })
    cfg = Config.setLaneOverride(cfg, 0, 2, { periodMs: 50500, repetitions: 3 })
    cfg = Config.setLaneOverride(cfg, 0, 3, { periodMs: 55500, repetitions: null })
    cfg = Config.setLaneOverride(cfg, 0, 4, { periodMs: 60500, repetitions: 2 })
    const s = Engine.createDrillSession({ id: '17c-r11-focus', owner: OWNER, config: cfg, wallNow: WALL })
    Engine.advanceClock(s, { time: 1000, wall: WALL + 1000 })

    s.state.focusLaneNo = 2
    const vm2 = buildDrillViewModel({ session: s, config: cfg, auth: { status: 'allowed' }, activeMs: 1000 })
    assert.equal(vm2.focusLane.laneNo, 2)
    assert.equal(vm2.clockPanel.periodLabel, '')
    assert.equal(vm2.clockPanel.roundLabel, '')
    assert.equal(drillFmt.clockPeriodLabel(vm2.clockPanel, vm2.focusLane, vm2.laneCards, vm2.laneStrip), '00:50.500')
    assert.equal(drillFmt.clockRoundLabel(vm2.clockPanel, vm2.focusLane, vm2.laneCards, vm2.laneStrip), '第1/3趟')
    assert.equal(drillFmt.focusSpecText(vm2.focusLane, vm2.laneCards, vm2.laneStrip), '50m 00:50.500 × 3 · 无错峰')

    s.state.focusLaneNo = 3
    const vm3 = buildDrillViewModel({ session: s, config: cfg, auth: { status: 'allowed' }, activeMs: 1000 })
    assert.equal(vm3.focusLane.laneNo, 3)
    assert.equal(vm3.clockPanel.periodLabel, '')
    assert.equal(vm3.clockPanel.roundLabel, '')
    assert.equal(drillFmt.clockPeriodLabel(vm3.clockPanel, vm3.focusLane, vm3.laneCards, vm3.laneStrip), '00:55.500')
    assert.equal(drillFmt.clockRoundLabel(vm3.clockPanel, vm3.focusLane, vm3.laneCards, vm3.laneStrip), '第1/∞趟')
    assert.equal(drillFmt.focusSpecText(vm3.focusLane, vm3.laneCards, vm3.laneStrip), '50m 00:55.500 × ∞ · 错峰5s')
  })

  await t.test('empty distanceMeters renders identically across compressed and non-compressed modes', () => {
    for (const [swimmerCount, staggerMs, expectedStagger] of [[1, 0, '无错峰'], [3, 5000, '错峰5s']]) {
      const expected = `00:45.500 × 2 · ${expectedStagger}`

      // Compressed 4-lane
      let cfg4 = Config.createDefaultConfig()
      cfg4.countdownSec = 0
      cfg4 = Config.updateLaneSettings(cfg4, 1, { swimmerCount, staggerMs })
      for (let i = 1; i < 4; i++) cfg4 = Config.addLane(cfg4, i)
      cfg4 = Config.updateSet(cfg4, 0, { distanceMeters: null, periodMs: 45500, repetitions: 2, restMs: 0 })
      const s4 = Engine.createDrillSession({ id: '17c-r11-nodist-4', owner: OWNER, config: cfg4, wallNow: WALL })
      Engine.advanceClock(s4, { time: 1000, wall: WALL + 1000 })
      const vm4 = buildDrillViewModel({ session: s4, config: cfg4, auth: { status: 'allowed' }, activeMs: 1000 })
      assert.equal(vm4.focusLane.specText, `|${expectedStagger}`)
      assert.equal(drillFmt.focusSpecText(vm4.focusLane, vm4.laneCards, vm4.laneStrip), expected)

      // Non-compressed 1-lane
      let cfg1 = Config.createDefaultConfig()
      cfg1.countdownSec = 0
      cfg1 = Config.updateLaneSettings(cfg1, 1, { swimmerCount, staggerMs })
      cfg1 = Config.updateSet(cfg1, 0, { distanceMeters: null, periodMs: 45500, repetitions: 2, restMs: 0 })
      const s1 = Engine.createDrillSession({ id: '17c-r11-nodist-1', owner: OWNER, config: cfg1, wallNow: WALL })
      Engine.advanceClock(s1, { time: 1000, wall: WALL + 1000 })
      const vm1 = buildDrillViewModel({ session: s1, config: cfg1, auth: { status: 'allowed' }, activeMs: 1000 })
      assert.equal(vm1.focusLane.specText.includes('|'), false)
      assert.equal(drillFmt.focusSpecText(vm1.focusLane, vm1.laneCards, vm1.laneStrip), expected)
    }

    // Non-compressed 2-lane 1/1 (useClockDerived === false)
    let cfg11 = Config.createDefaultConfig()
    cfg11.countdownSec = 0
    cfg11 = Config.updateLaneSettings(cfg11, 1, { swimmerCount: 1, staggerMs: 0 })
    cfg11 = Config.addLane(cfg11, 1)
    cfg11 = Config.updateSet(cfg11, 0, { distanceMeters: null, periodMs: 45500, repetitions: 2, restMs: 0 })
    const s11 = Engine.createDrillSession({ id: '17c-r11-nodist-11', owner: OWNER, config: cfg11, wallNow: WALL })
    Engine.advanceClock(s11, { time: 1000, wall: WALL + 1000 })
    const vm11 = buildDrillViewModel({ session: s11, config: cfg11, auth: { status: 'allowed' }, activeMs: 1000 })
    assert.equal(vm11.focusLane.useClockDerived, false)
    assert.equal(vm11.focusLane.specText.includes('|'), false)
    assert.equal(drillFmt.focusSpecText(vm11.focusLane, vm11.laneCards, vm11.laneStrip), '00:45.500 × 2 · 无错峰')
  })
})

// --- v2.0.18: Multi-Lane Clock Plan Scope, Narrow-Screen Layout Guards & Cross-Distance 50ms Budget Matrix ---

test('v2.0.18 Task 1: clock plan scope, focus DONE, cross-set undo skip target, and per-lane touch candidates across 1-4 lanes', async t => {
  const drillFmt = loadInlineDrillFmt()
  const wxml = fs.readFileSync(path.join(__dirname, '../../miniprogram/training-assistant/pages/drill/drill.wxml'), 'utf8')

  const evalMustache = (expr, ctx) => {
    const keys = Object.keys(ctx)
    return new Function(...keys, `return (${expr})`)(...keys.map(k => ctx[k]))
  }

  // Extract real WXML bindings for clock header, priority tag, skip button, and skip target banner.
  const clockWrapMatch = wxml.match(/<view class="drill-clock-label-wrap">([\s\S]*?)<\/view>/)
  assert.ok(clockWrapMatch, 'drill-clock-label-wrap must exist in drill.wxml')
  const scopeTags = [...clockWrapMatch[1].matchAll(/<text\s+(wx:if|wx:elif)="\{\{([^"]+)\}\}"\s+class="([^"]*drill-clock-scope[^"]*)">([\s\S]*?)<\/text>/g)]
  assert.ok(scopeTags.length >= 3, 'clock scope prefix nodes must exist')
  const labelTagMatch = clockWrapMatch[1].match(/<text class="drill-clock-label">([\s\S]*?)<\/text>/)
  assert.ok(labelTagMatch, 'drill-clock-label must exist')

  const priorityTagMatch = wxml.match(/<text\s+wx:if="\{\{([^"]+)\}\}"\s+class="drill-mini-target-tag">([\s\S]*?)<\/text>/)
  assert.ok(priorityTagMatch, 'drill-mini-target-tag must exist')
  const skipBtnMatch = wxml.match(/bindtap="onSkipCandidate">([\s\S]*?)<\/button>/)
  assert.ok(skipBtnMatch, 'onSkipCandidate button must exist')
  const skipBannerMatch = wxml.match(/<view\s+wx:if="\{\{([^"]+)\}\}"\s+class="drill-skip-target-banner"[^>]*>([\s\S]*?)<\/view>/)
  assert.ok(skipBannerMatch, 'drill-skip-target-banner must exist')

  const renderMustacheTemplate = (tpl, ctx) => tpl.replace(/\{\{([\s\S]*?)\}\}/g, (_m, expr) => {
    const v = evalMustache(expr.trim(), ctx)
    return v === undefined || v === null ? '' : String(v)
  })

  const renderClockHeader = vm => {
    const ctx = {
      multiLane: vm.multiLane,
      phase: vm.phase,
      clockPanel: vm.clockPanel,
      focusLane: vm.focusLane,
      laneCards: vm.laneCards,
      laneStrip: vm.laneStrip,
      drillFmt
    }
    let prefix = ''
    let scopeClass = ''
    for (const [, , cond, cls, body] of scopeTags) {
      if (evalMustache(cond, ctx)) {
        prefix = renderMustacheTemplate(body, ctx)
        scopeClass = cls
        break
      }
    }
    const label = renderMustacheTemplate(labelTagMatch[1], ctx)
    return { prefix, scopeClass, label, full: prefix ? `${prefix} · ${label}` : label }
  }

  const renderPriorityTag = (vm, idx) => {
    const ctx = {
      item: vm.laneCards[idx],
      index: idx,
      laneCards: vm.laneCards,
      laneStrip: vm.laneStrip,
      topBar: vm.topBar,
      drillFmt
    }
    if (!evalMustache(priorityTagMatch[1], ctx)) return ''
    return renderMustacheTemplate(priorityTagMatch[2], ctx)
  }

  const renderSkipLabel = vm => renderMustacheTemplate(skipBtnMatch[1], {
    dock: vm.dock,
    multiLane: vm.multiLane,
    topBar: vm.topBar,
    focusLane: vm.focusLane
  })

  const renderSkipBanner = vm => {
    const ctx = { dock: vm.dock }
    if (!evalMustache(skipBannerMatch[1], ctx)) return ''
    return renderMustacheTemplate(skipBannerMatch[2].replace(/<[^>]+>/g, ''), ctx).replace(/\s+/g, ' ').trim()
  }

  await t.test('stagger_30s_5s_at_31s_clock_R2_vs_swimmer2_R1', () => {
    let cfg = Config.createDefaultConfig()
    cfg.countdownSec = 0
    cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 3, staggerMs: 5000 })
    cfg = Config.addLane(cfg, 1)
    cfg = Config.updateSet(cfg, 0, { distanceMeters: 50, periodMs: 30000, repetitions: 4, restMs: 0 })
    const s = Engine.createDrillSession({ id: 'v2018-t1-31s', owner: OWNER, config: cfg, wallNow: WALL })
    Engine.advanceClock(s, { time: 25000, wall: WALL + 25000 })
    // Swimmer 1 in Lane 1 completes R1 at 25s; Swimmer 2 departed at 5s (deadline 35s) and is still on R1 at 31s!
    assert.equal(Engine.recordTouch(s, { time: 25000, wall: WALL + 25000 }, { laneNo: 1, slotNo: 1 }).ok, true)
    Engine.advanceClock(s, { time: 31000, wall: WALL + 31000 })

    const vm = buildDrillViewModel({ session: s, config: cfg, auth: { status: 'allowed' }, activeMs: 31000, maySeeName: () => false, padLayout: 'per_lane' })
    assert.equal(vm.clockPanel.modeLabel, '本趟正计时', 'internal modeLabel value must stay unchanged for WXS')
    assert.equal(vm.clockPanel.focusState, 'active')
    assert.equal(drillFmt.clockRoundLabel(vm.clockPanel, vm.focusLane, vm.laneCards, vm.laneStrip), '第2/4趟')
    const hdr = renderClockHeader(vm)
    assert.equal(hdr.prefix, '1道计划')
    assert.equal(hdr.label, '本趟正计时 · 第2/4趟')
    assert.equal(hdr.full, '1道计划 · 本趟正计时 · 第2/4趟')
    assert.equal(drillFmt.padCandText(vm.dock.lanePads[0], vm.laneCards[0], vm.laneStrip, vm.dock.ps, 0, 2), '2号 · R1')
    assert.equal(drillFmt.padCandText(vm.dock.lanePads[1], vm.laneCards[1], vm.laneStrip, vm.dock.ps, 1, 2), '1号 · R1')
  })

  await t.test('different_focus_lanes_independent_periods_and_non_focus_touch_no_jump', async st => {
    const env = mountDrill(st, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'] })
    env.page.onShow()
    await flush()
    env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'setSyncMode', value: 'independent' } } })
    env.page.onChangeSwimmerCount({ currentTarget: { dataset: { delta: -1 } } }) // L1: 3
    env.page.onSetStagger({ currentTarget: { dataset: { value: 5000 } } })
    env.page.onAddLane() // L2: 3
    env.page.onSetPeriod({ currentTarget: { dataset: { value: 30000 } } })
    env.page.onChangeReps({ currentTarget: { dataset: { delta: -6 } } }) // 4 reps
    env.page._config = Config.setLaneOverride(env.page._config, 0, 2, { periodMs: 45000 })
    env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
    env.page.onStartDrill()

    env.advance(31000)
    assert.equal(env.page.data.focusLane.laneNo, 1)
    assert.equal(renderClockHeader(env.page.data).full, '1道计划 · 本趟正计时 · 第2/4趟')
    assert.equal(drillFmt.clockPeriodLabel(env.page.data.clockPanel, env.page.data.focusLane, env.page.data.laneCards, env.page.data.laneStrip), '00:30')

    // Touch Lane 2 pad (non-focus lane) -> records Lane 2 without jumping focusLaneNo!
    env.page.onLanePadTouchStart(makeLaneTouchEvent(2, [{ identifier: 101, clientX: 280, clientY: 700 }]))
    env.page.onLanePadTouchEnd(makeLaneTouchEvent(2, [{ identifier: 101, clientX: 280, clientY: 700 }], []))
    assert.equal(env.page._session.records.length, 1)
    assert.equal(env.page._session.records[0].laneNo, 2)
    assert.equal(env.page._session.state.focusLaneNo, 1, 'non-focus pad touch must never jump focus lane')
    assert.equal(env.page.data.focusLane.laneNo, 1)
    assert.equal(renderClockHeader(env.page.data).prefix, '1道计划')
    assert.equal(drillFmt.padCandText(env.page.data.dock.lanePads[1], env.page.data.laneCards[1], env.page.data.laneStrip, env.page.data.dock.ps, 1, 2), '2号 · R1')

    // Explicitly switch focus to Lane 2 -> clock follows Lane 2 independent 45s period (R1/4)!
    env.page.onSelectFocusLane({ currentTarget: { dataset: { lane: 2 } } })
    assert.equal(env.page.data.focusLane.laneNo, 2)
    assert.equal(renderClockHeader(env.page.data).full, '2道计划 · 本趟正计时 · 第1/4趟')
    assert.equal(drillFmt.clockPeriodLabel(env.page.data.clockPanel, env.page.data.focusLane, env.page.data.laneCards, env.page.data.laneStrip), '00:45')
    env.page.onUnload()
  })

  await t.test('cross_set_carryover_R1_G1_visible_named_and_unnamed', () => {
    const names = ['爱新觉罗慕容雪晴', '赫舍里氏长空月华']
    for (const named of [true, false]) {
      let cfg = Config.createDefaultConfig()
      cfg.countdownSec = 0
      cfg.graceMs = 10000
      cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 2, staggerMs: 0 })
      cfg = Config.addLane(cfg, 1)
      cfg = Config.updateSet(cfg, 0, { distanceMeters: 50, periodMs: 30000, repetitions: 1, restMs: 0 })
      cfg = Config.addSet(cfg, 0)
      cfg = Config.updateSet(cfg, 1, { distanceMeters: 100, periodMs: 45000, repetitions: 2, restMs: 0 })
      if (named) {
        cfg = Config.assignSwimmerToSlot(cfg, 1, 1, { id: 'sw-c1', name: names[0], teamId: 't-1' }).config
        cfg = Config.assignSwimmerToSlot(cfg, 2, 1, { id: 'sw-c2', name: names[1], teamId: 't-1' }).config
      }
      const s = Engine.createDrillSession({ id: 'v2018-carry-' + named, owner: OWNER, config: cfg, wallNow: WALL })
      Engine.advanceClock(s, { time: 31000, wall: WALL + 31000 })
      const vm = buildDrillViewModel({ session: s, config: cfg, auth: { status: 'allowed' }, activeMs: 31000, maySeeName: () => named, padLayout: 'per_lane' })
      assert.equal(renderClockHeader(vm).full, '1道计划 · 本趟正计时 · 第1/2趟')
      const expected0 = (named ? names[0] : '1号') + ' · R1(G1)'
      const expected1 = (named ? names[1] : '1号') + ' · R1(G1)'
      assert.equal(drillFmt.padCandText(vm.dock.lanePads[0], vm.laneCards[0], vm.laneStrip, vm.dock.ps, 0, 2), expected0)
      assert.equal(drillFmt.padCandText(vm.dock.lanePads[1], vm.laneCards[1], vm.laneStrip, vm.dock.ps, 1, 2), expected1)
    }
  })

  await t.test('phases_PREPARING_RESTING_PAUSED_FINISHED_and_single_lane_clean_headers', () => {
    for (const laneCount of [1, 2]) {
      let cfg = Config.createDefaultConfig()
      cfg.countdownSec = 5
      cfg.graceMs = 10000
      cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 3, staggerMs: 5000 })
      if (laneCount === 2) cfg = Config.addLane(cfg, 1)
      cfg = Config.updateSet(cfg, 0, { distanceMeters: 50, periodMs: 30000, repetitions: 1, restMs: 20000 })
      cfg = Config.addSet(cfg, 0)
      cfg = Config.updateSet(cfg, 1, { distanceMeters: 50, periodMs: 30000, repetitions: 2, restMs: 0 })
      const s = Engine.createDrillSession({ id: 'v2018-phase-' + laneCount, owner: OWNER, config: cfg, wallNow: WALL })

      // 1. PREPARING: no plan prefix or lane prefix.
      const vmPrep = buildDrillViewModel({ session: s, config: cfg, auth: { status: 'allowed' }, activeMs: 2000, padLayout: 'per_lane' })
      assert.equal(vmPrep.phase, 'PREPARING')
      assert.equal(vmPrep.clockPanel.focusState, '')
      assert.equal(renderClockHeader(vmPrep).prefix, '')
      assert.equal(renderClockHeader(vmPrep).full, '准备倒计时 · 第1组 · 50m 00:30')

      // 2. PAUSED during PREPARING: no plan prefix.
      const sPrepPause = structuredClone(s)
      Engine.pauseSession(sPrepPause, { activeMs: 2000, wallNow: WALL + 2000, reason: 'manual' })
      const vmPrepPause = buildDrillViewModel({ session: sPrepPause, config: cfg, auth: { status: 'allowed' }, activeMs: 2000, padLayout: 'per_lane' })
      assert.equal(vmPrepPause.phase, 'PAUSED')
      assert.equal(renderClockHeader(vmPrepPause).prefix, '')
      assert.equal(renderClockHeader(vmPrepPause).full, '准备倒计时 · 第1组 · 50m 00:30')

      // 3. RUNNING: single-lane has no "1道" prefix; multi-lane shows "1道计划".
      Engine.advanceClock(s, { time: 10000, wall: WALL + 10000 })
      const vmRun = buildDrillViewModel({ session: s, config: cfg, auth: { status: 'allowed' }, activeMs: 10000, padLayout: 'per_lane' })
      assert.equal(vmRun.phase, 'RUNNING')
      if (laneCount === 1) {
        assert.equal(vmRun.multiLane, false)
        assert.equal(renderClockHeader(vmRun).prefix, '计划')
        assert.equal(renderClockHeader(vmRun).full.includes('1道'), false, 'single-lane must not show redundant multi-lane prefix')
        assert.equal(renderSkipLabel(vmRun), '跳过此人')
      } else {
        assert.equal(vmRun.multiLane, true)
        assert.equal(renderClockHeader(vmRun).prefix, '1道计划')
        assert.equal(renderClockHeader(vmRun).full, '1道计划 · 本趟正计时 · 第1/1趟')
        assert.equal(renderSkipLabel(vmRun), '跳过优先')
      }

      // 4. RESTING (synchronized all lanes resting): no plan prefix or redundant lane prefix.
      Engine.advanceClock(s, { time: 50000, wall: WALL + 50000 })
      const vmRest = buildDrillViewModel({ session: s, config: cfg, auth: { status: 'allowed' }, activeMs: 50000, padLayout: 'per_lane' })
      assert.equal(vmRest.phase, 'RESTING')
      assert.equal(vmRest.clockPanel.focusState, '')
      assert.equal(renderClockHeader(vmRest).prefix, '')
      assert.equal(renderClockHeader(vmRest).full, '组间休整倒计时 · 第1/2组已结束')

      // 5. PAUSED during synchronized RESTING: no plan prefix.
      const sRestPause = structuredClone(s)
      Engine.pauseSession(sRestPause, { activeMs: 50000, wallNow: WALL + 50000, reason: 'manual' })
      const vmRestPause = buildDrillViewModel({ session: sRestPause, config: cfg, auth: { status: 'allowed' }, activeMs: 50000, padLayout: 'per_lane' })
      assert.equal(vmRestPause.phase, 'PAUSED')
      assert.equal(renderClockHeader(vmRestPause).prefix, '')
      assert.equal(renderClockHeader(vmRestPause).full, '组间休整倒计时 · 第1/2组已结束')

      // 6. PAUSED during active Set 2 RUNNING: preserves clear scope without misleading countdown text.
      Engine.advanceClock(s, { time: 70000, wall: WALL + 70000 })
      Engine.pauseSession(s, { activeMs: 70000, wallNow: WALL + 70000, reason: 'manual' })
      const vmRunPause = buildDrillViewModel({ session: s, config: cfg, auth: { status: 'allowed' }, activeMs: 70000, padLayout: 'per_lane' })
      assert.equal(vmRunPause.phase, 'PAUSED')
      assert.equal(renderClockHeader(vmRunPause).prefix, laneCount === 1 ? '计划' : '1道计划')

      // 7. FINISHED: settlement visible, modeLabel === '总有效耗时', no trailing separator or plan prefix.
      Engine.finishSession(s, { activeMs: 70000, wallNow: WALL + 70000 })
      const vmFin = buildDrillViewModel({ session: s, config: cfg, auth: { status: 'allowed' }, activeMs: 70000, padLayout: 'per_lane' })
      assert.equal(vmFin.phase, 'FINISHED')
      assert.equal(vmFin.settlement.visible, true)
      assert.equal(renderClockHeader(vmFin).prefix, '')
      assert.equal(renderClockHeader(vmFin).full, '总有效耗时')
    }

    // Independent mode: Lane 1 manual rest while Lane 2 running (and when paused) -> shows "1道" without "计划" or orphaned separator.
    let cfgInd = Config.createDefaultConfig()
    cfgInd.setSyncMode = 'independent'
    cfgInd.countdownSec = 0
    cfgInd = Config.updateLaneSettings(cfgInd, 1, { swimmerCount: 1, staggerMs: 0 })
    cfgInd = Config.addLane(cfgInd, 1)
    cfgInd = Config.updateSet(cfgInd, 0, { periodMs: 20000, repetitions: 1, restMs: null })
    cfgInd = Config.addSet(cfgInd, 0)
    cfgInd = Config.updateSet(cfgInd, 1, { periodMs: 30000, repetitions: 1, restMs: 0 })
    cfgInd = Config.setLaneOverride(cfgInd, 0, 2, { periodMs: 40000 })
    const sInd = Engine.createDrillSession({ id: 'v2018-ind-rest', owner: OWNER, config: cfgInd, wallNow: WALL })
    Engine.advanceClock(sInd, { time: 25000, wall: WALL + 25000 })
    const vmIndRest = buildDrillViewModel({ session: sInd, config: cfgInd, auth: { status: 'allowed' }, activeMs: 25000, padLayout: 'per_lane' })
    assert.equal(vmIndRest.phase, 'RUNNING')
    assert.equal(vmIndRest.clockPanel.focusState, 'resting_solo')
    const indHdr = renderClockHeader(vmIndRest)
    assert.equal(indHdr.prefix, '1道')
    assert.equal(indHdr.label, '组间休整（手动继续） · 第1/2组已结束')
    assert.equal(indHdr.prefix.includes('计划'), false)
    assert.equal(indHdr.prefix.includes('·'), false)

    Engine.pauseSession(sInd, { activeMs: 25000, wallNow: WALL + 25000, reason: 'manual' })
    const vmIndRestPause = buildDrillViewModel({ session: sInd, config: cfgInd, auth: { status: 'allowed' }, activeMs: 25000, padLayout: 'per_lane' })
    assert.equal(vmIndRestPause.clockPanel.focusState, 'resting_solo')
    assert.equal(renderClockHeader(vmIndRestPause).prefix, '1道')
  })

  await t.test('P1_03_independent_focus_lane_DONE_while_other_running_paused_and_resumed_no_plan_prefix', () => {
    let cfg = Config.createDefaultConfig()
    cfg.setSyncMode = 'independent'
    cfg.countdownSec = 0
    cfg.graceMs = 10000
    cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 2, staggerMs: 0 })
    cfg = Config.addLane(cfg, 1)
    cfg = Config.updateLaneSettings(cfg, 2, { swimmerCount: 2, staggerMs: 0 })
    cfg = Config.updateSet(cfg, 0, { distanceMeters: 50, periodMs: 20000, repetitions: 1, restMs: 0 })
    cfg = Config.setLaneOverride(cfg, 0, 2, { periodMs: 60000 })

    const s = Engine.createDrillSession({ id: 'v2018-p1-03-done', owner: OWNER, config: cfg, wallNow: WALL })
    Engine.advanceClock(s, { time: 15000, wall: WALL + 15000 })
    assert.equal(Engine.recordTouch(s, { time: 15000, wall: WALL + 15000 }, { laneNo: 1, slotNo: 1 }).ok, true)
    assert.equal(Engine.recordTouch(s, { time: 15500, wall: WALL + 15500 }, { laneNo: 1, slotNo: 2 }).ok, true)
    Engine.advanceClock(s, { time: 21000, wall: WALL + 21000 })

    // Lane 1 has finished (DONE) while Lane 2 is still ACTIVE, keeping session phase === 'RUNNING'.
    assert.equal(s.state.phase, 'RUNNING')
    assert.equal(s.state.lanes[0].lanePhase, 'DONE')
    assert.equal(s.state.lanes[1].lanePhase, 'ACTIVE')
    assert.equal(s.state.focusLaneNo, 1)

    const vmDoneRun = buildDrillViewModel({ session: s, config: cfg, auth: { status: 'allowed' }, activeMs: 21000, padLayout: 'per_lane' })
    assert.equal(vmDoneRun.clockPanel.focusState, 'done')
    assert.equal(vmDoneRun.clockPanel.modeLabel, '本趟正计时', 'must preserve clockPanel.modeLabel contract for WXS')
    assert.equal(drillFmt.clockRoundLabel(vmDoneRun.clockPanel, vmDoneRun.focusLane, vmDoneRun.laneCards, vmDoneRun.laneStrip), '第1/1趟')
    const hdrRun = renderClockHeader(vmDoneRun)
    assert.equal(hdrRun.prefix, '1道已完赛')
    assert.equal(hdrRun.scopeClass.includes('drill-clock-scope-done'), true)
    assert.equal(hdrRun.prefix.includes('计划'), false, 'DONE focus lane must NEVER display 计划 prefix while other lane runs')
    assert.equal(hdrRun.full.includes('计划'), false)

    // Steady 50ms tick while focus lane is DONE emits 0B delta on clockPanel.focusState.
    const vmDoneRun2 = buildDrillViewModel({ session: s, config: cfg, auth: { status: 'allowed' }, activeMs: 21050, padLayout: 'per_lane' })
    const tickPatch = diffViewModel(vmDoneRun, vmDoneRun2)
    assert.equal(Object.prototype.hasOwnProperty.call(tickPatch, 'clockPanel.focusState'), false)

    // Pause while Lane 1 is DONE -> must STILL avoid 计划 prefix.
    assert.equal(Engine.pauseSession(s, { activeMs: 22000, wallNow: WALL + 22000, reason: 'manual' }).ok, true)
    const vmDonePaused = buildDrillViewModel({ session: s, config: cfg, auth: { status: 'allowed' }, activeMs: 22000, padLayout: 'per_lane' })
    assert.equal(vmDonePaused.phase, 'PAUSED')
    assert.equal(vmDonePaused.clockPanel.focusState, 'done')
    const hdrPaused = renderClockHeader(vmDonePaused)
    assert.equal(hdrPaused.prefix, '1道已完赛')
    assert.equal(hdrPaused.full.includes('计划'), false, 'DONE focus lane must NEVER display 计划 prefix when PAUSED')

    // Resume -> still DONE on focus Lane 1, no 计划 prefix.
    assert.equal(Engine.resumeSession(s, { wallNow: WALL + 25000 }).ok, true)
    Engine.advanceClock(s, { time: 23000, wall: WALL + 26000 })
    const vmDoneResumed = buildDrillViewModel({ session: s, config: cfg, auth: { status: 'allowed' }, activeMs: 23000, padLayout: 'per_lane' })
    assert.equal(vmDoneResumed.phase, 'RUNNING')
    assert.equal(vmDoneResumed.clockPanel.focusState, 'done')
    assert.equal(renderClockHeader(vmDoneResumed).prefix, '1道已完赛')
    assert.equal(renderClockHeader(vmDoneResumed).full.includes('计划'), false)

    // Switch focus to Lane 2 (still ACTIVE) -> accurately shows 2道计划.
    s.state.focusLaneNo = 2
    const vmL2 = buildDrillViewModel({ session: s, config: cfg, auth: { status: 'allowed' }, activeMs: 23000, padLayout: 'per_lane' })
    assert.equal(vmL2.clockPanel.focusState, 'active')
    assert.equal(renderClockHeader(vmL2).prefix, '2道计划')
  })

  await t.test('P1_04_cross_set_undo_pool_priority_vs_lane_candidate_divergence_and_privacy', async st => {
    const roster = [{ _id: 'sw-p104-2', name: '机密泳者乙', teamId: 't-1', status: 'active' }]
    let cfg = Config.createDefaultConfig()
    cfg.countdownSec = 0
    cfg.graceMs = 10000
    cfg.touchScope = 'all_lanes'
    cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 2, staggerMs: 0 })
    cfg = Config.addLane(cfg, 1)
    cfg = Config.updateLaneSettings(cfg, 2, { swimmerCount: 1, staggerMs: 0 })
    cfg = Config.updateSet(cfg, 0, { distanceMeters: 50, periodMs: 60000, repetitions: 1, restMs: 0 })
    cfg = Config.addSet(cfg, 0)
    cfg = Config.updateSet(cfg, 1, { distanceMeters: 100, periodMs: 25000, repetitions: 1, restMs: 0 })
    cfg = Config.setLaneOverride(cfg, 0, 2, { periodMs: 90000 })
    cfg = Config.setLaneOverride(cfg, 1, 2, { periodMs: 90000 })
    cfg = Config.assignSwimmerToSlot(cfg, 1, 2, { id: 'sw-p104-2', name: '机密泳者乙', teamId: 't-1' }).config

    const s = Engine.createDrillSession({ id: 'v2018-p1-04-div', owner: OWNER, config: cfg, wallNow: WALL })
    Engine.advanceClock(s, { time: 20000, wall: WALL + 20000 })
    assert.equal(Engine.recordTouch(s, { time: 20000, wall: WALL + 20000 }, { laneNo: 1, slotNo: 1 }).ok, true)
    assert.equal(Engine.recordTouch(s, { time: 21000, wall: WALL + 21000 }, { laneNo: 1, slotNo: 2 }).ok, true)
    // Manually enter Set 2 early at 30000ms (G2 deadline = 55000ms < G1 deadline = 60000ms), then undo slot 2's G1 R1 at 35000ms!
    Engine.advanceClock(s, { time: 30000, wall: WALL + 30000 })
    assert.equal(Engine.advanceToNextSet(s, 30000, WALL + 30000).ok, true)
    Engine.advanceClock(s, { time: 35000, wall: WALL + 35000 })
    assert.equal(Engine.undoLastRecord(s, 35000, WALL + 35000, { laneNo: null }).ok, true)

    // Verify genuine engine divergence inside Lane 1: lane default is slot 1 (G2 R1, deadline 55s), pool default is slot 2 (G1 R1 carryover, ETA 48s).
    const pool = Records.evaluatePoolCandidates(s, 35000)
    assert.equal(pool.laneEvaluations[0].defaultCandidate.slotNo, 1)
    assert.equal(pool.laneEvaluations[0].defaultCandidate.setNo, 2)
    assert.equal(pool.poolDefaultCandidate.laneNo, 1)
    assert.equal(pool.poolDefaultCandidate.slotNo, 2)
    assert.equal(pool.poolDefaultCandidate.setNo, 1)
    assert.equal(pool.poolDefaultCandidate.isCarryover, true)
    assert.notEqual(pool.poolDefaultCandidate.attemptKey, pool.laneEvaluations[0].defaultCandidate.attemptKey)

    // 1. Unverified athlete MUST redact to "1道 2号 · R1(G1)" with zero name leak.
    const vmUnverified = buildDrillViewModel({ session: s, config: cfg, auth: { status: 'allowed' }, activeMs: 35000, maySeeName: () => false, padLayout: 'per_lane' })
    assert.equal(vmUnverified.dock.skipTargetHint, '1道 2号 · R1(G1)')
    assert.equal(JSON.stringify(vmUnverified).includes('机密泳者乙'), false)
    assert.equal(renderSkipBanner(vmUnverified), '全池优先跳过目标： 1道 2号 · R1(G1)')
    assert.ok(vmUnverified.dock.skipAttemptKey.includes(':L1:S2:R1'))

    // 2. Verified athlete displays real name in skipTargetHint.
    const vmVerified = buildDrillViewModel({ session: s, config: cfg, auth: { status: 'allowed' }, activeMs: 35000, maySeeName: () => true, padLayout: 'per_lane' })
    assert.equal(vmVerified.dock.skipTargetHint, '1道 机密泳者乙 · R1(G1)')
    assert.equal(renderSkipBanner(vmVerified), '全池优先跳过目标： 1道 机密泳者乙 · R1(G1)')

    // 3. Ordinary 50ms tick during divergence keeps dock delta strictly 0B.
    const vmVerifiedNext = buildDrillViewModel({ session: s, config: cfg, auth: { status: 'allowed' }, activeMs: 35050, maySeeName: () => true, padLayout: 'per_lane' })
    const tickPatch = diffViewModel(vmVerified, vmVerifiedNext)
    const tickDockKeys = Object.keys(tickPatch).filter(k => k === 'dock' || k.startsWith('dock.'))
    assert.deepEqual(tickDockKeys, [], 'ordinary 50ms tick during skip divergence must emit 0B dock delta')

    // 4. Mounted end-to-end: tapping onSkipCandidate skips slot 2 (G1 R1) matching skipTargetHint, clears banner, and onHide scrubs PII.
    const env = mountDrill(st, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'], roster })
    env.page.onShow()
    await flush()
    env.page._config = structuredClone(cfg)
    env.page._verifiedAthletes.set('sw-p104-2', { teamId: 't-1', name: '机密泳者乙', authRound: env.page._authRound })
    env.page.onStartDrill()
    env.advance(20000)
    assert.equal(Engine.recordTouch(env.page._session, { time: 20000, wall: WALL + 20000 }, { laneNo: 1, slotNo: 1 }).ok, true)
    assert.equal(Engine.recordTouch(env.page._session, { time: 21000, wall: WALL + 21000 }, { laneNo: 1, slotNo: 2 }).ok, true)
    env.advance(10000)
    assert.equal(Engine.advanceToNextSet(env.page._session, 30000, WALL + 30000).ok, true)
    env.advance(5000)
    env.page.onUndo()
    assert.equal(env.page.data.dock.skipTargetHint, '1道 机密泳者乙 · R1(G1)')

    // Hide scrubs skipTargetHint with zero name residue.
    env.page.onHide()
    assert.equal(JSON.stringify(env.page.data).includes('机密泳者乙'), false)
    env.page.onShow()
    await flush()
    env.page._verifiedAthletes.set('sw-p104-2', { teamId: 't-1', name: '机密泳者乙', authRound: env.page._authRound })
    env.page.onResume()
    assert.equal(env.page.data.dock.skipTargetHint, '1道 机密泳者乙 · R1(G1)')

    // Clicking Skip actually skips slot 2 (G1 R1) and divergence banner disappears!
    env.page.onSkipCandidate({ currentTarget: { dataset: { attemptKey: env.page.data.dock.skipAttemptKey } } })
    const skippedRec = env.page._session.records.find(r => r.status === 'SKIPPED')
    assert.ok(skippedRec, 'onSkipCandidate must record SKIPPED')
    assert.equal(skippedRec.laneNo, 1)
    assert.equal(skippedRec.slotNo, 2)
    assert.equal(skippedRec.setNo, 1)
    assert.equal(env.page.data.dock.skipTargetHint, '', 'once diverged target is skipped, banner must clear')
    env.page.onUnload()
  })

  await t.test('P2_01_manual_pause_clears_skipTargetHint_and_resume_restores', async st => {
    const roster = [{ _id: 'sw-p201-2', name: '机密暂停甲', teamId: 't-1', status: 'active' }]
    let cfg = Config.createDefaultConfig()
    cfg.countdownSec = 0
    cfg.graceMs = 10000
    cfg.touchScope = 'all_lanes'
    cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 2, staggerMs: 0 })
    cfg = Config.addLane(cfg, 1)
    cfg = Config.updateLaneSettings(cfg, 2, { swimmerCount: 1, staggerMs: 0 })
    cfg = Config.updateSet(cfg, 0, { distanceMeters: 50, periodMs: 60000, repetitions: 1, restMs: 0 })
    cfg = Config.addSet(cfg, 0)
    cfg = Config.updateSet(cfg, 1, { distanceMeters: 100, periodMs: 25000, repetitions: 1, restMs: 0 })
    cfg = Config.setLaneOverride(cfg, 0, 2, { periodMs: 90000 })
    cfg = Config.setLaneOverride(cfg, 1, 2, { periodMs: 90000 })
    cfg = Config.assignSwimmerToSlot(cfg, 1, 2, { id: 'sw-p201-2', name: '机密暂停甲', teamId: 't-1' }).config

    // 1. Direct VM path: RUNNING diverged -> manual PAUSED clears skipTargetHint -> RESUMED RUNNING restores it.
    const s = Engine.createDrillSession({ id: 'v2018-p201-pause', owner: OWNER, config: cfg, wallNow: WALL })
    Engine.advanceClock(s, { time: 20000, wall: WALL + 20000 })
    assert.equal(Engine.recordTouch(s, { time: 20000, wall: WALL + 20000 }, { laneNo: 1, slotNo: 1 }).ok, true)
    assert.equal(Engine.recordTouch(s, { time: 21000, wall: WALL + 21000 }, { laneNo: 1, slotNo: 2 }).ok, true)
    Engine.advanceClock(s, { time: 30000, wall: WALL + 30000 })
    assert.equal(Engine.advanceToNextSet(s, 30000, WALL + 30000).ok, true)
    Engine.advanceClock(s, { time: 35000, wall: WALL + 35000 })
    assert.equal(Engine.undoLastRecord(s, 35000, WALL + 35000, { laneNo: null }).ok, true)

    const vmRun = buildDrillViewModel({ session: s, config: cfg, auth: { status: 'allowed' }, activeMs: 35000, maySeeName: () => true, padLayout: 'per_lane' })
    assert.equal(vmRun.phase, 'RUNNING')
    assert.equal(vmRun.dock.skipTargetHint, '1道 机密暂停甲 · R1(G1)')

    assert.equal(Engine.pauseSession(s, { activeMs: 35000, wallNow: WALL + 35000, reason: 'manual' }).ok, true)
    const vmPaused = buildDrillViewModel({ session: s, config: cfg, auth: { status: 'allowed' }, activeMs: 35000, maySeeName: () => true, padLayout: 'per_lane' })
    assert.equal(vmPaused.phase, 'PAUSED')
    assert.equal(vmPaused.dock.visible, false)
    assert.equal(vmPaused.dock.skipTargetHint, '', 'manual PAUSED must immediately clear dock.skipTargetHint')
    assert.equal(JSON.stringify(vmPaused.dock).includes('机密暂停甲'), false, 'PAUSED dock must carry zero residual athlete name')

    // Resume back to RUNNING -> still diverged, so skipTargetHint restores cleanly and 50ms tick dock delta stays 0B.
    assert.equal(Engine.resumeSession(s, { wallNow: WALL + 36000 }).ok, true)
    const vmResumed = buildDrillViewModel({ session: s, config: cfg, auth: { status: 'allowed' }, activeMs: 35000, maySeeName: () => true, padLayout: 'per_lane' })
    assert.equal(vmResumed.phase, 'RUNNING')
    assert.equal(vmResumed.dock.skipTargetHint, '1道 机密暂停甲 · R1(G1)')
    const vmResumedNext = buildDrillViewModel({ session: s, config: cfg, auth: { status: 'allowed' }, activeMs: 35050, maySeeName: () => true, padLayout: 'per_lane' })
    const tickPatch = diffViewModel(vmResumed, vmResumedNext)
    assert.ok(Object.keys(tickPatch).length > 0 && Object.prototype.hasOwnProperty.call(tickPatch, 'focusLane.clockMs'))
    assert.deepEqual(Object.keys(tickPatch).filter(k => k === 'dock' || k.startsWith('dock.')), [])

    // IDLE / PREPARING / FINISHED all emit empty skipTargetHint with fixed field shape.
    const vmIdle = buildDrillViewModel({ session: null, config: cfg, auth: { status: 'allowed' }, activeMs: 0, maySeeName: () => true, padLayout: 'per_lane' })
    assert.equal(vmIdle.dock.skipTargetHint, '')
    const cfgPrep = { ...cfg, countdownSec: 5 }
    const sPrep = Engine.createDrillSession({ id: 'v2018-p201-prep', owner: OWNER, config: cfgPrep, wallNow: WALL })
    const vmPrep = buildDrillViewModel({ session: sPrep, config: cfgPrep, auth: { status: 'allowed' }, activeMs: 1000, maySeeName: () => true, padLayout: 'per_lane' })
    assert.equal(vmPrep.phase, 'PREPARING')
    assert.equal(vmPrep.dock.skipTargetHint, '')
    Engine.finishSession(s, { activeMs: 35050, wallNow: WALL + 36050 })
    const vmFin = buildDrillViewModel({ session: s, config: cfg, auth: { status: 'allowed' }, activeMs: 35050, maySeeName: () => true, padLayout: 'per_lane' })
    assert.equal(vmFin.phase, 'FINISHED')
    assert.equal(vmFin.dock.skipTargetHint, '')

    // 2. Mounted end-to-end: manual onPause() clears dock.skipTargetHint immediately, onResume() restores it.
    const env = mountDrill(st, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'], roster })
    env.page.onShow()
    await flush()
    env.page._config = structuredClone(cfg)
    env.page._verifiedAthletes.set('sw-p201-2', { teamId: 't-1', name: '机密暂停甲', authRound: env.page._authRound })
    env.page.onStartDrill()
    env.advance(20000)
    assert.equal(Engine.recordTouch(env.page._session, { time: 20000, wall: WALL + 20000 }, { laneNo: 1, slotNo: 1 }).ok, true)
    assert.equal(Engine.recordTouch(env.page._session, { time: 21000, wall: WALL + 21000 }, { laneNo: 1, slotNo: 2 }).ok, true)
    env.advance(10000)
    assert.equal(Engine.advanceToNextSet(env.page._session, 30000, WALL + 30000).ok, true)
    env.advance(5000)
    env.page.onUndo()
    assert.equal(env.page.data.phase, 'RUNNING')
    assert.equal(env.page.data.dock.skipTargetHint, '1道 机密暂停甲 · R1(G1)')

    env.page.onPause()
    assert.equal(env.page.data.phase, 'PAUSED')
    assert.equal(env.page.data.dock.visible, false)
    assert.equal(env.page.data.dock.skipTargetHint, '', 'mounted onPause() must clear dock.skipTargetHint')
    assert.equal(JSON.stringify(env.page.data.dock).includes('机密暂停甲'), false)

    env.page.onResume()
    assert.equal(env.page.data.phase, 'RUNNING')
    assert.equal(env.page.data.dock.skipTargetHint, '1道 机密暂停甲 · R1(G1)')
    env.page.onUnload()
  })

  await t.test('lanes_1_2_3_4_structure_placeholder_priority_tag_and_skip_target_alignment', () => {
    for (let laneCount = 1; laneCount <= 4; laneCount++) {
      let cfg = Config.createDefaultConfig()
      cfg.countdownSec = 0
      cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 2, staggerMs: 0 })
      for (let i = 1; i < laneCount; i++) cfg = Config.addLane(cfg, i)
      cfg = Config.updateSet(cfg, 0, { periodMs: 45000, repetitions: 2, restMs: 0 })
      if (laneCount >= 2) cfg = Config.setLaneOverride(cfg, 0, 2, { periodMs: 30000 }) // Lane 2 becomes pool priority!
      const s = Engine.createDrillSession({ id: 'v2018-lanes-' + laneCount, owner: OWNER, config: cfg, wallNow: WALL })
      Engine.advanceClock(s, { time: 10000, wall: WALL + 10000 })
      const vm = buildDrillViewModel({ session: s, config: cfg, auth: { status: 'allowed' }, activeMs: 10000, padLayout: 'per_lane' })
      assert.equal(vm.multiLane, laneCount > 1)
      assert.equal(vm.laneCards.length, laneCount)
      assert.equal(vm.dock.mode, laneCount === 1 ? 'single' : 'per_lane')
      assert.equal(vm.dock.lanePads.length, laneCount === 1 ? 0 : laneCount)
      assert.equal(vm.dock.hasPlaceholder, laneCount === 3)
      assert.equal(vm.dock.skipTargetHint, '', 'aligned pool & lane priority must keep skipTargetHint empty')
      if (laneCount >= 2) {
        assert.equal(renderSkipLabel(vm), '跳过优先')
        const tags = vm.laneCards.map((_, i) => renderPriorityTag(vm, i))
        assert.equal(tags[0], '')
        assert.equal(tags[1], '全池优先', 'pool priority lane must display 全池优先 instead of colliding 下位')
        assert.ok(vm.dock.skipAttemptKey.includes(':L2:'), 'skipAttemptKey must target exact 全池优先 lane (L2)')
      } else {
        assert.equal(renderSkipLabel(vm), '跳过此人')
      }
    }

    // In focus_lane scope, priority tag clearly reads 当前优先 and skip button reads 跳过此人.
    let cfgFocus = Config.createDefaultConfig()
    cfgFocus.countdownSec = 0
    cfgFocus.touchScope = 'focus_lane'
    cfgFocus = Config.updateLaneSettings(cfgFocus, 1, { swimmerCount: 2, staggerMs: 0 })
    cfgFocus = Config.addLane(cfgFocus, 1)
    const sFocus = Engine.createDrillSession({ id: 'v2018-focus-tag', owner: OWNER, config: cfgFocus, wallNow: WALL })
    Engine.advanceClock(sFocus, { time: 5000, wall: WALL + 5000 })
    const vmFocus = buildDrillViewModel({ session: sFocus, config: cfgFocus, auth: { status: 'allowed' }, activeMs: 5000, padLayout: 'per_lane' })
    assert.equal(renderPriorityTag(vmFocus, 0), '当前优先')
    assert.equal(renderPriorityTag(vmFocus, 1), '')
    assert.equal(renderSkipLabel(vmFocus), '跳过此人')
  })
})

test('v2.0.18 Task 2 & 3: anti-wrap mini cards, P2-01 compound compact status & chasing highlight, P2-02 clock spacing, frozen WXS SHA-256, and strict style guards', () => {
  const crypto = require('node:crypto')
  const drillFmt = loadInlineDrillFmt()
  const wxml = fs.readFileSync(path.join(__dirname, '../../miniprogram/training-assistant/pages/drill/drill.wxml'), 'utf8')
  const wxss = fs.readFileSync(path.join(__dirname, '../../miniprogram/training-assistant/pages/drill/drill.wxss'), 'utf8')

  const evalMustache = (expr, ctx) => {
    const keys = Object.keys(ctx)
    return new Function(...keys, `return (${expr})`)(...keys.map(k => ctx[k]))
  }
  const renderMustacheTemplate = (tpl, ctx) => tpl.replace(/\{\{([\s\S]*?)\}\}/g, (_m, expr) => {
    const v = evalMustache(expr.trim(), ctx)
    return v === undefined || v === null ? '' : String(v)
  })

  // 1. Byte-for-byte frozen verification of inline WXS (L1-545) and first-frame preview (L546-564).
  const lines = wxml.split(/\r?\n/)
  const wxsSlice = lines.slice(0, 545).join('\n')
  const previewSlice = lines.slice(0, 564).join('\n')
  assert.equal(
    crypto.createHash('sha256').update(wxsSlice).digest('hex'),
    '3d879240c185510c9e6637027e75e8cfd99c01eea5c63a337c98d166d8bea735',
    'drill.wxml L1-545 inline WXS must remain byte-for-byte frozen'
  )
  assert.equal(
    crypto.createHash('sha256').update(previewSlice).digest('hex'),
    'b98ba1d022ee54d53a0ccb3cd586cc54560bf3e7348ade69656ad37d62766f6d',
    'drill.wxml L1-564 (WXS + first-frame preview) must remain byte-for-byte frozen'
  )
  // Ensure no second <wxs> tag was added anywhere.
  assert.equal((wxml.match(/<wxs\b/g) || []).length, 1, 'drill.wxml must have exactly one <wxs> tag')

  // 2. P2-02 clock prefix spacing guard: zero trailing space or dangling separator in scope nodes, explicit CSS column-gap.
  const clockWrapMatch = wxml.match(/<view class="drill-clock-label-wrap">([\s\S]*?)<\/view>/)
  assert.ok(clockWrapMatch, 'drill-clock-label-wrap must exist')
  const scopeMatches = [...clockWrapMatch[1].matchAll(/<text[^>]*class="[^"]*drill-clock-scope[^"]*"[^>]*>([\s\S]*?)<\/text>/g)]
  assert.ok(scopeMatches.length >= 3)
  for (const m of scopeMatches) {
    assert.equal(/\s+$/.test(m[1]), false, `drill-clock-scope must not rely on trailing whitespace: ${JSON.stringify(m[1])}`)
    assert.equal(m[1].includes('·'), false, `drill-clock-scope must not embed dangling separator ·: ${JSON.stringify(m[1])}`)
  }
  assert.match(wxss, /\.drill-clock-label-wrap\s*\{[^}]*column-gap:\s*\d+rpx/)
  assert.match(wxss, /\.drill-clock-scope-done\s*\{/)

  // 3. Top lane card anti-wrap + P2-01 chasing class & compact status guards.
  const miniLaneBtnMatch = wxml.match(/<button wx:for="\{\{laneCards\}\}"[\s\S]*?class="([^"]+)"/)
  assert.ok(miniLaneBtnMatch, 'mini lane button class attribute must exist')
  assert.equal(miniLaneBtnMatch[1].includes("=== '追表中'"), false, 'drill-mini-lane-chasing must not depend on fragile === 追表中 string equality')
  assert.ok(miniLaneBtnMatch[1].includes('item.isChasing'), 'drill-mini-lane-chasing must use explicit item.isChasing state')
  assert.ok(miniLaneBtnMatch[1].includes('drillFmt.laneOverdue(item, laneStrip, index, laneCards.length) === 0'), 'chasing highlight must yield to net overdue across packed & unpacked paths')

  const miniHeadMatch = wxml.match(/<view class="drill-mini-head">([\s\S]*?)<\/view>/)
  assert.ok(miniHeadMatch, 'drill-mini-head must exist')
  assert.match(miniHeadMatch[1], /class="drill-mini-title"/)
  assert.match(miniHeadMatch[1], /class="drill-mini-status"/)
  assert.equal(miniHeadMatch[1].includes('drill-mini-target-tag'), false, 'drill-mini-target-tag must NOT squeeze inside drill-mini-head')
  const miniStatusMatch = miniHeadMatch[1].match(/<text class="drill-mini-status">([\s\S]*?)<\/text>/)
  assert.ok(miniStatusMatch, 'drill-mini-status must exist')
  const miniSubMatch = wxml.match(/<view class="drill-mini-sub-row">([\s\S]*?)<\/view>/)
  assert.ok(miniSubMatch, 'drill-mini-sub-row must exist')
  assert.match(miniSubMatch[1], /class="drill-mini-target-tag"/)
  assert.match(miniSubMatch[1], /wx:if="\{\{laneCards\.length <= 2\}\}"/)
  assert.match(miniSubMatch[1], /wx:elif="\{\{!drillFmt\.laneIsTouchTarget/)
  assert.match(wxss, /\.drill-mini-title\s*\{[^}]*white-space:\s*nowrap/)
  assert.match(wxss, /\.drill-mini-title\s*\{[^}]*flex-shrink:\s*0/)
  assert.match(wxss, /\.drill-mini-status\s*\{[^}]*white-space:\s*nowrap/)
  assert.match(wxss, /\.drill-page \.drill-mini-lane-target\s*\{[^}]*#f59e0b[\s\S]*?#fffbeb/i)
  assert.match(wxss, /\.drill-page \.drill-mini-lane-overdue\s*\{[^}]*#dc2626[\s\S]*?#fef2f2/i)
  assert.match(wxss, /\.drill-page \.drill-mini-lane-chasing\s*\{/)

  // Real VM verification of P2-01: compact status on 4-lane dense cards + chasing highlight for 休整中 · 追表中 (packed & unpacked).
  const evalMiniCard = (vm, idx) => {
    const ctx = {
      item: vm.laneCards[idx],
      index: idx,
      laneCards: vm.laneCards,
      laneStrip: vm.laneStrip,
      topBar: vm.topBar,
      drillFmt
    }
    return {
      cls: renderMustacheTemplate(miniLaneBtnMatch[1], ctx),
      status: renderMustacheTemplate(miniStatusMatch[1], ctx)
    }
  }
  // 3a. 4-lane dense (packed laneStrip.s): Lane 1 has 12 swimmers, RESTING after G1 R2;
  //     swimmer 1 finished R1 late at 33000 -> R2 effStart=33000, deadline=60000 -> at 61000ms liveNet=28000<=30000 => chasing!
  {
    let cfg4 = Config.createDefaultConfig()
    cfg4.setSyncMode = 'independent'
    cfg4.countdownSec = 0
    cfg4.graceMs = 15000
    cfg4 = Config.updateLaneSettings(cfg4, 1, { swimmerCount: 12, staggerMs: 0 })
    for (let i = 1; i < 4; i++) {
      cfg4 = Config.addLane(cfg4, i)
      cfg4 = Config.updateLaneSettings(cfg4, i + 1, { swimmerCount: 1, staggerMs: 0 })
    }
    cfg4 = Config.updateSet(cfg4, 0, { distanceMeters: 50, periodMs: 30000, repetitions: 2, restMs: 30000 })
    cfg4 = Config.addSet(cfg4, 0)
    cfg4 = Config.updateSet(cfg4, 1, { distanceMeters: 50, periodMs: 30000, repetitions: 1, restMs: 0 })
    const s4 = Engine.createDrillSession({ id: 'v2018-p201-4l', owner: OWNER, config: cfg4, wallNow: WALL })
    // R1: slots 2..12 finish at 25000; slot 1 finishes LATE at 33000 -> R2 effStart=33000, deadline=60000!
    Engine.advanceClock(s4, { time: 25000, wall: WALL + 25000 })
    for (let sl = 2; sl <= 12; sl++) assert.equal(Engine.recordTouch(s4, { time: 25000, wall: WALL + 25000 }, { laneNo: 1, slotNo: sl }).ok, true)
    Engine.advanceClock(s4, { time: 33000, wall: WALL + 33000 })
    assert.equal(Engine.recordTouch(s4, { time: 33000, wall: WALL + 33000 }, { laneNo: 1, slotNo: 1 }).ok, true)
    // R2: slots 2..12 finish at 55000; slot 1 still swimming -> at 61000ms Lane 1 enters RESTING while slot 1 is chasing (liveNet 28s <= 30s)!
    Engine.advanceClock(s4, { time: 55000, wall: WALL + 55000 })
    for (let sl = 2; sl <= 12; sl++) assert.equal(Engine.recordTouch(s4, { time: 55000, wall: WALL + 55000 }, { laneNo: 1, slotNo: sl }).ok, true)
    Engine.advanceClock(s4, { time: 61000, wall: WALL + 61000 })
    assert.equal(s4.state.lanes[0].lanePhase, 'RESTING')

    const vmChase = buildDrillViewModel({ session: s4, config: cfg4, auth: { status: 'allowed' }, activeMs: 61000, padLayout: 'per_lane' })
    assert.ok(vmChase.laneStrip.s, '4-lane session must exercise packed laneStrip.s path')
    assert.equal(vmChase.laneCards[0].statusText, '休整中 · 追表中', 'full statusText must be preserved for legacy tests')
    assert.equal(vmChase.laneCards[0].compactStatusText, '休·追表')
    assert.equal(vmChase.laneCards[0].isChasing, true)
    const renderedChase = evalMiniCard(vmChase, 0)
    assert.equal(renderedChase.status, '休·追表')
    assert.ok(renderedChase.cls.includes('drill-mini-lane-chasing'), '休整中 · 追表中 must hit drill-mini-lane-chasing')
    assert.equal(renderedChase.cls.includes('drill-mini-lane-overdue'), false)

    // Advance to 64000ms: slot 1 liveNet = 31000 > 30000 -> becomes net overdue -> red wins over chasing!
    Engine.advanceClock(s4, { time: 64000, wall: WALL + 64000 })
    const vmOv1 = buildDrillViewModel({ session: s4, config: cfg4, auth: { status: 'allowed' }, activeMs: 64000, padLayout: 'per_lane' })
    assert.equal(vmOv1.laneCards[0].statusText, '休整中 · 超时1人')
    assert.equal(vmOv1.laneCards[0].compactStatusText, '休·超时1')
    assert.equal(vmOv1.laneCards[0].isChasing, false)
    const renderedOv1 = evalMiniCard(vmOv1, 0)
    assert.equal(renderedOv1.status, '休·超时1')
    assert.equal(renderedOv1.cls.includes('drill-mini-lane-chasing'), false)
    assert.ok(renderedOv1.cls.includes('drill-mini-lane-overdue'))

    // All 12 swimmers net overdue during RESTING -> 休·超时12 (width <= 140rpx on 320px/360px 4-lane dense card!).
    const s4All = Engine.createDrillSession({ id: 'v2018-p201-ov12', owner: OWNER, config: cfg4, wallNow: WALL })
    Engine.advanceClock(s4All, { time: 62000, wall: WALL + 62000 })
    const vmOv12 = buildDrillViewModel({ session: s4All, config: cfg4, auth: { status: 'allowed' }, activeMs: 62000, padLayout: 'per_lane' })
    assert.equal(vmOv12.laneCards[0].statusText, '休整中 · 超时12人')
    assert.equal(vmOv12.laneCards[0].compactStatusText, '休·超时12')
    assert.equal(evalMiniCard(vmOv12, 0).status, '休·超时12')
    // Estimate dense header width at 22rpx title + 4rpx gap + 18rpx status (CJK=18rpx, digit=10rpx, dot=7rpx): must stay <= 140rpx.
    const estimateRpx = str => [...str].reduce((w, ch) => w + (/[\u4e00-\u9fff]/.test(ch) ? 18 : ch === '·' ? 7 : 10), 0)
    for (const sTxt of ['休·追表', '休·超时1', '休·超时12', '尾·追表', '尾·超时12']) {
      const headWidthRpx = 34 + 4 + estimateRpx(sTxt)
      assert.ok(headWidthRpx <= 140, `dense 4-lane header "${sTxt}" width ${headWidthRpx}rpx exceeds 140rpx`)
    }
  }

  // 3b. Uncompressed 2-lane 1/1 (laneStrip.s === ''): 休整中 · 追表中 keeps full copy on 2-lane and hits chasing highlight!
  {
    let cfg2 = Config.createDefaultConfig()
    cfg2.setSyncMode = 'independent'
    cfg2.countdownSec = 0
    cfg2.graceMs = 15000
    cfg2 = Config.updateLaneSettings(cfg2, 1, { swimmerCount: 1, staggerMs: 0 })
    cfg2 = Config.addLane(cfg2, 1)
    cfg2 = Config.updateLaneSettings(cfg2, 2, { swimmerCount: 1, staggerMs: 0 })
    cfg2 = Config.updateSet(cfg2, 0, { distanceMeters: 50, periodMs: 30000, repetitions: 2, restMs: 30000 })
    cfg2 = Config.addSet(cfg2, 0)
    cfg2 = Config.updateSet(cfg2, 1, { distanceMeters: 50, periodMs: 30000, repetitions: 1, restMs: 0 })
    const s2 = Engine.createDrillSession({ id: 'v2018-p201-2l', owner: OWNER, config: cfg2, wallNow: WALL })
    Engine.advanceClock(s2, { time: 33000, wall: WALL + 33000 })
    assert.equal(Engine.recordTouch(s2, { time: 33000, wall: WALL + 33000 }, { laneNo: 1, slotNo: 1 }).ok, true)
    Engine.advanceClock(s2, { time: 61000, wall: WALL + 61000 })
    const vm2 = buildDrillViewModel({ session: s2, config: cfg2, auth: { status: 'allowed' }, activeMs: 61000, padLayout: 'per_lane' })
    assert.equal(vm2.laneStrip.s, '', '2-lane 1/1 must exercise uncompressed path')
    assert.equal(vm2.laneCards[0].statusText, '休整中 · 追表中')
    assert.equal(vm2.laneCards[0].compactStatusText, '')
    assert.equal(vm2.laneCards[0].isChasing, true)
    const rendered2 = evalMiniCard(vm2, 0)
    assert.equal(rendered2.status, '休整中 · 追表中')
    assert.ok(rendered2.cls.includes('drill-mini-lane-chasing'))
    assert.equal(rendered2.cls.includes('drill-mini-lane-overdue'), false)
  }

  // Preserve all required test assertion class names.
  for (const cls of [
    'drill-mini-lane-swimming', 'drill-mini-lane-target', 'drill-mini-target-tag',
    'drill-row-waiting', 'drill-row-swimming', 'drill-badge-swimming',
    'drill-badge-target', 'drill-badge-target-sm'
  ]) {
    assert.ok(wxml.includes(cls), `drill.wxml missing required class: ${cls}`)
  }

  // 4. Bottom touch pad anti-truncation: title fixed nowrap; sub allows clean multi-line wrap without ellipsis clipping R1(G1).
  const padBlockMatch = wxml.match(/<button wx:for="\{\{dock\.lanePads\}\}"[\s\S]*?<\/button>/)
  assert.ok(padBlockMatch, 'dock.lanePads button must exist')
  assert.match(padBlockMatch[0], /data-lane="\{\{item\.laneNo\}\}"/)
  assert.match(padBlockMatch[0], /catchtouchstart="onLanePadTouchStart"/)
  assert.match(padBlockMatch[0], /catchtouchmove="onLanePadTouchMove"/)
  assert.match(padBlockMatch[0], /catchtouchend="onLanePadTouchEnd"/)
  assert.match(padBlockMatch[0], /catchtouchcancel="onLanePadTouchCancel"/)
  assert.match(padBlockMatch[0], /class="drill-lane-pad-title"/)
  assert.match(padBlockMatch[0], /class="drill-lane-pad-sub"/)
  assert.match(wxss, /\.drill-lane-pad-title\s*\{[^}]*white-space:\s*nowrap/)
  const padSubRule = wxss.match(/\.drill-lane-pad-sub\s*\{([^}]*)\}/)
  assert.ok(padSubRule, '.drill-lane-pad-sub rule must exist')
  assert.match(padSubRule[1], /white-space:\s*normal/)
  assert.equal(/text-overflow:\s*ellipsis/.test(padSubRule[1]), false, '.drill-lane-pad-sub must NOT clip R1(G1) with ellipsis')
  assert.equal(/white-space:\s*nowrap/.test(padSubRule[1]), false, '.drill-lane-pad-sub must NOT force single-line nowrap')

  // 3-lane placeholder strict non-interactivity & copy guard.
  const placeholderMatch = wxml.match(/<view[^>]*drill-lane-pad-placeholder[^>]*>[\s\S]*?<\/view>/)
  assert.ok(placeholderMatch, '3-lane placeholder view must exist')
  assert.ok(placeholderMatch[0].includes('当前 3 道并发'))
  assert.ok(placeholderMatch[0].includes('非触壁占位区'))
  assert.equal(/touch|bindtap|catchtap|data-lane/i.test(placeholderMatch[0]), false)
  assert.match(wxss, /\.drill-lane-pad-placeholder\s*\{[^}]*pointer-events:\s*none/)

  // 5. Zero nested <button>, exact 3 item.isNetOverdue ?, exact 3 #1769BF switches, zero UX-2 7 colors (including comments).
  let depth = 0
  for (const tok of wxml.matchAll(/<(\/?)button\b/g)) {
    if (tok[1] === '/') depth--
    else {
      assert.equal(depth, 0, 'nested <button> is forbidden in drill.wxml')
      depth++
    }
  }
  assert.equal(depth, 0)
  assert.equal((wxml.match(/item\.isNetOverdue\s*\?/g) || []).length, 3, 'must retain exactly 3 item.isNetOverdue ? expressions')
  const switches = wxml.match(/<switch\b[^>]*>/g) || []
  assert.equal(switches.length, 3)
  for (const sw of switches) assert.match(sw, /color="#1769BF"/)
  for (const oldHex of [/#0e7490/i, /#0c4a6e/i, /#edf7fb/i, /#e1f4fb/i, /#ecfeff/i, /#22d3ee/i, /#0f766e/i]) {
    assert.doesNotMatch(wxml, oldHex)
    assert.doesNotMatch(wxss, oldHex)
  }
})

test('v2.0.18 Task 4: P2-03 candMode equivalence, P1-01/P1-02 counterexamples, cross-distance P1-03h matrix, 12-swimmer max config, and P2-04 1200-record byte budgets', async t => {
  const { formatScoreMs } = require('../../miniprogram/training-assistant/core/send-off')
  const drillFmt = loadInlineDrillFmt()
  const wxmlTask4 = fs.readFileSync(path.join(__dirname, '../../miniprogram/training-assistant/pages/drill/drill.wxml'), 'utf8')
  const totalExprT4 = wxmlTask4.match(/<text class="drill-total-clock-val drill-num">\{\{([\s\S]*?)\}\}<\/text>/)[1]
  const mainExprT4 = wxmlTask4.match(/<text class="drill-clock-main drill-num">\{\{([\s\S]*?)\}\}<\/text>/)[1]
  const overdueExprT4 = wxmlTask4.match(/<text class="drill-clock-overdue-text drill-num">\{\{([\s\S]*?)\}\}<\/text>/)[1]
  const paceTagT4 = wxmlTask4.match(/<text wx:if="\{\{([^"]+)\}\}" class="drill-pace-ref drill-num">\{\{([^<]+)\}\}<\/text>/)
  assert.ok(paceTagT4, 'drill-pace-ref node must exist in drill.wxml')
  const etaTagT4 = wxmlTask4.match(/<text wx:if="\{\{([^"]+)\}\}" class="drill-eta-hint drill-num">\{\{([^<]+)\}\}<\/text>/)
  assert.ok(etaTagT4, 'drill-eta-hint node must exist in drill.wxml')
  const rowRoundExprT4 = wxmlTask4.match(/<text class="drill-swimmer-round">\{\{([^<]+)\}\}<\/text>/)[1]
  const rowStatusExprT4 = wxmlTask4.match(/<text class="drill-swimmer-status [^"]*">\{\{([^<]+)\}\}<\/text>/)[1]
  const rowLiveNetExprT4 = wxmlTask4.match(/<text class="drill-live-net [^"]*">\{\{([^<]+)\}\}<\/text>/)[1]
  const evalWxmlT4 = (expr, vm, item = null, index = 0) => new Function(
    'topBar', 'clockPanel', 'focusLane', 'laneCards', 'laneStrip', 'item', 'index', 'drillFmt',
    `return (${expr})`
  )(vm.topBar, vm.clockPanel, vm.focusLane, vm.laneCards, vm.laneStrip, item, index, drillFmt)
  const renderWxmlPaceRef = (vm, idx) => {
    const item = vm.focusLane.rows[idx] || { paceRefText: '' }
    return evalWxmlT4(paceTagT4[1], vm, item, idx) ? evalWxmlT4(paceTagT4[2], vm, item, idx) : ''
  }
  const renderWxmlEtaHint = (vm, idx) => {
    const item = vm.focusLane.rows[idx] || { etaHintText: '' }
    return evalWxmlT4(etaTagT4[1], vm, item, idx) ? evalWxmlT4(etaTagT4[2], vm, item, idx) : ''
  }
  const renderWxmlRowRound = (vm, idx) => evalWxmlT4(rowRoundExprT4, vm, vm.focusLane.rows[idx], idx)
  const renderWxmlRowStatus = (vm, idx) => evalWxmlT4(rowStatusExprT4, vm, vm.focusLane.rows[idx], idx)
  const renderWxmlRowLiveNet = (vm, idx) => evalWxmlT4(rowLiveNetExprT4, vm, vm.focusLane.rows[idx], idx)

  await t.test('P2_03_candMode_optimization_100pct_WXS_equivalence_chronological', () => {
    // Strictly increasing timeline with immediate snapshots, independent highlight derivation,
    // verifying candMode 0/1/2 on highlighted SWIMMING candidates plus waiting, chasing, netOverdue, SET_DONE, carryover, paused & resumed.
    let cfg = Config.createDefaultConfig()
    cfg.setSyncMode = 'independent'
    cfg.countdownSec = 0
    cfg.graceMs = 15000
    cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 4, staggerMs: 2000 })
    cfg = Config.addLane(cfg, 1)
    cfg = Config.updateLaneSettings(cfg, 2, { swimmerCount: 1, staggerMs: 0 })
    cfg = Config.updateSet(cfg, 0, { distanceMeters: 50, periodMs: 30000, repetitions: 4, restMs: 0 })
    cfg = Config.addSet(cfg, 0)
    cfg = Config.updateSet(cfg, 1, { distanceMeters: 50, periodMs: 30000, repetitions: 2, restMs: 0 })
    cfg = Config.setLaneOverride(cfg, 0, 2, { periodMs: 80000 })
    cfg = Config.setLaneOverride(cfg, 1, 2, { periodMs: 80000 })

    const s = Engine.createDrillSession({ id: 'v2018-p203-eq', owner: OWNER, config: cfg, wallNow: WALL })
    let lastTime = -1
    const hits = {
      swimmingCandModes: new Set(),
      waiting: false,
      chasing: false,
      netOverdue: false,
      setDone: false,
      carryover: false,
      overdueHighlighted: false,
      paused: false,
      resumed: false
    }

    const advanceTo = tMs => {
      assert.ok(tMs >= lastTime, `clock must advance monotonically: ${tMs} < ${lastTime}`)
      lastTime = tMs
      Engine.advanceClock(s, { time: tMs, wall: WALL + tMs })
    }
    const touchAt = (tMs, slotNo, laneNo = 1) => {
      advanceTo(tMs)
      assert.equal(Engine.recordTouch(s, { time: tMs, wall: WALL + tMs }, { laneNo, slotNo }).ok, true)
    }

    const checkNow = (tMs, { isResumed = false } = {}) => {
      for (const scope of ['all_lanes', 'focus_lane']) {
        const snap = structuredClone(s)
        snap.state.config.touchScope = scope
        const evalTime = snap.state.phase === 'PAUSED' ? snap.state.frozenActiveMs : tMs
        const evalRaw = Records.evaluatePoolCandidates(snap, evalTime)
        const focusRaw = evalRaw.laneEvaluations[snap.state.focusLaneNo - 1]
        // Independently derive expected highlight key directly from engine evaluation (NEVER from VM's row.isDefaultCandidate).
        const expectedHighlightKey = scope === 'all_lanes'
          ? (evalRaw.poolDefaultCandidate?.attemptKey || '')
          : (focusRaw.defaultCandidate?.attemptKey || '')

        const vm = buildDrillViewModel({
          session: snap,
          config: snap.state.config,
          auth: { status: 'allowed' },
          activeMs: evalTime,
          maySeeName: () => false,
          padLayout: 'per_lane'
        })
        const fl = vm.focusLane
        assert.equal(fl.useClockDerived, true)
        if (snap.state.phase === 'PAUSED') hits.paused = true
        if (isResumed && snap.state.phase === 'RUNNING') hits.resumed = true

        for (let i = 0; i < fl.rows.length; i++) {
          const row = fl.rows[i]
          const raw = focusRaw.rows[i]
          const expectedHighlighted = Boolean(expectedHighlightKey && raw.attemptKey === expectedHighlightKey)
          assert.equal(row.isDefaultCandidate, expectedHighlighted)

          const sampleCount = raw.paceSampleCount || 0
          const hasReliablePace = sampleCount >= 3 && raw.paceMedianMs !== null
          const legacyCandMode = hasReliablePace
            ? 2
            : (sampleCount >= 1 && sampleCount < 3 && raw.paceMedianMs !== null ? 1 : 0)
          const legacyRow = { ...row, candMode: legacyCandMode }

          if (!expectedHighlighted) {
            assert.equal(row.candMode, 0, `non-highlighted row slot=${row.slotNo} must emit candMode=0`)
          } else {
            assert.equal(row.candMode, legacyCandMode, `highlighted row slot=${row.slotNo} status=${raw.status} must keep stable candMode=${legacyCandMode}`)
          }

          if (expectedHighlighted && raw.status === 'SWIMMING') hits.swimmingCandModes.add(row.candMode)
          if (expectedHighlighted && raw.status === 'OVERDUE') hits.overdueHighlighted = true
          if (raw.status === 'WAITING_DEPARTURE') hits.waiting = true
          if (raw.isOverdue && !raw.isNetOverdue) hits.chasing = true
          if (raw.isNetOverdue) hits.netOverdue = true
          if (raw.status === 'SET_DONE') hits.setDone = true
          if (raw.isCarryover) hits.carryover = true

          // Verify 100% WXS rendering equivalence across every WXS helper.
          assert.equal(drillFmt.roundText(row, true, fl.baseT), drillFmt.roundText(legacyRow, true, fl.baseT))
          assert.equal(drillFmt.rowStatus(row, true, fl.clockMs, fl.baseT), drillFmt.rowStatus(legacyRow, true, fl.clockMs, fl.baseT))
          assert.equal(drillFmt.isOverdue(row, true, fl.clockMs, fl.baseT), drillFmt.isOverdue(legacyRow, true, fl.clockMs, fl.baseT))
          assert.equal(drillFmt.isNetOverdue(row, true, fl.clockMs, fl.baseT), drillFmt.isNetOverdue(legacyRow, true, fl.clockMs, fl.baseT))
          assert.equal(drillFmt.isChasing(row, true, fl.clockMs, fl.baseT), drillFmt.isChasing(legacyRow, true, fl.clockMs, fl.baseT))
          assert.equal(drillFmt.isRowSwimming(row, true, fl.clockMs, fl.baseT), drillFmt.isRowSwimming(legacyRow, true, fl.clockMs, fl.baseT))
          assert.equal(drillFmt.liveNetText(row, true, fl.clockMs, fl.baseT), drillFmt.liveNetText(legacyRow, true, fl.clockMs, fl.baseT))
          assert.equal(drillFmt.etaHintText(row, true, fl.clockMs, fl.baseT), drillFmt.etaHintText(legacyRow, true, fl.clockMs, fl.baseT))
          assert.equal(drillFmt.statusText(row, true, fl.clockMs, fl.baseT), drillFmt.statusText(legacyRow, true, fl.clockMs, fl.baseT))
          // Verify packed paceRef & etaHint decode accurately through real drill.wxml bindings.
          assert.equal(row.paceRefText, '')
          const renderedPace = renderWxmlPaceRef(vm, i)
          assert.equal(renderedPace, hasReliablePace ? ('参考配速 ' + formatScoreMs(raw.paceMedianMs, true)) : '')
          assert.equal(renderWxmlEtaHint(vm, i), drillFmt.etaHintText(legacyRow, true, fl.clockMs, fl.baseT))
        }
      }
    }

    // 1. t=1000ms: Slot 1 SWIMMING with 0 samples (candMode=0), Slots 2-4 WAITING_DEPARTURE.
    advanceTo(1000)
    checkNow(1000)

    // 2. R1 finishes: Slot 1 (20s -> 1 sample), Slot 3 (21s), Slot 4 (22s), Slot 2 LATE at 32.5s (R2 effStart=32.5s, deadline=62s).
    touchAt(20000, 1)
    touchAt(25000, 3)
    touchAt(28000, 4)
    touchAt(32500, 2)

    // 3. t=33000ms: Slot 1 SWIMMING R2 with 1 sample (eta=50s < Slot 2 eta=63s & L2 eta=64s) -> highlighted candMode=1!
    advanceTo(33000)
    checkNow(33000)

    // 4. R2 finishes for Slots 1, 3, 4; at 62200ms Slot 2 R2 liveNet=29.7s<=30s, deadline=62s -> real CHASING & highlighted OVERDUE!
    touchAt(50000, 1)
    touchAt(55000, 3)
    touchAt(58000, 4)
    advanceTo(62200)
    checkNow(62200)

    // 5. Pause & resume during real chasing.
    assert.equal(Engine.pauseSession(s, { activeMs: 62200, wallNow: WALL + 62200, reason: 'manual' }).ok, true)
    checkNow(62200)
    assert.equal(Engine.resumeSession(s, { wallNow: WALL + 63000 }).ok, true)
    touchAt(62300, 2) // Slot 2 completes chasing R2!
    checkNow(62300, { isResumed: true })

    // 6. Lane 2 finishes R1 at 70s (L2 R2 starts 80s, eta=150s); Lane 1 R3 finishes -> Slot 1 has 3 samples (RELIABLE pace)!
    touchAt(70000, 1, 2)
    touchAt(80000, 1)
    touchAt(84000, 2)
    touchAt(85000, 3)
    touchAt(88000, 4)
    // At 91000ms Slot 1 R4 SWIMMING (3 samples, eta=110s) -> highlighted candMode=2!
    advanceTo(91000)
    checkNow(91000)

    // 7. Slot 1 completes R4 at 110s -> SET_DONE! Check at 111000ms.
    touchAt(110000, 1)
    advanceTo(111000)
    checkNow(111000)

    // 8. Lane 1 enters G2 after 126000ms while Slot 4 still carries over G1 R4 (start 96s, deadline 126s, netOverdue at 127s!).
    advanceTo(127000)
    checkNow(127000)
    // Pause & resume again while G1 carryover in G2 is active.
    assert.equal(Engine.pauseSession(s, { activeMs: 127000, wallNow: WALL + 128000, reason: 'manual' }).ok, true)
    checkNow(127000)
    assert.equal(Engine.resumeSession(s, { wallNow: WALL + 129000 }).ok, true)
    advanceTo(127500)
    checkNow(127500, { isResumed: true })

    assert.deepEqual([...hits.swimmingCandModes].sort(), [0, 1, 2], 'must actually hit candMode 0, 1, and 2 on highlighted SWIMMING candidates')
    assert.equal(hits.waiting, true, 'must cover WAITING_DEPARTURE')
    assert.equal(hits.chasing, true, 'must cover real chasing (isOverdue && !isNetOverdue)')
    assert.equal(hits.netOverdue, true, 'must cover real netOverdue')
    assert.equal(hits.setDone, true, 'must cover SET_DONE')
    assert.equal(hits.carryover, true, 'must cover G1-in-G2 carryover')
    assert.equal(hits.overdueHighlighted, true, 'must cover highlighted OVERDUE')
    assert.equal(hits.paused, true, 'must cover PAUSED')
    assert.equal(hits.resumed, true, 'must cover RESUMED')
  })

  await t.test('P1_01_counterexample_A_12_2_1_1_distinct_paces_grace_expiry_lt_1024B', async st => {
    const roster = [{ _id: 'sw-p101-l2s1', name: '爱新觉罗慕容雪晴', teamId: 't-1', status: 'active' }]
    let cfg = Config.createDefaultConfig()
    cfg.countdownSec = 0
    cfg.graceMs = 10000
    cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 12, staggerMs: 0 })
    cfg = Config.addLane(cfg, 1); cfg = Config.updateLaneSettings(cfg, 2, { swimmerCount: 2, staggerMs: 0 })
    cfg = Config.addLane(cfg, 2); cfg = Config.updateLaneSettings(cfg, 3, { swimmerCount: 1, staggerMs: 0 })
    cfg = Config.addLane(cfg, 3); cfg = Config.updateLaneSettings(cfg, 4, { swimmerCount: 1, staggerMs: 0 })
    cfg = Config.updateSet(cfg, 0, { distanceMeters: 50, periodMs: 30000, repetitions: 6, restMs: 0 })
    cfg = Config.assignSwimmerToSlot(cfg, 2, 1, { id: 'sw-p101-l2s1', name: '爱新觉罗慕容雪晴', teamId: 't-1' }).config

    const events = []
    for (let r = 1; r <= 3; r++) {
      const start = (r - 1) * 30000
      for (let slot = 1; slot <= 12; slot++) {
        events.push({ t: start + 20000 + (slot - 1) * 500, laneNo: 1, slotNo: slot })
      }
      events.push({ t: start + 21000, laneNo: 2, slotNo: 1 })
    }
    events.push({ t: 111000, laneNo: 2, slotNo: 1 }) // L2 slot 1 finishes R4; L2 slot 2 & all L1 R4 unrecorded.
    events.sort((a, b) => a.t - b.t || a.laneNo - b.laneNo || a.slotNo - b.slotNo)

    // 1. Direct VM path (19-char sessionId, 129970 -> 130020ms)
    const s = Engine.createDrillSession({ id: 'drl-m1234567-abcdef', owner: OWNER, config: cfg, wallNow: WALL })
    for (const ev of events) {
      Engine.advanceClock(s, { time: ev.t, wall: WALL + ev.t })
      assert.equal(Engine.recordTouch(s, { time: ev.t, wall: WALL + ev.t }, { laneNo: ev.laneNo, slotNo: ev.slotNo }).ok, true)
    }
    const opts = { session: s, config: cfg, auth: { status: 'allowed' }, maySeeName: () => true, padLayout: 'per_lane' }
    Engine.advanceClock(s, { time: 129970, wall: WALL + 129970 })
    const vm1 = buildDrillViewModel({ ...opts, activeMs: 129970, flashActive: false })
    assert.equal(vm1.focusLane.rows[0].candMode, 2, 'highlighted OVERDUE row must keep candMode=2 to avoid 0->2 flip on grace expiry')
    Engine.advanceClock(s, { time: 130020, wall: WALL + 130020 })
    const vm2 = buildDrillViewModel({ ...opts, activeMs: 130020, flashActive: false })
    assert.equal(vm2.focusLane.rows[0].candMode, 2)
    assert.equal(vm2.laneCards[1].candidateText, '爱新觉罗慕容雪晴')
    const patch = diffViewModel(vm1, vm2)
    assert.equal(Object.prototype.hasOwnProperty.call(patch, 'focusLane.rows[0].candMode'), false)
    assert.ok(Object.keys(patch).length > 0, 'P1-01 counterexample A direct patch must be non-empty')
    assert.equal(Object.prototype.hasOwnProperty.call(patch, 'focusLane.clockMs'), true)
    assert.equal(Object.prototype.hasOwnProperty.call(patch, 'laneCards[1].candidateText'), true)
    assert.equal(Object.prototype.hasOwnProperty.call(patch, 'focusLane.baseT'), true)
    assert.equal(Object.prototype.hasOwnProperty.call(patch, 'laneStrip.s'), true)
    assert.equal(Object.prototype.hasOwnProperty.call(patch, 'dock.ps'), true)
    const directBytes = Buffer.byteLength(JSON.stringify(patch), 'utf8')
    assert.ok(directBytes > 0 && directBytes < 1024, `P1-01 counterexample A direct exceeded: ${directBytes}B`)

    // 2. Mounted per_lane path
    const env = mountDrill(st, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'], roster })
    env.page.onShow()
    await flush()
    env.page._config = structuredClone(cfg)
    env.page._verifiedAthletes.set('sw-p101-l2s1', { teamId: 't-1', name: '爱新觉罗慕容雪晴', authRound: env.page._authRound })
    env.page.onStartDrill()
    for (const ev of events) {
      env.advance(ev.t - env.page._session.state.activeMs)
      assert.equal(Engine.recordTouch(env.page._session, { time: ev.t, wall: WALL + ev.t }, { laneNo: ev.laneNo, slotNo: ev.slotNo }).ok, true)
    }
    env.advance(129970 - env.page._session.state.activeMs)
    const patches = []
    const origSetData = env.page.setData
    env.page.setData = function (p) { patches.push(p); return origSetData.call(this, p) }
    try { env.advance(50) } finally { env.page.setData = origSetData }
    let mountedBytes = 0
    const mountedKeys = new Set()
    for (const p of patches) {
      mountedBytes += Buffer.byteLength(JSON.stringify(p), 'utf8')
      for (const k of Object.keys(p)) mountedKeys.add(k)
    }
    assert.ok(patches.length > 0 && mountedKeys.size > 0 && mountedBytes > 0 && mountedBytes < 1024, `P1-01 counterexample A mounted exceeded: ${mountedBytes}B`)
    assert.equal(mountedKeys.has('focusLane.clockMs'), true)
    assert.equal(mountedKeys.has('laneCards[1].candidateText'), true)
    assert.equal(mountedKeys.has('laneStrip.s'), true)

    // Steady 50ms tick dock delta === 0B
    const steadyPatches = []
    env.page.setData = function (p) { steadyPatches.push(p); return origSetData.call(this, p) }
    try { env.advance(50) } finally { env.page.setData = origSetData }
    let steadyDock = 0
    const steadyKeys = new Set()
    for (const p of steadyPatches) {
      for (const [k, v] of Object.entries(p)) {
        steadyKeys.add(k)
        if (k === 'dock' || k.startsWith('dock.')) steadyDock += Buffer.byteLength(JSON.stringify({ [k]: v }), 'utf8')
      }
    }
    assert.ok(steadyPatches.length > 0 && steadyKeys.size > 0 && steadyKeys.has('focusLane.clockMs'))
    assert.equal(steadyDock, 0)
    env.page.onUnload()
  })

  await t.test('P1_01_extreme_A_plus_12_2_2_1_dual_8char_grace_expiry_lt_1024B', async st => {
    const wxml = fs.readFileSync(path.join(__dirname, '../../miniprogram/training-assistant/pages/drill/drill.wxml'), 'utf8')
    const totalExpr = wxml.match(/<text class="drill-total-clock-val drill-num">\{\{([\s\S]*?)\}\}<\/text>/)[1]
    const mainExpr = wxml.match(/<text class="drill-clock-main drill-num">\{\{([\s\S]*?)\}\}<\/text>/)[1]
    const overdueExpr = wxml.match(/<text class="drill-clock-overdue-text drill-num">\{\{([\s\S]*?)\}\}<\/text>/)[1]
    const evalExpr = (expr, vm) => new Function('topBar', 'clockPanel', 'focusLane', 'laneCards', 'laneStrip', 'drillFmt', `return (${expr})`)(
      vm.topBar, vm.clockPanel, vm.focusLane, vm.laneCards, vm.laneStrip, drillFmt
    )

    const roster = [
      { _id: 'sw-p101ap-l2s1', name: '爱新觉罗慕容雪晴', teamId: 't-1', status: 'active' },
      { _id: 'sw-p101ap-l3s1', name: '赫舍里氏长空月华', teamId: 't-1', status: 'active' }
    ]
    let cfg = Config.createDefaultConfig()
    cfg.countdownSec = 0
    cfg.graceMs = 10000
    cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 12, staggerMs: 0 })
    cfg = Config.addLane(cfg, 1); cfg = Config.updateLaneSettings(cfg, 2, { swimmerCount: 2, staggerMs: 0 })
    cfg = Config.addLane(cfg, 2); cfg = Config.updateLaneSettings(cfg, 3, { swimmerCount: 2, staggerMs: 0 })
    cfg = Config.addLane(cfg, 3); cfg = Config.updateLaneSettings(cfg, 4, { swimmerCount: 1, staggerMs: 0 })
    cfg = Config.updateSet(cfg, 0, { distanceMeters: 50, periodMs: 30000, repetitions: 6, restMs: 0 })
    cfg = Config.assignSwimmerToSlot(cfg, 2, 1, { id: roster[0]._id, name: roster[0].name, teamId: 't-1' }).config
    cfg = Config.assignSwimmerToSlot(cfg, 3, 1, { id: roster[1]._id, name: roster[1].name, teamId: 't-1' }).config

    const events = []
    for (let r = 1; r <= 3; r++) {
      const start = (r - 1) * 30000
      for (let slot = 1; slot <= 12; slot++) {
        events.push({ t: start + 20000 + (slot - 1) * 500, laneNo: 1, slotNo: slot })
      }
      events.push({ t: start + 21000, laneNo: 2, slotNo: 1 })
      events.push({ t: start + 21000, laneNo: 3, slotNo: 1 })
    }
    events.push({ t: 111000, laneNo: 2, slotNo: 1 })
    events.push({ t: 111000, laneNo: 3, slotNo: 1 })
    events.sort((a, b) => a.t - b.t || a.laneNo - b.laneNo || a.slotNo - b.slotNo)

    // 1. Direct VM path (19-char sessionId, 129970 -> 130020ms, dual 8-char candidate switch on L2 & L3)
    const s = Engine.createDrillSession({ id: 'drl-m1234567-abcdef', owner: OWNER, config: cfg, wallNow: WALL })
    for (const ev of events) {
      Engine.advanceClock(s, { time: ev.t, wall: WALL + ev.t })
      assert.equal(Engine.recordTouch(s, { time: ev.t, wall: WALL + ev.t }, { laneNo: ev.laneNo, slotNo: ev.slotNo }).ok, true)
    }
    const opts = { session: s, config: cfg, auth: { status: 'allowed' }, maySeeName: () => true, padLayout: 'per_lane' }
    Engine.advanceClock(s, { time: 129970, wall: WALL + 129970 })
    const vm1 = buildDrillViewModel({ ...opts, activeMs: 129970, flashActive: false })
    assert.equal(vm1.laneCards[1].candidateText, '2号')
    assert.equal(vm1.laneCards[2].candidateText, '2号')
    assert.equal(evalExpr(totalExpr, vm1), '02:09.9')
    assert.equal(evalExpr(mainExpr, vm1), '00:09.97')
    assert.equal(evalExpr(overdueExpr, vm1), '宽限中(超时15人) 1道 1号 +09.97s · 剩0.0s')

    Engine.advanceClock(s, { time: 130020, wall: WALL + 130020 })
    const vm2 = buildDrillViewModel({ ...opts, activeMs: 130020, flashActive: false })
    assert.equal(vm2.laneCards[1].candidateText, '爱新觉罗慕容雪晴')
    assert.equal(vm2.laneCards[2].candidateText, '赫舍里氏长空月华')
    assert.equal(evalExpr(totalExpr, vm2), '02:10.0')
    assert.equal(evalExpr(mainExpr, vm2), '00:10.02')
    assert.equal(evalExpr(overdueExpr, vm2), '')

    const patch = diffViewModel(vm1, vm2)
    assert.ok(Object.keys(patch).length > 0, 'Extreme A+ direct patch must be non-empty')
    assert.equal(Object.prototype.hasOwnProperty.call(patch, 'focusLane.clockMs'), true)
    assert.equal(Object.prototype.hasOwnProperty.call(patch, 'laneCards[1].candidateText'), true)
    assert.equal(Object.prototype.hasOwnProperty.call(patch, 'laneCards[2].candidateText'), true)
    assert.equal(Object.prototype.hasOwnProperty.call(patch, 'focusLane.baseT'), true)
    assert.equal(Object.prototype.hasOwnProperty.call(patch, 'laneStrip.s'), true)
    assert.equal(Object.prototype.hasOwnProperty.call(patch, 'dock.ps'), true)
    assert.equal(Object.prototype.hasOwnProperty.call(patch, 'focusLane.rows'), false)
    assert.equal(Object.prototype.hasOwnProperty.call(patch, 'laneCards'), false)
    const directBytes = Buffer.byteLength(JSON.stringify(patch), 'utf8')
    assert.ok(directBytes > 0 && directBytes < 1024, `P1-01 Extreme A+ direct exceeded: ${directBytes}B`)

    // 2. Mounted per_lane path + steady 50ms 0B dock delta
    const env = mountDrill(st, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'], roster })
    env.page.onShow()
    await flush()
    env.page._config = structuredClone(cfg)
    for (const sw of roster) env.page._verifiedAthletes.set(sw._id, { teamId: 't-1', name: sw.name, authRound: env.page._authRound })
    env.page.onStartDrill()
    for (const ev of events) {
      env.advance(ev.t - env.page._session.state.activeMs)
      assert.equal(Engine.recordTouch(env.page._session, { time: ev.t, wall: WALL + ev.t }, { laneNo: ev.laneNo, slotNo: ev.slotNo }).ok, true)
    }
    env.advance(129970 - env.page._session.state.activeMs)
    const patches = []
    const origSetData = env.page.setData
    env.page.setData = function (p) { patches.push(p); return origSetData.call(this, p) }
    try { env.advance(50) } finally { env.page.setData = origSetData }
    let mountedBytes = 0
    const mountedKeys = new Set()
    for (const p of patches) {
      mountedBytes += Buffer.byteLength(JSON.stringify(p), 'utf8')
      for (const k of Object.keys(p)) mountedKeys.add(k)
    }
    assert.ok(patches.length > 0 && mountedKeys.size > 0 && mountedBytes > 0 && mountedBytes < 1024, `P1-01 Extreme A+ mounted exceeded: ${mountedBytes}B`)
    assert.equal(mountedKeys.has('focusLane.clockMs'), true)
    assert.equal(mountedKeys.has('laneCards[1].candidateText'), true)
    assert.equal(mountedKeys.has('laneCards[2].candidateText'), true)
    assert.equal(env.page.data.laneCards[1].candidateText, '爱新觉罗慕容雪晴')
    assert.equal(env.page.data.laneCards[2].candidateText, '赫舍里氏长空月华')

    const steadyPatches = []
    env.page.setData = function (p) { steadyPatches.push(p); return origSetData.call(this, p) }
    try { env.advance(50) } finally { env.page.setData = origSetData }
    let steadyDock = 0
    const steadyKeys = new Set()
    for (const p of steadyPatches) {
      for (const [k, v] of Object.entries(p)) {
        steadyKeys.add(k)
        if (k === 'dock' || k.startsWith('dock.')) steadyDock += Buffer.byteLength(JSON.stringify({ [k]: v }), 'utf8')
      }
    }
    assert.ok(steadyPatches.length > 0 && steadyKeys.size > 0 && steadyKeys.has('focusLane.clockMs'))
    assert.equal(steadyDock, 0)
    env.page.onUnload()
  })

  await t.test('P1_01_extreme_A_pp_12_2_2_2_quad_8char_grace_expiry_lt_1024B', async st => {
    const names = ['叶赫那拉明月心澜', '爱新觉罗慕容雪晴', '赫舍里氏长空月华', '乌拉那拉青云鹤鸣']
    const runVariant = async (subT, label, switchLanes) => {
      const roster = []
      let cfg = Config.createDefaultConfig()
      cfg.countdownSec = 0
      cfg.graceMs = 10000
      cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 12, staggerMs: 0 })
      for (let ln = 2; ln <= 4; ln++) {
        cfg = Config.addLane(cfg, ln - 1)
        cfg = Config.updateLaneSettings(cfg, ln, { swimmerCount: 2, staggerMs: 0 })
      }
      cfg = Config.updateSet(cfg, 0, { distanceMeters: 50, periodMs: 30000, repetitions: 6, restMs: 0 })
      for (const ln of switchLanes) {
        const sw = { _id: `sw-app-${label}-${ln}`, name: names[ln - 1], teamId: 't-1', status: 'active' }
        roster.push(sw)
        cfg = Config.assignSwimmerToSlot(cfg, ln, 1, { id: sw._id, name: sw.name, teamId: 't-1' }).config
      }

      const events = []
      for (let r = 1; r <= 3; r++) {
        const start = (r - 1) * 30000
        for (let slot = 1; slot <= 12; slot++) events.push({ t: start + 20000 + (slot - 1) * 500, laneNo: 1, slotNo: slot })
        for (let ln = 2; ln <= 4; ln++) events.push({ t: start + 21000, laneNo: ln, slotNo: 1 })
      }
      for (let ln = 2; ln <= 4; ln++) events.push({ t: 111000, laneNo: ln, slotNo: 1 })
      if (switchLanes.includes(1)) events.push({ t: 110000, laneNo: 1, slotNo: 1 })
      events.sort((a, b) => a.t - b.t || a.laneNo - b.laneNo || a.slotNo - b.slotNo)

      // 1. Direct VM path (19-char sessionId, 129970 -> 130020ms)
      const s = Engine.createDrillSession({ id: 'drl-m1234567-abcdef', owner: OWNER, config: cfg, wallNow: WALL })
      for (const ev of events) {
        Engine.advanceClock(s, { time: ev.t, wall: WALL + ev.t })
        assert.equal(Engine.recordTouch(s, { time: ev.t, wall: WALL + ev.t }, { laneNo: ev.laneNo, slotNo: ev.slotNo }).ok, true)
      }
      const opts = { session: s, config: cfg, auth: { status: 'allowed' }, maySeeName: () => true, padLayout: 'per_lane' }
      Engine.advanceClock(s, { time: 129970, wall: WALL + 129970 })
      const vm1 = buildDrillViewModel({ ...opts, activeMs: 129970, flashActive: false })
      assert.equal(vm1.laneCards[1].candidateText, '2号')
      assert.equal(vm1.laneCards[2].candidateText, '2号')
      assert.equal(vm1.laneCards[3].candidateText, '2号')
      assert.equal(evalWxmlT4(totalExprT4, vm1), '02:09.9')
      assert.equal(evalWxmlT4(mainExprT4, vm1), '00:09.97')
      for (let i = 0; i < 12; i++) {
        assert.equal(renderWxmlPaceRef(vm1, i), '参考配速 ' + formatScoreMs(20000 + i * 500, true))
        if (!switchLanes.includes(1) || i > 0) assert.equal(renderWxmlEtaHint(vm1, i), '')
      }

      Engine.advanceClock(s, { time: 130020, wall: WALL + 130020 })
      const vm2 = buildDrillViewModel({ ...opts, activeMs: 130020, flashActive: false })
      for (const ln of switchLanes) assert.equal(vm2.laneCards[ln - 1].candidateText, names[ln - 1])
      assert.equal(evalWxmlT4(totalExprT4, vm2), '02:10.0')
      assert.equal(evalWxmlT4(mainExprT4, vm2), '00:10.02')
      assert.equal(evalWxmlT4(overdueExprT4, vm2), '')
      for (let i = 0; i < 12; i++) {
        assert.equal(renderWxmlPaceRef(vm2, i), '参考配速 ' + formatScoreMs(20000 + i * 500, true))
        const expectedRemain = Math.ceil((120000 + 20000 + i * 500 - 130020) / 1000)
        assert.equal(renderWxmlEtaHint(vm2, i), `预计还有 ${expectedRemain}s`)
      }

      const patch = diffViewModel(vm1, vm2)
      assert.ok(Object.keys(patch).length > 0, `${label} direct patch must be non-empty`)
      assert.equal(Object.prototype.hasOwnProperty.call(patch, 'focusLane.clockMs'), true)
      assert.equal(Object.prototype.hasOwnProperty.call(patch, 'focusLane.baseT'), true)
      assert.equal(Object.prototype.hasOwnProperty.call(patch, 'focusLane.e'), true)
      assert.equal(Object.prototype.hasOwnProperty.call(patch, 'laneStrip.s'), true)
      assert.equal(Object.prototype.hasOwnProperty.call(patch, 'dock.ps'), true)
      for (const ln of switchLanes) assert.equal(Object.prototype.hasOwnProperty.call(patch, `laneCards[${ln - 1}].candidateText`), true)
      assert.equal(Object.prototype.hasOwnProperty.call(patch, 'focusLane.rows'), false)
      assert.equal(Object.prototype.hasOwnProperty.call(patch, 'laneCards'), false)
      const directBytes = Buffer.byteLength(JSON.stringify(patch), 'utf8')
      assert.ok(directBytes > 0 && directBytes < 1024, `${label} direct exceeded: ${directBytes}B`)

      // 2. Mounted per_lane path + steady 50ms 0B dock/e/p delta + hide/unload scrub
      const env = mountDrill(subT, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'], roster })
      env.page.onShow()
      await flush()
      env.page._config = structuredClone(cfg)
      for (const sw of roster) env.page._verifiedAthletes.set(sw._id, { teamId: 't-1', name: sw.name, authRound: env.page._authRound })
      env.page.onStartDrill()
      for (const ev of events) {
        env.advance(ev.t - env.page._session.state.activeMs)
        assert.equal(Engine.recordTouch(env.page._session, { time: ev.t, wall: WALL + ev.t }, { laneNo: ev.laneNo, slotNo: ev.slotNo }).ok, true)
      }
      env.advance(129970 - env.page._session.state.activeMs)
      const patches = []
      const origSetData = env.page.setData
      env.page.setData = function (p) { patches.push(p); return origSetData.call(this, p) }
      try { env.advance(50) } finally { env.page.setData = origSetData }
      let mountedBytes = 0
      const mountedKeys = new Set()
      for (const p of patches) {
        mountedBytes += Buffer.byteLength(JSON.stringify(p), 'utf8')
        for (const k of Object.keys(p)) mountedKeys.add(k)
      }
      assert.ok(patches.length > 0 && mountedKeys.size > 0 && mountedBytes > 0 && mountedBytes < 1024, `${label} mounted exceeded: ${mountedBytes}B`)
      assert.equal(mountedKeys.has('focusLane.clockMs'), true)
      assert.equal(mountedKeys.has('focusLane.e'), true)
      for (const ln of switchLanes) {
        assert.equal(mountedKeys.has(`laneCards[${ln - 1}].candidateText`), true)
        assert.equal(env.page.data.laneCards[ln - 1].candidateText, names[ln - 1])
      }

      const steadyPatches = []
      env.page.setData = function (p) { steadyPatches.push(p); return origSetData.call(this, p) }
      try { env.advance(50) } finally { env.page.setData = origSetData }
      let steadyDock = 0
      const steadyKeys = new Set()
      for (const p of steadyPatches) {
        for (const [k, v] of Object.entries(p)) {
          steadyKeys.add(k)
          if (k === 'dock' || k.startsWith('dock.')) steadyDock += Buffer.byteLength(JSON.stringify({ [k]: v }), 'utf8')
        }
      }
      assert.ok(steadyPatches.length > 0 && steadyKeys.size > 0 && steadyKeys.has('focusLane.clockMs'))
      assert.equal(steadyDock, 0)
      assert.equal(steadyKeys.has('focusLane.e'), false, 'steady 50ms tick must emit 0B delta on focusLane.e')
      assert.equal(steadyKeys.has('focusLane.p'), false, 'steady 50ms tick must emit 0B delta on focusLane.p')

      env.page.onHide()
      assert.equal(env.page.data.focusLane.e || '', '')
      assert.equal(env.page.data.focusLane.p || '', '')
      assert.equal(env.page.data.clockPanel.o || '', '')
      for (const sw of roster) assert.equal(JSON.stringify(env.page.data).includes(sw.name), false)
      env.page.onUnload()
      assert.equal(env.page.data.focusLane.e || '', '')
      assert.equal(env.page.data.focusLane.p || '', '')
    }

    await st.test('A_pp_12_2_2_2_L2_L3_L4_switch', sst => runVariant(sst, 'P1-01 Extreme A++ (12/2/2/2)', [2, 3, 4]))
    await st.test('A_pp_12_2_2_2_ALL_4_lanes_switch', sst => runVariant(sst, 'P1-01 Extreme A++4 (all 4 lanes)', [1, 2, 3, 4]))
  })

  await t.test('P1_02_counterexample_B_12sw_reliable_pace_cross_distance_89970_90020_lt_1024B', async st => {
    const names = ['欧阳慕容雪', '司马长空月', '上官青云鹤', '诸葛明月心']
    const g2Periods = [45500, 50500, 55500, 60500]
    const roster = names.map((name, i) => ({ _id: `sw-p102-${i}`, name, teamId: 't-1', status: 'active' }))

    const makeCfg = g2Dist => {
      let cfg = Config.createDefaultConfig()
      cfg.setSyncMode = 'independent'
      cfg.countdownSec = 0
      cfg.graceMs = 10000
      cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 12, staggerMs: 0 })
      for (let i = 1; i < 4; i++) {
        cfg = Config.addLane(cfg, i)
        cfg = Config.updateLaneSettings(cfg, i + 1, { swimmerCount: 1, staggerMs: 0 })
      }
      cfg = Config.updateSet(cfg, 0, { distanceMeters: 50, periodMs: 30000, repetitions: 3, restMs: 0 })
      cfg = Config.addSet(cfg, 0)
      cfg = Config.updateSet(cfg, 1, { distanceMeters: g2Dist, periodMs: g2Periods[0], repetitions: 2, restMs: 0 })
      for (let i = 1; i < 4; i++) cfg = Config.setLaneOverride(cfg, 1, i + 1, { periodMs: g2Periods[i] })
      for (let i = 0; i < 4; i++) cfg = Config.assignSwimmerToSlot(cfg, i + 1, 1, { id: roster[i]._id, name: roster[i].name, teamId: 't-1' }).config
      return cfg
    }

    const touchRounds = (session, advanceFn) => {
      for (let r = 1; r <= 2; r++) {
        const t = (r - 1) * 30000 + 25000
        advanceFn(t)
        for (let slot = 1; slot <= 12; slot++) {
          assert.equal(Engine.recordTouch(session, { time: t, wall: WALL + t }, { laneNo: 1, slotNo: slot }).ok, true)
        }
        for (let ln = 2; ln <= 4; ln++) {
          assert.equal(Engine.recordTouch(session, { time: t, wall: WALL + t }, { laneNo: ln, slotNo: 1 }).ok, true)
        }
      }
      advanceFn(85000)
      for (const slot of [2, 3, 4, 5, 6, 7]) {
        assert.equal(Engine.recordTouch(session, { time: 85000, wall: WALL + 85000 }, { laneNo: 1, slotNo: slot }).ok, true)
      }
      for (let ln = 2; ln <= 4; ln++) {
        assert.equal(Engine.recordTouch(session, { time: 85000, wall: WALL + 85000 }, { laneNo: ln, slotNo: 1 }).ok, true)
      }
    }

    // 1. Direct VM path (cross-distance 50m->100m, flash=false & flash=true)
    const cfgCross = makeCfg(100)
    const sCross = Engine.createDrillSession({ id: 'drl-m1234567-abcdef', owner: OWNER, config: cfgCross, wallNow: WALL })
    touchRounds(sCross, t => Engine.advanceClock(sCross, { time: t, wall: WALL + t }))
    const optsCross = { session: sCross, config: cfgCross, auth: { status: 'allowed' }, maySeeName: () => true, padLayout: 'per_lane' }
    Engine.advanceClock(sCross, { time: 89970, wall: WALL + 89970 })
    const vm1 = buildDrillViewModel({ ...optsCross, activeMs: 89970, flashActive: false })
    for (let i = 0; i < 12; i++) {
      assert.equal(renderWxmlPaceRef(vm1, i), (i >= 1 && i <= 6) ? '参考配速 00:25.00' : '')
    }
    Engine.advanceClock(sCross, { time: 90020, wall: WALL + 90020 })
    for (const flashActive of [false, true]) {
      const vm2 = buildDrillViewModel({ ...optsCross, activeMs: 90020, flashActive })
      assert.equal(vm2.focusLane.p, '', 'cross-distance 50m->100m clears packed paceRef column in single key')
      for (let i = 0; i < 12; i++) assert.equal(renderWxmlPaceRef(vm2, i), '')
      assert.equal(vm2.topBar.s, 2)
      assert.equal(vm2.topBar.t, 2)
      const patch = diffViewModel(vm1, vm2)
      assert.ok(Object.keys(patch).length > 0, `P1-02 counterexample B direct flash=${flashActive} patch must be non-empty`)
      assert.equal(Object.prototype.hasOwnProperty.call(patch, 'focusLane.clockMs'), true)
      assert.equal(Object.prototype.hasOwnProperty.call(patch, 'focusLane.p'), true)
      assert.equal(Object.prototype.hasOwnProperty.call(patch, 'topBar.s'), true)
      assert.equal(Object.prototype.hasOwnProperty.call(patch, 'laneStrip.s'), true)
      assert.equal(Object.prototype.hasOwnProperty.call(patch, 'laneStrip.p'), true)
      assert.equal(Object.prototype.hasOwnProperty.call(patch, 'laneCards[1].candidateText'), true)
      const bytes = Buffer.byteLength(JSON.stringify(patch), 'utf8')
      assert.ok(bytes > 0 && bytes < 1024, `P1-02 counterexample B direct flash=${flashActive} exceeded: ${bytes}B`)
    }

    // 2. Same-distance 50m->50m variant keeps packed paceRefs intact (0B delta on focusLane.p) and stays < 1024B!
    const cfgSame = makeCfg(50)
    const sSame = Engine.createDrillSession({ id: 'drl-m1234567-abcdef', owner: OWNER, config: cfgSame, wallNow: WALL })
    touchRounds(sSame, t => Engine.advanceClock(sSame, { time: t, wall: WALL + t }))
    const optsSame = { session: sSame, config: cfgSame, auth: { status: 'allowed' }, maySeeName: () => true, padLayout: 'per_lane' }
    Engine.advanceClock(sSame, { time: 89970, wall: WALL + 89970 })
    const vmS1 = buildDrillViewModel({ ...optsSame, activeMs: 89970, flashActive: false })
    Engine.advanceClock(sSame, { time: 90020, wall: WALL + 90020 })
    const vmS2 = buildDrillViewModel({ ...optsSame, activeMs: 90020, flashActive: true })
    const patchSame = diffViewModel(vmS1, vmS2)
    assert.ok(Object.keys(patchSame).length > 0)
    assert.equal(Object.prototype.hasOwnProperty.call(patchSame, 'focusLane.clockMs'), true)
    assert.equal(Object.prototype.hasOwnProperty.call(patchSame, 'topBar.s'), true)
    assert.equal(Object.prototype.hasOwnProperty.call(patchSame, 'laneStrip.s'), true)
    assert.equal(Object.prototype.hasOwnProperty.call(patchSame, 'focusLane.p'), false)
    const sameBytes = Buffer.byteLength(JSON.stringify(patchSame), 'utf8')
    assert.ok(sameBytes > 0 && sameBytes < 1024)

    // 3. Mounted per_lane path with real flashActive + steady 0B dock delta
    const env = mountDrill(st, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'], roster })
    env.page.onShow()
    await flush()
    env.page._config = structuredClone(cfgCross)
    for (const sw of roster) env.page._verifiedAthletes.set(sw._id, { teamId: 't-1', name: sw.name, authRound: env.page._authRound })
    env.page.onStartDrill()
    touchRounds(env.page._session, t => env.advance(t - env.page._session.state.activeMs))
    env.advance(89970 - env.page._session.state.activeMs)
    assert.equal(env.page.data.clockPanel.flashActive, false)
    assert.equal(renderWxmlPaceRef(env.page.data, 1), '参考配速 00:25.00')

    const patches = []
    const origSetData = env.page.setData
    env.page.setData = function (p) { patches.push(p); return origSetData.call(this, p) }
    try { env.advance(50) } finally { env.page.setData = origSetData }
    assert.equal(env.page.data.clockPanel.flashActive, true, 'mounted 89970->90020 must include real departure flash')
    let mountedBytes = 0
    const mountedKeys = new Set()
    for (const p of patches) {
      mountedBytes += Buffer.byteLength(JSON.stringify(p), 'utf8')
      for (const k of Object.keys(p)) mountedKeys.add(k)
    }
    assert.ok(patches.length > 0 && mountedKeys.size > 0 && mountedBytes > 0 && mountedBytes < 1024, `P1-02 counterexample B mounted exceeded: ${mountedBytes}B`)
    assert.equal(mountedKeys.has('focusLane.clockMs'), true)
    assert.equal(mountedKeys.has('focusLane.p'), true)
    assert.equal(mountedKeys.has('topBar.s'), true)
    assert.equal(mountedKeys.has('laneStrip.p'), true)

    const steadyPatches = []
    env.page.setData = function (p) { steadyPatches.push(p); return origSetData.call(this, p) }
    try { env.advance(50) } finally { env.page.setData = origSetData }
    let steadyDock = 0
    const steadyKeys = new Set()
    for (const p of steadyPatches) {
      for (const [k, v] of Object.entries(p)) {
        steadyKeys.add(k)
        if (k === 'dock' || k.startsWith('dock.')) steadyDock += Buffer.byteLength(JSON.stringify({ [k]: v }), 'utf8')
      }
    }
    assert.ok(steadyPatches.length > 0 && steadyKeys.size > 0 && steadyKeys.has('focusLane.clockMs'))
    assert.equal(steadyDock, 0, 'P1-02 steady 50ms tick dock delta must be 0B')
    env.page.onHide()
    assert.equal(env.page.data.focusLane.p || '', '')
    env.page.onUnload()
    assert.equal(env.page.data.focusLane.p || '', '')
  })

  await t.test('P1_02_extreme_B_plus_12_1_1_1_quad_8char_reliable_pace_cross_distance_lt_1024B', async st => {
    const wxml = fs.readFileSync(path.join(__dirname, '../../miniprogram/training-assistant/pages/drill/drill.wxml'), 'utf8')
    const totalExpr = wxml.match(/<text class="drill-total-clock-val drill-num">\{\{([\s\S]*?)\}\}<\/text>/)[1]
    const mainExpr = wxml.match(/<text class="drill-clock-main drill-num">\{\{([\s\S]*?)\}\}<\/text>/)[1]
    const overdueExpr = wxml.match(/<text class="drill-clock-overdue-text drill-num">\{\{([\s\S]*?)\}\}<\/text>/)[1]
    const evalExpr = (expr, vm) => new Function('topBar', 'clockPanel', 'focusLane', 'laneCards', 'laneStrip', 'drillFmt', `return (${expr})`)(
      vm.topBar, vm.clockPanel, vm.focusLane, vm.laneCards, vm.laneStrip, drillFmt
    )

    const names = ['爱新觉罗慕容雪晴', '赫舍里氏长空月华', '乌拉那拉青云鹤鸣', '叶赫那拉明月心澜']
    const roster = names.map((name, i) => ({ _id: `sw-p102bp-${i}`, name, teamId: 't-1', status: 'active' }))

    const runVariant = async (subT, label, g2Periods) => {
      let cfg = Config.createDefaultConfig()
      cfg.setSyncMode = 'independent'
      cfg.countdownSec = 0
      cfg.graceMs = 10000
      cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 12, staggerMs: 0 })
      for (let i = 1; i < 4; i++) {
        cfg = Config.addLane(cfg, i)
        cfg = Config.updateLaneSettings(cfg, i + 1, { swimmerCount: 1, staggerMs: 0 })
      }
      cfg = Config.updateSet(cfg, 0, { distanceMeters: 50, periodMs: 30000, repetitions: 3, restMs: 0 })
      cfg = Config.addSet(cfg, 0)
      cfg = Config.updateSet(cfg, 1, { distanceMeters: 100, periodMs: g2Periods[0], repetitions: 2, restMs: 0 })
      for (let i = 1; i < 4; i++) cfg = Config.setLaneOverride(cfg, 1, i + 1, { periodMs: g2Periods[i] })
      for (let i = 0; i < 4; i++) cfg = Config.assignSwimmerToSlot(cfg, i + 1, 1, { id: roster[i]._id, name: roster[i].name, teamId: 't-1' }).config

      const touchRounds = (session, advanceFn) => {
        for (let r = 1; r <= 2; r++) {
          const t = (r - 1) * 30000 + 25000
          advanceFn(t)
          for (let slot = 1; slot <= 12; slot++) assert.equal(Engine.recordTouch(session, { time: t, wall: WALL + t }, { laneNo: 1, slotNo: slot }).ok, true)
          for (let ln = 2; ln <= 4; ln++) assert.equal(Engine.recordTouch(session, { time: t, wall: WALL + t }, { laneNo: ln, slotNo: 1 }).ok, true)
        }
        advanceFn(85000)
        for (const slot of [2, 3, 4, 5, 6, 7]) assert.equal(Engine.recordTouch(session, { time: 85000, wall: WALL + 85000 }, { laneNo: 1, slotNo: slot }).ok, true)
        for (let ln = 2; ln <= 4; ln++) assert.equal(Engine.recordTouch(session, { time: 85000, wall: WALL + 85000 }, { laneNo: ln, slotNo: 1 }).ok, true)
      }

      // 1. Direct VM path (89970 -> 90020ms, flashActive=true & false) + WXML equivalence + privacy redaction
      const s = Engine.createDrillSession({ id: 'drl-m1234567-abcdef', owner: OWNER, config: cfg, wallNow: WALL })
      touchRounds(s, t => Engine.advanceClock(s, { time: t, wall: WALL + t }))
      const opts = { session: s, config: cfg, auth: { status: 'allowed' }, maySeeName: () => true, padLayout: 'per_lane' }
      Engine.advanceClock(s, { time: 89970, wall: WALL + 89970 })
      const vm1 = buildDrillViewModel({ ...opts, activeMs: 89970, flashActive: false })
      assert.equal(evalExpr(totalExpr, vm1), '01:29.9')
      assert.equal(evalExpr(mainExpr, vm1), '00:29.97')
      assert.equal(evalExpr(overdueExpr, vm1), '')

      Engine.advanceClock(s, { time: 90020, wall: WALL + 90020 })
      for (const flashActive of [false, true]) {
        const vm2 = buildDrillViewModel({ ...opts, activeMs: 90020, flashActive })
        assert.equal(evalExpr(totalExpr, vm2), '01:30.0')
        assert.equal(evalExpr(mainExpr, vm2), '00:00.02')
        assert.equal(evalExpr(overdueExpr, vm2), '宽限中(超时6人) 1道 爱新觉罗慕容雪晴 +00.02s · 剩10.0s')

        const patch = diffViewModel(vm1, vm2)
        assert.ok(Object.keys(patch).length > 0, `${label} direct flash=${flashActive} patch must be non-empty`)
        assert.equal(Object.prototype.hasOwnProperty.call(patch, 'focusLane.clockMs'), true)
        assert.equal(Object.prototype.hasOwnProperty.call(patch, 'focusLane.p'), true)
        assert.equal(Object.prototype.hasOwnProperty.call(patch, 'topBar.s'), true)
        assert.equal(Object.prototype.hasOwnProperty.call(patch, 'laneStrip.s'), true)
        assert.equal(Object.prototype.hasOwnProperty.call(patch, 'laneStrip.p'), true)
        assert.equal(Object.prototype.hasOwnProperty.call(patch, 'laneCards[1].candidateText'), true)
        assert.equal(Object.prototype.hasOwnProperty.call(patch, 'laneCards[2].candidateText'), true)
        assert.equal(Object.prototype.hasOwnProperty.call(patch, 'laneCards[3].candidateText'), true)
        assert.equal(Object.prototype.hasOwnProperty.call(patch, 'focusLane.rows'), false)
        assert.equal(Object.prototype.hasOwnProperty.call(patch, 'laneCards'), false)
        const bytes = Buffer.byteLength(JSON.stringify(patch), 'utf8')
        assert.ok(bytes > 0 && bytes < 1024, `${label} direct flash=${flashActive} exceeded: ${bytes}B`)
      }

      // Redaction check: maySeeName=false must leak ZERO real names in VM or clockPanel.o while rendering "1号".
      const vmRedact = buildDrillViewModel({ ...opts, activeMs: 90020, maySeeName: () => false, flashActive: true })
      assert.equal(evalExpr(overdueExpr, vmRedact), '宽限中(超时6人) 1道 1号 +00.02s · 剩10.0s')
      for (const n of names) assert.equal(JSON.stringify(vmRedact).includes(n), false)

      // Remaining mode + >=1h totalActive WXML equivalence check.
      const cfgRem = structuredClone(cfg)
      cfgRem.clockDisplay = 'remaining'
      const sRem = structuredClone(s)
      sRem.state.config.clockDisplay = 'remaining'
      const vmRem = buildDrillViewModel({ session: sRem, config: cfgRem, auth: { status: 'allowed' }, activeMs: 90020, maySeeName: () => true, padLayout: 'per_lane' })
      assert.equal(evalExpr(mainExpr, vmRem), formatDurationMs(g2Periods[0] - 20, true))
      assert.equal(evalExpr(totalExpr, { topBar: { totalActiveText: '' }, focusLane: { useClockDerived: true, clockMs: 3661950 }, clockPanel: vmRem.clockPanel, laneCards: vmRem.laneCards, laneStrip: vmRem.laneStrip }), '1:01:01.9')

      // 2. Mounted per_lane path with real flashActive + steady 50ms 0B dock delta
      const env = mountDrill(subT, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'], roster })
      env.page.onShow()
      await flush()
      env.page._config = structuredClone(cfg)
      for (const sw of roster) env.page._verifiedAthletes.set(sw._id, { teamId: 't-1', name: sw.name, authRound: env.page._authRound })
      env.page.onStartDrill()
      touchRounds(env.page._session, t => env.advance(t - env.page._session.state.activeMs))
      env.advance(89970 - env.page._session.state.activeMs)
      assert.equal(env.page.data.clockPanel.flashActive, false)
      assert.equal(renderWxmlPaceRef(env.page.data, 1), '参考配速 00:25.00')

      const patches = []
      const origSetData = env.page.setData
      env.page.setData = function (p) { patches.push(p); return origSetData.call(this, p) }
      try { env.advance(50) } finally { env.page.setData = origSetData }
      assert.equal(env.page.data.clockPanel.flashActive, true, `${label} mounted must include real flashActive`)
      let mountedBytes = 0
      const mountedKeys = new Set()
      for (const p of patches) {
        mountedBytes += Buffer.byteLength(JSON.stringify(p), 'utf8')
        for (const k of Object.keys(p)) mountedKeys.add(k)
      }
      assert.ok(patches.length > 0 && mountedKeys.size > 0 && mountedBytes > 0 && mountedBytes < 1024, `${label} mounted exceeded: ${mountedBytes}B`)
      assert.equal(mountedKeys.has('focusLane.clockMs'), true)
      assert.equal(mountedKeys.has('focusLane.p'), true)
      assert.equal(mountedKeys.has('topBar.s'), true)
      assert.equal(mountedKeys.has('laneStrip.p'), true)
      assert.equal(evalExpr(overdueExpr, env.page.data), '宽限中(超时6人) 1道 爱新觉罗慕容雪晴 +00.02s · 剩10.0s')

      const steadyPatches = []
      env.page.setData = function (p) { steadyPatches.push(p); return origSetData.call(this, p) }
      try { env.advance(50) } finally { env.page.setData = origSetData }
      let steadyDock = 0
      const steadyKeys = new Set()
      for (const p of steadyPatches) {
        for (const [k, v] of Object.entries(p)) {
          steadyKeys.add(k)
          if (k === 'dock' || k.startsWith('dock.')) steadyDock += Buffer.byteLength(JSON.stringify({ [k]: v }), 'utf8')
        }
      }
      assert.ok(steadyPatches.length > 0 && steadyKeys.size > 0 && steadyKeys.has('focusLane.clockMs'))
      assert.equal(steadyDock, 0, `${label} steady 50ms dock delta must be 0B`)
      env.page.onUnload()
    }

    await st.test('B_plus_std_periods', sst => runVariant(sst, 'P1-02 Extreme B+ std', [45500, 50500, 55500, 60500]))
    await st.test('B_plus_3dec_periods', sst => runVariant(sst, 'P1-02 Extreme B+ 3dec', [45555, 50555, 55555, 3599999]))
  })

  await t.test('P1_02_extreme_B_pp_12_1_1_1_g1_4reps_quad_8char_cross_distance_lt_1024B', async st => {
    const names = ['爱新觉罗慕容雪晴', '赫舍里氏长空月华', '乌拉那拉青云鹤鸣', '叶赫那拉明月心澜']
    const roster = names.map((name, i) => ({ _id: `sw-p102bpp-${i}`, name, teamId: 't-1', status: 'active' }))

    const runVariant = async (subT, label, g2Periods, { distinctPaces = false, varyR3 = false } = {}) => {
      let cfg = Config.createDefaultConfig()
      cfg.setSyncMode = 'independent'
      cfg.countdownSec = 0
      cfg.graceMs = 10000
      cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 12, staggerMs: 0 })
      for (let i = 1; i < 4; i++) {
        cfg = Config.addLane(cfg, i)
        cfg = Config.updateLaneSettings(cfg, i + 1, { swimmerCount: 1, staggerMs: 0 })
      }
      cfg = Config.updateSet(cfg, 0, { distanceMeters: 50, periodMs: 30000, repetitions: 4, restMs: 0 })
      cfg = Config.addSet(cfg, 0)
      cfg = Config.updateSet(cfg, 1, { distanceMeters: 100, periodMs: g2Periods[0], repetitions: 2, restMs: 0 })
      for (let i = 1; i < 4; i++) cfg = Config.setLaneOverride(cfg, 1, i + 1, { periodMs: g2Periods[i] })
      for (let i = 0; i < 4; i++) cfg = Config.assignSwimmerToSlot(cfg, i + 1, 1, { id: roster[i]._id, name: roster[i].name, teamId: 't-1' }).config

      const events = []
      for (let r = 1; r <= 3; r++) {
        const base = (r - 1) * 30000
        const delta = varyR3 ? (r === 1 ? -1000 : r === 3 ? 1000 : 0) : 0
        for (let slot = 1; slot <= 12; slot++) {
          const net = (distinctPaces ? 20000 + (slot - 1) * 500 : 25000) + delta
          events.push({ t: base + net, laneNo: 1, slotNo: slot })
        }
        for (let ln = 2; ln <= 4; ln++) events.push({ t: base + 25000, laneNo: ln, slotNo: 1 })
      }
      for (const slot of [2, 3, 4, 5, 6, 7]) events.push({ t: 115000, laneNo: 1, slotNo: slot })
      for (let ln = 2; ln <= 4; ln++) events.push({ t: 115000, laneNo: ln, slotNo: 1 })
      events.sort((a, b) => a.t - b.t || a.laneNo - b.laneNo || a.slotNo - b.slotNo)

      // 1. Direct VM path (119970 -> 120020ms, flashActive=false & true) + WXML rendering equivalence + privacy redaction
      const s = Engine.createDrillSession({ id: 'drl-m1234567-abcdef', owner: OWNER, config: cfg, wallNow: WALL })
      for (const ev of events) {
        Engine.advanceClock(s, { time: ev.t, wall: WALL + ev.t })
        assert.equal(Engine.recordTouch(s, { time: ev.t, wall: WALL + ev.t }, { laneNo: ev.laneNo, slotNo: ev.slotNo }).ok, true)
      }
      const opts = { session: s, config: cfg, auth: { status: 'allowed' }, maySeeName: () => true, padLayout: 'per_lane' }
      Engine.advanceClock(s, { time: 119970, wall: WALL + 119970 })
      const vm1 = buildDrillViewModel({ ...opts, activeMs: 119970, flashActive: false })
      assert.equal(evalWxmlT4(totalExprT4, vm1), '01:59.9')
      assert.equal(evalWxmlT4(mainExprT4, vm1), '00:29.97')
      assert.equal(evalWxmlT4(overdueExprT4, vm1), '')
      for (let i = 0; i < 12; i++) {
        const baseNet = distinctPaces ? (20000 + i * 500) : 25000
        const expectedMedianMs = (distinctPaces && varyR3 && i >= 1 && i <= 6)
          ? (baseNet + 500) // 4 samples [base-1s, base, base+1s, 25s] -> median (base + base+1s)/2
          : baseNet
        assert.equal(renderWxmlPaceRef(vm1, i), '参考配速 ' + formatScoreMs(expectedMedianMs, true))
        assert.equal(renderWxmlEtaHint(vm1, i), (i >= 1 && i <= 6) ? '' : '即将触壁')
      }

      Engine.advanceClock(s, { time: 120020, wall: WALL + 120020 })
      for (const flashActive of [false, true]) {
        const vm2 = buildDrillViewModel({ ...opts, activeMs: 120020, flashActive })
        assert.equal(evalWxmlT4(totalExprT4, vm2), '02:00.0')
        assert.equal(evalWxmlT4(mainExprT4, vm2), '00:00.02')
        assert.equal(evalWxmlT4(overdueExprT4, vm2), '宽限中(超时6人) 1道 爱新觉罗慕容雪晴 +00.02s · 剩10.0s')
        for (let i = 0; i < 12; i++) {
          const isCarry = i === 0 || i >= 7
          const expectedPace = formatScoreMs(distinctPaces ? (20000 + i * 500) : 25000, true)
          assert.equal(renderWxmlPaceRef(vm2, i), isCarry ? ('参考配速 ' + expectedPace) : '')
          assert.equal(renderWxmlEtaHint(vm2, i), '', 'OVERDUE carryover and cross-distance G2 rows must show no ETA hint')
        }

        const patch = diffViewModel(vm1, vm2)
        const patchKeys = Object.keys(patch)
        assert.ok(patchKeys.length > 0, `${label} direct flash=${flashActive} patch must be non-empty`)
        assert.equal(Object.prototype.hasOwnProperty.call(patch, 'focusLane.clockMs'), true)
        assert.equal(patchKeys.some(k => k === 'focusLane.p' || k.startsWith('focusLane.p[')), true)
        assert.equal(Object.prototype.hasOwnProperty.call(patch, 'focusLane.e'), true)
        assert.equal(Object.prototype.hasOwnProperty.call(patch, 'topBar.s'), true)
        assert.equal(Object.prototype.hasOwnProperty.call(patch, 'laneStrip.s'), true)
        assert.equal(Object.prototype.hasOwnProperty.call(patch, 'laneStrip.p'), true)
        assert.equal(Object.prototype.hasOwnProperty.call(patch, 'laneCards[1].candidateText'), true)
        assert.equal(Object.prototype.hasOwnProperty.call(patch, 'laneCards[2].candidateText'), true)
        assert.equal(Object.prototype.hasOwnProperty.call(patch, 'laneCards[3].candidateText'), true)
        assert.equal(Object.prototype.hasOwnProperty.call(patch, 'focusLane.rows'), false)
        assert.equal(Object.prototype.hasOwnProperty.call(patch, 'laneCards'), false)
        const bytes = Buffer.byteLength(JSON.stringify(patch), 'utf8')
        assert.ok(bytes > 0 && bytes < 1024, `${label} direct flash=${flashActive} exceeded: ${bytes}B`)
      }

      // Privacy redaction check: maySeeName=false leaks zero names while keeping accurate carryover paceRef.
      const vmRedact = buildDrillViewModel({ ...opts, activeMs: 120020, maySeeName: () => false, flashActive: true })
      assert.equal(evalWxmlT4(overdueExprT4, vmRedact), '宽限中(超时6人) 1道 1号 +00.02s · 剩10.0s')
      for (const n of names) assert.equal(JSON.stringify(vmRedact).includes(n), false)

      // 2. Mounted per_lane path with real flashActive + steady 50ms 0B dock delta + direct scrub check
      const env = mountDrill(subT, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'], roster })
      env.page.onShow()
      await flush()
      env.page._config = structuredClone(cfg)
      for (const sw of roster) env.page._verifiedAthletes.set(sw._id, { teamId: 't-1', name: sw.name, authRound: env.page._authRound })
      env.page.onStartDrill()
      for (const ev of events) {
        env.advance(ev.t - env.page._session.state.activeMs)
        assert.equal(Engine.recordTouch(env.page._session, { time: ev.t, wall: WALL + ev.t }, { laneNo: ev.laneNo, slotNo: ev.slotNo }).ok, true)
      }
      env.advance(119970 - env.page._session.state.activeMs)
      assert.equal(env.page.data.clockPanel.flashActive, false)
      assert.ok(Array.isArray(env.page.data.focusLane.p) && env.page.data.focusLane.p.length > 0)
      assert.ok(Array.isArray(env.page.data.focusLane.e) && env.page.data.focusLane.e.length === 12)

      const patches = []
      const origSetData = env.page.setData
      env.page.setData = function (p) { patches.push(p); return origSetData.call(this, p) }
      try { env.advance(50) } finally { env.page.setData = origSetData }
      assert.equal(env.page.data.clockPanel.flashActive, true, `${label} mounted must include real flashActive`)
      let mountedBytes = 0
      const mountedKeys = new Set()
      for (const p of patches) {
        mountedBytes += Buffer.byteLength(JSON.stringify(p), 'utf8')
        for (const k of Object.keys(p)) mountedKeys.add(k)
      }
      assert.ok(patches.length > 0 && mountedKeys.size > 0 && mountedBytes > 0 && mountedBytes < 1024, `${label} mounted exceeded: ${mountedBytes}B`)
      assert.equal(mountedKeys.has('focusLane.clockMs'), true)
      assert.equal([...mountedKeys].some(k => k === 'focusLane.p' || k.startsWith('focusLane.p[')), true)
      assert.equal(mountedKeys.has('focusLane.e'), true)
      assert.equal(mountedKeys.has('topBar.s'), true)
      assert.equal(mountedKeys.has('laneStrip.p'), true)
      assert.equal(evalWxmlT4(overdueExprT4, env.page.data), '宽限中(超时6人) 1道 爱新觉罗慕容雪晴 +00.02s · 剩10.0s')

      const steadyPatches = []
      env.page.setData = function (p) { steadyPatches.push(p); return origSetData.call(this, p) }
      try { env.advance(50) } finally { env.page.setData = origSetData }
      let steadyDock = 0
      const steadyKeys = new Set()
      for (const p of steadyPatches) {
        for (const [k, v] of Object.entries(p)) {
          steadyKeys.add(k)
          if (k === 'dock' || k.startsWith('dock.')) steadyDock += Buffer.byteLength(JSON.stringify({ [k]: v }), 'utf8')
        }
      }
      assert.ok(steadyPatches.length > 0 && steadyKeys.size > 0 && steadyKeys.has('focusLane.clockMs'))
      assert.equal(steadyDock, 0, `${label} steady 50ms dock delta must be 0B`)

      // Carryover paceRef is still non-empty at 120070ms; direct onHide & onUnload must scrub focusLane.p/e & clockPanel.a/o.
      assert.ok(Array.isArray(env.page.data.focusLane.p) && env.page.data.focusLane.p.length > 0)
      env.page.onHide()
      assert.equal(env.page.data.focusLane.p || '', '')
      assert.equal(env.page.data.focusLane.e || '', '')
      assert.equal(env.page.data.clockPanel.o || '', '')
      for (const n of names) assert.equal(JSON.stringify(env.page.data).includes(n), false)
      env.page.onUnload()
      assert.equal(env.page.data.focusLane.p || '', '')
      assert.equal(env.page.data.focusLane.e || '', '')
    }

    await st.test('B_pp_std_periods', sst => runVariant(sst, 'P1-02 Extreme B++ std', [45500, 50500, 55500, 60500]))
    await st.test('B_pp_3dec_periods', sst => runVariant(sst, 'P1-02 Extreme B++ 3dec', [45555, 50555, 55555, 3599999]))
    await st.test('B_pp_distinct_paces_3dec', sst => runVariant(sst, 'P1-02 Extreme B+++ distinct 3dec', [45555, 50555, 55555, 3599999], { distinctPaces: true, varyR3: true }))
  })

  await t.test('P2_01_diffViewModel_primitive_array_cost_optimal_selection', () => {
    // 1. 12-element ETA array with only 3 items zeroed -> must choose per-element (58B < 86B whole-key).
    const prevEta = { focusLane: { e: [145000, 145000, 145000, 145000, 145000, 145000, 145000, 145000, 145000, 145000, 145000, 145000] } }
    const nextEta3 = { focusLane: { e: [0, 0, 0, 145000, 145000, 145000, 145000, 145000, 145000, 145000, 145000, 145000] } }
    const patch3 = diffViewModel(prevEta, nextEta3)
    assert.deepEqual(Object.keys(patch3).sort(), ['focusLane.e[0]', 'focusLane.e[1]', 'focusLane.e[2]'])
    assert.equal(Object.prototype.hasOwnProperty.call(patch3, 'focusLane.e'), false)
    const bytes3 = Buffer.byteLength(JSON.stringify(patch3), 'utf8')
    const wholeBytes3 = Buffer.byteLength(JSON.stringify({ 'focusLane.e': nextEta3.focusLane.e }), 'utf8')
    assert.equal(bytes3, 58)
    assert.equal(wholeBytes3, 86)
    assert.ok(bytes3 < wholeBytes3, `expected per-element (${bytes3}B) < whole-key (${wholeBytes3}B)`)

    // 2. 12-element ETA array with all 12 items changed -> must choose whole-key (smaller than 12 element keys).
    const nextEta12Zero = { focusLane: { e: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] } }
    const patch12Zero = diffViewModel(prevEta, nextEta12Zero)
    assert.deepEqual(Object.keys(patch12Zero), ['focusLane.e'])
    const bytes12Zero = Buffer.byteLength(JSON.stringify(patch12Zero), 'utf8')
    const elemBytes12Zero = Buffer.byteLength(JSON.stringify(Object.fromEntries(nextEta12Zero.focusLane.e.map((v, i) => [`focusLane.e[${i}]`, v]))), 'utf8')
    assert.ok(bytes12Zero < elemBytes12Zero, `expected whole-key (${bytes12Zero}B) < per-element (${elemBytes12Zero}B)`)

    const nextEta12New = { focusLane: { e: [175000, 175500, 176000, 176500, 177000, 177500, 178000, 178500, 179000, 179500, 180000, 180500] } }
    const patch12New = diffViewModel(prevEta, nextEta12New)
    assert.deepEqual(Object.keys(patch12New), ['focusLane.e'])
    const bytes12New = Buffer.byteLength(JSON.stringify(patch12New), 'utf8')
    const elemBytes12New = Buffer.byteLength(JSON.stringify(Object.fromEntries(nextEta12New.focusLane.e.map((v, i) => [`focusLane.e[${i}]`, v]))), 'utf8')
    assert.ok(bytes12New < elemBytes12New)

    // 3. Multi-byte UTF-8 string array chooses strictly smaller representation; unchanged array returns {}.
    const prevUtf8 = { arr: ['泳道一', '泳道二', '泳道三', '泳道四', '泳道五', '泳道六'] }
    const nextUtf8One = { arr: ['新泳道', '泳道二', '泳道三', '泳道四', '泳道五', '泳道六'] }
    const patchUtf8One = diffViewModel(prevUtf8, nextUtf8One)
    assert.deepEqual(Object.keys(patchUtf8One), ['arr[0]'])
    assert.deepEqual(diffViewModel(prevEta, { focusLane: { e: prevEta.focusLane.e.slice() } }), {})

    // 4. Equal-length object arrays must NEVER collapse into whole-key replacement.
    const prevObjs = { rows: [{ a: 1, keep: 'x' }, { a: 2, keep: 'y' }, { a: 3, keep: 'z' }] }
    const nextObjs = { rows: [{ a: 9, keep: 'x' }, { a: 8, keep: 'y' }, { a: 7, keep: 'z' }] }
    const patchObjs = diffViewModel(prevObjs, nextObjs)
    assert.deepEqual(Object.keys(patchObjs).sort(), ['rows[0].a', 'rows[1].a', 'rows[2].a'])
    assert.equal(Object.prototype.hasOwnProperty.call(patchObjs, 'rows'), false)

    // 5. Non-finite numbers (NaN / Infinity / -Infinity) in arrays & scalars: never throw, never leak raw non-finite values, never use finite primitive-array fast path.
    const assertNoDirtyPatchValues = (p, label) => {
      const inspect = v => {
        assert.notEqual(v, undefined, `${label} must never contain undefined`)
        if (typeof v === 'number') assert.equal(Number.isFinite(v), true, `${label} must never contain non-finite number ${v}`)
        if (Array.isArray(v)) {
          for (let i = 0; i < v.length; i++) {
            assert.equal(Object.prototype.hasOwnProperty.call(v, i), true, `${label} array must be dense at index ${i}`)
            inspect(v[i])
          }
        } else if (v && typeof v === 'object') {
          for (const val of Object.values(v)) inspect(val)
        }
      }
      for (const [k, v] of Object.entries(p)) {
        assert.equal(Object.prototype.hasOwnProperty.call(p, k), true)
        inspect(v)
      }
    }

    const patchNonFiniteArr = diffViewModel({ vals: [1, 2, 3] }, { vals: [NaN, Infinity, -Infinity] })
    assert.equal(Object.prototype.hasOwnProperty.call(patchNonFiniteArr, 'vals'), false, 'non-finite array must bypass dense finite primitive-array fast path')
    assert.deepEqual(patchNonFiniteArr, { 'vals[0]': null, 'vals[1]': null, 'vals[2]': null })
    assertNoDirtyPatchValues(patchNonFiniteArr, 'non-finite equal-length array')

    const patchNonFiniteLenChange = diffViewModel({ vals: [1, 2] }, { vals: [NaN, Infinity, -Infinity] })
    assert.deepEqual(patchNonFiniteLenChange, { vals: [null, null, null] })
    assertNoDirtyPatchValues(patchNonFiniteLenChange, 'non-finite length-change array')

    assert.deepEqual(diffViewModel({ vals: [NaN, Infinity, -Infinity] }, { vals: [NaN, Infinity, -Infinity] }), {})
    assert.deepEqual(diffViewModel({ a: 1, b: 2, c: 3 }, { a: NaN, b: Infinity, c: -Infinity }), { a: null, b: null, c: null })
    assert.deepEqual(diffViewModel({ a: NaN, b: Infinity, c: -Infinity }, { a: NaN, b: Infinity, c: -Infinity }), {})
    const patchNewNonFiniteKeys = diffViewModel({ a: 1 }, { a: 1, b: NaN, c: Infinity })
    assert.deepStrictEqual(patchNewNonFiniteKeys, { b: null, c: null })
    assertNoDirtyPatchValues(patchNewNonFiniteKeys, 'new non-finite object keys')

    // 6. Sparse arrays ([1, , 3] and new Array(3)): never throw utf8ByteLength(undefined), never write undefined or sparse holes to patch.
    // eslint-disable-next-line no-sparse-arrays
    const sparseOneHole = [1, , 3]
    const sparseEmpty3 = new Array(3)
    const patchSparseEq = diffViewModel({ arr: [1, 2, 3] }, { arr: sparseOneHole })
    assert.equal(Object.prototype.hasOwnProperty.call(patchSparseEq, 'arr'), false, 'sparse array must bypass dense primitive-array fast path')
    assert.deepEqual(patchSparseEq, { 'arr[1]': null })
    assertNoDirtyPatchValues(patchSparseEq, 'sparse equal-length array')

    const patchSparseNewArr = diffViewModel({ arr: [1, 2, 3] }, { arr: sparseEmpty3 })
    assert.deepEqual(patchSparseNewArr, { 'arr[0]': null, 'arr[1]': null, 'arr[2]': null })
    assertNoDirtyPatchValues(patchSparseNewArr, 'new Array(3) equal-length')

    assert.deepEqual(diffViewModel({ arr: new Array(3) }, { arr: new Array(3) }), {})

    const patchSparseLenChange = diffViewModel({ arr: [1, 2] }, { arr: sparseOneHole })
    assert.deepEqual(patchSparseLenChange, { arr: [1, null, 3] })
    assertNoDirtyPatchValues(patchSparseLenChange, 'sparse length-change array')

    const patchNewArrLenChange = diffViewModel({ arr: [1] }, { arr: sparseEmpty3 })
    assert.deepEqual(patchNewArrLenChange, { arr: [null, null, null] })
    assertNoDirtyPatchValues(patchNewArrLenChange, 'new Array(3) length-change')

    // 7. Root key deletion / undefined must NOT early-return (sibling updates/adds still emit) and must clear to null (never undefined).
    const patchRootMixed = diffViewModel(
      { removed: 1, toUndef: 'old', wasNull: null, keep: 10 },
      { toUndef: undefined, keep: 20, added: 30 }
    )
    assert.deepStrictEqual(patchRootMixed, { removed: null, toUndef: null, keep: 20, added: 30 })
    assertNoDirtyPatchValues(patchRootMixed, 'root key deletion + undefined + sibling updates')

    // 8. Non-root nested object field turning undefined must resend sanitized parent object (stripping undefined key, no stale value).
    const patchNestedUndef = diffViewModel(
      { panel: { keep: 'ok', drop: 'old', bad: 5 } },
      { panel: { keep: 'ok', drop: undefined, bad: NaN } }
    )
    assert.deepStrictEqual(patchNestedUndef, { panel: { keep: 'ok', bad: null } })
    assert.equal(Object.prototype.hasOwnProperty.call(patchNestedUndef.panel, 'drop'), false)
    assertNoDirtyPatchValues(patchNestedUndef, 'nested object undefined field')

    // 9. Equivalent dirty array values normalizing to null produce strictly {} (zero redundant patch).
    // eslint-disable-next-line no-sparse-arrays
    const patchNaNToHole = diffViewModel({ arr: [NaN] }, { arr: [, ] })
    assert.deepStrictEqual(patchNaNToHole, {})
    assert.equal(Object.keys(patchNaNToHole).length, 0)
    const patchInfToNaN = diffViewModel({ arr: [Infinity] }, { arr: [NaN] })
    assert.deepStrictEqual(patchInfToNaN, {})
    assert.equal(Object.keys(patchInfToNaN).length, 0)
  })

  await t.test('P2_02_focusLane_p_zero_centis_1_to_4ms_vs_no_pace_and_2swimmer_lane', () => {
    // 1. Array form: mixed 1ms, 4ms (round to 0 centis), 5ms (1 centi), 25000ms, and no pace on 5-swimmer lane.
    let cfg1 = Config.createDefaultConfig()
    cfg1.countdownSec = 0
    cfg1.graceMs = 10000
    cfg1 = Config.updateLaneSettings(cfg1, 1, { swimmerCount: 5, staggerMs: 0 })
    cfg1 = Config.updateSet(cfg1, 0, { distanceMeters: 50, periodMs: 30000, repetitions: 6, restMs: 0 })
    const s1 = Engine.createDrillSession({ id: 'p202-array-zero-cs', owner: OWNER, config: cfg1, wallNow: WALL })
    const slotNets = [1, 4, 5, 25000, null]
    const evs1 = []
    for (let r = 1; r <= 3; r++) {
      const base = (r - 1) * 30000
      for (let slot = 1; slot <= 5; slot++) {
        if (slotNets[slot - 1] !== null) evs1.push({ t: base + slotNets[slot - 1], slotNo: slot })
      }
    }
    evs1.sort((a, b) => a.t - b.t || a.slotNo - b.slotNo)
    for (const ev of evs1) {
      Engine.advanceClock(s1, { time: ev.t, wall: WALL + ev.t })
      assert.equal(Engine.recordTouch(s1, { time: ev.t, wall: WALL + ev.t }, { laneNo: 1, slotNo: ev.slotNo }).ok, true)
    }
    Engine.advanceClock(s1, { time: 95000, wall: WALL + 95000 })
    const vm1 = buildDrillViewModel({ session: s1, config: cfg1, auth: { status: 'allowed' }, activeMs: 95000, maySeeName: () => true })
    assert.deepEqual(vm1.focusLane.p, [1, 1, 2, 2501, 0], 'array form must encode valid centis as centis+1 and no pace as 0')
    assert.equal(renderWxmlPaceRef(vm1, 0), '参考配速 00:00.00', '1ms valid pace must render 00:00.00')
    assert.equal(renderWxmlPaceRef(vm1, 1), '参考配速 00:00.00', '4ms valid pace must render 00:00.00')
    assert.equal(renderWxmlPaceRef(vm1, 2), '参考配速 00:00.01', '5ms valid pace must render 00:00.01')
    assert.equal(renderWxmlPaceRef(vm1, 3), '参考配速 00:25.00', '25000ms valid pace must render 00:25.00')
    assert.equal(renderWxmlPaceRef(vm1, 4), '', 'no reliable pace must remain hidden')

    // 2. Compact [mask, centis] form: uniform 3ms valid pace on slots 1 & 3 (4-swimmer lane), slots 2 & 4 have no pace.
    let cfg2 = Config.createDefaultConfig()
    cfg2.countdownSec = 0
    cfg2.graceMs = 10000
    cfg2 = Config.updateLaneSettings(cfg2, 1, { swimmerCount: 4, staggerMs: 0 })
    cfg2 = Config.updateSet(cfg2, 0, { distanceMeters: 50, periodMs: 30000, repetitions: 6, restMs: 0 })
    const s2 = Engine.createDrillSession({ id: 'p202-mask-zero-cs', owner: OWNER, config: cfg2, wallNow: WALL })
    for (let r = 1; r <= 3; r++) {
      const tMs = (r - 1) * 30000 + 3
      Engine.advanceClock(s2, { time: tMs, wall: WALL + tMs })
      assert.equal(Engine.recordTouch(s2, { time: tMs, wall: WALL + tMs }, { laneNo: 1, slotNo: 1 }).ok, true)
      assert.equal(Engine.recordTouch(s2, { time: tMs, wall: WALL + tMs }, { laneNo: 1, slotNo: 3 }).ok, true)
    }
    Engine.advanceClock(s2, { time: 95000, wall: WALL + 95000 })
    const vm2 = buildDrillViewModel({ session: s2, config: cfg2, auth: { status: 'allowed' }, activeMs: 95000, maySeeName: () => true })
    assert.deepEqual(vm2.focusLane.p, [5, 0], 'compact [mask, centis] form must encode bitmask=5 and centis=0')
    assert.equal(renderWxmlPaceRef(vm2, 0), '参考配速 00:00.00')
    assert.equal(renderWxmlPaceRef(vm2, 1), '')
    assert.equal(renderWxmlPaceRef(vm2, 2), '参考配速 00:00.00')
    assert.equal(renderWxmlPaceRef(vm2, 3), '')

    // 3. 2-swimmer focus lane in a 4-swimmer pool (useClockDerived=true, rows.length===2) must have zero ambiguity with [mask, centis].
    const checkTwoSwimmerLane = (nets, expectedP, expectedText) => {
      let cfg3 = Config.createDefaultConfig()
      cfg3.countdownSec = 0
      cfg3.graceMs = 10000
      cfg3 = Config.updateLaneSettings(cfg3, 1, { swimmerCount: 2, staggerMs: 0 })
      cfg3 = Config.addLane(cfg3, 1)
      cfg3 = Config.updateLaneSettings(cfg3, 2, { swimmerCount: 2, staggerMs: 0 })
      cfg3 = Config.updateSet(cfg3, 0, { distanceMeters: 50, periodMs: 30000, repetitions: 6, restMs: 0 })
      const s3 = Engine.createDrillSession({ id: 'p202-2sw-pool', owner: OWNER, config: cfg3, wallNow: WALL })
      const evs3 = []
      for (let r = 1; r <= 3; r++) {
        const base = (r - 1) * 30000
        for (let slot = 1; slot <= 2; slot++) {
          if (nets[slot - 1] !== null) evs3.push({ t: base + nets[slot - 1], slotNo: slot })
        }
      }
      evs3.sort((a, b) => a.t - b.t || a.slotNo - b.slotNo)
      for (const ev of evs3) {
        Engine.advanceClock(s3, { time: ev.t, wall: WALL + ev.t })
        assert.equal(Engine.recordTouch(s3, { time: ev.t, wall: WALL + ev.t }, { laneNo: 1, slotNo: ev.slotNo }).ok, true)
      }
      Engine.advanceClock(s3, { time: 95000, wall: WALL + 95000 })
      const vm3 = buildDrillViewModel({ session: s3, config: cfg3, auth: { status: 'allowed' }, activeMs: 95000, maySeeName: () => true })
      assert.equal(vm3.focusLane.useClockDerived, true)
      assert.equal(vm3.focusLane.rows.length, 2)
      assert.deepEqual(vm3.focusLane.p, expectedP)
      assert.equal(renderWxmlPaceRef(vm3, 0), expectedText[0])
      assert.equal(renderWxmlPaceRef(vm3, 1), expectedText[1])
    }
    checkTwoSwimmerLane([3, 3], [1, 1], ['参考配速 00:00.00', '参考配速 00:00.00'])
    checkTwoSwimmerLane([3, null], [1, 0], ['参考配速 00:00.00', ''])
    checkTwoSwimmerLane([25000, 25000], [2501, 2501], ['参考配速 00:25.00', '参考配速 00:25.00'])

    // 4. Defensive check: malformed focusLane.p values render '' cleanly.
    for (const badP of ['', [-1, 0], [5, -1], [NaN, 0], ['x', 0]]) {
      const poisoned = structuredClone(vm2)
      poisoned.focusLane.p = badP
      assert.equal(renderWxmlPaceRef(poisoned, 0), '')
      assert.equal(renderWxmlPaceRef(poisoned, 2), '')
    }
  })

  await t.test('P1_01_extreme_B_ppp_long_period_360000ms_and_3600000ms_lt_1024B', async st => {
    const names = ['爱新觉罗慕容雪晴', '赫舍里氏长空月华', '乌拉那拉青云鹤鸣', '叶赫那拉明月心澜']
    const roster = names.map((name, i) => ({ _id: `sw-p101bppp-${i}`, name, teamId: 't-1', status: 'active' }))

    const runLongPeriod = async (subT, { label, g1PeriodMs, g1BaseNetMs, g2Periods, carryCount = 6 }) => {
      let cfg = Config.createDefaultConfig()
      cfg.setSyncMode = 'independent'
      cfg.countdownSec = 0
      cfg.graceMs = 10000
      cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 12, staggerMs: 0 })
      for (let i = 1; i < 4; i++) {
        cfg = Config.addLane(cfg, i)
        cfg = Config.updateLaneSettings(cfg, i + 1, { swimmerCount: 1, staggerMs: 0 })
      }
      cfg = Config.updateSet(cfg, 0, { distanceMeters: 50, periodMs: g1PeriodMs, repetitions: 4, restMs: 0 })
      cfg = Config.addSet(cfg, 0)
      cfg = Config.updateSet(cfg, 1, { distanceMeters: 100, periodMs: g2Periods[0], repetitions: 2, restMs: 0 })
      for (let i = 1; i < 4; i++) cfg = Config.setLaneOverride(cfg, 1, i + 1, { periodMs: g2Periods[i] })
      for (let i = 0; i < 4; i++) cfg = Config.assignSwimmerToSlot(cfg, i + 1, 1, { id: roster[i]._id, name: roster[i].name, teamId: 't-1' }).config

      const earlySlots = []
      for (let j = 0; j < 12 - carryCount; j++) earlySlots.push(j + 2)
      const earlySet = new Set(earlySlots)

      const events = []
      for (let r = 1; r <= 3; r++) {
        const base = (r - 1) * g1PeriodMs
        const delta = r === 1 ? -1000 : r === 3 ? 1000 : 0
        for (let slot = 1; slot <= 12; slot++) {
          events.push({ t: base + g1BaseNetMs + (slot - 1) * 500 + delta, laneNo: 1, slotNo: slot })
        }
        for (let ln = 2; ln <= 4; ln++) events.push({ t: base + g1BaseNetMs + 5000, laneNo: ln, slotNo: 1 })
      }
      const lastStart = 3 * g1PeriodMs
      for (const slot of earlySlots) events.push({ t: lastStart + g1BaseNetMs + 5000, laneNo: 1, slotNo: slot })
      for (let ln = 2; ln <= 4; ln++) events.push({ t: lastStart + g1BaseNetMs + 5000, laneNo: ln, slotNo: 1 })
      events.sort((a, b) => a.t - b.t || a.laneNo - b.laneNo || a.slotNo - b.slotNo)

      const boundaryMs = 4 * g1PeriodMs
      const s = Engine.createDrillSession({ id: 'drl-m1234567-abcdef', owner: OWNER, config: cfg, wallNow: WALL })
      for (const ev of events) {
        Engine.advanceClock(s, { time: ev.t, wall: WALL + ev.t })
        assert.equal(Engine.recordTouch(s, { time: ev.t, wall: WALL + ev.t }, { laneNo: ev.laneNo, slotNo: ev.slotNo }).ok, true)
      }
      const opts = { session: s, config: cfg, auth: { status: 'allowed' }, maySeeName: () => true, padLayout: 'per_lane' }
      Engine.advanceClock(s, { time: boundaryMs - 30, wall: WALL + boundaryMs - 30 })
      const vm1 = buildDrillViewModel({ ...opts, activeMs: boundaryMs - 30, flashActive: false })

      // Verify full real WXML rendering on vm1 (including rows backed by focusLane.b).
      for (let i = 0; i < 12; i++) {
        const isEarly = earlySet.has(i + 1)
        assert.equal(renderWxmlRowRound(vm1, i), isEarly ? '完成' : 'R4')
        assert.equal(renderWxmlRowStatus(vm1, i), isEarly ? '本组完成' : (i === 0 ? '候选 · 游进中' : '游进中'))
        assert.equal(renderWxmlEtaHint(vm1, i), isEarly ? '' : '即将触壁')
      }

      Engine.advanceClock(s, { time: boundaryMs + 20, wall: WALL + boundaryMs + 20 })
      let refVm2 = null
      for (const flashActive of [false, true]) {
        const vm2 = buildDrillViewModel({ ...opts, activeMs: boundaryMs + 20, flashActive })
        if (flashActive) refVm2 = vm2
        assert.ok(Array.isArray(vm2.focusLane.b) && vm2.focusLane.b.length === 2, `${label} must activate secondary row template focusLane.b`)
        assert.equal(evalWxmlT4(mainExprT4, vm2), '00:00.02')
        assert.equal(evalWxmlT4(overdueExprT4, vm2), `宽限中(超时${carryCount}人) 1道 爱新觉罗慕容雪晴 +00.02s · 剩10.0s`)
        const expectedCarryLive = formatScoreMs(g1PeriodMs + 20, true)
        for (let i = 0; i < 12; i++) {
          const isCarry = !earlySet.has(i + 1)
          const expectedPace = formatScoreMs(g1BaseNetMs + i * 500, true)
          assert.equal(renderWxmlRowRound(vm2, i), isCarry ? 'R4' : 'R1')
          assert.equal(renderWxmlRowStatus(vm2, i), isCarry ? '第1组 · 超时 +00.02s' : '游进中')
          assert.equal(renderWxmlRowLiveNet(vm2, i), isCarry ? expectedCarryLive : '00:00.02')
          assert.equal(renderWxmlPaceRef(vm2, i), isCarry ? ('参考配速 ' + expectedPace) : '')
          assert.equal(renderWxmlEtaHint(vm2, i), '')
          assert.equal(
            drillFmt.laneLastNetText(vm2.focusLane.rows[i], vm2.focusLane.lastNets, i, 12),
            isCarry ? formatScoreMs(g1BaseNetMs + i * 500 + 1000, true) : '—'
          )
        }

        const patch = diffViewModel(vm1, vm2)
        const patchKeys = Object.keys(patch)
        assert.ok(patchKeys.length > 0, `${label} direct flash=${flashActive} patch must be non-empty`)
        assert.equal(Object.prototype.hasOwnProperty.call(patch, 'focusLane.clockMs'), true)
        assert.equal(Object.prototype.hasOwnProperty.call(patch, 'focusLane.b'), true)
        assert.equal(Object.prototype.hasOwnProperty.call(patch, 'topBar.s'), true)
        assert.equal(Object.prototype.hasOwnProperty.call(patch, 'laneStrip.s'), true)
        assert.equal(Object.prototype.hasOwnProperty.call(patch, 'laneStrip.p'), true)
        assert.equal(Object.prototype.hasOwnProperty.call(patch, 'focusLane.rows'), false)
        assert.equal(Object.prototype.hasOwnProperty.call(patch, 'laneCards'), false)
        const bytes = Buffer.byteLength(JSON.stringify(patch), 'utf8')
        assert.ok(bytes > 0 && bytes < 1024, `${label} direct flash=${flashActive} exceeded: ${bytes}B`)
      }

      // Privacy redaction check
      const vmRedact = buildDrillViewModel({ ...opts, activeMs: boundaryMs + 20, maySeeName: () => false, flashActive: true })
      assert.equal(evalWxmlT4(overdueExprT4, vmRedact), `宽限中(超时${carryCount}人) 1道 1号 +00.02s · 剩10.0s`)
      for (const n of names) assert.equal(JSON.stringify(vmRedact).includes(n), false)

      // Mounted per_lane path via real _clock + _publish(true) + real 50ms timer tick across boundaryMs-30 -> boundaryMs+20.
      const env = mountDrill(subT, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'], roster })
      env.page.onShow()
      await flush()
      env.page._config = structuredClone(cfg)
      for (const sw of roster) env.page._verifiedAthletes.set(sw._id, { teamId: 't-1', name: sw.name, authRound: env.page._authRound })
      env.page.onStartDrill()
      env.page._stopTimers()
      let curMs = 0
      for (const ev of events) {
        const dt = ev.t - curMs
        if (dt > 0) { env.advance(dt); curMs = ev.t }
        const sample = env.page._clock.sample()
        Engine.advanceClock(env.page._session, sample)
        assert.equal(Engine.recordTouch(env.page._session, sample, { laneNo: ev.laneNo, slotNo: ev.slotNo }).ok, true)
      }
      env.advance((boundaryMs - 30) - curMs)
      const preSample = env.page._clock.sample()
      env.page._activeMs = preSample.time
      Engine.advanceClock(env.page._session, preSample)
      env.page._publish(true)
      env.page._startTick()
      assert.equal(env.page.data.clockPanel.flashActive, false)

      const patches = []
      const origSetData = env.page.setData
      env.page.setData = function (p) { patches.push(p); return origSetData.call(this, p) }
      try { env.advance(50) } finally { env.page.setData = origSetData }
      assert.equal(env.page.data.clockPanel.flashActive, true, `${label} mounted must include real flashActive`)
      let mountedBytes = 0
      const mountedKeys = new Set()
      for (const p of patches) {
        mountedBytes += Buffer.byteLength(JSON.stringify(p), 'utf8')
        for (const k of Object.keys(p)) mountedKeys.add(k)
      }
      assert.ok(patches.length > 0 && mountedKeys.size > 0 && mountedBytes > 0 && mountedBytes < 1024, `${label} mounted exceeded: ${mountedBytes}B`)
      assert.equal(mountedKeys.has('focusLane.clockMs'), true)
      assert.equal(mountedKeys.has('focusLane.b'), true)
      // Verify frozen drill.js _patchFocusLaneLastNet produced exact same lastNets and full WXML row equivalence.
      assert.equal(env.page.data.focusLane.lastNets, refVm2.focusLane.lastNets)
      for (let i = 0; i < 12; i++) {
        assert.equal(renderWxmlRowRound(env.page.data, i), renderWxmlRowRound(refVm2, i))
        assert.equal(renderWxmlRowStatus(env.page.data, i), renderWxmlRowStatus(refVm2, i))
        assert.equal(renderWxmlRowLiveNet(env.page.data, i), renderWxmlRowLiveNet(refVm2, i))
        assert.equal(renderWxmlPaceRef(env.page.data, i), renderWxmlPaceRef(refVm2, i))
      }

      // Steady next 50ms tick: dock delta === 0B, focusLane.b unchanged.
      const steadyPatches = []
      env.page.setData = function (p) { steadyPatches.push(p); return origSetData.call(this, p) }
      try { env.advance(50) } finally { env.page.setData = origSetData }
      let steadyDock = 0
      const steadyKeys = new Set()
      for (const p of steadyPatches) {
        for (const [k, v] of Object.entries(p)) {
          steadyKeys.add(k)
          if (k === 'dock' || k.startsWith('dock.')) steadyDock += Buffer.byteLength(JSON.stringify({ [k]: v }), 'utf8')
        }
      }
      assert.ok(steadyPatches.length > 0 && steadyKeys.has('focusLane.clockMs'))
      assert.equal(steadyKeys.has('focusLane.b'), false)
      assert.equal(steadyDock, 0, `${label} steady 50ms dock delta must be 0B`)

      // Direct onHide & onUnload scrub focusLane.p / e / b, clockPanel.o, and all names.
      assert.ok(Array.isArray(env.page.data.focusLane.b) && env.page.data.focusLane.b.length === 2)
      env.page.onHide()
      assert.equal(env.page.data.focusLane.p || '', '')
      assert.equal(env.page.data.focusLane.e || '', '')
      assert.equal(env.page.data.focusLane.b || '', '')
      assert.equal(env.page.data.clockPanel.o || '', '')
      for (const n of names) assert.equal(JSON.stringify(env.page.data).includes(n), false)
      env.page.onUnload()
      assert.equal(env.page.data.focusLane.p || '', '')
      assert.equal(env.page.data.focusLane.e || '', '')
      assert.equal(env.page.data.focusLane.b || '', '')
    }

    await st.test('B_ppp_360000ms_codex_base20s', sst => runLongPeriod(sst, {
      label: 'P1-01 B+++ 360000ms base20s',
      g1PeriodMs: 360000, g1BaseNetMs: 20000, g2Periods: [45555, 50555, 55555, 3599999], carryCount: 6
    }))
    await st.test('B_ppp_360000ms_high_net_300s', sst => runLongPeriod(sst, {
      label: 'P1-01 B+++ 360000ms base300s',
      g1PeriodMs: 360000, g1BaseNetMs: 300000, g2Periods: [45555, 50555, 55555, 3599999], carryCount: 6
    }))
    await st.test('B_ppp_3600000ms_max_period_base3500s', sst => runLongPeriod(sst, {
      label: 'P1-01 B+++ 3600000ms base3500s',
      g1PeriodMs: 3600000, g1BaseNetMs: 3500000, g2Periods: [45555, 50555, 55555, 3599999], carryCount: 6
    }))
    await st.test('B_ppp_3600000ms_quad_7digit_g2_carry6', sst => runLongPeriod(sst, {
      label: 'P1-01 B+++ 3600000ms quad7dec carry6',
      g1PeriodMs: 3600000, g1BaseNetMs: 3500000, g2Periods: [3599999, 3599998, 3599997, 3599996], carryCount: 6
    }))
    await st.test('B_ppp_3600000ms_quad_7digit_g2_carry7_non_carry_b', sst => runLongPeriod(sst, {
      label: 'P1-01 B+++ 3600000ms quad7dec carry7',
      g1PeriodMs: 3600000, g1BaseNetMs: 3500000, g2Periods: [3599999, 3599998, 3599997, 3599996], carryCount: 7
    }))
  })

  await t.test('P2_02_non_empty_focusLane_p_direct_hide_unload_auth_scrub_and_cross_identity', async st => {
    const names = ['爱新觉罗慕容雪晴', '赫舍里氏长空月华', '乌拉那拉青云鹤鸣', '叶赫那拉明月心澜']
    const roster = names.map((name, i) => ({ _id: `sw-p202-${i}`, name, teamId: 't-1', status: 'active' }))
    let cfg = Config.createDefaultConfig()
    cfg.setSyncMode = 'independent'
    cfg.countdownSec = 0
    cfg.graceMs = 10000
    cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 12, staggerMs: 0 })
    for (let i = 1; i < 4; i++) {
      cfg = Config.addLane(cfg, i)
      cfg = Config.updateLaneSettings(cfg, i + 1, { swimmerCount: 1, staggerMs: 0 })
    }
    cfg = Config.updateSet(cfg, 0, { distanceMeters: 50, periodMs: 30000, repetitions: 3, restMs: 0 })
    cfg = Config.addSet(cfg, 0)
    cfg = Config.updateSet(cfg, 1, { distanceMeters: 100, periodMs: 45500, repetitions: 2, restMs: 0 })
    for (let i = 0; i < 4; i++) cfg = Config.assignSwimmerToSlot(cfg, i + 1, 1, { id: roster[i]._id, name: roster[i].name, teamId: 't-1' }).config

    const mountWithActiveFocusLaneP = async (subT) => {
      const env = mountDrill(subT, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'], roster })
      env.page.onShow()
      await flush()
      env.page._config = structuredClone(cfg)
      for (const sw of roster) env.page._verifiedAthletes.set(sw._id, { teamId: 't-1', name: sw.name, authRound: env.page._authRound })
      env.page.onStartDrill()
      for (let r = 1; r <= 2; r++) {
        const tMs = (r - 1) * 30000 + 25000
        env.advance(tMs - env.page._session.state.activeMs)
        for (let slot = 1; slot <= 12; slot++) assert.equal(Engine.recordTouch(env.page._session, { time: tMs, wall: WALL + tMs }, { laneNo: 1, slotNo: slot }).ok, true)
        for (let ln = 2; ln <= 4; ln++) assert.equal(Engine.recordTouch(env.page._session, { time: tMs, wall: WALL + tMs }, { laneNo: ln, slotNo: 1 }).ok, true)
      }
      env.advance(85000 - env.page._session.state.activeMs)
      for (const slot of [2, 3, 4, 5, 6, 7]) assert.equal(Engine.recordTouch(env.page._session, { time: 85000, wall: WALL + 85000 }, { laneNo: 1, slotNo: slot }).ok, true)
      for (let ln = 2; ln <= 4; ln++) assert.equal(Engine.recordTouch(env.page._session, { time: 85000, wall: WALL + 85000 }, { laneNo: ln, slotNo: 1 }).ok, true)
      // Stay at 89970ms (BEFORE G1->G2 transition!) so focusLane.p holds real mature paceRef payload.
      env.advance(89970 - env.page._session.state.activeMs)
      assert.ok(Array.isArray(env.page.data.focusLane.p) && env.page.data.focusLane.p.length > 0,
        'precondition: focusLane.p must be non-empty before direct exit')
      assert.equal(renderWxmlPaceRef(env.page.data, 1), '参考配速 00:25.00')
      return env
    }

    // 1. Direct onHide + direct auth unknown + direct auth denied (all starting from verified non-empty focusLane.p)
    await st.test('direct_hide_and_auth_invalidation_scrub', async sst => {
      const env1 = await mountWithActiveFocusLaneP(sst)
      const hidePatches = []
      const origSetData = env1.page.setData
      env1.page.setData = function (p) { hidePatches.push(p); return origSetData.call(this, p) }
      try { env1.page.onHide() } finally { env1.page.setData = origSetData }
      assert.ok(hidePatches.some(p => p.focusLane && p.focusLane.p === '' && p.focusLane.e === ''), 'onHide _publish must explicitly emit empty focusLane.p and focusLane.e')
      assert.equal(env1.page.data.focusLane.p || '', '', 'direct onHide must scrub non-empty focusLane.p')
      assert.equal(env1.page.data.focusLane.e || '', '', 'direct onHide must scrub focusLane.e')
      assert.equal(renderWxmlPaceRef(env1.page.data, 1), '')
      assert.equal(JSON.stringify(env1.page.data).includes('2500'), false)
      assert.equal(env1.page.data.clockPanel.o || '', '')

      // Resume back -> focusLane.p returns -> direct auth unknown must clear focusLane.p === ''
      env1.page.onShow()
      await flush()
      env1.page.onResume()
      assert.equal(renderWxmlPaceRef(env1.page.data, 1), '参考配速 00:25.00')
      env1.page._applyAuthorization({ status: 'unknown' })
      assert.equal(env1.page.data.focusLane.p, '', 'auth unknown must clear focusLane.p to empty string')
      assert.equal(env1.page.data.focusLane.e, '', 'auth unknown must clear focusLane.e to empty string')
      assert.equal(renderWxmlPaceRef(env1.page.data, 1), '')

      // Resume back -> focusLane.p returns -> direct auth denied must scrub focusLane.p
      env1.page.onShow()
      await flush()
      env1.page.onResume()
      assert.equal(renderWxmlPaceRef(env1.page.data, 1), '参考配速 00:25.00')
      env1.page._applyAuthorization({ status: 'denied' })
      assert.equal(env1.page.data.focusLane.p || '', '', 'auth denied must scrub focusLane.p')
      assert.equal(env1.page.data.focusLane.e || '', '', 'auth denied must scrub focusLane.e')
      assert.equal(renderWxmlPaceRef(env1.page.data, 1), '')
      env1.page.onUnload()
    })

    // 2. Direct onUnload WITHOUT calling onHide or set-transition first (fresh instance with non-empty focusLane.p)
    await st.test('direct_unload_scrub_without_preclear', async sst => {
      const env2 = await mountWithActiveFocusLaneP(sst)
      env2.page.onUnload()
      assert.equal(env2.page.data.focusLane.p || '', '', 'direct onUnload must scrub non-empty focusLane.p')
      assert.equal(env2.page.data.focusLane.e || '', '', 'direct onUnload must scrub focusLane.e')
      assert.equal(renderWxmlPaceRef(env2.page.data, 1), '')
    })

    // 3. Cross-instance & cross-identity mount has zero residue of focusLane.p
    await st.test('cross_instance_cross_identity_isolation', async sst => {
      const envOther = mountDrill(sst, { mode: 'send-off' }, {
        owner: { account: 'coach-B', scope: 'club-B' },
        role: 'coach',
        teamIds: ['t-other'],
        roster: []
      })
      envOther.page.onShow()
      await flush()
      assert.equal(envOther.page.data.focusLane.p || '', '')
      assert.equal(envOther.page.data.focusLane.e || '', '')
      assert.equal(renderWxmlPaceRef(envOther.page.data, 1), '')
      envOther.page.onUnload()
    })
  })

  const runCrossDistanceMatrix = async (st, { label, names, g1Dist = 50, g2Dist = 100, g2Periods, lane1Swimmers = 10, maxDirectBytes, maxMountedBytes }) => {
    const earlyL1 = lane1Swimmers === 12 ? [2, 3, 4, 5, 6, 7] : [2, 3, 4, 5, 6]
    const roster = names.map((name, i) => ({ _id: `sw-cd-${label}-${i}`, name, teamId: 't-1', status: 'active' }))
    const touchAll = session => {
      for (const slotNo of earlyL1) {
        assert.equal(Engine.recordTouch(session, { time: 25000, wall: WALL + 25000, mode: 'mono', fault: '' }, { nowMs: 25000, wallNow: WALL + 25000, laneNo: 1, slotNo }).ok, true)
      }
      for (let ln = 2; ln <= 4; ln++) {
        assert.equal(Engine.recordTouch(session, { time: 25000, wall: WALL + 25000, mode: 'mono', fault: '' }, { nowMs: 25000, wallNow: WALL + 25000, laneNo: ln, slotNo: 1 }).ok, true)
      }
    }

    // 1. Mounted per_lane path
    const env = mountDrill(st, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'], roster })
    env.page.onShow()
    await flush()
    env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'setSyncMode', value: 'independent' } } })
    env.page.onChangeSwimmerCount({ currentTarget: { dataset: { delta: lane1Swimmers - 4 } } })
    env.page.onSetStagger({ currentTarget: { dataset: { value: 0 } } })
    for (let i = 1; i < 4; i++) {
      env.page.onAddLane()
      env.page.onSelectConfigLane({ currentTarget: { dataset: { lane: i + 1 } } })
      const delta = 1 - env.page._config.lanes[i].swimmerCount
      if (delta !== 0) env.page.onChangeSwimmerCount({ currentTarget: { dataset: { delta } } })
      env.page.onSetStagger({ currentTarget: { dataset: { value: 0 } } })
    }
    env.page.onSelectConfigLane({ currentTarget: { dataset: { lane: 1 } } })
    env.page.onSetDistance({ currentTarget: { dataset: { value: g1Dist } } })
    env.page.onSetPeriod({ currentTarget: { dataset: { value: 30000 } } })
    env.page.onChangeReps({ currentTarget: { dataset: { delta: -9 } } }) // Set 1: 1 rep
    env.page.onAddSet()
    env.page.onSelectConfigSet({ currentTarget: { dataset: { index: 0 } } })
    env.page.onSetRest({ currentTarget: { dataset: { value: 0 } } })
    env.page.onSelectConfigSet({ currentTarget: { dataset: { index: 1 } } })
    env.page.onSetDistance({ currentTarget: { dataset: { value: g2Dist } } })
    env.page.onSetPeriod({ currentTarget: { dataset: { value: g2Periods[0] } } })
    env.page.onChangeReps({ currentTarget: { dataset: { delta: 1 } } }) // Set 2: 2 reps
    for (let i = 1; i < 4; i++) {
      env.page._config = Config.setLaneOverride(env.page._config, 1, i + 1, { periodMs: g2Periods[i] })
    }
    for (const [i, sw] of roster.entries()) {
      env.page.onSelectConfigLane({ currentTarget: { dataset: { lane: i + 1 } } })
      await env.page.onOpenRoster({ currentTarget: { dataset: { slot: 1 } } })
      await env.page.onChooseSwimmerForSlot({ currentTarget: { dataset: { id: sw._id } } })
    }
    env.page.onSelectConfigLane({ currentTarget: { dataset: { lane: 1 } } })
    env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
    env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'graceMs', value: 10000 } } })
    env.page.onStartDrill()
    env.advance(25000)
    touchAll(env.page._session)
    env.advance(29970 - env.page._session.state.activeMs)
    assert.equal(drillFmt.focusSpecText(env.page.data.focusLane, env.page.data.laneCards, env.page.data.laneStrip), `${g1Dist}m 00:30 × 1 · 错峰0s`)

    const patches = []
    const origSetData = env.page.setData
    env.page.setData = function (p) { patches.push(p); return origSetData.call(this, p) }
    try { env.advance(50) } finally { env.page.setData = origSetData }
    let mountedBytes = 0
    const mountedKeys = new Set()
    for (const p of patches) {
      mountedBytes += Buffer.byteLength(JSON.stringify(p), 'utf8')
      for (const k of Object.keys(p)) mountedKeys.add(k)
    }
    assert.ok(patches.length > 0 && mountedKeys.size > 0 && mountedBytes > 0 && mountedBytes <= maxMountedBytes,
      `${label} mounted exceeded: count=${patches.length} bytes=${mountedBytes}B (max=${maxMountedBytes}B)`)
    assert.equal(mountedKeys.has('focusLane.clockMs'), true)
    assert.equal(mountedKeys.has('topBar.s'), true)
    assert.equal(mountedKeys.has('laneStrip.s'), true)
    assert.equal(mountedKeys.has('laneStrip.p'), true)
    assert.equal(
      drillFmt.focusSpecText(env.page.data.focusLane, env.page.data.laneCards, env.page.data.laneStrip),
      `${g2Dist}m ${formatPeriodShort(g2Periods[0])} × 2 · 错峰0s`
    )
    assert.equal(
      drillFmt.padCandText(env.page.data.dock.lanePads[0], env.page.data.laneCards[0], env.page.data.laneStrip, env.page.data.dock.ps, 0, 4),
      `${names[0]} · R1(G1)`
    )

    // Subsequent ordinary 50ms steady tick must have 0B dock delta and < 1024B total.
    const steadyPatches = []
    env.page.setData = function (p) { steadyPatches.push(p); return origSetData.call(this, p) }
    try { env.advance(50) } finally { env.page.setData = origSetData }
    let steadyTotal = 0
    let steadyDock = 0
    const steadyKeys = new Set()
    for (const p of steadyPatches) {
      steadyTotal += Buffer.byteLength(JSON.stringify(p), 'utf8')
      for (const [k, v] of Object.entries(p)) {
        steadyKeys.add(k)
        if (k === 'dock' || k.startsWith('dock.')) steadyDock += Buffer.byteLength(JSON.stringify({ [k]: v }), 'utf8')
      }
    }
    assert.equal(steadyDock, 0, `${label} steady 50ms dock delta must be 0B`)
    assert.ok(steadyPatches.length > 0 && steadyKeys.size > 0 && steadyKeys.has('focusLane.clockMs') && steadyTotal > 0 && steadyTotal < 1024, `${label} steady 50ms total exceeded: ${steadyTotal}B`)
    env.page.onUnload()

    // 2. Direct VM diff path (flash=false & flash=true)
    let cfg = Config.createDefaultConfig()
    cfg.setSyncMode = 'independent'
    cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: lane1Swimmers, staggerMs: 0 })
    for (let i = 1; i < 4; i++) {
      cfg = Config.addLane(cfg, i)
      cfg = Config.updateLaneSettings(cfg, i + 1, { swimmerCount: 1, staggerMs: 0 })
    }
    cfg = Config.updateSet(cfg, 0, { distanceMeters: g1Dist, periodMs: 30000, repetitions: 1, restMs: 0 })
    cfg = Config.addSet(cfg, 0)
    cfg = Config.updateSet(cfg, 1, { distanceMeters: g2Dist, periodMs: g2Periods[0], repetitions: 2, restMs: 0 })
    for (let i = 1; i < 4; i++) cfg = Config.setLaneOverride(cfg, 1, i + 1, { periodMs: g2Periods[i] })
    for (const [i, sw] of roster.entries()) {
      cfg = Config.assignSwimmerToSlot(cfg, i + 1, 1, { id: sw._id, name: sw.name, teamId: sw.teamId }).config
    }
    cfg.countdownSec = 0
    cfg.graceMs = 10000
    const s = Engine.createDrillSession({ id: `v2018-cd-${label}`, owner: OWNER, config: cfg, wallNow: WALL })
    Engine.advanceClock(s, { time: 25000, wall: WALL + 25000 })
    touchAll(s)
    const opts = { session: s, config: cfg, auth: { status: 'allowed' }, maySeeName: () => true, padLayout: 'per_lane' }
    Engine.advanceClock(s, { time: 29970, wall: WALL + 29970 })
    const vm1 = buildDrillViewModel({ ...opts, activeMs: 29970, flashActive: false })
    Engine.advanceClock(s, { time: 30020, wall: WALL + 30020 })
    for (const flashActive of [false, true]) {
      const vm2 = buildDrillViewModel({ ...opts, activeMs: 30020, flashActive })
      const patch = diffViewModel(vm1, vm2)
      const bytes = Buffer.byteLength(JSON.stringify(patch), 'utf8')
      assert.ok(Object.keys(patch).length > 0 && bytes > 0 && bytes <= maxDirectBytes,
        `${label} direct flash=${flashActive} exceeded: ${bytes}B (max=${maxDirectBytes}B)`)
      assert.equal(Object.prototype.hasOwnProperty.call(patch, 'focusLane.clockMs'), true)
      assert.equal(Object.prototype.hasOwnProperty.call(patch, 'topBar.s'), true)
      assert.equal(Object.prototype.hasOwnProperty.call(patch, 'laneStrip.s'), true)
      assert.equal(Object.prototype.hasOwnProperty.call(patch, 'laneStrip.p'), true)
      assert.equal(Object.prototype.hasOwnProperty.call(patch, 'focusLane.rows'), false)
      assert.equal(Object.prototype.hasOwnProperty.call(patch, 'laneCards'), false)
    }
  }

  await t.test('P1_03h_cross_distance_50m_to_100m_5char_le_940B', st => runCrossDistanceMatrix(st, {
    label: 'cd-5c',
    names: ['欧阳慕容雪', '司马长空月', '上官青云鹤', '诸葛明月心'],
    g1Dist: 50,
    g2Dist: 100,
    g2Periods: [45500, 50500, 55500, 60500],
    lane1Swimmers: 10,
    maxDirectBytes: 940,
    maxMountedBytes: 940
  }))

  await t.test('P1_03h_cross_distance_50m_to_100m_8char_3dec_lt_1024B', st => runCrossDistanceMatrix(st, {
    label: 'cd-8c-3dec',
    names: ['爱新觉罗慕容雪晴', '赫舍里氏长空月华', '乌拉那拉青云鹤鸣', '叶赫那拉明月心澜'],
    g1Dist: 50,
    g2Dist: 100,
    g2Periods: [45555, 50555, 55555, 3599999],
    lane1Swimmers: 10,
    maxDirectBytes: 1023,
    maxMountedBytes: 1023
  }))

  await t.test('max_legal_12_swimmers_cross_distance_5char_and_8char_3dec', async st => {
    await st.test('12sw_5c_50m_to_100m', sst => runCrossDistanceMatrix(sst, {
      label: '12sw-5c',
      names: ['欧阳慕容雪', '司马长空月', '上官青云鹤', '诸葛明月心'],
      g1Dist: 50,
      g2Dist: 100,
      g2Periods: [45500, 50500, 55500, 60500],
      lane1Swimmers: 12,
      maxDirectBytes: 940,
      maxMountedBytes: 940
    }))
    await st.test('12sw_8c_3dec_50m_to_100m', sst => runCrossDistanceMatrix(sst, {
      label: '12sw-8c',
      names: ['爱新觉罗慕容雪晴', '赫舍里氏长空月华', '乌拉那拉青云鹤鸣', '叶赫那拉明月心澜'],
      g1Dist: 50,
      g2Dist: 100,
      g2Periods: [45555, 50555, 55555, 3599999],
      lane1Swimmers: 12,
      maxDirectBytes: 1023,
      maxMountedBytes: 1023
    }))
  })

  await t.test('max_legal_12_swimmers_dense_crossline_grace_and_all_overdue', () => {
    // 1. 4 lanes (12/1/1/1), 0s stagger, 30s x 2, 10s grace: cross-line 29970->30020 & grace expiry 39970->40020
    let c12 = Config.createDefaultConfig()
    c12.countdownSec = 0
    c12.graceMs = 10000
    c12 = Config.updateLaneSettings(c12, 1, { swimmerCount: 12, staggerMs: 0 })
    for (let i = 1; i < 4; i++) {
      c12 = Config.addLane(c12, i)
      c12 = Config.updateLaneSettings(c12, i + 1, { swimmerCount: 1, staggerMs: 0 })
    }
    c12 = Config.updateSet(c12, 0, { periodMs: 30000, repetitions: 2, restMs: 0 })
    const s12 = Engine.createDrillSession({ id: 'v2018-12sw-cross', owner: OWNER, config: c12, wallNow: WALL })
    Engine.advanceClock(s12, { time: 29970, wall: WALL + 29970 })
    const vCross1 = buildDrillViewModel({ session: s12, config: c12, auth: { status: 'allowed' }, activeMs: 29970, maySeeName: () => false, padLayout: 'per_lane' })
    Engine.advanceClock(s12, { time: 30020, wall: WALL + 30020 })
    const vCross2 = buildDrillViewModel({ session: s12, config: c12, auth: { status: 'allowed' }, activeMs: 30020, maySeeName: () => false, padLayout: 'per_lane', flashActive: true })
    const crossPatch = diffViewModel(vCross1, vCross2)
    const crossBytes = Buffer.byteLength(JSON.stringify(crossPatch), 'utf8')
    assert.ok(Object.keys(crossPatch).length > 0 && Object.prototype.hasOwnProperty.call(crossPatch, 'focusLane.clockMs') && Object.prototype.hasOwnProperty.call(crossPatch, 'laneStrip.s') && crossBytes > 0 && crossBytes < 1024, `12sw 0s cross-line exceeded: ${crossBytes}B`)
    assert.equal(vCross2.focusLane.rows.length, 12)
    assert.equal(vCross2.focusLane.rows.filter(r => drillFmt.isNetOverdue(r, true, vCross2.focusLane.clockMs, vCross2.focusLane.baseT)).length, 12)

    Engine.advanceClock(s12, { time: 39970, wall: WALL + 39970 })
    const vGrace1 = buildDrillViewModel({ session: s12, config: c12, auth: { status: 'allowed' }, activeMs: 39970, maySeeName: () => false, padLayout: 'per_lane' })
    Engine.advanceClock(s12, { time: 40020, wall: WALL + 40020 })
    const vGrace2 = buildDrillViewModel({ session: s12, config: c12, auth: { status: 'allowed' }, activeMs: 40020, maySeeName: () => false, padLayout: 'per_lane' })
    const gracePatch = diffViewModel(vGrace1, vGrace2)
    const graceBytes = Buffer.byteLength(JSON.stringify(gracePatch), 'utf8')
    assert.ok(Object.keys(gracePatch).length > 0 && Object.prototype.hasOwnProperty.call(gracePatch, 'focusLane.clockMs') && Object.prototype.hasOwnProperty.call(gracePatch, 'laneStrip.s') && Object.prototype.hasOwnProperty.call(gracePatch, 'focusLane.baseT') && graceBytes > 0 && graceBytes < 1024, `12sw 0s grace-expiry exceeded: ${graceBytes}B`)

    // 2. 12 swimmers 1s stagger all 12 simultaneously overdue with carryover prefix (31980 -> 32030ms)
    let c12o = Config.createDefaultConfig()
    c12o.countdownSec = 0
    c12o.graceMs = 15000
    c12o = Config.updateLaneSettings(c12o, 1, { swimmerCount: 12, staggerMs: 1000 })
    c12o = Config.updateSet(c12o, 0, { periodMs: 20000, repetitions: 1, restMs: 0 })
    c12o = Config.addSet(c12o, 0)
    c12o = Config.updateSet(c12o, 1, { periodMs: 20000, repetitions: 1, restMs: 0 })
    const s12o = Engine.createDrillSession({ id: 'v2018-12sw-ov', owner: OWNER, config: c12o, wallNow: WALL })
    Engine.advanceClock(s12o, { time: 31980, wall: WALL + 31980 })
    const vOv1 = buildDrillViewModel({ session: s12o, config: c12o, auth: { status: 'allowed' }, activeMs: 31980, maySeeName: () => false })
    Engine.advanceClock(s12o, { time: 32030, wall: WALL + 32030 })
    const vOv2 = buildDrillViewModel({ session: s12o, config: c12o, auth: { status: 'allowed' }, activeMs: 32030, maySeeName: () => false })
    assert.equal(vOv2.focusLane.rows.filter(r => drillFmt.isNetOverdue(r, true, vOv2.focusLane.clockMs, vOv2.focusLane.baseT)).length, 12)
    const ovPatch = diffViewModel(vOv1, vOv2)
    const ovBytes = Buffer.byteLength(JSON.stringify(ovPatch), 'utf8')
    assert.ok(Object.keys(ovPatch).length > 0 && Object.prototype.hasOwnProperty.call(ovPatch, 'focusLane.clockMs') && ovBytes > 0 && ovBytes < 1024, `12sw 1s all-overdue exceeded: ${ovBytes}B`)
  })

  await t.test('P2_04_records_1200_consistent_engine_cross_net_overdue_direct_and_mounted', async st => {
    const buildConsistent1200Session = () => {
      let cfg = Config.createDefaultConfig()
      cfg.countdownSec = 0
      cfg.graceMs = 10000
      cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 10, staggerMs: 0 })
      cfg = Config.setLaneCount(cfg, 4, 1)
      cfg = Config.updateSet(cfg, 0, { distanceMeters: 100, periodMs: 90000, repetitions: 10, restMs: 0 })
      cfg = Config.addSet(cfg, 0) // Set 2: 10 reps
      cfg = Config.addSet(cfg, 0) // Set 3: 10 reps
      cfg = Config.addSet(cfg, 0) // Set 4 (active): 2 reps
      cfg = Config.updateSet(cfg, 3, { distanceMeters: 100, periodMs: 90000, repetitions: 2, restMs: 0 })

      const s = Engine.createDrillSession({ id: 'v2018-perf-1200', owner: OWNER, config: cfg, wallNow: WALL })
      let seq = 0
      // Sets 0..2 fully completed: 3 sets * 10 reps * 4 lanes * 10 swimmers = 1200 exact consistent records.
      for (let setIdx = 0; setIdx < 3; setIdx++) {
        for (let rep = 1; rep <= 10; rep++) {
          for (let l = 1; l <= 4; l++) {
            for (let sl = 1; sl <= 10; sl++) {
              seq++
              const plannedStartMs = setIdx * 900000 + (rep - 1) * 90000
              const netMs = 50000 + (sl % 5) * 100
              const sampleMs = plannedStartMs + netMs
              assert.equal(sampleMs - plannedStartMs, netMs)
              s.records.push(Records.createDrillRecord({
                id: `v18p.${seq}`,
                seq,
                setIndex: setIdx,
                setNo: setIdx + 1,
                laneNo: l,
                slotNo: sl,
                round: rep,
                periodMs: 90000,
                plannedStartMs,
                sampleMs,
                netMs,
                overtimeMs: 0,
                status: 'COMPLETED',
                createdAtWall: WALL + sampleMs
              }))
            }
          }
        }
      }
      assert.equal(s.records.length, 1200)
      // Synchronize full engine runtime state to Set 4 start (2700000ms), then advance to 2789970ms (30ms before Set 4 R1 deadline 2790000ms).
      s.state.phase = 'RUNNING'
      s.state.activeMs = 2700000
      s.state.cueCursorMs = 2700000
      s.state.nextSeq = seq
      s.state.revision = seq + 1
      s.state.openAttempts = []
      for (let i = 0; i < s.state.lanes.length; i++) {
        s.state.lanes[i].setIndex = 3
        s.state.lanes[i].setAnchorMs = 2700000
        s.state.lanes[i].lanePhase = 'ACTIVE'
        s.state.lanes[i].restStartMs = null
        s.state.lanes[i].restEndMs = null
        s.state.lanes[i].nextRoundBySlot = Array(10).fill(1)
        s.state.lanes[i].endWhistleFiredForSet = 2
      }
      Engine.advanceClock(s, { time: 2789970, wall: WALL + 2789970 })
      assert.equal(Records.countOpenAttempts(s.state), 40, 'all 40 Set 4 R1 open attempts must be materialized consistently')
      return { cfg, s }
    }

    // 1. Direct VM path (single & per_lane) across real net-overdue boundary 2789970 -> 2790020 -> 2790070ms
    for (const padLayout of ['single', 'per_lane']) {
      const { cfg, s } = buildConsistent1200Session()
      const vm1 = buildDrillViewModel({ session: s, config: cfg, auth: { status: 'allowed' }, activeMs: 2789970, maySeeName: () => false, padLayout })
      const beforeLane0Ov = drillFmt.laneOverdue(vm1.laneCards[0], vm1.laneStrip, 0, 4)
      const beforeRowOv = vm1.focusLane.rows.filter(r => drillFmt.isNetOverdue(r, true, vm1.focusLane.clockMs, vm1.focusLane.baseT)).length
      assert.equal(beforeLane0Ov, 0)
      assert.equal(beforeRowOv, 0)

      Engine.advanceClock(s, { time: 2790020, wall: WALL + 2790020 })
      const vm2 = buildDrillViewModel({ session: s, config: cfg, auth: { status: 'allowed' }, activeMs: 2790020, maySeeName: () => false, padLayout, flashActive: true })
      const afterLane0Ov = drillFmt.laneOverdue(vm2.laneCards[0], vm2.laneStrip, 0, 4)
      const afterRowOv = vm2.focusLane.rows.filter(r => drillFmt.isNetOverdue(r, true, vm2.focusLane.clockMs, vm2.focusLane.baseT)).length
      assert.equal(afterLane0Ov, 10, 'crossing Set 4 R1 deadline must flip focus lane overdueCount 0 -> 10')
      assert.equal(afterRowOv, 10)
      for (let li = 0; li < 4; li++) assert.equal(drillFmt.laneOverdue(vm2.laneCards[li], vm2.laneStrip, li, 4), 10)

      Engine.advanceClock(s, { time: 2790070, wall: WALL + 2790070 })
      const vm3 = buildDrillViewModel({ session: s, config: cfg, auth: { status: 'allowed' }, activeMs: 2790070, maySeeName: () => false, padLayout, flashActive: true })

      const boundaryPatch = diffViewModel(vm1, vm2)
      const steadyPatch = diffViewModel(vm2, vm3)
      const boundaryBytes = Buffer.byteLength(JSON.stringify(boundaryPatch), 'utf8')
      const steadyBytes = Buffer.byteLength(JSON.stringify(steadyPatch), 'utf8')

      assert.ok(Object.keys(boundaryPatch).length > 0, 'boundary patch must be non-empty')
      assert.equal(Object.prototype.hasOwnProperty.call(boundaryPatch, 'focusLane.clockMs'), true)
      assert.equal(Object.prototype.hasOwnProperty.call(boundaryPatch, 'laneStrip.s'), true)
      assert.ok(Object.keys(steadyPatch).length > 0, 'steady patch must be non-empty')
      assert.equal(Object.prototype.hasOwnProperty.call(steadyPatch, 'focusLane.clockMs'), true)
      assert.equal(Object.prototype.hasOwnProperty.call(boundaryPatch, 'focusLane.rows'), false)
      assert.equal(Object.prototype.hasOwnProperty.call(boundaryPatch, 'laneCards'), false)
      assert.equal(Object.prototype.hasOwnProperty.call(steadyPatch, 'focusLane.rows'), false)
      assert.equal(Object.prototype.hasOwnProperty.call(steadyPatch, 'laneCards'), false)
      assert.ok(boundaryBytes > 0 && boundaryBytes < 1024, `1200-record boundary (${padLayout}) exceeded: ${boundaryBytes}B`)
      assert.ok(steadyBytes > 0 && steadyBytes < 1024, `1200-record steady (${padLayout}) exceeded: ${steadyBytes}B`)
      if (padLayout === 'per_lane') {
        const steadyDockKeys = Object.keys(steadyPatch).filter(k => k === 'dock' || k.startsWith('dock.'))
        assert.deepEqual(steadyDockKeys, [], '1200-record per_lane steady 50ms tick dock delta must be 0B')
      }
    }

    // 2. Mounted per_lane path across the same 1200-record net-overdue boundary & steady tick!
    const { cfg } = buildConsistent1200Session()
    const { createClock } = require('../../miniprogram/training-assistant/core/clock')
    const env = mountDrill(st, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'] })
    env.page.onShow()
    await flush()
    env.page._config = structuredClone(cfg)
    env.page.onStartDrill()
    // Hydrate the live mounted session (preserving its confirmed store ID/slot) with 1200 consistent records & synced Set 4 state.
    const liveSess = env.page._session
    const liveId = liveSess.state.id
    let liveSeq = 0
    liveSess.records.length = 0
    for (let setIdx = 0; setIdx < 3; setIdx++) {
      for (let rep = 1; rep <= 10; rep++) {
        for (let l = 1; l <= 4; l++) {
          for (let sl = 1; sl <= 10; sl++) {
            liveSeq++
            const plannedStartMs = setIdx * 900000 + (rep - 1) * 90000
            const netMs = 50000 + (sl % 5) * 100
            const sampleMs = plannedStartMs + netMs
            liveSess.records.push(Records.createDrillRecord({
              id: `${liveId}.r${liveSeq}`,
              seq: liveSeq,
              setIndex: setIdx,
              setNo: setIdx + 1,
              laneNo: l,
              slotNo: sl,
              round: rep,
              periodMs: 90000,
              plannedStartMs,
              sampleMs,
              netMs,
              overtimeMs: 0,
              status: 'COMPLETED',
              createdAtWall: WALL + sampleMs
            }))
          }
        }
      }
    }
    liveSess.state.phase = 'RUNNING'
    liveSess.state.activeMs = 2700000
    liveSess.state.cueCursorMs = 2700000
    liveSess.state.nextSeq = liveSeq
    liveSess.state.revision = liveSeq + 1
    liveSess.state.openAttempts = []
    for (let i = 0; i < liveSess.state.lanes.length; i++) {
      liveSess.state.lanes[i].setIndex = 3
      liveSess.state.lanes[i].setAnchorMs = 2700000
      liveSess.state.lanes[i].lanePhase = 'ACTIVE'
      liveSess.state.lanes[i].restStartMs = null
      liveSess.state.lanes[i].restEndMs = null
      liveSess.state.lanes[i].nextRoundBySlot = Array(10).fill(1)
      liveSess.state.lanes[i].endWhistleFiredForSet = 2
    }
    Engine.advanceClock(liveSess, { time: 2789970, wall: WALL + 2789970 })
    assert.equal(env.page._persist(), true, '1200-record mounted session must confirm persist cleanly')
    env.page._activeMs = 2789970
    env.page._lastCheckpointMs = 2789970
    env.page._clock = createClock({ initialTime: 2789970 })
    env.page._publish(true)
    assert.equal(env.page._session.records.length, 1200)
    assert.equal(drillFmt.laneOverdue(env.page.data.laneCards[0], env.page.data.laneStrip, 0, 4), 0)

    const boundaryPatches = []
    const origSetData = env.page.setData
    env.page.setData = function (p) { boundaryPatches.push(p); return origSetData.call(this, p) }
    try { env.advance(50) } finally { env.page.setData = origSetData }
    assert.equal(drillFmt.laneOverdue(env.page.data.laneCards[0], env.page.data.laneStrip, 0, 4), 10)
    let mountedBoundaryBytes = 0
    const mountedBoundaryKeys = new Set()
    for (const p of boundaryPatches) {
      mountedBoundaryBytes += Buffer.byteLength(JSON.stringify(p), 'utf8')
      for (const k of Object.keys(p)) mountedBoundaryKeys.add(k)
    }
    assert.ok(boundaryPatches.length > 0 && mountedBoundaryKeys.size > 0 && mountedBoundaryBytes > 0 && mountedBoundaryBytes < 1024,
      `1200-record mounted boundary exceeded: count=${boundaryPatches.length} bytes=${mountedBoundaryBytes}B`)
    assert.equal(mountedBoundaryKeys.has('focusLane.clockMs'), true)
    assert.equal(mountedBoundaryKeys.has('laneStrip.s'), true)

    const steadyPatches = []
    env.page.setData = function (p) { steadyPatches.push(p); return origSetData.call(this, p) }
    try { env.advance(50) } finally { env.page.setData = origSetData }
    let mountedSteadyBytes = 0
    let mountedSteadyDock = 0
    const mountedSteadyKeys = new Set()
    for (const p of steadyPatches) {
      mountedSteadyBytes += Buffer.byteLength(JSON.stringify(p), 'utf8')
      for (const [k, v] of Object.entries(p)) {
        mountedSteadyKeys.add(k)
        if (k === 'dock' || k.startsWith('dock.')) mountedSteadyDock += Buffer.byteLength(JSON.stringify({ [k]: v }), 'utf8')
      }
    }
    assert.equal(mountedSteadyDock, 0, '1200-record mounted steady 50ms tick dock delta must be 0B')
    assert.ok(steadyPatches.length > 0 && mountedSteadyKeys.size > 0 && mountedSteadyKeys.has('focusLane.clockMs') && mountedSteadyBytes > 0 && mountedSteadyBytes < 1024,
      `1200-record mounted steady exceeded: ${mountedSteadyBytes}B`)
    env.page.onUnload()
  })
})


// --- v2.0.19: Per-Lane Arrival Echo, Next-Swimmer Elapsed, Safe Lane Palette & Top Near-Finish Hint ---

test('v2.0.19 Task 1: per-lane lastArrivalText echo, 0ms valid score, out-of-order release, seq tiebreak, undo, cross-lane reassign, exclusions, and disabled retention', async t => {
  const { formatScoreMs } = require('../../miniprogram/training-assistant/core/send-off')
  const roster = [
    { _id: 'sw-v19-1', name: '绝密一甲', teamId: 't-1', status: 'active' },
    { _id: 'sw-v19-2', name: '绝密一乙', teamId: 't-1', status: 'active' },
    { _id: 'sw-v19-3', name: '绝密二甲', teamId: 't-1', status: 'active' },
    { _id: 'sw-v19-4', name: '绝密二乙', teamId: 't-1', status: 'active' }
  ]

  await t.test('valid_0ms_rounding_out_of_order_seq_tiebreak_and_status_exclusions', async st => {
    const env = mountDrill(st, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'], roster })
    env.page.onShow()
    await flush()
    env.page.onChangeSwimmerCount({ currentTarget: { dataset: { delta: -2 } } }) // L1: 2
    env.page.onSetStagger({ currentTarget: { dataset: { value: 0 } } })
    env.page.onAddLane() // L2: 2
    env.page.onSetPeriod({ currentTarget: { dataset: { value: 30000 } } })
    env.page.onChangeReps({ currentTarget: { dataset: { delta: -6 } } }) // 4 reps
    env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
    env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'graceMs', value: 15000 } } })
    await env.page.onOpenRoster({ currentTarget: { dataset: { slot: 1 } } })
    await env.page.onChooseSwimmerForSlot({ currentTarget: { dataset: { id: 'sw-v19-1' } } })
    env.page.onSelectConfigLane({ currentTarget: { dataset: { lane: 2 } } })
    await env.page.onOpenRoster({ currentTarget: { dataset: { slot: 1 } } })
    await env.page.onChooseSwimmerForSlot({ currentTarget: { dataset: { id: 'sw-v19-3' } } })
    env.page.onStartDrill()

    // Initial placeholder before any touch.
    assert.equal(env.page.data.dock.lanePads[0].lastArrivalText, '上位 —')
    assert.equal(env.page.data.dock.lanePads[1].lastArrivalText, '上位 —')

    // 1. Valid 0ms netMs & sampleMs (never truthy-filtered out) and zero real-name leakage.
    env.page.onLanePadTouchStart(makeLaneTouchEvent(1, [{ identifier: 10, clientX: 50, clientY: 600 }]))
    env.page.onLanePadTouchEnd(makeLaneTouchEvent(1, [{ identifier: 10, clientX: 50, clientY: 600 }], []))
    assert.equal(env.page.data.dock.lanePads[0].lastArrivalText, '上位 1号 00:00.00')
    assert.equal(env.page.data.dock.lanePads[1].lastArrivalText, '上位 —')
    assert.equal(env.page.data.dock.lanePads[0].lastArrivalText.includes('绝密'), false)

    // Verify lastArrivalByLane stores ONLY minimal numeric structure (zero record ref / name / athleteId / teamId).
    const arrEntry = env.page._lastNetByRoundCache.lastArrivalByLane.get(1)
    assert.deepEqual(Object.keys(arrEntry).sort(), ['netMs', 'sampleMs', 'seq', 'slotNo'])
    assert.equal(arrEntry.slotNo, 1)
    assert.equal(arrEntry.netMs, 0)
    assert.equal(arrEntry.sampleMs, 0)
    assert.equal(typeof arrEntry.seq, 'number')

    // 2. Multi-finger out-of-order release across Lane 1 & Lane 2 + formatScoreMs half-up centis rounding.
    env.advance(26484) // L1 touchdown at 26484 -> 00:26.48
    env.page.onLanePadTouchStart(makeLaneTouchEvent(1, [{ identifier: 11, clientX: 50, clientY: 600 }]))
    env.advance(1) // L2 touchdown at 26485 -> 00:26.49
    env.page.onLanePadTouchStart(makeLaneTouchEvent(2, [{ identifier: 12, clientX: 250, clientY: 600 }]))
    // Release L2 first, then L1!
    env.page.onLanePadTouchEnd(makeLaneTouchEvent(2, [{ identifier: 12, clientX: 250, clientY: 600 }], []))
    env.page.onLanePadTouchEnd(makeLaneTouchEvent(1, [{ identifier: 11, clientX: 50, clientY: 600 }], []))
    assert.equal(env.page.data.dock.lanePads[0].lastArrivalText, '上位 2号 00:26.48')
    assert.equal(env.page.data.dock.lanePads[1].lastArrivalText, '上位 1号 00:26.49')

    // 3. Same-lane equal sampleMs selects highest seq regardless of array order; SKIPPED & UNRECORDED & MISSED excluded.
    const sess = env.page._session
    sess.records.push(
      Records.createDrillRecord({
        id: 'eq-seq-high', seq: 90, setIndex: 0, setNo: 1, laneNo: 2, slotNo: 2, round: 1,
        periodMs: 30000, plannedStartMs: 0, sampleMs: 28000, netMs: 28000, status: 'COMPLETED'
      }),
      Records.createDrillRecord({
        id: 'eq-seq-low', seq: 89, setIndex: 0, setNo: 1, laneNo: 2, slotNo: 1, round: 2,
        periodMs: 30000, plannedStartMs: 30000, sampleMs: 28000, netMs: 27100, status: 'COMPLETED'
      }),
      Records.createDrillRecord({
        id: 'skip-later', seq: 95, setIndex: 0, setNo: 1, laneNo: 2, slotNo: 1, round: 3,
        periodMs: 30000, plannedStartMs: 60000, sampleMs: 29500, netMs: 29500, status: 'SKIPPED'
      }),
      Records.createDrillRecord({
        id: 'unrec-later', seq: 96, setIndex: 0, setNo: 1, laneNo: 2, slotNo: 1, round: 4,
        periodMs: 30000, plannedStartMs: 90000, sampleMs: 29900, netMs: 29900, status: 'UNRECORDED'
      }),
      Records.createDrillRecord({
        id: 'missed-later', seq: 97, setIndex: 0, setNo: 1, laneNo: 2, slotNo: 2, round: 2,
        periodMs: 30000, plannedStartMs: 30000, sampleMs: 30000, netMs: 0, status: 'MISSED',
        source: 'auto_missed_overlap', linkedToRecordId: 'eq-seq-high'
      })
    )
    sess.state.revision++
    env.page._publish(true)
    assert.equal(env.page.data.dock.lanePads[1].lastArrivalText, `上位 2号 ${formatScoreMs(28000, true)}`)
    env.page.onUnload()
  })

  await t.test('late_auto_missed_undo_rollback_cross_lane_reassign_historical_guard_and_disabled_retention', async st => {
    const env = mountDrill(st, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'] })
    env.page.onShow()
    await flush()
    env.page.onChangeSwimmerCount({ currentTarget: { dataset: { delta: -2 } } }) // L1: 2
    env.page.onSetStagger({ currentTarget: { dataset: { value: 0 } } })
    env.page.onAddLane() // L2: 2
    env.page.onSetPeriod({ currentTarget: { dataset: { value: 10000 } } })
    env.page.onChangeReps({ currentTarget: { dataset: { delta: -7 } } }) // 3 reps
    env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
    env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'graceMs', value: -1 } } })
    env.page.onStartDrill()

    // L1 slot 1 finishes R1 at 8000ms.
    env.advance(8000)
    env.page.onLanePadTouchStart(makeLaneTouchEvent(1, [{ identifier: 1, clientX: 50, clientY: 600 }]))
    env.page.onLanePadTouchEnd(makeLaneTouchEvent(1, [{ identifier: 1, clientX: 50, clientY: 600 }], []))
    assert.equal(env.page.data.dock.lanePads[0].lastArrivalText, '上位 1号 00:08.00')

    // L2 slot 1 finishes R1 at 9000ms.
    env.advance(1000)
    env.page.onLanePadTouchStart(makeLaneTouchEvent(2, [{ identifier: 2, clientX: 250, clientY: 600 }]))
    env.page.onLanePadTouchEnd(makeLaneTouchEvent(2, [{ identifier: 2, clientX: 250, clientY: 600 }], []))
    assert.equal(env.page.data.dock.lanePads[1].lastArrivalText, '上位 1号 00:09.00')

    // Cross-lane reassign L2's 9000ms record -> L1 slot 2: BOTH L1 and L2 recompute immediately!
    env.page.onOpenReassign()
    env.page.onConfirmReassign({ currentTarget: { dataset: { lane: 1, slot: 2, token: env.page._reassignToken } } })
    assert.equal(env.page.data.dock.lanePads[0].lastArrivalText, '上位 2号 00:09.00')
    assert.equal(env.page.data.dock.lanePads[1].lastArrivalText, '上位 —')

    // Undo L1's reassigned 9000ms record -> L1 rolls back to previous valid 1号 00:08.00!
    env.page.onUndo()
    assert.equal(env.page.data.dock.lanePads[0].lastArrivalText, '上位 1号 00:08.00')

    // Now L2 finishes R1 at 12000ms (LATE, 2s late) and L1 finishes R1 slot 2 at 21000ms (LATE + auto-appended MISSED R2!).
    env.advance(3000) // 12000ms
    env.page.onLanePadTouchStart(makeLaneTouchEvent(2, [{ identifier: 3, clientX: 250, clientY: 600 }]))
    env.page.onLanePadTouchEnd(makeLaneTouchEvent(2, [{ identifier: 3, clientX: 250, clientY: 600 }], []))
    assert.equal(env.page.data.dock.lanePads[1].lastArrivalText, '上位 1号 00:12.00')

    env.advance(9000) // 21000ms (> R2 deadline 20000ms, auto appends MISSED for R2!)
    env.page.onLanePadTouchStart(makeLaneTouchEvent(1, [{ identifier: 4, clientX: 50, clientY: 600 }]))
    env.page.onLanePadTouchEnd(makeLaneTouchEvent(1, [{ identifier: 4, clientX: 50, clientY: 600 }], []))
    assert.ok(env.page._session.records.some(r => r.status === 'MISSED' && r.laneNo === 1), 'late touch must auto-append MISSED')
    assert.equal(env.page.data.dock.lanePads[0].lastArrivalText, '上位 2号 00:21.00', 'auto-appended MISSED must not overwrite LATE arrival')

    // Reassign an OLDER historical sample (L1 slot 1 @ 8000ms) onto L2 (which already has 12000ms):
    // L2's newer 12000ms arrival MUST NOT be overwritten by the older 8000ms sample!
    env.page._session.records.push(Records.createDrillRecord({
      id: 'hist-reassign-target',
      seq: env.page._session.state.nextSeq + 10,
      setIndex: 0, setNo: 1, laneNo: 2, slotNo: 2, round: 1,
      periodMs: 10000, plannedStartMs: 0, sampleMs: 8000, netMs: 8000,
      status: 'COMPLETED', reassignedFrom: 'old-rec'
    }))
    env.page._session.state.revision++
    env.page._publish(true)
    assert.equal(env.page.data.dock.lanePads[1].lastArrivalText, '上位 1号 00:12.00', 'historical older sampleMs must not overwrite newer arrival')

    // Disabled pad (no open candidates left on L1 after all 3 reps done) MUST still retain lastArrivalText!
    const drillFmt = loadInlineDrillFmt()
    const s = env.page._session
    // Complete remaining open rounds on L1 so L1 has no candidates (padCanTouch === false).
    env.advance(5000) // 26000ms
    while (drillFmt.padCanTouch(env.page.data.dock.lanePads[0], env.page.data.dock.ps, 0, 2)) {
      const res = Engine.recordTouch(s, { time: 26000, wall: WALL + 26000 }, { laneNo: 1 })
      if (!res.ok) break
      env.page._publish(true)
    }
    assert.equal(drillFmt.padCanTouch(env.page.data.dock.lanePads[0], env.page.data.dock.ps, 0, 2), false)
    assert.match(env.page.data.dock.lanePads[0].lastArrivalText, /^上位 [12]号 \d\d:\d\d\.\d\d$/)
    env.page.onUnload()
  })
})

test('v2.0.19 Task 2 & 3: anchor encoding/fallback, zero-collision, sample<3 vs >=3 ETA, urgency boundaries via real drill.wxml expressions, priority semantics, and pause freeze', async t => {
  const drillFmt = loadInlineDrillFmt()
  const wxml = fs.readFileSync(path.join(__dirname, '../../miniprogram/training-assistant/pages/drill/drill.wxml'), 'utf8')

  // Extract REAL WXML expressions from drill.wxml and verify native legality (zero Math.*, **, bitwise, string/array methods, single <wxs>).
  const miniHeadMatch = wxml.match(/<view class="drill-mini-head">([\s\S]*?)<\/view>/)
  assert.ok(miniHeadMatch, 'drill-mini-head must exist')
  const miniEtaIfMatch = miniHeadMatch[1].match(/<block wx:if="\{\{([\s\S]*?)\}\}">\s*<text class="drill-mini-status drill-mini-status-eta drill-num \{\{([\s\S]*?)\}\}">\{\{([\s\S]*?)\}\}\{\{([\s\S]*?)\}\}s<\/text>\s*<\/block>/)
  assert.ok(miniEtaIfMatch, 'top mini-card ETA wx:if block must exist in drill.wxml')
  const miniElseMatch = miniHeadMatch[1].match(/<block wx:else>\s*<text class="drill-mini-status">\{\{([\s\S]*?)\}\}<\/text>\s*<\/block>/)
  assert.ok(miniElseMatch, 'top mini-card else status node must exist in drill.wxml')

  const padHeadMatch = wxml.match(/<button wx:for="\{\{dock\.lanePads\}\}"[\s\S]*?<\/button>/)
  assert.ok(padHeadMatch, 'dock.lanePads button must exist')
  const padBlockIfMatch = padHeadMatch[0].match(/<block wx:if="\{\{([\s\S]*?)\}\}">\s*<text wx:if="\{\{([\s\S]*?)\}\}" class="drill-lane-pad-elapsed drill-num">已游 \{\{([\s\S]*?)\}\}s<\/text>\s*<text wx:else class="drill-lane-pad-elapsed drill-num">已游 \{\{([\s\S]*?)\}\}:\{\{([\s\S]*?)\}\}\{\{([\s\S]*?)\}\}<\/text>\s*<\/block>/)
  assert.ok(padBlockIfMatch, 'bottom pad elapsed wx:if/wx:else block must exist in drill.wxml')
  const padIdleMatch = padHeadMatch[0].match(/<text wx:else class="drill-lane-pad-elapsed drill-lane-pad-elapsed-idle drill-num">([\s\S]*?)<\/text>/)
  assert.ok(padIdleMatch, 'bottom pad idle elapsed placeholder must exist in drill.wxml')
  const paceTagMatch = wxml.match(/<text wx:if="\{\{([^}]*paceRefText[^}]*)\}\}" class="drill-pace-ref drill-num">\{\{([\s\S]*?)\}\}<\/text>/)
  assert.ok(paceTagMatch, 'focusLane drill-pace-ref tag must exist in drill.wxml')

  const newExprs = [
    miniEtaIfMatch[1], miniEtaIfMatch[2], miniEtaIfMatch[3], miniEtaIfMatch[4],
    padBlockIfMatch[1], padBlockIfMatch[2], padBlockIfMatch[3], padBlockIfMatch[4], padBlockIfMatch[5], padBlockIfMatch[6],
    paceTagMatch[1], paceTagMatch[2]
  ]
  for (const expr of newExprs) {
    const exprNoStr = expr.replace(/'[^']*'/g, "''")
    assert.equal(/\bMath\./.test(exprNoStr), false, `WXML expr must not use Math.*: ${expr}`)
    assert.equal(/\*\*/.test(exprNoStr), false, `WXML expr must not use **: ${expr}`)
    assert.equal(/(^|[^&])&([^&]|$)|(^|[^|])\|([^|]|$)|[\^~]|<<|>>/.test(exprNoStr), false, `WXML expr must not use bitwise ops: ${expr}`)
    assert.equal(/\.(slice|split|padStart|padEnd|toFixed|indexOf|charAt)\s*\(/.test(exprNoStr), false, `WXML expr must not use string/array methods: ${expr}`)
  }

  const evalPaceRef = (expr, vm, idx) => new Function(
    'item', 'index', 'focusLane', 'drillFmt',
    `return (${expr})`
  )(vm.focusLane.rows[idx], idx, vm.focusLane, drillFmt)

  const renderPaceRef = (vm, idx) => (evalPaceRef(paceTagMatch[1], vm, idx) ? String(evalPaceRef(paceTagMatch[2], vm, idx)) : '')

  const evalMini = (expr, vm, idx) => new Function(
    'item', 'index', 'laneCards', 'laneStrip', 'topBar', 'focusLane', 'a', 'drillFmt',
    `return (${expr})`
  )(vm.laneCards[idx], idx, vm.laneCards, vm.laneStrip, vm.topBar, vm.focusLane, vm.a, drillFmt)

  const renderTopStatus = (vm, idx) => {
    if (evalMini(miniEtaIfMatch[1], vm, idx)) {
      const urgentCls = evalMini(miniEtaIfMatch[2], vm, idx)
      const prefix = evalMini(miniEtaIfMatch[3], vm, idx)
      const sec = evalMini(miniEtaIfMatch[4], vm, idx)
      return { text: `${prefix}${sec}s`, urgent: urgentCls === 'drill-mini-status-urgent', isEtaBranch: true }
    }
    return { text: String(evalMini(miniElseMatch[1], vm, idx)), urgent: false, isEtaBranch: false }
  }

  const evalPad = (expr, vm, idx) => new Function(
    'item', 'index', 'dock', 'laneCards', 'laneStrip', 'topBar', 'focusLane', 'a', 'drillFmt',
    `return (${expr})`
  )(vm.dock.lanePads[idx], idx, vm.dock, vm.laneCards, vm.laneStrip, vm.topBar, vm.focusLane, vm.a, drillFmt)

  const renderPadElapsed = (vm, idx) => {
    if (evalPad(padBlockIfMatch[1], vm, idx)) {
      if (evalPad(padBlockIfMatch[2], vm, idx)) {
        return `已游 ${evalPad(padBlockIfMatch[3], vm, idx)}s`
      }
      return `已游 ${evalPad(padBlockIfMatch[4], vm, idx)}:${evalPad(padBlockIfMatch[5], vm, idx)}${evalPad(padBlockIfMatch[6], vm, idx)}`
    }
    return padIdleMatch[1]
  }

  // 1. 0 / 1 / 2 pace samples MUST display "计划Xs" (never heuristic 80% "预计Xs"); >= 3 samples MUST display "预计Xs".
  await t.test('sample_threshold_0_1_2_vs_3_and_urgency_5001_5000_1_0ms_boundaries', () => {
    let cfg = Config.createDefaultConfig()
    cfg.countdownSec = 0
    cfg.graceMs = 15000
    cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 1, staggerMs: 0 })
    cfg = Config.addLane(cfg, 1)
    cfg = Config.updateLaneSettings(cfg, 2, { swimmerCount: 1, staggerMs: 0 })
    cfg = Config.updateSet(cfg, 0, { distanceMeters: 50, periodMs: 30000, repetitions: 6, restMs: 0 })

    const s = Engine.createDrillSession({ id: 'v19-samples', owner: OWNER, config: cfg, wallNow: WALL })
    const opts = { session: s, config: cfg, auth: { status: 'allowed' }, maySeeName: () => false, padLayout: 'per_lane' }

    // 0 samples (R1 at 10000ms): planned deadline 30000 -> rem = 20000 -> "计划20s", elapsed = 10000 -> "已游 10s".
    Engine.advanceClock(s, { time: 10000, wall: WALL + 10000 })
    const vm0 = buildDrillViewModel({ ...opts, activeMs: 10000 })
    assert.deepEqual(vm0.laneStrip.q, [30000, 30000])
    assert.deepEqual(vm0.a, [0, 1, 1], 'compact mode length 1+2=3')
    assert.deepEqual(renderTopStatus(vm0, 0), { text: '计划20s', urgent: false, isEtaBranch: true })
    assert.equal(renderPadElapsed(vm0, 0), '已游 10s')

    // Finish R1 (1 sample: 22000ms) -> R2 at 40000ms MUST STILL show "计划20s" (NOT 预计12s!).
    Engine.advanceClock(s, { time: 22000, wall: WALL + 22000 })
    assert.equal(Engine.recordTouch(s, { time: 22000, wall: WALL + 22000 }, { laneNo: 1, slotNo: 1 }).ok, true)
    assert.equal(Engine.recordTouch(s, { time: 22000, wall: WALL + 22000 }, { laneNo: 2, slotNo: 1 }).ok, true)
    Engine.advanceClock(s, { time: 40000, wall: WALL + 40000 })
    const vm1 = buildDrillViewModel({ ...opts, activeMs: 40000 })
    assert.deepEqual(vm1.a, [30000, 1, 1])
    assert.deepEqual(renderTopStatus(vm1, 0), { text: '计划20s', urgent: false, isEtaBranch: true })

    // Finish R2 (2 samples: 22000ms) -> R3 at 70000ms MUST STILL show "计划20s" (sampleCount === 2 < 3!).
    Engine.advanceClock(s, { time: 52000, wall: WALL + 52000 })
    assert.equal(Engine.recordTouch(s, { time: 52000, wall: WALL + 52000 }, { laneNo: 1, slotNo: 1 }).ok, true)
    assert.equal(Engine.recordTouch(s, { time: 52000, wall: WALL + 52000 }, { laneNo: 2, slotNo: 1 }).ok, true)
    Engine.advanceClock(s, { time: 70000, wall: WALL + 70000 })
    const vm2 = buildDrillViewModel({ ...opts, activeMs: 70000 })
    assert.deepEqual(vm2.a, [60000, 1, 1])
    assert.deepEqual(renderTopStatus(vm2, 0), { text: '计划20s', urgent: false, isEtaBranch: true })

    // Finish R3 (3 samples: 22000ms) -> R4 has reliable ETA = 90000 + 22000 = 112000ms!
    Engine.advanceClock(s, { time: 82000, wall: WALL + 82000 })
    assert.equal(Engine.recordTouch(s, { time: 82000, wall: WALL + 82000 }, { laneNo: 1, slotNo: 1 }).ok, true)
    // Keep L2 at 2 samples to test mixed compact mode (L1 reliable ETA, L2 planned)!
    const checkBoundary = (tMs, expectedL1, expectedL2, expectedElapsed) => {
      Engine.advanceClock(s, { time: tMs, wall: WALL + tMs })
      const vm = buildDrillViewModel({ ...opts, activeMs: tMs })
      assert.deepEqual(renderTopStatus(vm, 0), expectedL1, `L1 at t=${tMs}`)
      assert.deepEqual(renderTopStatus(vm, 1), expectedL2, `L2 at t=${tMs}`)
      assert.equal(renderPadElapsed(vm, 0), expectedElapsed, `L1 elapsed at t=${tMs}`)
      return vm
    }

    // L1: start=90000, eta=112000 (G=1 -> code = 1+1+22000 = 22002); L2: start=90000, deadline=120000 (code = 1)
    const vmB1 = checkBoundary(106999, { text: '预计6s', urgent: false, isEtaBranch: true }, { text: '计划14s', urgent: false, isEtaBranch: true }, '已游 16s') // rem=5001ms
    assert.deepEqual(vmB1.a, [90000, 22002, 1])
    checkBoundary(107000, { text: '预计5s', urgent: true, isEtaBranch: true }, { text: '计划13s', urgent: false, isEtaBranch: true }, '已游 17s') // rem=5000ms
    checkBoundary(110999, { text: '预计2s', urgent: true, isEtaBranch: true }, { text: '计划10s', urgent: false, isEtaBranch: true }, '已游 20s') // rem=1001ms
    checkBoundary(111000, { text: '预计1s', urgent: true, isEtaBranch: true }, { text: '计划9s', urgent: false, isEtaBranch: true }, '已游 21s') // rem=1000ms
    checkBoundary(111999, { text: '预计1s', urgent: true, isEtaBranch: true }, { text: '计划9s', urgent: false, isEtaBranch: true }, '已游 21s') // rem=1ms
    checkBoundary(112000, { text: '游进中', urgent: false, isEtaBranch: false }, { text: '计划8s', urgent: false, isEtaBranch: true }, '已游 22s') // rem=0ms -> no 预计0s!
    // L2 planned urgency boundary: deadline=120000 -> at 114999 (5001ms) not urgent, at 115000 (5000ms) urgent!
    checkBoundary(114999, { text: '游进中', urgent: false, isEtaBranch: false }, { text: '计划6s', urgent: false, isEtaBranch: true }, '已游 24s')
    checkBoundary(115000, { text: '游进中', urgent: false, isEtaBranch: false }, { text: '计划5s', urgent: true, isEtaBranch: true }, '已游 25s')
    checkBoundary(119999, { text: '游进中', urgent: false, isEtaBranch: false }, { text: '计划1s', urgent: true, isEtaBranch: true }, '已游 29s')

    // Pause freezes both elapsed and remaining with zero jump even if wall/activeMs advances.
    const pRes = Engine.pauseSession(s, { activeMs: 119999, wallNow: WALL + 119999, reason: 'manual' })
    assert.equal(pRes.ok, true)
    const vmPause1 = buildDrillViewModel({ ...opts, activeMs: 119999 })
    const vmPause2 = buildDrillViewModel({ ...opts, activeMs: 125000 })
    assert.equal(vmPause1.focusLane.clockMs, 119999)
    assert.equal(vmPause2.focusLane.clockMs, 119999)
    assert.deepEqual(renderTopStatus(vmPause2, 1), { text: '计划1s', urgent: true, isEtaBranch: true })
    assert.equal(renderPadElapsed(vmPause2, 0), '已游 29s')
  })

  // 2. Staggered & late-delayed effectiveStartMs fallback preserves millisecond precision + chasing/overdue priority + >60min cumulative minutes.
  await t.test('stagger_late_effectiveStartMs_fallback_priority_cumulative_minutes_and_zero_collision', () => {
    let cfg = Config.createDefaultConfig()
    cfg.countdownSec = 0
    cfg.graceMs = 15000
    cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 2, staggerMs: 5000 })
    cfg = Config.addLane(cfg, 1)
    cfg = Config.updateLaneSettings(cfg, 2, { swimmerCount: 2, staggerMs: 0 })
    cfg = Config.updateSet(cfg, 0, { distanceMeters: 50, periodMs: 30000, repetitions: 3, restMs: 0 })

    const s = Engine.createDrillSession({ id: 'v19-fallback', owner: OWNER, config: cfg, wallNow: WALL })
    const opts = { session: s, config: cfg, auth: { status: 'allowed' }, maySeeName: () => false, padLayout: 'per_lane' }

    // L1 slot 1 finishes R1 at 10000ms -> L1 defaultCandidate becomes slot 2 (stagger start = 5000ms, deadline = 35000ms);
    // L2 slot 1 still at start = 0ms, deadline = 30000ms -> without reliable ETA, compact zigzag encodes exact offset +5000ms in N+1=3 ints!
    Engine.advanceClock(s, { time: 10000, wall: WALL + 10000 })
    assert.equal(Engine.recordTouch(s, { time: 10000, wall: WALL + 10000 }, { laneNo: 1, slotNo: 1 }).ok, true)
    const vmStag = buildDrillViewModel({ ...opts, activeMs: 10000 })
    assert.deepEqual(vmStag.a, [0, -10001, 1], 'staggered planned lanes must use compact zigzag N+1 encoding')
    assert.equal(renderPadElapsed(vmStag, 0), '已游 5s')
    assert.equal(renderPadElapsed(vmStag, 1), '已游 10s')
    assert.deepEqual(renderTopStatus(vmStag, 0), { text: '计划25s', urgent: false, isEtaBranch: true })
    assert.deepEqual(renderTopStatus(vmStag, 1), { text: '计划20s', urgent: false, isEtaBranch: true })

    // Late finish on L2 slot 1 at 33123ms -> R2 effectiveStartMs = 33123ms (deadline = 60000ms != 33123 + 30000)!
    // Complete L2 slot 2 on time at 25000ms, L1 slot 2 at 31000ms, L2 slot 1 LATE at 33123ms.
    Engine.advanceClock(s, { time: 25000, wall: WALL + 25000 })
    assert.equal(Engine.recordTouch(s, { time: 25000, wall: WALL + 25000 }, { laneNo: 2, slotNo: 2 }).ok, true)
    Engine.advanceClock(s, { time: 31000, wall: WALL + 31000 })
    assert.equal(Engine.recordTouch(s, { time: 31000, wall: WALL + 31000 }, { laneNo: 1, slotNo: 2 }).ok, true)
    Engine.advanceClock(s, { time: 33123, wall: WALL + 33123 })
    assert.equal(Engine.recordTouch(s, { time: 33123, wall: WALL + 33123 }, { laneNo: 2, slotNo: 1 }).ok, true)
    // Finish L2 slot 2 R2 at 50000ms so L2 defaultCandidate is slot 1 R2 with delayed effectiveStartMs = 33123ms!
    Engine.advanceClock(s, { time: 50000, wall: WALL + 50000 })
    assert.equal(Engine.recordTouch(s, { time: 50000, wall: WALL + 50000 }, { laneNo: 2, slotNo: 2 }).ok, true)
    const vmLate = buildDrillViewModel({ ...opts, activeMs: 50000 })
    assert.equal(vmLate.a.length, 4, 'delayed effectiveStartMs must fall back to 2*N exact mode')
    assert.equal(vmLate.a[2], 33123, 'millisecond effectiveStartMs 33123 must be preserved losslessly')
    assert.equal(vmLate.a[3], 60001)
    assert.equal(renderPadElapsed(vmLate, 1), '已游 16s') // floor((50000 - 33123)/1000) = 16s!

    // Also exercise 2*N+1 relative fallback mode (large baseS + delayed effectiveStartMs -> relFallback strictly shorter than absFallback).
    let cfgRel = Config.createDefaultConfig()
    cfgRel.countdownSec = 0
    cfgRel.graceMs = 15000
    cfgRel = Config.updateLaneSettings(cfgRel, 1, { swimmerCount: 1, staggerMs: 0 })
    cfgRel = Config.addLane(cfgRel, 1)
    cfgRel = Config.updateLaneSettings(cfgRel, 2, { swimmerCount: 1, staggerMs: 0 })
    cfgRel = Config.updateSet(cfgRel, 0, { distanceMeters: 50, periodMs: 3600000, repetitions: 6, restMs: 0 })
    const sRel = Engine.createDrillSession({ id: 'v19-rel-fallback', owner: OWNER, config: cfgRel, wallNow: WALL })
    for (let r = 1; r <= 4; r++) {
      const t = (r - 1) * 3600000 + 3500000
      Engine.advanceClock(sRel, { time: t, wall: WALL + t })
      assert.equal(Engine.recordTouch(sRel, { time: t, wall: WALL + t }, { laneNo: 1, slotNo: 1 }).ok, true)
      if (r < 4) assert.equal(Engine.recordTouch(sRel, { time: t, wall: WALL + t }, { laneNo: 2, slotNo: 1 }).ok, true)
    }
    // L2 finishes R4 LATE at 14403123ms -> R5 has delayed effectiveStartMs = 14403123ms & deadline = 18000000ms (plus reliable ETA)!
    Engine.advanceClock(sRel, { time: 14403123, wall: WALL + 14403123 })
    assert.equal(Engine.recordTouch(sRel, { time: 14403123, wall: WALL + 14403123 }, { laneNo: 2, slotNo: 1 }).ok, true)
    Engine.advanceClock(sRel, { time: 14404122, wall: WALL + 14404122 })
    const vmRel1 = buildDrillViewModel({ session: sRel, config: cfgRel, auth: { status: 'allowed' }, activeMs: 14404122, maySeeName: () => false, padLayout: 'per_lane' })
    assert.equal(vmRel1.a.length, 5, 'large-timestamp delayed effectiveStartMs must select 2*N+1 relative fallback')
    assert.equal(renderPadElapsed(vmRel1, 0), '已游 4s')
    assert.equal(renderPadElapsed(vmRel1, 1), '已游 0s') // 14404122 - 14403123 = 999ms -> 0s!
    Engine.advanceClock(sRel, { time: 14404123, wall: WALL + 14404123 })
    const vmRel2 = buildDrillViewModel({ session: sRel, config: cfgRel, auth: { status: 'allowed' }, activeMs: 14404123, maySeeName: () => false, padLayout: 'per_lane' })
    assert.equal(renderPadElapsed(vmRel2, 1), '已游 1s') // 14404123 - 14403123 = 1000ms -> 1s!
    assert.equal(renderTopStatus(vmRel2, 0).text.startsWith('预计'), true)
    assert.equal(renderTopStatus(vmRel2, 1).text.startsWith('预计'), true)

    // Chasing (at 61000ms: L2 slot 1 liveNet = 61000 - 33123 = 27877 <= 30000 -> chasing!) & Net Overdue priority over top hint!
    Engine.advanceClock(s, { time: 61000, wall: WALL + 61000 })
    const vmChase = buildDrillViewModel({ ...opts, activeMs: 61000 })
    assert.equal(vmChase.laneCards[1].isChasing, true)
    assert.deepEqual(renderTopStatus(vmChase, 1), { text: '追表中', urgent: false, isEtaBranch: false })

    Engine.advanceClock(s, { time: 64000, wall: WALL + 64000 })
    const vmOv = buildDrillViewModel({ ...opts, activeMs: 64000 })
    assert.equal(drillFmt.laneOverdue(vmOv.laneCards[1], vmOv.laneStrip, 1, 2), 1)
    assert.deepEqual(renderTopStatus(vmOv, 1), { text: '超时 1人', urgent: false, isEtaBranch: false })

    // Direct WXML elapsed formatting: 0ms, 999ms, 1000ms, 59999ms, 60000ms, 69999ms, 3665999ms (61:05 cumulative, no 60m rollover!)
    const synthVm = (clockMs, aArr, qArr = [3600000, 3600000], tSets = 1) => ({
      topBar: { t: tSets },
      focusLane: { clockMs },
      laneStrip: { q: qArr, s: '', p: '' },
      laneCards: [
        { laneNo: 1, label: '1道', statusText: '', compactStatusText: '', isChasing: false, hasSwimming: true, overdueCount: 0 },
        { laneNo: 2, label: '2道', statusText: '', compactStatusText: '', isChasing: false, hasSwimming: true, overdueCount: 0 }
      ],
      dock: { lanePads: [{ laneNo: 1 }, { laneNo: 2 }], ps: '' },
      a: aArr
    })
    assert.equal(renderPadElapsed(synthVm(0, [0, 1, 1]), 0), '已游 0s')
    assert.equal(renderPadElapsed(synthVm(999, [0, 1, 1]), 0), '已游 0s')
    assert.equal(renderPadElapsed(synthVm(1000, [0, 1, 1]), 0), '已游 1s')
    assert.equal(renderPadElapsed(synthVm(59999, [0, 1, 1]), 0), '已游 59s')
    assert.equal(renderPadElapsed(synthVm(60000, [0, 1, 1]), 0), '已游 1:00')
    assert.equal(renderPadElapsed(synthVm(69999, [0, 1, 1]), 0), '已游 1:09')
    assert.equal(renderPadElapsed(synthVm(70000, [0, 1, 1]), 0), '已游 1:10')
    assert.equal(renderPadElapsed(synthVm(3600020, [0, 1, 1]), 0), '已游 60:00')
    assert.equal(renderPadElapsed(synthVm(3665999, [0, 1, 1]), 0), '已游 61:05')

    // Zero-collision checks:
    // (a) Compact mode: G=2, etaMs === baseS (0ms offset) -> code = G + 1 = 3 (distinct from 1..2!)
    assert.deepEqual(renderTopStatus(synthVm(0, [0, 3, 2], [30000, 30000, 40000, 40000], 2), 0), { text: '游进中', urgent: false, isEtaBranch: false })
    assert.deepEqual(renderTopStatus(synthVm(0, [0, 3 + 5000, 2], [30000, 30000, 40000, 40000], 2), 0), { text: '预计5s', urgent: true, isEtaBranch: true })
    assert.deepEqual(renderTopStatus(synthVm(0, [0, 3 + 5000, 2], [30000, 30000, 40000, 40000], 2), 1), { text: '计划40s', urgent: false, isEtaBranch: true })
    // (b) Fallback 2*N mode: 0ms start & 0ms ETA -> [0, -1, 0, 1] (0ms deadline -> +1 = 1), zero collision with 0 (no target)!
    assert.equal(renderPadElapsed(synthVm(0, [0, -1, 0, 1]), 0), '已游 0s')
    assert.deepEqual(renderTopStatus(synthVm(0, [0, -5001, 0, 5001]), 0), { text: '预计5s', urgent: true, isEtaBranch: true })
    assert.deepEqual(renderTopStatus(synthVm(0, [0, -5001, 0, 5001]), 1), { text: '计划5s', urgent: true, isEtaBranch: true })
    // (c) Compact zigzag negative & positive offsets (G=2: delta=-4 -> m=7 -> code=-16 for setIdx=1; delta=+5 -> m=10 -> code=-22 for setIdx=1)
    const qHet = [3600000, 3599999, 3599999, 3599998]
    assert.equal(renderPadElapsed(synthVm(14400995, [14400000, -16, -22], qHet, 2), 0), '已游 0s') // start=14399996 -> 999ms
    assert.equal(renderPadElapsed(synthVm(14400996, [14400000, -16, -22], qHet, 2), 0), '已游 1s') // start=14399996 -> 1000ms
    assert.equal(renderPadElapsed(synthVm(14401004, [14400000, -16, -22], qHet, 2), 1), '已游 0s') // start=14400005 -> 999ms
    assert.equal(renderPadElapsed(synthVm(14401005, [14400000, -16, -22], qHet, 2), 1), '已游 1s') // start=14400005 -> 1000ms
    // (d) Relative 2*N+1 fallback mode (length 5 for 2 lanes): zero collision, inactive lane (0, 0), ETA (<0) & planned (>0)
    assert.equal(renderPadElapsed(synthVm(14400000, [14400000, 0, 0, -4, 5001]), 0), '已游 —')
    assert.equal(renderTopStatus(synthVm(14400000, [14400000, 0, 0, -4, 5001]), 0).isEtaBranch, false)
    assert.deepEqual(renderTopStatus(synthVm(14400000, [14400000, 0, -5001, -4, 5005]), 0), { text: '预计5s', urgent: true, isEtaBranch: true })
    assert.deepEqual(renderTopStatus(synthVm(14400000, [14400000, 0, -5001, -4, 5005]), 1), { text: '计划5s', urgent: true, isEtaBranch: true })
    // (e) focusLane.p delta decoding (length = rows.length + 1 for >=3 rows) vs raw array & uniform pair
    const paceVmDelta = { focusLane: { p: [350000, 1, 0, 351], rows: [{ paceRefText: '' }, { paceRefText: '' }, { paceRefText: '' }] } }
    assert.equal(renderPaceRef(paceVmDelta, 0), '参考配速 58:20.00')
    assert.equal(renderPaceRef(paceVmDelta, 1), '')
    assert.equal(renderPaceRef(paceVmDelta, 2), '参考配速 58:23.50')
    // (f) Poisoned/null a entries degrade cleanly without throwing.
    assert.equal(renderPadElapsed(synthVm(1000, [null, 1, 1]), 0), '已游 —')
    assert.equal(renderPadElapsed(synthVm(1000, [null, 5001, -1, 0]), 0), '已游 —')
    assert.equal(renderTopStatus(synthVm(1000, [null, 5001, -1, 0]), 0).isEtaBranch, false)
    assert.equal(renderPadElapsed(synthVm(1000, [null, 0, 5001, 0, 5001]), 0), '已游 —')
    assert.equal(renderTopStatus(synthVm(1000, [null, 0, 5001, 0, 5001]), 0).isEtaBranch, false)
  })

  // 3. P2 MAX_SAFE_INTEGER overflow precision guard (drill.wxml L861-862 explicit parens + view-model.js Number.isSafeInteger guard).
  await t.test('max_safe_integer_eta_1ms_precision_and_safe_integer_encoder_guard', () => {
    const MAX_SAFE = Number.MAX_SAFE_INTEGER
    const synthExtremeVm = (clockMs, aArr, qArr = [30000, 30000], tSets = 1) => ({
      topBar: { t: tSets },
      focusLane: { clockMs },
      laneStrip: { q: qArr, s: '', p: '' },
      laneCards: [
        { laneNo: 1, label: '1道', statusText: '', compactStatusText: '', isChasing: false, hasSwimming: true, overdueCount: 0 },
        { laneNo: 2, label: '2道', statusText: '', compactStatusText: '', isChasing: false, hasSwimming: true, overdueCount: 0 }
      ],
      dock: { lanePads: [{ laneNo: 1 }, { laneNo: 2 }], ps: '' },
      a: aArr
    })

    // (a) Real drill.wxml L861-862 compact ETA: G=1, baseS=1000, etaMs=MAX_SAFE, clockMs=MAX_SAFE-1 -> remaining=1ms!
    // Without parentheses, a[0] + a[1] overflows MAX_SAFE to 9007199254740992 and loses 1ms!
    const baseS = 1000
    const compactCode = 1 + 1 + (MAX_SAFE - baseS)
    assert.equal(Number.isSafeInteger(compactCode), true)
    assert.equal(Number.isSafeInteger(baseS + compactCode), false, 'unparenthesized baseS + code must exceed MAX_SAFE_INTEGER')
    assert.deepEqual(
      renderTopStatus(synthExtremeVm(MAX_SAFE - 1, [baseS, compactCode, 1], [30000, 30000], 1), 0),
      { text: '预计1s', urgent: true, isEtaBranch: true },
      'compact ETA at MAX_SAFE_INTEGER with 1ms remaining must show urgent 预计1s without premature disappearance'
    )
    assert.deepEqual(
      renderTopStatus(synthExtremeVm(MAX_SAFE, [baseS, compactCode, 1], [30000, 30000], 1), 0),
      { text: '游进中', urgent: false, isEtaBranch: false }
    )

    // (b) Real drill.wxml L861-862 2*N+1 relative fallback: baseS=1000, startMs=1000, etaMs=MAX_SAFE, clockMs=MAX_SAFE-1 -> remaining=1ms!
    const relTCode = -(MAX_SAFE - baseS + 1)
    assert.equal(Number.isSafeInteger(relTCode), true)
    assert.deepEqual(
      renderTopStatus(synthExtremeVm(MAX_SAFE - 1, [baseS, 0, relTCode, 0, 5001], [30000, 30000], 1), 0),
      { text: '预计1s', urgent: true, isEtaBranch: true },
      'relative 2*N+1 ETA at MAX_SAFE_INTEGER with 1ms remaining must show urgent 预计1s'
    )

    // (c) End-to-end buildDrillViewModel -> real drill.wxml decoding with etaMs = MAX_SAFE_INTEGER (both baseS > G+1 lossless & baseS = 0 safe-int guard).
    let cfg = Config.createDefaultConfig()
    cfg.countdownSec = 0
    cfg.graceMs = 15000
    cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 1, staggerMs: 0 })
    cfg = Config.addLane(cfg, 1)
    cfg = Config.updateLaneSettings(cfg, 2, { swimmerCount: 1, staggerMs: 0 })
    cfg = Config.updateSet(cfg, 0, { distanceMeters: 50, periodMs: 30000, repetitions: 6, restMs: 0 })

    // Subcase c1: R4 (baseS = 90000 >= G+1=2), 3 pace samples with netMs = MAX_SAFE - 90000 -> etaMs = MAX_SAFE!
    const sMax = Engine.createDrillSession({ id: 'v19-max-safe', owner: OWNER, config: cfg, wallNow: WALL })
    for (let r = 1; r <= 3; r++) {
      const t = (r - 1) * 30000 + 20000
      Engine.advanceClock(sMax, { time: t, wall: WALL + t })
      assert.equal(Engine.recordTouch(sMax, { time: t, wall: WALL + t }, { laneNo: 1, slotNo: 1 }).ok, true)
      assert.equal(Engine.recordTouch(sMax, { time: t, wall: WALL + t }, { laneNo: 2, slotNo: 1 }).ok, true)
    }
    for (const rec of sMax.records) {
      if (rec.laneNo === 1 && rec.status === 'COMPLETED') rec.netMs = MAX_SAFE - 90000
    }
    sMax.state.revision++
    Engine.advanceClock(sMax, { time: 95000, wall: WALL + 95000 })
    const vmMax = buildDrillViewModel({ session: sMax, config: cfg, auth: { status: 'allowed' }, activeMs: 95000, maySeeName: () => false, padLayout: 'per_lane' })
    assert.ok(Array.isArray(vmMax.a) && vmMax.a.length === 3, 'baseS=90000 etaMs=MAX_SAFE must use compact mode')
    assert.equal(vmMax.a.every(v => Number.isSafeInteger(v)), true, 'every element of vm.a must be a safe integer')
    assert.deepEqual(
      renderTopStatus({ ...vmMax, focusLane: { ...vmMax.focusLane, clockMs: MAX_SAFE - 1 } }, 0),
      { text: '预计1s', urgent: true, isEtaBranch: true }
    )

    // Subcase c2: R1 (baseS = 0), 3 injected pace samples with netMs = MAX_SAFE -> etaMs = MAX_SAFE!
    // P2-01: 2*N absolute fallback encodes lossless 'E' marker; real drill.wxml L861-862 restores 9007199254740991 -> urgent 预计1s at MAX_SAFE-1!
    const sZero = Engine.createDrillSession({ id: 'v19-max-safe-zero', owner: OWNER, config: cfg, wallNow: WALL })
    for (let r = 1; r <= 3; r++) {
      sZero.records.push(Records.createDrillRecord({
        id: `ext-${r}`, seq: 100 + r, setIndex: 0, setNo: 1, laneNo: 1, slotNo: 1, round: r + 10,
        periodMs: 30000, plannedStartMs: 0, sampleMs: 1000, netMs: MAX_SAFE, status: 'COMPLETED'
      }))
    }
    sZero.state.revision++
    Engine.advanceClock(sZero, { time: 5000, wall: WALL + 5000 })
    const vmZero = buildDrillViewModel({ session: sZero, config: cfg, auth: { status: 'allowed' }, activeMs: 5000, maySeeName: () => false, padLayout: 'per_lane' })
    assert.deepEqual(vmZero.a, [0, 'E', 0, 30001], 'baseS=0 etaMs=MAX_SAFE must use lossless 2*N marker E')
    assert.equal(vmZero.a.every(v => v === 'E' || v === 'D' || Number.isSafeInteger(v)), true)
    assert.equal(renderPadElapsed(vmZero, 0), '已游 5s')
    assert.deepEqual(
      renderTopStatus({ ...vmZero, focusLane: { ...vmZero.focusLane, clockMs: MAX_SAFE - 1 } }, 0),
      { text: '预计1s', urgent: true, isEtaBranch: true },
      'baseS=0 etaMs=MAX_SAFE with 1ms remaining must display urgent 预计1s via real drill.wxml L861-862'
    )
    assert.deepEqual(
      renderTopStatus({ ...vmZero, focusLane: { ...vmZero.focusLane, clockMs: MAX_SAFE } }, 0),
      { text: '游进中', urgent: false, isEtaBranch: false }
    )

    // Subcase c3: baseS = 0, planned deadlineMs = MAX_SAFE when another lane forces fallback -> lossless 'D' marker -> urgent 计划1s at MAX_SAFE-1!
    const sDead = Engine.createDrillSession({ id: 'v19-max-safe-deadline', owner: OWNER, config: cfg, wallNow: WALL })
    // Give L1 periodMs = MAX_SAFE (so deadlineMs = MAX_SAFE at baseS = 0) and give L2 a late touch at 33123ms (delayed effectiveStartMs != plannedStartMs, forcing 2*N fallback)!
    Engine.advanceClock(sDead, { time: 33123, wall: WALL + 33123 })
    assert.equal(Engine.recordTouch(sDead, { time: 33123, wall: WALL + 33123 }, { laneNo: 2, slotNo: 1 }).ok, true)
    sDead.state.config.sets[0].laneOverrides = { 1: { periodMs: MAX_SAFE } }
    for (const att of sDead.state.openAttempts) {
      if (att.laneNo === 1) { att.periodMs = MAX_SAFE; att.deadlineMs = MAX_SAFE }
    }
    sDead.state.revision++
    const vmDead = buildDrillViewModel({ session: sDead, config: sDead.state.config, auth: { status: 'allowed' }, activeMs: 35000, maySeeName: () => false, padLayout: 'per_lane' })
    assert.deepEqual(vmDead.a, [0, 'D', 33123, 60001], 'baseS=0 deadlineMs=MAX_SAFE in fallback must emit lossless 2*N marker D')
    assert.equal(renderPadElapsed(vmDead, 0), '已游 35s')
    assert.deepEqual(
      renderTopStatus({ ...vmDead, focusLane: { ...vmDead.focusLane, clockMs: MAX_SAFE - 1 } }, 0),
      { text: '计划1s', urgent: true, isEtaBranch: true },
      'baseS=0 deadlineMs=MAX_SAFE with 1ms remaining must display urgent 计划1s via real drill.wxml L861-862'
    )
    assert.deepEqual(
      renderTopStatus({ ...vmDead, focusLane: { ...vmDead.focusLane, clockMs: MAX_SAFE } }, 0),
      { text: '游进中', urgent: false, isEtaBranch: false }
    )
    // Unknown string marker in 2*N must degrade cleanly without implicit string<0 comparison.
    assert.equal(renderTopStatus(synthExtremeVm(MAX_SAFE - 1, [0, 'X', 0, 30001]), 0).isEtaBranch, false)
    assert.equal(renderTopStatus(synthExtremeVm(MAX_SAFE - 1, [0, '999', 0, 30001]), 0).isEtaBranch, false)
  })
})

test('v2.0.19 Task 2 & 5: full budget matrix (B+++ 3600000ms elapsed/remaining carry6/7, 2-lane 1/1 clockMs, staggered fallback, steady 0B a/q/dock), privacy, cleanup chain & frozen SHA-256 guards', async t => {
  const crypto = require('node:crypto')

  // 1. B+++ 3600000ms homogeneous & heterogeneous (L2-1ms and L2-1ms,L3-2ms) elapsed + remaining (direct + mounted) strictly < 1024B, non-empty patches, real WXML decode equivalence & steady 50ms 0B delta!
  await t.test('B_ppp_3600000ms_homo_and_hetero_elapsed_and_remaining_direct_and_mounted_lt_1024B_and_steady_0B', async st => {
    const drillFmt = loadInlineDrillFmt()
    const wxml = fs.readFileSync(path.join(__dirname, '../../miniprogram/training-assistant/pages/drill/drill.wxml'), 'utf8')
    const miniHead = wxml.match(/<view class="drill-mini-head">([\s\S]*?)<\/view>/)[1]
    const miniEtaIf = miniHead.match(/<block wx:if="\{\{([\s\S]*?)\}\}">\s*<text class="drill-mini-status drill-mini-status-eta drill-num \{\{([\s\S]*?)\}\}">\{\{([\s\S]*?)\}\}\{\{([\s\S]*?)\}\}s<\/text>\s*<\/block>/)
    const miniElse = miniHead.match(/<block wx:else>\s*<text class="drill-mini-status">\{\{([\s\S]*?)\}\}<\/text>\s*<\/block>/)
    const padBtn = wxml.match(/<button wx:for="\{\{dock\.lanePads\}\}"[\s\S]*?<\/button>/)[0]
    const padIf = padBtn.match(/<block wx:if="\{\{([\s\S]*?)\}\}">\s*<text wx:if="\{\{([\s\S]*?)\}\}" class="drill-lane-pad-elapsed drill-num">已游 \{\{([\s\S]*?)\}\}s<\/text>\s*<text wx:else class="drill-lane-pad-elapsed drill-num">已游 \{\{([\s\S]*?)\}\}:\{\{([\s\S]*?)\}\}\{\{([\s\S]*?)\}\}<\/text>\s*<\/block>/)
    const paceTag = wxml.match(/<text wx:if="\{\{([^}]*paceRefText[^}]*)\}\}" class="drill-pace-ref drill-num">\{\{([\s\S]*?)\}\}<\/text>/)
    const evalMini = (expr, v, idx) => new Function('item', 'index', 'laneCards', 'laneStrip', 'topBar', 'focusLane', 'a', 'drillFmt', `return (${expr})`)(v.laneCards[idx], idx, v.laneCards, v.laneStrip, v.topBar, v.focusLane, v.a, drillFmt)
    const evalPad = (expr, v, idx) => new Function('item', 'index', 'dock', 'laneCards', 'laneStrip', 'topBar', 'focusLane', 'a', 'drillFmt', `return (${expr})`)(v.dock.lanePads[idx], idx, v.dock, v.laneCards, v.laneStrip, v.topBar, v.focusLane, v.a, drillFmt)
    const evalPace = (expr, v, idx) => new Function('item', 'index', 'focusLane', 'drillFmt', `return (${expr})`)(v.focusLane.rows[idx], idx, v.focusLane, drillFmt)
    const renderTop = (v, idx) => evalMini(miniEtaIf[1], v, idx) ? `${evalMini(miniEtaIf[3], v, idx)}${evalMini(miniEtaIf[4], v, idx)}s` : String(evalMini(miniElse[1], v, idx))
    const renderPad = (v, idx) => !evalPad(padIf[1], v, idx) ? '已游 —' : (evalPad(padIf[2], v, idx) ? `已游 ${evalPad(padIf[3], v, idx)}s` : `已游 ${evalPad(padIf[4], v, idx)}:${evalPad(padIf[5], v, idx)}${evalPad(padIf[6], v, idx)}`)
    const renderPace = (v, idx) => evalPace(paceTag[1], v, idx) ? String(evalPace(paceTag[2], v, idx)) : ''

    const names = ['爱新觉罗慕容雪晴', '赫舍里氏长空月华', '乌拉那拉青云鹤鸣', '叶赫那拉明月心澜']
    const roster = names.map((name, i) => ({ _id: `sw-v19-bppp-${i}`, name, teamId: 't-1', status: 'active' }))
    const g1BaseNetMs = 3500000
    const g2Periods = [3599999, 3599998, 3599997, 3599996]
    const variants = [
      { label: 'homo', g1Periods: [3600000, 3600000, 3600000, 3600000], expectedA: [14400000, -1, 2, 2, 2] },
      { label: 'hetero_L2_minus1ms', g1Periods: [3600000, 3599999, 3600000, 3600000], expectedA: [14400000, -1, -16, 2, 2] },
      { label: 'hetero_L2_L3', g1Periods: [3600000, 3599999, 3599998, 3600000], expectedA: [14400000, -1, -16, -32, 2] }
    ]

    for (const variant of variants) {
      const boundaryMs = 4 * variant.g1Periods[0]
      for (const clockDisplay of ['elapsed', 'remaining']) {
        for (const carryCount of [6, 7]) {
          await st.test(`${variant.label}_${clockDisplay}_carry${carryCount}`, async sst => {
            let cfg = Config.createDefaultConfig()
            cfg.setSyncMode = 'independent'
            cfg.countdownSec = 0
            cfg.graceMs = 10000
            cfg.clockDisplay = clockDisplay
            cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 12, staggerMs: 0 })
            for (let i = 1; i < 4; i++) {
              cfg = Config.addLane(cfg, i)
              cfg = Config.updateLaneSettings(cfg, i + 1, { swimmerCount: 1, staggerMs: 0 })
            }
            cfg = Config.updateSet(cfg, 0, { distanceMeters: 50, periodMs: variant.g1Periods[0], repetitions: 4, restMs: 0 })
            for (let i = 1; i < 4; i++) {
              if (variant.g1Periods[i] !== variant.g1Periods[0]) cfg = Config.setLaneOverride(cfg, 0, i + 1, { periodMs: variant.g1Periods[i] })
            }
            cfg = Config.addSet(cfg, 0)
            cfg = Config.updateSet(cfg, 1, { distanceMeters: 100, periodMs: g2Periods[0], repetitions: 2, restMs: 0 })
            for (let i = 1; i < 4; i++) cfg = Config.setLaneOverride(cfg, 1, i + 1, { periodMs: g2Periods[i] })
            for (let i = 0; i < 4; i++) cfg = Config.assignSwimmerToSlot(cfg, i + 1, 1, { id: roster[i]._id, name: roster[i].name, teamId: 't-1' }).config

            const earlySlots = []
            for (let j = 0; j < 12 - carryCount; j++) earlySlots.push(j + 2)
            const events = []
            for (let r = 1; r <= 3; r++) {
              const delta = r === 1 ? -1000 : r === 3 ? 1000 : 0
              for (let slot = 1; slot <= 12; slot++) events.push({ t: (r - 1) * variant.g1Periods[0] + g1BaseNetMs + (slot - 1) * 500 + delta, laneNo: 1, slotNo: slot })
              for (let ln = 2; ln <= 4; ln++) events.push({ t: (r - 1) * variant.g1Periods[ln - 1] + g1BaseNetMs + 5000, laneNo: ln, slotNo: 1 })
            }
            for (const slot of earlySlots) events.push({ t: 3 * variant.g1Periods[0] + g1BaseNetMs + 5000, laneNo: 1, slotNo: slot })
            for (let ln = 2; ln <= 4; ln++) events.push({ t: 3 * variant.g1Periods[ln - 1] + g1BaseNetMs + 5000, laneNo: ln, slotNo: 1 })
            events.sort((a, b) => a.t - b.t || a.laneNo - b.laneNo || a.slotNo - b.slotNo)

            const expectedQ = [...variant.g1Periods, ...g2Periods]

            // Direct VM path
            const s = Engine.createDrillSession({ id: 'drl-m1234567-abcdef', owner: OWNER, config: cfg, wallNow: WALL })
            for (const ev of events) {
              Engine.advanceClock(s, { time: ev.t, wall: WALL + ev.t })
              assert.equal(Engine.recordTouch(s, { time: ev.t, wall: WALL + ev.t }, { laneNo: ev.laneNo, slotNo: ev.slotNo }).ok, true)
            }
            const opts = { session: s, config: cfg, auth: { status: 'allowed' }, maySeeName: () => true, padLayout: 'per_lane' }
            Engine.advanceClock(s, { time: boundaryMs - 30, wall: WALL + boundaryMs - 30 })
            const vm1 = buildDrillViewModel({ ...opts, activeMs: boundaryMs - 30, flashActive: false })
            assert.deepEqual(vm1.laneStrip.q, expectedQ)
            Engine.advanceClock(s, { time: boundaryMs + 20, wall: WALL + boundaryMs + 20 })
            const vm2 = buildDrillViewModel({ ...opts, activeMs: boundaryMs + 20, flashActive: true })
            const patch = diffViewModel(vm1, vm2)
            const patchKeys = Object.keys(patch)
            const bytes = Buffer.byteLength(JSON.stringify(patch), 'utf8')
            assert.ok(patchKeys.length > 0, `${variant.label} ${clockDisplay} carry${carryCount} direct patch must be non-empty`)
            assert.equal(Object.prototype.hasOwnProperty.call(patch, 'focusLane.clockMs'), true, 'direct boundary patch must update focusLane.clockMs')
            assert.equal(Object.prototype.hasOwnProperty.call(patch, 'a'), true, 'direct boundary patch must update top-level a')
            assert.ok(bytes > 2 && bytes < 1024, `B+++ ${variant.label} ${clockDisplay} carry${carryCount} direct exceeded: ${bytes}B`)
            assert.equal(Object.prototype.hasOwnProperty.call(patch, 'laneStrip.q'), false, 'laneStrip.q must be 0B across set boundary')
            assert.deepEqual(vm2.a, variant.expectedA)

            // Verify real drill.wxml decoding equivalence (including delta focusLane.p and millisecond effectiveStartMs!)
            assert.equal(renderPad(vm2, 0), '已游 60:00')
            assert.equal(renderPad(vm2, 1), '已游 0s')
            assert.equal(renderTop(vm2, 1), '计划3600s')
            assert.equal(renderTop(vm2, 2), '计划3600s')
            assert.equal(renderTop(vm2, 3), '计划3600s')
            assert.equal(renderPace(vm2, 0), '参考配速 58:20.00')
            assert.equal(renderPace(vm2, 1), '') // early slot already in G2 (0 samples)
            assert.equal(renderPace(vm2, 11), '参考配速 58:25.50')
            if (variant.label === 'hetero_L2_L3' && clockDisplay === 'remaining' && carryCount === 6) {
              // Millisecond effectiveStartMs fidelity: L3 starts at 14399992 (-8ms), L2 at 14399996 (-4ms), L4 at 14400000 (0ms)
              Engine.advanceClock(s, { time: boundaryMs + 992, wall: WALL + boundaryMs + 992 })
              const vm992 = buildDrillViewModel({ ...opts, activeMs: boundaryMs + 992 })
              assert.equal(renderPad(vm992, 1), '已游 0s')
              assert.equal(renderPad(vm992, 2), '已游 1s')
              assert.equal(renderPad(vm992, 3), '已游 0s')
              Engine.advanceClock(s, { time: boundaryMs + 996, wall: WALL + boundaryMs + 996 })
              const vm996 = buildDrillViewModel({ ...opts, activeMs: boundaryMs + 996 })
              assert.equal(renderPad(vm996, 1), '已游 1s')
              assert.equal(renderPad(vm996, 2), '已游 1s')
              assert.equal(renderPad(vm996, 3), '已游 0s')
            }

            // Mounted path
            const env = mountDrill(sst, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'], roster })
            env.page.onShow()
            await flush()
            env.page._config = structuredClone(cfg)
            for (const sw of roster) env.page._verifiedAthletes.set(sw._id, { teamId: 't-1', name: sw.name, authRound: env.page._authRound })
            env.page.onStartDrill()
            assert.deepEqual(env.page.data.laneStrip.q, expectedQ, 'laneStrip.q must be delivered upfront at start')
            env.page._stopTimers()
            let curMs = 0
            for (const ev of events) {
              const dt = ev.t - curMs
              if (dt > 0) { env.advance(dt); curMs = ev.t }
              const sample = env.page._clock.sample()
              Engine.advanceClock(env.page._session, sample)
              assert.equal(Engine.recordTouch(env.page._session, sample, { laneNo: ev.laneNo, slotNo: ev.slotNo }).ok, true)
            }
            env.advance((boundaryMs - 30) - curMs)
            const preSample = env.page._clock.sample()
            env.page._activeMs = preSample.time
            Engine.advanceClock(env.page._session, preSample)
            env.page._publish(true)
            env.page._startTick()

            const clockBeforeBoundary = env.page.data.focusLane.clockMs
            const patches = []
            const origSetData = env.page.setData
            env.page.setData = function (p) { patches.push(p); return origSetData.call(this, p) }
            try { env.advance(50) } finally { env.page.setData = origSetData }
            assert.ok(patches.length > 0, `B+++ ${variant.label} ${clockDisplay} carry${carryCount} mounted boundary must invoke setData`)
            let mountedBytes = 0
            let boundaryClockInPatch = null
            const mountedKeys = new Set()
            for (const p of patches) {
              assert.ok(Object.keys(p).length > 0, 'mounted boundary setData patch must be non-empty')
              mountedBytes += Buffer.byteLength(JSON.stringify(p), 'utf8')
              for (const [k, v] of Object.entries(p)) {
                mountedKeys.add(k)
                if (k === 'focusLane.clockMs') boundaryClockInPatch = v
              }
            }
            assert.equal(mountedKeys.has('focusLane.clockMs'), true, 'mounted boundary must update focusLane.clockMs')
            assert.equal(boundaryClockInPatch, clockBeforeBoundary + 50, 'mounted boundary focusLane.clockMs patch must advance exactly +50ms')
            assert.equal(env.page.data.focusLane.clockMs, clockBeforeBoundary + 50, 'mounted boundary data.focusLane.clockMs must advance exactly +50ms')
            assert.equal(mountedKeys.has('a'), true, 'mounted boundary must update top-level a')
            assert.ok(mountedBytes > 2 && mountedBytes < 1024, `B+++ ${variant.label} ${clockDisplay} carry${carryCount} mounted exceeded: ${mountedBytes}B`)
            assert.equal(mountedKeys.has('laneStrip'), false, 'mounted boundary must not resend parent laneStrip object containing q')
            assert.equal(mountedKeys.has('laneStrip.q'), false)
            assert.equal(Array.from(mountedKeys).some(k => k === 'laneStrip' || k === 'laneStrip.q' || k.startsWith('laneStrip.q[')), false)

            // Steady next 50ms tick: MUST trigger real setData callback advancing focusLane.clockMs by +50ms, with dock / a / laneStrip / laneStrip.q strictly 0B!
            const clockBeforeSteady = env.page.data.focusLane.clockMs
            const steadyPatches = []
            env.page.setData = function (p) { steadyPatches.push(p); return origSetData.call(this, p) }
            try { env.advance(50) } finally { env.page.setData = origSetData }
            assert.ok(steadyPatches.length > 0, `B+++ ${variant.label} ${clockDisplay} carry${carryCount} steady 50ms must trigger setData`)
            let steadyDock = 0, steadyA = 0, steadyQ = 0, steadyLaneStripParent = 0
            let steadyClockInPatch = null
            const steadyKeys = new Set()
            for (const p of steadyPatches) {
              assert.ok(Object.keys(p).length > 0, 'steady 50ms setData patch must be non-empty')
              for (const [k, v] of Object.entries(p)) {
                steadyKeys.add(k)
                if (k === 'focusLane.clockMs') steadyClockInPatch = v
                const b = Buffer.byteLength(JSON.stringify({ [k]: v }), 'utf8')
                if (k === 'dock' || k.startsWith('dock.')) steadyDock += b
                if (k === 'a' || k.startsWith('a[')) steadyA += b
                if (k === 'laneStrip') steadyLaneStripParent += b
                if (k === 'laneStrip.q' || k.startsWith('laneStrip.q[')) steadyQ += b
              }
            }
            assert.equal(steadyKeys.has('focusLane.clockMs'), true, 'steady 50ms callback must genuinely update focusLane.clockMs')
            assert.equal(steadyClockInPatch, clockBeforeSteady + 50, 'steady 50ms focusLane.clockMs patch must advance exactly +50ms')
            assert.equal(env.page.data.focusLane.clockMs, clockBeforeSteady + 50, 'steady 50ms data.focusLane.clockMs must advance exactly +50ms')
            assert.equal(steadyDock, 0, 'steady 50ms dock delta must be 0B')
            assert.equal(steadyA, 0, 'steady 50ms top-level a delta must be 0B')
            assert.equal(steadyLaneStripParent, 0, 'steady 50ms parent laneStrip object delta must be 0B')
            assert.equal(steadyQ, 0, 'steady 50ms laneStrip.q delta must be 0B')
            env.page.onUnload()
          })
        }
      }
    }
  })

  // 2. 2-lane 1-swimmer-per-lane shared clock compatibility + staggered fallback budget < 1024B.
  await t.test('two_lane_1_per_lane_clockMs_compat_and_staggered_fallback_budget', async st => {
    let cfg2 = Config.createDefaultConfig()
    cfg2.countdownSec = 0
    cfg2 = Config.updateLaneSettings(cfg2, 1, { swimmerCount: 1, staggerMs: 0 })
    cfg2 = Config.addLane(cfg2, 1)
    cfg2 = Config.updateLaneSettings(cfg2, 2, { swimmerCount: 1, staggerMs: 0 })
    cfg2 = Config.updateSet(cfg2, 0, { periodMs: 30000, repetitions: 3, restMs: 0 })
    const s2 = Engine.createDrillSession({ id: 'v19-2l-1s', owner: OWNER, config: cfg2, wallNow: WALL })
    Engine.advanceClock(s2, { time: 12000, wall: WALL + 12000 })
    const vm2 = buildDrillViewModel({ session: s2, config: cfg2, auth: { status: 'allowed' }, activeMs: 12000, maySeeName: () => false, padLayout: 'per_lane' })
    assert.equal(vm2.focusLane.useClockDerived, false)
    assert.equal(vm2.focusLane.clockMs, 12000)
    assert.equal(vm2.laneStrip.p, '')
    assert.equal(vm2.dock.ps, '')
    assert.deepEqual(vm2.laneStrip.q, [30000, 30000])
    assert.deepEqual(vm2.a, [0, 1, 1])

    // Single-lane must keep a === null and laneStrip.q === null.
    let cfg1 = Config.createDefaultConfig()
    cfg1.countdownSec = 0
    const s1 = Engine.createDrillSession({ id: 'v19-1l', owner: OWNER, config: cfg1, wallNow: WALL })
    Engine.advanceClock(s1, { time: 5000, wall: WALL + 5000 })
    const vm1 = buildDrillViewModel({ session: s1, config: cfg1, auth: { status: 'allowed' }, activeMs: 5000 })
    assert.equal(vm1.a, null)
    assert.equal(vm1.laneStrip.q, null)

    // 4-lane staggered (compact zigzag) + 4-lane delayed effectiveStartMs fallback 50ms boundary & steady budget < 1024B.
    let cfgSt = Config.createDefaultConfig()
    cfgSt.countdownSec = 0
    cfgSt.graceMs = 10000
    cfgSt = Config.updateLaneSettings(cfgSt, 1, { swimmerCount: 4, staggerMs: 5000 })
    for (let i = 1; i < 4; i++) {
      cfgSt = Config.addLane(cfgSt, i)
      cfgSt = Config.updateLaneSettings(cfgSt, i + 1, { swimmerCount: 4, staggerMs: 5000 })
    }
    cfgSt = Config.updateSet(cfgSt, 0, { periodMs: 30000, repetitions: 2, restMs: 0 })
    const sSt = Engine.createDrillSession({ id: 'v19-stagger-4l', owner: OWNER, config: cfgSt, wallNow: WALL })
    Engine.advanceClock(sSt, { time: 15000, wall: WALL + 15000 })
    assert.equal(Engine.recordTouch(sSt, { time: 15000, wall: WALL + 15000 }, { laneNo: 1, slotNo: 1 }).ok, true)
    Engine.advanceClock(sSt, { time: 29970, wall: WALL + 29970 })
    const vmSt1 = buildDrillViewModel({ session: sSt, config: cfgSt, auth: { status: 'allowed' }, activeMs: 29970, padLayout: 'per_lane' })
    assert.equal(vmSt1.a.length, 5, '4-lane staggered planned lanes must use compact zigzag N+1=5')
    Engine.advanceClock(sSt, { time: 30020, wall: WALL + 30020 })
    const vmSt2 = buildDrillViewModel({ session: sSt, config: cfgSt, auth: { status: 'allowed' }, activeMs: 30020, padLayout: 'per_lane' })
    const stPatch = diffViewModel(vmSt1, vmSt2)
    const stBytes = Buffer.byteLength(JSON.stringify(stPatch), 'utf8')
    assert.ok(Object.keys(stPatch).length > 0, '4-lane staggered boundary patch must be non-empty')
    assert.equal(Object.prototype.hasOwnProperty.call(stPatch, 'focusLane.clockMs'), true, '4-lane staggered boundary must update focusLane.clockMs')
    assert.ok(stBytes > 2 && stBytes < 1024, `4-lane staggered boundary exceeded: ${stBytes}B`)
    assert.equal(Object.prototype.hasOwnProperty.call(stPatch, 'laneStrip.q'), false)
    Engine.advanceClock(sSt, { time: 30070, wall: WALL + 30070 })
    const vmSt3 = buildDrillViewModel({ session: sSt, config: cfgSt, auth: { status: 'allowed' }, activeMs: 30070, padLayout: 'per_lane' })
    const stSteady = diffViewModel(vmSt2, vmSt3)
    assert.ok(Object.keys(stSteady).length > 0, '4-lane staggered steady patch must be non-empty')
    assert.equal(Object.prototype.hasOwnProperty.call(stSteady, 'focusLane.clockMs'), true, '4-lane staggered steady must update focusLane.clockMs')
    assert.equal(Object.keys(stSteady).some(k => k === 'a' || k.startsWith('a[') || k === 'laneStrip.q' || k === 'dock' || k.startsWith('dock.')), false)

    // 4-lane delayed effectiveStartMs fallback (2*4=8 or 2*4+1=9) budget < 1024B + non-empty steady check!
    let cfgDel = Config.createDefaultConfig()
    cfgDel.countdownSec = 0
    cfgDel.graceMs = 15000
    cfgDel = Config.updateLaneSettings(cfgDel, 1, { swimmerCount: 1, staggerMs: 0 })
    for (let i = 1; i < 4; i++) {
      cfgDel = Config.addLane(cfgDel, i)
      cfgDel = Config.updateLaneSettings(cfgDel, i + 1, { swimmerCount: 1, staggerMs: 0 })
    }
    cfgDel = Config.updateSet(cfgDel, 0, { periodMs: 30000, repetitions: 3, restMs: 0 })
    const sDel = Engine.createDrillSession({ id: 'v19-delayed-4l', owner: OWNER, config: cfgDel, wallNow: WALL })
    Engine.advanceClock(sDel, { time: 20000, wall: WALL + 20000 })
    for (let ln = 2; ln <= 4; ln++) assert.equal(Engine.recordTouch(sDel, { time: 20000, wall: WALL + 20000 }, { laneNo: ln, slotNo: 1 }).ok, true)
    Engine.advanceClock(sDel, { time: 33123, wall: WALL + 33123 })
    assert.equal(Engine.recordTouch(sDel, { time: 33123, wall: WALL + 33123 }, { laneNo: 1, slotNo: 1 }).ok, true)
    Engine.advanceClock(sDel, { time: 45000, wall: WALL + 45000 })
    const vmDel1 = buildDrillViewModel({ session: sDel, config: cfgDel, auth: { status: 'allowed' }, activeMs: 45000, padLayout: 'per_lane' })
    assert.ok(vmDel1.a.length === 8 || vmDel1.a.length === 9, `4-lane delayed effectiveStartMs must use 2*N or 2*N+1 fallback, got ${vmDel1.a.length}`)
    Engine.advanceClock(sDel, { time: 45050, wall: WALL + 45050 })
    const vmDel2 = buildDrillViewModel({ session: sDel, config: cfgDel, auth: { status: 'allowed' }, activeMs: 45050, padLayout: 'per_lane' })
    const delSteady = diffViewModel(vmDel1, vmDel2)
    assert.ok(Object.keys(delSteady).length > 0, '4-lane delayed steady patch must be non-empty')
    assert.equal(Object.prototype.hasOwnProperty.call(delSteady, 'focusLane.clockMs'), true)
    assert.equal(Object.keys(delSteady).some(k => k === 'a' || k.startsWith('a[') || k === 'laneStrip.q' || k === 'dock' || k.startsWith('dock.')), false)
  })

  // 3. Complete cleanup chain: _onSessionFinished, onReturnToSetup, auth unknown, auth denied, identity switch, onHide, direct onUnload.
  await t.test('full_cleanup_chain_clears_lastNetByRoundCache_a_and_laneStrip_q', async st => {
    const startActive2Lane = async (subT) => {
      const env = mountDrill(subT, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'] })
      env.page.onShow()
      await flush()
      env.page.onChangeSwimmerCount({ currentTarget: { dataset: { delta: -2 } } })
      env.page.onSetStagger({ currentTarget: { dataset: { value: 0 } } })
      env.page.onAddLane()
      env.page.onSetPeriod({ currentTarget: { dataset: { value: 30000 } } })
      env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
      env.page.onStartDrill()
      env.advance(10000)
      env.page.onLanePadTouchStart(makeLaneTouchEvent(1, [{ identifier: 1, clientX: 50, clientY: 600 }]))
      env.page.onLanePadTouchEnd(makeLaneTouchEvent(1, [{ identifier: 1, clientX: 50, clientY: 600 }], []))
      assert.ok(env.page._lastNetByRoundCache && env.page._lastNetByRoundCache.lastArrivalByLane.has(1))
      assert.ok(Array.isArray(env.page.data.a))
      assert.ok(Array.isArray(env.page.data.laneStrip.q))
      return env
    }

    // 3a. Auth unknown -> Resume -> Auth denied
    await st.test('auth_unknown_and_denied', async sst => {
      const env1 = await startActive2Lane(sst)
      env1.page._applyAuthorization({ status: 'unknown' })
      assert.equal(env1.page._lastNetByRoundCache, null)
      assert.equal(env1.page.data.a, null)
      assert.equal(env1.page.data.laneStrip.q, null)

      env1.page.onShow()
      await flush()
      env1.page.onResume()
      assert.ok(Array.isArray(env1.page.data.a))
      env1.page._applyAuthorization({ status: 'denied' })
      assert.equal(env1.page._lastNetByRoundCache, null)
      assert.equal(env1.page.data.a, null)
      assert.equal(env1.page.data.laneStrip.q, null)
      env1.page.onUnload()
    })

    // 3b. Identity switch (owner A -> owner B)
    await st.test('identity_switch', async sst => {
      const env2 = await startActive2Lane(sst)
      env2.page._applyAuthorization({
        status: 'allowed', account: 'coach-B', scope: 'club-B', role: 'coach', teamScope: ['t-b'], teams: [{ id: 't-b', name: 'B队' }]
      }, { skipAutoVerify: true })
      assert.equal(env2.page._lastNetByRoundCache, null)
      assert.equal(env2.page.data.a, null)
      assert.equal(env2.page.data.laneStrip.q, null)
      env2.page.onUnload()
    })

    // 3b2. Same account + same club, ONLY teamScope changes (switch / contraction / across unknown) -> zero cache & zero old-team echo refill!
    await st.test('same_account_same_club_teamScope_change_clears_and_never_refills', async sst => {
      // (i) Direct switch: ['t-1'] -> ['t-2'] with identical account & clubId
      await sst.test('teamScope_switch', async s3 => {
        const envSw = await startActive2Lane(s3)
        const sameAccount = envSw.page._auth.account
        const sameClub = envSw.page._auth.scope
        assert.equal(envSw.page.data.dock.lanePads[0].lastArrivalText, '上位 1号 00:10.00')
        envSw.page._applyAuthorization({
          status: 'allowed', account: sameAccount, scope: sameClub, role: 'coach',
          teamScope: ['t-2'], teams: [{ id: 't-2', name: '二队' }]
        }, { skipAutoVerify: true })
        assert.equal(envSw.page._session, null, 'teamScope switch must detach prior-team active session')
        assert.equal(envSw.page._lastNetByRoundCache, null)
        assert.equal(envSw.page.data.a, null)
        assert.equal(envSw.page.data.laneStrip.q, null)
        assert.deepEqual(envSw.page.data.dock.lanePads, [])
        assert.equal(JSON.stringify(envSw.page.data.dock).includes('00:10.00'), false)
        // Subsequent publishes MUST NOT refill old cache, a, q, or old arrival echo!
        envSw.page._publish(true)
        envSw.page._publish()
        assert.equal(envSw.page._lastNetByRoundCache, null)
        assert.equal(envSw.page.data.a, null)
        assert.equal(envSw.page.data.laneStrip.q, null)
        assert.deepEqual(envSw.page.data.dock.lanePads, [])
        assert.equal(JSON.stringify(envSw.page.data.dock).includes('00:10.00'), false)
        envSw.page.onUnload()
      })

      // (ii) Contraction: ['t-1', 't-2'] -> ['t-1'] with identical account & clubId
      await sst.test('teamScope_contraction', async s3 => {
        const envCt = mountDrill(s3, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1', 't-2'] })
        envCt.page.onShow()
        await flush()
        envCt.page.onChangeSwimmerCount({ currentTarget: { dataset: { delta: -2 } } })
        envCt.page.onSetStagger({ currentTarget: { dataset: { value: 0 } } })
        envCt.page.onAddLane()
        envCt.page.onSetPeriod({ currentTarget: { dataset: { value: 30000 } } })
        envCt.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
        envCt.page.onStartDrill()
        envCt.advance(10000)
        envCt.page.onLanePadTouchStart(makeLaneTouchEvent(1, [{ identifier: 1, clientX: 50, clientY: 600 }]))
        envCt.page.onLanePadTouchEnd(makeLaneTouchEvent(1, [{ identifier: 1, clientX: 50, clientY: 600 }], []))
        assert.equal(envCt.page.data.dock.lanePads[0].lastArrivalText, '上位 1号 00:10.00')
        const sameAccount = envCt.page._auth.account
        const sameClub = envCt.page._auth.scope
        envCt.page._applyAuthorization({
          status: 'allowed', account: sameAccount, scope: sameClub, role: 'coach',
          teamScope: ['t-1'], teams: [{ id: 't-1', name: '一队' }]
        }, { skipAutoVerify: true })
        assert.equal(envCt.page._session, null)
        assert.equal(envCt.page._lastNetByRoundCache, null)
        assert.equal(envCt.page.data.a, null)
        assert.equal(envCt.page.data.laneStrip.q, null)
        assert.deepEqual(envCt.page.data.dock.lanePads, [])
        envCt.page._publish(true)
        assert.equal(envCt.page._lastNetByRoundCache, null)
        assert.equal(envCt.page.data.a, null)
        assert.equal(envCt.page.data.laneStrip.q, null)
        assert.deepEqual(envCt.page.data.dock.lanePads, [])
        envCt.page.onUnload()
      })

      // (iii) Across unknown: allowed(['t-1']) -> unknown -> allowed(['t-2']) same account & club
      await sst.test('teamScope_switch_after_unknown', async s3 => {
        const envUk = await startActive2Lane(s3)
        const sameAccount = envUk.page._auth.account
        const sameClub = envUk.page._auth.scope
        envUk.page._applyAuthorization({ status: 'unknown' })
        assert.equal(envUk.page._lastNetByRoundCache, null)
        envUk.page._applyAuthorization({
          status: 'allowed', account: sameAccount, scope: sameClub, role: 'coach',
          teamScope: ['t-2'], teams: [{ id: 't-2', name: '二队' }]
        }, { skipAutoVerify: true })
        assert.equal(envUk.page._session, null)
        assert.equal(envUk.page._lastNetByRoundCache, null)
        assert.equal(envUk.page.data.a, null)
        assert.equal(envUk.page.data.laneStrip.q, null)
        assert.deepEqual(envUk.page.data.dock.lanePads, [])
        envUk.page._publish(true)
        assert.equal(envUk.page._lastNetByRoundCache, null)
        assert.equal(envUk.page.data.a, null)
        assert.equal(envUk.page.data.laneStrip.q, null)
        envUk.page.onUnload()
      })

      // (iv) Save THROWS during teamScope switch: UI strictly sanitized + zero refill, unsaved session quarantined (not lost), inaccessible to new teamScope, and recoverable on return to original teamScope!
      await sst.test('teamScope_switch_save_throws_quarantines_without_leak_and_recovers_on_return', async s3 => {
        const roster = [{ _id: 'sw-q1', name: '绝密隔离甲', teamId: 't-1', status: 'active' }]
        const envF = mountDrill(s3, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'], roster })
        envF.page.onShow()
        await flush()
        envF.page.onChangeSwimmerCount({ currentTarget: { dataset: { delta: -2 } } })
        envF.page.onSetStagger({ currentTarget: { dataset: { value: 0 } } })
        envF.page.onAddLane()
        envF.page.onSetPeriod({ currentTarget: { dataset: { value: 30000 } } })
        envF.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
        await envF.page.onOpenRoster({ currentTarget: { dataset: { slot: 1 } } })
        await envF.page.onChooseSwimmerForSlot({ currentTarget: { dataset: { id: 'sw-q1' } } })
        envF.page.onStartDrill()
        envF.advance(10000)
        envF.page.onLanePadTouchStart(makeLaneTouchEvent(1, [{ identifier: 1, clientX: 50, clientY: 600 }]))
        envF.page.onLanePadTouchEnd(makeLaneTouchEvent(1, [{ identifier: 1, clientX: 50, clientY: 600 }], []))
        assert.equal(envF.page.data.dock.lanePads[0].lastArrivalText, '上位 1号 00:10.00')

        const origSessionId = envF.page._session.state.id
        const origRecordCount = envF.page._session.records.length
        const sameAccount = envF.page._auth.account
        const sameClub = envF.page._auth.scope
        const origSave = envF.page._store.save.bind(envF.page._store)
        envF.page._store.save = () => { throw new Error('simulated_disk_io_error') }

        envF.page._applyAuthorization({
          status: 'allowed', account: sameAccount, scope: sameClub, role: 'coach',
          teamScope: ['t-2'], teams: [{ id: 't-2', name: '二队' }]
        }, { skipAutoVerify: true })

        // 1) New teamScope UI & runtime strictly sanitized (zero old-team echo, zero real name, zero refill).
        assert.equal(envF.page._session, null)
        assert.equal(envF.page._lastNetByRoundCache, null)
        assert.equal(envF.page.data.a, null)
        assert.equal(envF.page.data.laneStrip.q, null)
        assert.deepEqual(envF.page.data.dock.lanePads, [])
        assert.equal(envF.page.data.unsavedBanner, true)
        assert.equal(JSON.stringify(envF.page.data).includes('00:10.00'), false)
        assert.equal(JSON.stringify(envF.page.data).includes('绝密隔离甲'), false)
        envF.page._publish(true)
        envF.page._publish()
        assert.equal(envF.page._lastNetByRoundCache, null)
        assert.equal(envF.page.data.a, null)
        assert.equal(envF.page.data.laneStrip.q, null)
        assert.deepEqual(envF.page.data.dock.lanePads, [])
        assert.equal(JSON.stringify(envF.page.data).includes('00:10.00'), false)
        assert.equal(JSON.stringify(envF.page.data).includes('绝密隔离甲'), false)

        // 2) Original-owner + original-teamScope unsaved session preserved (NOT silently dropped) and blocked from new teamScope access/overwrite.
        assert.equal(envF.page._hasUnsavedSessionChanges(), true)
        assert.ok(envF.page._quarantinedTeamSession, 'unsaved session must be quarantined on save throw')
        assert.equal(envF.page._quarantinedTeamSession.session.state.id, origSessionId)
        assert.equal(envF.page._quarantinedTeamSession.session.records.length, origRecordCount)
        assert.deepEqual(envF.page._quarantinedTeamSession.teamScope, ['t-1'])
        envF.page.onStartDrill()
        assert.equal(envF.page._session, null, 'new teamScope must not start a drill overwriting quarantined unsaved session')
        envF.page.onResume()
        assert.equal(envF.page._session, null, 'new teamScope must not resume quarantined prior-team session')
        envF.page.onRetrySave()
        assert.equal(envF.page._session, null, 'failed retry under new teamScope must not restore prior-team UI')
        assert.ok(envF.page._quarantinedTeamSession, 'failed retry must keep quarantined unsaved session intact')

        // 3) Returning to original owner + original teamScope with healthy storage recovers and persists the preserved session!
        envF.page._store.save = origSave
        envF.page._applyAuthorization({
          status: 'allowed', account: sameAccount, scope: sameClub, role: 'coach',
          teamScope: ['t-1'], teams: [{ id: 't-1', name: '一队' }]
        }, { skipAutoVerify: true })
        assert.equal(envF.page._quarantinedTeamSession, null)
        assert.ok(envF.page._session)
        assert.equal(envF.page._session.state.id, origSessionId)
        assert.equal(envF.page._session.records.length, origRecordCount)
        assert.equal(envF.page._hasUnsavedSessionChanges(), false)
        assert.equal(envF.page.data.dock.lanePads[0].lastArrivalText, '上位 1号 00:10.00')
        envF.page.onUnload()
      })

      // (v) Save RETURNS { ok: false } during teamScope switch: retry under new teamScope persists safely WITHOUT leaking prior-team UI, and owner switch wipes quarantine!
      await sst.test('teamScope_switch_save_fails_retry_persists_without_ui_leak_and_owner_switch_clears_quarantine', async s3 => {
        const envR = await startActive2Lane(s3)
        const sameAccount = envR.page._auth.account
        const sameClub = envR.page._auth.scope
        const origSessionId = envR.page._session.state.id
        const origSave = envR.page._store.save.bind(envR.page._store)
        envR.page._store.save = () => ({ ok: false, error: 'write_error' })

        envR.page._applyAuthorization({
          status: 'allowed', account: sameAccount, scope: sameClub, role: 'coach',
          teamScope: ['t-2'], teams: [{ id: 't-2', name: '二队' }]
        }, { skipAutoVerify: true })
        assert.equal(envR.page._session, null)
        assert.equal(envR.page._lastNetByRoundCache, null)
        assert.equal(envR.page.data.a, null)
        assert.equal(envR.page.data.laneStrip.q, null)
        assert.deepEqual(envR.page.data.dock.lanePads, [])
        assert.ok(envR.page._quarantinedTeamSession && envR.page._quarantinedTeamSession.session.state.id === origSessionId)

        // When storage recovers, onRetrySave under new teamScope persists safely to disk while keeping new teamScope UI 100% clean!
        let persistedId = ''
        envR.page._store.save = sess => { persistedId = sess.state.id; return origSave(sess) }
        envR.page.onRetrySave()
        assert.equal(persistedId, origSessionId)
        assert.equal(envR.page._quarantinedTeamSession, null)
        assert.equal(envR.page._hasUnsavedSessionChanges(), false)
        assert.equal(envR.page._session, null, 'retry save under new teamScope must NEVER leak prior-team session into UI')
        assert.equal(envR.page._lastNetByRoundCache, null)
        assert.equal(envR.page.data.a, null)
        assert.equal(envR.page.data.laneStrip.q, null)
        assert.deepEqual(envR.page.data.dock.lanePads, [])

        // Also verify switching to a different owner while quarantined unconditionally clears quarantine (0 cross-club leak).
        envR.page._quarantinedTeamSession = { session: { state: { id: 'drl-q-x', owner: { account: sameAccount, scope: sameClub } } }, owner: { account: sameAccount, scope: sameClub }, teamScope: ['t-1'], activeMs: 1000, saveFailureKind: 'snapshot_failed' }
        envR.page._store.save = () => ({ ok: false, error: 'write_error' })
        envR.page._applyAuthorization({
          status: 'allowed', account: 'coach-B', scope: 'club-B', role: 'coach',
          teamScope: ['t-b'], teams: [{ id: 't-b', name: 'B队' }]
        }, { skipAutoVerify: true })
        assert.equal(envR.page._quarantinedTeamSession, null, 'cross-owner switch must wipe quarantined session')
        envR.page.onUnload()
      })

      // (vi) P1-01: persistent ordinary save failure (write_error & throw) MUST offer two-step risk confirmation exit without deadlock.
      await sst.test('teamScope_switch_persistent_ordinary_save_failure_leave_guard_two_step_confirm_no_deadlock', async s3 => {
        for (const mode of ['return_false', 'throw_error']) {
          await s3.test(mode, async s4 => {
            const envL = await startActive2Lane(s4)
            const sameAccount = envL.page._auth.account
            const sameClub = envL.page._auth.scope
            envL.page._store.save = mode === 'throw_error'
              ? () => { throw new Error('persistent_disk_io_error') }
              : () => ({ ok: false, error: 'write_error' })

            envL.page._applyAuthorization({
              status: 'allowed', account: sameAccount, scope: sameClub, role: 'coach',
              teamScope: ['t-2'], teams: [{ id: 't-2', name: '二队' }]
            }, { skipAutoVerify: true })
            assert.ok(envL.page._quarantinedTeamSession)

            const modals = []
            let nextConfirm = false
            envL.wx.showModal = opts => {
              modals.push(opts)
              opts.success?.({ confirm: nextConfirm })
            }
            let allowedCount = 0
            // 1) User cancels exit confirmation -> stays on page & keeps quarantine intact.
            nextConfirm = false
            const immediate1 = envL.page._guardActiveLeave('back', () => { allowedCount++ })
            assert.equal(immediate1, false)
            assert.equal(modals.length, 1)
            assert.equal(modals[0].showCancel, true, 'must show cancelable two-step risk confirmation')
            assert.equal(allowedCount, 0)
            assert.ok(envL.page._quarantinedTeamSession, 'canceling exit must keep quarantined snapshot')

            // 2) User explicitly confirms abandoning unsaved snapshot -> clears quarantine/errors/sensitive state & allows exit!
            nextConfirm = true
            envL.page._guardActiveLeave('back', () => { allowedCount++ })
            assert.equal(modals.length, 2)
            assert.equal(allowedCount, 1, 'confirmed exit must unblock leave without deadlock')
            assert.equal(envL.page._quarantinedTeamSession, null)
            assert.equal(envL.page._sessionStorageError, '')
            assert.equal(envL.page._saveFailureKind, '')
            assert.equal(envL.page._lastNetByRoundCache, null)
            assert.equal(envL.page.data.a, null)
            assert.equal(envL.page.data.laneStrip.q, null)
            assert.deepEqual(envL.page.data.dock.lanePads, [])
            envL.page.onUnload()
          })
        }
      })

      // (vii) P1-02: pause exception + save failure MUST converge to consistent PAUSED state and NEVER recover RUNNING/RESTING with _clock === null!
      await sst.test('teamScope_switch_pause_throw_plus_save_fail_never_recovers_running_without_clock', async s3 => {
        const envP = await startActive2Lane(s3)
        const sameAccount = envP.page._auth.account
        const sameClub = envP.page._auth.scope
        const origSave = envP.page._store.save.bind(envP.page._store)
        const origPauseSession = Engine.pauseSession
        envP.page._store.save = () => { throw new Error('disk_err') }
        Engine.pauseSession = () => { throw new Error('pause_boom') }
        try {
          envP.page._applyAuthorization({
            status: 'allowed', account: sameAccount, scope: sameClub, role: 'coach',
            teamScope: ['t-2'], teams: [{ id: 't-2', name: '二队' }]
          }, { skipAutoVerify: true })
          assert.equal(envP.page._session, null)
          assert.equal(envP.page._clock, null)
          assert.ok(envP.page._quarantinedTeamSession)
          assert.equal(envP.page._quarantinedTeamSession.pauseAnomalous, true)
          assert.equal(envP.page._quarantinedTeamSession.session.state.phase, 'PAUSED', 'quarantined session must converge to PAUSED even when Engine.pauseSession throws')
          assert.ok(envP.page._quarantinedTeamSession.session.state.frozenActiveMs >= 10000)

          // Even if the quarantined session somehow still carried phase === 'RUNNING' upon returning to original teamScope,
          // recovery MUST enforce state/clock invariant and NEVER leave phase === 'RUNNING' with _clock === null!
          envP.page._quarantinedTeamSession.session.state.phase = 'RUNNING'
          envP.page._store.save = origSave
          envP.page._applyAuthorization({
            status: 'allowed', account: sameAccount, scope: sameClub, role: 'coach',
            teamScope: ['t-1'], teams: [{ id: 't-1', name: '一队' }]
          }, { skipAutoVerify: true })
          assert.ok(envP.page._session)
          assert.equal(envP.page._session.state.phase, 'PAUSED', 'recovered session with null clock must be PAUSED, never zombie RUNNING')
          assert.equal(envP.page._clock, null)
          assert.ok(envP.page._activeMs >= 10000)
        } finally {
          Engine.pauseSession = origPauseSession
        }
        // Resuming after recovery cleanly restores RUNNING + live _clock!
        envP.page.onResume()
        assert.equal(envP.page._session.state.phase, 'RUNNING')
        assert.ok(envP.page._clock, 'resumed session must have a valid rebuilt clock')
        envP.page.onUnload()
      })

      // (viii) P1-03: mismatched or missing session.state.owner MUST be rejected at BOTH quarantine and recovery with full sensitive cleanup!
      await sst.test('teamScope_switch_and_recovery_reject_mismatched_or_missing_session_owner', async s3 => {
        // 1. Foreign session.state.owner at quarantine time -> NEVER quarantine under current owner!
        await s3.test('quarantine_rejects_foreign_owner', async s4 => {
          const envO1 = await startActive2Lane(s4)
          const sameAccount = envO1.page._auth.account
          const sameClub = envO1.page._auth.scope
          envO1.page._session.state.owner = { account: 'foreign-u', scope: 'foreign-club' }
          envO1.page._store.save = () => ({ ok: false, error: 'write_error' })
          envO1.page._applyAuthorization({
            status: 'allowed', account: sameAccount, scope: sameClub, role: 'coach',
            teamScope: ['t-2'], teams: [{ id: 't-2', name: '二队' }]
          }, { skipAutoVerify: true })
          assert.equal(envO1.page._session, null)
          assert.equal(envO1.page._quarantinedTeamSession, null, 'must never quarantine foreign-owned session under current owner')
          assert.equal(envO1.page._lastNetByRoundCache, null)
          assert.equal(envO1.page.data.a, null)
          assert.equal(envO1.page.data.laneStrip.q, null)
          assert.deepEqual(envO1.page.data.dock.lanePads, [])
          envO1.page.onUnload()
        })

        // 2. Missing session.state.owner at quarantine time -> NEVER quarantine!
        await s3.test('quarantine_rejects_missing_owner', async s4 => {
          const envO2 = await startActive2Lane(s4)
          const sameAccount = envO2.page._auth.account
          const sameClub = envO2.page._auth.scope
          envO2.page._session.state.owner = null
          envO2.page._store.save = () => ({ ok: false, error: 'write_error' })
          envO2.page._applyAuthorization({
            status: 'allowed', account: sameAccount, scope: sameClub, role: 'coach',
            teamScope: ['t-2'], teams: [{ id: 't-2', name: '二队' }]
          }, { skipAutoVerify: true })
          assert.equal(envO2.page._session, null)
          assert.equal(envO2.page._quarantinedTeamSession, null, 'must never quarantine ownerless session')
          assert.equal(envO2.page._lastNetByRoundCache, null)
          assert.equal(envO2.page.data.a, null)
          assert.equal(envO2.page.data.laneStrip.q, null)
          assert.deepEqual(envO2.page.data.dock.lanePads, [])
          envO2.page.onUnload()
        })

        // 3. Tampered quarantined.session.state.owner at recovery time -> reject recovery, clear quarantine & sensitive state!
        await s3.test('recovery_rejects_tampered_session_owner', async s4 => {
          const envO3 = await startActive2Lane(s4)
          const sameAccount = envO3.page._auth.account
          const sameClub = envO3.page._auth.scope
          envO3.page._store.save = () => ({ ok: false, error: 'write_error' })
          envO3.page._applyAuthorization({
            status: 'allowed', account: sameAccount, scope: sameClub, role: 'coach',
            teamScope: ['t-2'], teams: [{ id: 't-2', name: '二队' }]
          }, { skipAutoVerify: true })
          assert.ok(envO3.page._quarantinedTeamSession)
          envO3.page._quarantinedTeamSession.session.state.owner = { account: 'foreign-u', scope: 'foreign-club' }

          envO3.page._applyAuthorization({
            status: 'allowed', account: sameAccount, scope: sameClub, role: 'coach',
            teamScope: ['t-1'], teams: [{ id: 't-1', name: '一队' }]
          }, { skipAutoVerify: true })
          assert.equal(envO3.page._session, null, 'recovery must reject quarantined session with mismatched state.owner')
          assert.equal(envO3.page._quarantinedTeamSession, null, 'tampered quarantined session must be immediately wiped')
          assert.equal(envO3.page._lastNetByRoundCache, null)
          assert.equal(envO3.page.data.a, null)
          assert.equal(envO3.page.data.laneStrip.q, null)
          assert.deepEqual(envO3.page.data.dock.lanePads, [])
          envO3.page.onUnload()
        })
      })
    })

    // 3c. _onSessionFinished + archive return to setup (onReturnToSetup)
    await st.test('finish_and_return_to_setup', async sst => {
      const env3 = await startActive2Lane(sst)
      env3.page.onPause()
      env3.page.onRequestFinish()
      env3.page.onConfirmFinish()
      assert.equal(env3.page.data.phase, 'FINISHED')
      assert.equal(env3.page._lastNetByRoundCache, null)
      assert.equal(env3.page.data.a, null)
      assert.equal(env3.page.data.laneStrip.q, null)
      env3.page.onReturnToSetup()
      assert.equal(env3.page.data.phase, 'IDLE')
      assert.equal(env3.page._lastNetByRoundCache, null)
      assert.equal(env3.page.data.a, null)
      assert.equal(env3.page.data.laneStrip.q, null)
      env3.page.onUnload()
    })

    // 3d. Direct onHide & direct onUnload without pre-clear
    await st.test('direct_hide', async sst => {
      const env4 = await startActive2Lane(sst)
      env4.page.onHide()
      assert.equal(env4.page._lastNetByRoundCache, null)
      assert.equal(env4.page.data.a, null)
      assert.equal(env4.page.data.laneStrip.q, null)
      env4.page.onUnload()
    })

    await st.test('direct_unload', async sst => {
      const env5 = await startActive2Lane(sst)
      env5.page.onUnload()
      assert.equal(env5.page._lastNetByRoundCache, null)
      assert.equal(env5.page.data.a, null)
      assert.equal(env5.page.data.laneStrip.q, null)
    })
  })

  // 4. Frozen SHA-256 verification (drill.wxml L1-545, L1-564; drill.wxss L1-718) + safe 12-color palette & cascade guards.
  await t.test('frozen_sha256_safe_12color_palette_cascade_priority_and_dense_header_width', () => {
    const wxml = fs.readFileSync(path.join(__dirname, '../../miniprogram/training-assistant/pages/drill/drill.wxml'), 'utf8')
    const wxss = fs.readFileSync(path.join(__dirname, '../../miniprogram/training-assistant/pages/drill/drill.wxss'), 'utf8')

    const wxmlLines = wxml.split(/\r?\n/)
    const wxssLines = wxss.split(/\r?\n/)
    assert.equal(
      crypto.createHash('sha256').update(wxmlLines.slice(0, 545).join('\n')).digest('hex'),
      '3d879240c185510c9e6637027e75e8cfd99c01eea5c63a337c98d166d8bea735',
      'drill.wxml L1-545 must remain byte-for-byte frozen'
    )
    assert.equal(
      crypto.createHash('sha256').update(wxmlLines.slice(0, 564).join('\n')).digest('hex'),
      'b98ba1d022ee54d53a0ccb3cd586cc54560bf3e7348ade69656ad37d62766f6d',
      'drill.wxml L1-564 must remain byte-for-byte frozen'
    )
    assert.equal(
      crypto.createHash('sha256').update(wxssLines.slice(0, 718).join('\n')).digest('hex'),
      'ffab894b3f65535c2c937b037e858dda2586dfecfddcda290362dd63d12f59b5',
      'drill.wxss L1-718 must remain byte-for-byte frozen'
    )

    // All 12 safe lane palette colors present; zero UX-2 forbidden 7 colors anywhere (including comments).
    const safe12 = [
      '#174b82', '#eaf2ff', '#bdd3f2',
      '#5b3a93', '#f3eeff', '#d6c8f0',
      '#14566b', '#e8f4f6', '#b8d9e1',
      '#334155', '#f1f5f9', '#cbd5e1'
    ]
    const lowerWxss = wxss.toLowerCase()
    for (const hex of safe12) {
      assert.ok(lowerWxss.includes(hex), `drill.wxss missing approved lane palette color ${hex}`)
    }
    for (const oldHex of [/#0e7490/i, /#0c4a6e/i, /#edf7fb/i, /#e1f4fb/i, /#ecfeff/i, /#22d3ee/i, /#0f766e/i]) {
      assert.doesNotMatch(wxss, oldHex)
      assert.doesNotMatch(wxml, oldHex)
    }

    // Semantic priority cascade: chasing, target, and overdue rules must follow lane-tone rules and keep equal specificity.
    const toneEnd = Math.max(
      wxss.indexOf('.drill-page .drill-lane-tone-4'),
      wxss.indexOf('.drill-mini-lane-active.drill-lane-tone-4')
    )
    assert.ok(toneEnd > 0)
    assert.ok(wxss.indexOf('.drill-page .drill-mini-lane-chasing') > toneEnd)
    assert.ok(wxss.indexOf('.drill-page .drill-mini-lane-target') > toneEnd)
    assert.ok(wxss.indexOf('.drill-page .drill-mini-lane-overdue') > toneEnd)
    assert.equal(wxss.includes('.drill-page .drill-mini-lane-active.drill-lane-tone-'), false, 'active lane tone must not exceed (0,2,0) specificity')

    // 4-lane dense header width check for top ETA/plan hints (<= 140rpx).
    const estimateRpx = str => [...str].reduce((w, ch) => w + (/[\u4e00-\u9fff]/.test(ch) ? 18 : 10), 0)
    for (const hint of ['预计5s', '预计59s', '计划60s', '计划3600s']) {
      const widthRpx = 34 + 4 + estimateRpx(hint) + 8
      assert.ok(widthRpx <= 140, `dense 4-lane header "${hint}" width ${widthRpx}rpx exceeds 140rpx`)
    }
  })
})

test('v2.0.19 final audit fixes: P1 stale leave modal after team-3/authRound change, P2-01 pause ok without phase exit, P2-02 owner mismatch skips leave modal', async t => {
  const startActive2Lane = async (subT, extraWxOpts = {}) => {
    const env = mountDrill(subT, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'], ...extraWxOpts })
    env.page.onShow()
    await flush()
    env.page.onChangeSwimmerCount({ currentTarget: { dataset: { delta: -2 } } })
    env.page.onSetStagger({ currentTarget: { dataset: { value: 0 } } })
    env.page.onAddLane()
    env.page.onSetPeriod({ currentTarget: { dataset: { value: 30000 } } })
    env.page.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
    env.page.onStartDrill()
    env.advance(10000)
    env.page.onLanePadTouchStart(makeLaneTouchEvent(1, [{ identifier: 1, clientX: 50, clientY: 600 }]))
    env.page.onLanePadTouchEnd(makeLaneTouchEvent(1, [{ identifier: 1, clientX: 50, clientY: 600 }], []))
    return env
  }

  // P1: confirming a stale leave modal after switching to Team 3 or bumping _authRound / _ownerTeamScope
  // while keeping snapQuarantined and _epoch unchanged MUST be ignored cleanly.
  await t.test('P1_stale_leave_modal_ignored_after_team3_switch_authRound_bump_or_scope_change', async st => {
    const env = await startActive2Lane(st)
    const sameAccount = env.page._auth.account
    const sameClub = env.page._auth.scope
    env.page._store.save = () => ({ ok: false, error: 'write_error' })

    // Team 1 -> Team 2 with save failure -> quarantine Team 1 session.
    env.page._applyAuthorization({
      status: 'allowed', account: sameAccount, scope: sameClub, role: 'coach',
      teamScope: ['t-2'], teams: [{ id: 't-2', name: '二队' }]
    }, { skipAutoVerify: true })
    const snapQ = env.page._quarantinedTeamSession
    assert.ok(snapQ, 'Team 1 unsaved session must be quarantined after switching to Team 2')

    const pendingModals = []
    env.wx.showModal = opts => { pendingModals.push(opts) }
    let allowedCount = 0

    // 1) Open leave confirmation modal on Team 2, then switch to Team 3 while modal is still pending.
    const epochBefore = env.page._epoch
    const roundBefore = env.page._authRound
    assert.equal(env.page._guardActiveLeave('back', () => { allowedCount++ }), false)
    assert.equal(pendingModals.length, 1)
    assert.equal(pendingModals[0].showCancel, true)
    assert.equal(env.page._leaveModalOpen, true)

    env.page._applyAuthorization({
      status: 'allowed', account: sameAccount, scope: sameClub, role: 'coach',
      teamScope: ['t-3'], teams: [{ id: 't-3', name: '三队' }]
    }, { skipAutoVerify: true })
    // Verify snapQuarantined ref and page epoch stayed identical; Team 3 scope & authRound advanced.
    assert.equal(env.page._epoch, epochBefore)
    assert.equal(env.page._quarantinedTeamSession, snapQ)
    assert.deepEqual(env.page._ownerTeamScope, ['t-3'])
    assert.equal(env.page._authRound, roundBefore + 1)
    env.page._notice = 'team3-state-intact'

    // Confirming the stale Team 2 modal MUST NOT clear quarantine, MUST NOT alter Team 3 state, MUST NOT allow exit.
    pendingModals[0].success({ confirm: true })
    assert.equal(allowedCount, 0, 'stale modal after switching to Team 3 must not trigger exit')
    assert.equal(env.page._quarantinedTeamSession, snapQ, 'stale modal must not clear quarantined snapshot')
    assert.equal(env.page._leaveModalOpen, false, 'stale modal callback must release modal lock')
    assert.deepEqual(env.page._ownerTeamScope, ['t-3'], 'Team 3 scope must remain unaffected')
    assert.equal(env.page._notice, 'team3-state-intact', 'Team 3 page state must remain unaffected')
    assert.equal(env.page._saveFailureKind, 'snapshot_failed')
    assert.ok(env.page._sessionStorageError.length > 0)

    // 2) Keep _epoch, snapQuarantined, and _ownerTeamScope=['t-3'] identical; ONLY bump _authRound via re-auth.
    const epoch2 = env.page._epoch
    const round2 = env.page._authRound
    assert.equal(env.page._guardActiveLeave('back', () => { allowedCount++ }), false)
    assert.equal(pendingModals.length, 2)
    env.page._applyAuthorization({
      status: 'allowed', account: sameAccount, scope: sameClub, role: 'coach',
      teamScope: ['t-3'], teams: [{ id: 't-3', name: '三队' }]
    }, { skipAutoVerify: true })
    assert.equal(env.page._epoch, epoch2)
    assert.equal(env.page._quarantinedTeamSession, snapQ)
    assert.deepEqual(env.page._ownerTeamScope, ['t-3'])
    assert.equal(env.page._authRound, round2 + 1)

    pendingModals[1].success({ confirm: true })
    assert.equal(allowedCount, 0, 'stale modal after _authRound bump must not trigger exit')
    assert.equal(env.page._quarantinedTeamSession, snapQ, 'stale modal after _authRound bump must not clear quarantine')
    assert.equal(env.page._leaveModalOpen, false)

    // 3) Keep _epoch, _authRound, and snapQuarantined identical; ONLY mutate _ownerTeamScope -> still rejected!
    assert.equal(env.page._guardActiveLeave('back', () => { allowedCount++ }), false)
    assert.equal(pendingModals.length, 3)
    env.page._ownerTeamScope = ['t-4']
    pendingModals[2].success({ confirm: true })
    assert.equal(allowedCount, 0, 'stale modal after _ownerTeamScope mutation must not trigger exit')
    assert.equal(env.page._quarantinedTeamSession, snapQ)
    assert.equal(env.page._leaveModalOpen, false)

    // 4) Fresh modal on unchanged Team 4 context confirms and exits normally.
    assert.equal(env.page._guardActiveLeave('back', () => { allowedCount++ }), false)
    assert.equal(pendingModals.length, 4)
    pendingModals[3].success({ confirm: true })
    assert.equal(allowedCount, 1)
    assert.equal(env.page._quarantinedTeamSession, null)
    env.page.onUnload()
  })

  // P2-01: Engine.pauseSession returns { ok: true } while leaving session.state.phase === 'RUNNING'
  // -> both quarantine and return-to-original-team recovery MUST force PAUSED (never RUNNING && _clock === null).
  await t.test('P2_01_pause_returns_ok_without_changing_phase_forces_paused_on_quarantine_and_recovery', async st => {
    const env = await startActive2Lane(st)
    const sameAccount = env.page._auth.account
    const sameClub = env.page._auth.scope
    const origSave = env.page._store.save.bind(env.page._store)
    const origPauseSession = Engine.pauseSession

    env.page._store.save = () => ({ ok: false, error: 'write_error' })
    Engine.pauseSession = () => ({ ok: true })
    try {
      assert.equal(env.page._session.state.phase, 'RUNNING')
      env.page._applyAuthorization({
        status: 'allowed', account: sameAccount, scope: sameClub, role: 'coach',
        teamScope: ['t-2'], teams: [{ id: 't-2', name: '二队' }]
      }, { skipAutoVerify: true })

      assert.equal(env.page._session, null)
      assert.equal(env.page._clock, null)
      assert.ok(env.page._quarantinedTeamSession)
      assert.equal(env.page._quarantinedTeamSession.pauseAnomalous, true)
      assert.equal(
        env.page._quarantinedTeamSession.session.state.phase,
        'PAUSED',
        'quarantined session must be forced to PAUSED when pause() returns ok without leaving RUNNING'
      )
      assert.equal(env.page._quarantinedTeamSession.session.state.phaseBeforePause, 'RUNNING')
      assert.ok(env.page._quarantinedTeamSession.session.state.frozenActiveMs >= 10000)

      // Even if quarantined session enters recovery still in RUNNING while pause() still lies { ok: true },
      // returning to original teamScope MUST force PAUSED with zero timers and never RUNNING && _clock === null!
      env.page._quarantinedTeamSession.session.state.phase = 'RUNNING'
      env.page._store.save = origSave
      env.page._applyAuthorization({
        status: 'allowed', account: sameAccount, scope: sameClub, role: 'coach',
        teamScope: ['t-1'], teams: [{ id: 't-1', name: '一队' }]
      }, { skipAutoVerify: true })

      assert.equal(env.page._quarantinedTeamSession, null)
      assert.ok(env.page._session)
      assert.equal(env.page._clock, null)
      assert.equal(env.page._tickTimer, null, 'recovery must not spawn timers')
      assert.equal(
        env.page._session.state.phase,
        'PAUSED',
        'recovered session must be PAUSED and never RUNNING with _clock === null'
      )
      assert.equal(env.page._session.state.phase === 'RUNNING' && env.page._clock === null, false)
      assert.ok(env.page._session.state.frozenActiveMs >= 10000)
      assert.ok(env.page._activeMs >= 10000)

      // Also cover RESTING when pause() lies { ok: false, finished: true } without mutating phase.
      Engine.pauseSession = () => ({ ok: false, finished: true })
      env.page._session.state.phase = 'RESTING'
      assert.equal(env.page._forcePauseActiveSessionState(env.page._session, 12000, 'auth-unknown'), true)
      assert.equal(env.page._session.state.phase, 'PAUSED')
      assert.equal(env.page._session.state.phaseBeforePause, 'RESTING')
      assert.equal(env.page._session.state.frozenActiveMs, 12000)
    } finally {
      Engine.pauseSession = origPauseSession
    }

    // Restoring real pauseSession & calling onResume cleanly re-enters active state with a live clock.
    env.page.onResume()
    assert.ok(Engine.isActivePhase(env.page._session.state.phase))
    assert.ok(env.page._clock)
    env.page.onUnload()
  })

  // P2-02: mismatched session.state.owner inside _quarantinedTeamSession during _guardActiveLeave retry
  // MUST clear quarantine, error flags, and sensitive runtime state, skip showModal (0 calls), and allow exit.
  await t.test('P2_02_quarantined_owner_mismatch_clears_errors_and_sensitive_state_skips_modal_and_allows_exit', async st => {
    const roster = [{ _id: 'sw-p202', name: '绝密失配员', teamId: 't-1', status: 'active' }]
    const env = await startActive2Lane(st, { roster })
    const sameAccount = env.page._auth.account
    const sameClub = env.page._auth.scope
    env.page._store.save = () => ({ ok: false, error: 'write_error' })

    env.page._applyAuthorization({
      status: 'allowed', account: sameAccount, scope: sameClub, role: 'coach',
      teamScope: ['t-2'], teams: [{ id: 't-2', name: '二队' }]
    }, { skipAutoVerify: true })
    assert.ok(env.page._quarantinedTeamSession)
    assert.ok(env.page._sessionStorageError.length > 0)
    assert.equal(env.page._saveFailureKind, 'snapshot_failed')
    assert.equal(env.page.data.unsavedBanner, true)

    // Seed sensitive runtime & view state before tampering quarantined session.state.owner.
    env.page._verifiedAthletes.set('sw-p202', { teamId: 't-2', name: '敏感残留姓名', authRound: env.page._authRound })
    env.page._rosterRows = [{ id: 'sw-p202', name: '敏感残留姓名' }]
    env.page.setData({ rosterOpen: true, rosterRows: [{ id: 'sw-p202', name: '敏感残留姓名' }] })
    env.page._quarantinedTeamSession.session.state.owner = { account: 'foreign-coach', scope: 'foreign-club' }

    let showModalCalls = 0
    env.wx.showModal = () => { showModalCalls++ }
    let allowedCount = 0
    const allowed = env.page._guardActiveLeave('back', () => { allowedCount++ })

    assert.equal(allowed, true, 'leave guard must immediately allow exit after invalidating mismatched quarantine')
    assert.equal(allowedCount, 1, 'onAllowed callback must be invoked once')
    assert.equal(showModalCalls, 0, 'must NOT open abandon confirmation modal for invalidated quarantine')
    assert.equal(env.page._quarantinedTeamSession, null)
    assert.equal(env.page._sessionStorageError, '')
    assert.equal(env.page._saveFailureKind, '')
    assert.equal(env.page.data.storageError, '')
    assert.equal(env.page.data.unsavedBanner, false)
    assert.equal(env.page._verifiedAthletes.size, 0)
    assert.deepEqual(env.page._rosterRows, [])
    assert.equal(env.page.data.rosterOpen, false)
    assert.deepEqual(env.page.data.rosterRows, [])
    assert.equal(env.page._lastNetByRoundCache, null)
    assert.equal(env.page.data.a, null)
    assert.equal(env.page.data.laneStrip.q, null)
    assert.deepEqual(env.page.data.dock.lanePads, [])
    assert.equal(JSON.stringify(env.page.data).includes('敏感残留姓名'), false)
    assert.equal(JSON.stringify(env.page.data).includes('绝密失配员'), false)
    env.page.onUnload()
  })
})

test('v2.2.6: drill 页面级 _onHostActivate / _resolveTargetHostPreview 边界守卫与隐藏/卸载零多余 setData', async t => {
  const env = mountDrill(t, { mode: 'send-off' }, { role: 'coach', teamIds: ['t-1'] })
  env.page.onShow()
  await flush()

  // 1. Standalone page (not host-bound): _onHostActivate returns false and emits 0 setData.
  const patchesBeforeStandaloneHook = env.page._patches.length
  assert.equal(env.page._onHostActivate(), false)
  assert.equal(env.page._patches.length, patchesBeforeStandaloneHook)
  assert.equal(env.page._resolveTargetHostPreview('allowed', { exitHostPreview: true }), false)

  // 2. Embedded-like bound guards: checking / hidden / unloading / detached all return false with 0 setData.
  env.page._hostBound = true
  env.page._hostGen = 1
  env.page._hostActivated = true
  env.page.data.hostPreview = true
  env.page.data.access = 'checking'
  const patchesBeforeGuards = env.page._patches.length
  assert.equal(env.page._onHostActivate(), false, 'checking access must not activate')
  assert.equal(env.page._patches.length, patchesBeforeGuards)

  env.page.data.access = 'allowed'
  env.page._visible = false
  assert.equal(env.page._onHostActivate(), false, 'hidden page must not emit setData on _onHostActivate')
  assert.equal(env.page._patches.length, patchesBeforeGuards)

  env.page._visible = true
  env.page._hostDetached = true
  assert.equal(env.page._onHostActivate(), false, 'detached page must not emit setData on _onHostActivate')
  assert.equal(env.page._patches.length, patchesBeforeGuards)
  env.page._hostDetached = false

  // 3. Valid embedded state with hostPreview=true: _onHostActivate atomically publishes real non-default config + hostPreview=false.
  env.page.onOpenDistanceModal()
  env.page.onDistanceInput({ detail: { value: '400' } })
  env.page.onConfirmDistanceModal()
  env.page.onSetPeriod({ currentTarget: { dataset: { value: 60000 } } })
  env.page.data.hostPreview = true
  env.page._hostActivated = false
  env.page._publish(true, { exitHostPreview: true })
  assert.equal(env.page.data.idleConfig.activeSet.distanceMeters, 50, 'pre-activation must stay anonymized')
  assert.equal(env.page.data.v2PeriodCompactText, '1:30')

  env.page._hostActivated = true
  const beforeAtomic = env.page._patches.length
  assert.equal(env.page._onHostActivate(), true)
  assert.equal(env.page._patches.length, beforeAtomic + 1)
  assert.equal(env.page._patches.at(-1).hostPreview, false)
  assert.equal(env.page.data.hostPreview, false)
  assert.equal(env.page.data.idleConfig.activeSet.distanceMeters, 400)
  assert.equal(env.page.data.idleConfig.activeSet.periodMs, 60000)
  assert.equal(env.page.data.v2PeriodCompactText, '1:00')

  // Repeated _onHostActivate when already hostPreview=false returns true with 0 extra setData.
  const beforeRepeat = env.page._patches.length
  assert.equal(env.page._onHostActivate(), true)
  assert.equal(env.page._patches.length, beforeRepeat)

  // P2-02: reject an obsolete mount before building either display cache.
  const lastVm = env.page._lastVm
  const lastDisplay = env.page._v2DisplayCache
  env.page._hostCheckGen = () => false
  env.page._publish(true)
  assert.equal(env.page._patches.length, beforeRepeat)
  assert.equal(env.page._lastVm, lastVm)
  assert.equal(env.page._v2DisplayCache, lastDisplay)
  env.page._hostCheckGen = () => true

  // 4. After onUnload, _publish and _onHostActivate emit strictly 0 extra setData.
  env.page.onUnload()
  const patchesAfterUnload = env.page._patches.length
  assert.equal(env.page._onHostActivate(), false)
  env.page._publish(true, { exitHostPreview: true })
  assert.equal(env.page._patches.length, patchesAfterUnload, 'unloaded page must emit 0 extra setData')
  assert.equal(env.page._lastVm, null)
  assert.equal(env.page._v2DisplayCache, null)
})
