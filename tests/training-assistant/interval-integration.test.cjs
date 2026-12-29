'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

const timerPage = require('../../miniprogram/training-assistant/pages/session/test-timer')
const drillPageDef = require('../../miniprogram/training-assistant/pages/drill/drill')
const intervalPageDef = require('../../miniprogram/training-assistant/interval/interval')
const { createModeHost, DEFAULT_MODE_SPECS } = require('../../miniprogram/training-assistant/adapters/mode-host')
const { buildDrillComponentSpec, buildEmbeddedComponentSpec } = require('../../miniprogram/training-assistant/adapters/mode-controller')
const { clearModeHandoff, getAssistantAuthSession } = require('../../miniprogram/training-assistant/adapters/mode-handoff')
const { measurePatchBytes } = require('../../miniprogram/training-assistant/interval/interval-view')

const TA_ROOT = path.join(__dirname, '../../miniprogram/training-assistant')
const WALL = Date.UTC(2026, 11, 27, 11, 0, 0)
const OWNER_A = { account: 'coach-A', scope: 'club-A' }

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

function createRealHostWx({ owner = OWNER_A, role = 'coach', teamIds = ['t-1', 't-2'] } = {}) {
  const memory = new Map()
  const routes = []
  const toasts = []
  const calls = []
  const state = { owner, role, currentMode: 'club', clubStatus: 'active', teamIds }

  return {
    memory, routes, toasts, calls, state,
    env: { USER_DATA_PATH: 'wxfile://usr' },
    getWindowInfo: () => ({ windowWidth: 375, windowHeight: 667, statusBarHeight: 20 }),
    getMenuButtonBoundingClientRect: () => ({ top: 24, height: 32, bottom: 56, left: 280 }),
    setKeepScreenOn() {},
    vibrateShort() {},
    showToast({ title }) { toasts.push(title) },
    showModal(opts) { opts?.success?.({ confirm: false }) },
    navigateTo(opts) { routes.push({ api: 'navigateTo', url: opts?.url }); opts?.success?.(); opts?.complete?.() },
    redirectTo(opts) { routes.push({ api: 'redirectTo', url: opts?.url }); opts?.success?.(); opts?.complete?.() },
    reLaunch(opts) { routes.push({ api: 'reLaunch', url: opts?.url }); opts?.success?.(); opts?.complete?.() },
    navigateBack(opts) { routes.push({ api: 'navigateBack', delta: opts?.delta }); opts?.success?.(); opts?.complete?.() },
    setClipboardData({ data, success }) { success?.(data) },
    onNetworkStatusChange() {},
    offNetworkStatusChange() {},
    onAudioInterruptionBegin() {},
    offAudioInterruptionBegin() {},
    onAudioInterruptionEnd() {},
    offAudioInterruptionEnd() {},
    getStorageSync(k) { return memory.has(k) ? memory.get(k) : '' },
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
      return {
        onPlay() {}, onEnded() {}, onError() {}, offPlay() {}, offEnded() {}, offError() {},
        play() {}, stop() {}, destroy() {}
      }
    },
    createWebAudioContext() {
      return {
        state: 'running',
        destination: {},
        decodeAudioData(_d, ok) { ok({ sampleRate: 16000, getChannelData: () => new Float32Array(128) }) },
        createBuffer(_c, len, rate) { return { length: len, sampleRate: rate, getChannelData: () => new Float32Array(len) } },
        createBufferSource() { return { connect() {}, disconnect() {}, start() {}, stop() {} } },
        close() {}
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
          teamName: '分队 ' + id,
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
        } else {
          result = { ok: true, swimmers: [], hasMore: false, nextCursor: '', context: ctx }
        }
        Promise.resolve({ result }).then(success)
      }
    }
  }
}

function mountRealThreeModeHost(t, { autoReady = true, wxOpts = {} } = {}) {
  clearModeHandoff()
  const wxSnap = snapshotDescriptor(global, 'wx')
  const perfSnap = snapshotDescriptor(globalThis, 'performance')
  const pagesSnap = snapshotDescriptor(global, 'getCurrentPages')

  const wx = createRealHostWx(wxOpts)
  let nowMono = 0
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: WALL })
  Object.defineProperty(globalThis, 'performance', { configurable: true, value: { timeOrigin: WALL, now: () => nowMono } })
  global.wx = wx

  const drillSpec = buildDrillComponentSpec(drillPageDef)
  const intervalSpec = buildEmbeddedComponentSpec(intervalPageDef, {
    instanceIdKey: '_hostInstanceId',
    loadedKey: '_intervalLoaded',
    initialDataFactory: intervalPageDef.createIntervalInitialData,
    bindErrorMessage: 'Invalid interval mount',
    onAttached() { this._measure() }
  })

  const hostSetDataCalls = []
  let activeDrill = null
  let activeInterval = null
  let renderedMode = 'session'
  let hostPage = null
  const shellRoute = { route: 'pages/index/index' }

  function createInstance(spec, mode) {
    const inst = {
      ...spec.methods,
      data: { ...spec.data, embedded: true, hostGen: hostPage.data.hostMountGen },
      _patches: [],
      _events: [],
      setData(patch) {
        this._patches.push(patch)
        applyPatch(this.data, patch)
      },
      triggerEvent(name, detail) {
        this._events.push({ name, detail })
        if (name === 'hostready') {
          return mode === 'drill'
            ? hostPage.onHostDrillReady({ detail })
            : hostPage.onHostIntervalReady({ detail })
        }
        if (name === 'hostswitch') return hostPage.onHostModeSwitch({ detail })
        if (name === 'hostback') return hostPage.onHostChildBack({ detail })
      }
    }
    spec.lifetimes.created.call(inst)
    spec.lifetimes.attached.call(inst)
    return inst
  }

  hostPage = {
    ...timerPage,
    route: 'training-assistant/pages/session/session',
    data: structuredClone(timerPage.data),
    selectComponent(selector) {
      if (selector === '#drillHost' && this.data.activeMode === 'drill') return activeDrill
      if (selector === '#intervalHost' && this.data.activeMode === 'interval') return activeInterval
      return null
    },
    setData(patch) {
      hostSetDataCalls.push(structuredClone(patch))
      const prevMode = renderedMode
      applyPatch(this.data, patch)
      const nextMode = Object.prototype.hasOwnProperty.call(patch, 'activeMode') ? patch.activeMode : renderedMode
      renderedMode = nextMode

      if (prevMode === 'drill' && nextMode !== 'drill') {
        const departing = activeDrill
        activeDrill = null
        if (departing) drillSpec.lifetimes.detached.call(departing)
      }
      if (prevMode === 'interval' && nextMode !== 'interval') {
        const departing = activeInterval
        activeInterval = null
        if (departing) intervalSpec.lifetimes.detached.call(departing)
      }
      if (prevMode !== 'drill' && nextMode === 'drill') {
        activeDrill = createInstance(drillSpec, 'drill')
        if (autoReady) drillSpec.lifetimes.ready.call(activeDrill)
      }
      if (prevMode !== 'interval' && nextMode === 'interval') {
        activeInterval = createInstance(intervalSpec, 'interval')
        if (autoReady) intervalSpec.lifetimes.ready.call(activeInterval)
      }
    }
  }

  const pageStack = [shellRoute, hostPage]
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
    host: hostPage._host,
    hostSetDataCalls,
    getDrill: () => activeDrill,
    getInterval: () => activeInterval,
    fireReady(mode, target) {
      if (mode === 'drill') drillSpec.lifetimes.ready.call(target || activeDrill)
      if (mode === 'interval') intervalSpec.lifetimes.ready.call(target || activeInterval)
    },
    advance(ms) {
      nowMono += ms
      t.mock.timers.tick(ms)
    }
  }
}

test('interval-integration: 生产默认容器六向无闪屏互切（session ↔ drill ↔ interval 全部 6 条路径，零路由跳变）', async t => {
  assert.equal(DEFAULT_MODE_SPECS.interval.enabled, true)
  const env = mountRealThreeModeHost(t)
  await flushAll()
  const { hostPage, host, wx } = env

  assert.equal(host.getActiveMode(), 'session')
  assert.equal(hostPage.data.access, 'allowed')
  assert.ok(getAssistantAuthSession())

  // Path 1: session -> drill
  assert.equal(hostPage.onOpenDrill(), true)
  assert.equal(host.getActiveMode(), 'drill')
  const drill1 = env.getDrill()
  assert.ok(drill1 && drill1._hostBound && drill1._relayedAuthActive && drill1.data.access === 'allowed')
  await flushAll()

  // Path 2: drill -> interval (direct child-to-child!)
  drill1.onOpenInterval()
  assert.equal(host.getActiveMode(), 'interval')
  assert.equal(drill1._unloaded, true)
  const iv1 = env.getInterval()
  assert.ok(iv1 && iv1._hostBound && iv1._relayedAuthActive && iv1.data.access === 'allowed')
  assert.equal(iv1.data.hostPreview, false)
  await flushAll()

  // Path 3: interval -> drill (direct child-to-child!)
  assert.equal(iv1.onSwitchToDrill(), true)
  assert.equal(host.getActiveMode(), 'drill')
  assert.equal(iv1._unloaded, true)
  const drill2 = env.getDrill()
  assert.ok(drill2 && drill2._hostBound && drill2._relayedAuthActive && drill2.data.access === 'allowed')
  await flushAll()

  // Path 4: drill -> session
  drill2.onSwitchToTestTimer()
  assert.equal(host.getActiveMode(), 'session')
  assert.equal(drill2._unloaded, true)
  assert.equal(hostPage.data.activeMode, 'session')
  await flushAll()

  // Path 5: session -> interval
  assert.equal(hostPage.onOpenInterval(), true)
  assert.equal(host.getActiveMode(), 'interval')
  const iv2 = env.getInterval()
  assert.ok(iv2 && iv2._hostBound && iv2._relayedAuthActive && iv2.data.access === 'allowed')
  await flushAll()

  // Path 6: interval -> session
  assert.equal(iv2.onSwitchToSession(), true)
  assert.equal(host.getActiveMode(), 'session')
  assert.equal(iv2._unloaded, true)
  assert.equal(hostPage.data.activeMode, 'session')
  assert.equal(wx.routes.length, 0, 'all 6 transitions must incur strictly 0 route navigations')

  // Reject illegal targetMode on onHostModeSwitch cleanly.
  assert.equal(hostPage.onHostModeSwitch({ detail: { targetMode: 'unknown' } }), false)
  assert.equal(hostPage.onHostModeSwitch({ detail: { targetMode: '__proto__' } }), false)
})

test('interval-integration: 嵌入间歇运行期 50ms 高频帧宿主 setData === 0 且子组件补丁 < 1024B', async t => {
  const env = mountRealThreeModeHost(t)
  await flushAll()
  assert.equal(env.hostPage.onOpenInterval(), true)
  await flushAll()
  const iv = env.getInterval()
  assert.ok(iv)

  assert.equal(iv.onStartInterval(), true)
  const hostSetDataBefore = env.hostSetDataCalls.length
  iv._patches.length = 0

  for (let i = 0; i < 30; i++) {
    env.advance(50)
  }
  assert.equal(iv.onFocusTouch(), true)
  env.advance(200)

  assert.equal(env.hostSetDataCalls.length - hostSetDataBefore, 0, 'host page setData delta MUST be strictly 0 during interval ticks & touches')
  assert.ok(iv._patches.length > 0)
  for (const p of iv._patches) {
    assert.equal(Object.prototype.hasOwnProperty.call(p, 'access'), false)
    assert.ok(measurePatchBytes(p) < 1024)
  }
})

test('interval-integration: 挂载超时回滚、onLoad 抛错回滚与跨模式迟到 ready 拒绝', async t => {
  const env = mountRealThreeModeHost(t, { autoReady: false })
  await flushAll()
  const { hostPage, host } = env

  // 1. Mount timeout (2000ms) -> clean rollback to session.
  assert.equal(hostPage.onOpenInterval(), true)
  assert.equal(host.getActiveMode(), 'interval')
  const pending1 = env.getInterval()
  assert.ok(pending1)
  // Cross-mode drill ready rejected while interval pending.
  assert.equal(hostPage.onHostDrillReady({ detail: { hostGen: host.getHostGen(), instanceId: pending1._hostInstanceId } }), false)
  env.advance(2000)
  assert.equal(host.getActiveMode(), 'session')
  assert.equal(hostPage.data.activeMode, 'session')
  assert.equal(host.isLocked(), false)
  await flushAll()

  // 2. Mount exception (onLoad throws) -> clean rollback to session.
  assert.equal(hostPage.onOpenInterval(), true)
  const pending2 = env.getInterval()
  pending2.onLoad = () => { throw new Error('simulated interval mount error') }
  env.fireReady('interval', pending2)
  assert.equal(host.getActiveMode(), 'session')
  assert.equal(hostPage.data.activeMode, 'session')
  assert.equal(host.isLocked(), false)
  assert.equal(pending2._unloaded, true)
  await flushAll()

  // 3. Cross-mode late interval ready while drill is active MUST be rejected.
  assert.equal(hostPage.onOpenDrill(), true)
  const pendingDrill = env.getDrill()
  assert.equal(hostPage.onHostIntervalReady({ detail: { hostGen: host.getHostGen(), instanceId: pendingDrill._drillInstanceId } }), false)
  env.fireReady('drill', pendingDrill)
  assert.equal(host.getActiveMode(), 'drill')
})

test('interval-integration: 同步 _guardActiveLeave 拦截运行/暂停切换，_verifyHostBack 一次性强审批与返回失败恢复', async t => {
  const env = mountRealThreeModeHost(t)
  await flushAll()
  const { hostPage, host, wx } = env

  assert.equal(hostPage.onOpenInterval(), true)
  await flushAll()
  const iv = env.getInterval()

  // Start running -> switching to session/drill and pressing back MUST all be synchronously blocked.
  assert.equal(iv.onStartInterval(), true)
  assert.equal(iv.onSwitchToSession(), false)
  assert.equal(iv.onSwitchToDrill(), false)
  iv.onBack()
  assert.equal(host.getActiveMode(), 'interval')
  assert.equal(wx.routes.length, 0)

  // Pause -> still blocked until confirmed abandon / new config!
  assert.equal(iv.onPauseInterval(), true)
  assert.equal(iv.onSwitchToSession(), false)
  iv.onBack()
  assert.equal(host.getActiveMode(), 'interval')
  assert.equal(wx.routes.length, 0)

  // Confirm abandon -> returns to clean IDLE.
  iv.onPromptAbandon()
  assert.equal(iv.onConfirmAbandon(), true)
  assert.equal(iv.data.st, 'IDLE')

  // Forged hostback with wrong leaveGen MUST be rejected.
  assert.equal(hostPage.onHostChildBack({
    detail: { hostGen: host.getHostGen(), instanceId: iv._hostInstanceId, leaveGen: 999 }
  }), false)
  assert.equal(wx.routes.length, 0)

  // Real onBack when navigateBack fails -> invokes _prepareHostBack then _onHostBackFailed and recovers!
  let navFailCalls = 0
  wx.navigateBack = opts => {
    navFailCalls++
    opts?.fail?.({ errMsg: 'navigateBack:fail' })
  }
  iv.onBack()
  assert.equal(navFailCalls, 1)
  assert.equal(iv._leavingAssistant, false)
  assert.equal(host.isLocked(), false)
  assert.equal(wx.toasts.at(-1), '请再按一次返回首页。')
  assert.equal(iv._approvedHostBack, null, 'one-time approval must be consumed')

  // Replaying same leaveGen after consumption MUST fail!
  assert.equal(hostPage.onHostChildBack({
    detail: { hostGen: host.getHostGen(), instanceId: iv._hostInstanceId, leaveGen: iv._leaveGen }
  }), false)

  // After recovery, real navigateBack succeeds cleanly.
  wx.navigateBack = opts => {
    wx.routes.push({ api: 'navigateBack', delta: opts?.delta })
    opts?.success?.()
  }
  iv.onBack()
  assert.equal(wx.routes.length, 1)
  assert.equal(wx.routes[0].api, 'navigateBack')
})

test('interval-integration: 静态接入契约与三段冻结区原始字节 SHA-256 严格一致', () => {
  const sessionJson = JSON.parse(fs.readFileSync(path.join(TA_ROOT, 'pages/session/session.json'), 'utf8'))
  assert.equal(sessionJson.usingComponents['drill-panel'], '../drill/drill')
  assert.equal(sessionJson.usingComponents['interval-panel'], '../../interval/interval')

  const sessionWxml = fs.readFileSync(path.join(TA_ROOT, 'pages/session/session.wxml'), 'utf8')
  assert.match(sessionWxml, /<drill-panel[\s\S]*?bind:hostswitch="onHostModeSwitch"/)
  assert.match(sessionWxml, /<interval-panel[\s\S]*?wx:if="\{\{activeMode === 'interval'\}\}"[\s\S]*?id="intervalHost"[\s\S]*?class="ta-drill-host"[\s\S]*?bind:hostready="onHostIntervalReady"[\s\S]*?bind:hostswitch="onHostModeSwitch"[\s\S]*?bind:hostback="onHostChildBack"/)

  const drillWxml = fs.readFileSync(path.join(TA_ROOT, 'pages/drill/drill.wxml'), 'utf8')
  const drillWxss = fs.readFileSync(path.join(TA_ROOT, 'pages/drill/drill.wxss'), 'utf8')
  const wxmlLines = drillWxml.split(/\r?\n/)
  const wxssLines = drillWxss.split(/\r?\n/)

  assert.equal(
    crypto.createHash('sha256').update(wxmlLines.slice(0, 545).join('\n')).digest('hex'),
    '3d879240c185510c9e6637027e75e8cfd99c01eea5c63a337c98d166d8bea735',
    'drill.wxml L1-545 frozen zone SHA-256 must match baseline'
  )
  assert.equal(
    crypto.createHash('sha256').update(wxmlLines.slice(0, 564).join('\n')).digest('hex'),
    'b98ba1d022ee54d53a0ccb3cd586cc54560bf3e7348ade69656ad37d62766f6d',
    'drill.wxml L1-564 frozen zone SHA-256 must match baseline'
  )
  assert.equal(
    crypto.createHash('sha256').update(wxssLines.slice(0, 718).join('\n')).digest('hex'),
    'ffab894b3f65535c2c937b037e858dda2586dfecfddcda290362dd63d12f59b5',
    'drill.wxss L1-718 frozen zone SHA-256 must match baseline'
  )
})

test('v2.2.6 P0-01 / P0-03: interval -> drill 直切在云端复核挂起期首帧原子显示真实配置、首帧 +5s 与开赛一致且 50ms 零污染', async t => {
  const env = mountRealThreeModeHost(t)
  await flushAll()
  const { hostPage, host, wx } = env

  // 1. Seed non-default saved drill config (400m / 1:00 / 2道 · 10人) and switch drill -> interval.
  assert.equal(hostPage.onOpenDrill(), true)
  await flushAll()
  const drillSeed = env.getDrill()
  drillSeed.onOpenDistanceModal()
  drillSeed.onDistanceInput({ detail: { value: '400' } })
  drillSeed.onConfirmDistanceModal()
  drillSeed.onSetPeriod({ currentTarget: { dataset: { value: 60000 } } })
  drillSeed.onChangeSwimmerCount({ currentTarget: { dataset: { delta: 1 } } })
  drillSeed.onAddLane()
  drillSeed.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
  assert.equal(drillSeed.data.v2FormulaLeft, '400m × 10趟 · 1:00')
  assert.equal(drillSeed.data.v2LaneSwimmerMeta, '2道 · 10人')

  drillSeed.onOpenInterval()
  assert.equal(host.getActiveMode(), 'interval')
  await flushAll()
  const iv = env.getInterval()
  assert.ok(iv && iv.data.access === 'allowed')

  // 2. Freeze background getUserContext cloud re-verification before switching interval -> drill.
  const origCallFunction = wx.cloud.callFunction
  const deferredCloud = []
  wx.cloud.callFunction = req => {
    if (req.name === 'getUserContext') {
      deferredCloud.push(req)
      return
    }
    return origCallFunction.call(wx.cloud, req)
  }

  assert.equal(iv.onSwitchToDrill(), true)
  assert.equal(host.getActiveMode(), 'drill')
  assert.equal(deferredCloud.length, 1, 'cloud re-verify must remain frozen during first-frame check')
  const drill = env.getDrill()
  assert.ok(drill && drill._relayedAuthActive === true)

  // Replay EVERY setData patch sequentially from initial drill component data.
  const baseSpec = buildDrillComponentSpec(drillPageDef)
  const state = structuredClone({ ...baseSpec.data, embedded: true, hostGen: drill.data.hostGen })
  let firstOperable = null
  for (let i = 0; i < drill._patches.length; i++) {
    applyPatch(state, structuredClone(drill._patches[i]))
    if (state.hostPreview !== false) {
      assert.notEqual(state.idleConfig?.activeSet?.distanceMeters, 400, `frame#${i} must not leak saved 400m while in hostPreview`)
      assert.notEqual(state.idleConfig?.laneCount, 2, `frame#${i} must not leak saved 2 lanes while in hostPreview`)
      assert.doesNotMatch(JSON.stringify(state), /400m ×|2道 · 10人/, `frame#${i} must not leak saved config while in hostPreview`)
    } else {
      if (!firstOperable) firstOperable = structuredClone(state)
      assert.notEqual(state.v2FormulaLeft, '50m × 10趟 · 1:30', `frame#${i} must not flash default 50m/1:30`)
      assert.notEqual(state.v2LaneSwimmerMeta, '1道 · 4人', `frame#${i} must not flash default 1道·4人`)
    }
  }
  assert.ok(firstOperable, 'interval -> drill must exit hostPreview=false synchronously via _hostActivate')
  assert.equal(firstOperable.access, 'allowed')
  assert.equal(firstOperable.idleConfig.activeSet.distanceMeters, 400)
  assert.equal(firstOperable.idleConfig.activeSet.periodMs, 60000)
  assert.equal(firstOperable.idleConfig.laneCount, 2)
  assert.equal(firstOperable.v2LaneSwimmerMeta, '2道 · 10人')
  assert.equal(firstOperable.v2PeriodCompactText, '1:00')
  assert.equal(firstOperable.v2FormulaLeft, '400m × 10趟 · 1:00')
  assert.equal(firstOperable.v2CustomDistanceActive, true)

  // 3. P0-03: immediately click +5s and start drill BEFORE deferred cloud re-verify returns.
  drill.onAdjustPeriod({ currentTarget: { dataset: { delta: 5000 } } })
  assert.equal(drill.data.idleConfig.activeSet.periodMs, 65000)
  assert.equal(drill.data.v2PeriodCompactText, '1:05')
  assert.equal(drill.data.v2FormulaLeft, '400m × 10趟 · 1:05')

  drill.onStartDrill()
  assert.ok(drill._session)
  assert.equal(drill._session.state.config.sets[0].distanceMeters, 400)
  assert.equal(drill._session.state.config.sets[0].periodMs, 65000)
  assert.equal(drill._session.state.config.lanes.length, 2)
  assert.equal(drill._session.state.config.lanes.reduce((s, l) => s + l.swimmerCount, 0), 10)

  // Verify 50ms high-frequency ticks stay < 1024B with 0 V2/V3 keys and 0 host setData delta.
  const hostCallsBeforeTick = env.hostSetDataCalls.length
  drill._patches.length = 0
  for (let i = 0; i < 10; i++) env.advance(50)
  assert.equal(env.hostSetDataCalls.length - hostCallsBeforeTick, 0)
  assert.ok(drill._patches.length > 0)
  for (const p of drill._patches) {
    assert.ok(measurePatchBytes(p) < 1024)
    assert.equal(Object.keys(p).some(k => /^v[23]/.test(k) || k === 'hostPreview' || k === 'advancedOpen'), false)
  }
  const beforeSteady = drill._patches.length
  drill._publish()
  assert.equal(drill._patches.length, beforeSteady, 'unchanged embedded timer frame must emit 0B')
  assert.equal(env.hostSetDataCalls.length, hostCallsBeforeTick)

  wx.cloud.callFunction = origCallFunction
  while (deferredCloud.length) origCallFunction.call(wx.cloud, deferredCloud.shift())
  await flushAll()
  assert.equal(wx.routes.length, 0)
})
