const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const modeHandoff = require('../../miniprogram/training-assistant/adapters/mode-handoff')
const {
  issueModeHandoff,
  consumeModeHandoff,
  cancelModeHandoff,
  clearModeHandoff,
  setAssistantAuthSession,
  consumeModeHandoffWithSession,
  claimAssistantAuthSession,
  getAssistantAuthSession,
  AUTH_SESSION_TTL_MS
} = modeHandoff
const {
  isEmbeddedDrill,
  buildDrillComponentSpec
} = require('../../miniprogram/training-assistant/adapters/mode-controller')
const timerPage = require('../../miniprogram/training-assistant/pages/session/test-timer')
const drillPageDef = require('../../miniprogram/training-assistant/pages/drill/drill')

const ROOT = path.join(__dirname, '../../miniprogram/training-assistant')
const WALL = Date.UTC(2026, 11, 27, 9, 0, 0)
const OWNER_A = { account: 'coach-A', scope: 'club-A' }
const OWNER_B = { account: 'coach-B', scope: 'club-B' }

const flush = () => new Promise(resolve => setImmediate(resolve))
async function flushAll(rounds = 8) {
  for (let i = 0; i < rounds; i++) await flush()
}

function snapshotDescriptor(target, prop) {
  return { target, prop, desc: Object.getOwnPropertyDescriptor(target, prop) }
}

function restoreDescriptor(snap) {
  if (snap.desc) Object.defineProperty(snap.target, snap.prop, snap.desc)
  else delete snap.target[snap.prop]
}

function applyPatch(data, patch) {
  for (const [k, v] of Object.entries(patch)) {
    const parts = k.replace(/\[(\d+)\]/g, '.$1').split('.')
    let cur = data
    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i]
      if (cur[seg] === undefined || cur[seg] === null || typeof cur[seg] !== 'object') {
        cur[seg] = /^\d+$/.test(parts[i + 1]) ? [] : {}
      }
      cur = cur[seg]
    }
    cur[parts[parts.length - 1]] = v
  }
}

function serializeStorageValue(value, seen = new WeakSet()) {
  if (value === null || value === undefined || typeof value !== 'object') return String(value)
  if (seen.has(value)) return '[Circular]'
  seen.add(value)
  if (Array.isArray(value)) {
    return '[' + value.map(item => serializeStorageValue(item, seen)).join(',') + ']'
  }
  return '{' + Object.keys(value).map(k => JSON.stringify(k) + ':' + serializeStorageValue(value[k], seen)).join(',') + '}'
}

function storageValueContains(value, needle) {
  try {
    const json = JSON.stringify(value)
    if (typeof json === 'string' && json.includes(needle)) return true
  } catch (err) { /* Fall back to cycle-safe recursive serialization. */ }
  return serializeStorageValue(value).includes(needle)
}

function createHostWx({
  owner = OWNER_A,
  role = 'coach',
  currentMode = 'club',
  clubStatus = 'active',
  teamIds = ['t-1', 't-2'],
  roster = []
} = {}) {
  const memory = new Map()
  const routes = []
  const toasts = []
  const awakeLog = []
  const listenerLog = { on: [], off: [] }
  const audioLog = { innerCreated: 0, innerDestroyed: 0, webCreated: 0, webClosed: 0 }
  const calls = []
  const state = { owner, role, currentMode, clubStatus, teamIds, roster }

  const wx = {
    memory, routes, toasts, awakeLog, listenerLog, audioLog, calls, state,
    env: { USER_DATA_PATH: 'wxfile://usr' },
    getWindowInfo: () => ({ windowWidth: 375, windowHeight: 667, statusBarHeight: 20 }),
    getMenuButtonBoundingClientRect: () => ({ top: 24, height: 32, bottom: 56, left: 280 }),
    setKeepScreenOn({ keepScreenOn }) { awakeLog.push(keepScreenOn) },
    vibrateShort() {},
    showToast({ title }) { toasts.push(title) },
    showModal(opts) { opts?.success?.({ confirm: false }) },
    navigateTo(opts) { routes.push({ api: 'navigateTo', url: opts?.url }); opts?.success?.(); opts?.complete?.() },
    redirectTo(opts) { routes.push({ api: 'redirectTo', url: opts?.url }); opts?.success?.(); opts?.complete?.() },
    reLaunch(opts) { routes.push({ api: 'reLaunch', url: opts?.url }); opts?.success?.(); opts?.complete?.() },
    switchTab(opts) { routes.push({ api: 'switchTab', url: opts?.url }); opts?.success?.(); opts?.complete?.() },
    navigateBack(opts) { routes.push({ api: 'navigateBack', delta: opts?.delta }); opts?.success?.(); opts?.complete?.() },
    setClipboardData({ data, success }) { wx.clipboard = data; success?.() },
    shareFileMessage({ fileName, success }) { wx.sharedFileName = fileName; success?.() },
    onNetworkStatusChange(fn) { listenerLog.on.push(['network', fn]) },
    offNetworkStatusChange(fn) { listenerLog.off.push(['network', fn]) },
    onAudioInterruptionBegin(fn) { listenerLog.on.push(['audioBegin', fn]) },
    offAudioInterruptionBegin(fn) { listenerLog.off.push(['audioBegin', fn]) },
    onAudioInterruptionEnd(fn) { listenerLog.on.push(['audioEnd', fn]) },
    offAudioInterruptionEnd(fn) { listenerLog.off.push(['audioEnd', fn]) },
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
      audioLog.innerCreated++
      return {
        onPlay() {}, onEnded() {}, onError() {}, offPlay() {}, offEnded() {}, offError() {},
        play() {}, stop() {},
        destroy() { audioLog.innerDestroyed++ }
      }
    },
    createWebAudioContext() {
      audioLog.webCreated++
      return {
        state: 'running',
        destination: {},
        decodeAudioData(_d, ok) { ok({ sampleRate: 16000, getChannelData: () => new Float32Array(57912).fill(0.1) }) },
        createBuffer(_c, len, rate) { return { length: len, sampleRate: rate, getChannelData: () => new Float32Array(len) } },
        createBufferSource() { return { connect() {}, disconnect() {}, start() {}, stop() {} } },
        close() { audioLog.webClosed++ }
      }
    },
    cloud: {
      callFunction({ name, data, success }) {
        calls.push({ name, data })
        const ctx = {
          currentClubId: state.owner.scope,
          role: state.role,
          status: 'active',
          teamIds: state.teamIds
        }
        const teams = state.teamIds.map(id => ({
          _id: id,
          clubId: state.owner.scope,
          teamName: '队伍 ' + id,
          status: 'active'
        }))
        let result
        if (name === 'getUserContext') {
          result = {
            ok: true,
            currentMode: state.currentMode,
            user: { _id: state.owner.account, currentClubId: state.owner.scope, status: 'active' },
            club: { _id: state.owner.scope, status: state.clubStatus },
            member: { clubId: state.owner.scope, status: 'active', role: state.role, teamIds: state.teamIds },
            context: ctx
          }
        } else if (name === 'listTeams') {
          result = { ok: true, teams }
        } else if (name === 'listSwimmers') {
          result = {
            ok: true,
            swimmers: state.roster.filter(r => r.teamId === data.teamId).map(r => ({ ...r, clubId: state.owner.scope })),
            hasMore: false,
            nextCursor: '',
            context: { ...ctx, currentTeamId: data.teamId }
          }
        } else if (name === 'getSwimmerDetail') {
          const found = state.roster.find(r => r._id === data.swimmerId)
          result = found
            ? { ok: true, swimmer: { ...found, clubId: state.owner.scope }, team: teams.find(t => t._id === found.teamId), context: ctx }
            : { ok: false, error: { code: 'NOT_FOUND' } }
        } else {
          throw new Error('Unexpected cloud call: ' + name)
        }
        Promise.resolve({ result }).then(success)
      }
    }
  }
  return wx
}

function createDrillInstance(spec, props = {}, dispatch = () => {}) {
  const inst = {
    ...spec.methods,
    // Deliberately share the template's nested references until the real lifetimes run.
    data: { ...spec.data, embedded: false, hostGen: 0, ...props },
    _patches: [],
    _events: [],
    setData(patch) {
      this._patches.push(patch)
      applyPatch(this.data, patch)
    },
    triggerEvent(name, detail) {
      this._events.push({ name, detail })
      return dispatch(name, { detail })
    }
  }
  spec.lifetimes.created.call(inst)
  spec.lifetimes.attached.call(inst)
  return inst
}

function mountHost(t, { wxOpts = {}, autoReady = true, singlePage = false, useProxyTop = false } = {}) {
  clearModeHandoff()
  const wxSnap = snapshotDescriptor(global, 'wx')
  const perfSnap = snapshotDescriptor(globalThis, 'performance')
  const pagesSnap = snapshotDescriptor(global, 'getCurrentPages')

  const wx = createHostWx(wxOpts)
  let nowMono = 0
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: WALL })
  Object.defineProperty(globalThis, 'performance', { configurable: true, value: { timeOrigin: WALL, now: () => nowMono } })
  global.wx = wx

  const compSpec = buildDrillComponentSpec(drillPageDef)
  const hostSetDataCalls = []
  const allChildren = []
  let activeChild = null
  let hostPage = null
  let topProxy = null
  let pageStack = []
  let renderedMode = 'session'
  const shellRoute = { route: 'pages/index/index' }

  function createDrillChild() {
    const inst = createDrillInstance(compSpec, { embedded: true, hostGen: hostPage.data.hostMountGen }, (name, event) => {
      if (name === 'hostready') return hostPage.onHostDrillReady(event)
      if (name === 'hostswitch') return hostPage.onHostSwitchToSession(event)
      if (name === 'hostback') return hostPage.onHostChildBack(event)
    })
    allChildren.push(inst)
    return inst
  }

  hostPage = {
    ...timerPage,
    route: 'training-assistant/pages/session/session',
    data: structuredClone(timerPage.data),
    selectComponent(selector) {
      if (selector === '#drillHost' && this.data.activeMode === 'drill') return activeChild
      return null
    },
    setData(patch) {
      hostSetDataCalls.push(structuredClone(patch))
      const prevMode = renderedMode
      applyPatch(this.data, patch)
      const nextMode = Object.prototype.hasOwnProperty.call(patch, 'activeMode') ? patch.activeMode : renderedMode
      renderedMode = nextMode
      if (prevMode !== 'drill' && nextMode === 'drill') {
        activeChild = createDrillChild()
        if (autoReady) compSpec.lifetimes.ready.call(activeChild)
      } else if (prevMode === 'drill' && nextMode !== 'drill') {
        const departing = activeChild
        activeChild = null
        if (departing) compSpec.lifetimes.detached.call(departing)
      }
    }
  }

  topProxy = useProxyTop ? { route: hostPage.route, __proxy: true } : hostPage
  pageStack = singlePage ? [topProxy] : [shellRoute, topProxy]
  global.getCurrentPages = () => pageStack

  t.after(() => {
    try {
      hostPage.onUnload()
    } finally {
      clearModeHandoff()
      restoreDescriptor(pagesSnap)
      restoreDescriptor(perfSnap)
      restoreDescriptor(wxSnap)
      t.mock.timers.reset()
    }
  })

  hostPage.onLoad()
  hostPage.onShow()

  return {
    wx,
    hostPage,
    topProxy,
    hostSetDataCalls,
    allChildren,
    getChild: () => activeChild,
    getStack: () => pageStack,
    fireReady: (target = activeChild) => {
      if (target) compSpec.lifetimes.ready.call(target)
    },
    detach: (target = activeChild) => compSpec.lifetimes.detached.call(target),
    advance(ms) {
      nowMono += ms
      t.mock.timers.tick(ms)
    }
  }
}

function loadIsolatedModule(relPath, mocks = {}) {
  const fullPath = require.resolve(path.join(ROOT, relPath))
  const snaps = [snapshotDescriptor(require.cache, fullPath)]
  for (const mPath of Object.keys(mocks)) {
    const resolved = require.resolve(path.join(ROOT, mPath))
    snaps.push(snapshotDescriptor(require.cache, resolved))
    require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports: mocks[mPath] }
  }
  const pageSnap = snapshotDescriptor(global, 'Page')
  const compSnap = snapshotDescriptor(global, 'Component')
  try {
    delete require.cache[fullPath]
    return require(fullPath)
  } finally {
    restoreDescriptor(pageSnap)
    restoreDescriptor(compSnap)
    while (snaps.length) restoreDescriptor(snaps.pop())
  }
}

test('P0-01 / P0-02 / P0-09: dual-mode registration, zero duplicate Page(), zero drill require in host, wx:if isolation', () => {
  // 1. Both Component & Page present -> Component called once, Page called 0 times.
  const drillPath = require.resolve(path.join(ROOT, 'pages/drill/drill'))
  const drillSnap = snapshotDescriptor(require.cache, drillPath)
  const pageSnap = snapshotDescriptor(global, 'Page')
  const compSnap = snapshotDescriptor(global, 'Component')
  try {
    let compCalls = 0
    let pageCalls = 0
    let capturedSpec = null
    global.Component = spec => { compCalls++; capturedSpec = spec }
    global.Page = () => { pageCalls++ }
    delete require.cache[drillPath]
    const exported = require(drillPath)
    assert.equal(compCalls, 1)
    assert.equal(pageCalls, 0)
    assert.ok(capturedSpec.properties && capturedSpec.properties.embedded)
    assert.equal(capturedSpec.properties.embedded.type, Boolean)
    assert.equal(capturedSpec.properties.embedded.value, false)
    assert.deepEqual(capturedSpec.properties.hostGen, { type: Number, value: 0 })
    capturedSpec.data.phase = 'MUTATED'
    assert.equal(exported.data.phase, 'IDLE', 'component data must be deep-cloned')
    assert.equal(typeof exported.onLoad, 'function')

    // 2. Page-only runtime -> Page called once.
    delete global.Component
    pageCalls = 0
    let registeredDrillPage = null
    global.Page = def => { pageCalls++; registeredDrillPage = def }
    delete require.cache[drillPath]
    const exportedPageOnly = require(drillPath)
    assert.equal(pageCalls, 1)
    assert.equal(registeredDrillPage, exportedPageOnly)
  } finally {
    restoreDescriptor(compSnap)
    restoreDescriptor(pageSnap)
    restoreDescriptor(drillSnap)
  }

  // 3. session.js keeps registeredPage === timerPage and undefined onResume/onStart.
  const sessPath = require.resolve(path.join(ROOT, 'pages/session/session'))
  const sessSnap = snapshotDescriptor(require.cache, sessPath)
  const pSnap2 = snapshotDescriptor(global, 'Page')
  try {
    let registered = null
    global.Page = def => { registered = def }
    delete require.cache[sessPath]
    require(sessPath)
    assert.equal(registered, timerPage)
    assert.equal(registered.onResume, undefined)
    assert.equal(registered.onStart, undefined)
  } finally {
    restoreDescriptor(pSnap2)
    restoreDescriptor(sessSnap)
  }

  // 4. Static boundaries: no drill require in session/mode-host, JSON/WXML contracts, zero forbidden tokens.
  const sessionJs = fs.readFileSync(path.join(ROOT, 'pages/session/session.js'), 'utf8')
  const timerJs = fs.readFileSync(path.join(ROOT, 'pages/session/test-timer.js'), 'utf8')
  const hostJs = fs.readFileSync(path.join(ROOT, 'adapters/mode-host.js'), 'utf8')
  const ctrlJs = fs.readFileSync(path.join(ROOT, 'adapters/mode-controller.js'), 'utf8')
  assert.doesNotMatch(sessionJs, /drill/i)
  assert.doesNotMatch(timerJs, /require\([^)]*drill/)
  assert.doesNotMatch(hostJs, /require\([^)]*drill/)
  for (const [name, src] of [['mode-host.js', hostJs], ['mode-controller.js', ctrlJs]]) {
    for (const bad of [/callSaveResult/, /predictPB/, /session-store/, /tests\//, /clearStorageSync/, /getStorage|setStorage|removeStorage|StorageInfo/, /getApp/, /globalData/, /\bprocess\b/, /typeof\s+window/]) {
      assert.doesNotMatch(src, bad, `${name} must not match ${bad}`)
    }
  }
  const drillJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'pages/drill/drill.json'), 'utf8'))
  const sessionJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'pages/session/session.json'), 'utf8'))
  const sessionWxml = fs.readFileSync(path.join(ROOT, 'pages/session/session.wxml'), 'utf8')
  assert.equal(drillJson.component, true)
  assert.deepEqual(drillJson.usingComponents, {})
  assert.match(sessionWxml, /<drill-panel[^>]*hostGen="\{\{hostMountGen\}\}"/)
  assert.equal(sessionJson.usingComponents['drill-panel'], '../drill/drill')
  assert.match(sessionWxml, /<view wx:if="\{\{activeMode === 'session'\}\}"/)
  assert.match(sessionWxml, /<drill-panel wx:if="\{\{activeMode === 'drill'\}\}" id="drillHost"/)
  assert.doesNotMatch(sessionWxml, /<drill-panel[^>]*\bhidden\b/)
})

test('P0-04 / P0-08: bidirectional zero-route zero-flash switching, kickPending round-trip, and <1024B embedded 50ms patches', async t => {
  const env = mountHost(t, { wxOpts: { owner: OWNER_A, role: 'coach', teamIds: ['t-1'] } })
  await flushAll()
  assert.equal(env.hostPage.data.activeMode, 'session')
  assert.equal(env.hostPage.data.access, 'allowed')
  assert.equal(env.hostPage.data.timingAvailable, true)
  const stackLenBefore = env.getStack().length
  const topRouteBefore = env.getStack().at(-1).route

  // Enable kickPending on session (still IDLE, allowed to switch!).
  env.hostPage.onOption({ currentTarget: { dataset: { field: 'stroke', value: '混合泳' } } })
  env.hostPage.onOption({ currentTarget: { dataset: { field: 'strokeType', value: '打腿' } } })
  assert.equal(env.hostPage._kickPending, true)

  // Switch session -> drill (must be 1 atomic host setData, 0 route calls).
  env.hostSetDataCalls.length = 0
  assert.equal(env.hostPage.onOpenDrill(), true)
  assert.equal(env.wx.routes.length, 0)
  assert.equal(env.getStack().length, stackLenBefore)
  assert.equal(env.getStack().at(-1).route, topRouteBefore)
  assert.equal(env.hostSetDataCalls.length, 1, 'session -> drill must commit in a single atomic host setData')
  assert.equal(env.hostPage.data.activeMode, 'drill')
  const child1 = env.getChild()
  assert.ok(child1)
  assert.equal(child1.data.loadingGuard, false)
  assert.equal(child1.data.handoffPreview, false)
  assert.equal(child1.data.access, 'allowed')
  assert.ok(child1.data.idleConfig !== null)
  assert.equal(env.hostPage._store, null)

  // Verify embedded 4 lanes x 10 swimmers x 3 sets 50ms patches stay inside child scope and < 1024B.
  child1.onChangeSwimmerCount({ currentTarget: { dataset: { delta: 7 } } }) // 3 -> 10
  child1.onSetStagger({ currentTarget: { dataset: { value: 5000 } } })
  child1.onAddLane()
  child1.onAddLane()
  child1.onAddLane()
  child1.onAddSet()
  child1.onAddSet()
  child1.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
  child1.onStartDrill()
  env.advance(5000)
  const beforeLen = child1._patches.length
  const hostCallsBeforeTick = env.hostSetDataCalls.length
  env.advance(50)
  const tickPatches = child1._patches.slice(beforeLen)
  assert.ok(tickPatches.length >= 1)
  assert.equal(env.hostSetDataCalls.length, hostCallsBeforeTick, '50ms tick must never hit hostPage.setData')
  for (const p of tickPatches) {
    assert.equal(Object.keys(p).some(k => k.startsWith('drillHost')), false)
    assert.ok(Buffer.byteLength(JSON.stringify(p), 'utf8') < 1024, 'embedded 50ms patch must stay < 1024B')
  }
  // Finish cleanly so we can switch back.
  child1.onPause()
  child1.onRequestFinish()
  child1.onConfirmFinish()
  child1.onReturnToSetup()
  assert.equal(child1.data.phase, 'IDLE')

  // Switch drill -> session (1 atomic host setData, 0 route calls, same-owner kickPending preserved).
  env.hostSetDataCalls.length = 0
  child1.onSwitchToTestTimer()
  assert.equal(env.wx.routes.length, 0)
  assert.equal(env.getStack().length, stackLenBefore)
  assert.equal(env.getStack().at(-1).route, topRouteBefore)
  assert.equal(env.hostSetDataCalls.length, 1, 'drill -> session must commit in a single atomic host setData')
  assert.equal(env.hostPage.data.activeMode, 'session')
  assert.equal(env.getChild(), null)
  assert.equal(child1._unloaded, true)
  assert.equal(env.hostPage.data.access, 'allowed')
  assert.equal(env.hostPage.data.timingAvailable, false, 'same-owner kickPending keeps start blocked')
  assert.equal(env.hostPage._kickPending, true)

  // Second round-trip drill -> session as different club clears kickPending.
  assert.equal(env.hostPage.onOpenDrill(), true)
  await flushAll()
  env.wx.state.owner = OWNER_B
  env.wx.state.teamIds = ['t-B']
  env.getChild().onSwitchToTestTimer()
  await flushAll()
  assert.equal(env.hostPage._owner?.scope, 'club-B')
  assert.equal(env.hostPage._kickPending, false)
  assert.equal(env.wx.routes.length, 0)
})

test('P0-03: 5 lifecycles forwarding, idempotent onUnload, async ready buffering (delivered once), reverify button isolation, and proxy top stack recovery', async t => {
  const env = mountHost(t, { autoReady: false, useProxyTop: true, singlePage: false })
  await flushAll()
  assert.equal(env.hostPage._isTopSessionPage(), true)

  // Switch to drill BEFORE component ready arrives.
  assert.equal(env.hostPage.onOpenDrill(), true)
  assert.equal(env.hostPage._host.isLocked(), true)
  const pendingChild = env.getChild()
  assert.ok(pendingChild)

  let loadCount = 0
  let showCount = 0
  let resizeCount = 0
  const origLoad = pendingChild.onLoad.bind(pendingChild)
  const origShow = pendingChild.onShow.bind(pendingChild)
  const origResize = pendingChild.onResize.bind(pendingChild)
  pendingChild.onLoad = (...args) => { loadCount++; return origLoad(...args) }
  pendingChild.onShow = (...args) => { showCount++; return origShow(...args) }
  pendingChild.onResize = (...args) => { resizeCount++; return origResize(...args) }

  // Multiple onShow & onResize arrive before ready -> buffered once per generation.
  env.hostPage.onShow()
  env.hostPage.onShow()
  env.hostPage.onResize({ size: { windowWidth: 400, windowHeight: 700 } })
  assert.equal(loadCount, 0)
  assert.equal(showCount, 0)
  assert.equal(resizeCount, 0)

  env.fireReady(pendingChild)
  assert.equal(loadCount, 1)
  assert.equal(showCount, 1, 'buffered onShow must be delivered exactly once after ready')
  assert.equal(resizeCount, 1, 'buffered onResize must be delivered exactly once after ready')
  assert.equal(env.hostPage._host.isLocked(), false)

  // Subsequent onResize routes only to active drill child.
  env.hostPage.onResize({ size: { windowWidth: 360, windowHeight: 620 } })
  assert.equal(resizeCount, 2)

  // A manual check shares the in-flight authorization and never re-enters onShow.
  const hostShowBefore = env.hostPage._visible
  assert.equal(pendingChild.onVerify(), pendingChild._authorization)
  assert.equal(env.hostPage.data.activeMode, 'drill')
  assert.equal(env.hostPage._visible, hostShowBefore)
  assert.equal(showCount, 1)

  // Embedded drill back failure on multi-page stack with proxy top recovers lock & triggers re-verify.
  let navBackCalls = 0
  env.wx.navigateBack = opts => { navBackCalls++; opts?.fail?.({ errMsg: 'navigateBack:fail' }) }
  const cloudBefore = env.wx.calls.filter(c => c.name === 'getUserContext').length
  pendingChild.onBack()
  assert.equal(navBackCalls, 1)
  assert.equal(env.hostPage._host.isLocked(), false)
  assert.equal(env.wx.toasts.at(-1), '请再按一次返回首页。')
  assert.ok(env.wx.calls.filter(c => c.name === 'getUserContext').length > cloudBefore)
  await flushAll()

  // onUnload idempotency & zero duplicate save even when storage throws.
  pendingChild.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
  pendingChild.onStartDrill()
  let saveCalls = 0
  const origSave = pendingChild._store.save.bind(pendingChild._store)
  pendingChild._store.save = s => { saveCalls++; return origSave(s) }
  env.wx.setStorageSync = () => { throw new Error('disk fail') }
  const childPatchesBeforeUnload = pendingChild._patches.length
  const hostCallsBeforeUnload = env.hostSetDataCalls.length
  env.hostPage.onUnload()
  env.hostPage.onUnload()
  assert.equal(saveCalls, 1, 'visible onUnload must not duplicate save across onHide + onUnload')
  assert.equal(pendingChild._patches.length, childPatchesBeforeUnload)
  assert.equal(env.hostSetDataCalls.length, hostCallsBeforeUnload)
})

test('P0-03: onHide before component ready cancels buffered onShow and clears switch lock', async t => {
  const env = mountHost(t, { autoReady: false })
  await flushAll()
  assert.equal(env.hostPage.onOpenDrill(), true)
  const pendingChild = env.getChild()
  let showCount = 0
  const origShow = pendingChild.onShow.bind(pendingChild)
  pendingChild.onShow = (...args) => { showCount++; return origShow(...args) }

  env.hostPage.onHide()
  assert.equal(env.hostPage._host.isLocked(), false)
  env.fireReady(pendingChild)
  assert.equal(showCount, 0, 'buffered onShow must be cancelled once host went hidden')
})

test('P0-03: single-page proxy top embedded drill back redirectTo failure recovers cleanly', async t => {
  const env = mountHost(t, { singlePage: true, useProxyTop: true })
  await flushAll()
  assert.equal(env.hostPage.onOpenDrill(), true)
  await flushAll()
  const child = env.getChild()
  const seq = []
  env.wx.navigateBack = opts => { seq.push('navigateBack'); opts?.fail?.({ errMsg: 'fail' }) }
  env.wx.redirectTo = opts => { seq.push('redirectTo:' + opts.url); opts?.fail?.({ errMsg: 'fail' }) }
  child.onBack()
  assert.deepEqual(seq, ['navigateBack', 'redirectTo:/pages/index/index'])
  assert.equal(env.hostPage._host.isLocked(), false)
  assert.equal(env.wx.toasts.at(-1), '请再按一次返回首页。')
})

test('P0-04: privacy scrubbing, hardware/listener release, identity switch isolation, and RBAC blocks', async t => {
  // 1. RBAC blocks for personal / parent / swimmer / guest / disabled club.
  for (const [label, opts] of [
    ['personal', { currentMode: 'personal', role: 'coach' }],
    ['parent', { role: 'parent' }],
    ['swimmer', { role: 'swimmer' }],
    ['guest', { role: 'guest' }],
    ['disabled', { role: 'coach', clubStatus: 'disabled' }]
  ]) {
    await t.test('rbac_' + label, async st => {
      const env = mountHost(st, { wxOpts: opts })
      await flushAll()
      assert.equal(env.hostPage.data.access, 'denied')
      assert.equal(env.hostPage.onOpenDrill(), false)
      assert.equal(getAssistantAuthSession(), null)
    })
  }

  // 2. Real-name scrubbing + hardware & listener cleanup across switch & club switch.
  const rosterA = [{ _id: 'sw-a', name: '绝密甲', teamId: 't-1', swimmerNo: '01', status: 'active' }]
  const env = mountHost(t, { wxOpts: { owner: OWNER_A, role: 'coach', teamIds: ['t-1'], roster: rosterA } })
  await flushAll()
  env.hostPage.onOpenDrill()
  await flushAll()
  const child = env.getChild()
  await child.onOpenRoster({ currentTarget: { dataset: { slot: 1 } } })
  await child.onChooseSwimmerForSlot({ currentTarget: { dataset: { id: 'sw-a' } } })
  assert.ok(JSON.stringify(child.data).includes('绝密甲'))

  const listenersBefore = env.wx.listenerLog.off.length
  const awakeBefore = env.wx.awakeLog.length
  child.onSwitchToTestTimer()
  assert.equal(child._unloaded, true)
  assert.equal(JSON.stringify(child.data).includes('绝密甲'), false)
  assert.ok(env.wx.listenerLog.off.length >= listenersBefore + 3, 'network/audio listeners must be detached')
  assert.equal(env.wx.awakeLog.slice(awakeBefore).includes(false), true, 'keepScreenOn must be released')
  assert.equal(JSON.stringify(env.hostPage.data).includes('绝密甲'), false)

  // Switch to club-B: zero leak into club-B storage.
  env.wx.state.owner = OWNER_B
  env.wx.state.teamIds = ['t-B']
  env.wx.state.roster = []
  env.hostPage.onOpenDrill()
  await flushAll()
  const childB = env.getChild()
  assert.equal(JSON.stringify(childB.data).includes('绝密甲'), false)
  assert.equal(childB._owner.scope, OWNER_B.scope)
  childB.onAddLane()
  const clubBKeys = [...env.wx.memory.keys()].filter(k => k.includes('club-B'))
  assert.ok(clubBKeys.length > 0)
  for (const k of clubBKeys) {
    assert.equal(storageValueContains(env.wx.memory.get(k), '绝密甲'), false)
  }
  // P2-03 negative self-proof: nested object real-name leak must be intercepted (String(obj) would miss it).
  const nestedLeak = { nested: { roster: [{ name: '绝密甲' }] } }
  assert.equal(String(nestedLeak).includes('绝密甲'), false)
  assert.equal(storageValueContains(nestedLeak, '绝密甲'), true)
  assert.equal(storageValueContains({ nested: { roster: [{ name: '乙队员' }] } }, '绝密甲'), false)
})

test('P0-05: full guard matrix blocks session & drill switching during non-IDLE, active touch, modal, storage fault, or expired auth', async t => {
  const env = mountHost(t, { wxOpts: { owner: OWNER_A, role: 'coach', teamIds: ['t-1'] } })
  await flushAll()
  const sp = env.hostPage

  // Session guards.
  sp.data.rosterOpen = true
  assert.equal(sp.onOpenDrill(), false)
  sp.data.rosterOpen = false

  sp.data.historyOpen = true
  assert.equal(sp.onOpenDrill(), false)
  sp.data.historyOpen = false

  sp._exportRun = {}
  assert.equal(sp.onOpenDrill(), false)
  sp._exportRun = null

  sp._submitRun = {}
  assert.equal(sp.onOpenDrill(), false)
  sp._submitRun = null

  sp._contact = { id: 1 }
  assert.equal(sp.onOpenDrill(), false)
  sp._contact = null

  sp._storageError = 'save fail'
  assert.equal(sp.onOpenDrill(), false)
  sp._storageError = ''

  // PREPARING (voice start).
  sp.onOption({ currentTarget: { dataset: { field: 'startMode', value: 'voice' } } })
  const startTouch = { currentTarget: { dataset: { generation: sp._generation, phase: 'IDLE' } }, touches: [{ identifier: 1, clientX: 10, clientY: 10 }] }
  sp.onPrimaryTouchStart(startTouch)
  sp.onPrimaryTouchEnd({ currentTarget: startTouch.currentTarget, touches: [], changedTouches: [{ identifier: 1, clientX: 10, clientY: 10 }] })
  assert.equal(sp.data.phase, 'PREPARING')
  assert.equal(sp.onOpenDrill(), false)
  sp.onCancelStart()

  // RUNNING.
  sp.onOption({ currentTarget: { dataset: { field: 'startMode', value: 'manual' } } })
  sp.onPrimaryTouchStart({ currentTarget: { dataset: { generation: sp._generation, phase: 'IDLE' } }, touches: [{ identifier: 2, clientX: 10, clientY: 10 }] })
  sp.onPrimaryTouchEnd({ currentTarget: { dataset: { generation: sp._generation, phase: 'IDLE' } }, touches: [], changedTouches: [{ identifier: 2, clientX: 10, clientY: 10 }] })
  assert.equal(sp.data.phase, 'RUNNING')
  assert.equal(sp.onOpenDrill(), false)

  // Unclosed FINISHED.
  sp.onEndPrompt()
  sp.onEndConfirm()
  assert.equal(sp.data.phase, 'FINISHED')
  assert.equal(sp.onOpenDrill(), false)
  sp.onKeepLocal()
  assert.equal(sp.data.phase, 'IDLE')

  // Switch cleanly into drill and verify drill guards.
  assert.equal(sp.onOpenDrill(), true)
  await flushAll()
  const dp = env.getChild()

  // Modals / export / storage faults / active touch.
  dp.data.rosterOpen = true; dp.onSwitchToTestTimer(); assert.equal(sp.data.activeMode, 'drill'); dp.data.rosterOpen = false
  dp.data.historyOpen = true; dp.onSwitchToTestTimer(); assert.equal(sp.data.activeMode, 'drill'); dp.data.historyOpen = false
  dp.data.periodModalOpen = true; dp.onSwitchToTestTimer(); assert.equal(sp.data.activeMode, 'drill'); dp.data.periodModalOpen = false
  dp.data.distanceModalOpen = true; dp.onSwitchToTestTimer(); assert.equal(sp.data.activeMode, 'drill'); dp.data.distanceModalOpen = false
  dp.data.reassignOpen = true; dp.onSwitchToTestTimer(); assert.equal(sp.data.activeMode, 'drill'); dp.data.reassignOpen = false
  dp._exportRun = {}; dp.onSwitchToTestTimer(); assert.equal(sp.data.activeMode, 'drill'); dp._exportRun = null
  dp._sessionStorageError = 'fail'; dp.onSwitchToTestTimer(); assert.equal(sp.data.activeMode, 'drill'); dp._sessionStorageError = ''
  const origStore = dp._store
  const stubStoreFlag = patch => {
    const descMap = {}
    for (const [k, v] of Object.entries(patch)) {
      descMap[k] = { value: v, enumerable: true, configurable: true }
    }
    dp._store = Object.create(origStore, descMap)
    dp.onSwitchToTestTimer()
    assert.equal(sp.data.activeMode, 'drill')
    dp._store = origStore
  }
  stubStoreFlag({ writeProtected: true })
  stubStoreFlag({ archiveConflict: true })
  stubStoreFlag({ review: true })
  stubStoreFlag({ unconfirmed: true })
  stubStoreFlag({ reloadRequired: true })
  stubStoreFlag({ archiveReadError: true })
  dp._saveFailureKind = 'begin_failed'; dp.onSwitchToTestTimer(); assert.equal(sp.data.activeMode, 'drill'); dp._saveFailureKind = ''

  // PREPARING -> RUNNING -> PAUSED -> FINISHED all strictly blocked.
  dp.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 3 } } })
  dp.onStartDrill()
  assert.equal(dp.data.phase, 'PREPARING')
  dp.onSwitchToTestTimer(); assert.equal(sp.data.activeMode, 'drill')
  env.advance(3000)
  assert.equal(dp.data.phase, 'RUNNING')
  dp.onSwitchToTestTimer(); assert.equal(sp.data.activeMode, 'drill')
  dp.onPause()
  assert.equal(dp.data.phase, 'PAUSED')
  dp.onSwitchToTestTimer(); assert.equal(sp.data.activeMode, 'drill', 'PAUSED drill must NEVER switch')
  dp.onRequestFinish()
  dp.onConfirmFinish()
  assert.equal(dp.data.phase, 'FINISHED')
  dp.onSwitchToTestTimer(); assert.equal(sp.data.activeMode, 'drill')
  dp.onReturnToSetup()
  assert.equal(dp.data.phase, 'IDLE')

  // RESTING blocked.
  dp.onChangeSwimmerCount({ currentTarget: { dataset: { delta: -3 } } })
  dp.onSetPeriod({ currentTarget: { dataset: { value: 5000 } } })
  dp.onChangeReps({ currentTarget: { dataset: { delta: -9 } } }) // 10 -> 1 rep
  dp.onAddSet()
  dp.onSelectConfigSet({ currentTarget: { dataset: { index: 0 } } })
  dp.onSetRest({ currentTarget: { dataset: { value: 30000 } } })
  dp.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
  dp.onStartDrill()
  env.advance(5000)
  assert.equal(dp.data.phase, 'RESTING')
  dp.onSwitchToTestTimer(); assert.equal(sp.data.activeMode, 'drill', 'RESTING drill must NEVER switch')
  dp.onPause()
  dp.onRequestFinish()
  dp.onConfirmFinish()
  dp.onReturnToSetup()
  assert.equal(dp.data.phase, 'IDLE')

  // Active single-pad & per-lane concurrent touch block switch even if phase checked.
  dp._contactsById.set(99, { mode: 'per_lane', laneNo: 1, point: { id: 99, x: 1, y: 1 }, cancelled: false, consumed: false })
  dp.onSwitchToTestTimer(); assert.equal(sp.data.activeMode, 'drill')
  dp._contactsById.clear()

  // Expired relayed auth blocks switch cleanly.
  dp._handoffAuthExpiresAt = WALL - 1
  dp.onSwitchToTestTimer()
  assert.equal(sp.data.activeMode, 'drill')
  assert.equal(dp.data.access, 'unknown')
})

test('P0-06 / P0-07: shared switch/back mutex, mount throw/timeout rollback, stale gen fence, standalone drill & module reload', async t => {
  // 1. Mutex blocks onBack during pending drill mount, and blocks switch during pending navigateBack.
  const env = mountHost(t, { autoReady: false })
  await flushAll()
  let holdBack = null
  env.wx.navigateBack = opts => { holdBack = opts }
  env.hostPage.onBack()
  assert.equal(env.hostPage._host.isLocked(), true)
  assert.equal(env.hostPage.onOpenDrill(), false, 'switch must be blocked while navigateBack is pending')
  holdBack.fail({ errMsg: 'navigateBack:fail' })
  assert.equal(env.hostPage._host.isLocked(), false)
  assert.equal(env.hostPage._leavingAssistant, false)
  await flushAll()

  assert.equal(env.hostPage.onOpenDrill(), true)
  assert.equal(env.hostPage._host.isLocked(), true)
  const pendingChild = env.getChild()
  holdBack = null
  env.hostPage.onBack()
  assert.equal(holdBack, null, 'onBack must be blocked while drill mount is pending')
  // Stale throw in onLoad triggers safe rollback to session without deadlock.
  pendingChild.onLoad = () => { throw new Error('boom mount') }
  env.fireReady(pendingChild)
  assert.equal(env.hostPage.data.activeMode, 'session')
  assert.equal(env.hostPage._host.isLocked(), false)
  await flushAll()

  // 2. Generation fence discards stale child setData & triggerEvent after switch back.
  env.wx.navigateBack = opts => opts?.success?.()
  env.hostPage.onOpenDrill()
  const childA = env.getChild()
  env.fireReady(childA)
  await flushAll()
  childA.onSwitchToTestTimer()
  const genPatchesAfterSwitch = childA._patches.length
  const genEventsAfterSwitch = childA._events.length
  childA.setData({ notice: 'stale write' })
  childA.triggerEvent('hostback')
  assert.equal(childA._patches.length, genPatchesAfterSwitch)
  assert.equal(childA._events.length, genEventsAfterSwitch)

  // 3. Mount timeout rolls back cleanly.
  env.hostPage.onOpenDrill()
  assert.equal(env.hostPage.data.activeMode, 'drill')
  env.advance(2100)
  assert.equal(env.hostPage.data.activeMode, 'session')
  assert.equal(env.hostPage._host.isLocked(), false)

  // 4. Standalone drill (?embedded=true spoof on top page stays standalone and uses redirectTo).
  const fakeTop = { ...drillPageDef, data: { ...drillPageDef.data, embedded: true } }
  global.getCurrentPages = () => [fakeTop]
  assert.equal(isEmbeddedDrill(fakeTop), false)

  const redirects = []
  env.wx.redirectTo = opts => { redirects.push(opts.url); opts?.complete?.() }
  const standalone = createDrillInstance(buildDrillComponentSpec(drillPageDef))
  global.getCurrentPages = () => [standalone]
  standalone.onLoad({ mode: 'send-off' })
  standalone.onShow()
  await flushAll()
  standalone.onSwitchToTestTimer()
  assert.deepEqual(redirects, ['/training-assistant/pages/session/session'])
  standalone.onUnload()

  // 5. Replacing club-roster cache and reloading drill.js remains compatible.
  const origRoster = require('../../miniprogram/training-assistant/adapters/club-roster')
  let authCalls = 0
  let rosterCalls = 0
  const reloaded = loadIsolatedModule('pages/drill/drill', {
    'adapters/club-roster': {
      ...origRoster,
      authorize(...args) { authCalls++; return origRoster.authorize(...args) },
      readRoster(...args) { rosterCalls++; return origRoster.readRoster(...args) }
    }
  })
  assert.equal(typeof reloaded.onLoad, 'function')
  assert.equal(reloaded.data.phase, 'IDLE')
  const page = createDrillInstance(buildDrillComponentSpec(reloaded))
  global.getCurrentPages = () => [page]
  page.onLoad({ mode: 'send-off' })
  try {
    page.onShow()
    await flushAll()
    assert.equal(page.data.access, 'allowed')
    await page.onOpenRoster({ currentTarget: { dataset: { slot: 1 } } })
    assert.equal(authCalls, 1)
    assert.equal(rosterCalls, 1)
  } finally {
    page.onUnload()
  }
})

test('P0-07: absolute relay expiry inside host enforces zero cross-mode renewal', async t => {
  const env = mountHost(t, { wxOpts: { owner: OWNER_A, role: 'coach', teamIds: ['t-1'] } })
  await flushAll()
  const origSess = getAssistantAuthSession()
  assert.ok(origSess)
  const origCloud = env.wx.cloud.callFunction
  env.wx.cloud.callFunction = opts => {
    if (opts.name === 'getUserContext') return
    return origCloud(opts)
  }
  env.advance(30000)
  assert.equal(env.hostPage.onOpenDrill(), true)
  const child = env.getChild()
  assert.equal(child.data.access, 'allowed')
  const afterSess = getAssistantAuthSession()
  assert.ok(afterSess)
  assert.equal(afterSess.verifiedAt, origSess.verifiedAt)
  assert.equal(afterSess.expiresAt, origSess.verifiedAt + AUTH_SESSION_TTL_MS)
  env.advance(30000)
  assert.equal(getAssistantAuthSession(), null)
  assert.equal(child.data.access, 'unknown')
})

function assertMountRolledBack(env) {
  const { hostPage: page } = env
  assert.equal(page.data.activeMode, 'session')
  assert.equal(page._host.getActiveMode(), 'session')
  assert.equal(page._host.isLocked(), false)
  assert.equal(page._host._drillChild, null)
  assert.equal(page._host._mountTimer, null)
  assert.equal(page._host._pendingHandoff, null)
  assert.equal(getAssistantAuthSession(), null)
  assert.equal(consumeModeHandoffWithSession('send-off'), null)
}

test('P0-01 ready 前直接卸载，换俱乐部后独立页无法认领旧票', async t => {
  const env = mountHost(t, { autoReady: false })
  await flushAll()
  const page = env.hostPage
  assert.ok(page.onOpenDrill())
  const { ticket } = page._host._pendingHandoff
  const session = getAssistantAuthSession()
  assert.equal(ticket.targetMode, 'send-off')
  assert.equal(session.scope, OWNER_A.scope)
  assert.equal(env.getChild()._componentReady, false)
  page.onUnload()
  assert.equal(page._host._mountTimer, null)
  assert.equal(page._host._pendingHandoff, null)
  assert.equal(getAssistantAuthSession(), null)
  assert.equal(consumeModeHandoffWithSession('send-off'), null)
  assert.equal(claimAssistantAuthSession('send-off', { ticket, sessionGeneration: session.sessionGeneration }), null)

  env.wx.state.owner = OWNER_B
  const spec = buildDrillComponentSpec(drillPageDef)
  const direct = createDrillInstance(spec)
  global.getCurrentPages = () => [direct]
  direct.onLoad({ mode: 'send-off' })
  try {
    direct.onShow()
    assert.equal(direct._handoffRelayFromLoad, null)
    assert.equal(direct._relayedAuthActive, false)
    assert.equal(direct.data.handoffPreview, false)
    assert.equal(direct.data.loadingGuard, true)
    assert.equal(direct._owner, null)
    await flushAll()
    assert.deepEqual(direct._owner, OWNER_B)
    assert.doesNotMatch(JSON.stringify(direct._patches), /coach-A|club-A/)
  } finally {
    direct.onUnload()
  }
})

test('P0-01 已取票但未认领时卸载，凭据和临时授权同时失效', async t => {
  const env = mountHost(t, { autoReady: false })
  await flushAll()
  env.hostPage.onOpenDrill()
  const proof = consumeModeHandoffWithSession('send-off')
  assert.ok(proof.sessionGeneration > 0)
  env.hostPage.onUnload()
  assert.equal(claimAssistantAuthSession('send-off', proof), null)
  assert.equal(getAssistantAuthSession(), null)
})

test('P0-01 撤销旧票时保留其他身份新建的授权', async t => {
  const env = mountHost(t, { autoReady: false })
  await flushAll()
  env.hostPage.onOpenDrill()
  const previous = getAssistantAuthSession()
  const newer = setAssistantAuthSession({
    ...OWNER_B, status: 'allowed', role: 'coach', teamScope: ['team-B'], teams: []
  }, { mode: 'swim-test' })
  assert.notEqual(newer.sessionGeneration, previous.sessionGeneration)
  env.hostPage.onUnload()
  assert.equal(consumeModeHandoffWithSession('send-off'), null)
  assert.equal(getAssistantAuthSession(), newer)
})

test('P0-01 扩展参数保持零新增导出、防非法参数退化并清理过代残票', t => {
  t.after(() => clearModeHandoff())
  clearModeHandoff()
  assert.deepEqual(Object.keys(modeHandoff), [
    'DEFAULT_TTL_MS',
    'MAX_TTL_MS',
    'AUTH_SESSION_TTL_MS',
    'MAX_AUTH_TTL_MS',
    'AUTH_HIDE_TTL_MS',
    'setAssistantAuthSession',
    'getAssistantAuthSession',
    'clearAssistantAuthSession',
    'issueModeHandoff',
    'consumeModeHandoff',
    'consumeModeHandoffWithSession',
    'claimAssistantAuthSession',
    'markAssistantHidden',
    'onAssistantPageUnload',
    'cancelModeHandoff',
    'clearModeHandoff'
  ])

  const authA = setAssistantAuthSession({
    ...OWNER_A, status: 'allowed', role: 'coach', teamScope: ['t-1'], teams: [{ id: 't-1', name: '甲队' }]
  }, { mode: 'swim-test' })
  const ticketA = issueModeHandoff({ fromMode: 'swim-test', targetMode: 'send-off', sessionGeneration: authA.sessionGeneration })
  assert.ok(ticketA)

  // Invalid options (including explicit undefined!) must NEVER degenerate to unconditional consume/cancel/clear.
  assert.equal(consumeModeHandoffWithSession('send-off', undefined), null)
  cancelModeHandoff(undefined)
  clearModeHandoff(undefined)
  assert.equal(getAssistantAuthSession(), authA)

  for (const bad of [undefined, null, false, 0, '', {}, { ticket: null }, { ticket: 'bad' }, { ticket: ticketA, sessionGeneration: -1 },
    { ticket: ticketA, sessionGeneration: 1.5 }, { ticket: ticketA, sessionGeneration: authA.sessionGeneration + 99 }]) {
    assert.equal(consumeModeHandoffWithSession('send-off', bad), null)
    cancelModeHandoff(bad)
    clearModeHandoff(bad)
    assert.equal(getAssistantAuthSession(), authA)
  }

  // Original ticket, in-flight transfer, and active auth session must remain intact and claimable.
  const validProof = consumeModeHandoffWithSession('send-off', { ticket: ticketA, sessionGeneration: authA.sessionGeneration })
  assert.ok(validProof)
  assert.equal(validProof.ticket, ticketA)
  assert.equal(validProof.sessionGeneration, authA.sessionGeneration)
  const claimedA = claimAssistantAuthSession('send-off', validProof)
  assert.ok(claimedA && claimedA.auth)
  assert.equal(claimedA.sessionGeneration, authA.sessionGeneration)
  assert.equal(claimedA.auth.scope, OWNER_A.scope)

  // Legacy single-argument consumeModeHandoff('send-off') remains 100% compatible.
  const legacyTicket = issueModeHandoff({ fromMode: 'swim-test', targetMode: 'send-off', sessionGeneration: 0 })
  assert.equal(consumeModeHandoff('send-off'), legacyTicket)

  // When auth changes to B without issuing a new ticket, A's own stale ticket is cleaned without harming B's auth.
  const staleTicketA = issueModeHandoff({ fromMode: 'swim-test', targetMode: 'send-off', sessionGeneration: authA.sessionGeneration })
  const authB = setAssistantAuthSession({
    ...OWNER_B, status: 'allowed', role: 'coach', teamScope: ['t-B'], teams: [{ id: 't-B', name: '乙队' }]
  }, { mode: 'swim-test' })
  assert.equal(consumeModeHandoffWithSession('send-off', { ticket: staleTicketA, sessionGeneration: authA.sessionGeneration }), null)
  assert.equal(getAssistantAuthSession(), authB)
  assert.equal(consumeModeHandoffWithSession('send-off'), null)
})

for (const scenario of ['different-identity', 'same-generation']) {
  test('P0-01 双宿主交错（' + scenario + '）：B 另发新票后 A 在 ready 前卸载绝不误撤 B 新票与授权', async t => {
    const env = mountHost(t, { autoReady: false })
    await flushAll()
    const authA = getAssistantAuthSession()
    assert.ok(authA)
    assert.equal(env.hostPage.onOpenDrill(), true)
    const ticketA = env.hostPage._host._pendingHandoff.ticket
    assert.ok(ticketA)

    const authB = scenario === 'different-identity'
      ? setAssistantAuthSession({
          ...OWNER_B, status: 'allowed', role: 'coach', teamScope: ['t-B'], teams: [{ id: 't-B', name: '乙队' }]
        }, { mode: 'swim-test' })
      : authA
    const ticketB = issueModeHandoff({
      fromMode: 'swim-test',
      targetMode: 'send-off',
      sessionGeneration: authB.sessionGeneration
    })
    assert.ok(ticketB && ticketB !== ticketA)

    env.hostPage.onUnload()
    assert.equal(getAssistantAuthSession(), authB)
    const proofB = consumeModeHandoffWithSession('send-off', { ticket: ticketB, sessionGeneration: authB.sessionGeneration })
    assert.ok(proofB)
    assert.equal(proofB.ticket, ticketB)
    assert.equal(proofB.sessionGeneration, authB.sessionGeneration)
    const claimedB = claimAssistantAuthSession('send-off', proofB)
    assert.ok(claimedB && claimedB.auth)
    assert.equal(claimedB.sessionGeneration, authB.sessionGeneration)
    assert.equal(claimedB.auth.scope, authB.scope)
  })

  test('P0-01 双宿主交错（' + scenario + '）：B 另发新票后 A 激活不误领 B 新票且触发自身完整重验', async t => {
    const env = mountHost(t, { autoReady: false })
    await flushAll()
    const authA = getAssistantAuthSession()
    assert.ok(authA)
    assert.equal(env.hostPage.onOpenDrill(), true)
    const ticketA = env.hostPage._host._pendingHandoff.ticket
    const childA = env.getChild()

    const authB = scenario === 'different-identity'
      ? setAssistantAuthSession({
          ...OWNER_B, status: 'allowed', role: 'coach', teamScope: ['t-B'], teams: [{ id: 't-B', name: '乙队' }]
        }, { mode: 'swim-test' })
      : authA
    const ticketB = issueModeHandoff({
      fromMode: 'swim-test',
      targetMode: 'send-off',
      sessionGeneration: authB.sessionGeneration
    })
    assert.ok(ticketB && ticketB !== ticketA)

    const cloudCallsBefore = env.wx.calls.filter(c => c.name === 'getUserContext').length
    env.fireReady(childA)

    // Synchronously after A activates: A did NOT consume or adopt B's ticket, stays in re-verify checking preview.
    assert.equal(childA._hostBound, true)
    assert.equal(childA._relayedAuthActive, false)
    assert.equal(childA.data.handoffPreview, false)
    assert.equal(childA.data.access, 'checking')
    assert.equal(childA.data.hostPreview, true)
    assert.ok(childA._authorization, 'A must run full authorization re-verification')
    assert.ok(env.wx.calls.filter(c => c.name === 'getUserContext').length > cloudCallsBefore)

    // B's ticket and authorization remain completely intact and claimable by B.
    assert.equal(getAssistantAuthSession(), authB)
    const proofB = consumeModeHandoffWithSession('send-off', { ticket: ticketB, sessionGeneration: authB.sessionGeneration })
    assert.ok(proofB)
    assert.equal(proofB.ticket, ticketB)
    assert.equal(proofB.sessionGeneration, authB.sessionGeneration)
    const claimedB = claimAssistantAuthSession('send-off', proofB)
    assert.ok(claimedB && claimedB.auth)
    assert.equal(claimedB.sessionGeneration, authB.sessionGeneration)
    assert.equal(claimedB.auth.scope, authB.scope)

    // A completes its own full verification cleanly.
    await flushAll()
    assert.equal(childA.data.access, 'allowed')
    assert.equal(childA.data.hostPreview, false)
  })
}

test('P0-02 ready 时选不到组件，保留原超时并回滚解锁', async t => {
  const env = mountHost(t, { autoReady: false })
  await flushAll()
  const page = env.hostPage
  page.onOpenDrill()
  const timer = page._host._mountTimer
  assert.ok(timer)
  page.selectComponent = () => null
  env.fireReady()
  assert.equal(page._host._mountTimer, timer)
  env.advance(1999)
  assert.equal(page._host.isLocked(), true)
  env.advance(1)
  assertMountRolledBack(env)
  await flushAll()
  assert.equal(page.data.timingAvailable, true)
})

test('P0-02 挂载中退后台再回前台，ready 缺失仍可恢复', async t => {
  const env = mountHost(t, { autoReady: false })
  await flushAll()
  const page = env.hostPage
  page.onOpenDrill()
  env.advance(1000)
  page.onHide()
  assert.equal(page._host._mountTimer, null)
  assert.equal(getAssistantAuthSession(), null)
  env.advance(3000)
  assert.equal(page.data.activeMode, 'drill')
  page.onShow()
  assert.ok(page._host._mountTimer)
  assert.equal(page._host.isLocked(), true)
  env.advance(1999)
  assert.equal(page.data.activeMode, 'drill')
  env.advance(1)
  assertMountRolledBack(env)
  await flushAll()
  assert.ok(page.onOpenDrill())
  env.fireReady()
  assert.equal(env.getChild().data.access, 'allowed')
})

for (const step of ['_hostBind', 'onLoad', 'onShow']) {
  test('P0-02 ' + step + ' 抛错后解绑、清票并恢复测验计时', async t => {
    const env = mountHost(t, { autoReady: false })
    await flushAll()
    const page = env.hostPage
    page.onOpenDrill()
    const child = env.getChild()
    const original = child[step]
    let reached = false
    child[step] = function (...args) {
      original.apply(this, args)
      reached = true
      throw new Error('interrupted ' + step)
    }
    env.fireReady()
    assert.equal(reached, true)
    assertMountRolledBack(env)
    assert.equal(child._hostBound, false)
    assert.equal(child._unloaded, true)
    assert.equal(child._recheckTimer ?? null, null)
    await flushAll()
    assert.equal(page.data.access, 'allowed')
    assert.ok(page.onOpenDrill())
    env.fireReady()
    assert.equal(env.getChild()._hostBound, true)
  })
}

test('P1-01 独立页伪装 embedded 时仍使用原切换和返回路由', async t => {
  const env = mountHost(t)
  await flushAll()
  env.hostPage.onUnload()
  for (const stack of ['proxy', 'different', 'empty', 'forged-gen']) {
    const spec = buildDrillComponentSpec(drillPageDef)
    const page = createDrillInstance(spec, { embedded: true, hostGen: stack === 'forged-gen' ? 17 : 0 })
    global.getCurrentPages = () => stack === 'empty' ? [] :
      [stack === 'proxy' ? new Proxy(page, {}) : { route: 'training-assistant/pages/drill/drill' }]
    page.onLoad({ embedded: 'true', mode: 'send-off' })
    try {
      page.onShow()
      spec.lifetimes.ready.call(page)
      assert.equal(page._hostBound, false)
      assert.equal(isEmbeddedDrill(page), false)
      assert.equal(page.data.loadingGuard, true)
      await flushAll()
      assert.equal(page.data.access, 'allowed')
      assert.ok(page._store)
      env.wx.routes.length = 0
      page.onSwitchToTestTimer()
      page.onBack()
      assert.deepEqual(env.wx.routes, [
        { api: 'redirectTo', url: '/training-assistant/pages/session/session' },
        { api: 'navigateBack', delta: 1 }
      ], stack)
      assert.deepEqual(page._events, [])
    } finally {
      spec.lifetimes.detached.call(page)
    }
  }
})

test('P1-02 三类事件拒绝旧代次和错误实例，返回须有一次性离开许可', async t => {
  const env = mountHost(t, { autoReady: false })
  await flushAll()
  const page = env.hostPage
  assert.equal(page.data.hostMountGen, 0)
  page.onOpenDrill()
  const old = env.getChild()
  env.fireReady()
  old.onSwitchToTestTimer()
  const prior = old._events[0].detail
  assert.equal(old._events[1].name, 'hostswitch')
  assert.deepEqual(old._events[1].detail, { ...prior, targetMode: 'session' })
  assert.equal(page.onHostDrillReady({ detail: prior }), false)
  env.hostSetDataCalls.length = 0
  assert.ok(page.onOpenDrill())
  const child = env.getChild()
  const detail = { hostGen: page._host.getHostGen(), instanceId: child._drillInstanceId }
  assert.ok(detail.hostGen > prior.hostGen && detail.instanceId > prior.instanceId)
  assert.equal(env.hostSetDataCalls.length, 1)
  assert.equal(env.hostSetDataCalls[0].hostMountGen, detail.hostGen)
  assert.equal(env.hostSetDataCalls[0].activeMode, 'drill')
  const invalid = [prior, { ...detail, hostGen: prior.hostGen }, { ...detail, instanceId: prior.instanceId }, {}]
  assert.equal(page.onHostChildBack({ detail }), false)
  const ready = page.onHostDrillReady
  let handshake
  page.onHostDrillReady = e => { handshake = e }
  env.fireReady()
  page.onHostDrillReady = ready
  assert.deepEqual(handshake.detail, detail)
  for (const wrong of invalid) {
    assert.equal(page.onHostDrillReady({ detail: wrong }), false)
    assert.equal(child._hostBound, false)
    assert.ok(page._host._mountTimer)
  }
  for (const field of ['_unloaded', '_hostDetached']) {
    child[field] = true
    assert.equal(page.onHostDrillReady(handshake), false)
    child[field] = false
  }
  assert.ok(page.onHostDrillReady(handshake))
  assert.equal(page._host._mountTimer, null)
  assert.equal(page.onHostDrillReady(handshake), false)
  await flushAll()
  for (const wrong of invalid) assert.equal(page.onHostSwitchToSession({ detail: wrong }), false)
  assert.equal(page.onHostChildBack({ detail: { ...detail, leaveGen: child._leaveGen } }), false)
  const guard = child._guardActiveLeave
  child._guardActiveLeave = () => false
  child.onBack()
  assert.equal(child._approvedHostBack, null)
  assert.equal(page.onHostChildBack({ detail: { ...detail, leaveGen: child._leaveGen } }), false)
  child._guardActiveLeave = guard

  const back = page.onHostChildBack
  let allowed
  page.onHostChildBack = e => { allowed = e }
  child.onBack()
  page.onHostChildBack = back
  assert.deepEqual(allowed.detail, { ...detail, leaveGen: child._leaveGen })
  for (const wrong of invalid) {
    assert.equal(page.onHostChildBack({ detail: { ...wrong, leaveGen: child._leaveGen } }), false)
  }
  for (const [field, value] of [['_componentReady', false], ['_hostBound', false], ['_visible', false],
    ['_hostDetached', true], ['_unloaded', true]]) {
    const original = child[field]
    child[field] = value
    assert.equal(page.onHostChildBack(allowed), false, field)
    assert.equal(page.onHostSwitchToSession({ detail }), false, field)
    child[field] = original
  }
  assert.equal(env.wx.routes.length, 0)
  env.wx.navigateBack = opts => { env.wx.routes.push('back'); opts.fail() }
  assert.equal(page.onHostChildBack(allowed), true)
  assert.equal(page.onHostChildBack(allowed), false)
  assert.deepEqual(env.wx.routes, ['back'])
})

test('P1-02 隐藏、卸载和 detached 后拒绝延迟的子页事件', async t => {
  const env = mountHost(t)
  await flushAll()
  const page = env.hostPage
  page.onOpenDrill()
  await flushAll()
  const child = env.getChild()
  const back = page.onHostChildBack
  let delayed
  page.onHostChildBack = e => { delayed = e }
  child.onBack()
  page.onHostChildBack = back
  const reject = () => {
    assert.equal(page.onHostChildBack(delayed), false)
    assert.equal(page.onHostSwitchToSession(delayed), false)
    assert.equal(env.wx.routes.length, 0)
  }
  page.onHide()
  reject()
  page.onShow()
  await flushAll()
  assert.equal(page.onHostChildBack(delayed), false)
  child.onUnload()
  reject()
  env.detach()
  assert.equal(child._hostDetached, true)
  reject()
})

for (const mode of ['session', 'drill']) {
  test('P1-03 ' + mode + ' 返回无回调时超时解锁，旧回调不干扰重试', async t => {
    const env = mountHost(t, { useProxyTop: true })
    await flushAll()
    const page = env.hostPage
    if (mode === 'drill') page.onOpenDrill()
    const active = env.getChild() || page
    const host = page._host
    const attempts = []
    env.wx.navigateBack = opts => attempts.push(opts)
    active.onBack()
    const token = host._backToken
    assert.equal(attempts.length, 1)
    assert.ok(host._backTimer)
    assert.equal(host._mountTimer, null)
    env.advance(1999)
    assert.equal(host.isLocked(), true)
    env.advance(1)
    assert.equal(host.isLocked(), false)
    assert.equal(host._backTimer, null)
    assert.ok(host._backToken > token)
    assert.equal(active._leavingAssistant, false)
    assert.equal(page._leaving, null)
    await flushAll()
    assert.equal(active.data.access, 'allowed')
    active.onBack()
    assert.equal(attempts.length, 2)
    const retryToken = host._backToken
    const before = env.wx.toasts.length
    attempts[0].fail()
    attempts[0].success()
    attempts[0].complete()
    assert.equal(host._backToken, retryToken)
    assert.equal(env.wx.toasts.length, before)
    assert.equal(host.isLocked(), true)
    assert.equal(active._leavingAssistant, true)
    attempts[1].complete({ errMsg: 'navigateBack:fail' })
    assert.equal(host.isLocked(), false)
    assert.equal(host._backTimer, null)
    assert.equal(active._leavingAssistant, false)
    active.onBack()
    assert.ok(host._backTimer)
    page.onUnload()
    assert.equal(host._backTimer, null)
    const toastCount = env.wx.toasts.length
    attempts[2].fail()
    env.advance(3000)
    assert.equal(env.wx.toasts.length, toastCount)
  })
}

test('P1-03 后台和非栈顶不提前解锁，单页重定向同样受超时保护', async t => {
  const env = mountHost(t, { singlePage: true })
  await flushAll()
  const page = env.hostPage
  const host = page._host
  let redirect
  env.wx.navigateBack = opts => { opts.fail(); opts.complete() }
  env.wx.redirectTo = opts => { redirect = opts }
  page.onBack()
  assert.equal(redirect.url, '/pages/index/index')
  page.onHide()
  env.advance(2100)
  assert.equal(host.isLocked(), true)
  page.onShow()
  env.getStack().push({ route: 'other' })
  env.advance(2100)
  assert.equal(host.isLocked(), true)
  env.getStack().pop()
  page.onShow()
  env.advance(2100)
  assert.equal(host.isLocked(), false)
  assert.equal(page._leaving, null)
  const token = host._backToken
  redirect.success()
  redirect.fail()
  assert.equal(host._backToken, token)
  env.wx.navigateBack = opts => { opts.success(); opts.complete(); opts.fail() }
  page.onBack()
  assert.equal(host._backTimer, null)
  assert.equal(host.isLocked(), false)
  assert.equal(page._leaving, null)
})

test('P1-03 等待返回时网络状态变化，超时仍清理离开状态', async t => {
  const env = mountHost(t)
  await flushAll()
  env.hostPage.onOpenDrill()
  await flushAll()
  const child = env.getChild()
  env.wx.navigateBack = () => {}
  child.onBack()
  assert.equal(child._leavingAssistant, true)
  child._networkListener({ isConnected: false })
  env.advance(2000)
  assert.equal(env.hostPage._host.isLocked(), false)
  assert.equal(child._leavingAssistant, false)
  assert.equal(child.data.access, 'unknown')
  await child.onVerify()
  assert.equal(child.data.access, 'allowed')
  assert.equal(child._hasScope(), true)
})

for (const mode of ['session', 'drill']) {
  for (const glitch of ['empty-stack', 'proxy-mismatch']) {
    test('P1-03 ' + mode + ' 返回超时遇 ' + glitch + ' 后栈恢复，不触发 onShow 仍自动收敛解锁', async t => {
      const env = mountHost(t, { useProxyTop: true })
      await flushAll()
      const page = env.hostPage
      if (mode === 'drill') {
        assert.equal(page.onOpenDrill(), true)
        await flushAll()
      }
      const active = env.getChild() || page
      const host = page._host
      const attempts = []
      env.wx.navigateBack = opts => attempts.push(opts)

      active.onBack()
      const token = host._backToken
      assert.equal(attempts.length, 1)
      assert.equal(host.isLocked(), true)

      const stack = env.getStack()
      const savedStack = stack.slice()
      if (glitch === 'empty-stack') {
        stack.length = 0
      } else {
        stack[stack.length - 1] = { route: page.route, __proxy: 'mismatched' }
      }

      // 2000ms watchdog fires while visible & stack unconfirmable: stays locked AND reschedules under same token.
      env.advance(2000)
      assert.equal(host.isLocked(), true)
      assert.ok(host._backTimer, 'watchdog must reschedule instead of dropping timer')
      assert.equal(host._backToken, token)

      // Restore stack top WITHOUT calling onShow(): rescheduled check must converge and unlock automatically.
      stack.splice(0, stack.length, ...savedStack)
      env.advance(250)
      assert.equal(host.isLocked(), false)
      assert.equal(host._backTimer, null)
      assert.ok(host._backToken > token)
      assert.equal(active._leavingAssistant, false)
      assert.equal(page._leaving, null)

      // Late callbacks from original navigateBack must remain blocked by token.
      const toastsBefore = env.wx.toasts.length
      attempts[0].fail()
      attempts[0].success()
      attempts[0].complete()
      assert.equal(env.wx.toasts.length, toastsBefore)

      // Mode switching and back remain operable after automatic convergence.
      await flushAll()
      if (mode === 'session') {
        assert.equal(page.onOpenDrill(), true)
        assert.equal(page.data.activeMode, 'drill')
      } else {
        active.onSwitchToTestTimer()
        assert.equal(page.data.activeMode, 'session')
      }
      await flushAll()
      const currentActive = env.getChild() || page
      currentActive.onBack()
      assert.equal(attempts.length, 2)
      attempts[1].fail()
      assert.equal(host.isLocked(), false)
    })
  }

  test('P1-03 ' + mode + ' 首次 2000ms 超时前切后台立刻取消定时器，回前台干净重挂并收敛', async t => {
    const env = mountHost(t, { useProxyTop: true })
    await flushAll()
    const page = env.hostPage
    if (mode === 'drill') {
      assert.equal(page.onOpenDrill(), true)
      await flushAll()
    }
    const active = env.getChild() || page
    const host = page._host
    const attempts = []
    env.wx.navigateBack = opts => attempts.push(opts)

    active.onBack()
    const token = host._backToken
    const initialTimer = host._backTimer
    assert.equal(attempts.length, 1)
    assert.equal(host.isLocked(), true)
    assert.ok(initialTimer)

    // Hide before initial 2000ms timeout: timer must be cancelled immediately while lock & token remain held.
    env.advance(800)
    page.onHide()
    assert.equal(host._backTimer, null, 'forwardHide must cancel pending back watchdog immediately')
    assert.equal(host.isLocked(), true)
    assert.equal(host._backToken, token)

    // Staying hidden past 2000ms must not unlock or re-arm in background.
    env.advance(3000)
    assert.equal(host._backTimer, null)
    assert.equal(host.isLocked(), true)
    assert.equal(host._backToken, token)

    // Returning to foreground cleanly arms a fresh 2000ms watchdog and converges.
    page.onShow()
    assert.ok(host._backTimer && host._backTimer !== initialTimer)
    assert.equal(host._backToken, token)
    env.advance(1999)
    assert.equal(host.isLocked(), true)
    env.advance(1)
    assert.equal(host.isLocked(), false)
    assert.equal(host._backTimer, null)
    assert.ok(host._backToken > token)

    // Late callback from original attempt remains blocked by token.
    const toastsBefore = env.wx.toasts.length
    attempts[0].fail()
    attempts[0].success()
    assert.equal(env.wx.toasts.length, toastsBefore)

    // If a back route settles while hidden, returning to foreground must NOT re-arm a stale timer.
    await flushAll()
    active.onBack()
    assert.equal(attempts.length, 2)
    page.onHide()
    assert.equal(host._backTimer, null)
    attempts[1].success()
    assert.equal(host.isLocked(), false)
    page.onShow()
    assert.equal(host._backTimer, null)
    assert.equal(host.isLocked(), false)
  })

  test('P1-03 ' + mode + ' 250ms 复查期间切后台立刻取消定时器，回前台栈恢复后正常收敛解锁', async t => {
    const env = mountHost(t, { useProxyTop: true })
    await flushAll()
    const page = env.hostPage
    if (mode === 'drill') {
      assert.equal(page.onOpenDrill(), true)
      await flushAll()
    }
    const active = env.getChild() || page
    const host = page._host
    const attempts = []
    env.wx.navigateBack = opts => attempts.push(opts)

    active.onBack()
    const token = host._backToken
    const stack = env.getStack()
    const savedStack = stack.slice()
    stack.length = 0

    // Enter 250ms recheck loop after initial 2000ms expiry on empty stack.
    env.advance(2000)
    const recheckTimer = host._backTimer
    assert.equal(host.isLocked(), true)
    assert.ok(recheckTimer)
    assert.equal(host._backToken, token)

    // Hide mid-recheck: timer must be cleared immediately while lock & token stay active.
    env.advance(100)
    page.onHide()
    assert.equal(host._backTimer, null, 'forwardHide must cancel 250ms recheck timer immediately')
    assert.equal(host.isLocked(), true)
    assert.equal(host._backToken, token)

    // Even if time elapses in background, no recheck fires.
    env.advance(3000)
    assert.equal(host._backTimer, null)
    assert.equal(host.isLocked(), true)

    // Restore stack top & return to foreground: fresh watchdog arms and converges cleanly.
    stack.splice(0, stack.length, ...savedStack)
    page.onShow()
    assert.ok(host._backTimer && host._backTimer !== recheckTimer)
    assert.equal(host._backToken, token)
    env.advance(2000)
    assert.equal(host.isLocked(), false)
    assert.equal(host._backTimer, null)
    assert.ok(host._backToken > token)

    // Late callback blocked by token; subsequent mode switch works cleanly.
    const toastsBefore = env.wx.toasts.length
    attempts[0].fail()
    assert.equal(env.wx.toasts.length, toastsBefore)
    await flushAll()
    if (mode === 'session') {
      assert.equal(page.onOpenDrill(), true)
      assert.equal(page.data.activeMode, 'drill')
    } else {
      active.onSwitchToTestTimer()
      assert.equal(page.data.activeMode, 'session')
    }
  })

  test('P1-03 / P2-01 ' + mode + ' 250ms 复查期间切后台且后台返回路由结算，回前台不误重挂定时器', async t => {
    const env = mountHost(t, { useProxyTop: true })
    await flushAll()
    const page = env.hostPage
    if (mode === 'drill') {
      assert.equal(page.onOpenDrill(), true)
      await flushAll()
    }
    const active = env.getChild() || page
    const host = page._host
    const attempts = []
    env.wx.navigateBack = opts => attempts.push(opts)

    active.onBack()
    const token = host._backToken
    const stack = env.getStack()
    const savedStack = stack.slice()
    stack.length = 0

    // 2000ms timeout hits empty stack -> enters 250ms recheck loop under same token.
    env.advance(2000)
    assert.equal(host.isLocked(), true)
    assert.ok(host._backTimer)
    assert.equal(host._backToken, token)

    // Hide during 250ms recheck: timer cleared immediately while lock remains held.
    env.advance(100)
    page.onHide()
    assert.equal(host._backTimer, null)
    assert.equal(host.isLocked(), true)
    assert.equal(host._backToken, token)

    // Original back route settles with success while still in background.
    const toastsBefore = env.wx.toasts.length
    attempts[0].success()
    assert.equal(host.isLocked(), false)
    assert.equal(host._backTimer, null)
    assert.ok(host._backToken > token)

    // Restore stack top and return to foreground: must NOT re-arm watchdog or trigger spurious unlock.
    stack.splice(0, stack.length, ...savedStack)
    page.onShow()
    assert.equal(host._backTimer, null)
    assert.equal(host.isLocked(), false)
    env.advance(3000)
    assert.equal(host._backTimer, null)
    assert.equal(host.isLocked(), false)
    assert.equal(env.wx.toasts.length, toastsBefore)

    // Late duplicate callbacks remain ignored by token.
    attempts[0].fail()
    attempts[0].complete()
    assert.equal(host._backTimer, null)
    assert.equal(host.isLocked(), false)
    assert.equal(env.wx.toasts.length, toastsBefore)
  })
}

test('P1-04 延迟 ready 的内嵌首帧仅显示禁用导航和无实名预览', async t => {
  const roster = [{ _id: 'secret-id', name: '隐私选手甲', teamId: 't-1', status: 'active' }]
  const env = mountHost(t, { autoReady: false, wxOpts: { roster } })
  await flushAll()
  const page = env.hostPage
  page.onOpenDrill()
  env.fireReady()
  await flushAll()
  const first = env.getChild()
  await first.onOpenRoster()
  await first.onChooseSwimmerForSlot({ currentTarget: { dataset: { id: 'secret-id' } } })
  assert.match(JSON.stringify(first.data), /隐私选手甲/)
  first.onSwitchToTestTimer()
  await flushAll()
  page.onOpenDrill()
  const child = env.getChild()
  assert.notEqual(first, child)
  env.advance(1500)
  assert.equal(child._componentReady, false)
  assert.equal(child._hostBound, false)
  assert.equal(child.data.hostPreview, true)
  assert.equal(child.data.access, 'checking')
  assert.equal(child.data.loadingGuard, false)
  assert.equal(child.data.idleConfig, null)
  assert.ok(child.data.navStyle && child.data.navTitleStyle)
  assert.equal(child._store, undefined)
  assert.doesNotMatch(JSON.stringify([child.data, child._patches]), /正在准备包干模式|隐私选手甲|secret-id|coach-A|club-A/)

  const wxml = fs.readFileSync(path.join(ROOT, 'pages/drill/drill.wxml'), 'utf8')
  const preview = wxml.slice(wxml.indexOf('</wxs>') + 6).match(/^\s*<view wx:if="\{\{([^"]+)\}\}" class="drill-page">([\s\S]*?)<view wx:else class="drill-page /)
  assert.ok(preview)
  const visible = new Function('hostPreview', 'embedded', 'hostGen', 'return (' + preview[1] + ')')
  assert.equal(visible(null, true, child.data.hostGen), true)
  assert.equal(visible(null, true, 0), false)
  assert.equal(visible(child.data.hostPreview, true, child.data.hostGen), true)
  assert.match(preview[2], /class="drill-nav"/)
  assert.match(preview[2], /class="ta-mode-bar"/)
  assert.doesNotMatch(preview[2], /bind|catch|loading|roster|idleConfig|history|dock|name|正在准备包干模式/)
  const buttons = preview[2].match(/<button\b[^>]*>/g)
  assert.equal(buttons.length, 4)
  for (const btn of buttons) assert.match(btn, /disabled="\{\{true\}\}"/)

  const patches = child._patches.length
  const calls = env.wx.calls.length
  child.onToggleAdvanced()
  child.onAddLane()
  child.onStartDrill()
  child.onOpenRoster()
  child.onOpenHistory()
  child.onSwitchToTestTimer()
  child.onBack()
  child.onVerify()
  assert.equal(child._patches.length, patches)
  assert.equal(env.wx.calls.length, calls)
  assert.equal(child._events.length, 0)
  assert.equal(env.wx.routes.length, 0)
  const show = child.onShow
  child.onShow = function () {
    show.call(this)
    assert.equal(this.data.hostPreview, true)
    assert.ok(page._host._mountTimer)
  }
  env.fireReady()
  assert.equal(child._relayedAuthActive, true)
  assert.equal(child.data.access, 'allowed')
  assert.equal(visible(child.data.hostPreview, true, child.data.hostGen), false)
  assert.equal(child._patches.some(p => p.loadingGuard === true), false)
  assert.equal(page._host._mountTimer, null)
  child.onAddLane()
  assert.equal(child.data.idleConfig.laneCount, 2)
})

test('P1-04 后台收到 ready，前台新身份核验完成前保持只读', async t => {
  const env = mountHost(t, { autoReady: false })
  await flushAll()
  const page = env.hostPage
  page.onOpenDrill()
  const child = env.getChild()
  page.onHide()
  env.wx.state.owner = OWNER_B
  env.fireReady()
  assert.equal(child._hostBound, false)
  page.onShow()
  assert.equal(child._hostBound, true)
  assert.equal(child._relayedAuthActive, false)
  assert.equal(child.data.hostPreview, true)
  assert.equal(child.data.loadingGuard, false)
  child.onStartDrill()
  child.onToggleAdvanced()
  assert.equal(child._session, null)
  assert.equal(child.data.advancedOpen, false)
  await flushAll()
  assert.deepEqual(child._owner, OWNER_B)
  assert.equal(child.data.hostPreview, false)
  assert.equal(child.data.access, 'allowed')
})

test('P1-04 独立页属性晚于 attached 注入与非整数 hostGen 均彻底退出只读预览', async t => {
  const env = mountHost(t)
  await flushAll()
  env.hostPage.onUnload()

  const wxml = fs.readFileSync(path.join(ROOT, 'pages/drill/drill.wxml'), 'utf8')
  const preview = wxml.slice(wxml.indexOf('</wxs>') + 6).match(/^\s*<view wx:if="\{\{([^"]+)\}\}" class="drill-page">([\s\S]*?)<view wx:else class="drill-page /)
  assert.ok(preview)
  const visible = new Function('hostPreview', 'embedded', 'hostGen', 'return (' + preview[1] + ')')

  // 1. Standalone page with ?embedded=true&hostGen=1 injected AFTER attached (hostPreview is still null).
  const spec = buildDrillComponentSpec(drillPageDef)
  const late = createDrillInstance(spec)
  assert.equal(late.data.hostPreview, null)
  late.data.embedded = true
  late.data.hostGen = 1
  assert.equal(visible(late.data.hostPreview, late.data.embedded, late.data.hostGen), true)
  global.getCurrentPages = () => [late]
  late.onLoad({ embedded: 'true', hostGen: '1', mode: 'send-off' })
  try {
    assert.equal(late.data.hostPreview, false, 'standalone onLoad must unconditionally force hostPreview=false')
    assert.equal(visible(late.data.hostPreview, late.data.embedded, late.data.hostGen), false)
    late.onShow()
    spec.lifetimes.ready.call(late)
    assert.equal(late._hostBound, false)
    assert.deepEqual(late._events, [])
    await flushAll()
    assert.equal(late.data.access, 'allowed')
    assert.equal(late.data.hostPreview, false)
    late.onToggleAdvanced()
    assert.equal(late.data.advancedOpen, true)
  } finally {
    spec.lifetimes.detached.call(late)
  }

  // 2. Positive non-integer hostGen (1.5) and non-safe-integer values must agree between JS controller and WXML.
  for (const badGen of [1.5, 0.5, 0, -1, NaN, Infinity, '1', '1.5', Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(visible(null, true, badGen), false, 'WXML must reject invalid hostGen: ' + String(badGen))
  }
  for (const goodGen of [1, 2, 17, Number.MAX_SAFE_INTEGER]) {
    assert.equal(visible(null, true, goodGen), true, 'WXML must accept valid hostGen: ' + String(goodGen))
  }
  const frac = createDrillInstance(spec, { embedded: true, hostGen: 1.5 })
  assert.equal(frac.data.hostPreview, null, 'controller must not enter preview for non-integer hostGen=1.5')
  assert.equal(visible(frac.data.hostPreview, frac.data.embedded, frac.data.hostGen), false)
  spec.lifetimes.ready.call(frac)
  assert.deepEqual(frac._events, [], 'non-integer hostGen=1.5 must not emit hostready')
  global.getCurrentPages = () => [frac]
  frac.onLoad({ mode: 'send-off' })
  try {
    assert.equal(frac.data.hostPreview, false)
    assert.equal(visible(frac.data.hostPreview, frac.data.embedded, frac.data.hostGen), false)
  } finally {
    spec.lifetimes.detached.call(frac)
  }
})

test('P1-05 重新核验复用同代请求，不重启生命周期、监听或轮询', async t => {
  const env = mountHost(t)
  await flushAll()
  env.hostPage.onOpenDrill()
  await flushAll()
  const child = env.getChild()
  const wxml = fs.readFileSync(path.join(ROOT, 'pages/drill/drill.wxml'), 'utf8')
  assert.match(wxml, /bindtap="onVerify">重新核验<\/button>/)
  assert.doesNotMatch(wxml, /bindtap="onShow"/)
  child._networkListener({ isConnected: false })
  assert.equal(child.data.access, 'unknown')
  const original = env.wx.cloud.callFunction
  let release
  let requests = 0
  env.wx.cloud.callFunction = opts => {
    if (opts.name !== 'getUserContext') return original(opts)
    requests++
    release = () => original(opts)
  }
  const epoch = child._epoch
  const timer = child._recheckTimer
  const listeners = env.wx.listenerLog.on.length
  const off = env.wx.listenerLog.off.length
  const first = child.onVerify()
  const pending = child._authorization
  assert.ok(pending)
  assert.equal(child.onVerify(), pending)
  assert.equal(child.onVerify(), pending)
  assert.equal(requests, 1)
  assert.equal(child._epoch, epoch)
  assert.equal(child._recheckTimer, timer)
  assert.equal(env.wx.listenerLog.on.length, listeners)
  assert.equal(env.wx.listenerLog.off.length, off)
  env.wx.cloud.callFunction = original
  release()
  await Promise.all([first, pending])
  assert.equal(child._authorization, null)
  assert.equal(child.data.access, 'allowed')
  assert.equal(child.data.guardVisible, false)
  assert.equal(child.data.loadingGuard, false)
  assert.equal(child.data.hostPreview, false)
  assert.equal(child._epoch, epoch)
  const calls = env.wx.calls.length
  env.hostPage.onHide()
  assert.equal(child.onVerify(), undefined)
  child.onUnload()
  assert.equal(child.onVerify(), undefined)
  env.detach()
  assert.equal(child.onVerify(), undefined)
  assert.equal(env.wx.calls.length, calls)
})

test('P2-02 组件样式覆盖全部按钮、禁用态、暂停操作和搜索框', () => {
  const wxml = fs.readFileSync(path.join(ROOT, 'pages/drill/drill.wxml'), 'utf8')
  const css = fs.readFileSync(path.join(ROOT, 'pages/drill/drill.wxss'), 'utf8')
  const rules = [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)]
  const hasRule = (selector, pattern) => rules.some(([, selectors, body]) =>
    selectors.split(',').some(s => s.trim() === selector) && pattern.test(body))
  assert.ok(hasRule(':host', /height:\s*100%/))
  assert.ok(hasRule(':host', /overflow:\s*hidden/))
  assert.ok(hasRule('.drill-nav', /height:\s*32px/))
  const buttons = wxml.match(/<button\b(?:[^">]|"[^"]*")*>/g)
  assert.ok(buttons.length > 0)
  for (const tag of buttons) {
    const cls = tag.match(/class="([^\s"]+)/)?.[1]
    const selector = '.drill-page .' + cls
    assert.ok(hasRule(selector, /align-items:\s*center/), tag)
    assert.ok(hasRule(selector + '::after', /display:\s*none/), tag)
    const condition = tag.match(/disabled="\{\{(.+?)\}\}"/)?.[1]
    if (!condition || condition === 'true') continue
    const disabled = {
      'drill-lane-pad': 'drill-lane-pad-disabled',
      'drill-reassign-card': 'drill-reassign-card-disabled',
      'drill-primary-pad': 'drill-pad-disabled'
    }[cls] || 'drill-action-disabled'
    assert.ok(tag.includes("{{" + condition + " ? '" + disabled + "' : ''}}"), tag)
    assert.ok(hasRule(selector + '.' + disabled, /box-shadow:\s*none/) ||
      hasRule('.drill-page .' + disabled, /box-shadow:\s*none/), tag)
  }
  assert.ok(hasRule('.drill-reassign-card-disabled .drill-reassign-card-name', /color:/))
  for (const cls of ['drill-primary-btn', 'drill-btn']) {
    assert.ok(hasRule('.drill-pause-actions .' + cls, /flex:\s*1/))
  }
  const inputs = wxml.match(/<input\b(?:[^">]|"[^"]*")*>/g) || []
  assert.ok(inputs.length >= 2, 'drill.wxml must cover both custom distance and roster search inputs')
  const distanceInputTag = inputs.find(tag => tag.includes('value="{{distanceInput}}"'))
  const rosterInputTag = inputs.find(tag => tag.includes('value="{{rosterQuery}}"'))
  assert.ok(distanceInputTag, 'custom distance input must exist')
  assert.ok(rosterInputTag, 'roster search input must exist')
  assert.match(distanceInputTag, /\bclass="[^"]*\bdrill-num\b[^"]*"/, 'custom distance input must retain drill-num')
  for (const tag of inputs) {
    const classList = (tag.match(/\bclass="([^"]*)"/)?.[1] || '').trim().split(/\s+/).filter(Boolean)
    assert.ok(classList.length > 0, tag)
    assert.ok(
      classList.some(cls =>
        hasRule('.drill-search-row .' + cls, /flex:\s*1/) &&
        hasRule('.drill-search-row .' + cls, /min-height:\s*38px/) &&
        hasRule('.drill-search-row .' + cls, /padding:\s*8rpx\s+14rpx/) &&
        hasRule('.drill-search-row .' + cls, /background:\s*#eaf4ff/i) &&
        hasRule('.drill-search-row .' + cls, /border-radius:\s*12rpx/)
      ),
      'every <input> must match componentized .drill-search-row styles: ' + tag
    )
  }
})

test('P2-03 同一组件定义的两个实例独立持有嵌套对象和数组', () => {
  const spec = buildDrillComponentSpec(drillPageDef)
  const a = createDrillInstance(spec)
  const b = createDrillInstance(spec)
  assert.ok(a._drillInstanceId < b._drillInstanceId)
  a.data.focusLane.label = '已修改'
  a.data.focusLane.rows.push({ name: '甲' })
  a.data.dock.lanePads.push({ laneNo: 2 })
  a.data.settlement.matrices.push([{ seconds: 31 }])
  a.data.periodPickerValue[0] = 42
  a.data.topBar.announceScore = false
  for (const data of [b.data, spec.data, drillPageDef.data]) {
    assert.equal(data.focusLane.label, '1道')
    assert.deepEqual(data.focusLane.rows, [])
    assert.deepEqual(data.dock.lanePads, [])
    assert.deepEqual(data.settlement.matrices, [])
    assert.equal(data.periodPickerValue[0], 1)
    assert.equal(data.topBar.announceScore, true)
  }
})

function parseWxssRules(css) {
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '')
  const rules = []
  let i = 0
  let depth = 0
  let inKeyframesDepth = 0
  let buf = ''
  const stack = []

  while (i < stripped.length) {
    const ch = stripped[i]
    if (ch === ';' && (stack.length === 0 || stack[stack.length - 1].kind === 'at-group')) {
      buf = ''
      i++
      continue
    }
    if (ch === '{') {
      const header = buf.trim()
      depth++
      if (/^@(?:-webkit-)?keyframes\b/i.test(header)) {
        if (inKeyframesDepth === 0) inKeyframesDepth = depth
        stack.push({ kind: 'keyframes', header })
      } else if (/^@(?:media|supports|layer)\b/i.test(header)) {
        stack.push({ kind: 'at-group', header })
      } else if (inKeyframesDepth === 0) {
        stack.push({ kind: 'rule', header, bodyStart: i + 1 })
      } else {
        stack.push({ kind: 'keyframe-step', header })
      }
      buf = ''
      i++
      continue
    }
    if (ch === '}') {
      const top = stack.pop()
      if (top && top.kind === 'rule') {
        const body = stripped.slice(top.bodyStart, i)
        const decls = {}
        for (const decl of body.split(';')) {
          const colon = decl.indexOf(':')
          if (colon === -1) continue
          const prop = decl.slice(0, colon).trim().toLowerCase()
          const val = decl.slice(colon + 1).trim().replace(/\s+/g, ' ')
          if (prop) decls[prop] = val
        }
        const selectors = top.header.split(',').map(s => s.trim().replace(/\s+/g, ' ')).filter(Boolean)
        rules.push({ selectors, decls, body })
      }
      if (inKeyframesDepth === depth) inKeyframesDepth = 0
      depth--
      buf = ''
      i++
      continue
    }
    buf += ch
    i++
  }
  return rules
}

function findDisallowedComponentSelectors(css) {
  const violations = []
  function inspectSelector(rawSel, originSel) {
    const compounds = rawSel.split(/[\s>+~]+/).filter(Boolean)
    for (const comp of compounds) {
      if (/\[[^\]]*\]/.test(comp)) {
        violations.push({ type: 'attribute', selector: originSel, token: comp })
      }
      if (/#[a-zA-Z_-]/.test(comp)) {
        violations.push({ type: 'id', selector: originSel, token: comp })
      }
      if (/\*/.test(comp)) {
        violations.push({ type: 'universal', selector: originSel, token: comp })
      }
      for (const m of comp.matchAll(/:(?:not|is|where|has)\(([^)]*)\)/gi)) {
        for (const inner of m[1].split(',')) {
          if (inner.trim()) inspectSelector(inner.trim(), originSel)
        }
      }
      const base = comp
        .replace(/::?[a-zA-Z-]+(?:\([^)]*\))?/g, '')
        .replace(/\[[^\]]*\]/g, '')
      if (base && !base.startsWith('.')) {
        violations.push({ type: 'tag', selector: originSel, token: comp })
      }
    }
  }
  for (const rule of parseWxssRules(css)) {
    for (const sel of rule.selectors) {
      inspectSelector(sel, sel)
    }
  }
  return violations
}

function collectRuleDecls(rules, targetSelectors) {
  const wanted = new Set(targetSelectors)
  const merged = {}
  for (const rule of rules) {
    if (rule.selectors.some(sel => wanted.has(sel))) {
      Object.assign(merged, rule.decls)
    }
  }
  return merged
}

function normalizeColor(val) {
  if (!val) return ''
  const lower = val.trim().toLowerCase()
  const shortHex = lower.match(/^#([0-9a-f])([0-9a-f])([0-9a-f])$/)
  if (shortHex) return '#' + shortHex[1] + shortHex[1] + shortHex[2] + shortHex[2] + shortHex[3] + shortHex[3]
  return lower
}

test('组件 WXSS 合规守护：drill.wxss 零禁用选择器、禁用按钮均挂语义 class、且无弃用 selectable', () => {
  // Negative self-proofs for selector scanner.
  assert.ok(findDisallowedComponentSelectors('@import "/styles/a.wxss";\npage { color: #172b4d; }').some(v => v.type === 'tag'))
  assert.ok(findDisallowedComponentSelectors('page { color: #172b4d; }').some(v => v.type === 'tag'))
  assert.ok(findDisallowedComponentSelectors('.drill-page button { margin: 0; }').some(v => v.type === 'tag'))
  assert.ok(findDisallowedComponentSelectors('.drill-page button::after { border: 0; }').some(v => v.type === 'tag'))
  assert.ok(findDisallowedComponentSelectors('.drill-search-row input { flex: 1; }').some(v => v.type === 'tag'))
  assert.ok(findDisallowedComponentSelectors('.a view, .b text { color: #000; }').length >= 2)
  assert.ok(findDisallowedComponentSelectors('#drillHost { height: 100%; }').some(v => v.type === 'id'))
  assert.ok(findDisallowedComponentSelectors('.drill-page .drill-btn[disabled] { opacity: .5; }').some(v => v.type === 'attribute'))
  assert.ok(findDisallowedComponentSelectors('.drill-btn:not([disabled]) { color: #1769bf; }').some(v => v.type === 'attribute'))
  assert.ok(findDisallowedComponentSelectors('* { box-sizing: border-box; }').some(v => v.type === 'universal'))
  assert.deepEqual(
    findDisallowedComponentSelectors(`
      /* page { color: red; } */
      @keyframes pulse { from { opacity: 0; } 50% { opacity: 0.5; } to { opacity: 1; } }
      :host { display: block; height: 100%; }
      @media (max-width: 360px) { .drill-page .drill-aux-btn::after { display: none; } }
    `),
    []
  )

  const drillWxss = fs.readFileSync(path.join(ROOT, 'pages/drill/drill.wxss'), 'utf8')
  const drillWxml = fs.readFileSync(path.join(ROOT, 'pages/drill/drill.wxml'), 'utf8')
  const sessionWxml = fs.readFileSync(path.join(ROOT, 'pages/session/session.wxml'), 'utf8')

  const violations = findDisallowedComponentSelectors(drillWxss)
  assert.deepEqual(violations, [], 'drill.wxss must have 0 tag/ID/attribute/universal selectors')

  const drillRules = parseWxssRules(drillWxss)
  const hasExactRule = sel => drillRules.some(r => r.selectors.includes(sel))

  // Every <button> with disabled= in drill.wxml must carry an explicit class rule beating WeChat's default [disabled] style.
  const previewBlock = drillWxml.slice(drillWxml.indexOf('</wxs>') + 6).match(/^\s*<view wx:if="\{\{[^"]+\}\}" class="drill-page">([\s\S]*?)<view wx:else class="drill-page /)
  assert.ok(previewBlock)
  const disabledButtons = (drillWxml.match(/<button\b(?:[^">]|"[^"]*")*>/g) || []).filter(tag => /\bdisabled=/.test(tag))
  assert.ok(disabledButtons.length > 0)
  let previewStaticCount = 0
  let dynamicDisabledCount = 0
  for (const tag of disabledButtons) {
    const cls = tag.match(/\bclass="([^\s"]+)/)?.[1]
    assert.ok(cls, 'disabled button must have a base class: ' + tag)
    const cond = tag.match(/\bdisabled="\{\{(.+?)\}\}"/)?.[1]
    assert.ok(cond, 'disabled attribute must use mustache binding: ' + tag)
    if (cond === 'true') {
      assert.ok(previewBlock[1].includes(tag), 'static disabled="{{true}}" button only allowed in first-frame preview: ' + tag)
      assert.ok(cls === 'drill-back' || cls === 'ta-mode-tab', tag)
      if (cls === 'drill-back') assert.ok(hasExactRule('.drill-page .drill-nav .drill-back'))
      if (cls === 'ta-mode-tab') assert.ok(hasExactRule('.drill-page .ta-mode-bar .ta-mode-tab'))
      previewStaticCount++
    } else {
      const disabledClass = {
        'drill-lane-pad': 'drill-lane-pad-disabled',
        'drill-reassign-card': 'drill-reassign-card-disabled',
        'drill-primary-pad': 'drill-pad-disabled'
      }[cls] || 'drill-action-disabled'
      assert.ok(tag.includes("{{" + cond + " ? '" + disabledClass + "' : ''}}"), 'missing disabled style class on: ' + tag)
      assert.ok(hasExactRule('.drill-page .' + cls + '.' + disabledClass), 'missing (0,3,0) disabled class rule for: ' + cls + '.' + disabledClass)
      dynamicDisabledCount++
    }
  }
  assert.equal(previewStaticCount, 4)
  assert.ok(dynamicDisabledCount >= 17)

  // Zero deprecated <text selectable> in session.wxml and drill.wxml; session credit uses user-select.
  assert.doesNotMatch(sessionWxml, /<text\b[^>]*\bselectable\b/)
  assert.doesNotMatch(drillWxml, /<text\b[^>]*\bselectable\b/)
  assert.equal((sessionWxml.match(/<text\b[^>]*\buser-select\b/g) || []).length, 3)
})

test('两页顶部字体规范一致守护：全局字体、返回按钮、顶部大标题、模式切换栏及卡片小标题与 session.wxss 对齐', () => {
  const sessionWxss = fs.readFileSync(path.join(ROOT, 'pages/session/session.wxss'), 'utf8')
  const drillWxss = fs.readFileSync(path.join(ROOT, 'pages/drill/drill.wxss'), 'utf8')
  const sRules = parseWxssRules(sessionWxss)
  const dRules = parseWxssRules(drillWxss)

  // UX-2 7 forbidden colors & monospace strictly absent in drill.wxss.
  for (const oldHex of [/#0e7490/i, /#0c4a6e/i, /#edf7fb/i, /#e1f4fb/i, /#ecfeff/i, /#22d3ee/i, /#0f766e/i]) {
    assert.doesNotMatch(drillWxss, oldHex)
  }
  assert.doesNotMatch(drillWxss, /monospace/i)

  // 1. Global root & page container typography/padding parity.
  const sPage = collectRuleDecls(sRules, ['page'])
  const sContainer = collectRuleDecls(sRules, ['.timer-page', '.swim-test'])
  const dHost = collectRuleDecls(dRules, [':host'])
  const dPage = collectRuleDecls(dRules, ['.drill-page'])
  assert.equal(sPage['font-family'], undefined, 'session page uses inherited platform font stack')
  assert.equal(sContainer['font-family'], undefined)
  assert.equal(dHost['font-family'], 'inherit')
  assert.equal(dPage['font-family'], 'inherit')
  assert.equal(normalizeColor(dHost.background), normalizeColor(sPage.background))
  assert.equal(normalizeColor(dHost.color), normalizeColor(sPage.color))
  assert.equal(dHost['font-size'], sPage['font-size'])
  assert.equal(normalizeColor(dPage.color), normalizeColor(sPage.color))
  assert.equal(dPage['font-size'], sPage['font-size'])
  assert.equal(dPage.padding, sContainer.padding)

  // 2. Top "< 返回" button & arrow parity (covers both normal and first-frame preview states).
  const sBack = collectRuleDecls(sRules, ['.timer-page button', '.timer-back'])
  const dBack = collectRuleDecls(dRules, ['.drill-page .drill-back', '.drill-page .drill-nav .drill-back'])
  assert.equal(dBack['min-height'], sBack['min-height'])
  assert.equal(dBack.padding, sBack.padding)
  assert.equal(dBack.gap, sBack.gap)
  assert.equal(dBack['border-radius'], sBack['border-radius'])
  assert.equal(normalizeColor(dBack.background), normalizeColor(sBack.background))
  assert.equal(normalizeColor(dBack.color), normalizeColor(sBack.color))
  assert.equal(dBack['font-size'], sBack['font-size'])
  assert.equal(dBack['font-weight'], sBack['font-weight'] || '400')
  assert.equal(dBack['line-height'], sBack['line-height'])
  assert.equal(dBack['box-shadow'], sBack['box-shadow'] || 'none')

  const sArrow = collectRuleDecls(sRules, ['.timer-back-arrow'])
  const dArrow = collectRuleDecls(dRules, ['.drill-back-arrow'])
  assert.equal(dArrow.width, sArrow.width)
  assert.equal(dArrow.height, sArrow.height)
  assert.equal(dArrow.border.toLowerCase(), sArrow.border.toLowerCase())
  assert.equal(dArrow['border-width'], sArrow['border-width'])
  assert.equal(dArrow.transform, sArrow.transform)

  // 3. Top main title ("测验计时" vs "包干模式") parity.
  const sTitle = collectRuleDecls(sRules, ['.timer-nav-title', '.swim-nav-title'])
  const dTitle = collectRuleDecls(dRules, ['.drill-nav-title'])
  for (const prop of ['position', 'left', 'right', 'text-align', 'white-space', 'font-size', 'font-weight']) {
    assert.equal(dTitle[prop], sTitle[prop], `nav title mismatch on ${prop}`)
  }
  assert.equal(normalizeColor(dTitle.color), normalizeColor(sTitle.color))

  // 4. Top mode switcher bar container, vertical offset, and 3 tabs parity.
  const sBar = collectRuleDecls(sRules, ['.ta-mode-bar'])
  const dBar = collectRuleDecls(dRules, ['.ta-mode-bar'])
  for (const prop of ['display', 'align-items', 'gap', 'padding', 'border-radius', 'box-sizing']) {
    assert.equal(dBar[prop], sBar[prop], `ta-mode-bar mismatch on ${prop}`)
  }
  assert.equal(normalizeColor(dBar.background), normalizeColor(sBar.background))

  const sStack = collectRuleDecls(sRules, ['.swim-stack'])
  const dStack = collectRuleDecls(dRules, ['.drill-stack'])
  const sCompactPage = collectRuleDecls(sRules, ['.swim-compact.swim-test'])
  const dCompactStack = collectRuleDecls(dRules, ['.drill-compact .drill-stack'])
  const dRunStack = collectRuleDecls(dRules, ['.drill-scroll-running .drill-stack'])
  const pxNum = v => Number.parseFloat(String(v || '0').split(' ')[0])
  assert.equal(pxNum(dStack.padding), pxNum(sContainer.gap) + pxNum(sStack.padding), 'mode bar top offset must match session')
  assert.equal(pxNum(dCompactStack['padding-top']), pxNum(sCompactPage.gap) + pxNum(sStack.padding), 'compact mode bar top offset must match session')
  assert.equal(dRunStack['padding-top'], '8rpx', 'running phase stack padding must remain untouched')

  const sTab = collectRuleDecls(sRules, ['.ta-mode-bar .ta-mode-tab'])
  const dTab = collectRuleDecls(dRules, ['.drill-page .ta-mode-tab', '.drill-page .ta-mode-bar .ta-mode-tab'])
  for (const prop of ['min-height', 'padding', 'border-radius', 'line-height', 'font-size', 'font-weight', 'white-space']) {
    assert.equal(dTab[prop], sTab[prop], `ta-mode-tab mismatch on ${prop}`)
  }
  assert.equal(normalizeColor(dTab.color), normalizeColor(sTab.color))

  const sTabActive = collectRuleDecls(sRules, ['.ta-mode-bar .ta-mode-tab-active'])
  const dTabActive = collectRuleDecls(dRules, ['.drill-page .ta-mode-bar .ta-mode-tab-active'])
  assert.equal(normalizeColor(dTabActive.background), normalizeColor(sTabActive.background))
  assert.equal(dTabActive['font-weight'], sTabActive['font-weight'])
  assert.equal(normalizeColor(dTabActive.color), '#0b3e76')

  const sTabUpcoming = collectRuleDecls(sRules, ['.ta-mode-bar .ta-mode-tab-upcoming'])
  const dTabUpcoming = collectRuleDecls(dRules, ['.drill-page .ta-mode-bar .ta-mode-tab-upcoming'])
  assert.equal(normalizeColor(dTabUpcoming.color), normalizeColor(sTabUpcoming.color))
  assert.equal(dTabUpcoming['font-size'], sTabUpcoming['font-size'])

  // 5. Card heading ("测验项目" vs "泳道与人数错峰 / 训练组配置 / 高级设置") parity.
  const sHeading = collectRuleDecls(sRules, ['.swim-heading'])
  const dHeading = collectRuleDecls(dRules, ['.drill-heading'])
  assert.equal(normalizeColor(dHeading.color), normalizeColor(sHeading.color))
  assert.equal(dHeading['font-size'], sHeading['font-size'])
  assert.equal(dHeading['font-weight'], sHeading['font-weight'])

  // 6. v2.0.23 interval.wxss & interval.wxml static compliance + top-bar alignment parity.
  const intervalWxss = fs.readFileSync(path.join(ROOT, 'interval/interval.wxss'), 'utf8')
  const intervalWxml = fs.readFileSync(path.join(ROOT, 'interval/interval.wxml'), 'utf8')
  const iRules = parseWxssRules(intervalWxss)
  const hasIntervalRule = sel => iRules.some(r => r.selectors.includes(sel))

  assert.deepEqual(findDisallowedComponentSelectors(intervalWxss), [], 'interval.wxss must have 0 disallowed component selectors')
  assert.doesNotMatch(intervalWxss, /monospace/i, 'interval.wxss must not use monospace')
  for (const oldHex of [/#0e7490/i, /#0c4a6e/i, /#edf7fb/i, /#e1f4fb/i, /#ecfeff/i, /#22d3ee/i, /#0f766e/i]) {
    assert.doesNotMatch(intervalWxss, oldHex, `interval.wxss must not contain forbidden color ${oldHex}`)
    assert.doesNotMatch(intervalWxml, oldHex, `interval.wxml must not contain forbidden color ${oldHex}`)
  }

  // interval.wxml native expression & public copy guards.
  assert.doesNotMatch(intervalWxml, /<wxs\b/i, 'interval.wxml must not use <wxs>')
  assert.doesNotMatch(intervalWxml, /<text\b[^>]*\bselectable\b/, 'interval.wxml must not use deprecated selectable')
  assert.doesNotMatch(intervalWxml, /v2\.0\.|v1\./i, 'interval.wxml must not expose internal version numbers')
  for (const m of intervalWxml.matchAll(/\{\{([\s\S]*?)\}\}/g)) {
    const expr = m[1]
    assert.doesNotMatch(expr, /\bMath\./, `interval.wxml expression must not use Math.*: ${expr}`)
    assert.doesNotMatch(expr, /\*\*/, `interval.wxml expression must not use **: ${expr}`)
    assert.doesNotMatch(expr, /(?:^|[^&])&(?!&)|(?:^|[^|])\|(?!\|)|[\^~]|<<|>>/, `interval.wxml expression must not use bitwise ops: ${expr}`)
    assert.doesNotMatch(expr, /\.\w+\s*\(/, `interval.wxml expression must not call string/array methods: ${expr}`)
  }

  // interval.wxml dynamic disabled buttons must bind explicit disabled class with higher-specificity CSS rule.
  const ivDisabledButtons = (intervalWxml.match(/<button\b(?:[^">]|"[^"]*")*>/g) || []).filter(tag => /\bdisabled=/.test(tag))
  assert.ok(ivDisabledButtons.length >= 12)
  for (const tag of ivDisabledButtons) {
    const cls = tag.match(/\bclass="([^\s"]+)/)?.[1]
    const cond = tag.match(/\bdisabled="\{\{(.+?)\}\}"/)?.[1]
    assert.ok(cls && cond, 'interval disabled button must have class and mustache disabled: ' + tag)
    if (cond === 'true') {
      assert.ok(cls === 'iv-back' || cls === 'ta-mode-tab', tag)
      continue
    }
    const disabledCls = {
      'iv-sw-touch': 'iv-sw-touch-disabled',
      'iv-touch-pad': 'iv-touch-pad-disabled'
    }[cls] || 'iv-action-disabled'
    assert.ok(tag.includes(disabledCls), `missing disabled class ${disabledCls} on ${tag}`)
    assert.ok(hasIntervalRule('.iv-page .' + cls + '.' + disabledCls), `missing CSS rule .iv-page .${cls}.${disabledCls}`)
  }

  // Top-bar parity between interval.wxss and session.wxss/drill.wxss.
  const iHost = collectRuleDecls(iRules, [':host'])
  const iPage = collectRuleDecls(iRules, ['.iv-page'])
  assert.equal(iHost['font-family'], 'inherit')
  assert.equal(iPage['font-family'], 'inherit')
  assert.equal(normalizeColor(iHost.background), normalizeColor(sPage.background))
  assert.equal(normalizeColor(iHost.color), normalizeColor(sPage.color))
  assert.equal(iHost['font-size'], sPage['font-size'])
  assert.equal(iPage.padding, sContainer.padding)

  const iNav = collectRuleDecls(iRules, ['.iv-nav'])
  assert.equal(iNav.height, '32px')
  const iTitle = collectRuleDecls(iRules, ['.iv-nav-title'])
  for (const prop of ['position', 'left', 'right', 'text-align', 'white-space', 'font-size', 'font-weight']) {
    assert.equal(iTitle[prop], sTitle[prop], `interval nav title mismatch on ${prop}`)
  }
  assert.equal(normalizeColor(iTitle.color), normalizeColor(sTitle.color))

  const iBack = collectRuleDecls(iRules, ['.iv-page .iv-back', '.iv-page .iv-nav .iv-back'])
  assert.equal(iBack['min-height'], sBack['min-height'])
  assert.equal(iBack.padding, sBack.padding)
  assert.equal(normalizeColor(iBack.background), normalizeColor(sBack.background))
  assert.equal(normalizeColor(iBack.color), normalizeColor(sBack.color))

  const iBar = collectRuleDecls(iRules, ['.ta-mode-bar'])
  assert.equal(normalizeColor(iBar.background), normalizeColor(sBar.background))
  assert.equal(iBar['border-radius'], sBar['border-radius'])
  const iTab = collectRuleDecls(iRules, ['.iv-page .ta-mode-tab', '.iv-page .ta-mode-bar .ta-mode-tab'])
  assert.equal(iTab['min-height'], sTab['min-height'])
  assert.equal(iTab['font-size'], sTab['font-size'])
  assert.equal(iTab['font-weight'], sTab['font-weight'])
  const iTabActive = collectRuleDecls(iRules, ['.iv-page .ta-mode-bar .ta-mode-tab-active'])
  assert.equal(normalizeColor(iTabActive.background), '#ffffff')
  assert.equal(normalizeColor(iTabActive.color), '#0b3e76')
  assert.equal(iTabActive['font-weight'], '800')
  const iStack = collectRuleDecls(iRules, ['.iv-stack'])
  const iCompactStack = collectRuleDecls(iRules, ['.iv-compact .iv-stack'])
  assert.equal(pxNum(iStack.padding), pxNum(sContainer.gap) + pxNum(sStack.padding))
  assert.equal(pxNum(iCompactStack['padding-top']), pxNum(sCompactPage.gap) + pxNum(sStack.padding))
  const iHeading = collectRuleDecls(iRules, ['.iv-heading'])
  assert.equal(normalizeColor(iHeading.color), normalizeColor(sHeading.color))
  assert.equal(iHeading['font-size'], sHeading['font-size'])
  assert.equal(iHeading['font-weight'], sHeading['font-weight'])
})


// --- v2.0.19: Embedded Dual-Instance Isolation, Detached Async Interception, Zero Host Delta & Role Guards ---

test('v2.0.19 内嵌双实例隔离、detached 销毁拦截延迟回调与宿主零 setData 增量', async t => {
  const spec = buildDrillComponentSpec(drillPageDef)

  // 1. Two embedded component instances strictly isolate lastArrivalText, top-level a, laneStrip.q, and _lastNetByRoundCache.
  const instA = createDrillInstance(spec)
  const instB = createDrillInstance(spec)
  assert.equal(instA.data.a, null)
  assert.equal(instB.data.a, null)
  assert.equal(instA.data.laneStrip.q, null)
  assert.equal(instB.data.laneStrip.q, null)

  instA.data.a = [0, 1, 1]
  instA.data.laneStrip.q = [30000, 30000]
  instA.data.dock.lanePads.push({ laneNo: 1, lastArrivalText: '上位 1号 00:25.00' })
  instA._lastNetByRoundCache = { lastArrivalByLane: new Map([[1, { slotNo: 1, netMs: 25000, sampleMs: 25000, seq: 1 }]]) }

  assert.equal(instB.data.a, null, 'instance A top-level a must not leak into instance B')
  assert.equal(instB.data.laneStrip.q, null, 'instance A laneStrip.q must not leak into instance B')
  assert.deepEqual(instB.data.dock.lanePads, [], 'instance A lanePads must not leak into instance B')
  assert.equal(instB._lastNetByRoundCache ?? null, null, 'instance A cache must not leak into instance B')
  assert.equal(spec.data.a, null)
  assert.equal(spec.data.laneStrip.q, null)

  // 2. Full embedded host run: touches populate per-lane echo & a & q; host setData delta === 0; detached cleans up and blocks delayed async callbacks!
  const env = mountHost(t, { wxOpts: { role: 'coach', teamIds: ['t-1'] } })
  await flushAll()
  assert.equal(env.hostPage.onOpenDrill(), true)
  await flushAll()
  const child = env.getChild()
  assert.ok(child)

  child.onChangeSwimmerCount({ currentTarget: { dataset: { delta: -2 } } }) // L1: 2
  child.onSetStagger({ currentTarget: { dataset: { value: 0 } } })
  child.onAddLane() // L2: 2
  child.onSetPeriod({ currentTarget: { dataset: { value: 30000 } } })
  child.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
  child.onStartDrill()

  const hostCallsBeforeRun = env.hostSetDataCalls.length
  env.advance(12340)
  child.onLanePadTouchStart({ currentTarget: { dataset: { lane: 1 } }, touches: [{ identifier: 1, clientX: 50, clientY: 600 }], changedTouches: [{ identifier: 1, clientX: 50, clientY: 600 }] })
  child.onLanePadTouchEnd({ currentTarget: { dataset: { lane: 1 } }, touches: [], changedTouches: [{ identifier: 1, clientX: 50, clientY: 600 }] })
  env.advance(100)

  assert.equal(child.data.dock.lanePads[0].lastArrivalText, '上位 1号 00:12.34')
  assert.equal(child.data.dock.lanePads[1].lastArrivalText, '上位 —')
  assert.deepEqual(child.data.laneStrip.q, [30000, 30000])
  assert.deepEqual(child.data.a, [0, 1, 1])
  assert.equal(env.hostSetDataCalls.length - hostCallsBeforeRun, 0, 'host setData delta during embedded drill run/touches/ticks must be strictly 0')

  // Queue a delayed cloud auth callback, assert it is captured BEFORE detach, detach embedded drill immediately, then unconditionally resolve the stale callback!
  let resolveDelayedAuth = null
  const origCall = env.wx.cloud.callFunction
  env.wx.cloud.callFunction = function (opts) {
    if (opts.name === 'getUserContext') {
      resolveDelayedAuth = () => origCall.call(env.wx.cloud, opts)
      return
    }
    return origCall.call(this, opts)
  }
  const verifyPromise = child._verifyAuthorization()
  assert.strictEqual(typeof resolveDelayedAuth, 'function', 'delayed getUserContext callback must be synchronously captured before detach')
  env.detach(child)
  const childPatchesAfterDetach = child._patches.length
  const hostCallsAfterDetach = env.hostSetDataCalls.length
  assert.equal(child._lastNetByRoundCache, null, 'detached must clear _lastNetByRoundCache')
  assert.equal(child.data.a, null, 'detached must clear top-level a')
  assert.equal(child.data.laneStrip.q, null, 'detached must clear laneStrip.q')
  assert.deepEqual(child.data.dock.lanePads, [], 'detached must clear dock.lanePads')

  env.wx.cloud.callFunction = origCall
  resolveDelayedAuth()
  await verifyPromise
  await flushAll()
  assert.equal(child._patches.length, childPatchesAfterDetach, 'detached child must receive 0 delayed setData writes')
  assert.equal(env.hostSetDataCalls.length, hostCallsAfterDetach, 'host setData delta must remain strictly 0 after stale async callback')
  assert.equal(child._lastNetByRoundCache, null, 'stale async callback after detached must not repopulate cache')
  assert.equal(child.data.a, null, 'stale async callback after detached must not repopulate a')
  assert.equal(child.data.laneStrip.q, null, 'stale async callback after detached must not repopulate laneStrip.q')
  assert.deepEqual(child.data.dock.lanePads, [])
})

test('v2.0.19 权限阻断（personal/游客/家长/运动员）与新增样式 WXSS 合规及顶部对齐守护', async t => {
  const blockedCases = [
    { label: 'personal', wxOpts: { currentMode: 'personal', role: 'coach' } },
    { label: 'guest', wxOpts: { currentMode: 'club', role: 'guest', clubStatus: 'none', teamIds: [] } },
    { label: 'parent', wxOpts: { currentMode: 'club', role: 'parent', teamIds: [] } },
    { label: 'athlete', wxOpts: { currentMode: 'club', role: 'athlete', teamIds: [] } }
  ]
  for (const tc of blockedCases) {
    await t.test(`blocked_role_${tc.label}`, async st => {
      const env = mountHost(st, { wxOpts: tc.wxOpts })
      await flushAll()
      const spec = buildDrillComponentSpec(drillPageDef)
      const child = createDrillInstance(spec, { embedded: false })
      child.onLoad({ mode: 'send-off' })
      child.onShow()
      await flushAll()
      assert.equal(child.data.access === 'denied' || child.data.access === 'unknown', true, `${tc.label} must not be allowed`)
      assert.equal(child.data.guardVisible, true, `${tc.label} must show guard`)
      assert.equal(child.data.a, null, `${tc.label} must have a === null`)
      assert.equal(child.data.laneStrip.q, null, `${tc.label} must have laneStrip.q === null`)
      assert.equal(child._lastNetByRoundCache, null, `${tc.label} must have null cache`)
      assert.deepEqual(child.data.dock.lanePads, [])
      child.onUnload()
    })
  }

  // Re-verify WXSS compliance & new v2.0.19 classes have zero disallowed selectors and zero forbidden colors.
  const drillWxss = fs.readFileSync(path.join(ROOT, 'pages/drill/drill.wxss'), 'utf8')
  const drillWxml = fs.readFileSync(path.join(ROOT, 'pages/drill/drill.wxml'), 'utf8')
  assert.deepEqual(findDisallowedComponentSelectors(drillWxss), [], 'v2.0.19 drill.wxss must keep 0 disallowed component selectors')
  assert.doesNotMatch(drillWxss, /monospace/i)
  for (const cls of [
    '.drill-lane-tone-1', '.drill-lane-tone-2', '.drill-lane-tone-3', '.drill-lane-tone-4',
    '.drill-lane-badge-1', '.drill-lane-badge-2', '.drill-lane-badge-3', '.drill-lane-badge-4',
    '.drill-mini-status-urgent', '.drill-lane-pad-elapsed', '.drill-lane-pad-arrival'
  ]) {
    assert.ok(drillWxss.includes(cls), `drill.wxss missing v2.0.19 style class ${cls}`)
  }
  assert.ok(drillWxml.includes('drill-lane-tone-{{item.laneNo}}'))
  assert.ok(drillWxml.includes('drill-lane-badge-{{item.laneNo}}'))
  assert.ok(drillWxml.includes('drill-lane-pad-arrival'))
})


// --- v2.0.21: Stage 2 Lightweight Generalization of Shared Host, Handoff & Embedded Controller ---

const modeHostMod = require('../../miniprogram/training-assistant/adapters/mode-host')
const modeControllerMod = require('../../miniprogram/training-assistant/adapters/mode-controller')

function createMockIntervalPageDef() {
  return {
    data: {
      access: 'checking',
      phase: 'IDLE',
      loadingGuard: true,
      loadingTitle: '加载中',
      loadingDesc: '说明',
      nested: { label: 'init', rows: [] },
      lanes: [{ no: 1, swimmers: ['A'] }],
      elapsedText: '00:00.00'
    },
    _measure() {
      this._measuredCount = (this._measuredCount || 0) + 1
    },
    onLoad(opts) {
      this._loadCalls = (this._loadCalls || 0) + 1
      this._lastLoadOpts = opts
      this._visible = false
      this._unloading = false
      this._unloaded = false
      this._leavingAssistant = false
      this._relayedAuthActive = false
      this._handoffSessionGeneration = 0
      this._handoffRelayFromLoad = null
      const expected = this._hostExpectedHandoff
      const consumed = expected
        ? consumeModeHandoffWithSession('interval', expected)
        : consumeModeHandoffWithSession('interval')
      if (consumed && consumed.sessionGeneration > 0) {
        this._handoffRelayFromLoad = consumed
      }
    },
    onShow() {
      this._showCalls = (this._showCalls || 0) + 1
      this._visible = true
      const proof = this._handoffRelayFromLoad
      this._handoffRelayFromLoad = null
      this._hostExpectedHandoff = null
      if (proof) {
        const claimed = claimAssistantAuthSession('interval', proof)
        if (claimed && claimed.auth) {
          this._relayedAuthActive = true
          this._handoffSessionGeneration = claimed.sessionGeneration
          this._auth = claimed.auth
          this.setData({ access: 'allowed' })
          return
        }
      }
      this.setData({ access: 'allowed' })
    },
    onHide() {
      this._hideCalls = (this._hideCalls || 0) + 1
      this._visible = false
    },
    onResize(res) {
      this._resizeCalls = (this._resizeCalls || 0) + 1
      this._lastResize = res
    },
    onUnload() {
      this._unloadCalls = (this._unloadCalls || 0) + 1
      this._visible = false
      this._unloading = true
      this._unloaded = true
    },
    onTapCustomAction() {
      this._actionCalls = (this._actionCalls || 0) + 1
    },
    _guardActiveLeave(reason, proceed) {
      this._lastGuardReason = reason
      if (this._blockLeave) return false
      proceed()
      return true
    },
    _publish() {
      this._publishCalls = (this._publishCalls || 0) + 1
    },
    _toast(msg) {
      this._toasts = this._toasts || []
      this._toasts.push(msg)
    }
  }
}

function mountHostWithThirdMode(t, {
  autoReady = true,
  singlePage = false,
  useProxyTop = false,
  intervalSpecOverrides = {},
  extraSpecs = {},
  intervalDefOverrides = {},
  intervalControllerOptions = {}
} = {}) {
  clearModeHandoff()
  const wxSnap = snapshotDescriptor(global, 'wx')
  const perfSnap = snapshotDescriptor(globalThis, 'performance')
  const pagesSnap = snapshotDescriptor(global, 'getCurrentPages')

  const wx = createHostWx({ owner: OWNER_A, role: 'coach', teamIds: ['t-1'] })
  let nowMono = 0
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: WALL })
  Object.defineProperty(globalThis, 'performance', { configurable: true, value: { timeOrigin: WALL, now: () => nowMono } })
  global.wx = wx

  const drillSpec = buildDrillComponentSpec(drillPageDef)
  const intervalPageDef = { ...createMockIntervalPageDef(), ...intervalDefOverrides }
  const intervalCompSpec = modeControllerMod.buildEmbeddedComponentSpec(intervalPageDef, {
    instanceIdKey: '_hostInstanceId',
    loadedKey: '_intervalLoaded',
    ...intervalControllerOptions
  })

  const customModeSpecs = {
    ...modeHostMod.DEFAULT_MODE_SPECS,
    interval: {
      ...modeHostMod.DEFAULT_MODE_SPECS.interval,
      enabled: true,
      ...intervalSpecOverrides
    },
    ...extraSpecs
  }

  const hostSetDataCalls = []
  const selectorLog = []
  let activeDrillChild = null
  let activeIntervalChild = null
  let hostPage = null
  let renderedMode = 'session'
  const shellRoute = { route: 'pages/index/index' }

  function createChildForMode(mode) {
    if (mode === 'drill') {
      return createDrillInstance(drillSpec, { embedded: true, hostGen: hostPage.data.hostMountGen }, (name, event) => {
        if (name === 'hostready') return hostPage._host.onModeReady('drill', event)
        if (name === 'hostswitch') return hostPage._host.switchToMode(event.detail?.targetMode || 'session', event)
        if (name === 'hostback') return hostPage._host.handleChildBack(event)
      })
    }
    if (mode === 'interval') {
      return createDrillInstance(intervalCompSpec, { embedded: true, hostGen: hostPage.data.hostMountGen }, (name, event) => {
        if (name === 'hostready') return hostPage._host.onModeReady('interval', event)
        if (name === 'hostswitch') return hostPage._host.switchToMode(event.detail?.targetMode || 'session', event)
        if (name === 'hostback') return hostPage._host.handleChildBack(event)
      })
    }
    return null
  }

  hostPage = {
    ...timerPage,
    route: 'training-assistant/pages/session/session',
    data: structuredClone(timerPage.data),
    selectComponent(selector) {
      selectorLog.push(selector)
      if (selector === '#drillHost' && this.data.activeMode === 'drill') return activeDrillChild
      if (selector === '#intervalHost' && this.data.activeMode === 'interval') return activeIntervalChild
      return null
    },
    setData(patch) {
      hostSetDataCalls.push(structuredClone(patch))
      const prevMode = renderedMode
      applyPatch(this.data, patch)
      const nextMode = Object.prototype.hasOwnProperty.call(patch, 'activeMode') ? patch.activeMode : renderedMode
      renderedMode = nextMode
      if (prevMode === 'drill' && nextMode !== 'drill') {
        const departing = activeDrillChild
        activeDrillChild = null
        if (departing) drillSpec.lifetimes.detached.call(departing)
      }
      if (prevMode === 'interval' && nextMode !== 'interval') {
        const departing = activeIntervalChild
        activeIntervalChild = null
        if (departing) intervalCompSpec.lifetimes.detached.call(departing)
      }
      if (prevMode !== 'drill' && nextMode === 'drill') {
        activeDrillChild = createChildForMode('drill')
        if (autoReady) drillSpec.lifetimes.ready.call(activeDrillChild)
      } else if (prevMode !== 'interval' && nextMode === 'interval') {
        activeIntervalChild = createChildForMode('interval')
        if (autoReady) intervalCompSpec.lifetimes.ready.call(activeIntervalChild)
      }
    }
  }

  const topProxy = useProxyTop ? { route: hostPage.route, __proxy: true } : hostPage
  const pageStack = singlePage ? [topProxy] : [shellRoute, topProxy]
  global.getCurrentPages = () => pageStack

  t.after(() => {
    try {
      hostPage.onUnload()
    } finally {
      clearModeHandoff()
      restoreDescriptor(pagesSnap)
      restoreDescriptor(perfSnap)
      restoreDescriptor(wxSnap)
      t.mock.timers.reset()
    }
  })

  hostPage.onLoad()
  // Replace host with injected read-only modeSpecs right after load (before show).
  hostPage._host = modeHostMod.createModeHost(hostPage, { modeSpecs: customModeSpecs })
  hostPage._host.onHostPageLoad()
  hostPage.onShow()

  return {
    wx,
    hostPage,
    host: hostPage._host,
    hostSetDataCalls,
    selectorLog,
    customModeSpecs,
    getStack: () => pageStack,
    getDrillChild: () => activeDrillChild,
    getIntervalChild: () => activeIntervalChild,
    fireReady: (mode, target) => {
      if (mode === 'drill') drillSpec.lifetimes.ready.call(target || activeDrillChild)
      if (mode === 'interval') intervalCompSpec.lifetimes.ready.call(target || activeIntervalChild)
    },
    advance(ms) {
      nowMono += ms
      t.mock.timers.tick(ms)
    }
  }
}

test('v2.0.21 DEFAULT_MODE_SPECS 深冻结与启用 interval（显式禁用态仍保证零状态/凭证/锁/定时器/setData 扰动）', async t => {
  const { DEFAULT_MODE_SPECS } = modeHostMod
  assert.equal(Object.isFrozen(DEFAULT_MODE_SPECS), true)
  for (const key of ['session', 'drill', 'interval']) {
    assert.equal(Object.isFrozen(DEFAULT_MODE_SPECS[key]), true, `${key} spec must be frozen`)
  }
  assert.deepEqual(DEFAULT_MODE_SPECS.session, { kind: 'root', handoffMode: 'swim-test', enabled: true })
  assert.deepEqual(DEFAULT_MODE_SPECS.drill, {
    kind: 'child', handoffMode: 'send-off', selector: '#drillHost',
    instanceIdKey: '_drillInstanceId', loadMode: 'send-off', enabled: true
  })
  assert.deepEqual(DEFAULT_MODE_SPECS.interval, {
    kind: 'child', handoffMode: 'interval', selector: '#intervalHost',
    instanceIdKey: '_hostInstanceId', loadMode: 'interval', enabled: true
  })

  const env = mountHost(t)
  await flushAll()
  const page = env.hostPage
  const disabledSpecs = {
    ...DEFAULT_MODE_SPECS,
    interval: { ...DEFAULT_MODE_SPECS.interval, enabled: false }
  }
  const host = modeHostMod.createModeHost(page, { modeSpecs: disabledSpecs })
  page._host = host
  host.onHostPageLoad()
  host._pageVisible = true

  // Prepare an existing legitimate handoff ticket to prove disabled-mode attempt NEVER touches mode-handoff.
  const liveAuth = getAssistantAuthSession()
  assert.ok(liveAuth)
  const existingTicket = issueModeHandoff({
    fromMode: 'swim-test',
    targetMode: 'send-off',
    sessionGeneration: liveAuth.sessionGeneration
  })
  assert.ok(existingTicket)

  let selectCalls = 0
  let deactivateCalls = 0
  const origSelect = page.selectComponent.bind(page)
  const origDeactivate = page._hostDeactivateSession.bind(page)
  page.selectComponent = selector => { selectCalls++; return origSelect(selector) }
  page._hostDeactivateSession = () => { deactivateCalls++; return origDeactivate() }

  const genBefore = host.getHostGen()
  const setDataBefore = env.hostSetDataCalls.length

  assert.equal(host.switchToMode('interval'), false)
  assert.equal(host.switchToMode('session'), false)
  assert.equal(host.getActiveMode(), 'session')
  assert.equal(host.getHostGen(), genBefore)
  assert.equal(host.isLocked(), false)
  assert.equal(host._mountTimer, null)
  assert.equal(host._backTimer, null)
  assert.equal(host._pendingHandoff, null)
  assert.equal(host._activeChild, null)
  assert.equal(host._drillChild, null)
  assert.equal(host._drillMountedGen, 0)
  assert.equal(env.hostSetDataCalls.length, setDataBefore)
  assert.equal(selectCalls, 0)
  assert.equal(deactivateCalls, 0)
  assert.equal(page._visible, true)

  // Existing legitimate handoff ticket and auth session MUST remain 100% untouched and claimable.
  assert.equal(getAssistantAuthSession(), liveAuth)
  const proof = consumeModeHandoffWithSession('send-off', {
    ticket: existingTicket,
    sessionGeneration: liveAuth.sessionGeneration
  })
  assert.ok(proof && proof.ticket === existingTicket)
  assert.ok(claimAssistantAuthSession('send-off', proof))

  // Also verify from active drill mode: switchToMode('interval') with disabled spec still fails fast with zero disruption.
  page.selectComponent = origSelect
  page._hostDeactivateSession = origDeactivate
  assert.equal(host.switchToDrill(), true)
  await flushAll()
  const drillGen = host.getHostGen()
  const drillChild = host._drillChild
  assert.ok(drillChild)
  const setDataAfterDrill = env.hostSetDataCalls.length
  assert.equal(host.switchToMode('interval', { detail: { hostGen: drillGen, instanceId: drillChild._drillInstanceId } }), false)
  assert.equal(host.getActiveMode(), 'drill')
  assert.equal(host.getHostGen(), drillGen)
  assert.equal(host.isLocked(), false)
  assert.equal(host._drillChild, drillChild)
  assert.equal(host._drillMountedGen, drillGen)
  assert.equal(env.hostSetDataCalls.length, setDataAfterDrill)
})

test('v2.0.21 未知模式与原型链危险键全面拒绝，且注入只读描述表防运行期篡改', async t => {
  const env = mountHost(t)
  await flushAll()
  const host = env.hostPage._host
  const genBefore = host.getHostGen()
  const setDataBefore = env.hostSetDataCalls.length

  for (const badMode of ['unknown', '', null, undefined, 123, {}, 'constructor', '__proto__', 'prototype', 'toString', 'valueOf', 'hasOwnProperty']) {
    assert.equal(host.switchToMode(badMode), false, `switchToMode must reject ${String(badMode)}`)
    assert.equal(host.onModeReady(badMode, { detail: { hostGen: genBefore, instanceId: 1 } }), false)
    assert.equal(host._selectModeComponent(badMode), null)
    assert.equal(host._matchesModeEvent(badMode, { hostGen: genBefore, instanceId: 1 }), false)
  }
  assert.equal(host.getActiveMode(), 'session')
  assert.equal(host.getHostGen(), genBefore)
  assert.equal(host.isLocked(), false)
  assert.equal(env.hostSetDataCalls.length, setDataBefore)

  // Mutating an injected modeSpecs object after createModeHost cannot enable disabled modes or inject proto keys.
  const mutableSpecs = JSON.parse('{"__proto__":{"kind":"child","enabled":true,"selector":"#bad","instanceIdKey":"_id","handoffMode":"interval","loadMode":"interval"}}')
  mutableSpecs.session = { ...modeHostMod.DEFAULT_MODE_SPECS.session }
  mutableSpecs.interval = { ...modeHostMod.DEFAULT_MODE_SPECS.interval, enabled: false }
  const isolatedHost = modeHostMod.createModeHost(env.hostPage, { modeSpecs: mutableSpecs })
  isolatedHost.onHostPageLoad()
  isolatedHost.forwardShow()
  mutableSpecs.interval.enabled = true
  mutableSpecs.injected = { kind: 'child', enabled: true, selector: '#x', instanceIdKey: '_x', handoffMode: 'interval', loadMode: 'interval' }
  assert.equal(isolatedHost.switchToMode('interval'), false, 'post-construction mutation must not enable interval')
  assert.equal(isolatedHost.switchToMode('injected'), false, 'post-construction key addition must not take effect')
  assert.equal(isolatedHost.switchToMode('__proto__'), false)
  assert.equal(isolatedHost.switchToMode('constructor'), false)
})

test('v2.0.21 兼容接口 switchToDrill/switchToSession/onDrillReady 与只读 _drillChild/_drillMountedGen 保持一致', async t => {
  const env = mountHost(t, { autoReady: false })
  await flushAll()
  const host = env.hostPage._host
  assert.equal(host._drillChild, null)
  assert.equal(host._drillMountedGen, 0)
  const descChild = Object.getOwnPropertyDescriptor(host, '_drillChild')
  const descGen = Object.getOwnPropertyDescriptor(host, '_drillMountedGen')
  assert.equal(typeof descChild.get, 'function')
  assert.equal(descChild.set, undefined)
  assert.equal(typeof descGen.get, 'function')
  assert.equal(descGen.set, undefined)

  assert.equal(host.switchToDrill(), true)
  const pending = env.getChild()
  assert.ok(pending)
  assert.ok(host._mountTimer)
  assert.equal(host._drillChild, null)
  assert.equal(host._drillMountedGen, 0)

  env.fireReady(pending)
  assert.equal(host._mountTimer, null)
  assert.equal(host._drillChild, pending)
  assert.equal(host._activeChild, pending)
  assert.equal(host._drillMountedGen, host.getHostGen())
  await flushAll()

  const detail = { hostGen: host.getHostGen(), instanceId: pending._drillInstanceId, targetMode: 'session' }
  assert.equal(host.switchToSession({ detail }), true)
  assert.equal(host.getActiveMode(), 'session')
  assert.equal(host._drillChild, null)
  assert.equal(host._drillMountedGen, 0)
  assert.equal(host._backTimer, null)
})

test('v2.0.21 注入第三模式：通用选择器、绑定激活、正常切回、超时回滚、抛错回滚与跨模式迟到 ready 拒绝', async t => {
  // 1. Generic selector, bind/activate, handoff claim, normal switch back to session.
  const env = mountHostWithThirdMode(t, { autoReady: false })
  await flushAll()
  const { host, hostPage } = env
  env.selectorLog.length = 0
  env.hostSetDataCalls.length = 0

  assert.equal(host.switchToMode('interval'), true)
  assert.equal(host.getActiveMode(), 'interval')
  assert.equal(hostPage.data.activeMode, 'interval')
  assert.equal(host.isLocked(), true)
  assert.ok(host._mountTimer)
  assert.equal(env.hostSetDataCalls.length, 1, 'session -> interval commits in 1 atomic host setData')

  const child = env.getIntervalChild()
  assert.ok(child)
  assert.ok(Number.isSafeInteger(child._hostInstanceId) && child._hostInstanceId > 0)

  // Cross-mode late drill ready while active mode is interval MUST be rejected.
  assert.equal(host.onDrillReady({ detail: { hostGen: host.getHostGen(), instanceId: child._hostInstanceId } }), false)
  assert.equal(host.onModeReady('drill', { detail: { hostGen: host.getHostGen(), instanceId: child._hostInstanceId } }), false)
  assert.equal(child._hostBound, false)

  // Fire interval ready -> binds via #intervalHost and activates.
  env.fireReady('interval', child)
  assert.equal(env.selectorLog.includes('#intervalHost'), true)
  assert.equal(child._hostBound, true)
  assert.equal(child._hostActivated, true)
  assert.deepEqual(child._lastLoadOpts, { mode: 'interval' })
  assert.equal(child._relayedAuthActive, true)
  assert.equal(child.data.access, 'allowed')
  assert.equal(child.data.hostPreview, false)
  assert.equal(host._activeChild, child)
  assert.equal(host._mountedGen, host.getHostGen())
  assert.equal(host._drillChild, null, '_drillChild must be null when interval is active')
  assert.equal(host._drillMountedGen, 0, '_drillMountedGen must be 0 when interval is active')
  assert.equal(host._mountTimer, null)
  assert.equal(host.isLocked(), false)

  // Normal switch back interval -> session via switchToSession.
  const backDetail = { hostGen: host.getHostGen(), instanceId: child._hostInstanceId, targetMode: 'session' }
  assert.equal(host.switchToSession({ detail: backDetail }), true)
  assert.equal(host.getActiveMode(), 'session')
  assert.equal(hostPage.data.activeMode, 'session')
  assert.equal(child._unloaded, true)
  assert.equal(host._activeChild, null)
  assert.equal(host.isLocked(), false)
  await flushAll()

  // 2. Mount timeout (2000ms) rolls back cleanly to session.
  assert.equal(host.switchToMode('interval'), true)
  assert.equal(host.getActiveMode(), 'interval')
  env.advance(1999)
  assert.equal(host.getActiveMode(), 'interval')
  assert.equal(host.isLocked(), true)
  env.advance(1)
  assert.equal(host.getActiveMode(), 'session')
  assert.equal(hostPage.data.activeMode, 'session')
  assert.equal(host.isLocked(), false)
  assert.equal(host._mountTimer, null)
  assert.equal(host._pendingHandoff, null)
  assert.equal(host._activeChild, null)
  await flushAll()

  // 3. Mount throw (onLoad throws) rolls back cleanly to session.
  assert.equal(host.switchToMode('interval'), true)
  const throwingChild = env.getIntervalChild()
  throwingChild.onLoad = () => { throw new Error('interval mount boom') }
  env.fireReady('interval', throwingChild)
  assert.equal(host.getActiveMode(), 'session')
  assert.equal(hostPage.data.activeMode, 'session')
  assert.equal(host.isLocked(), false)
  assert.equal(throwingChild._hostBound, false)
  assert.equal(throwingChild._unloaded, true)
  await flushAll()

  // 4. Cross-mode late interval ready while active mode is drill MUST be rejected.
  assert.equal(host.switchToDrill(), true)
  const pendingDrill = env.getDrillChild()
  assert.equal(host.onModeReady('interval', { detail: { hostGen: host.getHostGen(), instanceId: pendingDrill._drillInstanceId } }), false)
  env.fireReady('drill', pendingDrill)
  assert.equal(host.getActiveMode(), 'drill')
  assert.equal(host._drillChild, pendingDrill)
})

test('v2.0.21 注入第三模式：ready/resize 缓冲、hide/unload 幂等转发、子模式直切守卫与返回看门狗 2000ms/250ms 隐藏即清', async t => {
  // 1. Ready & resize buffering while hidden + foreground restore + hide/unload idempotency.
  await t.test('buffering_and_lifecycle_forwarding', async st => {
    const env = mountHostWithThirdMode(st, { autoReady: false })
    await flushAll()
    const { host, hostPage } = env
    assert.equal(host.switchToMode('interval'), true)
    const child = env.getIntervalChild()
    const resizeArg = { size: { windowWidth: 414, windowHeight: 736 } }
    assert.equal(host.forwardResize(resizeArg), true)
    assert.equal(child._resizeCalls || 0, 0)

    // Hide before ready -> buffers ready while hidden, cancels mount timer & switch lock.
    hostPage.onHide()
    assert.equal(host._mountTimer, null)
    assert.equal(host.isLocked(), false)
    env.fireReady('interval', child)
    assert.equal(child._hostBound, false)

    // Return to foreground -> replays buffered ready & buffered resize once.
    hostPage.onShow()
    assert.equal(child._hostBound, true)
    assert.equal(child._loadCalls, 1)
    assert.equal(child._showCalls, 1)
    assert.equal(child._resizeCalls, 1)
    assert.deepEqual(child._lastResize, resizeArg)
    assert.equal(host.isLocked(), false)

    // Active hide/show/resize forwarding.
    hostPage.onHide()
    assert.equal(child._hideCalls, 1)
    hostPage.onShow()
    assert.equal(child._showCalls, 2)
    hostPage.onResize({ size: { windowWidth: 375, windowHeight: 667 } })
    assert.equal(child._resizeCalls, 2)

    // Idempotent unload: calling twice tears down active interval child exactly once.
    hostPage.onUnload()
    hostPage.onUnload()
    assert.equal(child._unloadCalls, 1)
  })

  // 2. Child-to-child direct switch: missing source guard or target contract explicitly rejected; valid drill -> interval works.
  await t.test('child_to_child_guards_and_contracts', async st => {
    const env = mountHostWithThirdMode(st, {
      autoReady: true,
      intervalDefOverrides: { _guardActiveLeave: undefined },
      extraSpecs: {
        brokenTarget: { kind: 'child', enabled: true, selector: '', instanceIdKey: '_x', handoffMode: 'interval', loadMode: 'interval' }
      }
    })
    await flushAll()
    const { host } = env

    // Enter interval without any source leave guard (_guardActiveLeave=undefined, no spec.canSwitchFrom).
    assert.equal(host.switchToMode('interval'), true)
    const intervalChild = env.getIntervalChild()
    const detail = { hostGen: host.getHostGen(), instanceId: intervalChild._hostInstanceId }
    assert.equal(host.switchToMode('drill', { detail }), false, 'child without leave guard must reject direct child-to-child switch')
    assert.equal(host.switchToMode('session', { detail }), false, 'child without leave guard must reject leave')
    assert.equal(host.getActiveMode(), 'interval')

    // Now supply a leave guard dynamically on child and verify brokenTarget contract is still rejected, while valid drill succeeds.
    intervalChild._guardActiveLeave = (_r, proceed) => { proceed(); return true }
    assert.equal(host.switchToMode('brokenTarget', { detail }), false, 'target missing selector contract must be rejected')
    assert.equal(host.getActiveMode(), 'interval')
    assert.equal(host.switchToMode('drill', { detail }), true, 'guarded child -> valid child must succeed')
    assert.equal(host.getActiveMode(), 'drill')
    const drillChild = env.getDrillChild()
    assert.ok(drillChild && drillChild._hostBound === true)
    assert.equal(intervalChild._unloaded, true)

    // Direct drill -> interval switch when drill is clean IDLE also succeeds.
    await flushAll()
    const drillDetail = { hostGen: host.getHostGen(), instanceId: drillChild._drillInstanceId }
    assert.equal(host.switchToMode('interval', { detail: drillDetail }), true)
    assert.equal(host.getActiveMode(), 'interval')
    assert.equal(drillChild._unloaded, true)
  })

  // 3a. handleChildBack for third mode without verifier hook safely rejects.
  await t.test('third_mode_back_missing_hook_rejected', async st => {
    const envNoHook = mountHostWithThirdMode(st, { autoReady: true })
    await flushAll()
    assert.equal(envNoHook.host.switchToMode('interval'), true)
    const c0 = envNoHook.getIntervalChild()
    assert.equal(envNoHook.host.handleChildBack({ detail: { hostGen: envNoHook.host.getHostGen(), instanceId: c0._hostInstanceId } }), false)
    assert.equal(envNoHook.host.isLocked(), false)
    assert.equal(envNoHook.wx.routes.length, 0)
  })

  // 3b. handleChildBack for third mode with verifyChildBack hook: 2000ms & 250ms watchdog clear immediately on hide.
  await t.test('third_mode_back_watchdog_hide_clear', async st => {
    const env = mountHostWithThirdMode(st, {
      autoReady: true,
      useProxyTop: true,
      intervalSpecOverrides: {
        verifyChildBack: (child, detail) => Boolean(detail && detail.approved === true)
      }
    })
    await flushAll()
    const { host, hostPage } = env
    assert.equal(host.switchToMode('interval'), true)
    const child = env.getIntervalChild()
    const detail = { hostGen: host.getHostGen(), instanceId: child._hostInstanceId, approved: true }

    // Unapproved detail rejected even when hook exists.
    assert.equal(host.handleChildBack({ detail: { ...detail, approved: false } }), false)
    assert.equal(host.isLocked(), false)

    const attempts = []
    env.wx.navigateBack = opts => attempts.push(opts)

    // Phase 1: Hide during initial 2000ms watchdog clears _backTimer immediately.
    assert.equal(host.handleChildBack({ detail }), true)
    assert.equal(attempts.length, 1)
    assert.equal(host._opLock.target, 'interval')
    const token1 = host._backToken
    assert.ok(host._backTimer)
    env.advance(600)
    hostPage.onHide()
    assert.equal(host._backTimer, null, 'forwardHide must clear 2000ms back watchdog immediately in interval mode')
    assert.equal(host.isLocked(), true)
    assert.equal(host._backToken, token1)
    env.advance(3000)
    assert.equal(host._backTimer, null)
    hostPage.onShow()
    assert.ok(host._backTimer)
    env.advance(2000)
    assert.equal(host.isLocked(), false)
    assert.equal(host._backTimer, null)
    assert.equal(child._leavingAssistant, false)
    assert.equal(child._toasts.at(-1), '请再按一次返回首页。')

    // Phase 2: Enter 250ms recheck loop on empty stack, then hide -> clears 250ms timer immediately.
    const stack = env.getStack()
    const savedStack = stack.slice()
    assert.equal(host.handleChildBack({ detail }), true)
    const token2 = host._backToken
    stack.length = 0
    env.advance(2000)
    assert.equal(host.isLocked(), true)
    assert.ok(host._backTimer, '250ms recheck timer must be armed')
    assert.equal(host._backToken, token2)

    env.advance(100)
    hostPage.onHide()
    assert.equal(host._backTimer, null, 'forwardHide must clear 250ms recheck timer immediately in interval mode')
    assert.equal(host.isLocked(), true)
    assert.equal(host._backToken, token2)

    stack.splice(0, stack.length, ...savedStack)
    hostPage.onShow()
    assert.ok(host._backTimer)
    env.advance(2000)
    assert.equal(host.isLocked(), false)
    assert.equal(host._backTimer, null)
    assert.ok(host._backToken > token2)
  })
})

test('v2.0.21 mode-handoff 支持 interval 双向签发/单次消费/单次认领/过期拒绝，保持严格判参与 RBAC 边界', t => {
  t.mock.timers.enable({ apis: ['Date'], now: WALL })
  t.after(() => {
    clearModeHandoff()
    t.mock.timers.reset()
  })
  clearModeHandoff()

  // Exact export key list & order MUST remain untouched.
  assert.deepEqual(Object.keys(modeHandoff), [
    'DEFAULT_TTL_MS',
    'MAX_TTL_MS',
    'AUTH_SESSION_TTL_MS',
    'MAX_AUTH_TTL_MS',
    'AUTH_HIDE_TTL_MS',
    'setAssistantAuthSession',
    'getAssistantAuthSession',
    'clearAssistantAuthSession',
    'issueModeHandoff',
    'consumeModeHandoff',
    'consumeModeHandoffWithSession',
    'claimAssistantAuthSession',
    'markAssistantHidden',
    'onAssistantPageUnload',
    'cancelModeHandoff',
    'clearModeHandoff'
  ])

  // RBAC & personal mode remain strictly rejected.
  assert.equal(setAssistantAuthSession({
    ...OWNER_A, status: 'allowed', currentMode: 'personal', role: 'coach', teamScope: ['t-1'], teams: []
  }, { mode: 'interval' }), null)
  for (const role of ['parent', 'swimmer', 'guest', 'athlete']) {
    assert.equal(setAssistantAuthSession({
      ...OWNER_A, status: 'allowed', currentMode: 'club', role, teamScope: ['t-1'], teams: []
    }, { mode: 'interval' }), null)
  }
  assert.equal(getAssistantAuthSession(), null)

  // Self-transition interval -> interval rejected.
  assert.equal(issueModeHandoff({ fromMode: 'interval', targetMode: 'interval' }), null)

  // Bidirectional handoffs: swim-test <-> interval and send-off <-> interval.
  const pairs = [
    ['swim-test', 'interval'],
    ['interval', 'swim-test'],
    ['send-off', 'interval'],
    ['interval', 'send-off']
  ]
  for (const [fromMode, targetMode] of pairs) {
    const auth = setAssistantAuthSession({
      ...OWNER_A, status: 'allowed', currentMode: 'club', role: 'coach',
      teamScope: ['t-1'], teams: [{ id: 't-1', name: '甲队' }]
    }, { mode: fromMode })
    assert.ok(auth)
    const ticket = issueModeHandoff({ fromMode, targetMode, sessionGeneration: auth.sessionGeneration })
    assert.ok(ticket)
    assert.equal(ticket.fromMode, fromMode)
    assert.equal(ticket.targetMode, targetMode)

    // Strict arguments.length anti-degeneration: explicit undefined must NOT consume/cancel/clear.
    assert.equal(consumeModeHandoffWithSession(targetMode, undefined), null)
    cancelModeHandoff(undefined)
    clearModeHandoff(undefined)
    assert.equal(getAssistantAuthSession(), auth)

    // Single consume & single claim.
    const proof = consumeModeHandoffWithSession(targetMode, { ticket, sessionGeneration: auth.sessionGeneration })
    assert.ok(proof && proof.ticket === ticket && proof.sessionGeneration === auth.sessionGeneration)
    assert.equal(consumeModeHandoffWithSession(targetMode, { ticket, sessionGeneration: auth.sessionGeneration }), null)
    const claimed = claimAssistantAuthSession(targetMode, proof)
    assert.ok(claimed && claimed.auth && claimed.auth.scope === OWNER_A.scope)
    assert.equal(claimAssistantAuthSession(targetMode, proof), null, 'second claim must be rejected')
  }

  // TTL expiry boundary (29999ms ok, 30000ms expired) for interval.
  const authExp = setAssistantAuthSession({
    ...OWNER_A, status: 'allowed', currentMode: 'club', role: 'clubAdmin',
    teamScope: ['t-1'], teams: [{ id: 't-1', name: '甲队' }]
  }, { mode: 'swim-test' })
  const t0 = Date.now()
  const ticketOk = issueModeHandoff({ fromMode: 'swim-test', targetMode: 'interval', sessionGeneration: authExp.sessionGeneration })
  t.mock.timers.setTime(t0 + 29999)
  const proofOk = consumeModeHandoffWithSession('interval', { ticket: ticketOk, sessionGeneration: authExp.sessionGeneration })
  assert.ok(proofOk)
  assert.ok(claimAssistantAuthSession('interval', proofOk))

  const t1 = t0 + 35000
  t.mock.timers.setTime(t1)
  const ticketExpired = issueModeHandoff({ fromMode: 'interval', targetMode: 'swim-test', sessionGeneration: authExp.sessionGeneration })
  t.mock.timers.setTime(t1 + 30000)
  assert.equal(consumeModeHandoffWithSession('swim-test', { ticket: ticketExpired, sessionGeneration: authExp.sessionGeneration }), null)
})

test('v2.0.21 mode-controller 通用工厂：深拷贝、实例编号递增、双形态注册、过代与 detached 拦截及高频零冗余字段转发', t => {
  const { buildEmbeddedComponentSpec, registerEmbeddedMode } = modeControllerMod
  let attachedHooks = 0
  const templatePage = {
    data: {
      access: 'checking',
      nested: { label: 'orig', list: [1, 2] },
      elapsedText: '00:00.00'
    },
    onLoad() {},
    onShow() {},
    onUnload() { this._customUnloadCount = (this._customUnloadCount || 0) + 1 }
  }

  const spec = buildEmbeddedComponentSpec(templatePage, {
    instanceIdKey: '_hostInstanceId',
    loadedKey: '_customLoaded',
    initialDataFactory: d => ({ ...d, extra: { tag: 'v21' } }),
    onAttached() { attachedHooks++ }
  })

  // 1. Deep-clone isolation & monotonic instanceId increment across two instances.
  const instA = createDrillInstance(spec, { embedded: true, hostGen: 2 })
  const instB = createDrillInstance(spec, { embedded: true, hostGen: 2 })
  assert.equal(attachedHooks, 2)
  assert.ok(Number.isSafeInteger(instA._hostInstanceId) && instB._hostInstanceId > instA._hostInstanceId)
  instA.data.nested.label = 'mutated'
  instA.data.nested.list.push(3)
  instA.data.extra.tag = 'mutated'
  assert.equal(instB.data.nested.label, 'orig')
  assert.deepEqual(instB.data.nested.list, [1, 2])
  assert.equal(instB.data.extra.tag, 'v21')
  assert.equal(templatePage.data.nested.label, 'orig')

  // 2. Ready handshake emits instanceId from custom instanceIdKey.
  spec.lifetimes.ready.call(instA)
  assert.deepEqual(instA._events.at(-1), {
    name: 'hostready',
    detail: { hostGen: 2, instanceId: instA._hostInstanceId }
  })

  // 3. Bind, verify high-frequency normal timer frame (patch.access === undefined) forwards verbatim with ZERO extra fields.
  let genValid = true
  instA._hostBind({ gen: 2, checkGen: () => genValid, isLocked: () => false })
  instA.onLoad({ mode: 'interval' })
  assert.equal(instA._customLoaded, true)
  instA._hostActivate()
  const timerFrame = { elapsedText: '00:12.34', tick: 1 }
  instA.setData(timerFrame)
  assert.equal(instA._patches.at(-1), timerFrame, 'timer patch must be forwarded verbatim without cloning or extra fields')
  assert.deepEqual(Object.keys(instA._patches.at(-1)), ['elapsedText', 'tick'])

  // Authorization patch still injects preview fields cleanly.
  instA.setData({ access: 'allowed' })
  assert.equal(instA._patches.at(-1).hostPreview, false)
  assert.equal(instA._patches.at(-1).loadingGuard, false)

  // 4. Stale generation blocks setData & triggerEvent.
  const patchesBeforeStale = instA._patches.length
  const eventsBeforeStale = instA._events.length
  genValid = false
  instA.setData({ elapsedText: '00:99.99' })
  instA.triggerEvent('hostback', { hostGen: 2 })
  assert.equal(instA._patches.length, patchesBeforeStale)
  assert.equal(instA._events.length, eventsBeforeStale)

  // 5. Detached tears down and blocks subsequent setData & triggerEvent even if checkGen were true.
  genValid = true
  spec.lifetimes.detached.call(instA)
  assert.equal(instA._hostDetached, true)
  assert.equal(instA._unloaded, true)
  assert.equal(instA._customUnloadCount, 1)
  instA.setData({ elapsedText: '01:00.00' })
  instA.triggerEvent('hostswitch', { targetMode: 'session' })
  assert.equal(instA._patches.length, patchesBeforeStale)
  assert.equal(instA._events.length, eventsBeforeStale)

  // 6. registerEmbeddedMode preserves Component -> Page -> module registration order.
  const compSnap = snapshotDescriptor(global, 'Component')
  const pageSnap = snapshotDescriptor(global, 'Page')
  t.after(() => {
    restoreDescriptor(compSnap)
    restoreDescriptor(pageSnap)
  })
  let compCount = 0
  let pageCount = 0
  global.Component = () => { compCount++ }
  global.Page = () => { pageCount++ }
  assert.equal(registerEmbeddedMode(templatePage, { instanceIdKey: '_hostInstanceId' }), 'component')
  assert.equal(compCount, 1)
  assert.equal(pageCount, 0)

  delete global.Component
  assert.equal(registerEmbeddedMode(templatePage, { instanceIdKey: '_hostInstanceId' }), 'page')
  assert.equal(pageCount, 1)

  delete global.Page
  assert.equal(registerEmbeddedMode(templatePage, { instanceIdKey: '_hostInstanceId' }), 'module')
})


// --- v2.0.21 Stage 3 Targeted P2 Fixes Regression Tests ---

test('v2.0.21 P2-01 活动第三模式同时缺少 _hostTeardown 与 onUnload 时同步拒绝切回 session 与子模式直切且零副作用', async t => {
  const env = mountHostWithThirdMode(t, { autoReady: true })
  await flushAll()
  const { host } = env

  assert.equal(host.switchToMode('interval'), true)
  const child = env.getIntervalChild()
  assert.ok(child && host._activeChild === child)

  const origTeardown = child._hostTeardown
  const origOnUnload = child.onUnload
  child._hostTeardown = undefined
  child.onUnload = undefined

  // Plant a legitimate pending handoff ticket to verify rejected switch causes zero handoff disturbance.
  const liveAuth = getAssistantAuthSession()
  assert.ok(liveAuth)
  const plantedTicket = issueModeHandoff({
    fromMode: 'interval',
    targetMode: 'send-off',
    sessionGeneration: liveAuth.sessionGeneration
  })
  assert.ok(plantedTicket)

  const detail = { hostGen: host.getHostGen(), instanceId: child._hostInstanceId }
  const genBefore = host.getHostGen()
  const setDataBefore = env.hostSetDataCalls.length

  assert.equal(host.switchToMode('session', { detail }), false)
  assert.equal(host.switchToSession({ detail }), false)
  assert.equal(host.switchToMode('drill', { detail }), false)

  assert.equal(host.getActiveMode(), 'interval')
  assert.equal(host._activeChild, child)
  assert.equal(host.getHostGen(), genBefore)
  assert.equal(host.isLocked(), false)
  assert.equal(host._mountTimer, null)
  assert.equal(host._backTimer, null)
  assert.equal(host._pendingHandoff, null)
  assert.equal(env.hostSetDataCalls.length, setDataBefore)

  // Planted handoff ticket & auth session must remain intact.
  assert.equal(getAssistantAuthSession(), liveAuth)
  const proof = consumeModeHandoffWithSession('send-off', {
    ticket: plantedTicket,
    sessionGeneration: liveAuth.sessionGeneration
  })
  assert.ok(proof && proof.ticket === plantedTicket)

  // Restoring teardown contract allows clean switch back to session.
  child._hostTeardown = origTeardown
  child.onUnload = origOnUnload
  assert.equal(host.switchToSession({ detail }), true)
  assert.equal(host.getActiveMode(), 'session')
  assert.equal(child._unloaded, true)
})

test('v2.0.21 P2-02 第三模式 canSwitchFrom 与 verifyChildBack/_verifyHostBack 拒绝 Promise/thenable 及非约定真值', async t => {
  await t.test('canSwitchFrom_rejects_promise_and_non_boolean_truthy', async st => {
    let guardReturn = false
    const env = mountHostWithThirdMode(st, {
      autoReady: true,
      intervalSpecOverrides: {
        canSwitchFrom: () => guardReturn
      }
    })
    await flushAll()
    const { host } = env
    assert.equal(host.switchToMode('interval'), true)
    const child = env.getIntervalChild()
    const detail = { hostGen: host.getHostGen(), instanceId: child._hostInstanceId }
    const genBefore = host.getHostGen()
    const setDataBefore = env.hostSetDataCalls.length

    const invalidReturns = [
      Promise.resolve(false),
      Promise.resolve(true),
      { then() {} },
      'yes',
      1,
      {},
      [],
      false,
      null,
      undefined
    ]
    for (const val of invalidReturns) {
      guardReturn = val
      assert.equal(host.switchToMode('session', { detail }), false, 'session switch must reject non-strict-true guard')
      assert.equal(host.switchToMode('drill', { detail }), false, 'child switch must reject non-strict-true guard')
    }
    assert.equal(host.getActiveMode(), 'interval')
    assert.equal(host.getHostGen(), genBefore)
    assert.equal(host.isLocked(), false)
    assert.equal(env.hostSetDataCalls.length, setDataBefore)

    // Strict synchronous boolean true is allowed.
    guardReturn = true
    assert.equal(host.switchToMode('session', { detail }), true)
    assert.equal(host.getActiveMode(), 'session')
  })

  await t.test('verifyChildBack_and_instance_verifyHostBack_reject_thenable', async st => {
    let specVerifyReturn = false
    const env = mountHostWithThirdMode(st, {
      autoReady: true,
      intervalSpecOverrides: {
        verifyChildBack: () => specVerifyReturn
      }
    })
    await flushAll()
    const { host } = env
    assert.equal(host.switchToMode('interval'), true)
    const child = env.getIntervalChild()
    const detail = { hostGen: host.getHostGen(), instanceId: child._hostInstanceId }
    const thenableFn = () => {}
    thenableFn.then = () => {}

    for (const badApproval of [Promise.resolve(false), Promise.resolve(true), { then() {} }, thenableFn, 'ok', 1, [], new Date(), false, null]) {
      specVerifyReturn = badApproval
      assert.equal(host.handleChildBack({ detail }), false)
      assert.equal(host.isLocked(), false)
      assert.equal(child._leavingAssistant, false)
    }
    assert.equal(env.wx.routes.length, 0)

    // Plain synchronous non-thenable approval object is accepted.
    const backCalls = []
    env.wx.navigateBack = opts => { backCalls.push(opts); opts?.fail?.({ errMsg: 'fail' }) }
    specVerifyReturn = { leaveGen: 1 }
    assert.equal(host.handleChildBack({ detail }), true)
    assert.equal(backCalls.length, 1)
    assert.equal(host.isLocked(), false)
    assert.equal(child._leavingAssistant, false)
  })

  await t.test('instance_verifyHostBack_rejects_promise_and_thenable', async st => {
    const env = mountHostWithThirdMode(st, { autoReady: true })
    await flushAll()
    const { host } = env
    assert.equal(host.switchToMode('interval'), true)
    const child = env.getIntervalChild()
    const detail = { hostGen: host.getHostGen(), instanceId: child._hostInstanceId }

    child._verifyHostBack = () => Promise.resolve(false)
    assert.equal(host.handleChildBack({ detail }), false)
    assert.equal(host.isLocked(), false)
    assert.equal(child._leavingAssistant, false)

    child._verifyHostBack = () => ({ then() {} })
    assert.equal(host.handleChildBack({ detail }), false)
    assert.equal(host.isLocked(), false)
    assert.equal(child._leavingAssistant, false)
    assert.equal(env.wx.routes.length, 0)
  })
})

test('v2.0.21 P2-03 第三模式 prepareChildBack/_prepareHostBack 同步抛错防卡死：复位离开态、安全恢复且可继续交互', async t => {
  await t.test('spec_prepareChildBack_throw_resets_and_recovers', async st => {
    let shouldThrowPrepare = true
    let shouldThrowRecover = false
    const recoverCalls = []
    const env = mountHostWithThirdMode(st, {
      autoReady: true,
      intervalSpecOverrides: {
        verifyChildBack: () => ({ token: 'ok' }),
        prepareChildBack() {
          if (shouldThrowPrepare) throw new Error('prepare boom')
        },
        recoverChildBack(child, approval, state) {
          recoverCalls.push({ child, approval, state })
          if (shouldThrowRecover) throw new Error('recover boom')
        }
      }
    })
    await flushAll()
    const { host } = env
    assert.equal(host.switchToMode('interval'), true)
    const child = env.getIntervalChild()
    const detail = { hostGen: host.getHostGen(), instanceId: child._hostInstanceId }

    // 1. prepareChildBack throws -> no crash, resets _leavingAssistant, invokes recoverChildBack, returns false.
    assert.equal(host.handleChildBack({ detail }), false)
    assert.equal(child._leavingAssistant, false)
    assert.equal(host.isLocked(), false)
    assert.equal(host._backTimer, null)
    assert.equal(env.wx.routes.length, 0)
    assert.equal(recoverCalls.length, 1)
    assert.deepEqual(recoverCalls[0].approval, { token: 'ok' })

    // 2. Even if recoverChildBack also throws, handleChildBack must not crash or leave state wedged.
    shouldThrowRecover = true
    assert.equal(host.handleChildBack({ detail }), false)
    assert.equal(child._leavingAssistant, false)
    assert.equal(host.isLocked(), false)
    assert.equal(recoverCalls.length, 2)

    // 3. Subsequent normal interaction (retry back & switch back to session) works cleanly.
    shouldThrowPrepare = false
    shouldThrowRecover = false
    const backCalls = []
    env.wx.navigateBack = opts => { backCalls.push(opts); opts?.fail?.({ errMsg: 'fail' }) }
    assert.equal(host.handleChildBack({ detail }), true)
    assert.equal(backCalls.length, 1)
    assert.equal(host.isLocked(), false)
    assert.equal(child._leavingAssistant, false)
    assert.equal(host.switchToSession({ detail }), true)
    assert.equal(host.getActiveMode(), 'session')
  })

  await t.test('instance_prepareHostBack_throw_resets_and_recovers', async st => {
    const env = mountHostWithThirdMode(st, {
      autoReady: true,
      intervalSpecOverrides: {
        verifyChildBack: () => true
      }
    })
    await flushAll()
    const { host } = env
    assert.equal(host.switchToMode('interval'), true)
    const child = env.getIntervalChild()
    const detail = { hostGen: host.getHostGen(), instanceId: child._hostInstanceId }

    let recoverCount = 0
    child._prepareHostBack = () => { throw new Error('instance prepare boom') }
    child._recoverHostBack = () => { recoverCount++ }

    assert.equal(host.handleChildBack({ detail }), false)
    assert.equal(child._leavingAssistant, false)
    assert.equal(host.isLocked(), false)
    assert.equal(host._backTimer, null)
    assert.equal(env.wx.routes.length, 0)
    assert.equal(recoverCount, 1)

    // Host remains operable: can still switch cleanly back to session.
    assert.equal(host.switchToSession({ detail }), true)
    assert.equal(host.getActiveMode(), 'session')
  })
})

// --- v2.2.6 Regression Tests: Atomic hostPreview Exit & Config Consistency ---

const DrillConfig = require('../../miniprogram/training-assistant/core/drill-config')
const DrillEngine = require('../../miniprogram/training-assistant/core/drill-engine')
const { openDrillStore } = require('../../miniprogram/training-assistant/storage/drill-store')

function replayDrillChildFrames(child) {
  const baseSpec = buildDrillComponentSpec(drillPageDef)
  const state = structuredClone({
    ...baseSpec.data,
    embedded: true,
    hostGen: child.data.hostGen
  })
  const frames = []
  for (let i = 0; i < child._patches.length; i++) {
    const patch = child._patches[i]
    applyPatch(state, structuredClone(patch))
    frames.push({ index: i, patch, state: structuredClone(state) })
  }
  return frames
}

function seedNonDefaultDrillConfig(child, { withAthlete = false } = {}) {
  // 400m / 1:00 / 2道 · 10人 (5+5) + custom countdownSec=5
  child.onOpenDistanceModal()
  child.onDistanceInput({ detail: { value: '400' } })
  child.onConfirmDistanceModal()
  child.onSetPeriod({ currentTarget: { dataset: { value: 60000 } } })
  child.onChangeSwimmerCount({ currentTarget: { dataset: { delta: 1 } } }) // lane 1: 4 -> 5
  child.onAddLane() // lane 2 copies 5 swimmers -> 2道 · 10人
  child.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 5 } } })
  assert.equal(child.data.idleConfig.activeSet.distanceMeters, 400)
  assert.equal(child.data.idleConfig.activeSet.periodMs, 60000)
  assert.equal(child.data.idleConfig.laneCount, 2)
  assert.equal(child.data.v2LaneSwimmerMeta, '2道 · 10人')
  assert.equal(child.data.v2PeriodCompactText, '1:00')
  assert.equal(child.data.v2FormulaLeft, '400m × 10趟 · 1:00')
  assert.equal(child.data.v2CustomDistanceActive, true)
  if (withAthlete) {
    child.onSelectConfigLane({ currentTarget: { dataset: { lane: 1 } } })
    return child.onOpenRoster({ currentTarget: { dataset: { slot: 1 } } })
      .then(() => child.onChooseSwimmerForSlot({ currentTarget: { dataset: { id: 'sw-zhang' } } }))
  }
  return Promise.resolve()
}

function assertReal400mFrame(state, label) {
  assert.equal(state.hostPreview, false, `${label}: hostPreview must be false`)
  assert.equal(state.access, 'allowed', `${label}: access must be allowed`)
  assert.equal(state.phase, 'IDLE', `${label}: phase must be IDLE`)
  assert.equal(state.loadingGuard, false, `${label}: loadingGuard must be false`)
  assert.ok(state.idleConfig, `${label}: idleConfig must be present`)
  assert.equal(state.idleConfig.activeSet.distanceMeters, 400, `${label}: distance must be 400m`)
  assert.equal(state.idleConfig.activeSet.periodMs, 60000, `${label}: period must be 60000ms (1:00)`)
  assert.equal(state.idleConfig.laneCount, 2, `${label}: laneCount must be 2`)
  const totalSwimmers = state.idleConfig.lanes.reduce((sum, l) => sum + l.swimmerCount, 0)
  assert.equal(totalSwimmers, 10, `${label}: total swimmers must be 10`)
  assert.equal(state.v2LaneSwimmerMeta, '2道 · 10人', `${label}: v2LaneSwimmerMeta mismatch`)
  assert.equal(state.v2PeriodCompactText, '1:00', `${label}: v2PeriodCompactText mismatch`)
  assert.equal(state.v2FormulaLeft, '400m × 10趟 · 1:00', `${label}: v2FormulaLeft mismatch`)
  assert.equal(state.v2FormulaMain, '400m × 10趟 · 每 01:00 出发', `${label}: v2FormulaMain mismatch`)
  assert.equal(state.v2FormulaMeta, '2道 · 10人', `${label}: v2FormulaMeta mismatch`)
  assert.equal(state.v2CustomDistanceActive, true, `${label}: v2CustomDistanceActive mismatch`)
  assert.equal(state.v2HasCustomDot, true, `${label}: v2HasCustomDot must reflect custom countdown`)
}

function assertZeroDefaultOperableFrames(frames, label) {
  const operableFrames = frames.filter(f => f.state.hostPreview === false)
  assert.ok(operableFrames.length >= 1, `${label}: must reach at least one hostPreview=false frame`)
  for (const f of frames) {
    if (f.state.hostPreview !== false) {
      assert.notEqual(
        f.state.idleConfig?.activeSet?.distanceMeters,
        400,
        `${label} frame#${f.index}: preview frame must never leak saved 400m distance`
      )
      assert.notEqual(
        f.state.idleConfig?.laneCount,
        2,
        `${label} frame#${f.index}: preview frame must never leak saved 2 lanes`
      )
      assert.doesNotMatch(
        JSON.stringify(f.state),
        /400m ×|2道 · 10人|张三/,
        `${label} frame#${f.index}: preview frame must never leak saved config or athlete name`
      )
    } else {
      assert.notEqual(
        f.state.v2FormulaLeft,
        '50m × 10趟 · 1:30',
        `${label} frame#${f.index}: must never expose default 50m/1:30 while hostPreview=false`
      )
      assert.notEqual(
        f.state.v2LaneSwimmerMeta,
        '1道 · 4人',
        `${label} frame#${f.index}: must never expose default 1道·4人 while hostPreview=false`
      )
    }
  }
  return operableFrames[0]
}

function assertColdRecoveryFrames(frames, phase) {
  assert.ok(frames.length > 1)
  for (const { state } of frames.slice(0, -1)) {
    assert.equal(state.hostPreview, true)
    assert.equal(state.phase, 'IDLE')
    assert.equal(state.pausePanel.visible, false)
    assert.equal(state.pausePanel.frozenTimeText, '')
    assert.equal(state.settlement.visible, false)
    assert.deepEqual(state.settlement.matrices, [])
    assert.deepEqual(state.settlement.recentLogs, [])
    assert.deepEqual(state.focusLane.rows, [])
    assert.equal(state.clockPanel.mainText, '00:00.00')
    if (state.idleConfig) {
      assert.equal(state.idleConfig.activeSet.distanceMeters, 50)
      assert.equal(state.idleConfig.laneCount, 1)
      assert.equal(state.v2FormulaLeft, '50m × 10趟 · 1:30')
    }
    assert.doesNotMatch(JSON.stringify(state), /400m ×|2道 · 10人|00:12\.34|00:07\.89/)
  }
  const { patch, state } = frames.at(-1)
  assert.equal(patch.hostPreview, false)
  assert.equal(patch.phase, phase)
  assert.equal(patch.pausePanel.visible, phase === 'PAUSED')
  assert.equal(patch.settlement.visible, phase === 'FINISHED')
  assert.equal(state.access, 'allowed')
  assert.equal(state.idleConfig, null)
  assert.equal(state.v2FormulaLeft, '')
}

for (const relay of [true, false]) {
  test('v2.2.6 P1-03 / P2-01: PAUSED 冷恢复单帧提交，' + (relay ? '有效交接' : '异步验权'), async t => {
    const env = mountHost(t, { autoReady: false })
    await flushAll()
    const store = openDrillStore(env.wx, OWNER_A)
    const config = DrillConfig.updateSet(DrillConfig.createDefaultConfig(), 0, { distanceMeters: 400 })
    config.countdownSec = 0
    const session = DrillEngine.createDrillSession({ id: 'cold-paused', owner: OWNER_A, config, wallNow: WALL - 12340 })
    assert.equal(store.begin(session).ok, true)
    assert.equal(DrillEngine.recordTouch(session, { time: 7890, wall: WALL - 4450 }, { laneNo: 1, slotNo: 1 }).ok, true)
    assert.equal(DrillEngine.pauseSession(session, { activeMs: 12340, wallNow: WALL }).ok, true)
    assert.equal(store.save(session).ok, true)
    store.close()

    assert.equal(env.hostPage.onOpenDrill(), true)
    const child = env.getChild()
    if (!relay) clearModeHandoff()
    env.fireReady(child)
    assert.equal(child._relayedAuthActive, relay)
    assert.equal(child.data.hostPreview, !relay)
    if (relay) assertColdRecoveryFrames(replayDrillChildFrames(child), 'PAUSED')

    const publish = t.mock.method(child, '_publish')
    await flushAll()
    assert.equal(publish.mock.callCount(), 1, 'no synchronous publication from empty athlete verification')
    if (!relay) assertColdRecoveryFrames(replayDrillChildFrames(child), 'PAUSED')
    assert.notEqual(child._session, session)
    assert.equal(child._session.state.id, session.state.id)
    assert.equal(child._session.records.length, 1)
    assert.equal(child.data.pausePanel.visible, true)
    assert.equal(child.data.pausePanel.frozenTimeText, '00:12.34')
  })
}

test('v2.2.6 P0-01 / P0-03: 有效交接 session -> drill 在云端复核挂起期首帧原子呈现真实配置，且首帧 +5s/切距/加道/开赛所见即所操', async t => {
  const roster = [{ _id: 'sw-zhang', name: '张三', teamId: 't-1', swimmerNo: '01', status: 'active' }]
  const env = mountHost(t, { wxOpts: { owner: OWNER_A, role: 'coach', teamIds: ['t-1'], roster } })
  await flushAll()

  // Seed non-default saved config with bound athlete and switch back to session.
  assert.equal(env.hostPage.onOpenDrill(), true)
  await flushAll()
  const seedChild = env.getChild()
  await seedNonDefaultDrillConfig(seedChild, { withAthlete: true })
  assert.match(JSON.stringify(seedChild.data), /张三/)
  seedChild.onSwitchToTestTimer()
  await flushAll()

  // Hold background getUserContext cloud re-verification response before switching session -> drill.
  const origCallFunction = env.wx.cloud.callFunction
  const deferredCloud = []
  env.wx.cloud.callFunction = req => {
    if (req.name === 'getUserContext') {
      deferredCloud.push(req)
      return
    }
    return origCallFunction.call(env.wx.cloud, req)
  }

  // 1. P0-01 + P0-03 (+5s / distance / add lane) BEFORE cloud re-verification resolves.
  assert.equal(env.hostPage.onOpenDrill(), true)
  assert.equal(deferredCloud.length, 1, 'background cloud re-verification must stay pending')
  const child1 = env.getChild()
  assert.ok(child1 && child1._relayedAuthActive === true)

  const frames1 = replayDrillChildFrames(child1)
  const firstOperable1 = assertZeroDefaultOperableFrames(frames1, 'P0-01 session->drill')
  assertReal400mFrame(firstOperable1.state, 'P0-01 first operable frame')
  assert.equal(
    JSON.stringify(firstOperable1.state).includes('张三'),
    false,
    'bound athlete name must remain redacted until background cloud verification completes'
  )
  // Ensure _hostActivate did NOT emit a redundant bare { hostPreview: false } trailing patch.
  const lastPatch1 = child1._patches.at(-1)
  assert.deepEqual(
    Object.keys(lastPatch1).length > 1 && lastPatch1.hostPreview === false,
    true,
    'hostPreview: false must be atomically committed together with formal viewModel/V2 patch'
  )

  // P0-03: immediately tap +5s while cloud re-verification is still frozen.
  child1.onAdjustPeriod({ currentTarget: { dataset: { delta: 5000 } } })
  assert.equal(child1.data.idleConfig.activeSet.periodMs, 65000)
  assert.equal(child1.data.v2PeriodCompactText, '1:05')
  assert.equal(child1.data.v2FormulaLeft, '400m × 10趟 · 1:05')
  assert.equal(child1.data.idleConfig.activeSet.distanceMeters, 400)
  assert.equal(child1.data.v2LaneSwimmerMeta, '2道 · 10人')

  // Immediately tap distance (200m) and add lane (3道) — exact match with screen & memory _config.
  child1.onSetDistance({ currentTarget: { dataset: { value: 200 } } })
  child1.onAddLane()
  assert.equal(child1.data.idleConfig.activeSet.distanceMeters, 200)
  assert.equal(child1.data.idleConfig.laneCount, 3)
  assert.equal(child1.data.v2LaneSwimmerMeta, '3道 · 15人')
  assert.equal(child1.data.v2FormulaLeft, '200m × 10趟 · 1:05')
  assert.equal(child1._config.sets[0].periodMs, 65000)
  assert.equal(child1._config.sets[0].distanceMeters, 200)
  assert.equal(child1._config.lanes.length, 3)

  // Restore 400m / 1:00 / 2道 · 10人 and resolve deferred cloud re-verify cleanly.
  child1.onRemoveLane()
  child1.onSelectConfigLane({ currentTarget: { dataset: { lane: 1 } } })
  child1.onOpenDistanceModal()
  child1.onDistanceInput({ detail: { value: '400' } })
  child1.onConfirmDistanceModal()
  child1.onSetPeriod({ currentTarget: { dataset: { value: 60000 } } })
  env.wx.cloud.callFunction = origCallFunction
  while (deferredCloud.length) origCallFunction.call(env.wx.cloud, deferredCloud.shift())
  await flushAll()
  assertReal400mFrame(child1.data, 'P0-01 post-reverify')
  assert.match(JSON.stringify(child1.data), /张三/, 'cloud verification should reveal verified athlete name')

  // 2. P0-03: immediate onStartDrill on the very first operable frame (while cloud re-verify is frozen).
  child1.onSwitchToTestTimer()
  await flushAll()
  env.wx.cloud.callFunction = req => {
    if (req.name === 'getUserContext') {
      deferredCloud.push(req)
      return
    }
    return origCallFunction.call(env.wx.cloud, req)
  }
  assert.equal(env.hostPage.onOpenDrill(), true)
  assert.equal(deferredCloud.length, 1)
  const child2 = env.getChild()
  const frames2 = replayDrillChildFrames(child2)
  assertReal400mFrame(assertZeroDefaultOperableFrames(frames2, 'P0-01 start-drill switch').state, 'P0-01 pre-start')

  child2.onStartDrill()
  assert.ok(child2._session, 'onStartDrill must start session directly on first operable frame')
  assert.equal(child2._session.state.config.sets[0].distanceMeters, 400)
  assert.equal(child2._session.state.config.sets[0].periodMs, 60000)
  assert.equal(child2._session.state.config.lanes.length, 2)
  assert.equal(child2._session.state.config.lanes.reduce((s, l) => s + l.swimmerCount, 0), 10)
  assert.equal(child2._session.state.config.countdownSec, 5)

  env.wx.cloud.callFunction = origCallFunction
  while (deferredCloud.length) origCallFunction.call(env.wx.cloud, deferredCloud.shift())
  await flushAll()
  assert.equal(child2._session.state.config.sets[0].distanceMeters, 400)
  assert.equal(child2._session.state.config.sets[0].periodMs, 60000)
})

test('v2.2.6 P0-02: 无有效交接、交接过期、后台延迟 ready 与切后台回前台异步验权均在退出 hostPreview 同帧呈现真实配置', async t => {
  await t.test('P0-02a_no_valid_handoff_async_auth', async st => {
    const env = mountHost(st, { autoReady: false, wxOpts: { owner: OWNER_A, role: 'coach', teamIds: ['t-1'] } })
    await flushAll()
    assert.equal(env.hostPage.onOpenDrill(), true)
    env.fireReady()
    await flushAll()
    await seedNonDefaultDrillConfig(env.getChild())
    env.getChild().onSwitchToTestTimer()
    await flushAll()

    // Switch to drill, then revoke/clear handoff session BEFORE ready fires so no valid relay exists.
    assert.equal(env.hostPage.onOpenDrill(), true)
    const child = env.getChild()
    clearModeHandoff()
    env.fireReady(child)
    assert.equal(child._hostActivated, true)
    assert.equal(child._relayedAuthActive, false)
    assert.equal(child.data.hostPreview, true, 'must stay in hostPreview while access=checking')

    await flushAll()
    const frames = replayDrillChildFrames(child)
    const firstOperable = assertZeroDefaultOperableFrames(frames, 'P0-02a no handoff')
    assertReal400mFrame(firstOperable.state, 'P0-02a first operable')
    assertReal400mFrame(child.data, 'P0-02a final')
  })

  await t.test('P0-02b_expired_handoff_async_auth', async st => {
    const env = mountHost(st, { autoReady: false, wxOpts: { owner: OWNER_A, role: 'coach', teamIds: ['t-1'] } })
    await flushAll()
    assert.equal(env.hostPage.onOpenDrill(), true)
    env.fireReady()
    await flushAll()
    await seedNonDefaultDrillConfig(env.getChild())
    env.getChild().onSwitchToTestTimer()
    await flushAll()

    // Issue handoff via onOpenDrill, then advance wall clock past TTL (while mount watchdog is paused/before ready).
    assert.equal(env.hostPage.onOpenDrill(), true)
    const child = env.getChild()
    clearTimeout(env.hostPage._host._mountTimer)
    env.hostPage._host._mountTimer = null
    st.mock.timers.setTime(Date.now() + AUTH_SESSION_TTL_MS + 1000)
    env.fireReady(child)
    assert.equal(child._hostActivated, true)
    assert.equal(child._relayedAuthActive, false)
    assert.equal(child.data.hostPreview, true, 'expired handoff must stay in hostPreview until async auth completes')

    await flushAll()
    const frames = replayDrillChildFrames(child)
    const firstOperable = assertZeroDefaultOperableFrames(frames, 'P0-02b expired handoff')
    assertReal400mFrame(firstOperable.state, 'P0-02b first operable')
    assertReal400mFrame(child.data, 'P0-02b final')
  })

  await t.test('P0-02c_delayed_ready_in_background_then_foreground', async st => {
    const env = mountHost(st, { autoReady: false, wxOpts: { owner: OWNER_A, role: 'coach', teamIds: ['t-1'] } })
    await flushAll()
    assert.equal(env.hostPage.onOpenDrill(), true)
    env.fireReady()
    await flushAll()
    await seedNonDefaultDrillConfig(env.getChild())
    env.getChild().onSwitchToTestTimer()
    await flushAll()

    assert.equal(env.hostPage.onOpenDrill(), true)
    const child = env.getChild()
    env.hostPage.onHide()
    env.fireReady(child)
    assert.equal(child._hostBound, false)
    env.hostPage.onShow()
    assert.equal(child._hostBound, true)
    assert.equal(child._hostActivated, true)
    assert.equal(child.data.hostPreview, true)

    await flushAll()
    const frames = replayDrillChildFrames(child)
    const firstOperable = assertZeroDefaultOperableFrames(frames, 'P0-02c delayed ready')
    assertReal400mFrame(firstOperable.state, 'P0-02c first operable')
    assertReal400mFrame(child.data, 'P0-02c final')
  })

  await t.test('P0-02d_foreground_resume_after_onHide_while_activated', async st => {
    const env = mountHost(st, { wxOpts: { owner: OWNER_A, role: 'coach', teamIds: ['t-1'] } })
    await flushAll()
    assert.equal(env.hostPage.onOpenDrill(), true)
    await flushAll()
    const child = env.getChild()
    await seedNonDefaultDrillConfig(child)

    // Hide while embedded drill is active, then resume foreground (triggers async re-auth while _hostActivated===true).
    const patchIdxBeforeHide = child._patches.length
    env.hostPage.onHide()
    assert.equal(child.data.hostPreview, true)
    assert.equal(child.data.access, 'checking')
    assert.equal(child._hostActivated, true)

    env.hostPage.onShow()
    assert.equal(child.data.hostPreview, true)
    await flushAll()

    const resumeFrames = replayDrillChildFrames(child).slice(patchIdxBeforeHide)
    const firstResumeOperable = assertZeroDefaultOperableFrames(resumeFrames, 'P0-02d foreground resume')
    assertReal400mFrame(firstResumeOperable.state, 'P0-02d first operable after resume')
    assertReal400mFrame(child.data, 'P0-02d final')
  })
})

test('v2.2.6 边界与安全回归: 默认配置一致、冷恢复/写保护错误、mode-controller 钩子回退/销毁静默、跨俱乐部与无权拦截', async t => {
  // 1. Saved config identical to default config still atomically exits hostPreview=false on both P0-01 and P0-02.
  await t.test('default_equal_saved_config_exits_hostPreview_cleanly', async st => {
    const env = mountHost(st, { wxOpts: { owner: OWNER_A, role: 'coach', teamIds: ['t-1'] } })
    await flushAll()
    assert.equal(env.hostPage.onOpenDrill(), true)
    await flushAll()
    const child0 = env.getChild()
    // Explicitly persist exact default config into preferences.
    child0._savePreferences()
    child0.onSwitchToTestTimer()
    await flushAll()

    // P0-01 path with default-equal saved config.
    assert.equal(env.hostPage.onOpenDrill(), true)
    const child1 = env.getChild()
    assert.equal(child1.data.hostPreview, false)
    assert.equal(child1.data.access, 'allowed')
    assert.equal(child1.data.v2FormulaLeft, '50m × 10趟 · 1:30')
    assert.equal(child1.data.v2LaneSwimmerMeta, '1道 · 4人')
    await flushAll()

    // P0-02 path (onHide -> onShow) with default-equal saved config.
    env.hostPage.onHide()
    assert.equal(child1.data.hostPreview, true)
    env.hostPage.onShow()
    assert.equal(child1.data.hostPreview, true)
    await flushAll()
    assert.equal(child1.data.hostPreview, false)
    assert.equal(child1.data.access, 'allowed')
    assert.equal(child1.data.v2FormulaLeft, '50m × 10趟 · 1:30')
  })

  // 2. Cold recovery (PAUSED & FINISHED) and storage protection fault never flash default IDLE on exit.
  await t.test('cold_recovery_and_storage_fault_exit_without_default_idle_flash', async st => {
    const env = mountHost(st, { wxOpts: { owner: OWNER_A, role: 'coach', teamIds: ['t-1'] } })
    await flushAll()
    assert.equal(env.hostPage.onOpenDrill(), true)
    await flushAll()
    const child = env.getChild()
    await seedNonDefaultDrillConfig(child)
    child.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
    child.onStartDrill()
    env.advance(5000)
    child.onPause()
    assert.equal(child.data.phase, 'PAUSED')

    // Hide and resume while PAUSED snapshot is in memory & store (P0-02 path).
    const idxBeforeHide = child._patches.length
    env.hostPage.onHide()
    assert.equal(child.data.hostPreview, true)
    env.hostPage.onShow()
    await flushAll()
    const resumedFrames = replayDrillChildFrames(child).slice(idxBeforeHide)
    const firstResumeOperable = resumedFrames.find(f => f.state.hostPreview === false)
    assert.ok(firstResumeOperable)
    assert.equal(firstResumeOperable.state.phase, 'PAUSED', 'PAUSED recovery must exit directly to PAUSED, never IDLE')
    assert.equal(firstResumeOperable.state.pausePanel.visible, true)
    assert.equal(firstResumeOperable.state.idleConfig, null)

    // Finish session (persisted FINISHED archive pending retire/return) -> detach & remount via P0-01 handoff!
    child.onRequestFinish()
    child.onConfirmFinish()
    assert.equal(child.data.phase, 'FINISHED')
    const savedMemory = new Map(env.wx.memory)
    child.onReturnToSetup()
    child.onSwitchToTestTimer()
    await flushAll()

    // Restore persisted FINISHED snapshot into storage before P0-01 session -> drill switch!
    env.wx.memory.clear()
    for (const [k, v] of savedMemory.entries()) env.wx.memory.set(k, v)
    assert.equal(env.hostPage.onOpenDrill(), true)
    const childFin = env.getChild()
    const finFrames = replayDrillChildFrames(childFin)
    assertColdRecoveryFrames(finFrames, 'FINISHED')
    const firstFinOperable = finFrames.find(f => f.state.hostPreview === false)
    assert.ok(firstFinOperable)
    assert.equal(firstFinOperable.state.phase, 'FINISHED', 'FINISHED cold recovery must exit directly to FINISHED')
    assert.equal(firstFinOperable.state.settlement.visible, true)
    assert.equal(firstFinOperable.state.idleConfig, null)
    assert.equal(finFrames.some(f => f.state.hostPreview === false && f.state.phase === 'IDLE'), false)

    // Corrupt store review fault: exit preview directly with storageError & unsavedBanner=true (never silent default IDLE).
    await flushAll()
    childFin.onReturnToSetup()
    childFin.onSwitchToTestTimer()
    await flushAll()
    const drillScopePrefix = 'yyj:training-assistant:send-off:v1:coach-A:club-A:'
    env.wx.memory.set(drillScopePrefix + 'a', '{corrupt-json')
    env.wx.memory.set(drillScopePrefix + 'b', '{corrupt-json')

    assert.equal(env.hostPage.onOpenDrill(), true)
    const childErr = env.getChild()
    const errFrames = replayDrillChildFrames(childErr)
    const firstErrOperable = errFrames.find(f => f.state.hostPreview === false)
    assert.ok(firstErrOperable)
    assert.equal(firstErrOperable.state.access, 'allowed')
    assert.equal(firstErrOperable.state.unsavedBanner, true, 'storage fault must show unsavedBanner on first operable frame')
    assert.ok(firstErrOperable.state.storageError.length > 0, 'storage fault must show storageError on first operable frame')
  })

  // 3. mode-controller _hostActivate hook contract: fallback when absent/false, zero setData when unloaded/detached/stale/hidden.
  await t.test('mode_controller_hostActivate_hook_fallback_and_lifecycle_guards', () => {
    const { buildEmbeddedComponentSpec } = modeControllerMod

    // (a) Hook absent -> default setData({ hostPreview: false }).
    const noHookSpec = buildEmbeddedComponentSpec({
      data: { access: 'checking' },
      onLoad() {},
      onShow() { this.setData({ access: 'allowed' }) }
    })
    const instNoHook = createDrillInstance(noHookSpec, { embedded: true, hostGen: 1 })
    noHookSpec.lifetimes.ready.call(instNoHook)
    instNoHook._hostBind({ gen: 1, checkGen: () => true, isLocked: () => false })
    instNoHook.onLoad()
    instNoHook.onShow()
    assert.equal(instNoHook.data.hostPreview, true)
    const beforeNoHook = instNoHook._patches.length
    instNoHook._hostActivate()
    assert.equal(instNoHook.data.hostPreview, false)
    assert.equal(instNoHook._patches.length, beforeNoHook + 1)
    assert.deepEqual(instNoHook._patches.at(-1), { hostPreview: false })

    // (b) Hook returns false -> falls back to setData({ hostPreview: false }).
    let hookCalls = 0
    const falseHookSpec = buildEmbeddedComponentSpec({
      data: { access: 'checking' },
      onLoad() {},
      onShow() { this.setData({ access: 'allowed' }) },
      _onHostActivate() { hookCalls++; return false }
    })
    const instFalseHook = createDrillInstance(falseHookSpec, { embedded: true, hostGen: 1 })
    falseHookSpec.lifetimes.ready.call(instFalseHook)
    instFalseHook._hostBind({ gen: 1, checkGen: () => true, isLocked: () => false })
    instFalseHook.onLoad()
    instFalseHook.onShow()
    instFalseHook._hostActivate()
    assert.equal(hookCalls, 1)
    assert.equal(instFalseHook.data.hostPreview, false)

    // (c) Detached / unloaded / stale gen / hidden (_visible === false) -> strictly 0 setData on _hostActivate().
    let validGen = true
    const guardSpec = buildEmbeddedComponentSpec({
      data: { access: 'checking' },
      onLoad() {},
      onShow() { this._visible = true; this.setData({ access: 'allowed' }) },
      _onHostActivate() { return false }
    })
    const instStale = createDrillInstance(guardSpec, { embedded: true, hostGen: 1 })
    guardSpec.lifetimes.ready.call(instStale)
    instStale._hostBind({ gen: 1, checkGen: () => validGen, isLocked: () => false })
    instStale.data.access = 'allowed'
    validGen = false
    const stalePatches = instStale._patches.length
    instStale._hostActivate()
    assert.equal(instStale._hostActivated, false, 'stale gen must not activate')
    assert.equal(instStale._patches.length, stalePatches)

    validGen = true
    instStale._visible = false
    instStale._hostActivate()
    assert.equal(instStale._hostActivated, false)
    assert.equal(instStale._patches.length, stalePatches, 'hidden instance must emit 0 setData on _hostActivate')
    instStale.onShow()
    assert.equal(instStale.data.hostPreview, true)
    instStale._hostActivate()
    assert.equal(instStale._hostActivated, true)
    assert.equal(instStale.data.hostPreview, false)

    guardSpec.lifetimes.detached.call(instStale)
    const detachedPatches = instStale._patches.length
    instStale._visible = true
    instStale._hostActivate()
    assert.equal(instStale._patches.length, detachedPatches, 'detached instance must emit 0 setData on _hostActivate')
  })

  await t.test('mode_controller_setData_wrapper_conflicting_hostPreview_priority', () => {
    const { buildEmbeddedComponentSpec } = modeControllerMod
    const spec = buildEmbeddedComponentSpec({
      data: { access: 'checking', tick: 0 },
      onLoad() {},
      onShow() { this._visible = true }
    })
    const inst = createDrillInstance(spec, { embedded: true, hostGen: 1 })
    spec.lifetimes.ready.call(inst)
    inst._hostBind({ gen: 1, checkGen: () => true, isLocked: () => false })
    inst.onLoad()
    inst.onShow()

    // (b) Unactivated (!this._hostActivated): explicit hostPreview: false MUST be overridden to true
    // both when paired with access: 'allowed' and when sent standalone without access.
    assert.equal(inst._hostActivated, false)
    assert.equal(inst.data.hostPreview, true)

    inst.setData({ access: 'allowed', hostPreview: false })
    assert.equal(inst.data.access, 'allowed')
    assert.equal(inst.data.hostPreview, true, 'unactivated { access: allowed, hostPreview: false } must stay in hostPreview')
    assert.equal(inst._patches.at(-1).hostPreview, true)

    inst.setData({ hostPreview: false })
    assert.equal(inst.data.hostPreview, true, 'unactivated bare { hostPreview: false } must stay in hostPreview')
    assert.equal(inst._patches.at(-1).hostPreview, true)

    // Activate cleanly -> now _hostActivated === true and access === 'allowed'.
    inst._hostActivate()
    assert.equal(inst._hostActivated, true)
    assert.equal(inst.data.hostPreview, false)

    // (a) Activated: { access: 'checking', hostPreview: false } and subsequent bare { hostPreview: false }
    // while data.access === 'checking' MUST force hostPreview: true.
    inst.setData({ access: 'checking', hostPreview: false })
    assert.equal(inst.data.access, 'checking')
    assert.equal(inst.data.hostPreview, true, 'activated { access: checking, hostPreview: false } must stay in hostPreview')
    assert.equal(inst._patches.at(-1).hostPreview, true)

    inst.setData({ hostPreview: false })
    assert.equal(inst.data.hostPreview, true, 'activated bare { hostPreview: false } while checking must stay in hostPreview')
    assert.equal(inst._patches.at(-1).hostPreview, true)

    // (c) Activated + access === 'allowed': manual hostPreview: true stays true; explicit hostPreview: false exits cleanly.
    inst.setData({ access: 'allowed', hostPreview: true })
    assert.equal(inst.data.access, 'allowed')
    assert.equal(inst.data.hostPreview, true, 'activated { access: allowed, hostPreview: true } must preserve manual preview')
    assert.equal(inst._patches.at(-1).hostPreview, true)

    inst.setData({ access: 'allowed', hostPreview: false })
    assert.equal(inst.data.hostPreview, false, 'activated { access: allowed, hostPreview: false } must exit hostPreview')
    assert.equal(inst._patches.at(-1).hostPreview, false)

    inst.setData({ hostPreview: true })
    assert.equal(inst.data.hostPreview, true, 'activated bare { hostPreview: true } must preserve manual preview')

    inst.setData({ hostPreview: false })
    assert.equal(inst.data.hostPreview, false, 'activated bare { hostPreview: false } while allowed must exit hostPreview')

    // Normal high-frequency timer patch (no access, no hostPreview) still forwards verbatim.
    const timerPatch = { tick: 42 }
    inst.setData(timerPatch)
    assert.equal(inst._patches.at(-1), timerPatch)

    spec.lifetimes.detached.call(inst)
  })

  for (const scenario of ['club-B', 'club-B-live', 'denied', 'network', 'error']) {
    await t.test('P1-02 俱乐部 A 直接验权 -> ' + scenario, async st => {
      const roster = [{ _id: 'sw-zhang', name: '张三', teamId: 't-1', status: 'active' }]
      const env = mountHost(st, { wxOpts: { teamIds: ['t-1'], roster } })
      await flushAll()
      assert.equal(env.hostPage.onOpenDrill(), true)
      await flushAll()
      const child = env.getChild()
      await seedNonDefaultDrillConfig(child, { withAthlete: true })
      child.onOpenPeriodModal()
      child.onClosePeriodModal()
      assert.equal(child.data.periodModalPreview, '01:00.000')
      child._preferencesError = '俱乐部 A 旧存储告警'
      child._publish(true)
      assert.equal(child.data.unsavedBanner, true)
      assert.match(JSON.stringify(child.data), /张三/)

      const start = child._patches.length
      const live = scenario === 'club-B-live'
      const switchingClub = scenario === 'club-B' || live
      if (!live) env.hostPage.onHide()
      const ownerB = { account: OWNER_A.account, scope: OWNER_B.scope }
      if (switchingClub) {
        const store = openDrillStore(env.wx, ownerB)
        const config = DrillConfig.updateSet(DrillConfig.createDefaultConfig(), 0, { distanceMeters: 200, periodMs: 75000 })
        assert.equal(store.savePreferences({ config }).ok, true)
        store.close()
        Object.assign(env.wx.state, { owner: ownerB, teamIds: ['t-B'], roster: [] })
      } else if (scenario === 'denied') {
        env.wx.state.role = 'parent'
      } else if (scenario === 'network') {
        // The real adapter maps transport failures to unknown.
        env.wx.cloud.callFunction = req => Promise.resolve().then(() => req.fail({ errMsg: 'offline' }))
      } else {
        child._verifyAuthorization = loadIsolatedModule('pages/drill/drill', {
          'adapters/club-roster': { authorize: async () => ({ status: 'error' }) }
        })._verifyAuthorization
      }
      if (live) {
        await child.onVerify()
      } else {
        env.hostPage.onShow()
        assert.equal(child.data.hostPreview, true)
      }
      await flushAll()

      const frames = replayDrillChildFrames(child).slice(start)
      const exit = frames.findIndex(f => f.state.hostPreview === false)
      assert.ok(exit > 0)
      for (const { state } of frames) {
        assert.equal(state.unsavedBanner, false)
        assert.equal(state.storageError, '')
        assert.equal(state.distanceInput, '')
        assert.equal(state.rosterTeamId, '')
        assert.deepEqual(state.teamOptions, [])
        assert.equal(state.periodModalPreview, drillPageDef.data.periodModalPreview)
        assert.doesNotMatch(JSON.stringify(state), /400m ×|2道 · 10人|张三|sw-zhang|旧存储告警/)
      }
      for (const { state } of frames.slice(0, exit)) {
        assert.equal(state.hostPreview, true)
        assert.equal(state.access, 'checking')
        assert.equal(state.guardVisible, false)
      }
      if (switchingClub) {
        assert.equal(exit, frames.length - 1)
        assert.deepEqual(child._owner, ownerB)
        const { patch } = frames[exit]
        assert.equal(patch.access, 'allowed')
        assert.equal(patch.idleConfig.activeSet.distanceMeters, 200)
        assert.equal(patch.v2FormulaLeft, '200m × 10趟 · 1:15')
        assert.equal(patch.guardVisible, false)
      } else {
        for (const { state } of frames.slice(exit)) {
          assert.equal(state.hostPreview, false)
          assert.equal(state.access, scenario === 'network' ? 'unknown' : scenario)
          assert.equal(state.guardVisible, true)
          assert.match(state.accessNote, scenario === 'denied' ? /仅当前俱乐部管理员和教练/ : /身份待核验/)
          assert.equal(state.idleConfig, null)
          assert.equal(state.v2FormulaLeft, '')
        }
      }
    })
  }

  // 4. Cross-club, personal mode, and unprivileged account isolation on background resume.
  await t.test('cross_club_personal_and_denied_isolation_on_preview_exit', async st => {
    const roster = [{ _id: 'sw-zhang', name: '张三', teamId: 't-1', swimmerNo: '01', status: 'active' }]
    const env = mountHost(st, { wxOpts: { owner: OWNER_A, role: 'coach', teamIds: ['t-1'], roster } })
    await flushAll()
    assert.equal(env.hostPage.onOpenDrill(), true)
    await flushAll()
    const child = env.getChild()
    await seedNonDefaultDrillConfig(child, { withAthlete: true })
    assert.match(JSON.stringify(child.data), /张三/)

    // Switch to personal mode while hidden -> returning to foreground must exit into denied guard with zero leak.
    const idxBeforePersonal = child._patches.length
    env.hostPage.onHide()
    env.wx.state.currentMode = 'personal'
    env.hostPage.onShow()
    await flushAll()
    const personalFrames = replayDrillChildFrames(child).slice(idxBeforePersonal)
    const firstPersonalExit = personalFrames.find(f => f.state.hostPreview === false)
    assert.ok(firstPersonalExit)
    assert.equal(firstPersonalExit.state.access, 'denied')
    assert.equal(firstPersonalExit.state.guardVisible, true)
    assert.equal(firstPersonalExit.state.idleConfig, null)
    for (const f of personalFrames) {
      assert.notEqual(f.state.idleConfig?.activeSet?.distanceMeters, 400)
      assert.notEqual(f.state.idleConfig?.laneCount, 2)
      assert.doesNotMatch(JSON.stringify(f.state), /400m ×|2道 · 10人|张三/)
    }

    // Switch to club-B coach while hidden -> zero club-A config/name leak; displays club-B clean defaults.
    env.hostPage.onHide()
    env.wx.state.currentMode = 'club'
    env.wx.state.owner = OWNER_B
    env.wx.state.teamIds = ['t-B']
    env.wx.state.roster = []
    const idxBeforeClubB = child._patches.length
    env.hostPage.onShow()
    await flushAll()
    const clubBFrames = replayDrillChildFrames(child).slice(idxBeforeClubB)
    for (const f of clubBFrames) {
      assert.notEqual(f.state.idleConfig?.activeSet?.distanceMeters, 400)
      assert.notEqual(f.state.idleConfig?.laneCount, 2)
      assert.doesNotMatch(JSON.stringify(f.state), /400m ×|2道 · 10人|张三/)
    }
    assert.equal(child._owner.scope, OWNER_B.scope)
    assert.equal(child.data.hostPreview, false)
    assert.equal(child.data.access, 'allowed')
    assert.equal(child.data.v2LaneSwimmerMeta, '1道 · 4人')
  })
})
