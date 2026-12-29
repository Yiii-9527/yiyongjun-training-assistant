'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const intervalPageDef = require('../../miniprogram/training-assistant/interval/interval')
const { buildEmbeddedComponentSpec, registerEmbeddedMode } = require('../../miniprogram/training-assistant/adapters/mode-controller')
const {
  setAssistantAuthSession,
  getAssistantAuthSession,
  issueModeHandoff,
  clearModeHandoff,
  AUTH_SESSION_TTL_MS
} = require('../../miniprogram/training-assistant/adapters/mode-handoff')
const { measurePatchBytes } = require('../../miniprogram/training-assistant/interval/interval-view')
const { createIntervalStore } = require('../../miniprogram/training-assistant/interval/interval-store')
const { createIntervalEngine } = require('../../miniprogram/training-assistant/interval/interval-engine')

const INTERVAL_DIR = path.join(__dirname, '../../miniprogram/training-assistant/interval')
const WALL = Date.UTC(2026, 11, 27, 10, 0, 0)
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

function buildIntervalSpec() {
  return buildEmbeddedComponentSpec(intervalPageDef, {
    instanceIdKey: '_hostInstanceId',
    loadedKey: '_intervalLoaded',
    initialDataFactory: intervalPageDef.createIntervalInitialData,
    bindErrorMessage: 'Invalid interval mount',
    onAttached() {
      this._measure()
    }
  })
}

function createMockWx({
  memory = new Map(),
  owner = OWNER_A,
  role = 'coach',
  currentMode = 'club',
  clubStatus = 'active',
  teamIds = ['t-1', 't-2'],
  roster = [
    { _id: 'sw-1', name: '张三', teamId: 't-1', swimmerNo: '001', status: 'active' },
    { _id: 'sw-2', name: '李四', teamId: 't-1', swimmerNo: '002', status: 'active' },
    { _id: 'sw-3', name: '王五', teamId: 't-2', swimmerNo: '003', status: 'active' }
  ]
} = {}) {
  const toasts = []
  const clipboard = []
  const awakeLog = []
  const audioLog = { innerCreated: 0, innerDestroyed: 0, playCount: 0 }
  const calls = []
  const state = { owner, role, currentMode, clubStatus, teamIds, roster, holdGetUserContext: null, failStorage: false }

  const wx = {
    memory, toasts, clipboard, awakeLog, audioLog, calls, state,
    getWindowInfo: () => ({ windowWidth: 375, windowHeight: 667, statusBarHeight: 20 }),
    getMenuButtonBoundingClientRect: () => ({ top: 24, height: 32, bottom: 56, left: 280 }),
    setKeepScreenOn({ keepScreenOn }) { awakeLog.push(keepScreenOn) },
    vibrateShort() {},
    showToast({ title }) { toasts.push(title) },
    setClipboardData({ data, success }) { clipboard.push(data); success?.() },
    onNetworkStatusChange() {},
    offNetworkStatusChange() {},
    onAudioInterruptionBegin() {},
    offAudioInterruptionBegin() {},
    onAudioInterruptionEnd() {},
    offAudioInterruptionEnd() {},
    getStorageSync(k) { return memory.has(k) ? memory.get(k) : '' },
    setStorageSync(k, v) {
      if (state.failStorage) throw new Error('disk full')
      memory.set(k, v)
    },
    removeStorageSync(k) { memory.delete(k) },
    createInnerAudioContext() {
      audioLog.innerCreated++
      let onEnd = null
      return {
        onPlay() {},
        onEnded(fn) { onEnd = fn },
        onError() {},
        offPlay() {},
        offEnded() {},
        offError() {},
        play() { audioLog.playCount++; if (onEnd) onEnd() },
        stop() {},
        destroy() { audioLog.innerDestroyed++ }
      }
    },
    createWebAudioContext() {
      return {
        state: 'running',
        destination: {},
        decodeAudioData(_d, ok) { ok({ sampleRate: 16000, getChannelData: () => new Float32Array(100) }) },
        createBuffer(_c, len, rate) { return { length: len, sampleRate: rate, getChannelData: () => new Float32Array(len) } },
        createBufferSource() { return { connect() {}, disconnect() {}, start() {}, stop() {} } },
        close() {}
      }
    },
    cloud: {
      callFunction({ name, data, success }) {
        calls.push({ name, data })
        const respond = () => {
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
          } else if (name === 'listSwimmers') {
            const kw = (data.keyword || '').trim()
            const rows = state.roster
              .filter(r => r.teamId === data.teamId && (!kw || r.name.includes(kw) || (r.swimmerNo || '').includes(kw)))
              .map(r => ({ ...r, clubId: state.owner.scope }))
            result = { ok: true, swimmers: rows, hasMore: false, nextCursor: '', context: { ...ctx, currentTeamId: data.teamId } }
          } else if (name === 'getSwimmerDetail') {
            const found = state.roster.find(r => r._id === data.swimmerId)
            result = found
              ? { ok: true, swimmer: { ...found, clubId: state.owner.scope }, team: teams.find(t => t._id === found.teamId), context: ctx }
              : { ok: false, error: { code: 'NOT_FOUND' } }
          } else {
            result = { ok: false, error: { code: 'UNKNOWN' } }
          }
          Promise.resolve({ result }).then(success)
        }
        if (name === 'getUserContext' && state.holdGetUserContext) {
          state.holdGetUserContext.push(respond)
          return
        }
        respond()
      }
    }
  }
  return wx
}

function mountIntervalComponent(t, { wxOpts = {}, hostGen = 1, expectedHandoff = null, mode = 'interval', autoBind = true } = {}) {
  clearModeHandoff()
  const wxSnap = snapshotDescriptor(global, 'wx')
  const perfSnap = snapshotDescriptor(globalThis, 'performance')
  const wx = createMockWx(wxOpts)
  let nowMono = 0
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: WALL })
  Object.defineProperty(globalThis, 'performance', { configurable: true, value: { timeOrigin: WALL, now: () => nowMono } })
  global.wx = wx

  const spec = buildIntervalSpec()
  const inst = {
    ...spec.methods,
    data: { ...spec.data, embedded: autoBind, hostGen: autoBind ? hostGen : 0 },
    _patches: [],
    _events: [],
    setData(patch) {
      this._patches.push(patch)
      applyPatch(this.data, patch)
    },
    triggerEvent(name, detail) {
      this._events.push({ name, detail })
    }
  }

  spec.lifetimes.created.call(inst)
  spec.lifetimes.attached.call(inst)
  spec.lifetimes.ready.call(inst)

  let genValid = true
  if (autoBind) {
    inst._hostBind({ gen: hostGen, checkGen: () => genValid, isLocked: () => false, expectedHandoff })
    inst.onLoad({ mode })
    inst.onShow()
    inst._hostActivate()
  }

  t.after(() => {
    try {
      spec.lifetimes.detached.call(inst)
    } finally {
      clearModeHandoff()
      restoreDescriptor(perfSnap)
      restoreDescriptor(wxSnap)
      t.mock.timers.reset()
    }
  })

  return {
    wx,
    spec,
    inst,
    setGenValid(flag) { genValid = flag },
    detach() { spec.lifetimes.detached.call(inst) },
    advance(ms) {
      nowMono += ms
      t.mock.timers.tick(ms)
    }
  }
}

test('interval-component: 组件配置、注册契约、深拷贝实例隔离与首帧安全预览', t => {
  const json = JSON.parse(fs.readFileSync(path.join(INTERVAL_DIR, 'interval.json'), 'utf8'))
  assert.deepEqual(json, { component: true })

  const spec = buildIntervalSpec()
  const wxSnap = snapshotDescriptor(global, 'wx')
  global.wx = createMockWx()
  t.after(() => restoreDescriptor(wxSnap))

  const createRaw = props => {
    const inst = {
      ...spec.methods,
      data: { ...spec.data, embedded: true, hostGen: 2, ...props },
      _patches: [],
      _events: [],
      setData(p) { this._patches.push(p); applyPatch(this.data, p) },
      triggerEvent(name, detail) { this._events.push({ name, detail }) }
    }
    spec.lifetimes.created.call(inst)
    spec.lifetimes.attached.call(inst)
    return inst
  }

  const a = createRaw()
  const b = createRaw()
  assert.ok(Number.isSafeInteger(a._hostInstanceId) && b._hostInstanceId > a._hostInstanceId)
  assert.equal(a.data.hostPreview, true)
  assert.equal(a.data.access, 'checking')
  assert.deepEqual(a.data.ln, [])
  assert.equal(a.data.cfg, null)

  // Deep-clone isolation across instances and template.
  a.data.sum.vc = 99
  a.data.ln.push({ no: 1 })
  assert.equal(b.data.sum.vc, 0)
  assert.deepEqual(b.data.ln, [])
  assert.equal(intervalPageDef.data.sum.vc, 0)

  // Preview state blocks interactive handlers completely.
  const patchCountBefore = a._patches.length
  a.onStartInterval()
  a.onSwitchToSession()
  a.onOpenHistory()
  a.onOpenRoster()
  assert.equal(a._patches.length, patchCountBefore)
  assert.equal(a._events.length, 0)

  // Standalone / invalid route mode is blocked cleanly with zero version numbers.
  const standalone = createRaw({ embedded: false, hostGen: 0 })
  standalone.onLoad({ mode: 'interval' })
  assert.equal(standalone._modeBlocked, true)
  assert.equal(standalone.data.guardVisible, true)
  assert.doesNotMatch(standalone.data.guardDesc, /v2\.0\.|v1\./i)

  // registerEmbeddedMode order check.
  const compSnap = snapshotDescriptor(global, 'Component')
  const pageSnap = snapshotDescriptor(global, 'Page')
  t.after(() => { restoreDescriptor(compSnap); restoreDescriptor(pageSnap) })
  let compCalls = 0
  global.Component = () => { compCalls++ }
  assert.equal(registerEmbeddedMode(intervalPageDef, { instanceIdKey: '_hostInstanceId' }), 'component')
  assert.equal(compCalls, 1)
})

test('interval-component: 授权交接单次认领与剩余 TTL 严格复查（绝不重置为新 60s）', async t => {
  clearModeHandoff()
  const wxSnap = snapshotDescriptor(global, 'wx')
  const perfSnap = snapshotDescriptor(globalThis, 'performance')
  const wx = createMockWx()
  wx.state.holdGetUserContext = []
  let nowMono = 0
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: WALL })
  Object.defineProperty(globalThis, 'performance', { configurable: true, value: { timeOrigin: WALL, now: () => nowMono } })
  global.wx = wx
  t.after(() => {
    clearModeHandoff()
    restoreDescriptor(perfSnap)
    restoreDescriptor(wxSnap)
    t.mock.timers.reset()
  })

  // Establish session auth at t=0 -> expiresAt = WALL + 60000.
  const authSess = setAssistantAuthSession({
    status: 'allowed', account: OWNER_A.account, scope: OWNER_A.scope, role: 'coach',
    teamScope: ['t-1'], teams: [{ id: 't-1', name: '分队 t-1' }]
  }, { mode: 'swim-test' })
  assert.ok(authSess)

  // Advance 40s BEFORE switching to interval: only 20s remaining TTL!
  nowMono += 40000
  t.mock.timers.tick(40000)
  const ticket = issueModeHandoff({
    fromMode: 'swim-test',
    targetMode: 'interval',
    sessionGeneration: authSess.sessionGeneration
  })
  assert.ok(ticket)

  const spec = buildIntervalSpec()
  const inst = {
    ...spec.methods,
    data: { ...spec.data, embedded: true, hostGen: 1 },
    _patches: [],
    _events: [],
    setData(p) { this._patches.push(p); applyPatch(this.data, p) },
    triggerEvent(name, detail) { this._events.push({ name, detail }) }
  }
  spec.lifetimes.created.call(inst)
  spec.lifetimes.attached.call(inst)
  spec.lifetimes.ready.call(inst)
  inst._hostBind({
    gen: 1,
    checkGen: () => true,
    isLocked: () => false,
    expectedHandoff: { ticket, sessionGeneration: authSess.sessionGeneration }
  })
  inst.onLoad({ mode: 'interval' })
  inst.onShow()
  inst._hostActivate()

  // Instantly unlocked via relay, and expiresAt strictly remains original WALL + 60000 (NOT WALL + 100000!).
  assert.equal(inst._relayedAuthActive, true)
  assert.equal(inst.data.access, 'allowed')
  assert.equal(inst._handoffAuthExpiresAt, WALL + AUTH_SESSION_TTL_MS)
  assert.equal(getAssistantAuthSession().expiresAt, WALL + AUTH_SESSION_TTL_MS)

  // Start training under relayed auth, advance 19.9s -> still running.
  assert.equal(inst.onStartInterval(), true)
  nowMono += 19900
  t.mock.timers.tick(19900)
  assert.equal(inst.data.access, 'allowed')
  assert.equal(inst._engine.getState().status, 'RUNNING')

  // Advance final 100ms -> exact remaining TTL expires! Must auto-pause, stop 50ms timer, wipe UI, and block operations.
  nowMono += 100
  t.mock.timers.tick(100)
  assert.equal(inst.data.access, 'unknown')
  assert.equal(inst.data.guardVisible, true)
  assert.equal(inst._tickTimer, null)
  assert.equal(inst._engine.getState().status, 'PAUSED')
  assert.equal(inst._engine.getState().pauseReason, 'auth-unknown')
  assert.deepEqual(inst.data.ln, [])
  assert.equal(inst.onFocusTouch(), false)
  assert.equal(inst.onResumeInterval(), false)

  spec.lifetimes.detached.call(inst)
})

test('interval-component: personal/游客/家长/运动员/停用俱乐部/无执教队伍全阻断（含按人数生成）', async t => {
  const cases = [
    { name: 'personal', wxOpts: { currentMode: 'personal', role: 'coach' } },
    { name: 'guest', wxOpts: { currentMode: 'club', role: 'guest', clubStatus: 'none', teamIds: [] } },
    { name: 'parent', wxOpts: { currentMode: 'club', role: 'parent', teamIds: [] } },
    { name: 'athlete', wxOpts: { currentMode: 'club', role: 'athlete', teamIds: [] } },
    { name: 'disabled-club', wxOpts: { currentMode: 'club', role: 'coach', clubStatus: 'disabled' } },
    { name: 'coach-no-teams', wxOpts: { currentMode: 'club', role: 'coach', teamIds: [] } }
  ]

  for (const tc of cases) {
    await t.test(tc.name, async st => {
      const env = mountIntervalComponent(st, { wxOpts: tc.wxOpts })
      await flushAll()
      assert.equal(env.inst.data.access, 'denied')
      assert.equal(env.inst.data.guardVisible, true)
      assert.equal(env.inst.data.cfg, null)
      assert.deepEqual(env.inst.data.ln, [])
      assert.equal(env.inst._store, null)
      assert.doesNotMatch(env.inst.data.guardDesc, /v2\.0\.|v1\./i)

      // Manual count generation & starting MUST all be blocked without valid authorization.
      env.inst.onChangeSwimmerCount({ currentTarget: { dataset: { delta: 2 } } })
      env.inst.onSetLaneCount({ currentTarget: { dataset: { count: 2 } } })
      assert.equal(env.inst.onStartInterval(), false)
      assert.equal(env.inst._engine, null)
      assert.equal(env.inst._tickTimer, null)
      assert.equal(env.wx.memory.size, 0)
    })
  }
})

test('interval-component: 切队/切账号/失权即停 50ms 定时器、安全暂停、停音、清敏并阻断过代异步回调', async t => {
  const env = mountIntervalComponent(t, { wxOpts: { owner: OWNER_A, role: 'coach', teamIds: ['t-1', 't-2'] } })
  await flushAll()
  const { inst, wx } = env

  // Import athlete name from roster first (targeted slot L1-S1).
  await inst.onOpenRoster({ currentTarget: { dataset: { lane: 1, slot: 'L1-S1' } } })
  assert.equal(inst.data.rosterOpen, true)
  assert.equal(inst.data.rosterTargetSlotId, 'L1-S1')
  assert.equal(await inst.onPickRosterSwimmer({ currentTarget: { dataset: { id: 'sw-1' } } }), true)
  assert.equal(inst.data.rosterOpen, false)
  assert.ok(JSON.stringify(inst.data.cfg).includes('张三'))

  // Start running training.
  assert.equal(inst.onStartInterval(), true)
  assert.ok(inst._tickTimer)
  env.advance(1000)
  assert.ok(JSON.stringify(inst.data.ln).includes('张三'))
  const oldStore = inst._store
  const oldSessionId = inst._engine.getState().sessionId

  // Trigger team scope change (drop t-1 -> only t-2) and re-verify!
  wx.state.teamIds = ['t-2']
  await inst._verifyAuthorization()
  assert.equal(inst._tickTimer, null, '50ms timer must stop immediately on team scope change')
  assert.equal(inst._engine, null, 'previous team engine must be detached and cleared')
  assert.notEqual(inst._store, oldStore, 'store must switch to new team scope')
  assert.doesNotMatch(JSON.stringify(inst.data), /张三|sw-1/, 'old team athlete name must be completely wiped from UI data')
  // Old team snapshot was safely saved as PAUSED into old store before closing!
  const oldSnap = oldStore.loadActiveSnapshot()
  assert.equal(oldSnap.ok, true)
  assert.equal(oldSnap.snapshot.sessionId, oldSessionId)
  assert.equal(oldSnap.snapshot.status, 'PAUSED')

  // Switch account to OWNER_B and verify isolation.
  wx.state.owner = OWNER_B
  await inst._verifyAuthorization()
  assert.equal(inst._owner.account, OWNER_B.account)
  assert.equal(inst.data.recovery, null)

  // Delayed async getUserContext after revocation/epoch bump must be ignored.
  wx.state.holdGetUserContext = []
  const stalePromise = inst._verifyAuthorization()
  assert.equal(wx.state.holdGetUserContext.length, 1)
  const releaseStale = wx.state.holdGetUserContext.pop()
  wx.state.holdGetUserContext = null

  // Revoke role to parent -> bumps epoch/authRound.
  wx.state.role = 'parent'
  inst._epoch++
  await inst._verifyAuthorization()
  assert.equal(inst.data.access, 'denied')
  assert.equal(inst._store, null)

  // Now release the stale earlier callback -> must be dropped cleanly.
  releaseStale()
  await stalePromise
  assert.equal(inst.data.access, 'denied')
  assert.equal(inst._store, null)
})

test('interval-component: 配置 A（个人固定休息）全流程：触壁/跳过/退水/撤销/结算/归档/导出与历史管理', async t => {
  const env = mountIntervalComponent(t)
  await flushAll()
  const { inst, wx } = env

  // Configure: Config A, 1 lane, 2 reps, 50m, rest 10s, stagger 3s, 3 swimmers.
  inst.onSelectRestMode({ currentTarget: { dataset: { mode: 'individual' } } })
  inst.onAdjustConfig({ currentTarget: { dataset: { field: 'repetitions', value: 2 } } })
  inst.onAdjustConfig({ currentTarget: { dataset: { field: 'distanceMeters', value: 50 } } })
  inst.onAdjustConfig({ currentTarget: { dataset: { field: 'restSeconds', value: 10 } } })
  inst.onAdjustConfig({ currentTarget: { dataset: { field: 'staggerSeconds', value: 3 } } })
  inst.onChangeSwimmerCount({ currentTarget: { dataset: { delta: 1 } } }) // 2 -> 3 swimmers
  assert.equal(inst.data.cfg.activeSwimmerCount, 3)

  assert.equal(inst.onStartInterval(), true)
  assert.equal(inst.data.st, 'RUNNING')
  assert.equal(inst.data.ln[0].s[0].ph, 'SWIMMING')
  assert.equal(inst.data.ln[0].s[1].ph, 'WAITING')

  // Swimmer 1 touches at 25s via focus touch pad!
  env.advance(25000)
  assert.equal(inst.onFocusTouch(), true)
  assert.equal(inst.data.ln[0].s[0].ph, 'RESTING')
  assert.equal(inst.data.ln[0].s[0].vc, 1)

  // Undo swimmer 1 touch -> back to SWIMMING!
  assert.equal(inst.onUndoAction(), true)
  assert.equal(inst.data.ln[0].s[0].ph, 'SWIMMING')
  assert.equal(inst.data.ln[0].s[0].vc, 0)

  // Re-touch swimmer 1 at 26s.
  env.advance(1000)
  assert.equal(inst.onSwimmerTouch({ currentTarget: { dataset: { lane: 1, slot: 'L1-S1' } } }), true)
  // Skip rep 1 for swimmer 2.
  assert.equal(inst.onSkipSwimmer({ currentTarget: { dataset: { lane: 1, slot: 'L1-S2' } } }), true)
  // Withdraw swimmer 3 mid-session.
  assert.equal(inst.onWithdrawSwimmer({ currentTarget: { dataset: { lane: 1, slot: 'L1-S3' } } }), true)
  assert.equal(inst.data.ln[0].s[2].ph, 'WITHDRAWN')

  // Advance 10s rest -> swimmers 1 & 2 depart for round 2!
  env.advance(10000)
  assert.equal(inst.data.ln[0].s[0].ph, 'SWIMMING')
  assert.equal(inst.data.ln[0].s[1].ph, 'SWIMMING')

  // Finish round 2 for swimmer 1 via touch, and finish lane round for swimmer 2 -> session FINISHED!
  env.advance(24000)
  assert.equal(inst.onSwimmerTouch({ currentTarget: { dataset: { lane: 1, slot: 'L1-S1' } } }), true)
  assert.equal(inst.onFinishLaneRound({ currentTarget: { dataset: { lane: 1 } } }), true)

  assert.equal(inst.data.st, 'FINISHED')
  assert.equal(inst._tickTimer, null)
  assert.ok(inst.data.settlement)
  assert.equal(inst.data.settlement.validCount, 2)
  assert.equal(inst.data.settlement.skippedCount, 2)
  assert.equal(inst.data.settlement.totalDistanceMeters, 100)
  assert.notEqual(inst._engine.getState().sessionId, 'interval-session')

  // Save archive, copy summary, export CSV!
  assert.equal(inst.onSaveArchive(), true)
  assert.equal(inst.data.settlement.archived, true)
  const summaryText = inst.onCopySummary()
  assert.ok(typeof summaryText === 'string' && summaryText.includes('配置A·按个人触壁固定休息'))
  const csvText = inst.onExportCsv()
  assert.ok(typeof csvText === 'string' && csvText.includes('【队员汇总】') && csvText.includes('【单趟明细】'))
  assert.equal(wx.clipboard.length, 2)

  // Open history, inspect archived record, then delete and return to new config.
  inst.onOpenHistory()
  assert.equal(inst.data.historyOpen, true)
  assert.equal(inst.data.historyList.length, 1)
  const savedId = inst.data.historyList[0].sessionId
  inst.onReadHistory({ currentTarget: { dataset: { id: savedId } } })
  assert.ok(inst.data.historyDetail)
  inst.onDeleteHistory({ currentTarget: { dataset: { id: savedId } } })
  assert.equal(inst.data.historyList.length, 0)
  inst.onCloseHistory()

  assert.equal(inst.onNewConfig(), true)
  assert.equal(inst.data.st, 'IDLE')
  assert.ok(inst.data.cfg)
})

test('interval-component: 配置 B（单道统一休息）+ 后台自动暂停/前台确认恢复 + 双槽冷启动快照恢复与放弃', async t => {
  const env = mountIntervalComponent(t)
  await flushAll()
  const { inst, wx } = env

  // Configure Config B: 1 lane, 2 reps, 50m, rest 15s, stagger 2s, 2 swimmers.
  inst.onSelectRestMode({ currentTarget: { dataset: { mode: 'lane' } } })
  inst.onAdjustConfig({ currentTarget: { dataset: { field: 'repetitions', value: 2 } } })
  inst.onAdjustConfig({ currentTarget: { dataset: { field: 'restSeconds', value: 15 } } })
  inst.onAdjustConfig({ currentTarget: { dataset: { field: 'staggerSeconds', value: 2 } } })
  assert.equal(inst.onStartInterval(), true)

  // Advance 10s -> swimmer 1 touches -> WAIT_LANE (waiting for swimmer 2!).
  env.advance(10000)
  assert.equal(inst.onSwimmerTouch({ currentTarget: { dataset: { lane: 1, slot: 'L1-S1' } } }), true)
  assert.equal(inst.data.ln[0].s[0].ph, 'WAIT_LANE')
  assert.equal(inst.data.ln[0].st, 'ACTIVE')

  // Background onHide -> auto-pauses & saves dual-slot snapshot!
  inst.onHide()
  assert.equal(inst._tickTimer, null)
  assert.equal(inst._engine.getState().status, 'PAUSED')
  assert.equal(inst._engine.getState().pauseReason, 'background')
  const frozenMs = inst._engine.getState().activeMs
  assert.equal(frozenMs, 10000)

  // Spend 30s in background -> return to foreground onShow -> stays PAUSED until coach taps resume!
  env.advance(30000)
  inst.onShow()
  await flushAll()
  assert.equal(inst.data.st, 'PAUSED')
  assert.equal(inst._tickTimer, null)
  assert.equal(inst._engine.getState().activeMs, frozenMs, 'background time must NOT count into activeMs')

  // Coach resumes -> swimmer 2 touches -> unified lane rest starts (15s)!
  assert.equal(inst.onResumeInterval(), true)
  assert.equal(inst.data.st, 'RUNNING')
  assert.ok(inst._tickTimer)
  env.advance(2000)
  assert.equal(inst.onSwimmerTouch({ currentTarget: { dataset: { lane: 1, slot: 'L1-S2' } } }), true)
  assert.equal(inst.data.ln[0].st, 'REST')
  assert.equal(inst.data.ln[0].s[0].ph, 'RESTING')
  assert.equal(inst.data.ln[0].s[1].ph, 'RESTING')

  assert.equal(inst.data.modeLb, '单道统一休息')
  assert.match(inst.onCopySummary(), /配置B·全道统一休息/)

  // Cold restart into a fresh component instance with same storage -> detects unfinished snapshot!
  const memoryBackup = new Map(wx.memory)
  env.detach()

  const spec2 = buildIntervalSpec()
  const inst2 = {
    ...spec2.methods,
    data: { ...spec2.data, embedded: true, hostGen: 2 },
    _patches: [],
    _events: [],
    setData(p) { this._patches.push(p); applyPatch(this.data, p) },
    triggerEvent(name, detail) { this._events.push({ name, detail }) }
  }
  wx.memory.clear()
  for (const [k, v] of memoryBackup.entries()) wx.memory.set(k, v)
  spec2.lifetimes.created.call(inst2)
  spec2.lifetimes.attached.call(inst2)
  spec2.lifetimes.ready.call(inst2)
  inst2._hostBind({ gen: 2, checkGen: () => true, isLocked: () => false, expectedHandoff: null })
  inst2.onLoad({ mode: 'interval' })
  inst2.onShow()
  inst2._hostActivate()
  await flushAll()
  assert.ok(inst2.data.recovery && inst2.data.recovery.visible)

  // Restore snapshot -> enters PAUSED state safely.
  inst2.onRestoreRecovery()
  assert.equal(inst2.data.st, 'PAUSED')
  assert.equal(inst2.data.recovery, null)

  // Discard active session via confirm flow -> clears dual-slot snapshot.
  inst2.onPromptAbandon()
  assert.equal(inst2.data.confirmAbandon, true)
  assert.equal(inst2.onConfirmAbandon(), true)
  assert.equal(inst2.data.st, 'IDLE')
  const verifyStore = createIntervalStore({
    storage: wx,
    identity: { account: OWNER_A.account, clubId: OWNER_A.scope, role: 'coach', teamScope: ['t-1', 't-2'] }
  })
  assert.equal(verifyStore.loadActiveSnapshot().snapshot, null)
  spec2.lifetimes.detached.call(inst2)
})

function intervalEvent(dataset) {
  return { currentTarget: { dataset } }
}

function configureSync(inst, laneCount = 2, staggerSeconds = 0) {
  inst.onSelectRestMode(intervalEvent({ mode: 'all_lanes_sync' }))
  inst.onSetLaneCount(intervalEvent({ count: laneCount }))
  for (const [field, value] of Object.entries({ repetitions: 2, restSeconds: 5, staggerSeconds })) {
    inst.onAdjustConfig(intervalEvent({ field, value }))
  }
}

test('interval-component：三列休息方式与原生秒表模板，三选一持久化，非法选择不覆盖偏好', async t => {
  const { inst } = mountIntervalComponent(t)
  await flushAll()
  const wxml = fs.readFileSync(path.join(INTERVAL_DIR, 'interval.wxml'), 'utf8')
  const modes = [
    ['individual', 'isIndividual', '个人固定休息', '触壁即开始休息'],
    ['lane', 'isLaneRest', '单道统一休息', '每道末位触壁统一休息'],
    ['all_lanes_sync', 'isAllLanesSync', '全场统一休息', '全场末位触壁统一休息']
  ]
  const buttons = [...wxml.matchAll(/<button\b[^>]*data-mode="([^"]+)"[^>]*bindtap="onSelectRestMode"[^>]*>[\s\S]*?<\/button>/g)]
  assert.equal(buttons.length, 3)
  assert.match(wxml, /class="ta-v2-rest-mode-desc">\{\{v2RestModeDesc\}\}<\/text>/)
  for (const [i, [mode, flag, title, subtitle]] of modes.entries()) {
    const [button, value] = buttons[i]
    assert.equal(value, mode)
    assert.ok(button.includes('aria-selected="{{cfg.' + flag + '}}"'))
    assert.ok(button.includes('>' + title + '<') && button.includes(subtitle))
    inst.onSelectRestMode(intervalEvent({ mode }))
    assert.equal(inst.data.cfg[flag], true)
    assert.equal(inst.data.v2RestModeDesc, subtitle)
    assert.equal(modes.filter(([, key]) => inst.data.cfg[key]).length, 1)
    assert.equal(inst._store.loadPreferences().preferences.restMode, mode)
  }
  inst.onSelectRestMode(intervalEvent({ mode: 'mixed' }))
  assert.equal(inst._store.loadPreferences().preferences.restMode, 'all_lanes_sync')
  assert.match(wxml, /sw\.ph === 'SWIMMING'[^>]*class="iv-sw-live">\{\{fp && fp\.l === fl && fp\.id === sw\.id \? f : sw\.el\}\}/)
  assert.doesNotMatch(wxml, /已游.*sw\.el/)
  assert.match(wxml, /fp\.tl \+ ' '.*\+ f/)
  assert.match(wxml, /item\.tl \+ .*e\[index\]/)
})

test('interval-component C：冷启回读偏好和统一休息，恢复后暂停态原子撤销不发令', async t => {
  const wx = createMockWx()
  const store = createIntervalStore({
    storage: wx,
    identity: { account: OWNER_A.account, clubId: OWNER_A.scope, role: 'coach', teamScope: ['t-1', 't-2'] }
  })
  const cfg = {
    laneCount: 2, repetitions: 2, distanceMeters: 50, restSeconds: 5, staggerSeconds: 0,
    restMode: 'all_lanes_sync', lanes: [{ swimmerCount: 2 }, { swimmerCount: 2 }]
  }
  assert.equal(store.savePreferences(cfg).ok, true)
  const eng = createIntervalEngine(cfg)
  eng.start()
  eng.finishLaneRound({ laneNo: 1, activeMs: 2000 })
  const before = eng.getState()
  eng.finishLaneRound({ laneNo: 2, activeMs: 3000 })
  assert.equal(store.saveActiveSnapshot(eng.exportSnapshot()).ok, true)
  const { inst } = mountIntervalComponent(t, { wxOpts: { memory: wx.memory } })
  await flushAll()
  assert.equal(inst.data.cfg.isAllLanesSync, true)
  assert.match(inst.data.recovery.detail, /配置C·全场统一休息/)
  const audio = t.mock.method(inst._drillCues, 'dispatchScheduledCues')
  inst.onRestoreRecovery()
  assert.equal(inst.data.st, 'PAUSED')
  assert.equal(inst.data.modeLb, '全场统一休息')
  assert.equal(inst.onUndoAction(), true)
  assert.deepEqual(inst._engine.getState().lanes, before.lanes)
  assert.deepEqual(inst._engine.getState().records, before.records)
  assert.equal(inst._tickTimer, null)
  assert.equal(audio.mock.callCount(), 0)
})

test('interval-component C：抽屉只收尾选中道，全场休息原子撤销，末趟结算与归档导出', async t => {
  const env = mountIntervalComponent(t)
  const { inst } = env
  await flushAll()
  configureSync(inst)
  assert.equal(inst.onStartInterval(), true)
  env.advance(1000)
  assert.equal(inst.data.f, '00:01.00')
  assert.equal(inst.data.ln[0].s[1].el, '00:01.00')
  assert.equal(inst.onSwimmerTouch(intervalEvent({ lane: 1, slot: 'L1-S1' })), true)
  assert.equal(inst.onOpenManageDrawer(), true)
  inst.onSelectManageSwimmer(intervalEvent({ slot: 'L1-S1' }))
  assert.match(inst.data.manageState.selectedSummary, /本趟已处理，等待全场齐边/)
  assert.equal(inst.data.manageState.canSkip, false)
  assert.equal(inst.onManageRequestFinishLane(), true)
  assert.deepEqual(inst.data.manageConfirm.targets.map(s => [s.slotId, s.round]), [['L1-S2', 1]])
  assert.equal(inst.onManageConfirmAction(), true)
  const before = inst._engine.getState()
  assert.ok(before.lanes[1].swimmers.every(s => s.phase === 'SWIMMING'))
  assert.ok(before.lanes[0].swimmers.every(s => s.phase === 'WAIT_LANE'))
  assert.equal(inst.onOpenManageDrawer(), true)
  assert.equal(inst.data.manageState.canFinishLane, false)
  inst.onSelectManageLane(intervalEvent({ lane: 2 }))
  assert.equal(inst.onManageRequestFinishLane(), true)
  assert.equal(inst.onManageConfirmAction(), true)
  assert.ok(inst._engine.getState().lanes.every(l => l.restUntilMs === 6000))
  assert.equal(inst.onOpenManageDrawer(), true)
  assert.equal(inst.data.manageState.canFinishLane, false)
  assert.equal(inst.onManageRequestFinishLane(), false)
  inst.onCloseManageDrawer()
  assert.equal(inst.onUndoAction(), true)
  assert.deepEqual(inst._engine.getState().lanes, before.lanes)
  assert.deepEqual(inst._engine.getState().records, before.records)
  assert.equal(inst.onFinishLaneRound(intervalEvent({ lane: 2 })), true)
  env.advance(2000)
  assert.deepEqual(inst.data.u, { k: 'lane_rest', l: 0, tx: '全场休息即将结束 3.0s' })
  env.advance(3000)
  assert.ok(inst._engine.getState().lanes.every(l => l.round === 2))
  env.advance(1000)
  for (const lane of [1, 2]) {
    for (const i of [1, 2]) {
      assert.equal(inst.onSwimmerTouch(intervalEvent({ lane, slot: `L${lane}-S${i}` })), true)
    }
  }
  assert.equal(inst.data.st, 'FINISHED')
  assert.equal(inst.data.settlement.modeLabel, '配置C · 全场统一休息')
  assert.equal(inst.data.settlement.validCount, 5)
  assert.equal(inst.data.settlement.skippedCount, 3)
  assert.equal(inst.onSaveArchive(), true)
  assert.match(inst.onCopySummary(), /配置C·全场统一休息/)
  const csv = inst.onExportCsv()
  assert.match(csv, /【单趟明细】/)
  inst.onOpenHistory()
  assert.match(inst.data.historyList[0].meta, /全场统一休息/)
  inst.onReadHistory(intervalEvent({ id: inst.data.historyList[0].sessionId }))
  assert.equal(inst.data.historyDetail.modeLabel, '配置C · 全场统一休息')
  assert.match(inst.onCopySummary(), /配置C·全场统一休息/)
  assert.equal(inst.onExportCsv(), csv)
})

test('interval-component C：四道同刻发令与倒计时只播一份，错峰分开，暂停、恢复、撤销、卸载失效', async t => {
  const env = mountIntervalComponent(t)
  await flushAll()
  const { inst } = env
  configureSync(inst, 4, 2)
  const dispatch = t.mock.method(inst._drillCues, 'dispatchScheduledCues')
  const stop = t.mock.method(inst._drillCues, 'stopAll')
  const times = type => dispatch.mock.calls.flatMap(call => call.arguments[0]).filter(e => e.type === type).map(e => e.atMs)
  const go = () => times('SWIMMER_GO')
  const countdown = () => times('COUNTDOWN_TICK').filter(ms => ms >= 5000)
  assert.equal(inst.onStartInterval(), true)
  assert.deepEqual(go(), [0])
  env.advance(2000)
  assert.deepEqual(go(), [0, 2000])
  env.advance(1000)
  for (const lane of [1, 2, 3, 4]) inst.onFinishLaneRound(intervalEvent({ lane }))
  env.advance(2000)
  assert.deepEqual(countdown(), [5000])
  const stops = stop.mock.callCount()
  assert.equal(inst.onPauseInterval(), true)
  assert.ok(stop.mock.callCount() > stops)
  const paused = dispatch.mock.callCount()
  env.advance(6000)
  assert.equal(dispatch.mock.callCount(), paused)
  assert.equal(inst.onResumeInterval(), true)
  assert.equal(dispatch.mock.callCount(), paused)
  env.advance(1000)
  assert.deepEqual(countdown(), [5000, 6000])
  const oldPlan = inst._engine.getScheduledEvents()
  const beforeUndo = stop.mock.callCount()
  assert.equal(inst.onUndoAction(), true)
  assert.ok(stop.mock.callCount() > beforeUndo)
  for (let i = 0; i < 2; i++) env.advance(1000)
  inst._dispatchEngineEvents(oldPlan, 8000)
  assert.deepEqual(go(), [0, 2000])
  assert.deepEqual(countdown(), [5000, 6000])
  assert.equal(inst.onFinishLaneRound(intervalEvent({ lane: 4 })), true)
  for (let i = 0; i < 5; i++) env.advance(1000)
  assert.deepEqual(countdown().filter(ms => ms < 13000), [5000, 6000, 10000, 11000, 12000])
  env.advance(2000)
  assert.deepEqual(go(), [0, 2000, 13000, 15000])
  const beforeUnload = dispatch.mock.callCount()
  env.detach()
  env.advance(6000)
  assert.equal(dispatch.mock.callCount(), beforeUnload)
})

test('interval-component C：静音时多人同发、休息倒计时与后续发令均不调用播报出口', async t => {
  const env = mountIntervalComponent(t)
  await flushAll()
  const { inst } = env
  configureSync(inst)
  inst.onToggleSilentCue({ detail: { value: false } })
  const dispatch = t.mock.method(inst._drillCues, 'dispatchScheduledCues')
  assert.equal(inst.onStartInterval(), true)
  for (const lane of [1, 2]) inst.onFinishLaneRound(intervalEvent({ lane }))
  for (let i = 0; i < 5; i++) env.advance(1000)
  assert.ok(inst._engine.getState().lanes.every(l => l.round === 2))
  assert.equal(dispatch.mock.callCount(), 0)
})

test('interval-component: 50ms 高频补丁严格 <1024B（4道×20人压力）、稳态 0B、零 access 字段与单定时器干净释放', async t => {
  const env = mountIntervalComponent(t)
  await flushAll()
  const { inst } = env

  // Configure worst-case load: 4 lanes × 20 swimmers = 80 swimmers, Config A, stagger 1s!
  inst.onSelectRestMode({ currentTarget: { dataset: { mode: 'individual' } } })
  inst.onSetLaneCount({ currentTarget: { dataset: { count: 4 } } })
  inst.onAdjustConfig({ currentTarget: { dataset: { field: 'staggerSeconds', value: 1 } } })
  for (let laneNo = 1; laneNo <= 4; laneNo++) {
    inst.onSelectConfigLane({ currentTarget: { dataset: { lane: laneNo } } })
    for (let k = 0; k < 18; k++) {
      inst.onChangeSwimmerCount({ currentTarget: { dataset: { delta: 1 } } })
    }
    assert.equal(inst.data.cfg.activeSwimmerCount, 20)
  }

  assert.equal(inst.onStartInterval(), true)
  const firstTimer = inst._tickTimer
  assert.ok(firstTimer)

  // Calling _startTickTimer again never leaks a second concurrent interval.
  inst._startTickTimer()
  assert.ok(inst._tickTimer && inst._tickTimer !== firstTimer)

  inst._patches.length = 0
  let maxTickBytes = 0
  let highFreqFrameCount = 0

  // Run 45 consecutive 50ms frames (2.25s covering 2 full 1s stagger waves + deferred queue drain!).
  for (let i = 0; i < 45; i++) {
    const before = inst._patches.length
    env.advance(50)
    for (let j = before; j < inst._patches.length; j++) {
      const p = inst._patches[j]
      assert.equal(Object.prototype.hasOwnProperty.call(p, 'access'), false, '50ms tick patch MUST NOT carry access field')
      const bytes = measurePatchBytes(p)
      if (bytes > maxTickBytes) maxTickBytes = bytes
      highFreqFrameCount++
      assert.ok(bytes < 1024, `50ms high-frequency patch exceeded 1024B: ${bytes}B`)
    }
  }
  assert.ok(highFreqFrameCount > 0)
  assert.ok(maxTickBytes < 1024, `max 50ms patch bytes=${maxTickBytes} must be < 1024`)
  assert.equal(inst._deferredTickPatch, null, 'deferred countdown queue must drain completely within 250ms after wave')

  // Steady-state check: calling _emitViewDiff without state/time change emits 0 patches (0B).
  const countBeforeSteady = inst._patches.length
  inst._emitViewDiff({ highFreq: true })
  assert.equal(inst._patches.length, countBeforeSteady, 'steady-state view diff must skip setData (0B)')

  // Pause releases timer; resume recreates single timer; detach releases cleanly.
  assert.equal(inst.onPauseInterval(), true)
  assert.equal(inst._tickTimer, null)
  assert.equal(inst.onResumeInterval(), true)
  assert.ok(inst._tickTimer)
  env.detach()
  assert.equal(inst._tickTimer, null)
  assert.equal(inst._recheckTimer, null)
  assert.equal(inst._handoffExpiryTimer, null)
})

test('interval-component: P1-01 教练唯一执教队伍停用（teamScope 残留旧 ID 但活跃 teams 为空）即判失权清敏并阻断手动开训（不误伤 clubAdmin）', async t => {
  const env = mountIntervalComponent(t, { wxOpts: { owner: OWNER_A, role: 'coach', teamIds: ['t-1'] } })
  await flushAll()
  const { inst, wx } = env

  // Import athlete name and start running session while t-1 is active.
  await inst.onOpenRoster({ currentTarget: { dataset: { lane: 1, slot: 'L1-S1' } } })
  assert.equal(await inst.onPickRosterSwimmer({ currentTarget: { dataset: { id: 'sw-1' } } }), true)
  assert.ok(JSON.stringify(inst._draft).includes('张三'))
  assert.equal(inst.onStartInterval(), true)
  assert.ok(inst._tickTimer)
  env.advance(1000)
  assert.ok(JSON.stringify(inst.data.ln).includes('张三'))

  // Disable coach's sole team t-1 in listTeams while member.teamIds (teamScope) still retains ['t-1']!
  const origCallFunction = wx.cloud.callFunction
  wx.cloud.callFunction = function (opts) {
    if (opts.name === 'listTeams') {
      wx.calls.push({ name: opts.name, data: opts.data })
      Promise.resolve({
        result: {
          ok: true,
          teams: [{ _id: 't-1', clubId: OWNER_A.scope, teamName: '分队 t-1', status: 'disabled', disabledAt: WALL }]
        }
      }).then(opts.success)
      return
    }
    return origCallFunction.call(this, opts)
  }

  await inst._verifyAuthorization()
  assert.equal(inst.data.access, 'denied')
  assert.equal(inst.data.guardVisible, true)
  assert.equal(inst._tickTimer, null)
  assert.equal(inst._engine, null)
  assert.equal(inst._store, null)
  assert.doesNotMatch(JSON.stringify(inst.data), /张三|sw-1/)
  assert.doesNotMatch(JSON.stringify(inst._draft), /张三|sw-1/)
  // Manual swimmer count changes and starting must be strictly blocked.
  inst.onChangeSwimmerCount({ currentTarget: { dataset: { delta: 1 } } })
  assert.equal(inst.onStartInterval(), false)
  assert.equal(inst._engine, null)

  // Re-entry with disabled sole team still denies and blocks manual start.
  const spec2 = buildIntervalSpec()
  const inst2 = {
    ...spec2.methods,
    data: { ...spec2.data, embedded: true, hostGen: 2 },
    _patches: [],
    _events: [],
    setData(p) { this._patches.push(p); applyPatch(this.data, p) },
    triggerEvent(name, detail) { this._events.push({ name, detail }) }
  }
  spec2.lifetimes.created.call(inst2)
  spec2.lifetimes.attached.call(inst2)
  spec2.lifetimes.ready.call(inst2)
  inst2._hostBind({ gen: 2, checkGen: () => true, isLocked: () => false, expectedHandoff: null })
  inst2.onLoad({ mode: 'interval' })
  inst2.onShow()
  inst2._hostActivate()
  await flushAll()
  assert.equal(inst2.data.access, 'denied')
  assert.equal(inst2.onStartInterval(), false)
  spec2.lifetimes.detached.call(inst2)

  // Verify clubAdmin with empty active teams in a valid active club is NOT falsely blocked.
  wx.cloud.callFunction = origCallFunction
  wx.state.role = 'clubAdmin'
  wx.state.teamIds = []
  const specAdmin = buildIntervalSpec()
  const instAdmin = {
    ...specAdmin.methods,
    data: { ...specAdmin.data, embedded: true, hostGen: 3 },
    _patches: [],
    _events: [],
    setData(p) { this._patches.push(p); applyPatch(this.data, p) },
    triggerEvent(name, detail) { this._events.push({ name, detail }) }
  }
  specAdmin.lifetimes.created.call(instAdmin)
  specAdmin.lifetimes.attached.call(instAdmin)
  specAdmin.lifetimes.ready.call(instAdmin)
  instAdmin._hostBind({ gen: 3, checkGen: () => true, isLocked: () => false, expectedHandoff: null })
  instAdmin.onLoad({ mode: 'interval' })
  instAdmin.onShow()
  instAdmin._hostActivate()
  await flushAll()
  assert.equal(instAdmin.data.access, 'allowed')
  assert.equal(instAdmin.data.guardVisible, false)
  assert.equal(instAdmin.onStartInterval(), true)
  specAdmin.lifetimes.detached.call(instAdmin)
})

test('interval-component: P1-02 名单读取期间权限变更错误即时冻结访问、清空旧名单与导入姓名并触发重验（关闭弹窗不可开训）', async t => {
  const env = mountIntervalComponent(t, { wxOpts: { owner: OWNER_A, role: 'coach', teamIds: ['t-1'] } })
  await flushAll()
  const { inst, wx } = env

  // Load initial roster and bind 张三 into slot L1-S1, then open slot L1-S2 before revocation.
  await inst.onOpenRoster({ currentTarget: { dataset: { lane: 1, slot: 'L1-S1' } } })
  assert.equal(inst.data.rosterOpen, true)
  assert.ok(inst.data.rosterRows.length >= 2)
  assert.equal(await inst.onPickRosterSwimmer({ currentTarget: { dataset: { id: 'sw-1' } } }), true)
  assert.ok(JSON.stringify(inst._draft).includes('张三'))

  await inst.onOpenRoster({ currentTarget: { dataset: { lane: 1, slot: 'L1-S2' } } })
  assert.equal(inst.data.rosterOpen, true)
  assert.equal(inst.data.rosterTargetSlotId, 'L1-S2')

  // Revoke coach permission in backend right before searching roster again.
  wx.state.role = 'parent'
  const getUserCtxBefore = wx.calls.filter(c => c.name === 'getUserContext').length
  await inst.onSearchRoster()

  // Immediately frozen — must NOT stay allowed or retain old roster / imported names / locked slot.
  assert.notEqual(inst.data.access, 'allowed')
  assert.equal(inst.data.guardVisible, true)
  assert.equal(inst.data.rosterOpen, false)
  assert.equal(inst._rosterTarget, null)
  assert.equal(inst.data.rosterTargetSlotId, '')
  assert.deepEqual(inst._rosterRows, [])
  assert.deepEqual(inst.data.rosterRows, [])
  assert.doesNotMatch(JSON.stringify(inst.data), /张三|李四|sw-1|sw-2/)
  assert.doesNotMatch(JSON.stringify(inst._draft), /张三|李四|sw-1|sw-2/)

  // Closing modal must NOT allow starting training.
  inst.onCloseRoster()
  assert.equal(inst.onStartInterval(), false)
  assert.equal(inst._engine, null)

  // Re-verification was triggered and converges to denied.
  await flushAll()
  assert.ok(wx.calls.filter(c => c.name === 'getUserContext').length > getUserCtxBefore + 1)
  assert.equal(inst.data.access, 'denied')
  assert.equal(inst._store, null)
  assert.equal(inst.onStartInterval(), false)
})

test('interval-component: P1-03 训练中断网进入 PAUSED+unknown 后支持确认安全退出（已保存保留快照 / 未确认失败可重试或放弃退出），且严禁放通计时', async t => {
  const env = mountIntervalComponent(t)
  const { inst, wx } = env

  let netListener = null
  const modals = []
  let nextModalConfirm = false
  wx.onNetworkStatusChange = fn => { netListener = fn }
  wx.offNetworkStatusChange = () => { netListener = null }
  wx.showModal = opts => {
    modals.push(opts)
    opts.success?.({ confirm: nextModalConfirm })
  }

  // Re-bind network listener cleanly on show.
  inst.onHide()
  inst.onShow()
  await flushAll()
  assert.equal(typeof netListener, 'function')

  // Case A: Saved paused snapshot during network drop -> confirmed safe exit preserves disk snapshot.
  assert.equal(inst.onStartInterval(), true)
  env.advance(5000)
  const activeSessionId = inst._engine.getState().sessionId
  netListener({ isConnected: false })

  assert.equal(inst.data.access, 'unknown')
  assert.equal(inst.data.guardVisible, true)
  assert.equal(inst._tickTimer, null)
  assert.equal(inst._engine.getState().status, 'PAUSED')
  assert.equal(inst._storeProtected, false)

  // Sensitive actions remain strictly blocked in unknown state.
  assert.equal(inst.onResumeInterval(), false)
  assert.equal(inst.onFocusTouch(), false)
  assert.equal(inst.onSwimmerTouch({ currentTarget: { dataset: { lane: 1, slot: 'L1-S1' } } }), false)
  assert.equal(inst.onSwitchToSession(), false)
  assert.equal(inst.onSwitchToDrill(), false)
  inst.onOpenRoster()
  assert.equal(inst.data.rosterOpen, false)

  // Cancel modal -> does NOT emit hostback.
  const eventsBefore = inst._events.length
  nextModalConfirm = false
  inst.onBack()
  assert.equal(modals.length, 1)
  assert.equal(inst._events.length, eventsBefore)

  // Confirm modal -> emits hostback with valid one-time approval and preserves saved disk snapshot!
  nextModalConfirm = true
  inst.onBack()
  assert.equal(modals.length, 2)
  const backEv1 = inst._events.at(-1)
  assert.equal(backEv1.name, 'hostback')
  const approval1 = inst._verifyHostBack(backEv1.detail)
  assert.ok(approval1 && typeof approval1 === 'object')
  const checkStore = createIntervalStore({
    storage: wx,
    identity: { account: OWNER_A.account, clubId: OWNER_A.scope, role: 'coach', teamScope: ['t-1', 't-2'] }
  })
  const savedSnap = checkStore.loadActiveSnapshot()
  assert.equal(savedSnap.ok, true)
  assert.equal(savedSnap.snapshot.sessionId, activeSessionId)
  assert.equal(savedSnap.snapshot.status, 'PAUSED')

  // Case B: Unconfirmed save failure during offline pause -> can retry save or confirm abandon & exit.
  netListener({ isConnected: true })
  await flushAll()
  assert.equal(inst.data.access, 'allowed')
  assert.equal(inst.onResumeInterval(), true)
  env.advance(2000)

  wx.state.failStorage = true
  netListener({ isConnected: false })
  assert.equal(inst.data.access, 'unknown')
  assert.equal(inst._storeProtected, true)
  assert.ok(inst.data.storageError)
  assert.equal(inst._engine.getState().status, 'PAUSED')

  // First click back -> choose cancel ("重试保存") while storage still fails -> stays protected, no hostback.
  const eventsBeforeFailBack = inst._events.length
  nextModalConfirm = false
  inst.onBack()
  assert.equal(inst._events.length, eventsBeforeFailBack)
  assert.equal(inst._storeProtected, true)

  // Second click back -> choose confirm ("放弃退出") -> clears runtime state and emits valid hostback!
  nextModalConfirm = true
  inst.onBack()
  assert.equal(inst._engine, null)
  assert.equal(inst._storeProtected, false)
  const backEv2 = inst._events.at(-1)
  assert.equal(backEv2.name, 'hostback')
  const approval2 = inst._verifyHostBack(backEv2.detail)
  assert.ok(approval2 && typeof approval2 === 'object')
})

test('interval-component: P1-04 焦点触壁严格锁定所选队员，非 SWIMMING 态拒绝提交且绝不串记到其他游进队员', async t => {
  const env = mountIntervalComponent(t)
  await flushAll()
  const { inst, wx } = env

  // 1 lane, 2 reps, 50m, rest 15s, stagger 5s, 2 swimmers.
  inst.onSelectRestMode({ currentTarget: { dataset: { mode: 'individual' } } })
  inst.onAdjustConfig({ currentTarget: { dataset: { field: 'repetitions', value: 2 } } })
  inst.onAdjustConfig({ currentTarget: { dataset: { field: 'restSeconds', value: 15 } } })
  inst.onAdjustConfig({ currentTarget: { dataset: { field: 'staggerSeconds', value: 5 } } })
  assert.equal(inst.onStartInterval(), true)

  // At t=1000ms: 1号 (L1-S1) is SWIMMING, 2号 (L1-S2) is still WAITING!
  env.advance(1000)
  assert.equal(inst.data.ln[0].s[0].ph, 'SWIMMING')
  assert.equal(inst.data.ln[0].s[1].ph, 'WAITING')

  // Explicitly focus 2号 and tap focus touch -> MUST reject without crediting 1号!
  inst.onSelectFocus({ currentTarget: { dataset: { lane: 1, slot: 'L1-S2' } } })
  assert.equal(inst.data.fid, 'L1-S2')
  assert.equal(inst.data.fnm, '2号')
  assert.equal(inst.onFocusTouch(), false)
  assert.match(wx.toasts.at(-1) || '', /尚未出发/)
  assert.equal(inst._engine.getState().records.length, 0)
  assert.equal(inst.data.ln[0].s[0].ph, 'SWIMMING')
  assert.equal(inst.data.ln[0].s[0].vc, 0)

  // Wait until 2号 departs (t=6000ms -> SWIMMING), then focus touch credits 2号 (not 1号).
  env.advance(5000)
  assert.equal(inst.data.ln[0].s[1].ph, 'SWIMMING')
  assert.equal(inst.onFocusTouch(), true)
  const recs = inst._engine.getState().records
  assert.equal(recs.length, 1)
  assert.equal(recs[0].slotId, 'L1-S2')
  assert.equal(inst.data.ln[0].s[0].ph, 'SWIMMING')
  assert.equal(inst.data.ln[0].s[1].ph, 'RESTING')

  // Tapping focus touch again while 2号 is RESTING and 1号 is SWIMMING MUST still reject!
  assert.equal(inst.onFocusTouch(), false)
  assert.match(wx.toasts.at(-1) || '', /休息/)
  assert.equal(inst._engine.getState().records.length, 1)
  assert.equal(inst.data.ln[0].s[0].vc, 0)
})

test('interval-component: P1-05 4道×20人连续4趟触壁存盘与归档 UTF-8 体积远低于 1MB，且归档去撤销栈、可正常恢复与超限写前拦截', async t => {
  const { restoreFromSnapshot } = require('../../miniprogram/training-assistant/interval/interval-engine')
  const env = mountIntervalComponent(t)
  await flushAll()
  const { inst, wx } = env

  // Enforce WeChat's real 1MB single-key UTF-8 storage cap!
  const ONE_MB = 1024 * 1024
  const origSetStorage = wx.setStorageSync
  wx.setStorageSync = function (k, v) {
    const bytes = Buffer.byteLength(String(v), 'utf8')
    if (bytes > ONE_MB) throw new Error(`setStorageSync exceeded 1MB: ${bytes}B`)
    return origSetStorage.call(this, k, v)
  }

  // Configure 4 lanes × 20 swimmers = 80 swimmers, 4 reps, 50m, rest 10s, stagger 1s.
  inst.onSelectRestMode({ currentTarget: { dataset: { mode: 'individual' } } })
  inst.onSetLaneCount({ currentTarget: { dataset: { count: 4 } } })
  inst.onAdjustConfig({ currentTarget: { dataset: { field: 'repetitions', value: 4 } } })
  inst.onAdjustConfig({ currentTarget: { dataset: { field: 'distanceMeters', value: 50 } } })
  inst.onAdjustConfig({ currentTarget: { dataset: { field: 'restSeconds', value: 10 } } })
  inst.onAdjustConfig({ currentTarget: { dataset: { field: 'staggerSeconds', value: 1 } } })
  for (let laneNo = 1; laneNo <= 4; laneNo++) {
    inst.onSelectConfigLane({ currentTarget: { dataset: { lane: laneNo } } })
    for (let k = 0; k < 18; k++) {
      inst.onChangeSwimmerCount({ currentTarget: { dataset: { delta: 1 } } })
    }
    assert.equal(inst.data.cfg.activeSwimmerCount, 20)
  }

  assert.equal(inst.onStartInterval(), true)

  let round3SnapshotBytes = 0
  let round4SnapshotBytes = 0
  let inMemoryUndoBeforeLastTouch = 0

  // Execute all 4 rounds × 80 swimmers = 320 touches.
  for (let round = 1; round <= 4; round++) {
    // Advance enough for all 20 staggered swimmers (and prior rest) to enter SWIMMING.
    env.advance(round === 1 ? 25000 : 35000)
    for (let laneNo = 1; laneNo <= 4; laneNo++) {
      for (let s = 1; s <= 20; s++) {
        if (round === 4 && laneNo === 4 && s === 20) {
          inMemoryUndoBeforeLastTouch = inst._engine.exportSnapshot().undoStack.length
        }
        const ok = inst.onSwimmerTouch({ currentTarget: { dataset: { lane: laneNo, slot: `L${laneNo}-S${s}` } } })
        assert.equal(ok, true, `touch failed at round=${round} L${laneNo}-S${s}`)
        assert.equal(inst._storeProtected, false)
      }
    }
    const activeSlot = inst._store.loadActiveSnapshot()
    assert.equal(activeSlot.ok, true)
    const rawSlotKey = activeSlot.slot === 'a' ? inst._store.keys.slotA : inst._store.keys.slotB
    const slotBytes = Buffer.byteLength(wx.memory.get(rawSlotKey), 'utf8')
    assert.ok(slotBytes < 900 * 1024, `round ${round} active snapshot bytes ${slotBytes} must be < 900KB`)
    assert.ok(activeSlot.snapshot.undoStack.length <= 5, 'persisted active snapshot undoStack must be capped')
    if (round === 3) round3SnapshotBytes = slotBytes
    if (round === 4) round4SnapshotBytes = slotBytes
  }

  assert.equal(inst.data.st, 'FINISHED')
  assert.equal(inMemoryUndoBeforeLastTouch, 319, 'in-memory engine undoStack must stay intact during live session')
  assert.ok(round3SnapshotBytes > 0 && round3SnapshotBytes < 256 * 1024)
  assert.ok(round4SnapshotBytes > 0 && round4SnapshotBytes < 256 * 1024)

  // Verify persisted active snapshot restores cleanly via restoreFromSnapshot!
  const persistedActive = inst._store.loadActiveSnapshot()
  assert.equal(persistedActive.ok, true)
  const restoredFromActive = restoreFromSnapshot(persistedActive.snapshot)
  assert.equal(restoredFromActive.getState().records.length, 320)
  assert.equal(restoredFromActive.getState().status, 'FINISHED')

  // Archive finished session -> verify archive UTF-8 bytes << 1MB and undoStack is empty [].
  const sessionId = inst._engine.getState().sessionId
  assert.equal(inst.onSaveArchive(), true)
  assert.equal(inst.data.settlement.archived, true)
  const rawArchiveKey = inst._store.keys.archive(sessionId)
  const archiveBytes = Buffer.byteLength(wx.memory.get(rawArchiveKey), 'utf8')
  assert.ok(archiveBytes > 0 && archiveBytes < 256 * 1024, `archive bytes=${archiveBytes} must be far below 1MB`)

  const loadedArchive = inst._store.loadArchive(sessionId)
  assert.equal(loadedArchive.ok, true)
  assert.deepEqual(loadedArchive.archive.snapshot.undoStack, [])
  const restoredFromArchive = restoreFromSnapshot(loadedArchive.archive.snapshot)
  assert.equal(restoredFromArchive.getState().records.length, 320)

  // Verify pre-write UTF-8 guard intercepts an oversized snapshot even when undoStack is empty!
  let writeCalledForOversize = false
  const spySet = wx.setStorageSync
  wx.setStorageSync = function (k, v) {
    writeCalledForOversize = true
    return spySet.call(this, k, v)
  }
  const realExport = inst._engine.exportSnapshot
  inst._engine.exportSnapshot = () => {
    const base = realExport()
    base.undoStack = []
    base.pauseReason = 'x'.repeat(950 * 1024)
    return base
  }
  assert.equal(inst._saveSnapshotSafe(), false)
  assert.equal(writeCalledForOversize, false, 'oversized snapshot must be intercepted BEFORE writing storage')
  assert.equal(inst._storeProtected, true)
  assert.match(inst.data.storageError, /容量上限|上限/)
})

test('interval-component: P1-06 存在高 revision 待恢复快照时禁止直接开新训覆盖旧槽，放弃清槽后再开新训冷启恢复新训练', async t => {
  const env = mountIntervalComponent(t)
  await flushAll()
  const { inst, wx } = env

  // Create session #1 and bump revision >= 4 (start + touch + pause).
  assert.equal(inst.onStartInterval(), true)
  env.advance(10000)
  assert.equal(inst.onSwimmerTouch({ currentTarget: { dataset: { lane: 1, slot: 'L1-S1' } } }), true)
  assert.equal(inst.onPauseInterval(), true)
  const oldSessionId = inst._engine.getState().sessionId
  const oldRevision = inst._engine.getState().revision
  assert.ok(oldRevision >= 3)

  const mem1 = new Map(wx.memory)
  env.detach()

  // Cold-start instance #2 -> detects high-revision pending recovery.
  const mountFresh = (hostGen, memSnapshot) => {
    wx.memory.clear()
    for (const [k, v] of memSnapshot.entries()) wx.memory.set(k, v)
    const spec = buildIntervalSpec()
    const instance = {
      ...spec.methods,
      data: { ...spec.data, embedded: true, hostGen },
      _patches: [],
      _events: [],
      setData(p) { this._patches.push(p); applyPatch(this.data, p) },
      triggerEvent(name, detail) { this._events.push({ name, detail }) }
    }
    spec.lifetimes.created.call(instance)
    spec.lifetimes.attached.call(instance)
    spec.lifetimes.ready.call(instance)
    instance._hostBind({ gen: hostGen, checkGen: () => true, isLocked: () => false, expectedHandoff: null })
    instance.onLoad({ mode: 'interval' })
    instance.onShow()
    instance._hostActivate()
    return { spec, instance }
  }

  const m2 = mountFresh(2, mem1)
  await flushAll()
  assert.ok(m2.instance._pendingRecovery)
  assert.equal(m2.instance._pendingRecovery.sessionId, oldSessionId)
  assert.equal(m2.instance._pendingRecovery.revision, oldRevision)

  // Attempting to start a new training directly MUST be blocked!
  assert.equal(m2.instance.onStartInterval(), false)
  assert.equal(m2.instance._engine, null)
  assert.equal(m2.instance._pendingRecovery.sessionId, oldSessionId)
  assert.match(m2.instance.data.notice, /恢复|放弃/)

  // Discard recovery -> clears both active slots and releases pending state.
  assert.equal(m2.instance.onDiscardRecovery(), true)
  assert.equal(m2.instance._pendingRecovery, null)
  assert.equal(m2.instance.data.recovery, null)
  assert.equal(m2.instance._store.loadActiveSnapshot().snapshot, null)

  // Now starting a new training succeeds with revision = 1 (< oldRevision).
  assert.equal(m2.instance.onStartInterval(), true)
  const newSessionId = m2.instance._engine.getState().sessionId
  assert.notEqual(newSessionId, oldSessionId)
  assert.equal(m2.instance._engine.getState().revision, 1)

  const mem2 = new Map(wx.memory)
  m2.spec.lifetimes.detached.call(m2.instance)

  // Cold-start instance #3 -> MUST recover the NEW training, NOT the old high-revision one!
  const m3 = mountFresh(3, mem2)
  await flushAll()
  assert.ok(m3.instance._pendingRecovery)
  assert.equal(m3.instance._pendingRecovery.sessionId, newSessionId)
  m3.spec.lifetimes.detached.call(m3.instance)
})

test('interval-component: P1-07 区分快照失败与归档失败定点重试，且冷启支持恢复未归档 FINISHED 快照完成归档导出', async t => {
  const env = mountIntervalComponent(t)
  await flushAll()
  const { inst, wx } = env

  // Configure 1 lane, 1 rep, 1 swimmer for deterministic finish.
  inst.onAdjustConfig({ currentTarget: { dataset: { field: 'repetitions', value: 1 } } })
  inst.onChangeSwimmerCount({ currentTarget: { dataset: { delta: -1 } } })
  assert.equal(inst.onStartInterval(), true)
  env.advance(15000)
  assert.equal(inst.onSwimmerTouch({ currentTarget: { dataset: { lane: 1, slot: 'L1-S1' } } }), true)
  assert.equal(inst.data.st, 'FINISHED')
  const firstSessionId = inst._engine.getState().sessionId

  // Fail ONLY archive/history keys while active snapshot slots remain writable!
  let failArchiveWrites = true
  const origSetStorage = wx.setStorageSync
  wx.setStorageSync = function (k, v) {
    if (failArchiveWrites && (k.includes(':archive:') || k.includes(':history-index'))) {
      throw new Error('archive write failed')
    }
    return origSetStorage.call(this, k, v)
  }

  assert.equal(inst.onSaveArchive(), false)
  assert.equal(inst._storeProtected, true)
  assert.equal(inst._storageFailureKind, 'archive')
  assert.equal(inst.data.storeProtected, true)
  assert.equal(inst.data.settlement.archived, false)

  // Retrying while archive still fails MUST genuinely retry archive and keep protection active!
  assert.equal(inst.onRetrySave(), false)
  assert.equal(inst._storeProtected, true)
  assert.equal(inst._storageFailureKind, 'archive')
  assert.equal(inst.data.settlement.archived, false)
  assert.equal(inst._store.listHistory().length, 0)

  // Once archive storage recovers, onRetrySave retries archiveSession and clears protection!
  failArchiveWrites = false
  assert.equal(inst.onRetrySave(), true)
  assert.equal(inst._storeProtected, false)
  assert.equal(inst._storageFailureKind, '')
  assert.equal(inst.data.storageError, '')
  assert.equal(inst.data.settlement.archived, true)
  assert.equal(inst._store.listHistory().length, 1)
  assert.equal(inst._store.loadArchive(firstSessionId).ok, true)
  assert.equal(inst._store.loadActiveSnapshot().snapshot, null)

  // Part B: Finish a second session WITHOUT archiving, cold-start, and recover into settlement!
  assert.equal(inst.onNewConfig(), true)
  assert.equal(inst.onStartInterval(), true)
  env.advance(18000)
  assert.equal(inst.onSwimmerTouch({ currentTarget: { dataset: { lane: 1, slot: 'L1-S1' } } }), true)
  assert.equal(inst.data.st, 'FINISHED')
  const unarchivedSessionId = inst._engine.getState().sessionId
  assert.equal(inst.data.settlement.archived, false)

  const memAfterFinish = new Map(wx.memory)
  env.detach()

  wx.memory.clear()
  for (const [k, v] of memAfterFinish.entries()) wx.memory.set(k, v)
  const spec2 = buildIntervalSpec()
  const inst2 = {
    ...spec2.methods,
    data: { ...spec2.data, embedded: true, hostGen: 2 },
    _patches: [],
    _events: [],
    setData(p) { this._patches.push(p); applyPatch(this.data, p) },
    triggerEvent(name, detail) { this._events.push({ name, detail }) }
  }
  spec2.lifetimes.created.call(inst2)
  spec2.lifetimes.attached.call(inst2)
  spec2.lifetimes.ready.call(inst2)
  inst2._hostBind({ gen: 2, checkGen: () => true, isLocked: () => false, expectedHandoff: null })
  inst2.onLoad({ mode: 'interval' })
  inst2.onShow()
  inst2._hostActivate()
  await flushAll()

  // Cold start MUST detect unarchived FINISHED snapshot as pending recovery!
  assert.ok(inst2._pendingRecovery)
  assert.equal(inst2._pendingRecovery.sessionId, unarchivedSessionId)
  assert.equal(inst2._pendingRecovery.status, 'FINISHED')
  assert.ok(inst2.data.recovery && inst2.data.recovery.visible)
  assert.match(inst2.data.recovery.title, /未归档/)
  assert.equal(inst2.onStartInterval(), false)

  // Restore enters FINISHED settlement directly, allowing export & archive!
  inst2.onRestoreRecovery()
  assert.equal(inst2.data.st, 'FINISHED')
  assert.ok(inst2.data.settlement)
  assert.equal(inst2.data.settlement.archived, false)
  assert.equal(inst2.data.settlement.validCount, 1)
  const summary = inst2.onCopySummary()
  assert.ok(typeof summary === 'string' && summary.includes('有效1趟'))
  assert.equal(inst2.onSaveArchive(), true)
  assert.equal(inst2.data.settlement.archived, true)
  assert.equal(inst2._store.listHistory().length, 2)
  assert.equal(inst2._store.loadActiveSnapshot().snapshot, null)
  spec2.lifetimes.detached.call(inst2)
})

test('interval-component: 卸载 _hostTeardown 与身份清敏彻底清空 _draft 中残留导入姓名与 swimmerId', async t => {
  const env = mountIntervalComponent(t)
  await flushAll()
  const { inst, wx } = env

  // Import two swimmers into lane 1 draft via targeted slot binding.
  await inst.onOpenRoster({ currentTarget: { dataset: { lane: 1, slot: 'L1-S1' } } })
  assert.equal(await inst.onPickRosterSwimmer({ currentTarget: { dataset: { id: 'sw-1' } } }), true)
  await inst.onOpenRoster({ currentTarget: { dataset: { lane: 1, slot: 'L1-S2' } } })
  assert.equal(await inst.onPickRosterSwimmer({ currentTarget: { dataset: { id: 'sw-2' } } }), true)
  assert.match(JSON.stringify(inst._draft), /张三/)
  assert.match(JSON.stringify(inst._draft), /李四/)
  assert.match(JSON.stringify(inst._draft), /sw-1/)

  // Unload via _hostTeardown / detached -> _draft MUST contain zero residual names or swimmerIds!
  env.detach()
  assert.doesNotMatch(JSON.stringify(inst._draft), /张三|李四|sw-1|sw-2/)
  for (const lane of inst._draft.lanes) {
    for (const sw of lane.swimmers) {
      assert.equal(sw.swimmerId, null)
      assert.equal(sw.teamId, '')
    }
  }

  // Also verify identity revocation clears _draft completely on a live instance.
  const spec2 = buildIntervalSpec()
  const inst2 = {
    ...spec2.methods,
    data: { ...spec2.data, embedded: true, hostGen: 2 },
    _patches: [],
    _events: [],
    setData(p) { this._patches.push(p); applyPatch(this.data, p) },
    triggerEvent(name, detail) { this._events.push({ name, detail }) }
  }
  spec2.lifetimes.created.call(inst2)
  spec2.lifetimes.attached.call(inst2)
  spec2.lifetimes.ready.call(inst2)
  inst2._hostBind({ gen: 2, checkGen: () => true, isLocked: () => false, expectedHandoff: null })
  inst2.onLoad({ mode: 'interval' })
  inst2.onShow()
  inst2._hostActivate()
  await flushAll()
  await inst2.onOpenRoster({ currentTarget: { dataset: { lane: 1, slot: 'L1-S1' } } })
  assert.equal(await inst2.onPickRosterSwimmer({ currentTarget: { dataset: { id: 'sw-1' } } }), true)
  assert.match(JSON.stringify(inst2._draft), /张三/)

  wx.state.role = 'parent'
  await inst2._verifyAuthorization()
  assert.equal(inst2.data.access, 'denied')
  assert.doesNotMatch(JSON.stringify(inst2._draft), /张三|sw-1/)
  spec2.lifetimes.detached.call(inst2)
})

test('interval-component: P1-06 全路径清槽失败防覆盖测试（放弃/结算新建/归档后清槽/冷启清槽遇抛错或回读残留均拦截开新训）', async t => {
  const env = mountIntervalComponent(t)
  await flushAll()
  const { inst, wx } = env

  const origRemoveStorage = wx.removeStorageSync

  // 1) Running/paused abandon path (onConfirmAbandon): throw + silent residual readback must both block.
  assert.equal(inst.onStartInterval(), true)
  env.advance(8000)
  assert.equal(inst.onSwimmerTouch({ currentTarget: { dataset: { lane: 1, slot: 'L1-S1' } } }), true)
  assert.equal(inst.onPauseInterval(), true)
  const firstSessionId = inst._engine.getState().sessionId
  const firstRev = inst._engine.getState().revision
  assert.ok(firstRev >= 3)

  inst.onPromptAbandon()
  assert.equal(inst.data.confirmAbandon, true)

  // 1a) removeStorageSync throws -> must NOT swallow or tear down engine.
  wx.removeStorageSync = function () {
    throw new Error('remove active slot failed')
  }
  assert.equal(inst.onConfirmAbandon(), false)
  assert.ok(inst._engine)
  assert.equal(inst._storeProtected, true)
  assert.equal(inst._storageFailureKind, 'clear')
  assert.equal(inst.data.storeProtected, true)
  assert.ok(inst.data.storageError)
  assert.equal(inst.onStartInterval(), false)
  assert.equal(inst._store.loadActiveSnapshot().snapshot.sessionId, firstSessionId)

  // 1b) removeStorageSync silently no-ops (readback still sees residual slot) -> must STILL block!
  wx.removeStorageSync = function () {}
  assert.equal(inst.onConfirmAbandon(), false)
  assert.ok(inst._engine)
  assert.equal(inst._storeProtected, true)
  assert.equal(inst._storageFailureKind, 'clear')
  assert.match(inst.data.storageError, /未确认/)
  assert.equal(inst.onStartInterval(), false)

  // 1c) Restore storage removal -> onConfirmAbandon succeeds after readback confirms empty.
  wx.removeStorageSync = origRemoveStorage
  assert.equal(inst.onConfirmAbandon(), true)
  assert.equal(inst._engine, null)
  assert.equal(inst._storeProtected, false)
  assert.equal(inst._store.loadActiveSnapshot().snapshot, null)

  // 2) Settlement archive + onNewConfig path: archive succeeds, residual active slot fails clear -> blocks new training.
  inst.onAdjustConfig({ currentTarget: { dataset: { field: 'repetitions', value: 1 } } })
  inst.onChangeSwimmerCount({ currentTarget: { dataset: { delta: -1 } } })
  assert.equal(inst.onStartInterval(), true)
  env.advance(12000)
  assert.equal(inst.onSwimmerTouch({ currentTarget: { dataset: { lane: 1, slot: 'L1-S1' } } }), true)
  assert.equal(inst.data.st, 'FINISHED')
  const archivedSessionId = inst._engine.getState().sessionId

  // Silent no-op remove during archive & onNewConfig -> residual slot remains on disk.
  wx.removeStorageSync = function () {}
  assert.equal(inst.onSaveArchive(), false)
  assert.equal(inst.data.settlement.archived, true)
  assert.equal(inst._store.listHistory().some(item => item.sessionId === archivedSessionId), true)
  assert.equal(inst._storeProtected, true)
  assert.equal(inst._storageFailureKind, 'clear')
  assert.equal(inst.data.storeProtected, true)
  assert.equal(inst._store.loadActiveSnapshot().snapshot.sessionId, archivedSessionId)

  // Attempting onNewConfig while slot still cannot be cleared MUST be rejected!
  assert.equal(inst.onNewConfig(), false)
  assert.ok(inst._engine)
  assert.equal(inst._storeProtected, true)
  assert.equal(inst._storageFailureKind, 'clear')
  assert.equal(inst.onStartInterval(), false)

  // Snapshot disk while archived FINISHED slot is still lingering for cold-start test below.
  const memWithResidualArchived = new Map(wx.memory)

  // Recover removal -> onNewConfig verifies empty and releases protection.
  wx.removeStorageSync = origRemoveStorage
  assert.equal(inst.onNewConfig(), true)
  assert.equal(inst._engine, null)
  assert.equal(inst._storeProtected, false)
  assert.equal(inst._store.loadActiveSnapshot().snapshot, null)
  assert.equal(inst.onStartInterval(), true)
  env.detach()

  // 3) Cold-start already-archived slot cleanup path (_openScope): throw on clear -> preserves protection & blocks new start.
  const mountFresh = (hostGen, memSnapshot) => {
    wx.memory.clear()
    for (const [k, v] of memSnapshot.entries()) wx.memory.set(k, v)
    const spec = buildIntervalSpec()
    const instance = {
      ...spec.methods,
      data: { ...spec.data, embedded: true, hostGen },
      _patches: [],
      _events: [],
      setData(p) { this._patches.push(p); applyPatch(this.data, p) },
      triggerEvent(name, detail) { this._events.push({ name, detail }) }
    }
    spec.lifetimes.created.call(instance)
    spec.lifetimes.attached.call(instance)
    spec.lifetimes.ready.call(instance)
    instance._hostBind({ gen: hostGen, checkGen: () => true, isLocked: () => false, expectedHandoff: null })
    instance.onLoad({ mode: 'interval' })
    instance.onShow()
    instance._hostActivate()
    return { spec, instance }
  }

  wx.removeStorageSync = function () {
    throw new Error('cold start clear failed')
  }
  const m2 = mountFresh(2, memWithResidualArchived)
  await flushAll()

  // Cold start MUST NOT swallow clear error; keeps _pendingRecovery + storeProtected and blocks onStartInterval.
  assert.ok(m2.instance._pendingRecovery)
  assert.equal(m2.instance._pendingRecovery.sessionId, archivedSessionId)
  assert.equal(m2.instance._storeProtected, true)
  assert.equal(m2.instance._storageFailureKind, 'clear')
  assert.equal(m2.instance.data.storeProtected, true)
  assert.ok(m2.instance.data.storageError)
  assert.equal(m2.instance.data.recovery.visible, true)
  assert.equal(m2.instance.onStartInterval(), false)
  assert.equal(m2.instance.onRetrySave(), false)
  assert.equal(m2.instance.onStartInterval(), false)

  // Restore removeStorageSync -> retry clear verifies readback empty, then starting a new session succeeds!
  wx.removeStorageSync = origRemoveStorage
  assert.equal(m2.instance.onRetrySave(), true)
  assert.equal(m2.instance._pendingRecovery, null)
  assert.equal(m2.instance._storeProtected, false)
  assert.equal(m2.instance._storageFailureKind, '')
  assert.equal(m2.instance.data.recovery, null)
  assert.equal(m2.instance.data.storeProtected, false)
  assert.equal(m2.instance._store.loadActiveSnapshot().snapshot, null)

  assert.equal(m2.instance.onStartInterval(), true)
  const freshSessionId = m2.instance._engine.getState().sessionId
  assert.notEqual(freshSessionId, archivedSessionId)
  assert.equal(m2.instance._engine.getState().revision, 1)

  const memAfterFresh = new Map(wx.memory)
  m2.spec.lifetimes.detached.call(m2.instance)

  // Next cold start recovers the NEW session (never overwritten by old archived high-revision slot).
  const m3 = mountFresh(3, memAfterFresh)
  await flushAll()
  assert.ok(m3.instance._pendingRecovery)
  assert.equal(m3.instance._pendingRecovery.sessionId, freshSessionId)
  m3.spec.lifetimes.detached.call(m3.instance)
})

test('interval-component: P1-07 半写入归档冷启动保护测试（归档正文可读但历史索引缺失时不清除活动快照，恢复后补全索引）', async t => {
  const env = mountIntervalComponent(t)
  await flushAll()
  const { inst, wx } = env

  // Configure 1 lane, 1 rep, 1 swimmer and finish cleanly.
  inst.onAdjustConfig({ currentTarget: { dataset: { field: 'repetitions', value: 1 } } })
  inst.onChangeSwimmerCount({ currentTarget: { dataset: { delta: -1 } } })
  assert.equal(inst.onStartInterval(), true)
  env.advance(16000)
  assert.equal(inst.onSwimmerTouch({ currentTarget: { dataset: { lane: 1, slot: 'L1-S1' } } }), true)
  assert.equal(inst.data.st, 'FINISHED')
  const halfSessionId = inst._engine.getState().sessionId

  // Simulate half-written archive: archive body succeeds, ONLY history-index write fails!
  const origSetStorage = wx.setStorageSync
  wx.setStorageSync = function (k, v) {
    if (k.includes(':history-index')) {
      throw new Error('history index write failed')
    }
    return origSetStorage.call(this, k, v)
  }

  assert.equal(inst.onSaveArchive(), false)
  assert.equal(inst._storeProtected, true)
  assert.equal(inst._storageFailureKind, 'archive')

  // Verify half-written disk state: archive body readable, history index missing entry, active snapshot intact.
  const archCheck = inst._store.loadArchive(halfSessionId)
  assert.equal(archCheck.ok, true)
  assert.ok(archCheck.archive && archCheck.archive.snapshot)
  assert.equal(inst._store.listHistory().length, 0)
  assert.equal(inst._store.loadActiveSnapshot().snapshot.sessionId, halfSessionId)

  // Restore storage to healthy state before cold start (proving cold start itself refuses to clear active slot).
  wx.setStorageSync = origSetStorage
  const memHalfWritten = new Map(wx.memory)
  env.detach()

  wx.memory.clear()
  for (const [k, v] of memHalfWritten.entries()) wx.memory.set(k, v)
  const spec2 = buildIntervalSpec()
  const inst2 = {
    ...spec2.methods,
    data: { ...spec2.data, embedded: true, hostGen: 2 },
    _patches: [],
    _events: [],
    setData(p) { this._patches.push(p); applyPatch(this.data, p) },
    triggerEvent(name, detail) { this._events.push({ name, detail }) }
  }
  spec2.lifetimes.created.call(inst2)
  spec2.lifetimes.attached.call(inst2)
  spec2.lifetimes.ready.call(inst2)
  inst2._hostBind({ gen: 2, checkGen: () => true, isLocked: () => false, expectedHandoff: null })
  inst2.onLoad({ mode: 'interval' })
  inst2.onShow()
  inst2._hostActivate()
  await flushAll()

  // Cold start MUST NOT clear active snapshot when history index lacks sessionId!
  assert.equal(inst2._store.loadActiveSnapshot().ok, true)
  assert.equal(inst2._store.loadActiveSnapshot().snapshot.sessionId, halfSessionId)
  assert.ok(inst2._pendingRecovery)
  assert.equal(inst2._pendingRecovery.sessionId, halfSessionId)
  assert.equal(inst2._pendingRecovery.status, 'FINISHED')
  assert.equal(inst2.data.recovery.visible, true)
  assert.match(inst2.data.recovery.title, /未归档/)
  assert.equal(inst2.onStartInterval(), false)

  // Restore into settlement and re-archive -> writes full history index AND cleans active snapshot!
  inst2.onRestoreRecovery()
  assert.equal(inst2.data.st, 'FINISHED')
  assert.equal(inst2.data.settlement.archived, false)
  assert.equal(inst2.data.settlement.validCount, 1)

  assert.equal(inst2.onSaveArchive(), true)
  assert.equal(inst2.data.settlement.archived, true)
  assert.equal(inst2._storeProtected, false)
  const history = inst2._store.listHistory()
  assert.equal(history.length, 1)
  assert.equal(history[0].sessionId, halfSessionId)
  assert.equal(inst2._store.loadArchive(halfSessionId).ok, true)
  assert.equal(inst2._store.loadActiveSnapshot().snapshot, null)
  spec2.lifetimes.detached.call(inst2)
})

test('interval-component: 配置页包干对齐控件（步进器/休息滚轮/自定义距离）、switch 提示音与号位定向绑定/满20人改绑/解绑', async t => {
  const env = mountIntervalComponent(t)
  await flushAll()
  const { inst, wx } = env

  // 1. Add / remove lanes with boundary guards (1..4).
  assert.equal(inst.data.cfg.laneCount, 1)
  assert.equal(inst.data.cfg.canRemoveLane, false)
  inst.onAddLane()
  assert.equal(inst.data.cfg.laneCount, 2)
  assert.equal(inst.data.cfg.activeLaneNo, 2)
  assert.equal(inst.data.cfg.canRemoveLane, true)
  inst.onRemoveLane()
  assert.equal(inst.data.cfg.laneCount, 1)
  assert.equal(inst.data.cfg.activeLaneNo, 1)

  // 2. Drill-aligned controls: swimmerCount stepper, stagger stepper/pills, rest wheel, reps stepper, custom distance modal.
  inst.onChangeSwimmerCount({ currentTarget: { dataset: { delta: 1 } } })
  inst.onChangeSwimmerCount({ currentTarget: { dataset: { delta: 1 } } })
  assert.equal(inst.data.cfg.activeSwimmerCount, 4)

  inst.onAdjustConfig({ currentTarget: { dataset: { field: 'staggerSeconds', value: 0 } } }) // 0 -> 同时
  assert.equal(inst.data.cfg.staggerSeconds, 0)
  assert.equal(inst.data.cfg.staggerText, '同时')
  assert.equal(inst.data.cfg.canDecStagger, false)

  inst.onAdjustConfig({ currentTarget: { dataset: { field: 'staggerSeconds', value: 5 } } })
  inst.onAdjustConfig({ currentTarget: { dataset: { field: 'staggerSeconds', delta: 1 } } })
  inst.onAdjustConfig({ currentTarget: { dataset: { field: 'staggerSeconds', delta: 1 } } })
  assert.equal(inst.data.cfg.staggerSeconds, 7)
  assert.equal(inst.data.cfg.staggerText, '7s')
  assert.equal(inst.data.cfg.canDecStagger, true)

  assert.equal(inst.onOpenRestModal(), true)
  assert.equal(inst.onRestWheelChange({ detail: { value: [1, 30] } }), true)
  assert.equal(inst.onConfirmRestModal(), true)
  assert.equal(inst.data.cfg.restSeconds, 90)
  assert.equal(inst.data.cfg.restTimeText, '01:30')
  assert.ok(inst.data.cfg.lanes[0].summary.includes('个休90s'))

  inst.onSelectRestMode({ currentTarget: { dataset: { mode: 'lane' } } })
  assert.ok(inst.data.cfg.lanes[0].summary.includes('道休90s'))
  inst.onSelectRestMode({ currentTarget: { dataset: { mode: 'all_lanes_sync' } } })
  assert.ok(inst.data.cfg.lanes[0].summary.includes('全休90s'))

  for (let i = 0; i < 11; i++) {
    inst.onAdjustConfig({ currentTarget: { dataset: { field: 'repetitions', delta: 1 } } })
  }
  assert.equal(inst.data.cfg.repetitions, 15)

  assert.equal(inst.onOpenDistanceModal(), true)
  assert.equal(inst.onDistanceModalInput({ detail: { value: '150' } }), true)
  assert.equal(inst.onConfirmDistanceModal(), true)
  assert.equal(inst.data.cfg.distanceMeters, 150)
  assert.equal(inst.data.cfg.isCustomDistance, true)
  assert.equal(inst.data.cfg.customDistanceLabel, '自定义 (150m)')

  // 3. Native <switch> silentCue direction parity (checked === !silentCue).
  assert.equal(inst.data.silentCue, false)
  inst.onToggleSilentCue({ detail: { value: false } }) // switch OFF -> silent
  assert.equal(inst.data.silentCue, true)
  assert.equal(inst.data.cfg.isSilent, true)
  inst.onToggleSilentCue({ detail: { value: true } }) // switch ON -> audio cues ON
  assert.equal(inst.data.silentCue, false)
  assert.equal(inst.data.cfg.isSilent, false)

  // 4. Targeted slot binding on slot 3 (L1-S3): replaces ONLY L1-S3 in place, preserving slots 1/2/4 & order.
  await inst.onOpenRoster({ currentTarget: { dataset: { lane: 1, slot: 'L1-S3', order: 3 } } })
  assert.equal(inst.data.rosterOpen, true)
  assert.equal(inst.data.rosterTargetLane, 1)
  assert.equal(inst.data.rosterTargetSlotId, 'L1-S3')
  assert.equal(inst.data.rosterTargetOrder, 3)
  assert.equal(inst.data.rosterTargetBound, false)
  assert.equal(await inst.onPickRosterSwimmer({ currentTarget: { dataset: { id: 'sw-1' } } }), true)
  assert.equal(inst.data.rosterOpen, false)
  assert.equal(inst._rosterTarget, null)
  assert.equal(inst.data.cfg.activeSwimmerCount, 4)
  assert.equal(inst.data.cfg.activeSwimmers[0].name, '1号')
  assert.equal(inst.data.cfg.activeSwimmers[1].name, '2号')
  assert.equal(inst.data.cfg.activeSwimmers[2].slotId, 'L1-S3')
  assert.equal(inst.data.cfg.activeSwimmers[2].name, '张三')
  assert.equal(inst.data.cfg.activeSwimmers[2].bound, true)
  assert.equal(inst.data.cfg.activeSwimmers[3].name, '4号')

  // Same-lane dedup: cannot bind sw-1 again onto L1-S2.
  await inst.onOpenRoster({ currentTarget: { dataset: { lane: 1, slot: 'L1-S2' } } })
  assert.equal(inst.data.rosterRows.find(r => r.id === 'sw-1').used, true)
  assert.equal(await inst.onPickRosterSwimmer({ currentTarget: { dataset: { id: 'sw-1' } } }), false)
  assert.match(wx.toasts.at(-1) || '', /已在本泳道/)
  inst.onCloseRoster()
  assert.equal(inst._rosterTarget, null)

  // 5. Full 20-swimmer lane in-place rebinding on L1-S3 (must NOT reject as full or append 21st!).
  for (let i = 0; i < 16; i++) {
    inst.onChangeSwimmerCount({ currentTarget: { dataset: { delta: 1 } } })
  }
  assert.equal(inst.data.cfg.activeSwimmerCount, 20)
  assert.equal(inst.data.cfg.canIncSwimmer, false)
  await inst.onOpenRoster({ currentTarget: { dataset: { lane: 1, slot: 'L1-S3' } } })
  assert.equal(inst.data.rosterTargetBound, true)
  assert.equal(inst.data.rosterTargetName, '张三')
  assert.equal(await inst.onPickRosterSwimmer({ currentTarget: { dataset: { id: 'sw-2' } } }), true)
  assert.equal(inst.data.cfg.activeSwimmerCount, 20)
  assert.equal(inst.data.cfg.activeSwimmers[2].slotId, 'L1-S3')
  assert.equal(inst.data.cfg.activeSwimmers[2].name, '李四')
  assert.equal(inst.data.cfg.activeSwimmers[2].bound, true)
  assert.equal(inst._draft.lanes[0].swimmers[2].swimmerId, 'sw-2')

  // 6. Unbind L1-S3 -> restores pure slot label '3号' and scrubs swimmerId/teamId/name.
  await inst.onOpenRoster({ currentTarget: { dataset: { lane: 1, slot: 'L1-S3' } } })
  assert.equal(inst.data.rosterTargetBound, true)
  assert.equal(inst.onUnbindRosterSlot(), true)
  assert.equal(inst.data.rosterOpen, false)
  assert.equal(inst._rosterTarget, null)
  assert.equal(inst.data.cfg.activeSwimmerCount, 20)
  assert.equal(inst.data.cfg.activeSwimmers[2].slotId, 'L1-S3')
  assert.equal(inst.data.cfg.activeSwimmers[2].name, '3号')
  assert.equal(inst.data.cfg.activeSwimmers[2].bound, false)
  assert.equal(inst._draft.lanes[0].swimmers[2].swimmerId, null)
  assert.equal(inst._draft.lanes[0].swimmers[2].teamId, '')
})

test('interval-component: 池边触壁防误触手势、多道 P1-04 双锁、管理抽屉隔离确认、近期到达倒序撤销与失权全清敏', async t => {
  const env = mountIntervalComponent(t)
  await flushAll()
  const { inst, wx } = env

  // Setup 2 lanes × 2 swimmers, Config A, 2 reps, rest 10s, stagger 5s; bind 张三 to L1-S1.
  inst.onSelectRestMode({ currentTarget: { dataset: { mode: 'individual' } } })
  inst.onAddLane() // 2 lanes
  inst.onSelectConfigLane({ currentTarget: { dataset: { lane: 1 } } })
  await inst.onOpenRoster({ currentTarget: { dataset: { lane: 1, slot: 'L1-S1' } } })
  assert.equal(await inst.onPickRosterSwimmer({ currentTarget: { dataset: { id: 'sw-1' } } }), true)
  inst.onAdjustConfig({ currentTarget: { dataset: { field: 'repetitions', value: 2 } } })
  inst.onAdjustConfig({ currentTarget: { dataset: { field: 'restSeconds', value: 10 } } })
  inst.onAdjustConfig({ currentTarget: { dataset: { field: 'staggerSeconds', value: 5 } } })

  assert.equal(inst.onStartInterval(), true)
  env.advance(2000) // L1-S1 & L2-S1 SWIMMING; L1-S2 & L2-S2 WAITING

  // 1. Multi-lane touch gesture anti-mistouch: slide > 12px cancels press -> 0 touches recorded.
  const mkTouch = (id, x, y, lane) => ({
    currentTarget: { dataset: lane ? { lane } : {} },
    touches: [{ identifier: id, clientX: x, clientY: y }],
    changedTouches: [{ identifier: id, clientX: x, clientY: y }]
  })
  assert.equal(inst.onLanePadTouchStart(mkTouch(1, 100, 500, 1)), true)
  inst.onLanePadTouchMove(mkTouch(1, 125, 500, 1)) // dx = 25px > 12px -> cancelled!
  assert.equal(inst.onLanePadTouchEnd(mkTouch(1, 125, 500, 1)), false)
  assert.equal(inst._engine.getState().records.length, 0)

  // Cancel event also invalidates contact.
  assert.equal(inst.onLanePadTouchStart(mkTouch(2, 100, 500, 1)), true)
  inst.onLanePadTouchCancel(mkTouch(2, 100, 500, 1))
  assert.equal(inst.onLanePadTouchEnd(mkTouch(2, 100, 500, 1)), false)
  assert.equal(inst._engine.getState().records.length, 0)

  // 2. P1-04 strict lock on multi-lane pad: explicitly lock L1-S2 (WAITING) while L1-S1 & L2-S1 are SWIMMING.
  inst.onSelectFocus({ currentTarget: { dataset: { lane: 1, slot: 'L1-S2' } } })
  assert.equal(inst.data.exF, true)
  assert.equal(inst.data.pads[0].ok, false, 'Lane 1 pad MUST be disabled when explicit focus L1-S2 is WAITING')
  assert.equal(inst.data.pads[0].id, 'L1-S2')
  assert.match(inst.data.pads[0].sub, /2号/)
  assert.equal(inst.onLanePadTouchStart(mkTouch(3, 100, 500, 1)), false, 'Lane 1 pad MUST NOT fall back to swimming L1-S1')
  assert.equal(inst._engine.getState().records.length, 0)

  // Lane 2 pad remains unaffected and commits L2-S1 cleanly on valid tap (jitter 4px <= 12px).
  assert.equal(inst.data.pads[1].ok, true)
  assert.equal(inst.data.pads[1].id, 'L2-S1')
  assert.equal(inst.onLanePadTouchStart(mkTouch(4, 240, 500, 2)), true)
  inst.onLanePadTouchMove(mkTouch(4, 244, 503, 2)) // hypot=5 <= 12
  assert.equal(inst.onLanePadTouchEnd(mkTouch(4, 244, 503, 2)), true)
  assert.equal(inst._engine.getState().records.length, 1)
  assert.equal(inst._engine.getState().records[0].slotId, 'L2-S1')

  // Tapping L1-S2 again releases explicit lock -> Lane 1 pad resumes auto-tracking L1-S1 (张三).
  inst.onSelectFocus({ currentTarget: { dataset: { lane: 1, slot: 'L1-S2' } } })
  assert.equal(inst.data.exF, false)
  assert.equal(inst.data.pads[0].ok, true)
  assert.equal(inst.data.pads[0].id, 'L1-S1')

  // Touch L1-S1 at the exact same millisecond as L2-S1 -> recent[0] is L1-S1 (张三), recent[1] is L2-S1 (reverse append order!).
  assert.equal(inst.onLanePadTouchStart(mkTouch(5, 100, 500, 1)), true)
  assert.equal(inst.onLanePadTouchEnd(mkTouch(5, 100, 500, 1)), true)
  assert.equal(inst.data.recent.length, 2)
  assert.equal(inst.data.recent[0].l, 1)
  assert.equal(inst.data.recent[0].n, '张三')
  assert.equal(inst.data.recent[1].l, 2)
  assert.equal(inst.data.recent[1].n, '1号')
  assert.ok(inst.data.pads[0].la.includes('张三'))

  // Undo immediately rolls back recent ledger & lane pad echo!
  assert.equal(inst.onUndoAction(), true)
  assert.equal(inst.data.recent.length, 1)
  assert.equal(inst.data.recent[0].l, 2)
  assert.equal(inst.data.pads[0].la, '暂无到达')

  // Re-touch L1-S1 cleanly so 张三 is present in recent + pad echo, then test Manage Drawer isolation!
  env.advance(1000)
  assert.equal(inst.onLanePadTouchStart(mkTouch(6, 100, 500, 1)), true)
  assert.equal(inst.onLanePadTouchEnd(mkTouch(6, 100, 500, 1)), true)
  assert.equal(inst.data.recent[0].n, '张三')

  // 3. Manage Drawer blocks underlying touch pads & isolates skip / withdraw / finishLaneRound with confirmation.
  assert.equal(inst.onOpenManageDrawer(), true)
  assert.equal(inst.data.manageOpen, true)
  assert.ok(inst.data.manageState)
  // Backdrop penetration check: touch pad start MUST be blocked while manage drawer is open!
  assert.equal(inst.onPrimaryTouchStart(mkTouch(7, 100, 500)), false)
  assert.equal(inst.onLanePadTouchStart(mkTouch(7, 100, 500, 1)), false)
  // Leave guard blocks back/switch while drawer is open.
  assert.equal(inst.onSwitchToSession(), false)

  // Select L1-S2 (WAITING) -> Skip works cleanly and records SKIPPED in recent!
  inst.onSelectManageSwimmer({ currentTarget: { dataset: { slot: 'L1-S2' } } })
  assert.equal(inst.data.manageState.canSkip, true)
  assert.equal(inst.onManageSkip(), true)
  assert.equal(inst.data.manageOpen, false)
  assert.equal(inst.data.recent[0].v, '跳过')
  assert.equal(inst.data.recent[0].s, 1)
  // 张三's valid net time sw.lt must NOT be corrupted by L1-S2's skip!
  assert.ok(inst.data.ln[0].s[0].lt.length > 0)

  // Re-open drawer, switch to lane 2, request withdraw for L2-S2 -> secondary confirmation required!
  assert.equal(inst.onOpenManageDrawer(), true)
  inst.onSelectManageLane({ currentTarget: { dataset: { lane: 2 } } })
  inst.onSelectManageSwimmer({ currentTarget: { dataset: { slot: 'L2-S2' } } })
  assert.equal(inst.onManageRequestWithdraw(), true)
  assert.equal(inst.data.manageConfirm.type, 'withdraw')
  assert.match(inst.data.manageConfirm.desc, /2道.*2号/)
  // Cancel confirm keeps L2-S2 active.
  inst.onManageCancelConfirm()
  assert.equal(inst.data.manageConfirm, null)
  assert.equal(inst.data.ln[1].s[1].wd, false)
  // Confirm withdraw executes and closes drawer.
  assert.equal(inst.onManageRequestWithdraw(), true)
  assert.equal(inst.onManageConfirmAction(), true)
  assert.equal(inst.data.manageOpen, false)
  assert.equal(inst.data.ln[1].s[1].wd, true)

  // Wait for round 2 departure of 张三 & L2-S1 so lane 2 has pending swimmer -> test finishLaneRound confirmation!
  env.advance(11000)
  assert.equal(inst.onOpenManageDrawer(), true)
  inst.onSelectManageLane({ currentTarget: { dataset: { lane: 2 } } })
  assert.equal(inst.data.manageState.canFinishLane, true)
  assert.equal(inst.onManageRequestFinishLane(), true)
  assert.equal(inst.data.manageConfirm.type, 'finishLane')
  assert.match(inst.data.manageConfirm.desc, /2道.*1 名.*跳过/)
  assert.equal(inst.onManageConfirmAction(), true)
  assert.equal(inst.data.manageOpen, false)
  assert.equal(inst.data.ln[1].st, 'DONE')

  // 4. Open manage drawer on lane 1 (containing 张三) and revoke role -> ALL new UI fields MUST be scrubbed!
  assert.equal(inst.onOpenManageDrawer(), true)
  assert.match(JSON.stringify(inst.data.manageState), /张三/)
  assert.match(JSON.stringify(inst.data.recent), /张三/)

  wx.state.role = 'parent'
  await inst._verifyAuthorization()
  assert.equal(inst.data.access, 'denied')
  assert.equal(inst.data.manageOpen, false)
  assert.equal(inst.data.manageState, null)
  assert.equal(inst.data.manageConfirm, null)
  assert.deepEqual(inst.data.recent, [])
  assert.equal(inst.data.u, null)
  assert.equal(inst.data.fp, null)
  assert.deepEqual(inst.data.pads, [])
  assert.deepEqual(inst.data.e, [])
  assert.equal(inst._rosterTarget, null)
  assert.doesNotMatch(JSON.stringify(inst.data), /张三|sw-1/, 'all new running UI projections MUST scrub athlete names on revocation')
})

test('interval-component: v2.0.24 P1-01 触壁按钮显示目标校验 + 同道提交待刷新锁防连点（不阻塞他道并发）', async t => {
  const env = mountIntervalComponent(t)
  await flushAll()
  const { inst } = env

  // 2 lanes × 2 swimmers, Config A, stagger 2s -> by t=3000ms all 4 swimmers are SWIMMING.
  inst.onSelectRestMode({ currentTarget: { dataset: { mode: 'individual' } } })
  inst.onSetLaneCount({ currentTarget: { dataset: { count: 2 } } })
  inst.onAdjustConfig({ currentTarget: { dataset: { field: 'repetitions', value: 2 } } })
  inst.onAdjustConfig({ currentTarget: { dataset: { field: 'staggerSeconds', value: 2 } } })
  assert.equal(inst.onStartInterval(), true)
  env.advance(3000)

  assert.equal(inst.data.pads[0].id, 'L1-S1')
  assert.equal(inst.data.pads[0].rd, 1)
  assert.equal(inst.data.pads[1].id, 'L2-S1')
  assert.equal(inst.data.pads[1].rd, 1)

  // Intercept setData to simulate asynchronous WeChat view rendering callbacks.
  const origSetData = inst.setData.bind(inst)
  const pendingRenderCallbacks = []
  inst.setData = function (patch, cb) {
    origSetData(patch)
    if (typeof cb === 'function') pendingRenderCallbacks.push(cb)
  }

  const mkPadTouch = (id, x, y, dataset) => ({
    currentTarget: { dataset },
    touches: [{ identifier: id, clientX: x, clientY: y }],
    changedTouches: [{ identifier: id, clientX: x, clientY: y }]
  })

  // 1. First touch on Lane 1 with exact displayed target (L1-S1, round 1) succeeds.
  assert.equal(inst.onLanePadTouchStart(mkPadTouch(10, 90, 520, { lane: 1, slotId: 'L1-S1', round: 1 })), true)
  assert.equal(inst.onLanePadTouchEnd(mkPadTouch(10, 90, 520, { lane: 1, slotId: 'L1-S1', round: 1 })), true)
  assert.equal(inst._engine.getState().records.length, 1)
  assert.equal(inst._engine.getState().records[0].slotId, 'L1-S1')
  assert.equal(pendingRenderCallbacks.length, 1, 'touch render callback should be pending before view refresh finishes')

  // 2. Wet-hand immediate second press/release on Lane 1 with STALE dataset (L1-S1, round 1) -> rejected!
  assert.equal(inst.onLanePadTouchStart(mkPadTouch(11, 90, 520, { lane: 1, slotId: 'L1-S1', round: 1 })), false)
  assert.equal(inst._padContacts.size, 0)
  assert.equal(inst.onLanePadTouchEnd(mkPadTouch(11, 90, 520, { lane: 1, slotId: 'L1-S1', round: 1 })), false)
  assert.equal(inst._engine.getState().records.length, 1, 'stale wet-hand double tap must not record L1-S2')

  // 3. Even a same-lane tap carrying the new target (L1-S2, round 1) before setData render settles is blocked!
  assert.equal(inst.onLanePadTouchStart(mkPadTouch(12, 90, 520, { lane: 1, slotId: 'L1-S2', round: 1 })), false)
  assert.equal(inst._engine.getState().records.length, 1)

  // 4. Concurrent touch on Lane 2 (L2-S1, round 1) while Lane 1 is awaiting refresh MUST NOT be blocked!
  assert.equal(inst.onLanePadTouchStart(mkPadTouch(13, 250, 520, { lane: 2, slotId: 'L2-S1', round: 1 })), true)
  assert.equal(inst.onLanePadTouchEnd(mkPadTouch(13, 250, 520, { lane: 2, slotId: 'L2-S1', round: 1 })), true)
  assert.equal(inst._engine.getState().records.length, 2)
  assert.equal(inst._engine.getState().records[1].slotId, 'L2-S1')

  // 5. Once Lane 1's view refresh callback completes, Lane 1 immediately accepts L1-S2!
  const lane1Rendered = pendingRenderCallbacks.shift()
  lane1Rendered()
  // Stale dataset (L1-S1) is STILL rejected even after refresh completes.
  assert.equal(inst.onLanePadTouchStart(mkPadTouch(14, 90, 520, { lane: 1, slotId: 'L1-S1', round: 1 })), false)
  // Current displayed target (L1-S2, round 1) succeeds cleanly.
  assert.equal(inst.onLanePadTouchStart(mkPadTouch(15, 90, 520, { lane: 1, slotId: 'L1-S2', round: 1 })), true)
  assert.equal(inst.onLanePadTouchEnd(mkPadTouch(15, 90, 520, { lane: 1, slotId: 'L1-S2', round: 1 })), true)
  assert.equal(inst._engine.getState().records.length, 3)
  assert.equal(inst._engine.getState().records[2].slotId, 'L1-S2')

  // 6. Fallback timeout automatically releases lane lock even if setData callback never fires.
  // Lane 2 callback was never flushed yet; advancing 300ms releases Lane 2 lock cleanly.
  env.advance(300)
  assert.equal(inst.onLanePadTouchStart(mkPadTouch(16, 250, 520, { lane: 2, slotId: 'L2-S2', round: 1 })), true)
  assert.equal(inst.onLanePadTouchEnd(mkPadTouch(16, 250, 520, { lane: 2, slotId: 'L2-S2', round: 1 })), true)
  assert.equal(inst._engine.getState().records.length, 4)
  assert.equal(inst._engine.getState().records[3].slotId, 'L2-S2')

  // 7. Verify WXML binds explicit display target attributes on both single and per-lane pads.
  const wxml = fs.readFileSync(path.join(INTERVAL_DIR, 'interval.wxml'), 'utf8')
  assert.match(wxml, /data-lane="\{\{fp \? fp\.l : 0\}\}"[\s\S]*data-slot-id="\{\{fp \? fp\.id : ''\}\}"[\s\S]*data-round="\{\{fp \? fp\.rd : 0\}\}"/)
  assert.match(wxml, /data-lane="\{\{item\.no\}\}"[\s\S]*data-slot-id="\{\{item\.id\}\}"[\s\S]*data-round="\{\{item\.rd\}\}"/)
})

test('interval-component: v2.0.24 P1-02 60s 正常同权限续验不吞触壁不关管理抽屉，真实切队/失权仍立刻作废清敏', async t => {
  const env = mountIntervalComponent(t, { wxOpts: { owner: OWNER_A, role: 'coach', teamIds: ['t-1', 't-2'] } })
  await flushAll()
  const { inst, wx } = env

  await inst.onOpenRoster({ currentTarget: { dataset: { lane: 1, slot: 'L1-S1' } } })
  assert.equal(await inst.onPickRosterSwimmer({ currentTarget: { dataset: { id: 'sw-1' } } }), true)
  inst.onAdjustConfig({ currentTarget: { dataset: { field: 'repetitions', value: 3 } } })
  inst.onAdjustConfig({ currentTarget: { dataset: { field: 'staggerSeconds', value: 2 } } })
  assert.equal(inst.onStartInterval(), true)
  env.advance(3000)

  const mkSingleTouch = (id, x, y, slotId, round) => ({
    currentTarget: { dataset: { lane: 1, slotId, round } },
    touches: [{ identifier: id, clientX: x, clientY: y }],
    changedTouches: [{ identifier: id, clientX: x, clientY: y }]
  })

  // 1. Coach presses touch pad and holds while 60s routine re-verification succeeds with identical permissions.
  const authRoundBefore = inst._authRound
  const prevSession = getAssistantAuthSession()
  const prevExpiresAt = prevSession ? prevSession.expiresAt : 0

  assert.equal(inst.onPrimaryTouchStart(mkSingleTouch(21, 180, 560, 'L1-S1', 1)), true)
  assert.equal(inst._padContacts.size, 1)

  // Advance clock & trigger routine same-permission recheck while finger is still held down.
  env.advance(5000)
  await inst._verifyAuthorization()

  assert.equal(inst._authRound, authRoundBefore, 'normal same-permission renewal MUST NOT increment _authRound')
  assert.equal(inst._padContacts.size, 1, 'normal same-permission renewal MUST NOT clear active _padContacts')
  const renewedSession = getAssistantAuthSession()
  assert.ok(renewedSession && renewedSession.expiresAt > prevExpiresAt, 'auth session expiresAt must refresh on renewal')

  // Release finger -> touch commits cleanly!
  assert.equal(inst.onPrimaryTouchEnd(mkSingleTouch(21, 180, 560, 'L1-S1', 1)), true)
  assert.equal(inst._engine.getState().records.length, 1)
  assert.equal(inst._engine.getState().records[0].slotId, 'L1-S1')

  // 2. Open Manage Drawer and trigger normal same-permission recheck -> drawer MUST remain open!
  assert.equal(inst.onOpenManageDrawer(), true)
  assert.equal(inst.data.manageOpen, true)
  env.advance(1000)
  await inst._verifyAuthorization()
  assert.equal(inst._authRound, authRoundBefore)
  assert.equal(inst.data.manageOpen, true, 'normal same-permission renewal MUST NOT close open manage drawer')
  assert.ok(inst.data.manageState)
  inst.onCloseManageDrawer()

  // 3. Reverse check: real team-scope change while holding touch pad MUST bump _authRound, clear contacts & scrub PII!
  assert.equal(inst.onPrimaryTouchStart(mkSingleTouch(22, 180, 560, 'L1-S2', 1)), true)
  assert.equal(inst._padContacts.size, 1)
  wx.state.teamIds = ['t-2'] // drop t-1!
  await inst._verifyAuthorization()
  assert.ok(inst._authRound > authRoundBefore, 'real team-scope change MUST increment _authRound')
  assert.equal(inst._padContacts.size, 0, 'real team-scope change MUST clear active _padContacts')
  assert.equal(inst.onPrimaryTouchEnd(mkSingleTouch(22, 180, 560, 'L1-S2', 1)), false)
  assert.equal(inst._engine, null)
  assert.doesNotMatch(JSON.stringify(inst.data), /张三|sw-1/)

  // 4. Reverse check: role revocation while manage drawer is open MUST close drawer & scrub immediately.
  assert.equal(inst.onStartInterval(), true)
  env.advance(1000)
  assert.equal(inst.onOpenManageDrawer(), true)
  const roundBeforeRevoke = inst._authRound
  wx.state.role = 'parent'
  await inst._verifyAuthorization()
  assert.ok(inst._authRound > roundBeforeRevoke)
  assert.equal(inst.data.access, 'denied')
  assert.equal(inst.data.manageOpen, false)
  assert.equal(inst._padContacts.size, 0)
})

test('interval-component: v2.0.24 P1-03 全道收尾确认锁定 (slotId, round) 集合，期间新出发拒绝静默多跳并要求重确认', async t => {
  const env = mountIntervalComponent(t)
  await flushAll()
  const { inst, wx } = env

  // Config A, 1 lane, 3 swimmers, 3 reps, rest 10s, stagger 2s.
  inst.onSelectRestMode({ currentTarget: { dataset: { mode: 'individual' } } })
  inst.onAdjustConfig({ currentTarget: { dataset: { field: 'repetitions', value: 3 } } })
  inst.onAdjustConfig({ currentTarget: { dataset: { field: 'restSeconds', value: 10 } } })
  inst.onAdjustConfig({ currentTarget: { dataset: { field: 'staggerSeconds', value: 2 } } })
  inst.onChangeSwimmerCount({ currentTarget: { dataset: { delta: 1 } } }) // 2 -> 3 swimmers
  assert.equal(inst.onStartInterval(), true)

  // Advance to t=5000ms: all 3 swimmers (L1-S1, L1-S2, L1-S3) are SWIMMING in round 1.
  env.advance(5000)
  // Touch L1-S1 -> enters RESTING until 15000ms (will depart for round 2 at 15000ms).
  assert.equal(inst.onSwimmerTouch({ currentTarget: { dataset: { lane: 1, slot: 'L1-S1' } } }), true)
  assert.equal(inst._engine.getState().records.length, 1)

  // Open Manage Drawer and request finishLaneRound -> locks exact 2-swimmer set: L1-S2(r1), L1-S3(r1).
  assert.equal(inst.onOpenManageDrawer(), true)
  assert.equal(inst.onManageRequestFinishLane(), true)
  assert.equal(inst.data.manageConfirm.type, 'finishLane')
  assert.equal(inst.data.manageConfirm.pendingCount, 2)
  assert.deepEqual(
    inst.data.manageConfirm.targets.map(item => `${item.slotId}:${item.round}`),
    ['L1-S2:1', 'L1-S3:1']
  )

  // While coach reads the dialog, time advances past 15000ms -> L1-S1 departs for round 2 (now 3 pending)!
  env.advance(10500)
  wx.toasts.length = 0

  // First confirm MUST reject executing (refuse silently skipping 3 people) and refresh confirm to 3-swimmer set!
  assert.equal(inst.onManageConfirmAction(), false)
  assert.equal(inst._engine.getState().records.length, 1, 'MUST NOT silently skip newly departed swimmer')
  assert.equal(inst.data.manageOpen, true)
  assert.equal(inst.data.manageConfirm.pendingCount, 3)
  assert.deepEqual(
    inst.data.manageConfirm.targets.map(item => `${item.slotId}:${item.round}`),
    ['L1-S1:2', 'L1-S2:1', 'L1-S3:1']
  )
  assert.match(inst.data.manageConfirm.desc, /已变化.*3 名/)
  assert.ok(wx.toasts.some(msg => msg.includes('待收尾队员已变化')))

  // Coach re-confirms updated 3-swimmer set -> executes at exact same sampled activeMs and skips all 3!
  assert.equal(inst.onManageConfirmAction(), true)
  assert.equal(inst.data.manageOpen, false)
  const recs = inst._engine.getState().records
  assert.equal(recs.length, 4)
  const skipped = recs.slice(1)
  assert.equal(skipped.every(r => r.status === 'SKIPPED'), true)
  assert.deepEqual(
    skipped.map(r => `${r.slotId}:${r.round}`).sort(),
    ['L1-S1:2', 'L1-S2:1', 'L1-S3:1']
  )
  assert.equal(new Set(skipped.map(r => r.recordedAtMs)).size, 1, 'all 3 skipped records must share exact same sampled activeMs')
})

test('interval-component: v2.0.24 P1-04 20人全道收尾后暂停态撤销一次性完整刷新（零截断残留与零 _deferredTickPatch）', async t => {
  const { projectIntervalView, diffView } = require('../../miniprogram/training-assistant/interval/interval-view')
  const env = mountIntervalComponent(t)
  await flushAll()
  const { inst } = env

  // Configure 1 lane × 20 swimmers, Config A, simultaneous start (stagger 0s).
  inst.onSelectRestMode({ currentTarget: { dataset: { mode: 'individual' } } })
  inst.onAdjustConfig({ currentTarget: { dataset: { field: 'repetitions', value: 3 } } })
  inst.onAdjustConfig({ currentTarget: { dataset: { field: 'staggerSeconds', value: 0 } } })
  for (let i = 0; i < 18; i++) {
    inst.onChangeSwimmerCount({ currentTarget: { dataset: { delta: 1 } } })
  }
  assert.equal(inst.data.cfg.activeSwimmerCount, 20)
  assert.equal(inst.onStartInterval(), true)
  env.advance(2000)

  // Finish entire 20-swimmer lane -> all 20 transition SWIMMING -> RESTING with 20 SKIPPED records.
  assert.equal(inst.onFinishLaneRound({ currentTarget: { dataset: { lane: 1 } } }), true)
  // Pause session (no 50ms tick timer while PAUSED).
  assert.equal(inst.onPauseInterval(), true)
  assert.equal(inst.data.st, 'PAUSED')
  assert.equal(inst._tickTimer, null)
  assert.equal(inst.data.sum.sc, 20)

  // Undo the 20-swimmer finishLaneRound while PAUSED -> MUST emit full un-truncated diff in one shot!
  inst._patches.length = 0
  assert.equal(inst.onUndoAction(), true)
  assert.equal(inst._deferredTickPatch, null, 'PAUSED undo MUST NOT leave any _deferredTickPatch')
  assert.equal(inst._viewDiffer.hasDeferred(), false, 'viewDiffer MUST NOT defer any fields in PAUSED state')
  assert.equal(inst._patches.length, 1, 'PAUSED 20-swimmer undo must flush in one complete setData')
  assert.ok(measurePatchBytes(inst._patches[0]) > 960, 'test must actually exercise >960B full PAUSED undo payload')

  // Verify ALL 20 swimmers in rendered data immediately reverted to SWIMMING with zero half-undone residue.
  assert.equal(inst.data.sum.sc, 0)
  assert.equal(inst.data.recent.length, 0)
  assert.equal(inst.data.canUndo, false)
  assert.equal(inst.data.ln[0].s.length, 20)
  for (let i = 0; i < 20; i++) {
    assert.equal(inst.data.ln[0].s[i].ph, 'SWIMMING', `swimmer ${i + 1} must revert to SWIMMING immediately`)
    assert.equal(inst.data.ln[0].s[i].c, '', `swimmer ${i + 1} rest countdown must be cleared immediately`)
  }
  assert.equal(
    diffView(inst._viewDiffer.getLastView(), projectIntervalView(inst._engine, inst._focusOptions())),
    null,
    'committed view must match full post-undo engine view with 0 drift'
  )
})

test('interval-component: v2.0.24 补强B 显式锁定休息中/待发令队员时触壁按钮标签动态切换（绝不误标为已游）', async t => {
  const env = mountIntervalComponent(t)
  await flushAll()
  const { inst } = env

  // Single-lane Config A, 2 swimmers, rest 15s, stagger 5s.
  inst.onSelectRestMode({ currentTarget: { dataset: { mode: 'individual' } } })
  inst.onAdjustConfig({ currentTarget: { dataset: { field: 'repetitions', value: 3 } } })
  inst.onAdjustConfig({ currentTarget: { dataset: { field: 'restSeconds', value: 15 } } })
  inst.onAdjustConfig({ currentTarget: { dataset: { field: 'staggerSeconds', value: 5 } } })
  assert.equal(inst.onStartInterval(), true)
  env.advance(1000) // L1-S1 SWIMMING, L1-S2 WAITING (4.0s left)

  // Auto-focus SWIMMING -> label is '已游'.
  assert.equal(inst.data.fp.tl, '已游')
  assert.equal(inst.data.pads[0].tl, '已游')

  // Explicitly lock WAITING swimmer L1-S2 -> label MUST be '待发' (NOT '已游')!
  inst.onSelectFocus({ currentTarget: { dataset: { lane: 1, slot: 'L1-S2' } } })
  assert.equal(inst.data.exF, true)
  assert.equal(inst.data.fp.ok, false)
  assert.equal(inst.data.fp.tl, '待发')
  assert.notEqual(inst.data.fp.tl, '已游')
  assert.match(inst.data.f, /4\.0s/)
  assert.equal(inst.data.pads[0].tl, '待发')

  // Touch L1-S1 -> enters RESTING (15.0s left); explicitly lock L1-S1 -> label MUST be '休余' (NOT '已游')!
  assert.equal(inst.onSwimmerTouch({ currentTarget: { dataset: { lane: 1, slot: 'L1-S1' } } }), true)
  inst.onSelectFocus({ currentTarget: { dataset: { lane: 1, slot: 'L1-S1' } } })
  assert.equal(inst.data.fp.ok, false)
  assert.equal(inst.data.fp.tl, '休余')
  assert.notEqual(inst.data.fp.tl, '已游')
  assert.match(inst.data.f, /15\.0s/)
  assert.equal(inst.data.pads[0].tl, '休余')

  // Verify interval.wxml binds dynamic fp.tl / item.tl instead of hardcoding '已游'.
  const wxml = fs.readFileSync(path.join(INTERVAL_DIR, 'interval.wxml'), 'utf8')
  assert.doesNotMatch(wxml, /'已游 ' \+ f/)
  assert.match(wxml, /fp\.tl/)
  assert.match(wxml, /item\.tl/)
})

test('interval-component: v2.0.25 人数步进上下界(1/20)禁用态、当前泳道独立增减且保留已绑定号位', async t => {
  const env = mountIntervalComponent(t)
  await flushAll()
  const { inst } = env

  assert.equal(inst.data.cfg.activeSwimmerCount, 2)
  assert.equal(inst.data.cfg.canDecSwimmer, true)
  assert.equal(inst.data.cfg.canIncSwimmer, true)

  // Lower bound (1): disabled and clamped.
  inst.onChangeSwimmerCount({ currentTarget: { dataset: { delta: -1 } } })
  assert.equal(inst.data.cfg.activeSwimmerCount, 1)
  assert.equal(inst.data.cfg.canDecSwimmer, false)
  assert.equal(inst.data.cfg.canIncSwimmer, true)
  inst.onChangeSwimmerCount({ currentTarget: { dataset: { delta: -1 } } })
  assert.equal(inst.data.cfg.activeSwimmerCount, 1)

  // Increase Lane 1 to 3 and bind 张三 to L1-S2.
  inst.onChangeSwimmerCount({ currentTarget: { dataset: { delta: 1 } } })
  inst.onChangeSwimmerCount({ currentTarget: { dataset: { delta: 1 } } })
  assert.equal(inst.data.cfg.activeSwimmerCount, 3)
  await inst.onOpenRoster({ currentTarget: { dataset: { lane: 1, slot: 'L1-S2' } } })
  assert.equal(await inst.onPickRosterSwimmer({ currentTarget: { dataset: { id: 'sw-1' } } }), true)
  assert.equal(inst.data.cfg.activeSwimmers[1].name, '张三')
  assert.equal(inst.data.cfg.activeSwimmers[1].bound, true)

  // Add Lane 2 and adjust Lane 2 independently -> Lane 1 count & bound slot remain intact.
  inst.onAddLane()
  assert.equal(inst.data.cfg.activeLaneNo, 2)
  assert.equal(inst.data.cfg.activeSwimmerCount, 2)
  for (let i = 0; i < 3; i++) {
    inst.onChangeSwimmerCount({ currentTarget: { dataset: { delta: 1 } } })
  }
  assert.equal(inst.data.cfg.activeSwimmerCount, 5)

  // Switch back to Lane 1 -> still 3 swimmers with L1-S2 bound, grow to 20 upper bound preserving binding.
  inst.onSelectConfigLane({ currentTarget: { dataset: { lane: 1 } } })
  assert.equal(inst.data.cfg.activeSwimmerCount, 3)
  assert.equal(inst.data.cfg.activeSwimmers[1].name, '张三')
  for (let i = 0; i < 18; i++) {
    inst.onChangeSwimmerCount({ currentTarget: { dataset: { delta: 1 } } })
  }
  assert.equal(inst.data.cfg.activeSwimmerCount, 20)
  assert.equal(inst.data.cfg.canIncSwimmer, false)
  assert.equal(inst.data.cfg.canDecSwimmer, true)
  assert.equal(inst.data.cfg.activeSwimmers[1].name, '张三')
  assert.equal(inst.data.cfg.activeSwimmers[1].bound, true)

  // Shrink Lane 1 down to 2 -> L1-S2 still preserved, Lane 2 still 5.
  for (let i = 0; i < 18; i++) {
    inst.onChangeSwimmerCount({ currentTarget: { dataset: { delta: -1 } } })
  }
  assert.equal(inst.data.cfg.activeSwimmerCount, 2)
  assert.equal(inst.data.cfg.activeSwimmers[1].name, '张三')
  assert.equal(inst.data.cfg.activeSwimmers[1].bound, true)
  inst.onSelectConfigLane({ currentTarget: { dataset: { lane: 2 } } })
  assert.equal(inst.data.cfg.activeSwimmerCount, 5)
})

test('interval-component: v2.0.25 错峰间隔同时/±1s(含步进至3s)/快捷胶囊无3s/单人忽略提示与全泳道共享', async t => {
  const env = mountIntervalComponent(t)
  await flushAll()
  const { inst } = env

  // Shortcut pills match drill: 同时 / 5s / 10s / 15s (no 3s pill).
  assert.deepEqual(inst.data.cfg.staggerPresets, [0, 5, 10, 15])
  assert.deepEqual(
    inst.data.cfg.staggerPresetItems.map(item => item.label),
    ['同时', '5s', '10s', '15s']
  )

  // Set to 同时 (0s) -> lower boundary disabled.
  inst.onAdjustConfig({ currentTarget: { dataset: { field: 'staggerSeconds', value: 0 } } })
  assert.equal(inst.data.cfg.staggerSeconds, 0)
  assert.equal(inst.data.cfg.staggerText, '同时')
  assert.equal(inst.data.cfg.canDecStagger, false)
  assert.equal(inst.data.cfg.canIncStagger, true)
  inst.onAdjustConfig({ currentTarget: { dataset: { field: 'staggerSeconds', delta: -1 } } })
  assert.equal(inst.data.cfg.staggerSeconds, 0)

  // Step ±1s to 3s (still supported by stepper even without 3s shortcut pill).
  for (let i = 0; i < 3; i++) {
    inst.onAdjustConfig({ currentTarget: { dataset: { field: 'staggerSeconds', delta: 1 } } })
  }
  assert.equal(inst.data.cfg.staggerSeconds, 3)
  assert.equal(inst.data.cfg.staggerText, '3s')
  assert.equal(inst.data.cfg.canDecStagger, true)
  assert.equal(inst.data.cfg.canIncStagger, true)

  // Upper bound (120s) disabled & clamped.
  inst.onAdjustConfig({ currentTarget: { dataset: { field: 'staggerSeconds', value: 119 } } })
  assert.equal(inst.data.cfg.canIncStagger, true)
  inst.onAdjustConfig({ currentTarget: { dataset: { field: 'staggerSeconds', delta: 1 } } })
  assert.equal(inst.data.cfg.staggerSeconds, 120)
  assert.equal(inst.data.cfg.staggerText, '120s')
  assert.equal(inst.data.cfg.canIncStagger, false)
  inst.onAdjustConfig({ currentTarget: { dataset: { field: 'staggerSeconds', delta: 1 } } })
  assert.equal(inst.data.cfg.staggerSeconds, 120)

  // Shortcut pills update cleanly and share across all lanes; single-swimmer ignore condition toggles by lane count.
  inst.onAdjustConfig({ currentTarget: { dataset: { field: 'staggerSeconds', value: 10 } } })
  assert.equal(inst.data.cfg.staggerSeconds, 10)
  assert.equal(inst.data.cfg.staggerText, '10s')

  inst.onChangeSwimmerCount({ currentTarget: { dataset: { delta: -1 } } }) // Lane 1 -> 1 swimmer
  assert.equal(inst.data.cfg.activeSwimmerCount, 1)
  inst.onAddLane() // Lane 2 -> 2 swimmers, shares staggerSeconds === 10
  assert.equal(inst.data.cfg.activeLaneNo, 2)
  assert.equal(inst.data.cfg.activeSwimmerCount, 2)
  assert.equal(inst.data.cfg.staggerSeconds, 10)
  inst.onAdjustConfig({ currentTarget: { dataset: { field: 'staggerSeconds', value: 15 } } })
  inst.onSelectConfigLane({ currentTarget: { dataset: { lane: 1 } } })
  assert.equal(inst.data.cfg.staggerSeconds, 15, 'staggerSeconds MUST be shared across all lanes')
  assert.equal(inst.data.cfg.activeSwimmerCount, 1)

  const wxml = fs.readFileSync(path.join(INTERVAL_DIR, 'interval.wxml'), 'utf8')
  assert.match(wxml, /错峰间隔（全部泳道）/)
  assert.match(wxml, /当前泳道仅 1 人，该道错峰间隔将自动忽略。/)
})

test('interval-component: v2.0.25 固定休息 ±5s 边界与两列滚轮选择(5s/61s/90s/91s/599s/600s)及非法组合拦截', async t => {
  const env = mountIntervalComponent(t)
  await flushAll()
  const { inst } = env

  assert.equal(inst.data.restMinOptions.length, 11)
  assert.equal(inst.data.restMinOptions[0], '00')
  assert.equal(inst.data.restMinOptions[10], '10')
  assert.equal(inst.data.restSecOptions.length, 60)
  assert.equal(inst.data.restSecOptions[0], '00')
  assert.equal(inst.data.restSecOptions[59], '59')

  // ±5s lower & upper boundary disabled states (5s..600s).
  inst.onAdjustConfig({ currentTarget: { dataset: { field: 'restSeconds', value: 10 } } })
  assert.equal(inst.data.cfg.canDecRest, true)
  inst.onAdjustConfig({ currentTarget: { dataset: { field: 'restSeconds', delta: -5 } } })
  assert.equal(inst.data.cfg.restSeconds, 5)
  assert.equal(inst.data.cfg.restTimeText, '00:05')
  assert.equal(inst.data.cfg.canDecRest, false)
  inst.onAdjustConfig({ currentTarget: { dataset: { field: 'restSeconds', delta: -5 } } })
  assert.equal(inst.data.cfg.restSeconds, 5)

  inst.onAdjustConfig({ currentTarget: { dataset: { field: 'restSeconds', value: 595 } } })
  assert.equal(inst.data.cfg.canIncRest, true)
  inst.onAdjustConfig({ currentTarget: { dataset: { field: 'restSeconds', delta: 5 } } })
  assert.equal(inst.data.cfg.restSeconds, 600)
  assert.equal(inst.data.cfg.restTimeText, '10:00')
  assert.equal(inst.data.cfg.canIncRest, false)
  inst.onAdjustConfig({ currentTarget: { dataset: { field: 'restSeconds', delta: 5 } } })
  assert.equal(inst.data.cfg.restSeconds, 600)

  // Valid two-column wheel selections covering full legal range including non-preset integer seconds.
  const validCases = [
    { picker: [0, 5], sec: 5, text: '00:05' },
    { picker: [1, 1], sec: 61, text: '01:01' },
    { picker: [1, 30], sec: 90, text: '01:30' },
    { picker: [1, 31], sec: 91, text: '01:31' },
    { picker: [9, 59], sec: 599, text: '09:59' },
    { picker: [10, 0], sec: 600, text: '10:00' }
  ]
  for (const item of validCases) {
    assert.equal(inst.onOpenRestModal(), true)
    assert.equal(inst.onRestWheelChange({ detail: { value: item.picker } }), true)
    assert.equal(inst.data.configModal.preview, item.text)
    assert.equal(inst.data.configModal.canConfirm, true)
    assert.equal(inst.data.configModal.error, '')
    assert.equal(inst.onConfirmRestModal(), true)
    assert.equal(inst.data.configModal, null)
    assert.equal(inst.data.cfg.restSeconds, item.sec)
    assert.equal(inst.data.cfg.restTimeText, item.text)
    assert.equal(inst._store.loadPreferences().preferences.restSeconds, item.sec)
  }

  // Illegal combinations (00:00..00:04 and 10:01..10:59) show red error, disable confirm, and reject direct confirm.
  inst.onAdjustConfig({ currentTarget: { dataset: { field: 'restSeconds', value: 20 } } })
  assert.equal(inst.onOpenRestModal(), true)
  for (const bad of [[0, 0], [0, 4], [10, 1], [10, 59]]) {
    assert.equal(inst.onRestWheelChange({ detail: { value: bad } }), true)
    assert.equal(inst.data.configModal.canConfirm, false)
    assert.ok(inst.data.configModal.error.length > 0, `expected error for ${bad.join(':')}`)
    assert.equal(inst.onConfirmRestModal(), false, `direct confirm MUST reject ${bad.join(':')}`)
    assert.equal(inst._draft.restSeconds, 20)
    assert.ok(inst.data.configModal, 'modal must stay open on illegal selection')
  }
  inst.onCloseConfigModal()
  assert.equal(inst._draft.restSeconds, 20)
})

test('interval-component: v2.0.25 时间滚轮弹窗回填、滚动预览、取消不改配置、重复确认幂等及 MM:SS 无 .000 显示', async t => {
  const env = mountIntervalComponent(t)
  await flushAll()
  const { inst } = env

  // Set rest to 91s (01:31) and verify backfill on open.
  assert.equal(inst.onOpenRestModal(), true)
  assert.equal(inst.onRestWheelChange({ detail: { value: [1, 31] } }), true)
  assert.equal(inst.onConfirmRestModal(), true)
  assert.equal(inst.data.cfg.restSeconds, 91)
  assert.equal(inst.data.cfg.restTimeText, '01:31')
  assert.doesNotMatch(inst.data.cfg.restTimeText, /\.000/)

  // Open again -> backfills [1, 31], preview '01:31'; scroll to [2, 15] -> preview updates without mutating draft.
  assert.equal(inst.onOpenRestModal(), true)
  assert.deepEqual(inst.data.configModal.pickerValue, [1, 31])
  assert.equal(inst.data.configModal.preview, '01:31')
  assert.doesNotMatch(inst.data.configModal.preview, /\.000/)
  assert.equal(inst.onRestWheelChange({ detail: { value: [2, 15] } }), true)
  assert.equal(inst.data.configModal.preview, '02:15')
  assert.doesNotMatch(inst.data.configModal.preview, /\.000/)
  assert.equal(inst._draft.restSeconds, 91, 'scrolling must NOT mutate draft before confirm')

  // Cancel / backdrop tap discards uncommitted scroll.
  assert.equal(inst.onCloseConfigModal(), true)
  assert.equal(inst.data.configModal, null)
  assert.equal(inst._draft.restSeconds, 91)
  assert.equal(inst.data.cfg.restTimeText, '01:31')

  // Re-open -> clean backfill [1, 31]; confirm once commits & closes; second confirm is idempotent no-op.
  assert.equal(inst.onOpenRestModal(), true)
  assert.deepEqual(inst.data.configModal.pickerValue, [1, 31])
  assert.equal(inst.onRestWheelChange({ detail: { value: [0, 45] } }), true)
  const capturedGen = inst.data.configModal.gen
  assert.equal(inst.onConfirmRestModal({ currentTarget: { dataset: { gen: capturedGen } } }), true)
  assert.equal(inst.data.cfg.restSeconds, 45)
  assert.equal(inst.data.cfg.restTimeText, '00:45')
  assert.equal(inst.data.configModal, null)

  const patchCountAfterConfirm = inst._patches.length
  assert.equal(inst.onConfirmRestModal({ currentTarget: { dataset: { gen: capturedGen } } }), false)
  assert.equal(inst.onConfirmRestModal(), false)
  assert.equal(inst._patches.length, patchCountAfterConfirm)
  assert.equal(inst.data.cfg.restSeconds, 45)
})

test('interval-component: v2.0.25 趟数步进上下界(1/200)禁用态及无多余趟数胶囊', async t => {
  const env = mountIntervalComponent(t)
  await flushAll()
  const { inst } = env

  assert.equal(inst.data.cfg.repetitions, 4)
  assert.equal(inst.data.cfg.canDecRep, true)
  assert.equal(inst.data.cfg.canIncRep, true)
  assert.equal(inst.data.cfg.repPresets, undefined)
  assert.equal(inst.data.cfg.repOptions, undefined)
  assert.equal(inst.onPickRepetitions, undefined)

  // Lower bound (1): disabled and clamped.
  for (let i = 0; i < 4; i++) {
    inst.onAdjustConfig({ currentTarget: { dataset: { field: 'repetitions', delta: -1 } } })
  }
  assert.equal(inst.data.cfg.repetitions, 1)
  assert.equal(inst.data.cfg.canDecRep, false)
  assert.equal(inst.data.cfg.canIncRep, true)

  // Upper bound (200): disabled and clamped.
  inst.onAdjustConfig({ currentTarget: { dataset: { field: 'repetitions', value: 199 } } })
  assert.equal(inst.data.cfg.canIncRep, true)
  inst.onAdjustConfig({ currentTarget: { dataset: { field: 'repetitions', delta: 1 } } })
  assert.equal(inst.data.cfg.repetitions, 200)
  assert.equal(inst.data.cfg.canIncRep, false)
  inst.onAdjustConfig({ currentTarget: { dataset: { field: 'repetitions', delta: 1 } } })
  assert.equal(inst.data.cfg.repetitions, 200)

  const wxml = fs.readFileSync(path.join(INTERVAL_DIR, 'interval.wxml'), 'utf8')
  assert.doesNotMatch(wxml, /repPresets/)
  assert.doesNotMatch(wxml, /无限/)
})

test('interval-component: v2.0.25 自定义距离有效值(25/75/150/333/1500)互斥高亮与严格拒绝非法值(绝不静默钳位)', async t => {
  const env = mountIntervalComponent(t)
  await flushAll()
  const { inst } = env

  assert.deepEqual(inst.data.cfg.distPresets, [25, 50, 100, 200, 400])
  assert.equal(inst.data.cfg.distanceMeters, 50)
  assert.equal(inst.data.cfg.isCustomDistance, false)
  assert.equal(inst.data.cfg.customDistanceLabel, '自定义')

  // Open distance modal -> pre-fills current value '50'.
  assert.equal(inst.onOpenDistanceModal(), true)
  assert.equal(inst.data.configModal.kind, 'distance')
  assert.equal(inst.data.configModal.input, '50')
  assert.equal(inst.data.configModal.error, '')

  // Strictly reject all invalid inputs without clamping 10 -> 25 or 1501 -> 1500!
  const invalidInputs = ['', '   ', '0', '10', '24', '1501', '-50', '50.5', '75m', 'abc', '99999999999999999999']
  for (const bad of invalidInputs) {
    assert.equal(inst.onDistanceModalInput({ detail: { value: bad } }), true)
    assert.equal(inst.data.configModal.error, '', 'typing should clear previous error')
    assert.equal(inst.onConfirmDistanceModal(), false, `MUST reject invalid distance "${bad}"`)
    assert.ok(inst.data.configModal && inst.data.configModal.error.length > 0, `MUST show error for "${bad}"`)
    assert.equal(inst._draft.distanceMeters, 50, `MUST NOT clamp or mutate draft for "${bad}"`)
    assert.equal(inst.data.cfg.distanceMeters, 50)
  }

  // Typing a valid character immediately clears error.
  assert.equal(inst.onDistanceModalInput({ detail: { value: '75' } }), true)
  assert.equal(inst.data.configModal.error, '')
  assert.equal(inst.onConfirmDistanceModal(), true)
  assert.equal(inst.data.configModal, null)
  assert.equal(inst.data.cfg.distanceMeters, 75)
  assert.equal(inst.data.cfg.isCustomDistance, true)
  assert.equal(inst.data.cfg.customDistanceLabel, '自定义 (75m)')
  assert.equal(inst._store.loadPreferences().preferences.distanceMeters, 75)

  // Valid boundary & non-25-multiple values including keyboard bindconfirm.
  assert.equal(inst.onOpenDistanceModal(), true)
  assert.equal(inst.data.configModal.input, '75')
  assert.equal(inst.onConfirmDistanceModal({ detail: { value: ' 150 ' } }), true)
  assert.equal(inst.data.cfg.distanceMeters, 150)
  assert.equal(inst.data.cfg.isCustomDistance, true)
  assert.equal(inst.data.cfg.customDistanceLabel, '自定义 (150m)')

  assert.equal(inst.onOpenDistanceModal(), true)
  assert.equal(inst.onDistanceModalInput({ detail: { value: '333' } }), true)
  assert.equal(inst.onConfirmDistanceModal(), true)
  assert.equal(inst.data.cfg.distanceMeters, 333)
  assert.equal(inst.data.cfg.isCustomDistance, true)

  assert.equal(inst.onOpenDistanceModal(), true)
  assert.equal(inst.onDistanceModalInput({ detail: { value: '1500' } }), true)
  assert.equal(inst.onConfirmDistanceModal(), true)
  assert.equal(inst.data.cfg.distanceMeters, 1500)
  assert.equal(inst.data.cfg.isCustomDistance, true)
  assert.equal(inst.data.cfg.customDistanceLabel, '自定义 (1500m)')

  // Preset value entered via custom modal (25m) highlights preset only (mutually exclusive with custom).
  assert.equal(inst.onOpenDistanceModal(), true)
  assert.equal(inst.onDistanceModalInput({ detail: { value: '25' } }), true)
  assert.equal(inst.onConfirmDistanceModal(), true)
  assert.equal(inst.data.cfg.distanceMeters, 25)
  assert.equal(inst.data.cfg.isCustomDistance, false)
  assert.equal(inst.data.cfg.customDistanceLabel, '自定义')

  // Clicking preset pill while custom is active clears custom highlight.
  assert.equal(inst.onOpenDistanceModal(), true)
  assert.equal(inst.onDistanceModalInput({ detail: { value: '75' } }), true)
  assert.equal(inst.onConfirmDistanceModal(), true)
  assert.equal(inst.data.cfg.isCustomDistance, true)
  inst.onAdjustConfig({ currentTarget: { dataset: { field: 'distanceMeters', value: 100 } } })
  assert.equal(inst.data.cfg.distanceMeters, 100)
  assert.equal(inst.data.cfg.isCustomDistance, false)
  assert.equal(inst.data.cfg.customDistanceLabel, '自定义')
})

test('interval-component: v2.0.25 配置弹窗权限/切队/断网/过期/切模式/隐藏/卸载/迟到事件闭环与阻止开赛恢复', async t => {
  // Capture network status listener for offline test.
  let netListener = null
  const env = mountIntervalComponent(t, { wxOpts: { owner: OWNER_A, role: 'coach', teamIds: ['t-1', 't-2'] } })
  env.wx.onNetworkStatusChange = fn => { netListener = fn }
  await flushAll()
  // Re-watch device so mock captures netListener.
  env.inst._watchDevice()
  const { inst, wx } = env

  // 1. Open modal blocks mode switch, back, start, and recovery restore; closing discards uncommitted edits.
  inst._pendingRecovery = {
    version: 1,
    sessionId: 'rec-modal-guard',
    status: 'PAUSED',
    activeMs: 5000,
    revision: 2,
    config: {
      laneCount: 1,
      repetitions: 2,
      distanceMeters: 50,
      restMode: 'individual',
      restSeconds: 20,
      staggerSeconds: 5,
      lanes: [{ laneNo: 1, label: '1道', swimmers: [{ slotId: 'L1-S1', swimmerId: null, name: '1号', order: 0 }] }]
    },
    lanes: [],
    records: [],
    undoStack: []
  }

  assert.equal(inst.onOpenRestModal(), true)
  const restGen1 = inst.data.configModal.gen
  assert.equal(inst.onRestWheelChange({ detail: { value: [3, 0] } }), true)
  assert.equal(inst.onSwitchToSession(), false)
  assert.equal(inst.onSwitchToDrill(), false)
  inst.onBack()
  assert.equal(inst._events.filter(e => e.name === 'hostswitch' || e.name === 'hostback').length, 0)
  assert.equal(inst.onStartInterval(), false)
  assert.equal(inst.onRestoreRecovery(), false)
  assert.equal(inst._engine, null)

  // Close modal -> uncommitted 03:00 discarded; stale gen1 events rejected even after re-opening.
  assert.equal(inst.onCloseConfigModal(), true)
  assert.equal(inst._draft.restSeconds, 20)
  inst._pendingRecovery = null
  assert.equal(inst.onOpenRestModal(), true)
  const restGen2 = inst.data.configModal.gen
  assert.ok(restGen2 > restGen1)
  assert.equal(inst.onRestWheelChange({ currentTarget: { dataset: { gen: restGen1 } }, detail: { value: [4, 0] } }), false)
  assert.equal(inst.onConfirmRestModal({ currentTarget: { dataset: { gen: restGen1 } } }), false)
  assert.equal(inst._draft.restSeconds, 20)
  inst.onCloseConfigModal()

  // After closing modal, mode switch is allowed again.
  assert.equal(inst.onSwitchToSession(), true)
  assert.equal(inst._events.at(-1).name, 'hostswitch')

  // 2. Stale distance modal late events rejected across close & reopen.
  assert.equal(inst.onOpenDistanceModal(), true)
  const distGen1 = inst.data.configModal.gen
  assert.equal(inst.onDistanceModalInput({ detail: { value: '125' } }), true)
  inst.onCloseConfigModal()
  assert.equal(inst.onDistanceModalInput({ detail: { value: '125' } }), false)
  assert.equal(inst.onConfirmDistanceModal({ detail: { value: '125' } }), false)
  assert.equal(inst.onOpenDistanceModal(), true)
  assert.equal(inst.onDistanceModalInput({ currentTarget: { dataset: { gen: distGen1 } }, detail: { value: '125' } }), false)
  assert.equal(inst.onConfirmDistanceModal({ currentTarget: { dataset: { gen: distGen1 } }, detail: { value: '125' } }), false)
  assert.equal(inst._draft.distanceMeters, 50)

  // 3. Offline (unknown) closes modal silently, clears state & rejects late events.
  assert.ok(netListener, 'network listener must be registered')
  const genBeforeOffline = inst._configModalGen
  netListener({ isConnected: false })
  assert.equal(inst.data.access, 'unknown')
  assert.equal(inst.data.configModal, null)
  assert.equal(inst._configModal, null)
  assert.ok(inst._configModalGen > genBeforeOffline)
  assert.equal(inst.onConfirmDistanceModal(), false)

  // Re-verify online -> allowed again.
  await inst._verifyAuthorization()
  assert.equal(inst.data.access, 'allowed')

  // 4. Team-scope change closes modal silently & invalidates late confirm.
  assert.equal(inst.onOpenDistanceModal(), true)
  const genBeforeTeamChange = inst._configModalGen
  assert.equal(inst.onDistanceModalInput({ detail: { value: '175' } }), true)
  wx.state.teamIds = ['t-2']
  await inst._verifyAuthorization()
  assert.equal(inst.data.configModal, null)
  assert.equal(inst._configModal, null)
  assert.ok(inst._configModalGen > genBeforeTeamChange)
  assert.equal(inst.onConfirmDistanceModal(), false)
  assert.equal(inst._draft.distanceMeters, 50)

  // 5. Role revocation (parent) closes modal silently & prevents reopening.
  assert.equal(inst.onOpenRestModal(), true)
  wx.state.role = 'parent'
  await inst._verifyAuthorization()
  assert.equal(inst.data.access, 'denied')
  assert.equal(inst.data.configModal, null)
  assert.equal(inst._configModal, null)
  assert.equal(inst.onOpenRestModal(), false)
  assert.equal(inst.onOpenDistanceModal(), false)

  // Restore coach role for hide / relay-expiry / unload checks.
  wx.state.role = 'coach'
  await inst._verifyAuthorization()
  assert.equal(inst.data.access, 'allowed')

  // 6. onHide silently closes modal and blocks late events while hidden.
  assert.equal(inst.onOpenDistanceModal(), true)
  assert.equal(inst.onDistanceModalInput({ detail: { value: '225' } }), true)
  const genBeforeHide = inst._configModalGen
  inst.onHide()
  assert.equal(inst.data.configModal, null)
  assert.equal(inst._configModal, null)
  assert.ok(inst._configModalGen > genBeforeHide)
  assert.notEqual(inst.onConfirmDistanceModal(), true)
  assert.equal(intervalPageDef.onConfirmDistanceModal.call(inst), false)
  assert.equal(inst._draft.distanceMeters, 50)

  // 7. Relayed auth expiry silently closes modal & blocks late confirm.
  inst.onShow()
  await flushAll()
  const relayAuth = {
    status: 'allowed',
    account: OWNER_A.account,
    scope: OWNER_A.scope,
    role: 'coach',
    teamScope: ['t-2'],
    teams: [{ id: 't-2', name: '分队 t-2', status: 'active' }]
  }
  const relaySession = setAssistantAuthSession(relayAuth, { mode: 'interval' })
  inst._armHandoffExpiry(relaySession.expiresAt)
  assert.equal(inst.onOpenRestModal(), true)
  assert.equal(inst.onRestWheelChange({ detail: { value: [2, 0] } }), true)
  env.advance(AUTH_SESSION_TTL_MS + 100)
  assert.equal(inst.data.access, 'unknown')
  assert.equal(inst.data.configModal, null)
  assert.equal(inst._configModal, null)
  assert.equal(inst.onConfirmRestModal(), false)
  assert.equal(inst._draft.restSeconds, 20)

  // 8. Unload / _hostTeardown closes modal with ZERO extra setData calls!
  await inst._verifyAuthorization()
  assert.equal(inst.data.access, 'allowed')
  assert.equal(inst.onOpenDistanceModal(), true)
  assert.equal(inst.onDistanceModalInput({ detail: { value: '300' } }), true)
  const genBeforeUnload = inst._configModalGen
  const patchesBeforeUnload = inst._patches.length
  env.detach()
  assert.equal(inst._patches.length, patchesBeforeUnload, 'unload / _hostTeardown MUST NOT emit extra setData')
  assert.equal(inst._configModal, null)
  assert.equal(inst.data.configModal, null)
  assert.ok(inst._configModalGen > genBeforeUnload)
  assert.equal(inst.onConfirmDistanceModal(), undefined)
  assert.equal(intervalPageDef.onConfirmDistanceModal.call(inst), false)
  assert.equal(inst._draft.distanceMeters, 50)
})

test('interval-component: v2.0.25 RUNNING/PAUSED/FINISHED 禁止配置弹窗、50ms 差量 0 携带弹窗字段与 WXML/WXSS 结构校验', async t => {
  const env = mountIntervalComponent(t)
  await flushAll()
  const { inst } = env

  // Configure 1 lane, 1 swimmer, 1 rep so we can verify RUNNING, PAUSED, and FINISHED cleanly.
  inst.onChangeSwimmerCount({ currentTarget: { dataset: { delta: -1 } } })
  inst.onAdjustConfig({ currentTarget: { dataset: { field: 'repetitions', value: 1 } } })
  assert.equal(inst.onStartInterval(), true)
  assert.equal(inst.data.st, 'RUNNING')
  assert.equal(inst.data.configModal, null)

  // 1. RUNNING blocks opening & submitting config modals.
  assert.equal(inst.onOpenRestModal(), false)
  assert.equal(inst.onOpenDistanceModal(), false)
  assert.equal(inst.onRestWheelChange({ detail: { value: [1, 0] } }), false)
  assert.equal(inst.onConfirmRestModal(), false)
  assert.equal(inst.onDistanceModalInput({ detail: { value: '150' } }), false)
  assert.equal(inst.onConfirmDistanceModal(), false)
  assert.equal(inst.data.configModal, null)

  // 2. 50ms high-frequency diff patches carry ZERO configModal / modal option fields & stay within 960B budget.
  inst._patches.length = 0
  for (let i = 0; i < 6; i++) env.advance(50)
  assert.ok(inst._patches.length >= 1)
  for (const patch of inst._patches) {
    assert.equal(Object.prototype.hasOwnProperty.call(patch, 'configModal'), false)
    assert.equal(Object.prototype.hasOwnProperty.call(patch, 'restMinOptions'), false)
    assert.equal(Object.prototype.hasOwnProperty.call(patch, 'restSecOptions'), false)
    assert.equal(Object.prototype.hasOwnProperty.call(patch, 'cfg'), false)
    assert.ok(measurePatchBytes(patch) <= 960)
  }

  // 3. PAUSED blocks opening & submitting config modals.
  assert.equal(inst.onPauseInterval(), true)
  assert.equal(inst.data.st, 'PAUSED')
  assert.equal(inst.onOpenRestModal(), false)
  assert.equal(inst.onOpenDistanceModal(), false)
  assert.equal(inst.onConfirmRestModal(), false)
  assert.equal(inst.onConfirmDistanceModal(), false)

  // 4. FINISHED blocks opening & submitting config modals, and snapshots/archives carry 0 configModal fields.
  assert.equal(inst.onResumeInterval(), true)
  env.advance(1000)
  assert.equal(inst.onSwimmerTouch({ currentTarget: { dataset: { lane: 1, slot: 'L1-S1' } } }), true)
  assert.equal(inst.data.st, 'FINISHED')
  assert.equal(inst.onOpenRestModal(), false)
  assert.equal(inst.onOpenDistanceModal(), false)
  assert.equal(inst.onSaveArchive(), true)
  const history = inst._store.listHistory()
  assert.equal(history.length, 1)
  const archived = inst._store.loadArchive(history[0].sessionId)
  assert.equal(archived.ok, true)
  assert.doesNotMatch(JSON.stringify(archived.archive), /configModal/)

  // 5. Static WXML / WXSS alignment checks.
  const wxml = fs.readFileSync(path.join(INTERVAL_DIR, 'interval.wxml'), 'utf8')
  const wxss = fs.readFileSync(path.join(INTERVAL_DIR, 'interval.wxss'), 'utf8')
  assert.doesNotMatch(wxml, /onPickSwimmerCount|onPickStaggerSeconds|onPickRestSeconds|onPickRepetitions|onPickDistanceMeters/)
  assert.doesNotMatch(wxml, /iv-select-/)
  assert.match(wxml, /class="iv-picker-host"[^>]*bindchange="onRosterTeamChange"/)
  assert.match(wxml, /class="iv-config-dialog"/)
  assert.equal((wxml.match(/<picker-view-column\b/g) || []).length, 2, 'rest wheel must have exactly 2 columns (min & sec)')
  assert.match(wxml, /\{\{v2RestCompactText \|\| cfg\.restTimeText\}\}<\/text>\s*<text class="ta-v2-rest-edit">✎<\/text>/)
  assert.doesNotMatch(wxss, /\.iv-select-/)
  assert.match(wxss, /\.iv-picker-host\s*\{/)
  assert.match(wxss, /\.iv-dialog\s*\{[\s\S]*?height:\s*76vh/)
  assert.match(wxss, /\.iv-config-dialog\s*\{/)
  assert.match(wxss, /\.iv-wheel-picker\s*\{/)
  assert.match(wxss, /\.iv-wheel-col\s*\{/)
  assert.match(wxss, /\.iv-wheel-indicator\s*\{/)
  assert.match(wxss, /\.iv-wheel-item\s*\{/)
  assert.match(wxss, /\.iv-distance-input\s*\{/)
  assert.match(wxss, /\.iv-page \.iv-step-btn\.iv-action-disabled/)
  assert.match(wxss, /\.iv-page \.iv-primary-btn\.iv-action-disabled/)
})

test('interval-component: v2.0.26 P1-01 运行态撤销在 59975ms->60010ms 采样真实时间拦截过期发令与已到期后续发令，PAUSED 态按冻结时间正常撤销', async t => {
  // Part 1: Restored WAITING deadline = 60000ms, last tick = 59975ms, click onUndoAction at 60010ms -> rejected (SCHEDULED_TIME_EXPIRED), next tick fires 0 expired departures.
  await t.test('running_undo_rejects_expired_restored_deadline', async st => {
    const env = mountIntervalComponent(st)
    await flushAll()
    const { inst, wx } = env

    inst.onSelectRestMode({ currentTarget: { dataset: { mode: 'individual' } } })
    inst.onAdjustConfig({ currentTarget: { dataset: { field: 'repetitions', value: 2 } } })
    inst.onAdjustConfig({ currentTarget: { dataset: { field: 'staggerSeconds', value: 60 } } })
    assert.equal(inst.onStartInterval(), true)

    // Align 50ms tick phase to ...59975ms, 60025ms via pause/resume at 25ms.
    env.advance(25)
    assert.equal(inst.onPauseInterval(), true)
    assert.equal(inst.onResumeInterval(), true)

    // Advance to 50025ms and withdraw L1-S2 (scheduled WAITING dueMs = 60000ms).
    env.advance(50000)
    assert.equal(inst.onWithdrawSwimmer({ currentTarget: { dataset: { lane: 1, slot: 'L1-S2' } } }), true)
    assert.equal(inst._engine.getState().lanes[0].swimmers[1].phase, 'WITHDRAWN')

    // Advance to last tick 59975ms, then advance 35ms (clock = 60010ms, before next 60025ms tick fires!).
    env.advance(9950)
    assert.equal(inst._engine.getState().activeMs, 59975)
    env.advance(35)
    assert.equal(inst._engine.getState().activeMs, 59975, 'engine tick has not fired 60025ms yet')

    const audioSpy = st.mock.method(inst._drillCues, 'dispatchScheduledCues')
    wx.toasts.length = 0
    assert.equal(inst.onUndoAction(), false, 'RUNNING undo at 60010ms MUST reject restoring expired 60000ms deadline')
    assert.match(wx.toasts.at(-1) || '', /已过/)
    assert.equal(inst._engine.getState().activeMs, 60010)
    assert.equal(inst._engine.getState().lanes[0].swimmers[1].phase, 'WITHDRAWN')
    assert.equal(inst._engine.getState().lanes[0].swimmers[1].departureCount, 0)

    // Advance past next tick (60025ms) -> MUST NOT trigger any expired 60000ms departure!
    env.advance(50)
    assert.equal(inst._engine.getState().lanes[0].swimmers[1].phase, 'WITHDRAWN')
    assert.equal(inst._engine.getState().lanes[0].swimmers[1].departureCount, 0)
    const firedGo = audioSpy.mock.calls.flatMap(c => c.arguments[0]).filter(e => e.type === 'SWIMMER_GO')
    assert.equal(firedGo.length, 0)
  })

  // Part 2: Unified rest due at 60000ms, last tick at 59975ms, click onUndoAction at 60010ms -> advances due departure once (audio dedup + snapshot/view sync) and rejects undo (SUBSEQUENT_DEPARTURE_FIRED).
  await t.test('running_undo_advances_due_departure_and_rejects_with_audio_dedup', async st => {
    const env = mountIntervalComponent(st)
    await flushAll()
    const { inst, wx } = env

    inst.onSelectRestMode({ currentTarget: { dataset: { mode: 'all_lanes_sync' } } })
    inst.onSetLaneCount({ currentTarget: { dataset: { count: 2 } } })
    inst.onSelectConfigLane({ currentTarget: { dataset: { lane: 1 } } })
    inst.onChangeSwimmerCount({ currentTarget: { dataset: { delta: -1 } } })
    inst.onSelectConfigLane({ currentTarget: { dataset: { lane: 2 } } })
    inst.onChangeSwimmerCount({ currentTarget: { dataset: { delta: -1 } } })
    inst.onAdjustConfig({ currentTarget: { dataset: { field: 'repetitions', value: 2 } } })
    inst.onAdjustConfig({ currentTarget: { dataset: { field: 'restSeconds', value: 20 } } })
    inst.onAdjustConfig({ currentTarget: { dataset: { field: 'staggerSeconds', value: 0 } } })
    assert.equal(inst.onStartInterval(), true)

    env.advance(25)
    assert.equal(inst.onPauseInterval(), true)
    assert.equal(inst.onResumeInterval(), true)

    // Reach 40000ms exact (tick at 39975 + 25ms) and touch both lanes -> restUntilMs = 60000ms.
    env.advance(39950)
    assert.equal(inst._engine.getState().activeMs, 39975)
    env.advance(25)
    assert.equal(inst.onSwimmerTouch({ currentTarget: { dataset: { lane: 1, slot: 'L1-S1' } } }), true)
    assert.equal(inst.onSwimmerTouch({ currentTarget: { dataset: { lane: 2, slot: 'L2-S1' } } }), true)
    assert.equal(inst._engine.getState().lanes[0].restUntilMs, 60000)
    assert.equal(inst._engine.getState().lanes[1].restUntilMs, 60000)

    // Advance to tick 59975ms, then 35ms (clock = 60010ms before 60025ms tick!).
    env.advance(19975)
    assert.equal(inst._engine.getState().activeMs, 59975)
    assert.equal(inst._engine.getState().lanes[0].round, 1)
    env.advance(35)
    assert.equal(inst._engine.getState().activeMs, 59975)

    const audioSpy = st.mock.method(inst._drillCues, 'dispatchScheduledCues')
    wx.toasts.length = 0
    assert.equal(inst.onUndoAction(), false, 'RUNNING undo at 60010ms MUST advance 60000ms departure and reject undo')
    assert.match(wx.toasts.at(-1) || '', /后续发令/)
    const stNow = inst._engine.getState()
    assert.equal(stNow.activeMs, 60010)
    assert.equal(stNow.lanes[0].round, 2)
    assert.equal(stNow.lanes[1].round, 2)
    assert.equal(stNow.lanes[0].swimmers[0].phase, 'SWIMMING')
    assert.equal(stNow.lanes[0].swimmers[0].startMs, 60000)
    assert.equal(inst._store.loadActiveSnapshot().snapshot.revision, stNow.revision, 'snapshot must sync with advanced departure revision')
    assert.equal(inst.data.fp.rd, 2)
    assert.equal(inst.data.fp.ok, true)

    const goBeforeNextTick = audioSpy.mock.calls.flatMap(c => c.arguments[0]).filter(e => e.type === 'SWIMMER_GO')
    assert.equal(goBeforeNextTick.length, 1, 'due 60000ms departure cue must fire exactly once on undo check')

    // Next 50ms tick at 60025ms MUST NOT duplicate the 60000ms GO cue!
    env.advance(50)
    const goAfterNextTick = audioSpy.mock.calls.flatMap(c => c.arguments[0]).filter(e => e.type === 'SWIMMER_GO')
    assert.equal(goAfterNextTick.length, 1, 'subsequent tick MUST NOT replay deduplicated 60000ms GO cue')
  })

  // Part 3: Reverse check — PAUSED at 59975ms keeps frozen activeMs even after 5000ms wall time elapses and allows clean undo.
  await t.test('paused_undo_uses_frozen_activeMs', async st => {
    const env = mountIntervalComponent(st)
    await flushAll()
    const { inst } = env

    inst.onSelectRestMode({ currentTarget: { dataset: { mode: 'individual' } } })
    inst.onAdjustConfig({ currentTarget: { dataset: { field: 'repetitions', value: 2 } } })
    inst.onAdjustConfig({ currentTarget: { dataset: { field: 'staggerSeconds', value: 60 } } })
    assert.equal(inst.onStartInterval(), true)

    env.advance(50000)
    assert.equal(inst.onWithdrawSwimmer({ currentTarget: { dataset: { lane: 1, slot: 'L1-S2' } } }), true)
    env.advance(9975)
    assert.equal(inst.onPauseInterval(), true)
    assert.equal(inst._engine.getState().activeMs, 59975)

    // Wall clock advances 5000ms while PAUSED (past 60000ms wall time), but activeMs remains frozen at 59975ms!
    env.advance(5000)
    assert.equal(inst.onUndoAction(), true, 'PAUSED undo must use frozen activeMs=59975 (< 60000ms)')
    assert.equal(inst._engine.getState().activeMs, 59975)
    assert.equal(inst._engine.getState().lanes[0].swimmers[1].phase, 'WAITING')
    assert.equal(inst._engine.getState().lanes[0].swimmers[1].dueMs, 60000)
    assert.equal(inst.data.ln[0].s[1].ph, 'WAITING')
    assert.equal(inst.data.vp[1], 'W')
  })
})

test('interval-component: v2.0.26 P1-03 C模式4×20同步发令后50ms切至第2道首帧<=960B且20/20全员游进态与完整秒表 + 清理冗余类名 iv-mode-grid', async t => {
  const env = mountIntervalComponent(t)
  await flushAll()
  const { inst } = env

  // Configure C mode: 4 lanes × 20 swimmers, stagger 0s, rest 10s, 3 reps.
  inst.onSelectRestMode({ currentTarget: { dataset: { mode: 'all_lanes_sync' } } })
  inst.onSetLaneCount({ currentTarget: { dataset: { count: 4 } } })
  inst.onAdjustConfig({ currentTarget: { dataset: { field: 'repetitions', value: 3 } } })
  inst.onAdjustConfig({ currentTarget: { dataset: { field: 'restSeconds', value: 10 } } })
  inst.onAdjustConfig({ currentTarget: { dataset: { field: 'staggerSeconds', value: 0 } } })
  for (let laneNo = 1; laneNo <= 4; laneNo++) {
    inst.onSelectConfigLane({ currentTarget: { dataset: { lane: laneNo } } })
    for (let k = 0; k < 18; k++) {
      inst.onChangeSwimmerCount({ currentTarget: { dataset: { delta: 1 } } })
    }
    assert.equal(inst.data.cfg.activeSwimmerCount, 20)
  }

  assert.equal(inst.onStartInterval(), true)
  env.advance(50000)
  for (let laneNo = 1; laneNo <= 4; laneNo++) {
    assert.equal(inst.onFinishLaneRound({ currentTarget: { dataset: { lane: laneNo } } }), true)
  }

  // Advance through 10s unified rest to 60000ms departure + 50ms (60050ms).
  env.advance(10050)
  assert.equal(inst._engine.getState().activeMs, 60050)
  assert.equal(inst.data.fl, 1)

  // Switch to Lane 2 at 60050ms -> single budgeted setData <= 960B with 20/20 SWIMMING & complete MM:SS.cc stopwatches!
  inst._patches.length = 0
  inst.onSelectFocusLane({ currentTarget: { dataset: { lane: 2 } } })
  assert.equal(inst._patches.length, 1)
  const switchPatch = inst._patches[0]
  const switchBytes = measurePatchBytes(switchPatch)
  assert.ok(switchBytes <= 960 && switchBytes < 1024, `component lane-switch patch exceeded 960B: ${switchBytes}B`)
  assert.equal(Object.prototype.hasOwnProperty.call(switchPatch, 'access'), false)

  assert.equal(inst.data.fl, 2)
  assert.equal(inst.data.fp.l, 2)
  assert.equal(inst.data.fp.id, 'L2-S1')
  assert.equal(inst.data.fp.ok, true)
  assert.equal(inst.data.fp.tl, '已游')
  assert.equal(inst.data.f, '00:00.05')
  assert.equal(inst.data.ln[1].st, 'ACTIVE')
  assert.equal(inst.data.ln[1].rd, '2/3')
  assert.equal(inst.data.vp.length, 20)
  for (let i = 0; i < 20; i++) {
    assert.equal(inst.data.vp[i], 'S', `component Lane 2 swimmer #${i + 1} MUST be 'S' on switch frame`)
    assert.equal(inst.data.phaseLabels[inst.data.vp[i]], '游进中')
    assert.equal(inst.data.phaseClasses[inst.data.vp[i]], 'iv-sw--swimming')
    const liveStopwatch = i === 0 ? inst.data.f : inst.data.ln[1].s[i].el
    assert.equal(liveStopwatch, '00:00.05', `component Lane 2 swimmer #${i + 1} MUST have complete stopwatch on switch frame`)
  }

  // Drain within 250ms & verify steady-state 0B.
  inst._patches.length = 0
  for (let i = 0; i < 5; i++) env.advance(50)
  for (const p of inst._patches) {
    assert.ok(measurePatchBytes(p) <= 960 && measurePatchBytes(p) < 1024)
    assert.equal(Object.prototype.hasOwnProperty.call(p, 'access'), false)
  }
  assert.equal(inst._viewDiffer.hasDeferred(), false)
  assert.ok(inst.data.ln[1].s.every(s => s.ph === 'SWIMMING'))
  const countBeforeSteady = inst._patches.length
  inst._emitViewDiff({ highFreq: true })
  assert.equal(inst._patches.length, countBeforeSteady, 'steady-state must emit 0B')

  // Verify cleanup of undefined iv-mode-grid class & WXML static redlines.
  const wxml = fs.readFileSync(path.join(INTERVAL_DIR, 'interval.wxml'), 'utf8')
  assert.doesNotMatch(wxml, /\biv-mode-grid\b/)
  assert.match(wxml, /<view class="iv-seg-pair" role="tablist" aria-label="休息方式">/)
  assert.doesNotMatch(wxml, /<wxs\b|selectable\s*=|Math\.|\*\*|v2\.0\.|v1\./i)
})
