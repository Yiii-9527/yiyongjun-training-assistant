const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { projectTest } = require('../pages/session/projection')

// Real codec checks use the installed FFmpeg. Timing and lifecycle tests use the device double.
const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg'
const hasDecoder = spawnSync(ffmpeg, ['-version'], { windowsHide: true }).status === 0
function decodePcm(bytes, rate = 16000) {
  const result = spawnSync(ffmpeg, ['-v', 'error', '-i', 'pipe:0', '-ac', '1', '-ar', String(rate), '-f', 'f32le', 'pipe:1'],
    { input: Buffer.from(bytes), windowsHide: true })
  assert.equal(result.status, 0, result.stderr?.toString())
  const samples = new Float32Array(result.stdout.buffer.slice(result.stdout.byteOffset, result.stdout.byteOffset + result.stdout.byteLength))
  return { sampleRate: rate, getChannelData: () => samples }
}
const Session = require('../core/test-session')
const { openStore } = require('../storage/session-store')
const Pace = require('./frozen-engine.cjs')
const { createAnnouncer, scoreWords } = require('../audio/cues')
const { exportResults } = require('../pages/session/export')
const timerPage = require('../pages/session/test-timer')

const WALL = Date.UTC(2026, 10, 22, 14)
const OWNER = { account: 'coach-A', scope: 'club-A' }
const TEAM = 'team-1'
const TEAM_2 = 'team-2'
const clubIdentity = (owner, role, teamIds) => ({
  ok: true, currentMode: 'club',
  user: { _id: owner.account, currentClubId: owner.scope, status: 'active' },
  club: { _id: owner.scope, status: 'active' },
  member: { clubId: owner.scope, status: 'active', role, teamIds },
  context: { currentClubId: owner.scope, role, teamIds }
})
const sample = (time, mode = 'monotonic') => ({ time, wall: WALL + time, mode, fault: '' })
const athlete = (number, teamId = TEAM, name = '运动员 ' + number) => ({
  _id: 'athlete-' + number, name, swimmerNo: '编号-' + number, teamId, status: 'active'
})
const tap = (dataset = {}, value) => ({ currentTarget: { dataset }, detail: { value } })

function mockStorage(memory = new Map()) {
  return {
    memory,
    getStorageSync(key) { return memory.get(key) ?? '' },
    getStorageInfoSync() { return { keys: Array.from(memory.keys()) } },
    setStorageSync(key, value) {
      if (this.quotaExceeded) throw Error('storage quota exceeded')
      memory.set(key, value)
    },
    removeStorageSync(key) { memory.delete(key) }
  }
}

function createDevice({ memory, roster = [], owner = OWNER, wallOnly = false, fallbackChannelSet = false } = {}) {
  const device = {
    ...mockStorage(memory), owner, role: 'coach', teamIds: [TEAM, TEAM_2], roster, wallOnly,
    calls: [], players: [], nodes: [], contexts: [], files: new Map(), toasts: [], vibrations: 0,
    navigations: [], redirects: [], backCalls: 0, unloadingSetDataCalls: [], lifecycles: [],
    env: { USER_DATA_PATH: 'wxfile://usr' },
    getWindowInfo: () => ({ windowHeight: 560, windowWidth: 320, statusBarHeight: 24 }),
    getMenuButtonBoundingClientRect: () => ({ left: 221, top: 28, height: 32, bottom: 60 }),
    setKeepScreenOn({ keepScreenOn }) { this.awake = keepScreenOn },
    vibrateShort() { this.vibrations++ },
    onNetworkStatusChange(fn) { this.network = fn },
    offNetworkStatusChange() { this.network = null },
    onAudioInterruptionBegin(fn) { this.interruption = fn },
    offAudioInterruptionBegin() { this.interruption = null },
    onAudioInterruptionEnd(fn) { this.endInterruption = fn },
    offAudioInterruptionEnd() { this.endInterruption = null },
    showToast({ title }) { this.toasts.push(title) },
    showModal(options) { this.modal = options },
    navigateBack(options = {}) {
      this.back = true
      this.backCalls++
      this.navigations.push({ type: 'navigateBack', options })
      if (typeof this.onNavigateBack === 'function') return this.onNavigateBack(options)
      if (this.failBack) {
        options.fail?.({ errMsg: 'navigateBack:fail cannot navigate back at first page' })
        return
      }
      options.success?.()
    },
    redirectTo(options = {}) {
      this.redirects.push(options.url)
      this.navigations.push({ type: 'redirectTo', url: options.url, options })
      if (typeof this.onRedirectTo === 'function') return this.onRedirectTo(options)
      if (this.failRedirect) {
        options.fail?.({ errMsg: 'redirectTo:fail' })
        return
      }
      options.success?.()
    },
    setClipboardData({ data, success }) { this.clipboard = data; success() },
    shareFileMessage({ filePath, fileName, success, fail }) {
      this.shared = { filePath, fileName, bytes: this.files.get(filePath) }
      if (this.failShare) fail({ errMsg: 'share failure' })
      else success()
    },
    getFileSystemManager() {
      return {
        readdir: ({ success }) => success({ files: [] }),
        writeFile: ({ filePath, data, success }) => { this.files.set(filePath, data); success() },
        unlink: ({ filePath }) => this.files.delete(filePath),
        readFile: ({ filePath, success }) => {
          assert.match(filePath, /score-words\.m4a$/)
          const bytes = fs.readFileSync(path.join(__dirname, '../audio/score-words.m4a'))
          success({ data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) })
        }
      }
    },
    createInnerAudioContext() {
      const player = {
        onPlay(fn) { this.started = fn },
        onEnded(fn) { this.ended = fn },
        onError(fn) { this.failed = fn },
        play() { this.playing = true },
        stop() { this.stopped = true },
        destroy() { this.destroyed = true }
      }
      this.players.push(player)
      return player
    },
    createWebAudioContext() {
      const context = {
        state: 'running',
        destination: {},
        decodeAudioData(bytes, resolve, reject) {
          if (Buffer.from(bytes).toString('ascii', 4, 8) !== 'ftyp') return Promise.reject(Error('invalid audio'))
          if (device.decodeBank) return device.decodeBank(bytes, resolve, reject)
          const samples = new Float32Array(57912).fill(0.125)
          return Promise.resolve({ sampleRate: 16000, getChannelData: () => samples })
        },
        close() { this.closed = true },
        createBuffer(_channels, length, rate) {
          const channel = new Float32Array(length)
          const buffer = {
            length,
            sampleRate: rate,
            copyCalls: [],
            getChannelCalls: [],
            getChannelData(index = 0) {
              assert.equal(index, 0)
              this.getChannelCalls.push(index)
              return channel
            }
          }
          if (!fallbackChannelSet) {
            buffer.copyToChannel = (source, channelNumber, bufferOffset = 0) => {
              assert.ok(source instanceof Float32Array)
              assert.equal(channelNumber, 0)
              assert.ok(Number.isInteger(bufferOffset) && bufferOffset >= 0 && bufferOffset <= length)
              const view = new Float32Array(source.buffer, source.byteOffset, source.length)
              const count = Math.min(view.length, length - bufferOffset)
              channel.set(view.subarray(0, count), bufferOffset)
              buffer.copyCalls.push({ source, channelNumber, bufferOffset, length: count })
            }
          }
          return buffer
        },
        createBufferSource: () => {
          const node = { connect() {}, disconnect() {}, start() { this.started = true }, stop() { this.stopped = true } }
          this.nodes.push(node)
          return node
        }
      }
      this.contexts.push(context)
      return context
    }
  }
  device.cloud = {
    callFunction({ name, data, success, fail }) {
      const call = { name, data: structuredClone(data) }
      device.calls.push(call)
      const result = device.respond?.(call)
      Promise.resolve(result === undefined ? defaultResponse(name, data) : result).then(value => success({ result: value }), fail)
    }
  }
  function defaultResponse(name, data) {
    if (name === 'getUserContext') return clubIdentity(device.owner, device.role, device.teamIds)
    const context = { currentClubId: device.owner.scope, role: device.role, status: 'active', teamIds: device.teamIds }
    const teams = device.teamIds.map(id => ({ _id: id, clubId: device.owner.scope, teamName: '队伍 ' + id, status: 'active' }))
    if (name === 'listTeams') return { ok: true, teams }
    if (name === 'listSwimmers') {
      const matches = device.roster.filter(row => row.teamId === data.teamId &&
        (!data.keyword || row.name.includes(data.keyword) || row.swimmerNo.includes(data.keyword)))
      const offset = Number(data.cursor || '0')
      const swimmers = matches.slice(offset, offset + data.pageSize).map(row => ({ ...row, clubId: device.owner.scope }))
      const hasMore = offset + data.pageSize < matches.length
      return {
        ok: true, swimmers, hasMore, nextCursor: hasMore ? String(offset + data.pageSize) : '',
        context: { ...context, currentTeamId: data.teamId }
      }
    }
    if (name === 'getSwimmerDetail') {
      const found = device.roster.find(row => row._id === data.swimmerId)
      if (!found || !device.teamIds.includes(found.teamId)) return { ok: false, error: { code: 'TEAM_SCOPE_MISMATCH' } }
      if (data.safe) return { ok: true, profile: { swimmerId: found._id, canEdit: true }, performance: { personalBests: [] } }
      return {
        ok: true, swimmer: { ...found, clubId: device.owner.scope }, context,
        team: teams.find(team => team._id === found.teamId)
      }
    }
    assert.equal(name, 'saveResult')
    return { ok: true, result: { _id: 'saved-' + data.requestId, swimmerId: data.swimmerId }, isPersonalBest: false }
  }
  return device
}

function harness(t, options) {
  const device = createDevice(options)
  const originalPerformance = Object.getOwnPropertyDescriptor(globalThis, 'performance')
  const originalWx = global.wx
  const originalGetCurrentPages = global.getCurrentPages
  let time = 0
  const clock = { timeOrigin: WALL, now: () => time }
  Object.defineProperty(globalThis, 'performance', { configurable: true, value: device.wallOnly ? undefined : clock })
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: WALL })
  global.wx = device
  const shellPage = { route: 'pages/index/index' }
  let pageStack = []
  global.getCurrentPages = () => device.pages ? device.pages : pageStack
  let page = newPage()
  let finger = 0
  function newPage() {
    let unloading = false
    const instance = {
      ...timerPage, data: structuredClone(timerPage.data),
      onUnload() {
        unloading = true
        device.lifecycles.push('onUnload')
        return timerPage.onUnload.call(this)
      },
      onHide() {
        device.lifecycles.push('onHide')
        return timerPage.onHide.call(this)
      },
      setData(patch) {
        if (unloading) device.unloadingSetDataCalls.push(Object.keys(patch))
        for (const [key, value] of Object.entries(patch)) {
          const parts = key.replace(/\[(\d+)\]/g, '.$1').split('.')
          const property = parts.pop()
          const target = parts.reduce((result, part) => result[part], this.data)
          target[property] = structuredClone(value)
        }
      }
    }
    pageStack = options?.singlePage ? [instance] : [shellPage, instance]
    instance.onLoad()
    instance.onShow()
    return instance
  }
  t.after(() => {
    page.onUnload()
    Object.defineProperty(globalThis, 'performance', originalPerformance)
    global.wx = originalWx
    if (originalGetCurrentPages === undefined) delete global.getCurrentPages
    else global.getCurrentPages = originalGetCurrentPages
  })
  function advance(ms) {
    time += ms
    t.mock.timers.tick(ms)
  }
  function contact({ generation = page.data.generation, phase = page.data.phase, id = ++finger, x = 20, y = 30 } = {}) {
    const point = { identifier: id, clientX: x, clientY: y }
    const target = { dataset: { generation, phase } }
    return {
      point,
      start: { currentTarget: target, timeStamp: time, touches: [point] },
      end: { currentTarget: target, timeStamp: time, touches: [], changedTouches: [point] }
    }
  }
  function press() {
    const gesture = contact()
    page.onPrimaryTouchStart(gesture.start)
    page.onPrimaryTouchEnd(gesture.end)
    return gesture
  }
  function finish() {
    page.onEndPrompt()
    page.onEndConfirm()
    assert.equal(page.data.phase, 'FINISHED')
  }
  return {
    device, get page() { return page }, clock, advance, press, finish, contact,
    async reopen() { page.onUnload(); page = newPage(); await page.onVerify(); return page },
    start: () => page.onVerify()
  }
}

const flushPromises = () => new Promise(resolve => setImmediate(resolve))
const saves = device => device.calls.filter(call => call.name === 'saveResult').map(call => call.data)
const playing = env => env.device.players.find(player => player.playing && !player.destroyed)
function endCue(env, file) {
  const player = playing(env)
  assert.equal(player.src, '/training-assistant/audio/' + file + '.m4a')
  player.started()
  player.ended()
  assert.equal(playing(env), undefined)
  return player
}

function finishCues(env) {
  for (const [file, next] of [['short-whistles', '长哨'], ['long-whistle', '各就位'], ['ready', '发令']]) {
    if (file !== 'short-whistles') env.press()
    endCue(env, file)
    assert.equal(env.page.data.primaryLabel, next)
    assert.equal(env.page.data.timingAvailable, true)
    assert.equal(env.page._session.state.startTimestamp, null)
  }
}

test('the existing route mounts R4 and the frozen template is never rendered', () => {
  const registration = require.resolve('../pages/session/session')
  let registeredPage
  global.Page = page => { registeredPage = page }
  try {
    delete require.cache[registration]
    require(registration)
    assert.equal(registeredPage, timerPage)
    assert.equal(registeredPage.onResume, undefined)
    assert.equal(registeredPage.onStart, undefined)
  } finally {
    delete global.Page
    delete require.cache[registration]
  }
  const wxml = fs.readFileSync(path.join(__dirname, '../pages/session/session.wxml'), 'utf8')
  assert.doesNotMatch(wxml, /\bis="frozenPaceSession"/)
  assert.equal((wxml.match(/catchtouchstart="onPrimaryTouchStart"/g) || []).length, 1)
  assert.match(wxml, /bindtap="onEndConfirm"/)
})

test('zero configuration manual start samples at touch down and preserves the same start for all arrivals', async t => {
  const env = harness(t, { wallOnly: true })
  await env.start()
  assert.deepEqual(env.page.data.config, Session.DEFAULT_CONFIG)
  env.advance(9000)
  const start = env.contact()
  env.page.onPrimaryTouchStart(start.start)
  assert.equal(env.page.data.phase, 'RUNNING')
  assert.equal(env.page._session.state.startTimestamp, WALL + 9000)
  env.advance(40)
  env.page.onPrimaryTouchEnd(start.end)
  env.advance(960)
  env.press()
  env.advance(90)
  env.press()
  assert.deepEqual(env.page._session.records.map(row => row.elapsedMs), [1000, 1090])
  assert.equal(env.page._session.state.startTimestamp, WALL + 9000)
  assert.equal(env.device.calls.filter(call => call.name === 'listSwimmers').length, 0)
})

test('configuration memory persists valid project, voice setting and announce preference', async t => {
  const env = harness(t)
  await env.start()
  env.page.onOption(tap({ field: 'poolLength', value: 50 }))
  env.page.onOption(tap({ field: 'distanceMeters', value: 200 }))
  env.page.onOption(tap({ field: 'stroke', value: '蛙泳' }))
  env.page.onOption(tap({ field: 'startMode', value: 'voice' }))
  env.page.onAnnounceChange(tap({}, true))
  await env.reopen()
  assert.deepEqual(env.page.data.config, {
    poolLength: 50, distanceMeters: 200, stroke: '蛙泳', startMode: 'voice', announce: true
  })
})

test('voice start waits for the ready clip and coach, then samples only the first valid start onPlay', async t => {
  const env = harness(t)
  await env.start()
  env.page.onOption(tap({ field: 'startMode', value: 'voice' }))
  env.press()
  endCue(env, 'short-whistles')
  env.press(); endCue(env, 'long-whistle')
  env.press()
  const ready = playing(env)
  const start = env.device.players.find(player => player.src.endsWith('/start.wav'))
  assert.equal(ready.playing, true)
  assert.ok(fs.readFileSync(path.join(__dirname, '../audio/ready.m4a')).includes(Buffer.from('mp4a')))
  ready.started()
  env.advance(650)
  ready.ended()
  assert.equal(env.page._session.state.startTimestamp, null)
  env.advance(1499)
  assert.equal(start.playing, undefined)
  env.advance(1)
  assert.equal(start.playing, undefined)
  env.press()
  assert.equal(start.playing, true)
  assert.equal(env.page.data.phase, 'PREPARING')
  env.advance(133)
  start.started()
  assert.equal(env.page.data.phase, 'RUNNING')
  assert.equal(env.page._session.state.startTimestamp, WALL + 2283)
  env.advance(79)
  start.started()
  start.ended()
  assert.equal(env.page._session.state.startTimestamp, WALL + 2283)
  env.press()
  assert.equal(env.page._session.records[0].elapsedMs, 79)
})

test('cancel or playback failure invalidates audio callbacks without storing a start', async t => {
  const env = harness(t)
  await env.start()
  env.page.onOption(tap({ field: 'startMode', value: 'voice' }))
  env.press()
  finishCues(env)
  env.advance(1500)
  env.press()
  const start = env.device.players.find(player => player.playing && !player.destroyed)
  env.page.onCancelStart()
  assert.equal(start.stopped && start.destroyed, true)
  start.started()
  start.ended()
  assert.equal(env.page.data.phase, 'IDLE')
  assert.equal(env.page._session, null)
  env.press()
  const ready = env.device.players.find(player => player.playing && !player.destroyed)
  ready.failed()
  ready.started()
  assert.equal(env.page.data.phase, 'PREPARING')
  assert.equal(env.page.data.primaryLabel, '短哨')
  assert.match(env.page.data.notice, /失败/)
  assert.equal(Array.from(env.device.memory.keys()).some(key => /:[ab]$/.test(key)), false)
})

test('five taps in one second preserve independent events including two within one millisecond and three within 0.2 s', async t => {
  const env = harness(t)
  await env.start()
  env.press()
  env.advance(30000)
  for (const ms of [0, 0, 70, 29, 700]) {
    env.advance(ms)
    env.press()
  }
  const records = env.page._session.records
  assert.deepEqual(records.map(row => row.elapsedMs), [30000, 30000, 30070, 30099, 30799])
  assert.equal(new Set(records.map(row => row.recordId)).size, 5)
  assert.deepEqual(records.map(row => row.arrivalOrder), [1, 2, 3, 4, 5])
  assert.equal(env.page.data.arrivalCount, 5)
  assert.deepEqual(env.page.data.board.map(row => row.id), records.map(row => row.recordId))
  assert.equal(env.device.vibrations, 5)
})

test('repeated packets, long press, slide, multi-touch, old generation and reserved Bluetooth input', async t => {
  const env = harness(t)
  await env.start()
  const old = env.contact()
  env.press()
  env.page.onPrimaryTouchStart(old.start)
  env.page.onPrimaryTouchEnd(old.end)
  env.advance(1000)
  const held = env.contact()
  env.page.onPrimaryTouchStart(held.start)
  env.page.onPrimaryTouchStart(held.start)
  env.page.onPrimaryTrigger(Session.SOURCE.BLUETOOTH)
  env.advance(650)
  env.page.onPrimaryTouchEnd(held.end)
  env.page.onPrimaryTouchEnd(held.end)
  const swipe = env.contact()
  env.page.onPrimaryTouchStart(swipe.start)
  env.page.onPrimaryTouchMove({ touches: [{ ...swipe.point, clientX: 40 }] })
  env.page.onPrimaryTouchEnd(swipe.end)
  const multi = env.contact()
  env.page.onPrimaryTouchStart(multi.start)
  env.page.onTouchGuard({ touches: [multi.point, { identifier: 999 }] })
  env.page.onPrimaryTouchEnd({ ...multi.end, touches: [{ identifier: 999 }] })
  env.press()
  assert.deepEqual(env.page._session.records.map(row => row.elapsedMs), [1000, 1650])
  env.finish()
  env.press()
  assert.equal(env.page._session.records.length, 2)
})

test('non-blocking finish confirmation preserves arrivals and cancelling it leaves the clock continuous', async t => {
  const env = harness(t)
  await env.start()
  env.press()
  env.advance(31000)
  env.press()
  env.page.onEndPrompt()
  assert.equal(env.page.data.confirmEnd, true)
  assert.equal(env.page.data.timingAvailable, true)
  env.advance(60)
  env.press()
  env.page.onKeepTiming()
  env.advance(40)
  env.press()
  env.finish()
  assert.deepEqual(env.page._session.records.map(row => row.elapsedMs), [31000, 31060, 31100])
  assert.equal(env.page._session.state.endTimestamp, WALL + 31100)
})

test('revoke and restore preserve originals and competition ranks use rounded hundredths', async t => {
  const env = harness(t)
  await env.start()
  env.press()
  env.advance(31001)
  env.press()
  env.advance(3)
  env.press()
  env.advance(5)
  env.press()
  const { recordId, elapsedMs, arrivalOrder } = env.page._session.records[2]
  env.page.onUndo()
  assert.equal(env.page.data.arrivalCount, 2)
  env.finish()
  assert.equal(env.page.data.revoked[0].rank, '')
  env.page.onRestoreRecord(tap({ id: recordId }))
  assert.deepEqual(env.page.data.results.map(row => row.rank), [1, 1, 3])
  const last = env.page._session.records[2]
  assert.deepEqual({ recordId: last.recordId, elapsedMs: last.elapsedMs, arrivalOrder: last.arrivalOrder }, { recordId, elapsedMs, arrivalOrder })
  assert.deepEqual(last.amendments.map(entry => entry.action), ['revoke', 'restore'])
})

test('Latest-Wins plays one local phrase, interrupts it for a new score and clears pending audio on mute', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const device = createDevice()
  const failures = []
  const announce = createAnnouncer(device, error => failures.push(error))
  announce.setEnabled(true)
  await flushPromises()
  announce.announce(30000)
  announce.announce(61234)
  t.mock.timers.tick(110)
  await flushPromises()
  assert.equal(device.nodes.length, 1)
  assert.deepEqual(scoreWords(61234), ['1', '分', '0', '1', '秒', '2', '3'])
  assert.equal(device.nodes[0].buffer.length, 2480 + 1920 + 3120 + 2480 + 4640 + 3760 + 2320)
  assert.ok(device.nodes[0].buffer.getChannelData().some(value => value !== 0))
  announce.announce(62341)
  assert.equal(device.nodes[0].stopped, true)
  announce.setEnabled(false)
  t.mock.timers.tick(200)
  await flushPromises()
  assert.equal(device.nodes.length, 1)
  assert.deepEqual(failures, [])
  announce.close()
})

test('same-runtime foreground continues a verified clock and a cold restore cannot resume it', async t => {
  const env = harness(t)
  await env.start()
  env.press()
  env.advance(2000)
  env.press()
  const old = env.contact()
  env.page.onHide()
  env.advance(2400)
  env.page.onShow()
  await env.page.onVerify()
  env.page.onPrimaryTouchStart(old.start)
  env.page.onPrimaryTouchEnd(old.end)
  env.press()
  assert.deepEqual(env.page._session.records.map(row => row.elapsedMs), [2000, 4400])
  await env.reopen()
  assert.equal(env.page.data.phase, 'FINISHED')
  assert.equal(env.page._session.state.interruption, 'cold')
  assert.equal(env.page._session.state.endTimestamp, WALL + 4400)
  assert.equal(env.page._session.records.length, 2)
})

test('an unverified wall-only background interval stops the group safely', async t => {
  const env = harness(t, { wallOnly: true })
  await env.start()
  env.press()
  env.advance(700)
  env.press()
  env.page.onHide()
  env.advance(1000)
  env.page.onShow()
  await env.page.onVerify()
  assert.equal(env.page.data.phase, 'FINISHED')
  assert.equal(env.page._session.state.interruption, 'unverified-wall-gap')
  assert.equal(env.page._session.records[0].elapsedMs, 700)
})

test('a changed monotonic clock origin quarantines the group before another arrival', async t => {
  const env = harness(t)
  await env.start()
  env.press()
  env.advance(1100)
  env.press()
  env.clock.timeOrigin++
  env.press()
  assert.equal(env.page.data.phase, 'FINISHED')
  assert.equal(env.page._session.state.interruption, 'monotonic-reset')
  assert.deepEqual(env.page._session.records.map(record => record.elapsedMs), [1100])
})

test('during network loss an already admitted group keeps recording and playing local score words', async t => {
  const env = harness(t)
  await env.start()
  env.page.onAnnounceChange(tap({}, true))
  await flushPromises()
  env.press()
  const calls = env.device.calls.length
  env.device.network({ isConnected: false })
  assert.equal(env.page.data.access, 'unknown')
  env.advance(14500)
  env.press()
  env.advance(110)
  await flushPromises()
  assert.equal(env.page._session.records[0].elapsedMs, 14500)
  assert.equal(env.device.nodes.at(-1).started, true)
  assert.equal(env.device.calls.length, calls)
})

test('old pace snapshots are retained and cannot resume on the registered timer', async t => {
  const env = harness(t)
  const paceStore = openStore(env.device, OWNER)
  const validated = Pace.validateConfig({
    mode: 'pace', release: 'manual', lanes: [{ count: 1 }], rounds: 1, distance: 50, period: 60000, stagger: 0, safety: 0
  })
  assert.equal(paceStore.begin(Pace.createSession('prior-pace', OWNER, validated.config, {}, sample(0))).ok, true)
  paceStore.close()
  const before = structuredClone(env.device.memory)
  await env.start()
  assert.equal(env.page.data.phase, 'IDLE')
  env.press()
  assert.equal(env.page._session.state.kind, 'swim-test')
  for (const [key, value] of before) assert.equal(env.device.memory.get(key), value)
})

test('continuous matching uses record IDs, existing team and number labels, and keeps the drawer open', async t => {
  const env = harness(t, { roster: [athlete(1, TEAM_2, '同名'), athlete(2, TEAM_2, '同名')] })
  await env.start()
  env.press()
  env.advance(23000)
  env.press()
  env.advance(80)
  env.press()
  env.finish()
  const records = env.page._session.records
  await env.page.onOpenRoster(tap({ id: records[1].recordId }))
  await env.page.onRosterTeam(tap({}, 1))
  assert.deepEqual(env.page.data.rosterRows.map(row => [row.name, row.number]), [['同名', '编号-1'], ['同名', '编号-2']])
  await env.page.onChooseAthlete(tap({ id: 'athlete-1' }))
  assert.equal(records[1].athleteId, 'athlete-1')
  assert.equal(env.page.data.matchFocus.id, records[0].recordId)
  assert.equal(env.page.data.rosterRows[0].used, true)
  await env.page.onChooseAthlete(tap({ id: 'athlete-1' }))
  assert.equal(records[0].athleteId, undefined)
  env.page.onCloseRoster()
  await env.page.onOpenRoster(tap({}))
  assert.equal(env.page.data.rosterTeamId, TEAM_2)
  await env.page.onChooseAthlete(tap({ id: 'athlete-2' }))
  assert.equal(env.page.data.rosterOpen, true)
  assert.equal(env.page.data.matchFocus, null)
  assert.equal(records[0].athleteId, 'athlete-2')
  await flushPromises()
  assert.equal(env.page.data.results[0].pbText, '预计刷新 PB')
})

test('UI-007: single rematch releases the previous athlete in the same filtered roster', async t => {
  const roster = Array.from({ length: 51 }, (_, index) => athlete(index + 1, TEAM_2))
  const env = harness(t, { roster })
  await env.start()
  env.press()
  env.advance(23000)
  for (let i = 0; i < 3; i++) { env.press(); env.advance(80) }
  env.finish()

  const { page } = env
  const records = page._session.records
  const timings = records.map(({ recordId, elapsedMs }) => [recordId, elapsedMs])
  await page.onOpenRoster(tap({ id: records[0].recordId }))
  await page.onRosterTeam(tap({}, 1))
  await page.onChooseAthlete(tap({ id: 'athlete-1' }))
  await page.onOpenRoster(tap({ id: records[2].recordId }))
  await page.onChooseAthlete(tap({ id: 'athlete-3' }))

  await page.onOpenRoster(tap({ id: records[0].recordId }))
  page.onRosterInput(tap({}, '运动员'))
  await page.onSearchRoster()
  await page.onMoreRoster()
  const { rosterRows, rosterTeamId, rosterQuery, rosterMore } = page.data
  const cursor = page._rosterPage.cursor
  const listQueries = () => env.device.calls.filter(call => call.name === 'listSwimmers').length
  const queriesBefore = listQueries()
  assert.equal(page.data.matchFocus.id, records[0].recordId)
  assert.deepEqual(rosterRows.slice(0, 4).map(row => row.used), [true, false, true, false])
  assert.equal(rosterRows.length, 50)
  assert.equal(cursor, '50')
  assert.equal(rosterMore, true)

  await page.onChooseAthlete(tap({ id: 'athlete-2' }))
  assert.deepEqual(records.map(record => record.athleteId), ['athlete-2', undefined, 'athlete-3'])
  assert.equal(page.data.rosterOpen, true)
  assert.equal(page.data.matchFocus.id, records[1].recordId)
  assert.equal(page.data.matching, false)
  assert.deepEqual(page.data.rosterRows.slice(0, 4).map(row => row.used), [false, true, true, false])
  assert.deepEqual(page.data.rosterRows.map(row => row.id), rosterRows.map(row => row.id))
  assert.deepEqual([page.data.rosterTeamId, page.data.rosterQuery, page.data.rosterMore, page._rosterPage.cursor],
    [rosterTeamId, rosterQuery, rosterMore, cursor])
  assert.equal(listQueries(), queriesBefore)

  await page.onChooseAthlete(tap({ id: 'athlete-1' }))
  assert.deepEqual(records.map(record => record.athleteId), ['athlete-2', 'athlete-1', 'athlete-3'])
  assert.deepEqual(records.map(({ recordId, elapsedMs }) => [recordId, elapsedMs]), timings)
  assert.deepEqual(page.data.rosterRows.slice(0, 4).map(row => row.used), [true, true, true, false])
  assert.equal(page.data.matchFocus, null)
  assert.equal(listQueries(), queriesBefore)
  assert.equal(saves(env.device).length, 0)
})

test('C500 pagination keeps the existing 25-row cursor and reaches the last swimmer', async t => {
  const roster = Array.from({ length: 500 }, (_, index) => athlete(index + 1))
  const env = harness(t, { roster })
  await env.start()
  env.press()
  env.advance(1000)
  env.press()
  env.finish()
  await env.page.onOpenRoster(tap({}))
  while (env.page.data.rosterMore) await env.page.onMoreRoster()
  assert.equal(env.page.data.rosterRows.length, 500)
  assert.equal(env.page.data.rosterRows.at(-1).id, 'athlete-500')
  const pages = env.device.calls.filter(call => call.name === 'listSwimmers')
  assert.equal(pages.length, 20)
  assert.ok(pages.every(call => call.data.pageSize === 25 && call.data.teamId === TEAM))
  env.page.onRosterInput(tap({}, '编号-500'))
  await env.page.onSearchRoster()
  assert.deepEqual(env.page.data.rosterRows.map(row => row.id), ['athlete-500'])
})

test('fifty arrivals support continuous matching across roster pages and retain record amendments after reload', async t => {
  const roster = Array.from({ length: 50 }, (_, index) => athlete(index + 1))
  const env = harness(t, { roster })
  await env.start()
  env.press()
  env.advance(11000)
  for (let i = 0; i < 50; i++) { env.press(); env.advance(12) }
  env.page.onUndo()
  env.finish()
  const last = env.page._session.records.at(-1)
  env.page.onRestoreRecord(tap({ id: last.recordId }))
  await env.page.onOpenRoster(tap({}))
  for (let i = 1; i <= 50; i++) {
    if (i === 26) await env.page.onMoreRoster()
    await env.page.onChooseAthlete(tap({ id: 'athlete-' + i }))
  }
  assert.equal(env.page.data.rosterOpen, true)
  assert.equal(env.page.data.matchFocus, null)
  await env.reopen()
  assert.equal(env.page._session.records.length, 50)
  assert.equal(env.page._session.records.at(-1).athleteId, 'athlete-50')
  assert.deepEqual(env.page._session.records.at(-1).amendments.map(item => item.action), ['revoke', 'restore', 'match'])
})

test('a late athlete response is discarded when the club context changes', async t => {
  const env = harness(t, { roster: [athlete(1)] })
  await env.start()
  env.press()
  env.advance(1000)
  env.press()
  env.finish()
  const old = env.page._session
  await env.page.onOpenRoster(tap({}))
  let answer
  env.device.respond = call => call.name === 'getSwimmerDetail' ? new Promise(resolve => { answer = resolve }) : undefined
  const match = env.page.onChooseAthlete(tap({ id: 'athlete-1' }))
  env.device.owner = { ...OWNER, scope: 'club-B' }
  await env.page.onVerify()
  answer({ ok: true, swimmer: { ...athlete(1), clubId: OWNER.scope } })
  await match
  assert.equal(env.page.data.rosterOpen, false)
  assert.equal(env.page.data.phase, 'IDLE')
  assert.equal(old.records[0].athleteId, undefined)
  assert.equal(saves(env.device).length, 0)
})

test('8 results submit only the 6 matched, retain unmatched history, and render the server PB decision', async t => {
  const env = harness(t, { roster: Array.from({ length: 6 }, (_, index) => athlete(index + 1)) })
  await env.start()
  env.press()
  env.advance(21000)
  for (let i = 0; i < 8; i++) { env.press(); env.advance(16) }
  env.finish()
  const session = env.page._session
  await env.page.onOpenRoster(tap({}))
  for (let i = 1; i <= 6; i++) await env.page.onChooseAthlete(tap({ id: 'athlete-' + i }))
  env.page.onCloseRoster()
  env.device.respond = ({ name, data }) => name === 'saveResult' ? {
    ok: true, result: { _id: 'saved-' + data.swimmerId, swimmerId: data.swimmerId }, isPersonalBest: data.swimmerId === 'athlete-1'
  } : undefined
  await env.page.onSubmit(tap({ destination: 'stay' }))
  assert.equal(env.page.data.phase, 'FINISHED')
  assert.equal(saves(env.device).length, 6)
  const [request] = saves(env.device)
  assert.deepEqual(Object.keys(request).sort(), ['distance', 'poolType', 'remark', 'requestId', 'resultDate', 'sourceType', 'stroke', 'swimmerId', 'timeSeconds', 'timeText'].sort())
  assert.equal(request.sourceType, '测试')
  assert.equal(request.resultDate, '2026-11-22')
  assert.equal(request.timeSeconds, 21)
  await env.page.onCopyResults()
  assert.match(env.device.clipboard, /已入档/)
  assert.match(env.device.clipboard, /未匹配/)
  await env.page.onSubmit(tap({ destination: 'next' }))
  assert.equal(env.page.data.phase, 'IDLE')
  assert.equal(saves(env.device).length, 6)
  await env.reopen()
  env.page.onHistory()
  env.page.onReadHistory(tap({ id: session.state.id }))
  const result = env.page.data.historyResult
  assert.equal(result.results.filter(row => row.status === '已入档').length, 6)
  assert.equal(result.results.filter(row => row.name === '待匹配').length, 2)
  assert.equal(result.results.find(row => row.arrivalOrder === 1).pbText, 'PB 已确认')
  assert.equal(result.results.find(row => row.arrivalOrder === 2).pbText, 'PB 未刷新')
})

test('partial failure stays in the group and retry after reopen reuses the exact same payload', async t => {
  const env = harness(t, { roster: [athlete(1), athlete(2)] })
  await env.start()
  env.press()
  env.advance(18000)
  env.press()
  env.advance(43)
  env.press()
  env.finish()
  await env.page.onOpenRoster(tap({}))
  for (const id of ['athlete-1', 'athlete-2']) await env.page.onChooseAthlete(tap({ id }))
  env.device.respond = ({ name, data }) => name === 'saveResult' && data.swimmerId === 'athlete-2'
    ? { ok: false, error: { code: 'RESULT_SAVE_RETRYABLE' } } : undefined
  await env.page.onSubmit(tap({ destination: 'next' }))
  assert.equal(env.page.data.phase, 'FINISHED')
  assert.deepEqual(env.page._session.records.map(row => row.archiveStatus), ['submitted', 'failed'])
  assert.equal(env.page.data.canKeepLocal, true)
  assert.match(env.page.data.notice, /未确认/)
  await env.reopen()
  env.device.respond = null
  await env.page.onSubmit(tap({ destination: 'stay' }))
  assert.deepEqual(saves(env.device)[1], saves(env.device)[2])
  assert.equal(saves(env.device).filter(row => row.swimmerId === 'athlete-1').length, 1)
  assert.equal(env.page.data.phase, 'FINISHED')
  assert.equal(env.page.data.archiveComplete, true)
  assert.equal(env.device.backCalls, 0)
  env.page.onBack()
  assert.equal(env.device.back, true)
  assert.equal(env.device.backCalls, 1)
})

test('unarchivable raw time stays local and only explicit confirmation moves to the next group', async t => {
  const env = harness(t, { roster: [athlete(1)] })
  await env.start()
  env.press()
  env.press()
  env.finish()
  await env.page.onOpenRoster(tap({}))
  await env.page.onChooseAthlete(tap({ id: 'athlete-1' }))
  const session = env.page._session
  await env.page.onSubmit(tap({ destination: 'next' }))
  assert.equal(saves(env.device).length, 0)
  assert.equal(env.page.data.phase, 'FINISHED')
  assert.match(env.page.data.notice, /超出/)
  env.page.onKeepLocal()
  assert.equal(env.device.modal, undefined)
  assert.equal(env.page.data.phase, 'IDLE')
  env.page.onHistory()
  env.page.onReadHistory(tap({ id: session.state.id }))
  assert.equal(env.page._history.records[0].elapsedMs, 0)
  assert.equal(env.page.data.historyResult.results[0].status, '未入档')
})

test('removed team permission is rechecked before submission and no save call is sent', async t => {
  const env = harness(t, { roster: [athlete(1)] })
  await env.start()
  env.press()
  env.advance(17000)
  env.press()
  env.finish()
  await env.page.onOpenRoster(tap({}))
  await env.page.onChooseAthlete(tap({ id: 'athlete-1' }))
  env.device.teamIds = [TEAM_2]
  await env.page.onSubmit(tap({ destination: 'next' }))
  await env.page.onVerify()
  assert.equal(saves(env.device).length, 0)
  assert.equal(env.page.data.results[0].name, '姓名待核验')
  assert.equal(env.page.data.phase, 'FINISHED')
  const row = env.page._session.records[0]
  assert.equal(row.archiveStatus, 'failed')
  assert.equal(row.submission.requestId, row.requestId)
  assert.equal(row.amendments.some(change => change.action === 'submit'), false)
})

test('storage failure stays visible without losing the sampled value when saving is retried', async t => {
  const env = harness(t)
  await env.start()
  env.press()
  env.advance(1100)
  env.device.quotaExceeded = true
  env.press()
  env.advance(24)
  assert.match(env.page.data.storageError, /空间不足/)
  assert.equal(env.page._session.records[0].elapsedMs, 1100)
  env.device.quotaExceeded = false
  env.page.onRetryStorage()
  assert.equal(env.page.data.storageError, '')
  await env.reopen()
  assert.equal(env.page._session.records[0].elapsedMs, 1100)
})

test('CSV and clipboard exports retain unmatched results, exclude revoked rows from text and filter identifiers', async t => {
  const env = harness(t, { roster: [athlete(1, TEAM, '＝同,"名"')] })
  await env.start()
  env.press()
  env.advance(21000)
  env.press()
  env.advance(20)
  env.press()
  env.advance(20)
  env.press()
  env.page.onUndo()
  env.finish()
  await env.page.onOpenRoster(tap({}))
  await env.page.onChooseAthlete(tap({ id: 'athlete-1' }))
  env.page.onCloseRoster()
  await env.page.onCopyResults()
  assert.match(env.device.clipboard, /未匹配/)
  assert.doesNotMatch(env.device.clipboard, /已撤销/)
  await env.page.onShareResults()
  const csv = env.device.shared.bytes
  assert.equal(csv.codePointAt(0), 0xfeff)
  assert.match(csv, /"’＝同,""名"""/)
  assert.match(csv, /,3,未匹配,[^\r\n]+已撤销/)
  assert.doesNotMatch(csv, /coach-A|club-A|athlete-1|openid|token/i)
  assert.equal(env.device.files.size, 0)
  env.device.failShare = true
  await env.page.onShareResults()
  assert.match(env.device.toasts.at(-1), /可复制/)
  assert.equal(env.device.files.size, 0)
  const masked = exportResults(env.page._session, () => false)
  assert.match(masked.csv, /姓名待核验/)
  assert.doesNotMatch(masked.csv, /同/)
})

const openTest = (device, owner = OWNER) => openStore(device, owner, { mode: 'swim-test' })
function storedGroup(store, id, status = 'unsubmitted', close = true, config = {}) {
  const group = Session.createSession(id, OWNER, config)
  Session.start(group, sample(0))
  assert.equal(store.begin(group).ok, true)
  const row = Session.arrive(group, sample(32184), Session.SOURCE.SCREEN)
  Session.finish(group, sample(33000))
  if (status !== 'unsubmitted') {
    Session.bind(group, row.recordId, { id: 'swimmer', name: '甲', teamId: TEAM }, WALL)
    Session.markPending(group, row, WALL)
    assert.ok(store.save(group).ok)
    if (status === 'submitted') Session.markSaved(group, row, { resultId: 'receipt', isPersonalBest: true }, WALL)
    if (status === 'failed') Session.markFailed(group, row, '回执未确认', WALL)
  }
  if (close) { group.state.closed = true; group.state.revision++ }
  assert.ok(store.save(group).ok)
  assert.ok(store.archive(group).ok)
  return group
}
const recoveryKeys = device => Array.from(device.memory.keys()).filter(key => /:[ab]$/.test(key))

for (const status of ['submitted', 'unsubmitted']) {
  test('a closed ' + status + ' archive can be deleted immediately and neither recovery slot resurrects it', () => {
    const device = mockStorage()
    const store = openTest(device)
    const id = storedGroup(store, 'closed-group', status).state.id
    assert.equal(store.listArchives()[0].deleteReason, '')
    assert.equal(store.removeArchive(id), true)
    assert.equal(store.readArchive(id), null)
    assert.equal(store.removeArchive(id), false)
    assert.equal(recoveryKeys(device).length, 2)
    assert.ok(recoveryKeys(device).every(key => !device.memory.get(key).includes(id)))
    store.close()
    const reopened = openTest(device)
    assert.equal(reopened.session, null)
    storedGroup(reopened, 'following-group')
    reopened.close()
  })
}

for (const status of ['pending', 'failed']) {
  test(status + ' payload survives double-slot rotation and can be reopened with the original request', () => {
    const device = mockStorage()
    const store = openTest(device)
    const old = storedGroup(store, 'old-request', status)
    const payload = structuredClone(old.records[0].submission)
    assert.equal(store.removeArchive(old.state.id), false)
    storedGroup(store, 'later-one')
    storedGroup(store, 'later-two')
    assert.ok(recoveryKeys(device).every(key => !device.memory.get(key).includes(old.state.id)))
    assert.equal(store.removeArchive(old.state.id), false)
    assert.match(store.listArchives().find(row => row.id === old.state.id).deleteReason, /入档/)
    const resumed = store.reopenArchive(old.state.id)
    assert.ok(resumed)
    assert.deepEqual(Session.resultRequest(resumed, resumed.records[0]), payload)
    assert.equal(store.removeArchive(old.state.id), false)
    store.close()
  })
}

test('open settlement, foreign account or club and wrong namespace cannot remove the local original', () => {
  const device = mockStorage()
  const store = openTest(device)
  const current = storedGroup(store, 'scope-test', 'unsubmitted', false)
  const id = current.state.id
  assert.equal(store.removeArchive(id), false)
  current.state.closed = true
  current.state.revision++
  assert.ok(store.save(current).ok && store.archive(current).ok)
  const otherMode = openStore(device, OWNER)
  assert.equal(otherMode.removeArchive(id), false)
  otherMode.close()
  for (const owner of [{ ...OWNER, account: 'other' }, { ...OWNER, scope: 'other' }]) {
    assert.equal(store.removeArchive(id, owner), false)
    const foreign = openTest(device, owner)
    assert.equal(foreign.removeArchive(id), false)
    assert.equal(foreign.readArchive(id), null)
    foreign.close()
  }
  assert.ok(store.readArchive(id))
  store.close()
  assert.equal(store.removeArchive(id), false)
})

test('deleting the old referenced group preserves the running group and its recovery fallback', () => {
  const device = mockStorage()
  const store = openTest(device)
  const id = storedGroup(store, 'old-finished').state.id
  const active = Session.createSession('other-active', OWNER, {})
  Session.start(active, sample(100))
  assert.ok(store.begin(active).ok)
  const activeKey = recoveryKeys(device).find(key => device.memory.get(key).includes('other-active'))
  const before = device.memory.get(activeKey)
  assert.equal(store.reopenArchive(id), null)
  assert.equal(store.removeArchive(id), true)
  assert.equal(device.memory.get(activeKey), before)
  assert.ok(recoveryKeys(device).every(key => JSON.parse(device.memory.get(key)).state.id === 'other-active'))
  store.close()
  device.memory.set(activeKey, '{broken')
  const fallback = openTest(device)
  assert.equal(fallback.session.state.id, active.state.id)
  assert.equal(fallback.session.state.startedAt, 100)
  fallback.close()
})

test('an unreadable, foreign or ambiguous recovery slot blocks removal before any write', () => {
  const device = mockStorage()
  const store = openTest(device)
  const id = storedGroup(store, 'unknown-slot').state.id
  const [a, b] = recoveryKeys(device)
  const old = device.memory.get(a)
  const other = JSON.parse(device.memory.get(b))
  for (const invalid of ['', '{', JSON.stringify({ ...other, state: { ...other.state, owner: { ...OWNER, scope: 'other' } } }), JSON.stringify(other)]) {
    device.memory.set(a, invalid)
    const before = new Map(device.memory)
    assert.equal(store.removeArchive(id), false)
    assert.deepEqual(device.memory, before)
    assert.match(store.listArchives()[0].deleteReason, /核验/)
  }
  device.memory.set(a, old)
  store.close()
})

test('an unconfirmed submission in an older slot cannot be retired by a conflicting archive', () => {
  const device = mockStorage()
  const store = openTest(device)
  const group = storedGroup(store, 'no-receipt', 'submitted')
  const key = Array.from(device.memory.keys()).find(key => key.includes(':archive:'))
  const doc = JSON.parse(device.memory.get(key))
  delete doc.tail[0].resultId
  doc.tail[0].archiveStatus = 'unsubmitted'
  device.memory.set(key, JSON.stringify(doc))
  store.close()
  const reopened = openTest(device)
  assert.equal(reopened.removeArchive(group.state.id), false)
  assert.ok(reopened.readArchive(group.state.id).records[0].submission)
  reopened.close()
})

test('partial slot writes, unacknowledged removal and failed readback keep deletion retryable', () => {
  const device = mockStorage()
  const store = openTest(device)
  const id = storedGroup(store, 'failed-delete').state.id
  const set = device.setStorageSync.bind(device)
  let writes = 0
  device.setStorageSync = (key, value) => { if (++writes !== 2) set(key, value) }
  assert.throws(() => store.removeArchive(id), /校验/)
  assert.ok(store.readArchive(id))
  device.setStorageSync = set
  device.removeStorageSync = () => {}
  assert.equal(store.removeArchive(id), false)
  assert.ok(store.readArchive(id))
  const get = device.getStorageSync.bind(device)
  let removed = false
  device.removeStorageSync = key => { device.memory.delete(key); removed = true }
  device.getStorageSync = key => {
    if (removed && key.includes(':archive:')) throw Error('无法读回')
    return get(key)
  }
  assert.throws(() => store.removeArchive(id), /无法读回/)
  device.getStorageSync = get
  assert.equal(store.readArchive(id), null)
  store.close()
})

test('normal local-only exit preserves unmatched, revoked and restored records without a cloud call or modal', async t => {
  const env = harness(t)
  await env.start()
  env.press()
  for (let i = 0; i < 4; i++) { env.advance(120); env.press() }
  env.page.onUndo()
  env.page.onUndo()
  env.finish()
  const group = env.page._session
  env.page.onRestoreRecord(tap({ id: group.records[2].recordId }))
  const rows = structuredClone(group.records)
  const calls = env.device.calls.length
  env.page.onKeepLocal()
  assert.equal(env.page.data.phase, 'IDLE')
  assert.equal(env.device.modal, undefined)
  assert.equal(env.device.calls.length, calls)
  assert.deepEqual(env.page._store.readArchive(group.state.id).records, rows)
  assert.deepEqual(saves(env.device), [])
})

test('local close failing at the archive write preserves an actionable settlement and previously saved PB', async t => {
  const env = harness(t, { roster: [athlete(1)] })
  await env.start()
  env.press(); env.advance(10500); env.press(); env.press(); env.finish()
  await env.page.onOpenRoster(tap({}))
  await env.page.onChooseAthlete(tap({ id: 'athlete-1' }))
  env.device.respond = ({ name, data }) => name === 'saveResult' ? {
    ok: true, result: { _id: 'real-result', swimmerId: data.swimmerId }, isPersonalBest: true
  } : undefined
  await env.page.onSubmit(tap({ destination: 'stay' }))
  const group = env.page._session
  const set = env.device.setStorageSync.bind(env.device)
  env.device.setStorageSync = (key, value) => { if (key.includes(':archive:')) throw Error('quota'); set(key, value) }
  env.page.onKeepLocal()
  assert.equal(env.page.data.phase, 'FINISHED')
  assert.equal(group.state.closed, false)
  assert.match(env.page.data.storageError, /空间不足/)
  assert.ok(env.page.data.canKeepLocal)
  env.device.setStorageSync = set
  env.page.onKeepLocal()
  const record = env.page._store.readArchive(group.state.id).records[0]
  assert.equal(record.resultId, 'real-result')
  assert.equal(record.isPersonalBest, true)
  assert.equal(saves(env.device).length, 1)
})

test('a late cloud receipt after local-only exit cannot change another group; history retries the exact request', async t => {
  const env = harness(t, { roster: [athlete(1)] })
  await env.start()
  env.press(); env.advance(32008); env.press(); env.finish()
  const id = env.page._session.state.id
  await env.page.onOpenRoster(tap({}))
  await env.page.onChooseAthlete(tap({ id: 'athlete-1' }))
  let resolveSave
  env.device.respond = ({ name }) => name === 'saveResult' ? new Promise(resolve => { resolveSave = resolve }) : undefined
  const pending = env.page.onSubmit(tap({ destination: 'next' }))
  await flushPromises()
  assert.equal(typeof resolveSave, 'function')
  env.page.onKeepLocal()
  env.device.modal.success({ confirm: true })
  assert.equal(env.page.data.phase, 'IDLE')
  env.press(); env.advance(30000); env.press(); env.finish(); env.page.onKeepLocal()
  resolveSave({ ok: true, result: { _id: 'late-id', swimmerId: 'athlete-1' }, isPersonalBest: true })
  await pending
  assert.equal(env.page._store.readArchive(id).records[0].archiveStatus, 'pending')
  assert.equal(env.page._store.removeArchive(id), false)
  await env.reopen()
  env.page.onHistory(); env.page.onReadHistory(tap({ id }))
  assert.equal(env.page.data.historyRetry, true)
  env.page.onResumeHistory()
  assert.equal(env.page.data.phase, 'FINISHED')
  assert.equal(env.page._session.state.id, id)
  env.device.respond = undefined
  await env.page.onSubmit(tap({ destination: 'next' }))
  assert.equal(env.page.data.phase, 'IDLE')
  assert.deepEqual(saves(env.device)[1], saves(env.device)[0])
  assert.equal(env.page._store.readArchive(id).records[0].archiveStatus, 'submitted')
})

test('history UI requires confirmation and invalidates an open confirmation on an owner change', async t => {
  const env = harness(t)
  await env.start()
  env.press(); env.finish()
  const id = env.page._session.state.id
  env.page.onKeepLocal(); env.page.onHistory(); env.page.onRemoveHistory(tap({ id }))
  env.device.modal.success({ confirm: false })
  assert.ok(env.page._store.readArchive(id))
  env.page.onRemoveHistory(tap({ id }))
  const modal = env.device.modal
  const before = new Map(env.device.memory)
  env.device.owner = { ...OWNER, scope: 'another-club' }
  await env.page.onVerify()
  modal.success({ confirm: true })
  assert.deepEqual(env.device.memory, before)
  assert.deepEqual(saves(env.device), [])
})

for (const count of [1, 8, 16, 20, 50]) {
  test(count + ' rapid arrivals update one stable row each; display ticks transfer only the clock', async t => {
    const env = harness(t)
    await env.start()
    env.press()
    const patches = []
    const set = env.page.setData.bind(env.page)
    env.page.setData = patch => { patches.push(Object.keys(patch)); set(patch) }
    env.advance(32000)
    for (let i = 0; i < count; i++) {
      env.advance(i % 3)
      env.press()
    }
    const rows = env.page.data.board
    assert.equal(env.page.data.arrivalCount, count)
    assert.deepEqual(rows.map(row => row.id), env.page._session.records.map(row => row.recordId))
    assert.deepEqual(rows.map(row => row.arrivalOrder), Array.from({ length: count }, (_, i) => i + 1))
    assert.equal(patches.filter(keys => keys.some(key => key.startsWith('board['))).length, count)
    assert.ok(patches.every(keys => !keys.includes('board') && !keys.includes('results')))
    patches.length = 0
    env.advance(24)
    patches.length = 0
    const original = structuredClone(env.page._session.records)
    env.advance(100)
    assert.deepEqual(patches, [['clock'], ['clock']])
    assert.deepEqual(env.page._session.records, original)
    assert.equal(env.device.vibrations, count)
    assert.equal(env.page.data.compact, true)
  })
}

test('leader gaps use displayed hundredths, adjacent gaps follow valid arrivals after undo and restore', async t => {
  const env = harness(t)
  await env.start()
  env.press()
  for (const delta of [32176, 8, 372, 464]) { env.advance(delta); env.press() }
  const identity = env.page._session.records.map(r => [r.recordId, r.arrivalOrder, r.elapsedMs])
  const columns = rows => rows.map(r => [r.rank, r.leaderGap, r.adjacentGap])
  assert.deepEqual(columns(env.page.data.board), [[1, '—', '—'], [1, '—', '+0.00'], [3, '+0.38', '+0.38'], [4, '+0.84', '+0.46']])
  env.page.onUndo(); env.page.onUndo(); env.finish()
  env.page.onRestoreRecord(tap({ id: identity[3][0] }))
  assert.deepEqual(columns(env.page.data.results).at(-1), [3, '+0.84', '+0.84'])
  env.page.onRestoreRecord(tap({ id: identity[2][0] }))
  assert.deepEqual(columns(env.page.data.results).at(-1), [4, '+0.84', '+0.46'])
  assert.deepEqual(identity, env.page._session.records.map(r => [r.recordId, r.arrivalOrder, r.elapsedMs]))
})

for (const stroke of ['自由泳', '蛙泳', '蝶泳', '混合泳', '仰泳', '自由泳打腿', '蛙泳打腿', '仰泳打腿', '蝶泳打腿']) {
  test(stroke + ' starts only after the required local whistles, English command and another press', async t => {
    const env = harness(t)
    await env.start()
    env.page.onOption(tap({ field: 'startMode', value: 'voice' }))
    env.page.onOption(tap({ field: 'stroke', value: stroke }))
    assert.equal(env.page.data.config.stroke, stroke)
    env.press()
    env.press()
    assert.equal(env.page.data.timingAvailable, false)
    finishCues(env)
    env.advance(30000)
    assert.equal(env.page.data.phase, 'PREPARING')
    assert.equal(env.page._session.state.startedAt, null)
    env.press(); env.press()
    const start = playing(env)
    assert.ok(start.src.endsWith('/start.wav'))
    env.advance(150); start.started()
    assert.deepEqual(env.device.players.filter(p => p.playing).map(p => path.basename(p.src)).sort(),
      ['long-whistle.m4a', 'ready.m4a', 'short-whistles.m4a', 'start.wav'])
    const wall = env.page._session.state.startTimestamp
    env.advance(5); start.started(); env.press()
    assert.equal(env.page._session.state.startTimestamp, wall)
    assert.equal(env.page._session.records[0].elapsedMs, 5)
    env.finish()
    assert.equal(env.page._session.state.config.stroke, stroke)
    assert.equal(env.page.data.results.length, 1)
  })
}

const kickBases = ['自由泳', '蛙泳', '仰泳', '蝶泳']
const fullStrokes = [...kickBases, '混合泳']
const selectType = (page, value) => page.onOption(tap({ field: 'strokeType', value }))
const selectStroke = (page, value) => page.onOption(tap({ field: 'stroke', value }))

function assertStrokePicker(page, stroke) {
  const kick = stroke.endsWith('打腿')
  assert.equal(page.data.config.stroke, stroke)
  assert.equal(page.data.isKickMode, kick)
  assert.equal(page.data.kickPending, false)
  assert.equal(page.data.baseStroke, kick ? stroke.slice(0, -2) : stroke)
  assert.deepEqual(page.data.strokeOptions, kick ? kickBases : fullStrokes)
}

test('only the idle configuration offers type and base stroke choices with a pending kick warning', () => {
  const wxml = sessionWxml()
  const [idle, live] = wxml.split('wx:elif="{{phase === \'PREPARING\'}}"')
  assert.deepEqual(timerPage.data.strokeTypes, ['完整', '打腿'])
  assert.match(idle, /类型<\/text>[\s\S]*?wx:for="{{strokeTypes}}"[^>]*data-field="strokeType"/)
  assert.match(idle, /wx:for="{{strokeOptions}}"[^>]*baseStroke === item[^>]*data-field="stroke"/)
  assert.match(idle, /wx:if="{{kickPending}}"[^>]*>混合泳不支持打腿，请选择一种打腿泳姿/)
  assert.doesNotMatch(live, /data-field="stroke(Type)?"/)
  assert.match(live, /class="swim-primary" disabled="{{!timingAvailable}}"/)
})

test('switching types preserves each base stroke and commits only a canonical preference', async t => {
  const env = harness(t)
  await env.start()
  for (const base of kickBases) {
    selectStroke(env.page, base)
    for (const [type, stroke] of [['打腿', base + '打腿'], ['完整', base]]) {
      selectType(env.page, type)
      assertStrokePicker(env.page, stroke)
      assert.deepEqual(env.page._store.readPreferences(), { config: { ...Session.DEFAULT_CONFIG, stroke }, teamId: '' })
    }
  }
})

function assertKickBlocked(env, trace) {
  const { page } = env
  assert.equal(page._kickPending, true)
  assert.equal(page.data.config.stroke, '混合泳')
  assert.deepEqual(page._pendingKickDraft, { ...OWNER, config: page.data.config })
  assert.equal(page.data.isKickMode, true)
  assert.equal(page.data.kickPending, true)
  assert.equal(page.data.baseStroke, '')
  assert.deepEqual(page.data.strokeOptions, kickBases)
  assert.equal(page.data.timingAvailable, false)
  assert.match(page.data.primaryLabel, /请选择打腿泳姿/)
  env.press()
  assert.equal(page.data.phase, 'IDLE')
  assert.equal(playing(env), undefined)
  assert.deepEqual(trace.writes, [])
}

for (const mode of ['manual', 'voice']) {
  test('medley to kick blocks ' + mode + ' until a base is selected, even after other settings change', async t => {
    const env = harness(t)
    await env.start()
    const page = env.page
    selectStroke(page, '混合泳')
    const before = new Map(env.device.memory)
    const trace = settlementStorageTrace(env.device)
    selectType(page, '打腿')
    assertKickBlocked(env, trace)
    page.onOption(tap({ field: 'startMode', value: mode }))
    assert.equal(page.data.config.startMode, mode)
    assertKickBlocked(env, trace)
    page.onOption(tap({ field: 'distanceMeters', value: 100 }))
    assert.equal(page.data.config.distanceMeters, 100)
    assertKickBlocked(env, trace)
    for (const value of [50, 25]) {
      page.onOption(tap({ field: 'poolLength', value }))
      assert.equal(page.data.config.poolLength, value)
      assertKickBlocked(env, trace)
    }
    page.onAnnounceChange(tap({}, false))
    assert.equal(page.data.config.announce, false)
    assertKickBlocked(env, trace)
    page.onHide()
    assertKickBlocked(env, trace)
    page.onShow()
    await page.onVerify()
    assertKickBlocked(env, trace)
    page.onRetryStorage()
    assertKickBlocked(env, trace)
    selectStroke(page, '混合泳')
    assertKickBlocked(env, trace)
    selectType(page, '打腿')
    assert.equal(page.data.config.startMode, mode)
    assertKickBlocked(env, trace)
    assert.equal(page._session, undefined)
    assert.deepEqual(env.device.memory, before)

    selectStroke(page, '仰泳')
    assert.equal(page._pendingKickDraft, null)
    assertStrokePicker(page, '仰泳打腿')
    assert.equal(page.data.timingAvailable, true)
    assert.deepEqual(page._store.readPreferences().config, {
      poolLength: 25, distanceMeters: 100, stroke: '仰泳打腿', startMode: mode, announce: false
    })
    env.press()
    if (mode === 'voice') {
      assert.equal(page.data.phase, 'PREPARING')
      selectType(page, '完整')
      finishCues(env)
      env.press()
      playing(env).started()
    }
    assert.equal(page.data.phase, 'RUNNING')
    selectType(page, '完整')
    assertStrokePicker(page, '仰泳打腿')
    assert.equal(page._session.state.config.stroke, '仰泳打腿')
  })
}

test('leaving an unselected kick restores medley and discards a voice touch from before the switch', async t => {
  const env = harness(t)
  await env.start()
  const page = env.page
  selectStroke(page, '混合泳')
  page.onOption(tap({ field: 'startMode', value: 'voice' }))
  const touch = env.contact()
  page.onPrimaryTouchStart(touch.start)
  selectType(page, '打腿')
  selectType(page, '完整')
  page.onPrimaryTouchEnd(touch.end)
  assert.equal(page.data.phase, 'IDLE')
  assert.equal(page._pendingKickDraft, null)
  assertStrokePicker(page, '混合泳')
  assert.equal(page.data.timingAvailable, true)
  env.press()
  assert.equal(page.data.phase, 'PREPARING')
  assert.equal(page._session.state.config.stroke, '混合泳')
})

async function detachForKickRecheck(env) {
  env.device.respond = ({ name }) => name === 'listTeams'
    ? { ok: true, teams: [{ _id: TEAM, clubId: 'other-club', status: 'active' }] } : undefined
  assert.deepEqual(await env.page.onVerify(), { status: 'unknown', changed: true })
  env.device.respond = undefined
  assert.equal(env.page._store, null)
  assert.equal(env.page._owner, null)
  assert.equal(env.page._kickPending, false)
  assert.equal(env.page.data.timingAvailable, false)
}

const pendingConfig = { stroke: '混合泳', distanceMeters: 200, poolLength: 50, startMode: 'voice', announce: false }

function configurePendingKick(env, trace) {
  selectType(env.page, '打腿')
  assertKickBlocked(env, trace)
  for (const field of ['distanceMeters', 'poolLength', 'startMode']) {
    env.page.onOption(tap({ field, value: pendingConfig[field] }))
    assertKickBlocked(env, trace)
  }
  env.page.onAnnounceChange(tap({}, false))
  assertKickBlocked(env, trace)
  assert.deepEqual(env.page.data.config, pendingConfig)
}

test('R-01: reauthorizing the same owner restores the whole kick draft and blocks both starts', async t => {
  const env = harness(t)
  await env.start()
  selectStroke(env.page, '混合泳')
  const trace = settlementStorageTrace(env.device)
  configurePendingKick(env, trace)
  await detachForKickRecheck(env)
  assert.deepEqual(env.page._pendingKickDraft, { ...OWNER, config: pendingConfig })
  await env.page.onVerify()
  assert.equal(env.page.data.access, 'allowed')
  assert.deepEqual(env.page.data.config, pendingConfig)
  assertKickBlocked(env, trace)
  env.page.onOption(tap({ field: 'startMode', value: 'manual' }))
  assert.equal(env.page.data.config.startMode, 'manual')
  assertKickBlocked(env, trace)
  assert.equal(env.page._session, null)
  const oldPage = env.page
  await env.reopen()
  assert.equal(oldPage._pendingKickDraft, null)
  assert.equal(env.page._pendingKickDraft, null)
  assert.deepEqual(env.page.data.config, { ...Session.DEFAULT_CONFIG, stroke: '混合泳' })
  assert.deepEqual(trace.writes, [])
})

for (const changed of [{ account: 'coach-B' }, { scope: 'club-B' }]) {
  test('R-01: a different ' + Object.keys(changed)[0] + ' permanently discards the kick draft', async t => {
    const env = harness(t)
    await env.start()
    selectStroke(env.page, '混合泳')
    const trace = settlementStorageTrace(env.device)
    configurePendingKick(env, trace)
    await detachForKickRecheck(env)
    env.device.owner = { ...OWNER, ...changed }
    await env.page.onVerify()
    assert.deepEqual(env.page._owner, env.device.owner)
    assert.equal(env.page._pendingKickDraft, null)
    assert.equal(env.page._kickPending, false)
    assert.deepEqual(env.page.data.config, Session.DEFAULT_CONFIG)
    assertStrokePicker(env.page, '自由泳')
    env.device.owner = OWNER
    await env.page.onVerify()
    assertStrokePicker(env.page, '混合泳')
    assert.deepEqual(env.page.data.config, { ...Session.DEFAULT_CONFIG, stroke: '混合泳' })
    assert.deepEqual(trace.writes, [])
  })
}

for (const phase of ['RUNNING', 'FINISHED']) {
  test('R-01: a recovered ' + phase + ' session takes priority over an in-memory kick draft', async t => {
    const env = harness(t)
    await env.start()
    selectStroke(env.page, '混合泳')
    selectType(env.page, '打腿')
    await detachForKickRecheck(env)
    const store = openTest(env.device)
    const group = Session.createSession('recovered-kick', OWNER, { stroke: '蛙泳打腿', distanceMeters: 100 })
    Session.start(group, sample(0))
    assert.ok(store.begin(group).ok)
    if (phase === 'FINISHED') {
      Session.finish(group, sample(1000))
      assert.ok(store.save(group).ok)
    }
    store.close()
    await env.page.onVerify()
    assert.equal(env.page.data.phase, 'FINISHED')
    assert.equal(env.page._pendingKickDraft, null)
    assert.equal(env.page._kickPending, false)
    assertStrokePicker(env.page, '蛙泳打腿')
    env.page.onKeepLocal()
    assert.equal(env.page.data.phase, 'IDLE')
    assert.deepEqual(env.page.data.config, group.state.config)
  })
}

for (const readFails of [false, true]) {
  test('R-02: storage review retry preserves a kick draft with ' + (readFails ? 'unreadable' : 'stale') + ' preferences', async t => {
    const env = harness(t)
    const { device, page } = env
    const get = device.getStorageSync
    const foreign = buildForeignDoc('foreign-slot', { ...OWNER, account: 'coach-B' }, 1)
    device.getStorageSync = function (key) { return key.endsWith(':a') ? foreign : get.call(this, key) }
    await env.start()
    const oldStore = page._store
    assert.equal(oldStore.review, true)
    assert.match(page._storeProblem, /归属待确认/)
    selectStroke(page, '蛙泳')
    device.quotaExceeded = true
    selectStroke(page, '混合泳')
    device.quotaExceeded = false
    assert.equal(oldStore.readPreferences().config.stroke, '蛙泳')
    const trace = settlementStorageTrace(device)
    configurePendingKick(env, trace)
    let reads = 0
    device.getStorageSync = function (key) {
      if (key.endsWith(':preferences')) {
        reads++
        if (readFails) throw Error('preference read failed')
      }
      return get.call(this, key)
    }
    page.onRetryStorage()
    device.getStorageSync = get
    assert.equal(reads, 1)
    assert.notEqual(page._store, oldStore)
    assert.equal(page._storeProblem, '')
    assert.deepEqual(page.data.config, pendingConfig)
    assertKickBlocked(env, trace)
    selectType(page, '打腿')
    assertKickBlocked(env, trace)
    assert.equal(page._store.readPreferences().config.stroke, '蛙泳')
    selectType(page, '完整')
    assertStrokePicker(page, '混合泳')
    assert.equal(page._pendingKickDraft, null)
    assert.equal(page.data.timingAvailable, true)
    assert.deepEqual(page.data.config, pendingConfig)
    assert.deepEqual(page._store.readPreferences().config, pendingConfig)
  })
}

test('R-03: history preview preserves the draft and takeover gives the next group the archived project', async t => {
  const env = harness(t, { roster: [athlete(1)] })
  await env.start()
  const { page, device } = env
  selectStroke(page, '蝶泳打腿')
  page.onOption(tap({ field: 'distanceMeters', value: 100 }))
  const project = structuredClone(page.data.config)
  env.press(); env.advance(30000); env.press(); env.finish()
  const id = page._session.state.id
  await page.onOpenRoster(tap())
  await page.onChooseAthlete(tap({ id: 'athlete-1' }))
  device.respond = ({ name }) => name === 'saveResult' ? { ok: false, error: { code: 'RESULT_SAVE_RETRYABLE' } } : undefined
  await page.onSubmit(tap({ destination: 'stay' }))
  const [originalRequest] = saves(device)
  assert.equal(originalRequest.stroke, project.stroke)
  device.respond = undefined
  page.onKeepLocal()
  device.modal.success({ confirm: true })
  selectType(page, '完整')
  selectStroke(page, '混合泳')
  const trace = settlementStorageTrace(device)
  configurePendingKick(env, trace)
  page.onHistory()
  page.onCloseHistory()
  assertKickBlocked(env, trace)
  page.onHistory()
  page.onReadHistory(tap({ id }))
  assert.equal(page.data.historyRetry, true)
  page.onCloseHistory()
  assert.deepEqual(page.data.config, pendingConfig)
  assertKickBlocked(env, trace)
  page.onHistory()
  page.onReadHistory(tap({ id }))
  page.onResumeHistory()
  assert.equal(page.data.phase, 'FINISHED')
  assert.equal(page._pendingKickDraft, null)
  assert.equal(page._kickPending, false)
  assert.deepEqual(page.data.config, project)
  await page.onSubmit(tap({ destination: 'stay' }))
  assert.equal(page.data.archiveComplete, true)
  await page.onSubmit(tap({ destination: 'next' }))
  assert.deepEqual(saves(device), [originalRequest, originalRequest])
  assert.equal(page.data.phase, 'IDLE')
  assertStrokePicker(page, '蝶泳打腿')
  assert.deepEqual(page.data.config, project)
  assert.equal(page.data.timingAvailable, true)
  env.press()
  assert.equal(page.data.phase, 'RUNNING')
  assert.deepEqual(page._session.state.config, project)
})

async function adoptKickHistoryForRecheck(t) {
  const storage = mockStorage()
  const store = openTest(storage)
  const project = { ...Session.DEFAULT_CONFIG, distanceMeters: 100, stroke: '蝶泳打腿' }
  const { state } = storedGroup(store, 'kick-history', 'failed', true, project)
  store.close()
  const env = harness(t, { memory: storage.memory, roster: [{ ...athlete(1), _id: 'swimmer' }] })
  await env.start()
  const { page, device } = env
  selectType(page, '完整')
  page.onOption(tap({ field: 'distanceMeters', value: 50 }))
  selectStroke(page, '混合泳')
  const preferences = page._store.readPreferences()
  assert.deepEqual(preferences.config, { ...Session.DEFAULT_CONFIG, stroke: '混合泳' })
  const trace = settlementStorageTrace(device)
  configurePendingKick(env, trace)
  page.onHistory()
  page.onReadHistory(tap({ id: state.id }))
  assert.equal(page.data.historyRetry, true)
  page.onResumeHistory()
  assert.equal(page.data.phase, 'FINISHED')
  assert.equal(page._pendingKickDraft, null)
  assert.deepEqual(page.data.config, project)
  await page.onSubmit(tap({ destination: 'stay' }))
  assert.equal(page.data.archiveComplete, true)
  assert.deepEqual(page._store.readPreferences(), preferences)
  return { env, id: state.id, project, preferences, trace }
}

test('R-03-A: same-owner reauthorization keeps the adopted kick project through the next start', async t => {
  const { env, id, project, preferences, trace } = await adoptKickHistoryForRecheck(t)
  const { page, device } = env
  await detachForKickRecheck(env)
  await page.onVerify()
  assert.equal(page.data.phase, 'FINISHED')
  assert.equal(page._session.state.id, id)
  assert.equal(page.data.archiveComplete, true)
  await page.onSubmit(tap({ destination: 'next' }))
  assert.equal(page.data.phase, 'IDLE')
  assert.deepEqual(page.data.config, project)
  assertStrokePicker(page, '蝶泳打腿')
  assert.equal(page.data.timingAvailable, true)
  env.press()
  assert.equal(page.data.phase, 'RUNNING')
  assert.deepEqual(page._session.state.config, project)
  assert.equal(saves(device).length, 1)
  assert.deepEqual(page._store.readPreferences(), preferences)
  assert.equal(trace.writes.some(key => key.endsWith(':preferences')), false)
})

for (const changed of [{ account: 'coach-B' }, { scope: 'club-B' }]) {
  test('R-03-A: switching ' + Object.keys(changed)[0] + ' isolates the adopted kick settlement', async t => {
    const { env, id } = await adoptKickHistoryForRecheck(t)
    const { page, device } = env
    device.owner = { ...OWNER, ...changed }
    await page.onVerify()
    assert.deepEqual(page._owner, device.owner)
    assert.equal(page.data.phase, 'IDLE')
    assert.equal(page._store.readArchive(id), null)
    assert.equal(page._pendingKickDraft, null)
    assert.deepEqual(page.data.config, Session.DEFAULT_CONFIG)
    assertStrokePicker(page, '自由泳')
    env.press()
    assert.equal(page.data.phase, 'RUNNING')
    assert.deepEqual(page._session.state.owner, device.owner)
    assert.deepEqual(page._session.state.config, Session.DEFAULT_CONFIG)
  })
}

async function advanceMutedSettlement(env, project, trace) {
  const { page } = env
  const { state } = page._session
  const muted = { ...project, announce: false }
  assert.equal(page.data.phase, 'FINISHED')
  assert.deepEqual(state.config, project)
  assert.deepEqual(page.data.config, muted)
  assert.equal(trace.writes.some(key => key.endsWith(':preferences')), false)
  await page.onOpenRoster(tap())
  assert.equal(page.data.rosterTeamId, TEAM)
  await page.onRosterTeam(tap({}, 1))
  assert.equal(page.data.rosterTeamId, TEAM_2)
  assert.deepEqual(page._store.readPreferences(), { config: muted, teamId: TEAM_2 })
  await page.onChooseAthlete(tap({ id: 'athlete-2' }))
  await page.onSubmit(tap({ destination: 'stay' }))
  assert.equal(page.data.archiveComplete, true)
  await page.onSubmit(tap({ destination: 'next' }))
  assert.equal(page.data.phase, 'IDLE')
  assert.deepEqual(page.data.config, muted)
  assert.deepEqual(page._store.readPreferences().config, muted)
  assert.deepEqual(state.config, project)
  assert.deepEqual(page._store.readArchive(state.id).state.config, project)
  env.press()
  assert.equal(page.data.phase, 'RUNNING')
  assert.deepEqual(page._session.state.config, muted)
}

test('R-03-B: a running mute survives cold recovery, a roster team change and the next start', async t => {
  const env = harness(t, { roster: [athlete(2, TEAM_2)] })
  await env.start()
  env.press()
  assert.equal(env.page._session.state.config.announce, true)
  env.page.onAnnounceChange(tap({}, false))
  assert.equal(env.page._store.readPreferences().config.announce, false)
  assert.equal(env.page._session.state.config.announce, true)
  env.advance(30000); env.press()
  const trace = settlementStorageTrace(env.device)
  await env.reopen()
  assert.equal(env.page._session.state.interruption, 'cold')
  await advanceMutedSettlement(env, Session.DEFAULT_CONFIG, trace)
})

test('R-03-B: a muted coach keeps the archived 100m butterfly kick project through team change and next start', async t => {
  const env = harness(t, { roster: [athlete(1), athlete(2, TEAM_2)] })
  await env.start()
  const { page, device } = env
  const project = { ...Session.DEFAULT_CONFIG, distanceMeters: 100, stroke: '蝶泳打腿' }
  selectStroke(page, project.stroke)
  page.onOption(tap({ field: 'distanceMeters', value: project.distanceMeters }))
  env.press(); env.advance(30000); env.press(); env.advance(100); env.press(); env.finish()
  const id = page._session.state.id
  await page.onOpenRoster(tap())
  await page.onChooseAthlete(tap({ id: 'athlete-1' }))
  device.respond = ({ name }) => name === 'saveResult' ? { ok: false, error: { code: 'RESULT_SAVE_RETRYABLE' } } : undefined
  await page.onSubmit(tap({ destination: 'stay' }))
  device.respond = undefined
  page.onKeepLocal()
  device.modal.success({ confirm: true })
  assert.deepEqual(page._store.readArchive(id).state.config, project)
  selectType(page, '完整')
  page.onOption(tap({ field: 'distanceMeters', value: 50 }))
  page.onAnnounceChange(tap({}, false))
  assert.equal(page._store.readPreferences().config.announce, false)
  const trace = settlementStorageTrace(device)
  page.onHistory()
  page.onReadHistory(tap({ id }))
  assert.equal(page.data.historyRetry, true)
  page.onResumeHistory()
  assert.equal(page._session.state.id, id)
  await advanceMutedSettlement(env, project, trace)
  assertStrokePicker(page, '蝶泳打腿')
})

test('invalid result strokes are rejected as options and snapshot values, with the original config fallback', async t => {
  const env = harness(t)
  await env.start()
  selectStroke(env.page, '蛙泳')
  const session = Session.createSession('bad-stroke', OWNER, { stroke: '蛙泳' })
  Session.start(session, sample(0))
  assert.equal(Session.DEFAULT_CONFIG.stroke, '自由泳')
  for (const stroke of ['混合泳打腿', ['自由泳打腿'], 123, { stroke: '蝶泳打腿' }, '', null]) {
    assert.equal(Session.normalizeConfig({ stroke }).stroke, '自由泳')
    session.state.config.stroke = stroke
    assert.equal(Session.validState(session.state), false)
    selectStroke(env.page, stroke)
    assertStrokePicker(env.page, '蛙泳')
    assert.equal(env.page._store.readPreferences().config.stroke, '蛙泳')
  }
})

for (const stroke of [...fullStrokes, ...kickBases.map(base => base + '打腿')]) {
  test(stroke + ' preserves preferences, manual timing, running snapshot, history and both exports', async t => {
    const env = harness(t)
    await env.start()
    const config = { ...Session.DEFAULT_CONFIG, distanceMeters: 1500, poolLength: 50, stroke }
    env.page.onOption(tap({ field: 'distanceMeters', value: 1500 }))
    env.page.onOption(tap({ field: 'poolLength', value: 50 }))
    selectStroke(env.page, stroke)
    assert.deepEqual(env.page._store.readPreferences(), { config, teamId: '' })
    await env.reopen()
    assertStrokePicker(env.page, stroke)
    env.press()
    assert.equal(env.page.data.phase, 'RUNNING')
    const { state } = env.page._session
    assert.deepEqual(state.config, config)
    assert.equal(Session.validState(state), true)
    env.advance(31240)
    env.press()
    env.page.onHide()
    env.page.onShow()
    await env.page.onVerify()
    assert.equal(env.page.data.phase, 'RUNNING')
    assertStrokePicker(env.page, stroke)
    assert.equal(env.page._store.savePreferences({ config: Session.DEFAULT_CONFIG, teamId: '' }).ok, true)
    await env.reopen()
    assert.equal(env.page.data.phase, 'FINISHED')
    assert.equal(env.page._session.state.interruption, 'cold')
    assert.deepEqual(env.page._session.state.config, config)
    assert.equal(env.page._session.records[0].elapsedMs, 31240)
    assertStrokePicker(env.page, stroke)
    env.page.onKeepLocal()
    env.page.onHistory()
    assert.equal(env.page.data.archives[0].label, '1500米' + stroke)
    env.page.onReadHistory(tap({ id: state.id }))
    assert.ok(env.page.data.historyTitle.startsWith('1500米' + stroke + ' · '))
    assert.deepEqual(env.page._store.readArchive(state.id).state.config, config)
    await env.page.onCopyResults()
    await env.page.onShareResults()
    assert.ok(env.device.clipboard.startsWith('1500米' + stroke + ' · 50米池 · 手动计时'))
    assert.ok(env.device.shared.bytes.includes(',1500米' + stroke + ',50米,手动计时,'))
  })
}

for (const status of ['pending', 'failed']) {
  test('a ' + status + ' kick save reopens with its original ten fields and rejects a changed stroke', async t => {
    const env = harness(t, { roster: [athlete(1)] })
    await env.start()
    selectStroke(env.page, '蝶泳')
    selectType(env.page, '打腿')
    env.press(); env.advance(32008); env.press(); env.finish()
    const id = env.page._session.state.id
    await env.page.onOpenRoster(tap())
    await env.page.onChooseAthlete(tap({ id: 'athlete-1' }))
    let resolveSave
    env.device.respond = ({ name }) => name === 'saveResult' ? new Promise(resolve => { resolveSave = resolve }) : undefined
    const saving = env.page.onSubmit(tap({ destination: 'stay' }))
    await flushPromises()
    const [request] = saves(env.device)
    assert.deepEqual(request, {
      swimmerId: 'athlete-1', resultDate: '2026-11-22', stroke: '蝶泳打腿', distance: 50, poolType: '25m短池',
      sourceType: '测试', timeSeconds: 32.01, timeText: '32.01', remark: '', requestId: id + '.1'
    })
    const fail = () => resolveSave({ ok: false, error: { code: 'RESULT_SAVE_RETRYABLE' } })
    if (status === 'failed') { fail(); await saving }
    env.page.onKeepLocal()
    env.device.modal.success({ confirm: true })
    if (status === 'pending') { fail(); await saving }
    selectType(env.page, '完整')
    await env.reopen()
    assertStrokePicker(env.page, '蝶泳')
    env.page.onHistory()
    env.page.onReadHistory(tap({ id }))
    assert.equal(env.page.data.historyRetry, true)
    env.page.onResumeHistory()
    assertStrokePicker(env.page, '蝶泳打腿')
    assert.equal(env.page._session.records[0].archiveStatus, status)
    const checkRequest = session => {
      assert.equal(Session.validRecords(session.records, session.state), true)
      const records = structuredClone(session.records)
      records[0].submission.stroke = '蝶泳'
      assert.equal(Session.validRecords(records, session.state), false)
    }
    checkRequest(env.page._session)
    env.device.respond = undefined
    await env.page.onSubmit(tap({ destination: 'stay' }))
    assert.deepEqual(saves(env.device), [request, request])
    assert.equal(env.page._session.records[0].archiveStatus, 'submitted')
    checkRequest(env.page._store.readArchive(id))
  })
}

for (const base of kickBases) {
  for (const [fullPB, kickPB, fullPrediction, kickPrediction] of [
    [29, 31, '预计未刷新 PB', '预计刷新 PB'],
    [31, 29, '预计刷新 PB', '预计未刷新 PB']
  ]) {
    const title = base + ' and its kick have separate PB predictions and saves for the same swimmer, distance and pool'
    test(title + (fullPB === 31 ? ' (R-05: 31/29s)' : ''), async t => {
      const env = harness(t, { roster: [athlete(1)] })
      await env.start()
      selectStroke(env.page, base)
      const personalBests = [base, base + '打腿'].map((stroke, i) => ({
        stroke, poolType: '25m短池', distance: 50, bestSeconds: i ? kickPB : fullPB
      }))
      env.device.respond = ({ name, data }) => name === 'getSwimmerDetail' && data.safe ? {
        ok: true, profile: { swimmerId: 'athlete-1', canEdit: true }, performance: { personalBests }
      } : undefined
      for (const [type, prediction] of [['完整', fullPrediction], ['打腿', kickPrediction]]) {
        selectType(env.page, type)
        env.press(); env.advance(30000); env.press(); env.finish()
        await env.page.onOpenRoster(tap())
        await env.page.onChooseAthlete(tap({ id: 'athlete-1' }))
        await flushPromises()
        assert.equal(env.page.data.results[0].pbText, prediction)
        await env.page.onSubmit(tap({ destination: 'next' }))
        assert.equal(env.page.data.phase, 'IDLE')
      }
      assert.deepEqual(saves(env.device).map(request => request.stroke), [base, base + '打腿'])
    })
  }
}

test('signal failure or missing onPlay returns to coach confirmation and rejects stale callbacks', async t => {
  const env = harness(t)
  await env.start()
  env.page.onOption(tap({ field: 'startMode', value: 'voice' }))
  env.press(); finishCues(env); env.press()
  const first = playing(env)
  first.failed()
  assert.equal(env.page.data.primaryLabel, '发令')
  env.press()
  const second = playing(env)
  env.advance(701)
  assert.equal(env.page._session.state.startTimestamp, null)
  assert.equal(env.page.data.primaryLabel, '发令')
  env.press()
  const third = playing(env)
  first.started(); second.started()
  assert.equal(env.page.data.phase, 'PREPARING')
  third.started()
  assert.equal(env.page.data.phase, 'RUNNING')
  assert.equal(env.device.players.filter(p => p.src.endsWith('/ready.m4a') && p.playing).length, 1)
})

test('hide and incoming interruptions invalidate old command and signal callbacks across sessions', async t => {
  const env = harness(t)
  await env.start()
  env.page.onOption(tap({ field: 'startMode', value: 'voice' }))
  env.press()
  const oldCues = playing(env)
  env.device.interruption()
  assert.equal(env.page.data.phase, 'IDLE')
  env.press()
  assert.equal(playing(env), undefined)
  env.device.endInterruption()
  env.press(); finishCues(env); env.press()
  const oldSignal = playing(env)
  env.page.onHide()
  oldSignal.started()
  assert.equal(env.page._session, null)
  env.page.onShow(); await env.start(); env.press()
  oldCues.started(); oldCues.ended(); oldSignal.started()
  assert.equal(env.page._session.state.startTimestamp, null)
  finishCues(env); env.page.onCancelStart()
  env.advance(5000)
  assert.equal(env.page.data.phase, 'IDLE')
  assert.equal(recoveryKeys(env.device).length, 0)
})

test('a preparation clip without a real ended event times out without arming the signal', async t => {
  const env = harness(t)
  await env.start()
  env.page.onOption(tap({ field: 'startMode', value: 'voice' }))
  env.press()
  const shorts = playing(env)
  shorts.started()
  env.advance(4501)
  shorts.ended()
  assert.equal(env.page.data.phase, 'PREPARING')
  assert.equal(env.page.data.primaryLabel, '短哨')
  assert.equal(env.page.data.timingAvailable, true)
  assert.match(env.page.data.notice, /失败/)
  assert.equal(recoveryKeys(env.device).length, 0)
})

test('Mandarin phrases preserve both fraction digits, the seconds unit and minute-boundary zero', () => {
  const examples = [
    [32180, '3十2秒18'], [32080, '3十2秒08'], [32800, '3十2秒80'], [59990, '5十9秒99'],
    [60010, '1分0秒01'], [65090, '1分05秒09'], [130250, '2分十秒25']
  ]
  examples.forEach(([ms, expected]) => assert.equal(scoreWords(ms).join(''), expected))
  assert.equal(scoreWords(59999).join(''), '1分0秒00')
  assert.equal(scoreWords(3600000).join(''), '1小时0分0秒00')
})

test('offline human recordings decode at exact frame offsets and release with the page',
  { skip: !hasDecoder && 'Set FFMPEG_PATH for AAC integration tests' }, async t => {
  const env = harness(t)
  env.device.decodeBank = bytes => Promise.resolve(decodePcm(bytes))
  await env.start()
  env.page.onAnnounceChange(tap({}, true))
  await flushPromises()
  const bytes = fs.readFileSync(path.join(__dirname, '../audio/score-words.m4a'))
  assert.equal(bytes.toString('ascii', 4, 8), 'ftyp')
  assert.ok(bytes.includes(Buffer.from('mp4a')))
  assert.match(bytes.toString('latin1'), /Wang Chen[\s\S]*CC BY-SA 3\.0/)
  env.press()
  env.device.network({ isConnected: false })
  for (let i = 0; i < 50; i++) { env.advance(3); env.press() }
  env.advance(110); await flushPromises()
  assert.equal(env.device.contexts.length, 1)
  assert.equal(env.device.nodes.length, 1)
  assert.equal(env.page._session.records.length, 50)
  const ctx = env.device.contexts[0]
  assert.ok(env.device.nodes[0].buffer.getChannelData().some(value => Math.abs(value) > 0.1))
  env.page.onAnnounceChange(tap({}, false))
  assert.ok(env.device.nodes[0].stopped)
  env.press(); env.advance(200); await flushPromises()
  assert.equal(env.device.nodes.length, 1)
  assert.equal(env.device.vibrations, 51)
  env.page.onHide()
  assert.equal(ctx.closed, true)
})

test('a corrupt or interrupted local word-bank read cannot play stale speech after release', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const device = createDevice()
  const callbacks = []
  device.getFileSystemManager = () => ({ readFile: options => callbacks.push(options) })
  let failures = 0
  const announcer = createAnnouncer(device, () => failures++)
  announcer.setEnabled(true); announcer.announce(32180)
  t.mock.timers.tick(110)
  announcer.release()
  callbacks[0].success({ data: new ArrayBuffer(10) })
  await flushPromises()
  assert.equal(failures, 0)
  assert.equal(device.nodes.length, 0)
  announcer.setEnabled(true)
  callbacks[1].success({ data: new ArrayBuffer(48) })
  await flushPromises()
  assert.equal(failures, 1)
  assert.equal(device.contexts.length, 2)
  announcer.close()
  assert.ok(device.contexts.every(ctx => ctx.closed))
})

test('history deletes one confirmed local copy from its normal UI without a result or PB operation', async t => {
  const env = harness(t)
  await env.start()
  env.press(); env.advance(18000); env.press(); env.finish()
  const id = env.page._session.state.id
  env.page.onKeepLocal()
  env.page.onHistory(); env.page.onReadHistory(tap({ id }))
  assert.equal(env.page.data.archives[0].protectedArchive, false)
  const calls = env.device.calls.length
  env.page.onRemoveHistory(tap({ id }))
  assert.ok(env.page._store.readArchive(id))
  env.device.modal.success({ confirm: true })
  assert.equal(env.page.data.historyResult, null)
  assert.deepEqual(env.page.data.archives, [])
  assert.equal(env.page._store.readArchive(id), null)
  assert.equal(env.device.calls.length, calls)
})

test('closing a partially submitted group keeps the failed payload and successful PB across another group', async t => {
  const env = harness(t, { roster: [athlete(1), athlete(2)] })
  await env.start()
  env.press(); env.advance(32084); env.press(); env.advance(62); env.press(); env.finish()
  const id = env.page._session.state.id
  await env.page.onOpenRoster(tap({}))
  for (const key of ['athlete-1', 'athlete-2']) await env.page.onChooseAthlete(tap({ id: key }))
  env.device.respond = ({ name, data }) => name === 'saveResult' ? (data.swimmerId === 'athlete-1' ?
    { ok: true, result: { _id: 'pb-receipt', swimmerId: data.swimmerId }, isPersonalBest: true } :
    { ok: false, error: { code: 'RESULT_SAVE_RETRYABLE' } }) : undefined
  await env.page.onSubmit(tap({ destination: 'stay' }))
  const submitted = saves(env.device)
  env.page.onKeepLocal(); env.device.modal.success({ confirm: true })
  env.press(); env.finish(); env.page.onKeepLocal()
  env.page.onHistory()
  assert.match(env.page.data.archives.find(row => row.id === id).deleteReason, /入档/)
  env.page.onReadHistory(tap({ id })); env.page.onResumeHistory()
  assert.equal(env.page._session.records[0].isPersonalBest, true)
  assert.deepEqual(env.page._session.records[1].submission, submitted[1])
  env.device.respond = undefined
  await env.page.onSubmit(tap({ destination: 'next' }))
  assert.equal(env.page.data.phase, 'IDLE')
  assert.equal(env.device.backCalls, 0)
  assert.deepEqual(saves(env.device), [...submitted, submitted[1]])
})

test('the packaged whistle sequence contains three separated short blasts and a single sustained long blast',
  { skip: !hasDecoder && 'Set FFMPEG_PATH for AAC integration tests' }, () => {
  function pulses(file) {
    const b = fs.readFileSync(path.join(__dirname, '../audio', file))
    assert.equal(b.toString('ascii', 4, 8), 'ftyp')
    assert.ok(b.includes(Buffer.from('mp4a')))
    const audio = decodePcm(b, 12000).getChannelData()
    const runs = []
    let active = false
    for (let i = 0; i < audio.length; i += 120) {
      const loud = audio.subarray(i, i + 120).some(v => Math.abs(v) > 0.095)
      if (loud && !active) runs.push(0)
      if (loud) runs[runs.length - 1]++
      active = loud
    }
    return runs
  }
  const short = pulses('short-whistles.m4a')
  const long = pulses('long-whistle.m4a')
  assert.equal(short.length, 3)
  assert.equal(long.length, 1)
  assert.ok(short.every(duration => duration >= 12 && duration <= 16))
  assert.ok(long[0] >= 74)
})


test('first use enables speech, invalid preferences use the default and a saved mute survives reopening', async t => {
  for (const value of [undefined, null, 0, 'false']) assert.equal(Session.normalizeConfig({ announce: value }).announce, true)
  const env = harness(t)
  await env.start()
  assert.equal(env.page.data.config.announce, true)
  env.page.onAnnounceChange(tap({}, false))
  await env.reopen()
  assert.equal(env.page.data.config.announce, false)
  env.press(); env.advance(900); env.press()
  env.advance(200); await flushPromises()
  assert.equal(env.device.nodes.length, 0)
})

test('every voice step requires a valid touch end and a failed attempt retries just that cue', async t => {
  const env = harness(t)
  await env.start()
  env.page.onOption(tap({ field: 'startMode', value: 'voice' }))
  for (const [label, file] of [['短哨', 'short-whistles.m4a'], ['长哨', 'long-whistle.m4a'], ['各就位', 'ready.m4a'], ['发令', 'start.wav']]) {
    assert.equal(env.page.data.primaryLabel, label)
    const cancelled = env.contact()
    env.page.onPrimaryTouchStart(cancelled.start)
    env.page.onPrimaryTouchMove({ touches: [{ ...cancelled.point, clientX: cancelled.point.clientX + 25 }] })
    env.page.onPrimaryTouchEnd(cancelled.end)
    const multi = env.contact()
    env.page.onPrimaryTouchStart(multi.start)
    env.page.onTouchGuard({ touches: [multi.point, { ...multi.point, identifier: 999 }] })
    env.page.onPrimaryTouchEnd(multi.end)
    assert.equal(playing(env), undefined)
    const valid = env.contact()
    env.page.onPrimaryTouchStart(valid.start)
    assert.equal(playing(env), undefined)
    env.page.onPrimaryTouchEnd(valid.end)
    const first = playing(env)
    assert.equal(path.basename(first.src), file)
    assert.equal(env.page.data.primaryLabel, '播放中')
    const count = env.device.players.filter(p => p.playing).length
    env.press()
    assert.equal(env.device.players.filter(p => p.playing).length, count)
    first.failed()
    assert.equal(env.page.data.primaryLabel, label)
    env.press()
    const retry = playing(env)
    assert.notEqual(first, retry)
    first.started(); first.ended()
    assert.equal(env.page._session.state.startTimestamp, null)
    assert.equal(path.basename(retry.src), file)
    retry.started(); retry.ended()
    env.advance(5000)
    assert.equal(playing(env), undefined)
  }
  assert.equal(env.page.data.primaryLabel, '到达')
  env.press()
  assert.equal(env.page._session.records.length, 1)
})

test('an admitted foreground voice group finishes all local steps offline while a fresh start still needs club verification', async t => {
  const env = harness(t)
  await env.start()
  env.page.onOption(tap({ field: 'startMode', value: 'voice' }))
  env.press()
  env.device.network({ isConnected: false })
  assert.equal(env.page.data.access, 'unknown')
  const calls = env.device.calls.length
  finishCues(env); env.press(); playing(env).started()
  env.advance(32180); env.press()
  env.advance(110); await flushPromises()
  assert.equal(env.page._session.records[0].elapsedMs, 32180)
  assert.equal(env.device.nodes.length, 1)
  assert.equal(env.device.calls.length, calls)
  env.finish()
  assert.equal(env.page.data.hasArchiveCandidates, false)
  env.device.respond = () => ({ ok: false })
  await env.reopen()
  assert.equal(env.page.data.access, 'unknown')
  assert.equal(env.page.data.timingAvailable, false)
})

test('authorization revocation cancels an offline preparation and invalidates its pending callbacks', async t => {
  const env = harness(t)
  await env.start()
  env.page.onOption(tap({ field: 'startMode', value: 'voice' }))
  env.press()
  const old = playing(env)
  env.device.network({ isConnected: false })
  env.device.role = 'parent'
  await env.page.onVerify()
  old.started(); old.ended()
  assert.equal(env.page.data.access, 'denied')
  assert.equal(env.page.data.phase, 'IDLE')
  assert.equal(env.page.data.timingAvailable, false)
  assert.equal(recoveryKeys(env.device).length, 0)
})

test('only a visible confirmed PB gets the orange marker, and backstroke keeps its archive contract', () => {
  const session = Session.createSession('pb-colors', OWNER, { stroke: '仰泳' })
  Session.start(session, sample(0))
  const records = [32180, 32250, 32380, 32450, 32500].map(ms => Session.arrive(session, sample(ms), Session.SOURCE.SCREEN))
  Session.finish(session, sample(33000))
  records.forEach((record, i) => Session.bind(session, record.recordId, { id: 's'+i, name: '泳员'+i, teamId: TEAM }, WALL))
  records.slice(0, 2).forEach((record, i) => {
    assert.equal(Session.resultRequest(session, record).stroke, '仰泳')
    Session.markPending(session, record, WALL)
    Session.markSaved(session, record, { resultId: 'r'+i, isPersonalBest: !i }, WALL)
  })
  const predictions = new Map([[records[2].recordId, true], [records[3].recordId, false]])
  const rows = projectTest(session, () => true, predictions).results
  assert.deepEqual(rows.map(row => [row.pbText, row.pbConfirmed]), [
    ['PB 已确认', true], ['PB 未刷新', false], ['预计刷新 PB', false], ['预计未刷新 PB', false], ['PB 待确认', false]
  ])
  assert.ok(projectTest(session, () => false, predictions).results.every(row => !row.pbText && !row.pbConfirmed))
})

test('withdrawing the first finisher and restoring it recomputes every leader gap without changing raw events', () => {
  const s = Session.createSession('restore-first', OWNER, {})
  Session.start(s, sample(0))
  const first = Session.arrive(s, sample(32180), Session.SOURCE.SCREEN)
  Session.undo(s, WALL + 32181)
  Session.arrive(s, sample(32242), Session.SOURCE.SCREEN)
  Session.arrive(s, sample(32244), Session.SOURCE.SCREEN)
  const ids = s.records.map(r => [r.recordId, r.arrivalOrder, r.elapsedMs])
  assert.deepEqual(projectTest(s).board.map(r => [r.rank,r.leaderGap,r.adjacentGap]), [[1,'—','—'],[1,'—','+0.00']])
  Session.finish(s, sample(33000))
  Session.restore(s, first.recordId, WALL + 33001)
  assert.deepEqual(projectTest(s, () => false).results.map(r => [r.rank,r.leaderGap,r.adjacentGap]),
    [[1,'—','—'],[2,'+0.06','+0.06'],[2,'+0.06','+0.00']])
  assert.deepEqual(s.records.map(r => [r.recordId, r.arrivalOrder, r.elapsedMs]), ids)
})

test('AAC scores join complete source slices at native and resampled rates with correct tail handling',
  { skip: !hasDecoder && 'Set FFMPEG_PATH for AAC integration tests' }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const expected = [
    [32180, [3,10,2,14,1,8]], [32080, [3,10,2,14,0,8]], [32800, [3,10,2,14,8,0]],
    [59990, [5,10,9,14,9,9]], [60010, [1,13,0,14,0,1]], [65090, [1,13,0,5,14,0,9]],
    [130250, [2,13,10,14,2,5]], [32000, [3,10,2,14,0,0]],
    [3600000, [1,15,10,0,13,0,14,0,0]]
  ]
  const boundaries = [0,3120,5600,9360,11680,15280,20960,24560,27200,29600,34880,40552,43752,46472,48392,53032,57912]
  for (const rate of [16000,44100,48000]) {
    const device = createDevice()
    let bank, loads = 0
    device.decodeBank = bytes => {
      loads++
      const pcm = decodePcm(bytes, rate).getChannelData()
      // Exercise both the padded FFmpeg result and the floor-length browser edit list.
      bank = rate === 16000 ? pcm : pcm.subarray(0, Math.floor(57912 * rate / 16000))
      return Promise.resolve({ sampleRate: rate, getChannelData: () => bank })
    }
    const a = createAnnouncer(device)
    a.setEnabled(true); await flushPromises()
    for (const [ms, tokens] of expected) {
      a.announce(ms); t.mock.timers.tick(110); await flushPromises()
      const buffer = device.nodes.at(-1).buffer
      assert.equal(buffer.sampleRate, rate)
      const got = buffer.getChannelData()
      let offset = 0
      for (const token of tokens) {
        const start = Math.round(boundaries[token] * rate / 16000)
        const end = Math.min(bank.length, Math.round(boundaries[token+1] * rate / 16000))
        assert.deepEqual(got.subarray(offset,offset+end-start), bank.subarray(start,end))
        offset += end-start
      }
      assert.equal(offset, buffer.length)
    }
    assert.equal(loads, 1)
    assert.equal(device.nodes.length, expected.length)
    a.close()
  }
})

test('the original URL resolves once in an ordinary subpackage with the local audio credits', () => {
  const root = path.join(__dirname, '../..')
  const app = JSON.parse(fs.readFileSync(path.join(root, 'app.json'), 'utf8'))
  const { root: subroot, pages, independent } = app.subPackages.find(p => p.root === 'training-assistant')
  const route = subroot + '/pages/session/session'
  assert.equal(app.pages[0], 'pages/index/index')
  assert.ok(!app.pages.includes(route) && !independent)
  assert.deepEqual(pages, ['pages/session/session', 'pages/drill/drill'])
  assert.ok(fs.readFileSync(path.join(root, 'pages/index/index.js'), 'utf8').includes('/'+route))
  const xml = fs.readFileSync(path.join(root,route+'.wxml'), 'utf8')
  assert.match(xml, /Chen Wang[\s\S]*CC BY-SA 3\.0/)
  assert.match(xml, /creativecommons\.org\/licenses\/by-sa\/3\.0\//)
  assert.ok(fs.readFileSync(path.join(__dirname,'../audio/score-words.m4a')).includes(Buffer.from('CC BY-SA 3.0')))
})

const VOICE_WORDS = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '十', '百', '千', '分', '秒', '小']
const VOICE_FRAMES = [3120, 2480, 3760, 2320, 3600, 5680, 3600, 2640, 2400, 5280, 5672, 3200, 2720, 1920, 4640, 4880]

function voiceBounds(rate, length) {
  const bounds = new Map()
  let sourceEnd = 0
  let begin = 0
  VOICE_FRAMES.forEach((frames, i) => {
    sourceEnd += frames
    const end = Math.min(Math.round(sourceEnd * rate / 16000), length)
    bounds.set(VOICE_WORDS[i], [begin, end])
    begin = end
  })
  bounds.set('时', bounds.get('十'))
  return bounds
}

function syntheticBank(length) {
  const samples = new Float32Array(length)
  for (let i = 0; i < length; i++) samples[i] = Math.sin((i + 1) * 0.017) * 0.45
  return samples
}

function corruptNativeSource(source, bounds) {
  for (const word of ['十', '百', '千']) {
    const [begin, end] = bounds.get(word)
    source.fill(0, begin, end)
  }
  const corruptValues = [Math.fround(2.1048756365164244e+37), -1e37, 0, NaN, Infinity]
  for (const word of ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '分']) {
    const [begin, end] = bounds.get(word)
    for (let i = begin; i < end; i++) source[i] = corruptValues[i % corruptValues.length]
  }
}

function expectedPhrase(reference, bounds, ms) {
  const tokens = scoreWords(ms)
  const slices = tokens.map(word => {
    const [begin, end] = bounds.get(word)
    return reference.subarray(begin, end)
  })
  const total = slices.reduce((sum, slice) => sum + slice.length, 0)
  const out = new Float32Array(total)
  let offset = 0
  slices.forEach(slice => {
    out.set(slice, offset)
    offset += slice.length
  })
  return { tokens, slices, out }
}

function assertPcmExact(actual, expected) {
  assert.equal(actual.length, expected.length)
  let mismatches = 0
  let maxAbsErr = 0
  for (let i = 0; i < expected.length; i++) {
    const got = actual[i]
    const want = expected[i]
    if (!Number.isFinite(got) || got !== want) {
      mismatches++
      const err = Number.isFinite(got) ? Math.abs(got - want) : Infinity
      if (err > maxAbsErr) maxAbsErr = err
    }
  }
  assert.deepEqual({ mismatches, maxAbsErr }, { mismatches: 0, maxAbsErr: 0 })
}

test('AUDIO-001: cached word bank owns an independent JS ArrayBuffer shared across all syllables', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const device = createDevice()
  const source = syntheticBank(159642)
  const originalBuffer = source.buffer
  const reference = Float32Array.from(source)
  const bounds = voiceBounds(44100, source.length)
  device.decodeBank = (_bytes, resolve) => {
    resolve({ sampleRate: 44100, numberOfChannels: 1, length: source.length, getChannelData: ch => (assert.equal(ch, 0), source) })
  }
  const failures = []
  const announcer = createAnnouncer(device, err => failures.push(err))
  announcer.setEnabled(true)
  await flushPromises()
  const allWordsScoreMs = 4445767890
  const { tokens, slices, out } = expectedPhrase(reference, bounds, allWordsScoreMs)
  assert.equal(new Set(tokens).size, 17)
  announcer.announce(allWordsScoreMs)
  t.mock.timers.tick(110)
  await flushPromises()
  assert.deepEqual(failures, [])
  const buffer = device.nodes[0].buffer
  assert.equal(buffer.copyCalls.length, tokens.length)
  const cachedClips = buffer.copyCalls.map(call => call.source)
  assert.ok(cachedClips.every(clip => clip instanceof Float32Array && clip.buffer !== originalBuffer))
  const backingBuffers = new Set(cachedClips.map(clip => clip.buffer))
  assert.equal(backingBuffers.size, 1)
  const [sharedBuffer] = backingBuffers
  assert.equal(sharedBuffer.byteLength, 159642 * 4)
  tokens.forEach((word, index) => {
    const [begin, end] = bounds.get(word)
    assert.equal(cachedClips[index].byteOffset, begin * 4)
    assert.equal(cachedClips[index].length, end - begin)
    assertPcmExact(cachedClips[index], slices[index])
  })
  const shiIndex = tokens.indexOf('时')
  const tenIndex = tokens.indexOf('十')
  assert.equal(cachedClips[shiIndex].byteOffset, cachedClips[tenIndex].byteOffset)
  assert.equal(cachedClips[shiIndex].length, cachedClips[tenIndex].length)
  assertPcmExact(buffer.getChannelData(0), out)
  announcer.close()
})

test('AUDIO-001: overwriting native source PCM with zero and extreme floats does not corrupt cached or played PCM', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const device = createDevice()
  const source = syntheticBank(159642)
  const reference = Float32Array.from(source)
  const bounds = voiceBounds(44100, source.length)
  device.decodeBank = () => Promise.resolve({
    sampleRate: 44100, numberOfChannels: 1, length: source.length, getChannelData: () => source
  })
  const announcer = createAnnouncer(device)
  announcer.setEnabled(true)
  await flushPromises()
  corruptNativeSource(source, bounds)
  for (const ms of [5859, 11074, 15234, 4445767890]) {
    const { slices, out } = expectedPhrase(reference, bounds, ms)
    announcer.announce(ms)
    t.mock.timers.tick(110)
    await flushPromises()
    const buffer = device.nodes.at(-1).buffer
    buffer.copyCalls.forEach((call, index) => assertPcmExact(call.source, slices[index]))
    assertPcmExact(buffer.getChannelData(0), out)
  }
  announcer.close()
})

test('AUDIO-001: real device scores and supplemented scores preserve exact word order, frames and PCM after source reuse', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const device = createDevice()
  const source = hasDecoder
    ? decodePcm(fs.readFileSync(path.join(__dirname, '../audio/score-words.m4a')), 44100).getChannelData()
    : syntheticBank(160877)
  const reference = Float32Array.from(source)
  const bounds = voiceBounds(44100, source.length)
  device.decodeBank = () => Promise.resolve({
    sampleRate: 44100, numberOfChannels: 1, length: source.length, getChannelData: () => source
  })
  const cases = [
    [5859, ['5', '秒', '8', '6'], 44982],
    [11074, ['十', '1', '秒', '0', '7'], 51133],
    [15234, ['十', '5', '秒', '2', '3'], 60835],
    [1950, ['1', '秒', '9', '5'], 49832],
    [3660, ['3', '秒', '6', '6'], 39029],
    [5110, ['5', '秒', '1', '1'], 42114],
    [32180, ['3', '十', '2', '秒', '1', '8'], 58630]
  ]
  const announcer = createAnnouncer(device)
  announcer.setEnabled(true)
  await flushPromises()
  const beforeOutputs = []
  for (const [ms, expectedWords, expectedFrames] of cases) {
    assert.deepEqual(scoreWords(ms), expectedWords)
    announcer.announce(ms)
    t.mock.timers.tick(110)
    await flushPromises()
    const buffer = device.nodes.at(-1).buffer
    assert.equal(buffer.length, expectedFrames)
    beforeOutputs.push(Float32Array.from(buffer.getChannelData(0)))
  }
  corruptNativeSource(source, bounds)
  for (const [index, [ms, expectedWords, expectedFrames]] of cases.entries()) {
    const { out } = expectedPhrase(reference, bounds, ms)
    announcer.announce(ms)
    t.mock.timers.tick(110)
    await flushPromises()
    const buffer = device.nodes.at(-1).buffer
    assert.equal(buffer.length, expectedFrames)
    let offset = 0
    assert.equal(buffer.copyCalls.length, expectedWords.length)
    expectedWords.forEach((word, segIndex) => {
      const [begin, end] = bounds.get(word)
      assert.equal(buffer.copyCalls[segIndex].bufferOffset, offset)
      assert.equal(buffer.copyCalls[segIndex].length, end - begin)
      offset += end - begin
    })
    assert.equal(offset, expectedFrames)
    const played = buffer.getChannelData(0)
    assertPcmExact(played, out)
    assertPcmExact(played, beforeOutputs[index])
  }
  announcer.close()
})

test('AUDIO-001: production copyToChannel primary path and getChannelData().set() fallback produce identical sample-exact PCM', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const baseSamples = syntheticBank(159642)
  const reference = Float32Array.from(baseSamples)
  const bounds = voiceBounds(44100, reference.length)
  const scores = [5859, 11074, 15234, 32180]
  const outputs = {}
  for (const fallbackChannelSet of [false, true]) {
    const device = createDevice({ fallbackChannelSet })
    const source = Float32Array.from(reference)
    device.decodeBank = () => Promise.resolve({
      sampleRate: 44100, numberOfChannels: 1, length: source.length, getChannelData: () => source
    })
    const announcer = createAnnouncer(device)
    announcer.setEnabled(true)
    await flushPromises()
    corruptNativeSource(source, bounds)
    outputs[fallbackChannelSet ? 'fallback' : 'primary'] = []
    for (const ms of scores) {
      const { tokens, out } = expectedPhrase(reference, bounds, ms)
      announcer.announce(ms)
      t.mock.timers.tick(110)
      await flushPromises()
      const buffer = device.nodes.at(-1).buffer
      const spliceGetChannelCalls = buffer.getChannelCalls.length
      if (fallbackChannelSet) {
        assert.equal(buffer.copyCalls.length, 0)
        assert.equal(spliceGetChannelCalls, 1)
      } else {
        assert.equal(spliceGetChannelCalls, 0)
        assert.equal(buffer.copyCalls.length, tokens.length)
        let offset = 0
        tokens.forEach((word, i) => {
          const [begin, end] = bounds.get(word)
          assert.equal(buffer.copyCalls[i].channelNumber, 0)
          assert.equal(buffer.copyCalls[i].bufferOffset, offset)
          assert.equal(buffer.copyCalls[i].source.byteOffset, begin * 4)
          offset += end - begin
        })
        assert.ok(buffer.copyCalls.some(call => call.source.byteOffset > 0))
      }
      const played = Float32Array.from(buffer.getChannelData(0))
      assertPcmExact(played, out)
      outputs[fallbackChannelSet ? 'fallback' : 'primary'].push(played)
    }
    announcer.close()
  }
  outputs.primary.forEach((pcm, i) => assertPcmExact(pcm, outputs.fallback[i]))
})

test('AUDIO-001: 16000 Hz, 44100 Hz and 48000 Hz banks preserve scaled syllable boundaries and PCM after source overwrite', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const rawBytes = fs.readFileSync(path.join(__dirname, '../audio/score-words.m4a'))
  const specs = [
    { rate: 16000, length: 57912 },
    { rate: 44100, length: 159619 },
    { rate: 44100, length: 159642 },
    { rate: 48000, length: 173736 }
  ]
  for (const { rate, length } of specs) {
    const device = createDevice()
    let loads = 0
    const decoded = hasDecoder
      ? decodePcm(rawBytes, rate).getChannelData()
      : syntheticBank(Math.max(length, Math.ceil(57912 * rate / 16000) + 1200))
    const source = Float32Array.from(decoded.subarray(0, length))
    const reference = Float32Array.from(source)
    const bounds = voiceBounds(rate, length)
    device.decodeBank = () => {
      loads++
      return Promise.resolve({ sampleRate: rate, numberOfChannels: 1, length: source.length, getChannelData: () => source })
    }
    const announcer = createAnnouncer(device)
    announcer.setEnabled(true)
    await flushPromises()
    corruptNativeSource(source, bounds)
    for (const ms of [5859, 11074, 15234, 32180, 3600000]) {
      const { out } = expectedPhrase(reference, bounds, ms)
      announcer.announce(ms)
      t.mock.timers.tick(110)
      await flushPromises()
      const buffer = device.nodes.at(-1).buffer
      assert.equal(buffer.sampleRate, rate)
      assertPcmExact(buffer.getChannelData(0), out)
    }
    assert.equal(loads, 1)
    announcer.close()
  }
})

test('AUDIO-001: invalid PCM fails cleanly without blocking timing or recovery while slight resampling overshoot plays unclipped', async t => {
  const env = harness(t)
  const makeBad = mutator => () => {
    const arr = syntheticBank(57912)
    mutator(arr)
    return Promise.resolve({ sampleRate: 16000, numberOfChannels: 1, length: arr.length, getChannelData: () => arr })
  }
  const zeroShiBank = () => {
    const arr = syntheticBank(57912)
    const [begin, end] = voiceBounds(16000, arr.length).get('十')
    arr.fill(0, begin, end)
    return Promise.resolve({ sampleRate: 16000, numberOfChannels: 1, length: arr.length, getChannelData: () => arr })
  }
  const faults = [
    makeBad(a => { a[100] = NaN }),
    makeBad(a => { a[100] = Infinity }),
    makeBad(a => { a[100] = -Infinity }),
    () => Promise.resolve({ sampleRate: 16000, numberOfChannels: 1, length: 57912, getChannelData: () => new Int16Array(57912).fill(1000) }),
    () => Promise.resolve({ sampleRate: 16000, numberOfChannels: 1, length: 57912, getChannelData: () => new Uint8Array(57912).fill(128) }),
    makeBad(a => { a[500] = 2.1048756365164244e+37 }),
    makeBad(a => { a[500] = -100 }),
    () => Promise.resolve({ sampleRate: 16000, numberOfChannels: 1, length: 0, getChannelData: () => new Float32Array(0) }),
    () => Promise.resolve({ sampleRate: 16000, numberOfChannels: 0, length: 57912, getChannelData: () => syntheticBank(57912) }),
    () => Promise.resolve({ sampleRate: 0, numberOfChannels: 1, length: 57912, getChannelData: () => syntheticBank(57912) }),
    () => Promise.resolve({ sampleRate: 16000, numberOfChannels: 1, length: 57912, getChannelData: () => new Float32Array(57912) }),
    zeroShiBank
  ]
  env.device.decodeBank = faults[0]
  await env.start()
  await flushPromises()
  assert.equal(env.page.data.audioNote, '当前设备暂无法播放成绩语音。')
  env.press()
  assert.equal(env.page.data.audioNote, '')
  for (let i = 0; i < faults.length; i++) {
    env.device.decodeBank = faults[i]
    env.page.setData({ audioNote: '' })
    env.advance(500)
    env.press()
    env.advance(110)
    await flushPromises()
    assert.equal(env.device.nodes.length, 0)
    assert.equal(env.page.data.audioNote, '当前设备暂无法播放成绩语音。')
    assert.equal(env.device.modal, undefined)
    assert.equal(env.page._session.records.at(-1).elapsedMs, (i + 1) * 610 - 110)
  }
  const overshootSource = syntheticBank(159642)
  const bounds = voiceBounds(44100, overshootSource.length)
  const [secBegin] = bounds.get('秒')
  overshootSource[secBegin + 10] = 1.08
  overshootSource[secBegin + 11] = -1.12
  const validReference = Float32Array.from(overshootSource)
  env.device.decodeBank = () => Promise.resolve({
    sampleRate: 44100, numberOfChannels: 1, length: overshootSource.length, getChannelData: () => overshootSource
  })
  env.advance(500)
  env.press()
  env.advance(110)
  await flushPromises()
  assert.equal(env.device.nodes.length, 1)
  const recoveryMs = (faults.length + 1) * 610 - 110
  const played = env.device.nodes[0].buffer.getChannelData(0)
  assert.ok(played.includes(Math.fround(1.08)) && played.includes(Math.fround(-1.12)))
  assertPcmExact(played, expectedPhrase(validReference, bounds, recoveryMs).out)
  env.page.onAnnounceChange(tap({}, true))
  await flushPromises()
  assert.equal(env.page.data.audioNote, '')
})

test('AUDIO-001: announcer copies once per active lifecycle, handles Latest-Wins/mute/undo/hide/late decode, and closes cleanly', async t => {
  const env = harness(t)
  let decodeCount = 0
  let activeSource
  let reference
  let deferred
  const bounds = voiceBounds(44100, 159642)
  env.device.decodeBank = () => {
    decodeCount++
    if (deferred) return new Promise(resolve => { deferred = resolve })
    activeSource = syntheticBank(159642)
    reference = Float32Array.from(activeSource)
    return Promise.resolve({ sampleRate: 44100, numberOfChannels: 1, length: activeSource.length, getChannelData: () => activeSource })
  }
  await env.start()
  assert.equal(decodeCount, 1)
  const firstRef = reference
  corruptNativeSource(activeSource, bounds)
  env.press()
  env.advance(5859)
  env.press()
  env.advance(40)
  env.press()
  env.advance(110)
  await flushPromises()
  assert.equal(decodeCount, 1)
  assert.equal(env.device.nodes.length, 1)
  assertPcmExact(env.device.nodes[0].buffer.getChannelData(0), expectedPhrase(firstRef, bounds, 5899).out)
  const firstBacking = env.device.nodes[0].buffer.copyCalls[0].source.buffer
  env.advance(5065)
  env.press()
  env.advance(110)
  await flushPromises()
  assert.equal(env.device.nodes[0].stopped, true)
  assert.equal(env.device.nodes.length, 2)
  assert.equal(env.device.nodes[1].buffer.copyCalls[0].source.buffer, firstBacking)
  assertPcmExact(env.device.nodes[1].buffer.getChannelData(0), expectedPhrase(firstRef, bounds, 11074).out)
  env.page.onUndo()
  assert.equal(env.device.nodes[1].stopped, true)
  env.page.onAnnounceChange(tap({}, false))
  env.advance(100)
  env.press()
  env.advance(200)
  await flushPromises()
  assert.equal(env.device.nodes.length, 2)
  env.page.onAnnounceChange(tap({}, true))
  await flushPromises()
  assert.equal(decodeCount, 1)
  const firstContext = env.device.contexts[0]
  env.page.onHide()
  assert.equal(firstContext.closed, true)
  deferred = true
  env.page.onShow()
  await env.start()
  const staleDecode = deferred
  assert.equal(typeof staleDecode, 'function')
  assert.equal(decodeCount, 2)
  env.page.onHide()
  const staleSource = syntheticBank(159642)
  staleDecode({ sampleRate: 44100, numberOfChannels: 1, length: staleSource.length, getChannelData: () => staleSource })
  await flushPromises()
  assert.equal(env.device.nodes.length, 2)
  assert.equal(env.page.data.audioNote, '')
  deferred = false
  env.page.onShow()
  await env.start()
  await flushPromises()
  assert.equal(decodeCount, 3)
  const secondRef = reference
  corruptNativeSource(activeSource, bounds)
  env.advance(3750)
  env.press()
  env.advance(110)
  await flushPromises()
  assert.equal(env.device.nodes.length, 3)
  assert.notEqual(env.device.nodes[2].buffer.copyCalls[0].source.buffer, firstBacking)
  assert.notEqual(env.device.nodes[2].buffer.copyCalls[0].source.buffer, staleSource.buffer)
  assertPcmExact(env.device.nodes[2].buffer.getChannelData(0), expectedPhrase(secondRef, bounds, 15234).out)
  env.page.onUnload()
  assert.ok(env.device.contexts.every(ctx => ctx.closed))
  env.page._announcer.setEnabled(true)
  env.page._announcer.announce(5859)
  env.advance(300)
  await flushPromises()
  assert.equal(env.device.nodes.length, 3)
})

const sessionWxml = () => fs.readFileSync(path.join(__dirname, '../pages/session/session.wxml'), 'utf8')
const sessionWxss = () => fs.readFileSync(path.join(__dirname, '../pages/session/session.wxss'), 'utf8')

test('UI-001~004: color rules, WXML class bindings, WXSS tokens and main-app token parity stay unified', () => {
  const wxml = sessionWxml()
  const wxss = sessionWxss()
  assert.match(wxss, /\.swim-pb\s*\{[^}]*color:\s*#42576f;/i)
  assert.match(wxss, /\.swim-pb-confirmed\s*\{[^}]*color:\s*#F97316;[^}]*font-weight:\s*800;/i)
  assert.match(wxss, /\.swim-pb-confirmed::before\s*\{[^}]*background:\s*#F97316;/i)
  assert.match(wxss, /\.swim-pb-predicted\s*\{[^}]*color:\s*#087A55;[^}]*font-weight:\s*800;/i)
  assert.equal(/\.swim-pb-predicted::before/.test(wxss), false)
  assert.match(wxss, /\.swim-gap-leader\s*\{[^}]*color:\s*#C93C46;[^}]*font-weight:\s*700;/i)
  assert.match(wxss, /\.swim-gap-adjacent\s*\{[^}]*color:\s*#1769BF;[^}]*font-weight:\s*700;/i)
  assert.equal(/#0B5FE8/i.test(wxss), false)

  assert.match(wxml, /swim-pb-predicted/)
  assert.match(wxml, /item\.leaderGap !== '—' && item\.leaderGap !== '\+0\.00' \? 'swim-gap-leader' : ''/)
  assert.match(wxml, /item\.adjacentGap !== '—' && item\.adjacentGap !== '\+0\.00' \? 'swim-gap-adjacent' : ''/)
  assert.equal((wxml.match(/swim-gap-leader/g) || []).length, 2)
  assert.equal((wxml.match(/swim-gap-adjacent/g) || []).length, 2)
  assert.match(wxml, /<view class="swim-meta swim-gaps"><text>落后第一 <text[^>]*>\{\{item\.leaderGap\}\}<\/text><\/text><text>相邻差 <text[^>]*>\{\{item\.adjacentGap\}\}<\/text><\/text><\/view>/)

  assert.equal(/destination="back"|入档并返回|完成并返回/.test(wxml), false)
  assert.equal((wxml.match(/data-destination="stay"/g) || []).length, 1)
  assert.equal((wxml.match(/data-destination="next"/g) || []).length, 2)
})

test('UI-001/003: pending and failed archive statuses suppress stale local PB predictions', () => {
  const s = Session.createSession('pb-pending-failed', OWNER, { stroke: '自由泳' })
  Session.start(s, sample(0))
  const recs = [31000, 31500, 32000, 32500, 33000].map(ms => Session.arrive(s, sample(ms), Session.SOURCE.SCREEN))
  Session.finish(s, sample(33500))
  recs.forEach((r, i) => Session.bind(s, r.recordId, { id: 'sw-' + i, name: '队员' + i, teamId: TEAM }, WALL))
  Session.resultRequest(s, recs[0]); Session.markPending(s, recs[0], WALL); Session.markSaved(s, recs[0], { resultId: 'id-0', isPersonalBest: true }, WALL)
  Session.resultRequest(s, recs[1]); Session.markPending(s, recs[1], WALL); Session.markSaved(s, recs[1], { resultId: 'id-1', isPersonalBest: false }, WALL)
  Session.resultRequest(s, recs[2]); Session.markPending(s, recs[2], WALL)
  Session.resultRequest(s, recs[3]); Session.markPending(s, recs[3], WALL); Session.markFailed(s, recs[3], 'retry', WALL)
  const preds = new Map(recs.map((r, i) => [r.recordId, i !== 4 ? true : false]))
  const rows = projectTest(s, () => true, preds).results
  assert.deepEqual(rows.map(r => [r.pbText, r.pbConfirmed]), [
    ['PB 已确认', true],
    ['PB 未刷新', false],
    ['PB 待确认', false],
    ['PB 待确认', false],
    ['预计未刷新 PB', false]
  ])
  recs[4].archiveStatus = 'unsubmitted'
  preds.set(recs[4].recordId, true)
  const refreshed = projectTest(s, () => true, preds).results
  assert.deepEqual([refreshed[4].pbText, refreshed[4].pbConfirmed], ['预计刷新 PB', false])
})

test('UI-002: positive leader/adjacent gaps, first place dashes and ties project accurately in RUNNING and FINISHED', () => {
  const s = Session.createSession('gap-colors', OWNER, {})
  Session.start(s, sample(0))
  Session.arrive(s, sample(30000), Session.SOURCE.SCREEN)
  Session.arrive(s, sample(30000), Session.SOURCE.SCREEN)
  Session.arrive(s, sample(30250), Session.SOURCE.SCREEN)
  const live = projectTest(s).board
  assert.deepEqual(live.map(r => [r.rank, r.leaderGap, r.adjacentGap]), [
    [1, '—', '—'],
    [1, '—', '+0.00'],
    [3, '+0.25', '+0.25']
  ])
  Session.finish(s, sample(31000))
  const fin = projectTest(s, () => true, new Map()).results
  assert.deepEqual(fin.map(r => [r.rank, r.leaderGap, r.adjacentGap]), [
    [1, '—', '—'],
    [1, '—', '+0.00'],
    [3, '+0.25', '+0.25']
  ])
})

test('ARCHIVE-001-A/C: Scheme 2 stay archives on FINISHED, next resets cleanly with accurate toasts and zero exit calls', async t => {
  const env = harness(t, { roster: [athlete(1), athlete(2)] })
  await env.start()
  env.press(); env.advance(31500); env.press(); env.advance(200); env.press(); env.finish()
  const sessionId = env.page._session.state.id
  await env.page.onOpenRoster(tap({}))
  await env.page.onChooseAthlete(tap({ id: 'athlete-1' }))
  await env.page.onChooseAthlete(tap({ id: 'athlete-2' }))
  env.page.onCloseRoster()
  env.device.respond = ({ name, data }) => name === 'saveResult' ? {
    ok: true, result: { _id: 'res-' + data.swimmerId, swimmerId: data.swimmerId }, isPersonalBest: data.swimmerId === 'athlete-1'
  } : undefined

  await env.page.onSubmit(tap({ destination: 'stay' }))
  assert.equal(env.page.data.phase, 'FINISHED')
  assert.equal(env.page.data.archiveComplete, true)
  assert.equal(env.page.data.hasArchiveCandidates, false)
  assert.equal(env.page.data.notice, '已入档 2 条。')
  assert.deepEqual(env.page.data.results.map(r => [r.pbText, r.pbConfirmed]), [['PB 已确认', true], ['PB 未刷新', false]])
  assert.equal(env.device.backCalls, 0)
  assert.equal(env.device.redirects.length, 0)
  assert.notEqual(env.page._session.state.closed, true)

  await env.page.onSubmit(tap({ destination: 'next' }))
  assert.equal(env.page.data.phase, 'IDLE')
  assert.equal(saves(env.device).length, 2)
  assert.equal(env.device.toasts.at(-1), '已完成本组。')
  assert.equal(env.device.backCalls, 0)
  assert.equal(env.device.redirects.length, 0)
  assert.equal(env.page._store.readArchive(sessionId).state.closed, true)

  env.press(); env.advance(32000); env.press(); env.finish()
  await env.page.onOpenRoster(tap({}))
  await env.page.onChooseAthlete(tap({ id: 'athlete-1' }))
  await env.page.onSubmit(tap({ destination: 'next' }))
  assert.equal(env.page.data.phase, 'IDLE')
  assert.equal(env.device.toasts.at(-1), '已入档 1 条。')
  assert.equal(env.device.backCalls, 0)
})

test('ARCHIVE-001: partial failure keeps archiveComplete false until retried; rematch flips archiveComplete back to false', async t => {
  const env = harness(t, { roster: [athlete(1), athlete(2)] })
  await env.start()
  env.press(); env.advance(31000); env.press(); env.advance(100); env.press(); env.finish()
  await env.page.onOpenRoster(tap({}))
  await env.page.onChooseAthlete(tap({ id: 'athlete-1' }))
  env.page.onCloseRoster()
  env.device.respond = ({ name, data }) => name === 'saveResult' ? {
    ok: true, result: { _id: 'ok-' + data.swimmerId, swimmerId: data.swimmerId }, isPersonalBest: true
  } : undefined

  await env.page.onSubmit(tap({ destination: 'stay' }))
  assert.equal(env.page.data.archiveComplete, true)
  assert.equal(env.page.data.hasArchiveCandidates, false)

  await env.page.onOpenRoster(tap({}))
  await env.page.onChooseAthlete(tap({ id: 'athlete-2' }))
  env.page.onCloseRoster()
  assert.equal(env.page.data.archiveComplete, false)
  assert.equal(env.page.data.hasArchiveCandidates, true)

  env.device.respond = ({ name }) => name === 'saveResult' ? { ok: false, error: { code: 'RESULT_SAVE_RETRYABLE' } } : undefined
  await env.page.onSubmit(tap({ destination: 'stay' }))
  assert.equal(env.page.data.phase, 'FINISHED')
  assert.equal(env.page.data.archiveComplete, false)
  assert.equal(env.page.data.hasArchiveCandidates, true)
  assert.equal(env.page.data.results[1].pbText, 'PB 待确认')

  env.device.respond = ({ name, data }) => name === 'saveResult' ? {
    ok: true, result: { _id: 'ok-' + data.swimmerId, swimmerId: data.swimmerId }, isPersonalBest: false
  } : undefined
  await env.page.onSubmit(tap({ destination: 'stay' }))
  assert.equal(env.page.data.archiveComplete, true)
  assert.equal(env.page.data.results[1].pbText, 'PB 未刷新')
})

test('ARCHIVE-001: unmatched-only, mixed submitted+unmatched, and invalid 0ms edge states maintain valid dock flags', async t => {
  const env = harness(t, { roster: [athlete(1), athlete(2)] })
  await env.start()
  env.press(); env.advance(30000); env.press(); env.advance(50); env.press(); env.finish()
  assert.equal(env.page.data.hasArchiveCandidates, false)
  assert.equal(env.page.data.archiveComplete, false)
  assert.equal(env.page.data.canKeepLocal, true)

  await env.page.onOpenRoster(tap({}))
  await env.page.onChooseAthlete(tap({ id: 'athlete-1' }))
  env.page.onCloseRoster()
  env.device.respond = ({ name, data }) => name === 'saveResult' ? {
    ok: true, result: { _id: 'ok-' + data.swimmerId, swimmerId: data.swimmerId }, isPersonalBest: false
  } : undefined
  await env.page.onSubmit(tap({ destination: 'stay' }))
  assert.equal(env.page.data.archiveComplete, true)
  assert.equal(env.page.data.hasArchiveCandidates, false)
  await env.page.onSubmit(tap({ destination: 'next' }))
  assert.equal(env.page.data.phase, 'IDLE')
  assert.equal(env.device.toasts.at(-1), '已完成本组。')
  assert.equal(saves(env.device).length, 1)

  env.press(); env.advance(12000); env.press(); env.finish()
  env.page.onKeepLocal()
  assert.equal(env.page.data.phase, 'IDLE')
  assert.equal(env.device.toasts.at(-1), '已保留本机历史。')

  env.press(); env.press(); env.advance(100); env.press(); env.finish()
  const mixedId = env.page._session.state.id
  const mixedRecordIds = env.page._session.records.map(r => r.recordId)
  await env.page.onOpenRoster(tap({}))
  await env.page.onChooseAthlete(tap({ id: 'athlete-1' }))
  await env.page.onChooseAthlete(tap({ id: 'athlete-2' }))
  env.page.onCloseRoster()
  await env.page.onSubmit(tap({ destination: 'stay' }))
  assert.equal(env.page.data.archiveComplete, true)
  assert.equal(env.page.data.hasArchiveCandidates, false)
  assert.equal(env.page.data.canKeepLocal, true)
  assert.equal(saves(env.device).length, 2)
  assert.equal(saves(env.device)[1].swimmerId, 'athlete-2')
  assert.equal(saves(env.device)[1].timeSeconds, 0.1)
  assert.deepEqual(env.page._session.records.map(r => r.recordId), mixedRecordIds)
  assert.equal(env.page._session.records[0].elapsedMs, 0)
  assert.equal(env.page._session.records[0].athleteId, 'athlete-1')
  assert.equal(env.page._session.records[0].archiveStatus, 'unsubmitted')
  assert.equal(env.page._session.records[0].resultId, undefined)
  assert.equal(env.page._session.records[1].elapsedMs, 100)
  assert.equal(env.page._session.records[1].archiveStatus, 'submitted')
  assert.equal(env.page._session.records[1].resultId, 'ok-athlete-2')
  await env.page.onSubmit(tap({ destination: 'next' }))
  assert.equal(env.page.data.phase, 'IDLE')
  assert.equal(saves(env.device).length, 2)
  assert.equal(env.page._store.readArchive(mixedId).state.closed, true)
})

test('ARCHIVE-001-D: onBack after入档本组 persists closed=true without FLASH/warmAudio and prevents resurrection on reopen', async t => {
  const env = harness(t, { roster: [athlete(1)] })
  await env.start()
  env.press(); env.advance(31234); env.press(); env.finish()
  const sessionId = env.page._session.state.id
  await env.page.onOpenRoster(tap({}))
  await env.page.onChooseAthlete(tap({ id: 'athlete-1' }))
  env.device.respond = ({ name, data }) => name === 'saveResult' ? {
    ok: true, result: { _id: 'id-a1', swimmerId: data.swimmerId }, isPersonalBest: true
  } : undefined
  await env.page.onSubmit(tap({ destination: 'stay' }))
  const playersBeforeBack = env.device.players.length
  const pageDataBeforeBack = { ...env.page.data }

  env.page.onBack()
  assert.equal(env.device.backCalls, 1)
  assert.equal(env.device.redirects.length, 0)
  assert.equal(env.page._session.state.closed, true)
  assert.equal(env.page.data.phase, 'FINISHED')
  assert.equal(env.page._store.readArchive(sessionId).state.closed, true)
  assert.equal(env.device.players.length, playersBeforeBack)
  assert.equal(pageDataBeforeBack.archiveComplete, true)

  const reopened = await env.reopen()
  assert.equal(env.device.unloadingSetDataCalls.length, 0)
  assert.equal(reopened.data.phase, 'IDLE')
  reopened.onHistory()
  const archiveItem = reopened.data.archives.find(a => a.id === sessionId)
  assert.ok(archiveItem)
  assert.equal(archiveItem.protectedArchive, false)
  reopened.onRemoveHistory(tap({ id: sessionId }))
  env.device.modal.success({ confirm: true })
  assert.equal(reopened.data.archives.some(a => a.id === sessionId), false)
})

test('ARCHIVE-001-D: storage write error during _closeSessionSafely on onBack rolls back closed and blocks exit', async t => {
  const env = harness(t, { roster: [athlete(1)] })
  await env.start()
  env.press(); env.advance(31234); env.press(); env.finish()
  await env.page.onOpenRoster(tap({}))
  await env.page.onChooseAthlete(tap({ id: 'athlete-1' }))
  env.device.respond = ({ name, data }) => name === 'saveResult' ? {
    ok: true, result: { _id: 'id-a1', swimmerId: data.swimmerId }, isPersonalBest: true
  } : undefined
  await env.page.onSubmit(tap({ destination: 'stay' }))
  env.device.quotaExceeded = true
  env.page.onBack()
  assert.equal(env.device.backCalls, 0)
  assert.equal(env.page._session.state.closed, false)
  assert.match(env.page.data.storageError, /空间不足/)
  env.device.quotaExceeded = false
  env.page.onBack()
  assert.equal(env.device.backCalls, 1)
  assert.equal(env.page._session.state.closed, true)
})

test('ARCHIVE-001-B: double-tap onBack ignores reentry while leaving and prevents concurrent submit', async t => {
  const env = harness(t, { roster: [athlete(1)] })
  await env.start()
  env.press(); env.advance(31000); env.press(); env.finish()
  let resolveNav
  env.device.onNavigateBack = opts => { resolveNav = opts }
  env.page.onBack()
  assert.equal(env.page.data.leaving, true)
  assert.equal(env.device.backCalls, 1)
  env.page.onBack()
  assert.equal(env.device.backCalls, 1)
  await env.page.onSubmit(tap({ destination: 'stay' }))
  assert.equal(saves(env.device).length, 0)
  resolveNav.success()
  assert.equal(env.page._leaving, null)
})

test('ARCHIVE-001-B: navigateBack failure on multi-page stack recovers cleanly without redirectTo', async t => {
  const env = harness(t, { roster: [athlete(1)] })
  await env.start()
  env.device.failBack = true
  env.page.onBack()
  assert.equal(env.device.backCalls, 1)
  assert.equal(env.device.redirects.length, 0)
  assert.equal(env.page.data.leaving, false)
  assert.equal(env.device.toasts.at(-1), '请再按一次返回首页。')
  env.device.failBack = false
  env.page.onBack()
  assert.equal(env.device.backCalls, 2)
})

test('ARCHIVE-001-B: single-page stack navigateBack failure falls back once to shell and recovers if redirectTo fails', async t => {
  const single = harness(t, { singlePage: true })
  await single.start()
  single.device.failBack = true
  single.device.failRedirect = false
  single.page.onBack()
  assert.equal(single.device.backCalls, 1)
  assert.deepEqual(single.device.redirects, ['/pages/index/index'])
})

test('ARCHIVE-001-B: single-page redirectTo failure resets leaving lock and shows retry toast', async t => {
  const singleFailRedirect = harness(t, { singlePage: true })
  await singleFailRedirect.start()
  singleFailRedirect.device.failBack = true
  singleFailRedirect.device.failRedirect = true
  singleFailRedirect.page.onBack()
  assert.deepEqual(singleFailRedirect.device.redirects, ['/pages/index/index'])
  assert.equal(singleFailRedirect.page.data.leaving, false)
  assert.equal(singleFailRedirect.device.toasts.at(-1), '请再按一次返回首页。')
})

test('ARCHIVE-001: onUnload triggers zero setData calls even with open panels and pending snapshot timers', async t => {
  const env = harness(t, { roster: [athlete(1)] })
  await env.start()
  env.press(); env.advance(1500); env.press(); env.finish()
  await env.page.onOpenRoster(tap({}))
  env.page.onHistory()
  env.page.onUnload()
  assert.deepEqual(env.device.unloadingSetDataCalls, [])
  env.page._queueSnapshot()
  env.advance(100)
  assert.deepEqual(env.device.unloadingSetDataCalls, [])
})

test('ARCHIVE-001-B: onShow while navigateBack is still pending preserves leaving lock until navigation settles', async t => {
  const env = harness(t, { roster: [athlete(1)] })
  await env.start()
  env.press(); env.advance(31000); env.press(); env.finish()
  let resolveNav
  env.device.onNavigateBack = opts => { resolveNav = opts }
  env.page.onBack()
  assert.equal(env.page.data.leaving, true)
  env.page.onShow()
  assert.ok(env.page._leaving)
  assert.equal(env.page.data.leaving, true)
  env.page.onBack()
  assert.equal(env.device.backCalls, 1)
  resolveNav.fail({ errMsg: 'navigateBack:fail' })
  assert.equal(env.page._leaving, null)
  assert.equal(env.page.data.leaving, false)
})

test('ARCHIVE-001-D: rematching or restoring after failed navigateBack clears state.closed back to false', async t => {
  const env = harness(t, { roster: [athlete(1), athlete(2)] })
  await env.start()
  env.press(); env.advance(31000); env.press(); env.advance(100); env.press(); env.advance(100); env.press()
  env.page.onUndo()
  env.finish()
  await env.page.onOpenRoster(tap({}))
  await env.page.onChooseAthlete(tap({ id: 'athlete-1' }))
  env.page.onCloseRoster()
  env.device.respond = ({ name, data }) => name === 'saveResult' ? {
    ok: true, result: { _id: 'id-' + data.swimmerId, swimmerId: data.swimmerId }, isPersonalBest: true
  } : undefined
  await env.page.onSubmit(tap({ destination: 'stay' }))
  env.device.failBack = true
  env.page.onBack()
  assert.equal(env.page._session.state.closed, true)

  await env.page.onOpenRoster(tap({}))
  await env.page.onChooseAthlete(tap({ id: 'athlete-2' }))
  env.page.onCloseRoster()
  assert.equal(env.page._session.state.closed, false)
  assert.equal(env.page.data.archiveComplete, false)
  assert.equal(env.page.data.hasArchiveCandidates, true)

  env.device.failBack = false
  env.device.respond = ({ name, data }) => name === 'saveResult' ? {
    ok: true, result: { _id: 'id-' + data.swimmerId, swimmerId: data.swimmerId }, isPersonalBest: false
  } : undefined
  await env.page.onSubmit(tap({ destination: 'stay' }))
  assert.equal(env.page.data.archiveComplete, true)

  const record3 = env.page._session.records[2]
  assert.equal(record3.status, 'revoked')
  env.device.failBack = true
  env.page.onBack()
  assert.equal(env.page._session.state.closed, true)
  env.page.onRestoreRecord(tap({ id: record3.recordId }))
  assert.equal(record3.status, 'valid')
  assert.equal(env.page._session.state.closed, false)
})

test('UI-001/002/004 & ARCHIVE-001: history detail keeps confirmed PB and gap colors without stale prediction, and delayed announcer errors after unload emit zero setData', async t => {
  const env = harness(t, { roster: [athlete(1), athlete(2)] })
  await env.start()
  env.press(); env.advance(30120); env.press(); env.advance(180); env.press(); env.finish()
  const sessionId = env.page._session.state.id
  await env.page.onOpenRoster(tap({}))
  await env.page.onChooseAthlete(tap({ id: 'athlete-1' }))
  await env.page.onChooseAthlete(tap({ id: 'athlete-2' }))
  env.page.onCloseRoster()
  env.device.respond = ({ name, data }) => name === 'saveResult' ? {
    ok: true, result: { _id: 'hist-' + data.swimmerId, swimmerId: data.swimmerId }, isPersonalBest: data.swimmerId === 'athlete-1'
  } : undefined
  await env.page.onSubmit(tap({ destination: 'next' }))
  env.page.onHistory()
  env.page.onReadHistory(tap({ id: sessionId }))
  const rows = env.page.data.historyResult.results
  assert.deepEqual(rows.map(r => [r.pbText, r.pbConfirmed, r.leaderGap, r.adjacentGap]), [
    ['PB 已确认', true, '—', '—'],
    ['PB 未刷新', false, '+0.18', '+0.18']
  ])

  let onFail
  env.page._announcer = require('../audio/cues').createAnnouncer({
    getFileSystemManager: () => ({ readFile({ fail }) { onFail = fail } })
  }, () => {
    if (!env.page._unloading && env.page._visible && env.page._announceEnabled()) env.page.setData({ audioNote: 'err' })
  })
  env.page.onUnload()
  onFail?.({ errMsg: 'late error' })
  assert.deepEqual(env.device.unloadingSetDataCalls, [])
})

test('FIX-01: storage fault on uncompleted FINISHED group blocks explicit onBack and preserves cold readback on recovery', async t => {
  const coldRead = (env, id) => {
    const reader = openStore(mockStorage(new Map(env.device.memory)), OWNER, { mode: 'swim-test' })
    const result = { archive: reader.readArchive(id), slot: reader.session }
    reader.close()
    return result
  }

  const env = harness(t)
  await env.start()
  env.press(); env.advance(30000); env.press(); env.advance(50)
  const id = env.page._session.state.id
  env.device.quotaExceeded = true
  env.press(); env.advance(1000)
  env.finish(); env.advance(100)
  assert.equal(env.page._session.records.length, 2)
  assert.match(env.page.data.storageError, /空间不足/)

  env.page.onBack()
  assert.equal(env.page.data.phase, 'FINISHED')
  assert.equal(env.device.backCalls, 0)
  assert.equal(env.device.redirects.length, 0)
  assert.ok(env.page._session && env.page._store)
  assert.deepEqual(env.page._session.records.map(r => r.elapsedMs), [30000, 30050])
  assert.match(env.page.data.storageError, /空间不足/)

  await env.page.onCopyResults()
  assert.match(env.device.clipboard, /30\.00/)
  assert.match(env.device.clipboard, /30\.05/)
  await env.page.onShareResults()
  assert.match(env.device.shared.bytes, /30\.05/)

  env.device.quotaExceeded = false
  env.page.onRetryStorage()
  assert.equal(env.page.data.storageError, '')
  env.page.onBack()
  assert.equal(env.device.backCalls, 1)
  assert.equal(saves(env.device).length, 0)

  const recovered = coldRead(env, id)
  assert.deepEqual(recovered.slot.records.map(r => r.elapsedMs), [30000, 30050])
  assert.deepEqual(recovered.archive.records.map(r => r.elapsedMs), [30000, 30050])
  assert.notEqual(recovered.slot.state.closed, true)

  const reopened = await env.reopen()
  assert.equal(reopened.data.phase, 'FINISHED')
  assert.deepEqual(reopened._session.records.map(r => r.elapsedMs), [30000, 30050])
})

test('FIX-01: explicit onBack protects partial and silent readback-fault groups without duplicate cloud writes', async t => {
  const coldRead = (env, id) => {
    const reader = openStore(mockStorage(new Map(env.device.memory)), OWNER, { mode: 'swim-test' })
    const result = { archive: reader.readArchive(id), slot: reader.session }
    reader.close()
    return result
  }

  const env = harness(t, { roster: [athlete(1), athlete(2)] })
  await env.start()
  env.press(); env.advance(30000); env.press(); env.advance(100); env.press(); env.finish()
  const partialId = env.page._session.state.id
  await env.page.onOpenRoster(tap({}))
  await env.page.onChooseAthlete(tap({ id: 'athlete-1' }))
  await env.page.onChooseAthlete(tap({ id: 'athlete-2' }))
  env.page.onCloseRoster()
  env.device.respond = ({ name, data }) => name === 'saveResult' ? (data.swimmerId === 'athlete-1'
    ? { ok: true, result: { _id: 'pb-1', swimmerId: data.swimmerId }, isPersonalBest: true }
    : { ok: false, error: { code: 'RESULT_SAVE_RETRYABLE' } }) : undefined
  await env.page.onSubmit(tap({ destination: 'stay' }))
  const req2 = structuredClone(env.page._session.records[1].submission)

  // Inject silent storage loss when memory store already thinks revision is up-to-date
  const rawSlotKeys = [...env.device.memory.keys()].filter(k => /:[ab]$/.test(k))
  const savedRaw = rawSlotKeys.map(k => [k, env.device.memory.get(k)])
  rawSlotKeys.forEach(k => env.device.memory.delete(k))
  env.device.quotaExceeded = true
  env.page.onBack()
  assert.equal(env.device.backCalls, 0)
  assert.equal(env.page.data.phase, 'FINISHED')
  assert.equal(env.page._session.records[0].resultId, 'pb-1')
  assert.equal(env.page._session.records[0].isPersonalBest, true)
  assert.equal(env.page._session.records[1].archiveStatus, 'failed')
  assert.deepEqual(env.page._session.records[1].submission, req2)

  // Restore storage and call onBack directly without extra cloud writes
  env.device.quotaExceeded = false
  savedRaw.forEach(([k, v]) => env.device.memory.set(k, v))
  env.page.onBack()
  assert.equal(env.device.backCalls, 1)
  assert.equal(saves(env.device).length, 2)
  const partialDisk = coldRead(env, partialId)
  assert.equal(partialDisk.slot.records[0].resultId, 'pb-1')
  assert.equal(partialDisk.slot.records[0].isPersonalBest, true)
  assert.equal(partialDisk.slot.records[1].archiveStatus, 'failed')
  assert.deepEqual(partialDisk.slot.records[1].submission, req2)
  assert.notEqual(partialDisk.slot.state.closed, true)
})

test('FIX-01: completed group readback failure keeps closed false and blocks exit until recovered', async t => {
  const coldRead = (env, id) => {
    const reader = openStore(mockStorage(new Map(env.device.memory)), OWNER, { mode: 'swim-test' })
    const result = { archive: reader.readArchive(id), slot: reader.session }
    reader.close()
    return result
  }

  const env = harness(t, { roster: [athlete(1)] })
  await env.start()
  env.press(); env.advance(31000); env.press(); env.finish()
  const doneId = env.page._session.state.id
  await env.page.onOpenRoster(tap({}))
  await env.page.onChooseAthlete(tap({ id: 'athlete-1' }))
  env.page.onCloseRoster()
  env.device.respond = ({ name, data }) => name === 'saveResult'
    ? { ok: true, result: { _id: 'done-1', swimmerId: data.swimmerId }, isPersonalBest: false }
    : undefined
  await env.page.onSubmit(tap({ destination: 'stay' }))
  const origGet = env.device.getStorageSync
  let allowRead = true
  env.device.getStorageSync = function (key) {
    if (!allowRead && /:archive:/.test(key)) throw Error('readback io failure')
    return origGet.call(this, key)
  }
  allowRead = false
  env.page.onBack()
  assert.equal(env.device.backCalls, 0)
  assert.equal(env.page._session.state.closed, false)
  allowRead = true
  env.page.onBack()
  assert.equal(env.device.backCalls, 1)
  assert.equal(coldRead(env, doneId).archive.state.closed, true)
})

test('FIX-02: failed navigateBack protects active FINISHED settlement from deletion and recovers via next group', async t => {
  const env = harness(t, { roster: [athlete(1), athlete(2)] })
  await env.start()
  env.press(); env.advance(28000); env.press(); env.finish()
  const olderId = env.page._session.state.id
  env.page.onKeepLocal()

  env.press(); env.advance(29000); env.press(); env.finish()
  const pendingId = env.page._session.state.id
  await env.page.onOpenRoster(tap({}))
  await env.page.onChooseAthlete(tap({ id: 'athlete-2' }))
  env.page.onCloseRoster()
  env.device.respond = ({ name }) => name === 'saveResult' ? { ok: false, error: { code: 'RESULT_SAVE_RETRYABLE' } } : undefined
  await env.page.onSubmit(tap({ destination: 'stay' }))
  env.page.onKeepLocal()
  env.device.modal.success({ confirm: true })

  env.press(); env.advance(30000); env.press(); env.finish()
  const currentId = env.page._session.state.id
  await env.page.onOpenRoster(tap({}))
  await env.page.onChooseAthlete(tap({ id: 'athlete-1' }))
  env.page.onCloseRoster()
  env.device.respond = ({ name, data }) => name === 'saveResult'
    ? { ok: true, result: { _id: 'cur-1', swimmerId: data.swimmerId }, isPersonalBest: true }
    : undefined
  await env.page.onSubmit(tap({ destination: 'stay' }))
  const savesAfterSubmit = saves(env.device).length

  env.device.failBack = true
  env.page.onBack()
  assert.equal(env.page.data.phase, 'FINISHED')
  assert.equal(env.page.data.leaving, false)
  assert.equal(env.page._session.state.closed, true)

  env.page.onHistory()
  const currentRow = env.page.data.archives.find(r => r.id === currentId)
  const olderRow = env.page.data.archives.find(r => r.id === olderId)
  const pendingRow = env.page.data.archives.find(r => r.id === pendingId)
  assert.equal(currentRow.protectedArchive, true)
  assert.match(currentRow.deleteReason, /当前结算/)
  assert.equal(olderRow.protectedArchive, false)
  assert.equal(pendingRow.protectedArchive, true)

  // Direct event invocation must be rejected without opening modal
  env.device.modal = null
  env.page.onRemoveHistory(tap({ id: currentId }))
  assert.equal(env.device.modal, null)
  assert.ok(env.page._store.readArchive(currentId))
  assert.ok(env.page._store.session)

  // Late modal callback targeting active settlement must also be blocked
  env.device.modal = null
  env.page.onRemoveHistory(tap({ id: olderId }))
  const otherModal = env.device.modal
  env.page._session.state.id = olderId
  otherModal.success({ confirm: true })
  env.page._session.state.id = currentId
  assert.ok(env.page._store.readArchive(olderId))

  // Genuine deletion of older eligible history succeeds without clearing active store.session
  env.device.modal = null
  env.page.onRemoveHistory(tap({ id: olderId }))
  env.device.modal.success({ confirm: true })
  assert.equal(env.page._store.readArchive(olderId), null)
  assert.equal(env.page._store.session?.state.id, currentId)

  env.page.onCloseHistory()
  await env.page.onSubmit(tap({ destination: 'next' }))
  assert.equal(env.page.data.phase, 'IDLE')
  assert.equal(saves(env.device).length, savesAfterSubmit)

  // Once in IDLE, currentId regains deletion eligibility while failed/pending stays protected
  env.page.onHistory()
  const idleCurRow = env.page.data.archives.find(r => r.id === currentId)
  const idlePendingRow = env.page.data.archives.find(r => r.id === pendingId)
  assert.equal(idleCurRow.protectedArchive, false)
  assert.equal(idlePendingRow.protectedArchive, true)
  env.device.modal = null
  env.page.onRemoveHistory(tap({ id: currentId }))
  env.device.modal.success({ confirm: true })
  assert.equal(env.page._store.readArchive(currentId), null)
})

test('FIX-02: failed navigateBack recovers via second back attempt and regains IDLE deletion eligibility', async t => {
  const env = harness(t, { roster: [athlete(1)] })
  await env.start()
  env.press(); env.advance(31000); env.press(); env.finish()
  const backId = env.page._session.state.id
  await env.page.onOpenRoster(tap({}))
  await env.page.onChooseAthlete(tap({ id: 'athlete-1' }))
  env.page.onCloseRoster()
  env.device.respond = ({ name, data }) => name === 'saveResult'
    ? { ok: true, result: { _id: 'retry-back-1', swimmerId: data.swimmerId }, isPersonalBest: false }
    : undefined
  await env.page.onSubmit(tap({ destination: 'stay' }))
  env.device.failBack = true
  env.page.onBack()
  env.page.onHistory()
  assert.equal(env.page.data.archives.find(r => r.id === backId).protectedArchive, true)
  env.page.onCloseHistory()
  env.device.failBack = false
  env.page.onBack()
  assert.equal(env.device.backCalls, 2)
  assert.equal(saves(env.device).length, 1)
  const reopened = await env.reopen()
  assert.equal(reopened.data.phase, 'IDLE')
  reopened.onHistory()
  assert.equal(reopened.data.archives.find(r => r.id === backId).protectedArchive, false)
})

for (const [label, times, expectedLocalMs] of [
  ['0ms + 30000ms', [0, 30000], 0],
  ['30000ms + 3605000ms', [30000, 3605000], 3605000]
]) {
  test('FIX-03: mixed ' + label + ' completes cleanly via stay then next without corrupting local originals', async t => {
    const envStay = harness(t, { roster: [athlete(1), athlete(2)] })
    await envStay.start()
    envStay.press()
    let prev = 0
    for (const ms of times) {
      envStay.advance(ms - prev)
      envStay.press()
      prev = ms
    }
    envStay.finish()
    const idStay = envStay.page._session.state.id
    const recordIds = envStay.page._session.records.map(r => r.recordId)
    await envStay.page.onOpenRoster(tap({}))
    await envStay.page.onChooseAthlete(tap({ id: 'athlete-1' }))
    await envStay.page.onChooseAthlete(tap({ id: 'athlete-2' }))
    envStay.page.onCloseRoster()
    envStay.device.respond = ({ name, data }) => name === 'saveResult'
      ? { ok: true, result: { _id: 'mix-' + data.swimmerId, swimmerId: data.swimmerId }, isPersonalBest: true }
      : undefined
    await envStay.page.onSubmit(tap({ destination: 'stay' }))
    assert.equal(envStay.page.data.phase, 'FINISHED')
    assert.equal(envStay.page.data.archiveComplete, true)
    assert.equal(envStay.page.data.hasArchiveCandidates, false)
    assert.equal(saves(envStay.device).length, 1)
    assert.equal(saves(envStay.device)[0].timeSeconds, 30)
    const localRow = envStay.page._session.records.find(r => r.elapsedMs === expectedLocalMs)
    const legalRow = envStay.page._session.records.find(r => r.elapsedMs === 30000)
    assert.equal(localRow.archiveStatus, 'unsubmitted')
    assert.equal(localRow.resultId, undefined)
    assert.equal(localRow.isPersonalBest, undefined)
    assert.equal(legalRow.archiveStatus, 'submitted')
    assert.equal(legalRow.resultId, 'mix-' + legalRow.athleteId)
    assert.deepEqual(envStay.page._session.records.map(r => r.recordId), recordIds)
    await envStay.page.onSubmit(tap({ destination: 'next' }))
    assert.equal(envStay.page.data.phase, 'IDLE')
    assert.equal(saves(envStay.device).length, 1)
    assert.equal(envStay.page._store.readArchive(idStay).state.closed, true)
  })

  test('FIX-03: mixed ' + label + ' completes directly via next and persists local originals', async t => {
    const envDirect = harness(t, { roster: [athlete(1), athlete(2)] })
    await envDirect.start()
    envDirect.press()
    let prev = 0
    for (const ms of times) {
      envDirect.advance(ms - prev)
      envDirect.press()
      prev = ms
    }
    envDirect.finish()
    const idDirect = envDirect.page._session.state.id
    await envDirect.page.onOpenRoster(tap({}))
    await envDirect.page.onChooseAthlete(tap({ id: 'athlete-1' }))
    await envDirect.page.onChooseAthlete(tap({ id: 'athlete-2' }))
    envDirect.page.onCloseRoster()
    envDirect.device.respond = ({ name, data }) => name === 'saveResult'
      ? { ok: true, result: { _id: 'dir-' + data.swimmerId, swimmerId: data.swimmerId }, isPersonalBest: false }
      : undefined
    await envDirect.page.onSubmit(tap({ destination: 'next' }))
    assert.equal(envDirect.page.data.phase, 'IDLE')
    assert.equal(saves(envDirect.device).length, 1)
    const archived = envDirect.page._store.readArchive(idDirect)
    assert.equal(archived.state.closed, true)
    assert.deepEqual(archived.records.map(r => r.elapsedMs), times)
  })
}

test('FIX-03: mixed group onBack after stay closes cleanly and prevents resurrection on reopen', async t => {
  const envBack = harness(t, { roster: [athlete(1), athlete(2)] })
  await envBack.start()
  envBack.press(); envBack.press(); envBack.advance(30000); envBack.press(); envBack.finish()
  const backId = envBack.page._session.state.id
  await envBack.page.onOpenRoster(tap({}))
  await envBack.page.onChooseAthlete(tap({ id: 'athlete-1' }))
  await envBack.page.onChooseAthlete(tap({ id: 'athlete-2' }))
  envBack.page.onCloseRoster()
  envBack.device.respond = ({ name, data }) => name === 'saveResult'
    ? { ok: true, result: { _id: 'bk-' + data.swimmerId, swimmerId: data.swimmerId }, isPersonalBest: false }
    : undefined
  await envBack.page.onSubmit(tap({ destination: 'stay' }))
  envBack.page.onBack()
  assert.equal(envBack.device.backCalls, 1)
  assert.equal(envBack.page._store.readArchive(backId).state.closed, true)
  const reopened = await envBack.reopen()
  assert.equal(reopened.data.phase, 'IDLE')
})

test('FIX-03: contract boundaries (4ms/5ms, 3599990ms/3599995ms) archive only valid centisecond range', async t => {
  const envBounds = harness(t, { roster: [athlete(1), athlete(2), athlete(3)] })
  await envBounds.start()
  envBounds.press()
  envBounds.advance(4); envBounds.press()
  envBounds.advance(1); envBounds.press()
  envBounds.advance(3599985); envBounds.press()
  envBounds.advance(5); envBounds.press()
  envBounds.finish()
  await envBounds.page.onOpenRoster(tap({}))
  for (const id of ['athlete-1', 'athlete-2', 'athlete-3']) await envBounds.page.onChooseAthlete(tap({ id }))
  envBounds.page.onCloseRoster()
  envBounds.device.respond = ({ name, data }) => name === 'saveResult'
    ? { ok: true, result: { _id: 'bnd-' + data.swimmerId, swimmerId: data.swimmerId }, isPersonalBest: false }
    : undefined
  await envBounds.page.onSubmit(tap({ destination: 'stay' }))
  assert.deepEqual(saves(envBounds.device).map(s => s.timeSeconds), [0.01, 3599.99])
  assert.deepEqual(envBounds.page._session.records.map(r => r.archiveStatus), ['unsubmitted', 'submitted', 'submitted', 'unsubmitted'])
  assert.equal(envBounds.page.data.archiveComplete, true)
})

test('FIX-03: all-out-of-range matched records never falsely complete group', async t => {
  const envAllOut = harness(t, { roster: [athlete(1), athlete(2)] })
  await envAllOut.start()
  envAllOut.press(); envAllOut.press(); envAllOut.advance(3605000); envAllOut.press(); envAllOut.finish()
  await envAllOut.page.onOpenRoster(tap({}))
  await envAllOut.page.onChooseAthlete(tap({ id: 'athlete-1' }))
  await envAllOut.page.onChooseAthlete(tap({ id: 'athlete-2' }))
  envAllOut.page.onCloseRoster()
  await envAllOut.page.onSubmit(tap({ destination: 'next' }))
  assert.equal(saves(envAllOut.device).length, 0)
  assert.equal(envAllOut.page.data.phase, 'FINISHED')
  assert.equal(envAllOut.page.data.archiveComplete, false)
  assert.equal(envAllOut.page.data.canKeepLocal, true)
})

test('FIX-03: submitted mixed with pending, failed, unverified legal record, and rematch recomputation', async t => {
  const envGuards = harness(t, { roster: [athlete(1), athlete(2, TEAM_2), athlete(3)] })
  await envGuards.start()
  envGuards.press(); envGuards.advance(30000); envGuards.press(); envGuards.advance(100); envGuards.press(); envGuards.advance(100); envGuards.press(); envGuards.finish()
  await envGuards.page.onOpenRoster(tap({}))
  await envGuards.page.onChooseAthlete(tap({ id: 'athlete-1' }))
  envGuards.page.onCloseRoster()
  envGuards.device.respond = ({ name, data }) => name === 'saveResult'
    ? { ok: true, result: { _id: 'grd-' + data.swimmerId, swimmerId: data.swimmerId }, isPersonalBest: false }
    : undefined
  await envGuards.page.onSubmit(tap({ destination: 'stay' }))
  assert.equal(envGuards.page.data.archiveComplete, true)

  // Rematching another legal arrival flips archiveComplete back to false
  await envGuards.page.onOpenRoster(tap({}))
  await envGuards.page.onChooseAthlete(tap({ id: 'athlete-3' }))
  envGuards.page.onCloseRoster()
  assert.equal(envGuards.page.data.archiveComplete, false)
  assert.equal(envGuards.page.data.hasArchiveCandidates, true)

  // Coexistence with failed record keeps archiveComplete false
  envGuards.device.respond = ({ name }) => name === 'saveResult' ? { ok: false, error: { code: 'RESULT_SAVE_RETRYABLE' } } : undefined
  await envGuards.page.onSubmit(tap({ destination: 'stay' }))
  assert.equal(envGuards.page.data.archiveComplete, false)

  // Coexistence with pending record keeps archiveComplete false
  Session.markPending(envGuards.page._session, envGuards.page._session.records[1], Date.now())
  envGuards.page._publish()
  assert.equal(envGuards.page.data.archiveComplete, false)

  // Coexistence with valid legal record whose team permission is temporarily unverified keeps archiveComplete false
  envGuards.device.respond = ({ name, data }) => name === 'saveResult'
    ? { ok: true, result: { _id: 'grd-' + data.swimmerId, swimmerId: data.swimmerId }, isPersonalBest: false }
    : undefined
  await envGuards.page.onSubmit(tap({ destination: 'stay' }))
  assert.equal(envGuards.page.data.archiveComplete, true)
  Session.bind(envGuards.page._session, envGuards.page._session.records[2].recordId, { id: 'athlete-2', name: '运动员 2', teamId: TEAM_2 }, Date.now())
  envGuards.device.teamIds = [TEAM]
  await envGuards.page.onVerify()
  assert.equal(envGuards.page.data.results[2].name, '姓名待核验')
  assert.equal(envGuards.page.data.archiveComplete, false)
})

test('FIX-04: storage retry after cloud success clears stale cloud-unconfirmed notice while keeping receipt and PB', async t => {
  const coldRead = (env, id) => {
    const reader = openStore(mockStorage(new Map(env.device.memory)), OWNER, { mode: 'swim-test' })
    const result = { archive: reader.readArchive(id), slot: reader.session }
    reader.close()
    return result
  }

  const env = harness(t, { roster: [athlete(1), athlete(2)] })
  await env.start()
  env.press(); env.advance(30000); env.press(); env.finish()
  const id = env.page._session.state.id
  await env.page.onOpenRoster(tap({}))
  await env.page.onChooseAthlete(tap({ id: 'athlete-1' }))
  env.page.onCloseRoster()
  const expectedRequestId = env.page._session.records[0].requestId
  env.device.respond = ({ name, data }) => {
    if (name !== 'saveResult') return
    env.device.quotaExceeded = true
    return { ok: true, result: { _id: 'real-receipt-04', swimmerId: data.swimmerId }, isPersonalBest: true }
  }
  await env.page.onSubmit(tap({ destination: 'next' }))
  assert.equal(env.page.data.phase, 'FINISHED')
  assert.match(env.page.data.storageError, /空间不足/)
  assert.match(env.page.data.notice, /云端已确认/)
  assert.doesNotMatch(env.page.data.notice, /未确认/)

  env.device.quotaExceeded = false
  env.page.onRetryStorage()
  assert.equal(env.page.data.storageError, '')
  assert.equal(env.page.data.notice, '已入档 1 条。')
  assert.doesNotMatch(env.page.data.notice, /未确认/)
  assert.equal(saves(env.device).length, 1)
  const disk = coldRead(env, id)
  assert.equal(disk.archive.records[0].archiveStatus, 'submitted')
  assert.equal(disk.archive.records[0].resultId, 'real-receipt-04')
  assert.equal(disk.archive.records[0].isPersonalBest, true)
  assert.equal(disk.archive.records[0].requestId, expectedRequestId)
})

test('FIX-04: storage retry preserves genuine failed/pending unconfirmed notice and non-archive notices', async t => {
  const envMixed = harness(t, { roster: [athlete(1), athlete(2)] })
  await envMixed.start()
  envMixed.press(); envMixed.advance(30000); envMixed.press(); envMixed.advance(100); envMixed.press(); envMixed.finish()
  await envMixed.page.onOpenRoster(tap({}))
  await envMixed.page.onChooseAthlete(tap({ id: 'athlete-1' }))
  await envMixed.page.onChooseAthlete(tap({ id: 'athlete-2' }))
  envMixed.page.onCloseRoster()
  envMixed.device.respond = ({ name, data }) => {
    if (name !== 'saveResult') return
    if (data.swimmerId === 'athlete-1') {
      return { ok: true, result: { _id: 'mix-receipt-1', swimmerId: data.swimmerId }, isPersonalBest: false }
    }
    envMixed.device.quotaExceeded = true
    return { ok: false, error: { code: 'RESULT_SAVE_RETRYABLE' } }
  }
  await envMixed.page.onSubmit(tap({ destination: 'stay' }))
  assert.match(envMixed.page.data.storageError, /空间不足/)
  envMixed.device.quotaExceeded = false
  envMixed.page.onRetryStorage()
  assert.equal(envMixed.page.data.storageError, '')
  assert.match(envMixed.page.data.notice, /已入档 1 条。/)
  assert.match(envMixed.page.data.notice, /未确认的成绩已留在本组，可重试。/)

  // Non-archive notice (e.g. cold resume) is not cleared by storage retry
  envMixed.page._archiveNotice = false
  envMixed.page._notice = '上组计时已中断，已保留最后一次可确认的样本。'
  envMixed.page.onRetryStorage()
  assert.equal(envMixed.page.data.notice, '上组计时已中断，已保留最后一次可确认的样本。')
})

test('FIX-05: team picker WXSS rule enforces min-width 0 and overflow-wrap anywhere without altering WXML', () => {
  const wxss = fs.readFileSync(path.join(__dirname, '../pages/session/session.wxss'), 'utf8')
  const wxml = fs.readFileSync(path.join(__dirname, '../pages/session/session.wxml'), 'utf8')
  assert.match(wxml, /<view class="swim-field">分队 <text>\{\{teamOptions\[rosterTeamIndex\]\}\} ›<\/text><\/view>/)
  assert.match(wxss, /\.swim-field\s*>\s*text\s*\{[^}]*min-width:\s*0;[^}]*overflow-wrap:\s*anywhere;/s)
})

function settlementSlots(device) {
  return [...device.memory].filter(([key]) => /:[ab]$/.test(key))
    .map(([key, raw]) => [key, JSON.parse(raw)])
    .sort((a, b) => b[1].sequence - a[1].sequence)
}

function settlementColdRead(device, id) {
  const reader = openStore(mockStorage(new Map(device.memory)), OWNER, { mode: 'swim-test' })
  try {
    return { review: reader.review, slot: reader.session, archive: reader.readArchive(id) }
  } finally {
    reader.close()
  }
}

function settlementStorageTrace(device) {
  const writes = []
  const removals = []
  const set = device.setStorageSync
  const remove = device.removeStorageSync
  device.setStorageSync = function (key, value) {
    writes.push(/:[ab]$/.test(key) ? 'slot' : key.includes(':archive:') ? 'archive' : key)
    return set.call(this, key, value)
  }
  device.removeStorageSync = function (key) {
    removals.push(key)
    return remove.call(this, key)
  }
  return { writes, removals }
}

async function settlementForReadback(t, options) {
  const env = harness(t, options)
  await env.start()
  env.press(); env.advance(30000); env.press(); env.advance(50); env.press(); env.finish()
  return env
}

async function bindReadbackResults(env) {
  await env.page.onOpenRoster(tap({}))
  await env.page.onChooseAthlete(tap({ id: 'athlete-1' }))
  await env.page.onChooseAthlete(tap({ id: 'athlete-2' }))
  env.page.onCloseRoster()
}

for (const [identity, owner] of [
  ['account', { account: 'coach-B', scope: OWNER.scope }],
  ['club', { account: OWNER.account, scope: 'club-B' }],
  ['unverified', { account: '', scope: '' }]
]) {
  for (const boundary of ['initial', 'rewrite']) {
    test('R4 FIX-01A foreign ' + identity + ' at the ' + boundary + ' write boundary', async t => {
      const env = harness(t)
      await env.start()
      env.press(); env.advance(30000); env.press(); env.advance(50); env.press()
      if (boundary === 'initial') env.device.quotaExceeded = true
      env.finish()
      env.device.quotaExceeded = false

      const [[, latest], [alternate]] = settlementSlots(env.device)
      const protectedSession = Session.createSession('protected-foreign-result', owner, {})
      assert.ok(Session.start(protectedSession, sample(0)))
      assert.ok(Session.arrive(protectedSession, sample(36000), Session.SOURCE.SCREEN))
      assert.ok(Session.finish(protectedSession, sample(37000)))
      const raw = JSON.stringify({
        sequence: latest.sequence + 11, state: protectedSession.state, blockCount: 0, tail: protectedSession.records
      })
      env.device.memory.set(alternate, raw)
      const { state, records } = env.page._session
      assert.equal(settlementColdRead(env.device, state.id).review, true)
      const revision = state.revision
      const original = structuredClone(records)
      const trace = settlementStorageTrace(env.device)

      env.page.onBack()

      const persisted = JSON.parse(env.device.memory.get(alternate))
      t.diagnostic(JSON.stringify({
        ...trace, revision, afterRevision: state.revision, back: env.device.backCalls, redirects: env.device.redirects.length,
        originalOwner: owner, owner: persisted.state.owner, elapsedMs: persisted.tail.map(row => row.elapsedMs),
        localElapsedMs: records.map(row => row.elapsedMs), saveResult: saves(env.device).length
      }))
      assert.equal(env.device.memory.get(alternate), raw)
      assert.deepEqual(trace, { writes: [], removals: [] })
      assert.equal(state.revision, revision)
      assert.equal(env.device.backCalls, 0)
      assert.equal(env.device.redirects.length, 0)
      assert.equal(env.page.data.phase, 'FINISHED')
      assert.match(env.page.data.storageError, /尚未确认保存/)
      assert.deepEqual(records, original)
      assert.deepEqual(records.map(row => row.elapsedMs), [30000, 30050])
      assert.equal(saves(env.device).length, 0)
    })
  }
}

test('R4 FIX-01A retry and closing keep a foreign fallback snapshot intact', async t => {
  const env = await settlementForReadback(t)
  const [[, latest], [alternate]] = settlementSlots(env.device)
  const foreign = structuredClone(latest)
  foreign.state.owner = { account: 'coach-B', scope: 'club-B' }
  const raw = JSON.stringify(foreign)
  env.device.memory.set(alternate, raw)
  const { state, records } = env.page._session
  const revision = state.revision
  const trace = settlementStorageTrace(env.device)

  env.page.onRetryStorage()
  env.page.onKeepLocal()

  t.diagnostic(JSON.stringify({ ...trace, revision, afterRevision: state.revision, back: env.device.backCalls,
    phase: env.page.data.phase, closed: state.closed, saveResult: saves(env.device).length }))
  assert.equal(env.device.memory.get(alternate), raw)
  assert.deepEqual(trace, { writes: [], removals: [] })
  assert.equal(state.revision, revision)
  assert.notEqual(state.closed, true)
  assert.equal(env.page.data.phase, 'FINISHED')
  assert.deepEqual(records.map(row => row.elapsedMs), [30000, 30050])
  assert.equal(saves(env.device).length, 0)
})

for (const unreadable of ['latest slot', 'fallback slot', 'archive']) {
  test('R4 FIX-01A isolated ' + unreadable + ' read failure blocks writes and return until recovery', async t => {
    const env = await settlementForReadback(t)
    const { state, records } = env.page._session
    const revision = state.revision
    const entries = [...env.device.memory]
    const [[latest], [alternate]] = settlementSlots(env.device)
    const key = unreadable === 'latest slot' ? latest : unreadable === 'fallback slot' ? alternate :
      entries.find(([key]) => key.includes(':archive:'))[0]
    const get = env.device.getStorageSync
    let failures = 0
    env.device.getStorageSync = function (requested) {
      if (requested === key && failures === 0) {
        failures++
        throw Error('isolated storage read failure')
      }
      return get.call(this, requested)
    }
    const trace = settlementStorageTrace(env.device)
    env.page.onBack()

    t.diagnostic(JSON.stringify({ ...trace, failures, revision, afterRevision: state.revision,
      back: env.device.backCalls, redirects: env.device.redirects.length, changed: !entries.every(([k, raw]) => env.device.memory.get(k) === raw) }))
    assert.equal(failures, 1)
    assert.deepEqual(trace, { writes: [], removals: [] })
    assert.equal(state.revision, revision)
    assert.equal(env.device.backCalls, 0)
    assert.equal(env.device.redirects.length, 0)
    assert.deepEqual([...env.device.memory], entries)
    assert.equal(env.page.data.phase, 'FINISHED')
    assert.match(env.page.data.storageError, /尚未确认保存/)

    env.page.onBack()
    assert.equal(env.device.backCalls, 1)
    assert.equal(env.page.data.storageError, '')
    assert.deepEqual(settlementColdRead(env.device, state.id).archive.records, records)
    assert.equal(saves(env.device).length, 0)
  })
}

for (const loss of ['latest slot', 'all slots', 'archive']) {
  test('R4 FIX-01A confirms safe recovery after same-owner ' + loss + ' loss', async t => {
    const env = await settlementForReadback(t)
    const { state, records } = env.page._session
    const revision = state.revision
    const slots = settlementSlots(env.device)
    if (loss === 'archive') {
      env.device.memory.delete([...env.device.memory.keys()].find(key => key.includes(':archive:')))
    } else {
      const lostSlots = loss === 'all slots' ? slots : slots.slice(0, 1)
      lostSlots.forEach(([key]) => env.device.memory.delete(key))
    }

    const trace = settlementStorageTrace(env.device)
    env.page.onRetryStorage()
    const cold = settlementColdRead(env.device, state.id)
    env.page.onBack()
    t.diagnostic(JSON.stringify({ ...trace, revision, afterRevision: state.revision, back: env.device.backCalls,
      storageError: env.page.data.storageError, coldElapsedMs: cold.archive?.records.map(row => row.elapsedMs) }))
    assert.equal(env.page.data.storageError, '')
    assert.deepEqual(cold.slot, cold.archive)
    assert.deepEqual(cold.slot?.records, records)
    assert.deepEqual(cold.slot?.records.map(row => row.elapsedMs), [30000, 30050])
    assert.ok(trace.writes.length > 0 && trace.writes.length <= 2)
    assert.deepEqual(trace.removals, [])
    assert.ok(state.revision <= revision + 1)
    assert.equal(env.device.backCalls, 1)
    assert.equal(saves(env.device).length, 0)
  })
}

for (const { label, target, change, valid = true } of [
  { label: 'newer latest slot', target: 'slot', change: doc => { doc.state.revision++ } },
  { label: 'newer fallback slot', target: 'fallback', change: (doc, latest) => {
    Object.assign(doc, structuredClone(latest), { sequence: doc.sequence })
    doc.state.revision++
  } },
  { label: 'newer archive', target: 'archive', change: doc => { doc.state.revision++ } },
  { label: 'same-revision state value', target: 'slot', change: doc => { doc.state.config.announce = false } },
  { label: 'same-revision elapsedMs', target: 'slot', change: doc => { doc.tail[0].elapsedMs++ } },
  { label: 'same-revision record removal', target: 'slot', change: doc => { doc.tail.pop() } },
  { label: 'same-revision athleteId', target: 'slot', change: doc => {
    doc.tail[0].athleteId = 'athlete-3'
    doc.tail[0].submission.swimmerId = 'athlete-3'
  } },
  { label: 'same-revision amendment order', target: 'slot', change: doc => { doc.tail[0].amendments.reverse() } },
  { label: 'same-revision requestId', target: 'slot', change: doc => { doc.tail[0].requestId += '-changed' }, valid: false },
  { label: 'same-revision submission payload', target: 'archive', change: doc => { doc.tail[1].submission.remark = 'changed' }, valid: false },
  { label: 'same-revision resultId', target: 'slot', change: doc => { doc.tail[0].resultId = 'unexpected-result' } },
  { label: 'same-revision PB', target: 'archive', change: doc => { doc.tail[0].isPersonalBest = false } }
]) {
  test('R4 readback preserves ' + label + ' evidence and keeps settlement open', async t => {
    const env = await settlementForReadback(t, { roster: [athlete(1), athlete(2)] })
    await bindReadbackResults(env)
    env.device.respond = ({ name, data }) => name !== 'saveResult' ? undefined : data.swimmerId === 'athlete-1'
      ? { ok: true, result: { _id: 'original-receipt', swimmerId: data.swimmerId }, isPersonalBest: true }
      : { ok: false, error: { code: 'RESULT_SAVE_RETRYABLE' } }
    await env.page.onSubmit(tap({ destination: 'stay' }))
    const { state, records } = env.page._session
    const original = structuredClone(records)
    const revision = state.revision
    const [[latestKey, latest], [alternateKey]] = settlementSlots(env.device)
    const key = target === 'slot' ? latestKey : target === 'fallback' ? alternateKey :
      [...env.device.memory.keys()].find(key => key.includes(':archive:'))
    const changed = JSON.parse(env.device.memory.get(key))
    change(changed, latest)
    assert.ok(Session.validState(changed.state))
    assert.equal(Session.validRecords(changed.tail, changed.state), valid)
    const raw = JSON.stringify(changed)
    env.device.memory.set(key, raw)
    const entries = [...env.device.memory]
    const trace = settlementStorageTrace(env.device)

    env.page.onBack()

    t.diagnostic(JSON.stringify({ ...trace, revision, afterRevision: state.revision, back: env.device.backCalls,
      redirects: env.device.redirects.length, saveResult: saves(env.device).length,
      preserved: entries.every(([k, value]) => env.device.memory.get(k) === value) }))
    assert.deepEqual(trace, { writes: [], removals: [] })
    assert.equal(state.revision, revision)
    assert.equal(env.device.backCalls, 0)
    assert.equal(env.device.redirects.length, 0)
    assert.deepEqual([...env.device.memory], entries)
    assert.equal(env.page.data.phase, 'FINISHED')
    assert.deepEqual(records, original)
    assert.equal(saves(env.device).length, 2)
  })
}

function reverseReadbackKeys(value) {
  if (Array.isArray(value)) return value.map(reverseReadbackKeys)
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(Object.entries(value).reverse().map(([key, nested]) => [key, reverseReadbackKeys(nested)]))
}

test('R4 FIX-01B reordered state, record and request keys need no capacity or revision to return', async t => {
  const env = await settlementForReadback(t, { roster: [athlete(1), athlete(2)] })
  await bindReadbackResults(env)
  env.device.respond = ({ name, data }) => name !== 'saveResult' ? undefined : data.swimmerId === 'athlete-1'
    ? { ok: true, result: { _id: 'reordered-pb', swimmerId: data.swimmerId }, isPersonalBest: true }
    : { ok: false, error: { code: 'RESULT_SAVE_RETRYABLE' } }
  await env.page.onSubmit(tap({ destination: 'stay' }))
  const { state, records } = env.page._session
  const revision = state.revision
  const [[latest]] = settlementSlots(env.device)
  const archive = [...env.device.memory.keys()].find(key => key.includes(':archive:'))
  for (const key of [latest, archive]) {
    const doc = JSON.parse(env.device.memory.get(key))
    const reordered = reverseReadbackKeys(doc)
    assert.deepEqual(reordered, doc)
    assert.notEqual(JSON.stringify(reordered), JSON.stringify(doc))
    env.device.memory.set(key, JSON.stringify(reordered))
  }
  const before = [...env.device.memory]
  const cold = settlementColdRead(env.device, state.id)
  assert.equal(cold.review, false)
  assert.deepEqual(cold.slot, { state, records })
  assert.deepEqual(cold.archive, { state, records })
  const trace = settlementStorageTrace(env.device)
  env.device.quotaExceeded = true

  env.page.onBack()

  t.diagnostic(JSON.stringify({ ...trace, revision, afterRevision: state.revision, back: env.device.backCalls,
    redirects: env.device.redirects.length, storageError: env.page.data.storageError, saveResult: saves(env.device).length }))
  assert.deepEqual(trace, { writes: [], removals: [] })
  assert.deepEqual([...env.device.memory], before)
  assert.equal(state.revision, revision)
  assert.equal(env.device.backCalls, 1)
  assert.equal(env.device.redirects.length, 0)
  assert.equal(env.page.data.storageError, '')
  assert.equal(saves(env.device).length, 2)
})


test('R4 FIX-01B a closed reordered snapshot stays closed on a fresh page', async t => {
  const env = await settlementForReadback(t, { roster: [athlete(1), athlete(2)] })
  await bindReadbackResults(env)
  await env.page.onSubmit(tap({ destination: 'stay' }))
  env.device.failBack = true
  env.page.onBack()
  assert.equal(env.device.backCalls, 1)
  assert.equal(env.page.data.phase, 'FINISHED')
  const id = env.page._session.state.id
  const cold = settlementColdRead(env.device, id)
  assert.equal(cold.archive.state.closed, true)
  const [[key, saved]] = settlementSlots(env.device)
  const reordered = JSON.stringify(reverseReadbackKeys(saved))
  assert.notEqual(reordered, JSON.stringify(saved))
  env.device.memory.set(key, reordered)
  const archiveKey = [...env.device.memory.keys()].find(key => key.includes(':archive:'))
  const archive = env.device.memory.get(archiveKey)
  const trace = settlementStorageTrace(env.device)
  env.device.quotaExceeded = true

  const reopened = await env.reopen()

  t.diagnostic(JSON.stringify({ ...trace, phase: reopened.data.phase, storageError: reopened.data.storageError,
    preserved: env.device.memory.get(archiveKey) === archive && env.device.memory.get(key) === reordered,
    saveResult: saves(env.device).length }))
  assert.equal(reopened.data.phase, 'IDLE')
  assert.equal(reopened.data.storageError, '')
  assert.deepEqual(trace, { writes: [], removals: [] })
  assert.equal(env.device.memory.get(archiveKey), archive)
  assert.equal(env.device.memory.get(key), reordered)

  env.device.quotaExceeded = false
  env.press()
  assert.equal(reopened.data.phase, 'RUNNING')
  assert.notEqual(reopened._session.state.id, id)
  assert.equal(env.device.memory.get(archiveKey), archive)
  assert.equal(saves(env.device).length, 2)
})

for (const recovery of ['explicit retry', 'hide and show', 'failed navigation', 'hide and show with pending', 'hide and show with failed']) {
  test('R4 FIX-04A archive notice after ' + recovery, async t => {
    const env = harness(t, { roster: [athlete(1), athlete(2)] })
    const outstanding = recovery.endsWith('pending') ? 'pending' : recovery.endsWith('failed') ? 'failed' : ''
    await env.start()
    env.press(); env.advance(30000); env.press()
    if (outstanding) { env.advance(50); env.press() }
    env.finish()
    await bindReadbackResults(env)
    const { state, records } = env.page._session
    const requestId = records[0].requestId
    const set = env.device.setStorageSync
    if (outstanding === 'pending') {
      env.device.setStorageSync = function (key, value) {
        if (records[1].archiveStatus === 'pending') this.quotaExceeded = true
        return set.call(this, key, value)
      }
    }
    env.device.respond = ({ name, data }) => {
      if (name !== 'saveResult') return
      if (!outstanding || data.swimmerId === 'athlete-2') env.device.quotaExceeded = true
      return data.swimmerId === 'athlete-1'
        ? { ok: true, result: { _id: 'original-notice-receipt', swimmerId: data.swimmerId }, isPersonalBest: true }
        : { ok: false, error: { code: 'RESULT_SAVE_RETRYABLE' } }
    }
    await env.page.onSubmit(tap({ destination: 'stay' }))
    const before = env.page.data.notice
    const saveCount = saves(env.device).length
    assert.match(before, /云端已确认入档 1 条，本机保存尚未成功/)
    assert.match(env.page.data.storageError, /空间不足/)
    if (outstanding) assert.equal(records[1].archiveStatus, outstanding)

    env.device.setStorageSync = set
    env.device.quotaExceeded = false
    const trace = settlementStorageTrace(env.device)
    if (recovery === 'explicit retry') {
      env.page.onRetryStorage()
    } else if (recovery === 'failed navigation') {
      env.device.failBack = true
      env.page.onBack()
    } else {
      env.page.onHide()
      env.page.onShow()
      await env.page.onVerify()
    }

    const cold = settlementColdRead(env.device, state.id)
    const receipt = cold.archive?.records[0]
    const after = env.page.data.notice
    t.diagnostic(JSON.stringify({ ...trace, before, after, storageError: env.page.data.storageError, back: env.device.backCalls,
      redirects: env.device.redirects.length, status: receipt?.archiveStatus, requestId: receipt?.requestId,
      resultId: receipt?.resultId, isPersonalBest: receipt?.isPersonalBest, extraSaveResult: saves(env.device).length - saveCount }))
    assert.equal(env.device.backCalls, recovery === 'failed navigation' ? 1 : 0)
    assert.equal(env.device.redirects.length, 0)
    assert.equal(env.page.data.phase, 'FINISHED')
    assert.equal(env.page.data.canKeepLocal, true)
    assert.equal(env.page.data.storageError, '')
    assert.equal(receipt?.archiveStatus, 'submitted')
    assert.equal(receipt.requestId, requestId)
    assert.equal(receipt.resultId, 'original-notice-receipt')
    assert.equal(receipt.isPersonalBest, true)
    assert.deepEqual(cold.slot, cold.archive)
    assert.equal(saves(env.device).length, saveCount)
    assert.equal(after, outstanding ? '已入档 1 条。1 条未确认的成绩已留在本组，可重试。' : '已入档 1 条。')
    if (outstanding) {
      assert.deepEqual(cold.archive.records[1], records[1])
      assert.equal(env.page.data.archiveComplete, false)
    }
  })
}

test('R4 FIX-01A allows same-owner slot rotation while preserving the closed group archive', async t => {
  const env = harness(t)
  await env.start()
  env.press(); env.advance(27000); env.press(); env.finish()
  const oldId = env.page._session.state.id
  env.page.onKeepLocal()
  assert.equal(env.page.data.phase, 'IDLE')
  const oldArchive = settlementColdRead(env.device, oldId).archive
  assert.equal(oldArchive.state.closed, true)

  env.press(); env.advance(30000); env.press()
  env.device.quotaExceeded = true
  env.finish()
  env.device.quotaExceeded = false
  const { state, records } = env.page._session
  assert.notEqual(state.id, oldId)
  assert.ok(settlementSlots(env.device).some(([, doc]) => doc.state.id === oldId))
  const trace = settlementStorageTrace(env.device)
  env.page.onBack()

  t.diagnostic(JSON.stringify({ ...trace, back: env.device.backCalls, oldElapsedMs: oldArchive.records[0].elapsedMs,
    newElapsedMs: records[0].elapsedMs, redirects: env.device.redirects.length, saveResult: saves(env.device).length }))
  assert.deepEqual(trace, { writes: ['slot', 'archive'], removals: [] })
  assert.equal(env.device.backCalls, 1)
  assert.equal(env.device.redirects.length, 0)
  const current = settlementColdRead(env.device, state.id)
  assert.deepEqual(current.slot, { state, records })
  assert.deepEqual(current.archive, current.slot)
  assert.deepEqual(settlementColdRead(env.device, oldId).archive, oldArchive)
  assert.equal(saves(env.device).length, 0)
})


test('R4 FIX-01A unsaved newer group recovers without displacing the prior group archive', async t => {
  const env = harness(t)
  await env.start()
  env.press(); env.advance(27000); env.press(); env.finish()
  const priorId = env.page._session.state.id
  env.page.onKeepLocal()
  assert.equal(env.page.data.phase, 'IDLE')
  const prior = settlementColdRead(env.device, priorId).archive
  assert.equal(prior.state.closed, true)

  env.device.quotaExceeded = true
  env.press(); env.advance(30000); env.press(); env.finish()
  const { state, records } = env.page._session
  assert.notEqual(state.id, priorId)
  assert.ok(settlementSlots(env.device).every(([, doc]) => doc.state.id === priorId))
  assert.match(env.page.data.storageError, /空间不足/)

  env.device.quotaExceeded = false
  const trace = settlementStorageTrace(env.device)
  env.page.onBack()

  const restored = settlementColdRead(env.device, state.id)
  t.diagnostic(JSON.stringify({ ...trace, back: env.device.backCalls, redirects: env.device.redirects.length,
    originalElapsedMs: prior.records[0].elapsedMs, recoveredElapsedMs: restored.slot?.records[0].elapsedMs,
    saveResult: saves(env.device).length }))
  assert.deepEqual(trace, { writes: ['slot', 'archive'], removals: [] })
  assert.equal(env.page.data.storageError, '')
  assert.equal(env.device.backCalls, 1)
  assert.equal(env.device.redirects.length, 0)
  assert.deepEqual(restored.slot, { state, records })
  assert.deepEqual(restored.archive, restored.slot)
  assert.deepEqual(settlementColdRead(env.device, priorId).archive, prior)
  assert.equal(saves(env.device).length, 0)
})

test('R4 FIX-01A foreign ownership found during initial archive write blocks any forced rewrite', async t => {
  const env = harness(t)
  await env.start()
  env.press(); env.advance(30000); env.press(); env.advance(50); env.press()
  env.device.quotaExceeded = true
  env.finish()
  env.device.quotaExceeded = false
  const [[latestKey, latest]] = settlementSlots(env.device)
  const { state, records } = env.page._session
  const revision = state.revision
  const foreign = Session.createSession('readback-foreign-after-write', { account: 'coach-B', scope: 'club-B' }, {})
  assert.ok(Session.start(foreign, sample(0)))
  assert.ok(Session.arrive(foreign, sample(36000), Session.SOURCE.SCREEN))
  assert.ok(Session.finish(foreign, sample(37000)))
  const raw = JSON.stringify({ sequence: latest.sequence + 11, state: foreign.state, blockCount: 0, tail: foreign.records })
  const trace = settlementStorageTrace(env.device)
  const set = env.device.setStorageSync
  let injected = false
  env.device.setStorageSync = function (key, value) {
    const result = set.call(this, key, value)
    if (!injected && key.includes(':archive:')) {
      this.memory.set(latestKey, raw)
      injected = true
    }
    return result
  }

  env.page.onBack()

  const current = JSON.parse(env.device.memory.get(latestKey))
  t.diagnostic(JSON.stringify({ ...trace, revision, afterRevision: state.revision, back: env.device.backCalls,
    redirects: env.device.redirects.length, preserved: env.device.memory.get(latestKey) === raw,
    owner: current.state.owner, elapsedMs: current.tail.map(row => row.elapsedMs), saveResult: saves(env.device).length }))
  assert.deepEqual(trace, { writes: ['slot', 'archive'], removals: [] })
  assert.equal(env.device.memory.get(latestKey), raw)
  assert.equal(state.revision, revision)
  assert.equal(env.device.backCalls, 0)
  assert.equal(env.device.redirects.length, 0)
  assert.match(env.page.data.storageError, /尚未确认保存/)
  assert.equal(env.page.data.phase, 'FINISHED')
  assert.deepEqual(records.map(row => row.elapsedMs), [30000, 30050])
  assert.equal(saves(env.device).length, 0)
})


test('R4 FIX-01A completed next group protects foreign data before its first write', async t => {
  const env = await settlementForReadback(t, { roster: [athlete(1), athlete(2)] })
  await bindReadbackResults(env)
  env.device.respond = ({ name, data }) => {
    if (name !== 'saveResult') return
    if (data.swimmerId === 'athlete-2') env.device.quotaExceeded = true
    return { ok: true, result: { _id: 'next-' + data.swimmerId, swimmerId: data.swimmerId }, isPersonalBest: true }
  }
  await env.page.onSubmit(tap({ destination: 'stay' }))
  assert.match(env.page.data.storageError, /空间不足/)
  assert.equal(env.page.data.archiveComplete, true)
  env.device.quotaExceeded = false
  const { state, records } = env.page._session
  const originalRecords = structuredClone(records)
  const revision = state.revision
  const [[, latest], [alternateKey]] = settlementSlots(env.device)
  const normalFallback = env.device.memory.get(alternateKey)
  const foreign = Session.createSession('protected-during-next', { account: 'coach-B', scope: 'club-B' }, {})
  assert.ok(Session.start(foreign, sample(0)))
  assert.ok(Session.arrive(foreign, sample(36000), Session.SOURCE.SCREEN))
  assert.ok(Session.finish(foreign, sample(37000)))
  const raw = JSON.stringify({ sequence: latest.sequence + 11, state: foreign.state, blockCount: 0, tail: foreign.records })
  env.device.memory.set(alternateKey, raw)
  assert.equal(settlementColdRead(env.device, state.id).review, true)
  const trace = settlementStorageTrace(env.device)

  await env.page.onSubmit(tap({ destination: 'next' }))

  const stored = JSON.parse(env.device.memory.get(alternateKey))
  t.diagnostic(JSON.stringify({ ...trace, revision, afterRevision: state.revision, phase: env.page.data.phase,
    owner: stored.state.owner, elapsedMs: stored.tail.map(row => row.elapsedMs), back: env.device.backCalls,
    redirects: env.device.redirects.length, saveResult: saves(env.device).length }))
  assert.equal(env.device.memory.get(alternateKey), raw)
  assert.deepEqual(trace, { writes: [], removals: [] })
  assert.equal(state.revision, revision)
  assert.equal(env.page.data.phase, 'FINISHED')
  assert.match(env.page.data.storageError, /尚未确认保存/)
  assert.deepEqual(records, originalRecords)
  assert.equal(saves(env.device).length, 2)

  env.device.memory.set(alternateKey, normalFallback)
  await env.page.onSubmit(tap({ destination: 'next' }))
  assert.equal(env.page.data.phase, 'IDLE')
  assert.equal(env.page.data.storageError, '')
  const cold = settlementColdRead(env.device, state.id)
  assert.equal(cold.archive.state.closed, true)
  assert.deepEqual(cold.archive.records, originalRecords)
  assert.equal(saves(env.device).length, 2)
})

for (const damage of ['malformed slot', 'listed empty slot', 'ambiguous slot sequence', 'listed empty archive']) {
  test('R4 FIX-01A keeps ' + damage + ' distinct from confirmed absence', async t => {
    const env = await settlementForReadback(t)
    const { state, records } = env.page._session
    const revision = state.revision
    const [[, latest], [alternate, fallback]] = settlementSlots(env.device)
    const key = damage === 'listed empty archive' ? [...env.device.memory.keys()].find(key => key.includes(':archive:')) : alternate
    const raw = damage === 'malformed slot' ? '{' : damage === 'ambiguous slot sequence'
      ? JSON.stringify({ ...fallback, sequence: latest.sequence }) : ''
    env.device.memory.set(key, raw)
    const original = [...env.device.memory]
    const trace = settlementStorageTrace(env.device)

    env.page.onBack()

    t.diagnostic(JSON.stringify({ ...trace, revision, afterRevision: state.revision, back: env.device.backCalls,
      redirects: env.device.redirects.length, preserved: original.every(([k, value]) => env.device.memory.get(k) === value),
      saveResult: saves(env.device).length }))
    assert.deepEqual(trace, { writes: [], removals: [] })
    assert.deepEqual([...env.device.memory], original)
    assert.equal(state.revision, revision)
    assert.equal(env.device.backCalls, 0)
    assert.equal(env.device.redirects.length, 0)
    assert.equal(env.page.data.phase, 'FINISHED')
    assert.match(env.page.data.storageError, /尚未确认保存/)
    assert.deepEqual(records.map(row => row.elapsedMs), [30000, 30050])
    assert.equal(saves(env.device).length, 0)
  })
}

function buildForeignDoc(id, owner, sequence, elapsedMs = 36000) {
  const other = Session.createSession(id, owner, {})
  assert.ok(Session.start(other, sample(0)))
  assert.ok(Session.arrive(other, sample(elapsedMs), Session.SOURCE.SCREEN))
  assert.ok(Session.finish(other, sample(elapsedMs + 1000)))
  return JSON.stringify({ sequence, state: other.state, blockCount: 0, tail: other.records })
}

for (const faultKind of ['foreign-account', 'foreign-club', 'unknown-owner', 'listed-empty', 'read-error']) {
  for (const entry of ['stay', 'next', 'retry-failed']) {
    test('STORE-001 blocks ' + entry + ' overwrite on ' + faultKind + ' archive', async t => {
      const env = await settlementForReadback(t, { roster: [athlete(1)] })
      await env.page.onOpenRoster(tap({}))
      await env.page.onChooseAthlete(tap({ id: 'athlete-1' }))
      env.page.onCloseRoster()
      if (entry === 'retry-failed') {
        env.device.respond = ({ name }) => name === 'saveResult' ? { ok: false, error: { code: 'RESULT_SAVE_RETRYABLE' } } : undefined
        await env.page.onSubmit(tap({ destination: 'stay' }))
        assert.equal(env.page._session.records[0].archiveStatus, 'failed')
      }
      env.device.respond = undefined
      const { state, records } = env.page._session
      const expectedRequestId = records[0].requestId
      const archiveKey = [...env.device.memory.keys()].find(key => key.includes(':archive:'))
      const originalArchive = env.device.memory.get(archiveKey)
      const seq = settlementSlots(env.device)[0][1].sequence + 10
      const injected = faultKind === 'foreign-account' ? buildForeignDoc(state.id, { account: 'coach-B', scope: OWNER.scope }, seq)
        : faultKind === 'foreign-club' ? buildForeignDoc(state.id, { account: OWNER.account, scope: 'club-B' }, seq)
        : faultKind === 'unknown-owner' ? buildForeignDoc(state.id, {}, seq)
        : faultKind === 'listed-empty' ? '' : originalArchive
      const get = env.device.getStorageSync
      let failOnce = faultKind === 'read-error'
      if (faultKind !== 'read-error') env.device.memory.set(archiveKey, injected)
      else env.device.getStorageSync = function (key) {
        if (failOnce && key === archiveKey) { failOnce = false; throw Error('archive read error') }
        return get.call(this, key)
      }
      const beforeSaves = saves(env.device).length
      const trace = settlementStorageTrace(env.device)

      await env.page.onSubmit(tap({ destination: entry === 'next' ? 'next' : 'stay' }))

      assert.deepEqual(trace, { writes: [], removals: [] })
      assert.equal(saves(env.device).length, beforeSaves)
      assert.equal(env.page.data.phase, 'FINISHED')
      assert.match(env.page.data.storageError, /尚未确认保存/)
      assert.deepEqual(records.map(r => r.elapsedMs), [30000, 30050])
      assert.equal(records[0].requestId, expectedRequestId)
      if (faultKind !== 'read-error') assert.equal(env.device.memory.get(archiveKey), injected)

      await env.page.onCopyResults()
      assert.match(env.device.clipboard, /30\.00/)

      env.device.getStorageSync = get
      env.device.memory.set(archiveKey, originalArchive)
      await env.page.onSubmit(tap({ destination: entry === 'next' ? 'next' : 'stay' }))
      assert.equal(saves(env.device).length, beforeSaves + 1)
      assert.equal(saves(env.device).at(-1).requestId, expectedRequestId)
      assert.equal(env.page.data.phase, entry === 'next' ? 'IDLE' : 'FINISHED')
      assert.equal(settlementColdRead(env.device, state.id).archive.records[0].archiveStatus, 'submitted')
    })
  }
}

test('STORE-001 blocks pre-callSaveResult markPending failure and preserves async receipt on post-receipt local fault', async t => {
  const env = await settlementForReadback(t, { roster: [athlete(1), athlete(2)] })
  await bindReadbackResults(env)
  const { state, records } = env.page._session
  const req1 = records[0].requestId
  const req2 = records[1].requestId
  const archiveKey = [...env.device.memory.keys()].find(key => key.includes(':archive:'))
  const validArchive = env.device.memory.get(archiveKey)
  const foreignRaw = buildForeignDoc(state.id, { account: 'coach-B', scope: 'club-B' }, 99)

  // Block before callSaveResult when archive becomes foreign after markPending
  let injectedBeforePending = false
  env.device.respond = ({ name }) => {
    if (name === 'getSwimmerDetail' && !injectedBeforePending) {
      injectedBeforePending = true
      env.device.memory.set(archiveKey, foreignRaw)
    }
    return undefined
  }
  await env.page.onSubmit(tap({ destination: 'next' }))
  assert.equal(saves(env.device).length, 0)
  assert.equal(env.device.memory.get(archiveKey), foreignRaw)
  assert.equal(env.page.data.phase, 'FINISHED')
  assert.equal(records[0].archiveStatus, 'pending')
  assert.equal(records[0].requestId, req1)

  // Restore archive, then inject foreign archive asynchronously right when cloud saveResult succeeds
  env.device.memory.set(archiveKey, validArchive)
  env.device.respond = ({ name, data }) => {
    if (name !== 'saveResult') return undefined
    if (data.swimmerId === 'athlete-1') {
      env.device.memory.set(archiveKey, foreignRaw)
      return { ok: true, result: { _id: 'rcpt-store001', swimmerId: data.swimmerId }, isPersonalBest: true }
    }
    return { ok: true, result: { _id: 'unexpected', swimmerId: data.swimmerId }, isPersonalBest: false }
  }
  await env.page.onSubmit(tap({ destination: 'next' }))
  assert.equal(saves(env.device).length, 1)
  assert.equal(env.device.memory.get(archiveKey), foreignRaw)
  assert.equal(env.page.data.phase, 'FINISHED')
  assert.equal(records[0].archiveStatus, 'submitted')
  assert.equal(records[0].resultId, 'rcpt-store001')
  assert.equal(records[0].isPersonalBest, true)
  assert.match(env.page.data.notice, /云端已确认入档 1 条/)
  assert.match(env.page.data.storageError, /尚未确认保存/)

  // Clear local conflict and retry: athlete-1 must NOT resubmit, athlete-2 uses original req2
  env.device.memory.set(archiveKey, validArchive)
  env.device.respond = undefined
  await env.page.onSubmit(tap({ destination: 'next' }))
  assert.equal(saves(env.device).length, 2)
  assert.equal(saves(env.device)[1].requestId, req2)
  assert.equal(env.page.data.phase, 'IDLE')
  const cold = settlementColdRead(env.device, state.id)
  assert.equal(cold.archive.state.closed, true)
  assert.equal(cold.archive.records[0].resultId, 'rcpt-store001')
  assert.equal(cold.archive.records[0].isPersonalBest, true)
})

test('STORE-001 direct store.archive rejects listed-empty and foreign targets without overwriting', () => {
  const device = mockStorage()
  const store = openStore(device, OWNER, { mode: 'swim-test' })
  const s = Session.createSession('direct-archive-guard', OWNER, {})
  assert.ok(Session.start(s, sample(0)))
  assert.ok(Session.arrive(s, sample(31000), Session.SOURCE.SCREEN))
  assert.ok(Session.finish(s, sample(32000)))
  assert.ok(store.begin(s).ok)
  const key = 'yyj:training-assistant:test:v1:' + encodeURIComponent(OWNER.account) + ':' + encodeURIComponent(OWNER.scope) +
    ':archive:' + encodeURIComponent(s.state.id)
  device.memory.set(key, '')
  assert.deepEqual(store.archive(s), { ok: false, error: 'write' })
  assert.equal(device.memory.get(key), '')
  const foreignRaw = buildForeignDoc(s.state.id, { account: 'coach-B', scope: 'club-B' }, 5)
  device.memory.set(key, foreignRaw)
  assert.deepEqual(store.archive(s), { ok: false, error: 'write' })
  assert.equal(device.memory.get(key), foreignRaw)
  device.memory.delete(key)
  assert.deepEqual(store.archive(s), { ok: true })
  store.close()
})

for (const pathMode of ['explicit-retry', 'direct-next-arrival', 'direct-next-quota-then-recover']) {
  test('STORE-002 syncs writer slot/sequence after readback failure via ' + pathMode, async t => {
    const env = harness(t)
    await env.start()
    const set = env.device.setStorageSync
    const get = env.device.getStorageSync
    let failTarget = ''
    let injected = false
    const writes = []
    env.device.setStorageSync = function (key, value) {
      writes.push({ key, seq: JSON.parse(value).sequence, len: JSON.parse(value).tail.length })
      set.call(this, key, value)
      if (!injected && JSON.parse(value).tail.length === 1) failTarget = key
    }
    env.device.getStorageSync = function (key) {
      if (!injected && failTarget && key === failTarget) {
        injected = true
        throw Error('isolated post-write readback failure')
      }
      return get.call(this, key)
    }

    env.press(); env.advance(30000); env.press(); env.advance(24)
    assert.equal(failTarget.endsWith(':b'), true)
    assert.equal(writes.at(-1).seq, 2)
    assert.match(env.page.data.storageError, /尚未确认保存/)
    const revAfterFirst = env.page._session.state.revision

    if (pathMode === 'explicit-retry') {
      const countBeforeRetry = writes.length
      env.page.onRetryStorage()
      assert.equal(writes.length, countBeforeRetry)
      assert.equal(env.page._session.state.revision, revAfterFirst)
      assert.equal(env.page.data.storageError, '')
      assert.equal(env.page._store.confirm(env.page._session).ok, true)
      assert.equal(writes.length, countBeforeRetry)
      assert.equal(env.page._session.state.revision, revAfterFirst)
    }

    if (pathMode === 'direct-next-quota-then-recover') env.device.quotaExceeded = true
    env.advance(26); env.press(); env.advance(24)

    if (pathMode === 'direct-next-quota-then-recover') {
      assert.match(env.page.data.storageError, /空间不足/)
      assert.deepEqual(env.page._session.records.map(r => r.elapsedMs), [30000, 30050])
      env.device.quotaExceeded = false
      env.page.onRetryStorage()
    }

    assert.equal(env.page.data.storageError, '')
    const slotsNow = settlementSlots(env.device)
    assert.equal(slotsNow[0][0].endsWith(':a'), true)
    assert.equal(slotsNow[0][1].sequence, 3)
    assert.deepEqual(slotsNow[0][1].tail.map(r => r.elapsedMs), [30000, 30050])
    assert.equal(slotsNow[1][0].endsWith(':b'), true)
    assert.equal(slotsNow[1][1].sequence, 2)
    assert.deepEqual(slotsNow[1][1].tail.map(r => r.elapsedMs), [30000])

    // Losing latest slot A must fall back cleanly to confirmed slot B [30000]
    env.device.memory.delete(slotsNow[0][0])
    const cold = settlementColdRead(env.device, env.page._session.state.id)
    assert.equal(cold.review, false)
    assert.deepEqual(cold.slot.records.map(r => r.elapsedMs), [30000])
  })
}

test('STORE-002 rejects mismatched cold disk state on retry without accepting tampered data', async t => {
  const env = harness(t)
  await env.start()
  const get = env.device.getStorageSync
  let failOnce = true
  env.device.getStorageSync = function (key) {
    if (failOnce && key.endsWith(':b')) { failOnce = false; throw Error('readback fail') }
    return get.call(this, key)
  }
  env.press(); env.advance(30000); env.press(); env.advance(24)
  const bKey = [...env.device.memory.keys()].find(k => k.endsWith(':b'))
  const doc = JSON.parse(env.device.memory.get(bKey))
  doc.tail[0].elapsedMs = 30001
  const tampered = JSON.stringify(doc)
  env.device.memory.set(bKey, tampered)
  const trace = settlementStorageTrace(env.device)
  env.page.onRetryStorage()
  assert.deepEqual(trace, { writes: [], removals: [] })
  assert.equal(env.device.memory.get(bKey), tampered)
  assert.match(env.page.data.storageError, /尚未确认保存/)
})

for (const recoveryAction of ['retry', 'back', 'hide-show', 'keep-local', 'submit-next']) {
  test('STORE-003 rotates earlier closed slot via ' + recoveryAction + ' while preserving prior archives', async t => {
    const env = harness(t, { roster: [athlete(1), athlete(2)] })
    await env.start()

    env.press(); env.advance(27000); env.press(); env.finish()
    const g1 = env.page._session.state.id
    env.page.onKeepLocal()
    assert.equal(env.page.data.phase, 'IDLE')

    if (recoveryAction === 'retry') {
      // Closed failed history as group 2 in opposite slot
      env.press(); env.advance(28000); env.press(); env.finish()
      const g2 = env.page._session.state.id
      await env.page.onOpenRoster(tap({}))
      await env.page.onChooseAthlete(tap({ id: 'athlete-1' }))
      env.page.onCloseRoster()
      env.device.respond = ({ name }) => name === 'saveResult' ? { ok: false, error: { code: 'RESULT_SAVE_RETRYABLE' } } : undefined
      await env.page.onSubmit(tap({ destination: 'stay' }))
      env.device.respond = undefined
      // Re-create g1 in the opposite slot by deleting/preserving? Instead, verify failed history + reordered g1 directly below:
      env.page.onKeepLocal()
      env.device.modal.success({ confirm: true })
      assert.equal(env.page.data.phase, 'IDLE')
      // Make g1 sit in the smaller-sequence slot and g2 in the larger-sequence slot via normal quota-deferred second group in next test;
      // here both slots hold g2 (failed, protected), verify g3 still cannot rotate g2 unless g2 is protected by archive:
      const g2Key = [...env.device.memory.keys()].find(k => k.endsWith(':archive:' + encodeURIComponent(g2)))
      const g2Slot = settlementSlots(env.device)[1]
      env.device.memory.set(g2Slot[0], JSON.stringify(reverseReadbackKeys(g2Slot[1])))
      env.device.memory.set(g2Key, JSON.stringify(reverseReadbackKeys(JSON.parse(env.device.memory.get(g2Key)))))
      const g2Bytes = env.device.memory.get(g2Key)
      env.device.quotaExceeded = true
      env.press(); env.advance(30000); env.press(); env.advance(50); env.press(); env.finish()
      const g3 = env.page._session.state.id
      env.device.quotaExceeded = false
      const topBefore = settlementSlots(env.device)[0][1].sequence
      env.page.onRetryStorage()
      assert.equal(env.page.data.storageError, '')
      assert.equal(env.device.memory.get(g2Key), g2Bytes)
      assert.equal(settlementSlots(env.device)[0][1].sequence, topBefore + 1)
      assert.equal(settlementSlots(env.device)[0][1].state.id, g3)
      assert.deepEqual(settlementColdRead(env.device, g3).archive.records.map(r => r.elapsedMs), [30000, 30050])
      env.page.onKeepLocal()
      env.page.onHistory(); env.page.onReadHistory(tap({ id: g2 }))
      assert.equal(env.page.data.historyRetry, true)
      env.page.onResumeHistory()
      assert.equal(env.page.data.phase, 'FINISHED')
      assert.equal(env.page._session.state.id, g2)
      assert.equal(env.page._session.records[0].requestId, JSON.parse(g2Bytes).tail[0].requestId)
      return
    }

    env.device.quotaExceeded = true
    env.press(); env.advance(28000); env.press(); env.finish()
    env.device.quotaExceeded = false
    const g2 = env.page._session.state.id
    env.page.onKeepLocal()
    assert.equal(env.page.data.phase, 'IDLE')

    const g1Key = [...env.device.memory.keys()].find(k => k.endsWith(':archive:' + encodeURIComponent(g1)))
    const g2Key = [...env.device.memory.keys()].find(k => k.endsWith(':archive:' + encodeURIComponent(g2)))
    const g1Bytes = env.device.memory.get(g1Key)
    const g2Bytes = env.device.memory.get(g2Key)
    const slotsBefore = settlementSlots(env.device)
    assert.deepEqual(slotsBefore.map(([, d]) => [d.state.id, d.sequence]), [[g2, 4], [g1, 3]])

    env.device.quotaExceeded = true
    env.press(); env.advance(30000); env.press(); env.advance(50); env.press(); env.finish()
    const g3 = env.page._session.state.id
    assert.match(env.page.data.storageError, /空间不足/)
    env.device.quotaExceeded = false

    const trace = settlementStorageTrace(env.device)
    if (recoveryAction === 'back') env.page.onBack()
    else if (recoveryAction === 'hide-show') {
      env.page.onHide(); env.page.onShow(); await env.page.onVerify()
    } else if (recoveryAction === 'keep-local') env.page.onKeepLocal()
    else {
      await env.page.onOpenRoster(tap({}))
      await env.page.onChooseAthlete(tap({ id: 'athlete-2' }))
      env.page.onCloseRoster()
      await env.page.onSubmit(tap({ destination: 'next' }))
    }

    assert.equal(env.page.data.storageError, '')
    assert.equal(env.device.memory.get(g1Key), g1Bytes)
    assert.equal(env.device.memory.get(g2Key), g2Bytes)
    assert.equal(saves(env.device).length, recoveryAction === 'submit-next' ? 1 : 0)
    assert.ok(trace.writes.includes('slot') && trace.writes.includes('archive'))
    const slotsAfter = settlementSlots(env.device)
    if (recoveryAction === 'submit-next') {
      assert.deepEqual(slotsAfter.map(([, d]) => [d.state.id, d.sequence]), [[g3, 8], [g3, 7]])
    } else {
      assert.deepEqual(slotsAfter.map(([, d]) => [d.state.id, d.sequence]), [[g3, 5], [g2, 4]])
    }
    const cold = settlementColdRead(env.device, g3)
    assert.deepEqual(cold.archive.records.map(r => r.elapsedMs), [30000, 30050])
  })
}

test('STORE-003 combined reordered key history and protected failed history in opposite slots rotate cleanly', async t => {
  const env = harness(t, { roster: [athlete(1)] })
  await env.start()
  env.press(); env.advance(27000); env.press(); env.finish()
  const g1 = env.page._session.state.id
  await env.page.onOpenRoster(tap({}))
  await env.page.onChooseAthlete(tap({ id: 'athlete-1' }))
  env.page.onCloseRoster()
  env.device.respond = ({ name }) => name === 'saveResult' ? { ok: false, error: { code: 'RESULT_SAVE_RETRYABLE' } } : undefined
  await env.page.onSubmit(tap({ destination: 'stay' }))
  env.device.respond = undefined
  env.page.onKeepLocal()
  env.device.modal.success({ confirm: true })
  assert.equal(env.page.data.phase, 'IDLE')

  env.device.quotaExceeded = true
  env.press(); env.advance(28000); env.press(); env.finish()
  const g2 = env.page._session.state.id
  env.device.quotaExceeded = false
  env.page.onKeepLocal()
  assert.equal(env.page.data.phase, 'IDLE')

  // Verify g1 (failed) is in the smaller-sequence slot and g2 is in the larger-sequence slot
  const slotsBefore = settlementSlots(env.device)
  assert.equal(slotsBefore.length, 2)
  assert.equal(slotsBefore[0][1].state.id, g2)
  assert.equal(slotsBefore[1][1].state.id, g1)
  const smallSeq = slotsBefore[1][1].sequence
  const bigSeq = slotsBefore[0][1].sequence
  assert.ok(smallSeq < bigSeq)

  const g1Key = [...env.device.memory.keys()].find(k => k.endsWith(':archive:' + encodeURIComponent(g1)))
  const g2Key = [...env.device.memory.keys()].find(k => k.endsWith(':archive:' + encodeURIComponent(g2)))
  env.device.memory.set(slotsBefore[0][0], JSON.stringify(reverseReadbackKeys(slotsBefore[0][1])))
  env.device.memory.set(g2Key, JSON.stringify(reverseReadbackKeys(JSON.parse(env.device.memory.get(g2Key)))))
  const g1Bytes = env.device.memory.get(g1Key)
  const g2Bytes = env.device.memory.get(g2Key)

  env.device.quotaExceeded = true
  env.press(); env.advance(30000); env.press(); env.advance(50); env.press(); env.finish()
  const g3 = env.page._session.state.id
  env.device.quotaExceeded = false

  env.page.onBack()
  assert.equal(env.device.backCalls, 1)
  assert.equal(env.page.data.storageError, '')
  const slotsAfter = settlementSlots(env.device)
  assert.deepEqual(slotsAfter.map(([, d]) => [d.state.id, d.sequence]), [[g3, bigSeq + 1], [g2, bigSeq]])
  assert.equal(env.device.memory.get(g1Key), g1Bytes)
  assert.equal(env.device.memory.get(g2Key), g2Bytes)
  assert.deepEqual(settlementColdRead(env.device, g3).archive.records.map(r => r.elapsedMs), [30000, 30050])
})

for (const defect of ['missing-archive', 'unclosed-archive', 'mismatched-failed-payload']) {
  test('STORE-003 rejects rotation when opposite slot archive has ' + defect, async t => {
    const env = harness(t, { roster: [athlete(1)] })
    await env.start()
    env.press(); env.advance(27000); env.press(); env.finish()
    const g1 = env.page._session.state.id
    if (defect === 'mismatched-failed-payload') {
      await env.page.onOpenRoster(tap({}))
      await env.page.onChooseAthlete(tap({ id: 'athlete-1' }))
      env.page.onCloseRoster()
      env.device.respond = ({ name }) => name === 'saveResult' ? { ok: false, error: { code: 'RESULT_SAVE_RETRYABLE' } } : undefined
      await env.page.onSubmit(tap({ destination: 'stay' }))
      env.device.respond = undefined
    }
    env.page.onKeepLocal()
    if (defect === 'mismatched-failed-payload') env.device.modal.success({ confirm: true })

    env.device.quotaExceeded = true
    env.press(); env.advance(28000); env.press(); env.finish()
    env.device.quotaExceeded = false
    env.page.onKeepLocal()

    const g1ArchiveKey = [...env.device.memory.keys()].find(k => k.endsWith(':archive:' + encodeURIComponent(g1)))
    env.device.quotaExceeded = true
    env.press(); env.advance(30000); env.press(); env.finish()
    env.device.quotaExceeded = false

    if (defect === 'missing-archive') env.device.memory.delete(g1ArchiveKey)
    else {
      const doc = JSON.parse(env.device.memory.get(g1ArchiveKey))
      if (defect === 'unclosed-archive') doc.state.closed = false
      else doc.tail[0].submission.remark = 'tampered'
      env.device.memory.set(g1ArchiveKey, JSON.stringify(doc))
    }

    const trace = settlementStorageTrace(env.device)
    env.page.onRetryStorage()
    assert.deepEqual(trace, { writes: [], removals: [] })
    assert.match(env.page.data.storageError, /尚未确认保存/)
  })
}

test('STORE-004 permits deletion for key-reordered closed snapshot and undefined properties', async t => {
  const { equalJSON } = require('../storage/session-store')
  assert.equal(equalJSON({ a: 1, b: undefined, c: { x: 1, y: 2 } }, { c: { y: 2, x: 1 }, a: 1 }), true)
  assert.equal(equalJSON({ a: 1, b: null }, { a: 1 }), false)
  assert.equal(equalJSON([1, 2], [2, 1]), false)

  const env = harness(t)
  await env.start()
  env.press(); env.advance(30000); env.press(); env.finish()
  const id = env.page._session.state.id
  env.page.onKeepLocal()
  const [[slotKey, slotDoc]] = settlementSlots(env.device)
  const reorderedSlot = JSON.stringify(reverseReadbackKeys(slotDoc))
  assert.notEqual(reorderedSlot, JSON.stringify(slotDoc))
  env.device.memory.set(slotKey, reorderedSlot)

  const reopened = await env.reopen()
  assert.equal(reopened.data.phase, 'IDLE')
  reopened.onHistory()
  const item = reopened.data.archives.find(r => r.id === id)
  assert.equal(item.protectedArchive, false)
  assert.equal(item.deleteReason, '')
  reopened.onRemoveHistory(tap({ id }))
  env.device.modal.success({ confirm: true })
  assert.equal(reopened._store.readArchive(id), null)
})

test('STORE-004 protects failed key-reordered snapshot from deletion and resumes original request', async t => {
  const envFailed = harness(t, { roster: [athlete(1)] })
  await envFailed.start()
  envFailed.press(); envFailed.advance(30000); envFailed.press(); envFailed.finish()
  const failedSession = envFailed.page._session
  const origRequestId = failedSession.records[0].requestId
  await envFailed.page.onOpenRoster(tap({ id: failedSession.records[0].recordId }))
  await envFailed.page.onChooseAthlete(tap({ id: 'athlete-1' }))
  envFailed.page.onCloseRoster()
  envFailed.device.respond = ({ name }) => name === 'saveResult' ? { ok: false, error: { code: 'RESULT_SAVE_RETRYABLE' } } : undefined
  await envFailed.page.onSubmit(tap({ destination: 'stay' }))
  const origPayload = structuredClone(failedSession.records[0].submission)
  envFailed.page.onKeepLocal()
  envFailed.device.modal.success({ confirm: true })

  const [[failedSlotKey, failedSlotDoc]] = settlementSlots(envFailed.device)
  envFailed.device.memory.set(failedSlotKey, JSON.stringify(reverseReadbackKeys(failedSlotDoc)))
  const reopenedFailed = await envFailed.reopen()
  assert.equal(reopenedFailed.data.phase, 'IDLE')
  reopenedFailed.onHistory()
  assert.equal(reopenedFailed.data.archives.find(r => r.id === failedSession.state.id).protectedArchive, true)
  reopenedFailed.onReadHistory(tap({ id: failedSession.state.id }))
  assert.equal(reopenedFailed.data.historyRetry, true)
  reopenedFailed.onResumeHistory()
  assert.equal(reopenedFailed.data.phase, 'FINISHED')
  assert.equal(reopenedFailed._session.records[0].requestId, origRequestId)
  assert.deepEqual(reopenedFailed._session.records[0].submission, origPayload)
})

for (const [label, mutate] of [
  ['value change', doc => { doc.tail[0].elapsedMs += 1 }],
  ['type change', doc => { doc.tail[0].elapsedMs = String(doc.tail[0].elapsedMs) }],
  ['array order change', doc => { doc.tail[0].amendments.reverse() }],
  ['resultId change', doc => { doc.tail[0].resultId = 'tampered' }],
  ['PB flag change', doc => { doc.tail[0].isPersonalBest = true }]
]) {
  test('STORE-004 continues blocking real conflict: ' + label, async t => {
    const env = harness(t, { roster: [athlete(1)] })
    await env.start()
    env.press(); env.advance(30000); env.press(); env.finish()
    const id = env.page._session.state.id
    await env.page.onOpenRoster(tap({}))
    await env.page.onChooseAthlete(tap({ id: 'athlete-1' }))
    env.page.onCloseRoster()
    await env.page.onSubmit(tap({ destination: 'stay' }))
    env.page.onKeepLocal()
    const [[slotKey, slotDoc]] = settlementSlots(env.device)
    mutate(slotDoc)
    env.device.memory.set(slotKey, JSON.stringify(slotDoc))
    const store = openTest(mockStorage(new Map(env.device.memory)))
    assert.equal(store.listArchives().find(a => a.id === id).protectedArchive, true)
    assert.equal(store.removeArchive(id), false)
    store.close()
  })
}

test('STORE-002 Case 1: consecutive target-slot read failures block overwrite and preserve unconfirmed state until recovery rotates to A3', async t => {
  const env = harness(t)
  const baseKey = 'yyj:training-assistant:test:v1:' + encodeURIComponent(OWNER.account) + ':' + encodeURIComponent(OWNER.scope) + ':'
  const aKey = baseKey + 'a'
  const bKey = baseKey + 'b'
  const rawGet = env.device.getStorageSync.bind(env.device)
  const rawSet = env.device.setStorageSync.bind(env.device)
  const rawDel = env.device.removeStorageSync.bind(env.device)
  const trace = { writes: [], reads: [], removals: [], failBReads: 0 }
  env.device.getStorageSync = function (key) {
    trace.reads.push(key)
    if (trace.failBReads > 0 && key === bKey) {
      trace.failBReads--
      throw new Error('simulated repeated target slot read failure')
    }
    return rawGet(key)
  }
  env.device.setStorageSync = function (key, value) {
    trace.writes.push({ key, sequence: JSON.parse(value).sequence, elapsedMs: JSON.parse(value).tail.map(r => r.elapsedMs) })
    return rawSet(key, value)
  }
  env.device.removeStorageSync = function (key) {
    trace.removals.push(key)
    return rawDel(key)
  }

  for (const recovery of ['explicit-retry', 'next-save']) {
    await env.start()
    env.press()
    trace.writes.length = 0
    trace.reads.length = 0
    trace.removals.length = 0
    trace.failBReads = 2

    // Arrival #1 (30000ms): B2 written, immediate post-write readback fails (#1)
    env.advance(30000)
    env.press()
    env.advance(24)
    const rawA1 = env.device.memory.get(aKey)
    const rawB2 = env.device.memory.get(bKey)
    assert.equal(JSON.parse(rawA1).sequence, 1)
    assert.deepEqual(JSON.parse(rawA1).tail, [])
    assert.equal(JSON.parse(rawB2).sequence, 2)
    assert.deepEqual(JSON.parse(rawB2).tail.map(r => r.elapsedMs), [30000])
    assert.match(env.page.data.storageError, /尚未确认保存/)
    assert.equal(trace.writes.length, 1)
    assert.equal(trace.failBReads, 1)

    // Arrival #2 (30050ms): syncUnconfirmed() reads B and fails (#2)
    trace.writes.length = 0
    trace.reads.length = 0
    trace.removals.length = 0
    env.advance(26)
    env.press()
    env.advance(24)
    assert.equal(trace.failBReads, 0)
    assert.deepEqual(trace.writes, [])
    assert.deepEqual(trace.removals, [])
    assert.equal(env.device.memory.get(aKey), rawA1)
    assert.equal(env.device.memory.get(bKey), rawB2)
    assert.equal(env.page.data.phase, 'RUNNING')
    assert.equal(env.page.data.board.length, 2)
    assert.deepEqual(env.page._session.records.map(r => r.elapsedMs), [30000, 30050])
    assert.match(env.page.data.storageError, /尚未确认保存/)

    // Recover after read fault clears: must sync latest->B2 and rotate to A3 without overwriting B2
    if (recovery === 'explicit-retry') {
      env.page.onRetryStorage()
    } else {
      assert.equal(env.page._persist(), true)
      env.page._publish()
    }
    assert.equal(env.page.data.storageError, '')
    assert.equal(env.device.memory.get(bKey), rawB2)
    const docA3 = JSON.parse(env.device.memory.get(aKey))
    assert.equal(docA3.sequence, 3)
    assert.deepEqual(docA3.tail.map(r => r.elapsedMs), [30000, 30050])

    // Simulate silent loss of latest A3 -> cold read recovers 30000ms from B2
    const coldMem = new Map(env.device.memory)
    coldMem.delete(aKey)
    const cold = openTest(mockStorage(coldMem))
    assert.equal(cold.review, false)
    assert.deepEqual(cold.session.records.map(r => r.elapsedMs), [30000])
    cold.close()

    // Reset cleanly for next iteration on same harness
    env.page._clearSaveTimer()
    env.page._store.close()
    env.page._store = null
    env.device.memory.clear()
    await env.reopen()
  }

  // Dedicated verification of writer.pending preservation across 2nd failure
  env.press()
  trace.failBReads = 2
  env.advance(30000)
  env.press()
  env.advance(24)
  env.advance(26)
  env.press()
  env.advance(24)
  assert.equal(trace.failBReads, 0)
  assert.match(env.page.data.storageError, /尚未确认保存/)
  trace.failBReads = 1
  env.page._store.close()
  env.page._store = null
  const reopened = openTest(env.device)
  assert.deepEqual(reopened.session.records.map(r => r.elapsedMs), [30000, 30050])
  reopened.close()
  const reopenedRecovered = openTest(env.device)
  assert.deepEqual(reopenedRecovered.session.records.map(r => r.elapsedMs), [30000, 30050])
  assert.equal(reopenedRecovered.save(reopenedRecovered.session).ok, true)
  const rotatedA3 = JSON.parse(env.device.memory.get(aKey))
  assert.equal(rotatedA3.sequence, 3)
  assert.deepEqual(rotatedA3.tail.map(r => r.elapsedMs), [30000, 30050])
  reopenedRecovered.close()
})

test('STORE-002 Case 2: multiple consecutive read failures never auto-bypass or infinite-retry and converge multi-revision backlog cleanly', async t => {
  const env = harness(t)
  await env.start()
  const baseKey = 'yyj:training-assistant:test:v1:' + encodeURIComponent(OWNER.account) + ':' + encodeURIComponent(OWNER.scope) + ':'
  const aKey = baseKey + 'a'
  const bKey = baseKey + 'b'
  const rawGet = env.device.getStorageSync.bind(env.device)
  const rawSet = env.device.setStorageSync.bind(env.device)
  const rawInfo = env.device.getStorageInfoSync.bind(env.device)
  const rawDel = env.device.removeStorageSync.bind(env.device)
  let blockB = true
  const ioLog = []
  env.device.getStorageSync = function (key) {
    if (blockB && key === bKey) {
      ioLog.push({ op: 'read-fail', key })
      throw new Error('persistent B read failure')
    }
    ioLog.push({ op: 'read', key })
    return rawGet(key)
  }
  env.device.setStorageSync = function (key, value) {
    ioLog.push({ op: 'write', key, seq: JSON.parse(value).sequence })
    return rawSet(key, value)
  }
  env.device.getStorageInfoSync = function () {
    ioLog.push({ op: 'list' })
    return rawInfo()
  }
  env.device.removeStorageSync = function (key) {
    ioLog.push({ op: 'remove', key })
    return rawDel(key)
  }

  env.press()
  env.advance(30000)
  env.press()
  env.advance(24)
  const rawA1 = env.device.memory.get(aKey)
  const rawB2 = env.device.memory.get(bKey)
  const b2Rev = JSON.parse(rawB2).state.revision
  assert.match(env.page.data.storageError, /尚未确认保存/)

  ioLog.length = 0
  for (const gap of [26, 36, 46, 46]) {
    env.advance(gap)
    env.press()
    env.advance(24)
  }
  assert.deepEqual(ioLog.filter(e => e.op === 'write' || e.op === 'remove'), [])
  assert.equal(ioLog.filter(e => e.op === 'read-fail').length, 4)
  assert.equal(env.device.memory.get(aKey), rawA1)
  assert.equal(env.device.memory.get(bKey), rawB2)
  assert.deepEqual(env.page._session.records.map(r => r.elapsedMs), [30000, 30050, 30110, 30180, 30250])
  assert.ok(env.page._session.state.revision - b2Rev > 1)
  assert.match(env.page.data.storageError, /尚未确认保存/)

  // 40 display ticks (2000ms) must trigger 0 storage I/O and 0 auto-retries
  ioLog.length = 0
  env.advance(2000)
  assert.deepEqual(ioLog, [])

  // Lift fault and record next arrival -> must converge backlog cleanly to A3 without revision-span conflict
  blockB = false
  env.advance(26)
  env.press()
  env.advance(24)
  assert.equal(env.page.data.storageError, '')
  assert.equal(env.device.memory.get(bKey), rawB2)
  const docA3 = JSON.parse(env.device.memory.get(aKey))
  assert.equal(docA3.sequence, 3)
  assert.deepEqual(docA3.tail.map(r => r.elapsedMs), [30000, 30050, 30110, 30180, 30250, 32300])

  const coldMem = new Map(env.device.memory)
  coldMem.delete(aKey)
  const cold = openTest(mockStorage(coldMem))
  assert.deepEqual(cold.session.records.map(r => r.elapsedMs), [30000])
  cold.close()
})

test('STORE-002 Case 3: temporarily unreadable foreign snapshot in unconfirmed target slot stays byte-identical during and after outage', async t => {
  const env = harness(t)
  await env.start()
  const baseKey = 'yyj:training-assistant:test:v1:' + encodeURIComponent(OWNER.account) + ':' + encodeURIComponent(OWNER.scope) + ':'
  const aKey = baseKey + 'a'
  const bKey = baseKey + 'b'
  const rawGet = env.device.getStorageSync.bind(env.device)
  const rawSet = env.device.setStorageSync.bind(env.device)
  const rawDel = env.device.removeStorageSync.bind(env.device)
  let failReads = 1
  const writes = []
  const removals = []
  env.device.getStorageSync = function (key) {
    if (failReads > 0 && key === bKey) {
      failReads--
      throw new Error('temporary foreign slot read failure')
    }
    return rawGet(key)
  }
  env.device.setStorageSync = function (key, value) {
    writes.push(key)
    return rawSet(key, value)
  }
  env.device.removeStorageSync = function (key) {
    removals.push(key)
    return rawDel(key)
  }

  env.press()
  env.advance(30000)
  env.press()
  env.advance(24)
  assert.equal(failReads, 0)
  const rawA1 = env.device.memory.get(aKey)
  const foreignRaw = buildForeignDoc('foreign-unconfirmed-protected', { account: 'coach-B', scope: 'club-B' }, 2, 36000)
  env.device.memory.set(bKey, foreignRaw)

  writes.length = 0
  removals.length = 0
  failReads = 1
  env.advance(26)
  env.press()
  env.advance(24)
  assert.equal(failReads, 0)
  assert.deepEqual(writes, [])
  assert.deepEqual(removals, [])
  assert.equal(env.device.memory.get(bKey), foreignRaw)
  assert.equal(env.device.memory.get(aKey), rawA1)
  assert.deepEqual(JSON.parse(env.device.memory.get(bKey)).tail.map(r => r.elapsedMs), [36000])
  assert.deepEqual(env.page._session.records.map(r => r.elapsedMs), [30000, 30050])
  assert.match(env.page.data.storageError, /尚未确认保存/)

  // Once slot B becomes readable again, ownership check still blocks overwrite across arrival, retry and finish
  env.advance(26)
  env.press()
  env.advance(24)
  env.page.onRetryStorage()
  env.finish()
  assert.deepEqual(writes, [])
  assert.deepEqual(removals, [])
  assert.equal(env.device.memory.get(bKey), foreignRaw)
  assert.deepEqual(env.page._session.records.map(r => r.elapsedMs), [30000, 30050, 30100])
  assert.match(env.page.data.storageError, /尚未确认保存/)
})

test('STORE-002 Case 4: genuine missing target slot recovers while key-list failure, corrupted bytes and listed-empty anomalies block overwrite', async t => {
  const env = harness(t)
  const baseKey = 'yyj:training-assistant:test:v1:' + encodeURIComponent(OWNER.account) + ':' + encodeURIComponent(OWNER.scope) + ':'
  const aKey = baseKey + 'a'
  const bKey = baseKey + 'b'
  const rawGet = env.device.getStorageSync.bind(env.device)
  const rawSet = env.device.setStorageSync.bind(env.device)
  const rawInfo = env.device.getStorageInfoSync.bind(env.device)
  const rawDel = env.device.removeStorageSync.bind(env.device)
  const state = { failReadB: 0, failList: 0, writes: [], removals: [] }
  env.device.getStorageSync = function (key) {
    if (state.failReadB > 0 && key === bKey) {
      state.failReadB--
      throw new Error('readback error')
    }
    return rawGet(key)
  }
  env.device.setStorageSync = function (key, value) {
    state.writes.push({ key, seq: JSON.parse(value).sequence })
    return rawSet(key, value)
  }
  env.device.getStorageInfoSync = function () {
    if (state.failList > 0) {
      state.failList--
      throw new Error('storage key list error')
    }
    return rawInfo()
  }
  env.device.removeStorageSync = function (key) {
    state.removals.push(key)
    return rawDel(key)
  }

  async function setupReadbackFailure() {
    await env.start()
    env.press()
    state.failReadB = 1
    env.advance(30000)
    env.press()
    env.advance(24)
    assert.equal(state.failReadB, 0)
    assert.match(env.page.data.storageError, /尚未确认保存/)
    state.writes.length = 0
    state.removals.length = 0
  }

  function resetHarnessMemory() {
    env.page._clearSaveTimer()
    env.page._store.close()
    env.page._store = null
    env.device.memory.clear()
  }

  // A. Genuine missing target slot (absent from key list and empty read) recovers to B2
  await setupReadbackFailure()
  env.device.memory.delete(bKey)
  env.advance(26)
  env.press()
  env.advance(24)
  assert.equal(env.page.data.storageError, '')
  const recoveredB2 = JSON.parse(env.device.memory.get(bKey))
  assert.equal(recoveredB2.sequence, 2)
  assert.deepEqual(recoveredB2.tail.map(r => r.elapsedMs), [30000, 30050])
  resetHarnessMemory()
  await env.reopen()

  // B. Key-list query exception blocks overwrite, then recovers once key list succeeds
  await setupReadbackFailure()
  const rawB2 = env.device.memory.get(bKey)
  state.failList = 1
  env.advance(26)
  env.press()
  env.advance(24)
  assert.equal(state.failList, 0)
  assert.deepEqual(state.writes, [])
  assert.deepEqual(state.removals, [])
  assert.equal(env.device.memory.get(bKey), rawB2)
  assert.match(env.page.data.storageError, /尚未确认保存/)
  env.page.onRetryStorage()
  assert.equal(env.page.data.storageError, '')
  assert.equal(env.device.memory.get(bKey), rawB2)
  assert.equal(JSON.parse(env.device.memory.get(aKey)).sequence, 3)
  assert.deepEqual(JSON.parse(env.device.memory.get(aKey)).tail.map(r => r.elapsedMs), [30000, 30050])
  resetHarnessMemory()
  await env.reopen()

  // C & D. Corrupted bytes ('{' / truncated) and listed-empty / null anomalies must block overwrite
  for (const mode of ['braced', 'truncated', 'listed-empty', 'listed-null']) {
    await setupReadbackFailure()
    const priorB = env.device.memory.get(bKey)
    const injected = mode === 'braced' ? '{' : mode === 'truncated' ? priorB.slice(0, -1) : mode === 'listed-empty' ? '' : null
    env.device.memory.set(bKey, injected)
    env.advance(26)
    env.press()
    env.advance(24)
    assert.deepEqual(state.writes, [])
    assert.deepEqual(state.removals, [])
    assert.equal(env.device.memory.has(bKey), true)
    assert.equal(env.device.memory.get(bKey), injected)
    assert.deepEqual(env.page._session.records.map(r => r.elapsedMs), [30000, 30050])
    assert.match(env.page.data.storageError, /尚未确认保存/)
    env.device.memory.set(bKey, priorB)
    env.page.onRetryStorage()
    assert.equal(env.page.data.storageError, '')
    assert.equal(JSON.parse(env.device.memory.get(aKey)).sequence, 3)
    resetHarnessMemory()
    await env.reopen()
  }
})

test('STORE-002 Case 5: single readback failure preserves zero-write matched sync and all recovery entrances', async t => {
  const env = harness(t)
  const baseKey = 'yyj:training-assistant:test:v1:' + encodeURIComponent(OWNER.account) + ':' + encodeURIComponent(OWNER.scope) + ':'
  const aKey = baseKey + 'a'
  const bKey = baseKey + 'b'
  const rawGet = env.device.getStorageSync.bind(env.device)
  const rawSet = env.device.setStorageSync.bind(env.device)
  const state = { failB: 0, writes: [] }
  env.device.getStorageSync = function (key) {
    if (state.failB > 0 && key === bKey) {
      state.failB--
      throw new Error('single post-write readback failure')
    }
    return rawGet(key)
  }
  env.device.setStorageSync = function (key, value) {
    state.writes.push({ key, seq: JSON.parse(value).sequence })
    return rawSet(key, value)
  }

  for (const mode of ['explicit-retry', 'direct-next-arrival', 'hide-show', 'finish-test']) {
    await env.start()
    env.press()
    state.failB = 1
    env.advance(30000)
    env.press()
    env.advance(24)
    assert.equal(state.failB, 0)
    assert.match(env.page.data.storageError, /尚未确认保存/)
    const rawB2 = env.device.memory.get(bKey)
    const revBefore = env.page._session.state.revision
    state.writes.length = 0

    if (mode === 'explicit-retry') {
      env.page.onRetryStorage()
      assert.deepEqual(state.writes, [])
      assert.equal(env.page._session.state.revision, revBefore)
      assert.equal(env.page.data.storageError, '')
      assert.equal(env.page._store.save(env.page._session).ok, true)
      assert.deepEqual(state.writes, [])
      assert.equal(env.page._session.state.revision, revBefore)
      env.advance(26)
      env.press()
      env.advance(24)
    } else if (mode === 'direct-next-arrival') {
      env.advance(26)
      env.press()
      env.advance(24)
    } else if (mode === 'hide-show') {
      env.page.onHide()
      env.page.onShow()
      await env.page.onVerify()
      assert.equal(env.page.data.storageError, '')
      assert.equal(env.device.memory.get(bKey), rawB2)
      assert.equal(JSON.parse(env.device.memory.get(aKey)).sequence, 3)
      env.advance(26)
      env.press()
      env.advance(24)
      assert.equal(env.page.data.storageError, '')
      assert.equal(JSON.parse(env.device.memory.get(bKey)).sequence, 4)
      assert.deepEqual(JSON.parse(env.device.memory.get(bKey)).tail.map(r => r.elapsedMs), [30000, 30050])
      const coldMem = new Map(env.device.memory)
      coldMem.delete(bKey)
      const cold = openTest(mockStorage(coldMem))
      assert.deepEqual(cold.session.records.map(r => r.elapsedMs), [30000])
      cold.close()
      env.page._clearSaveTimer()
      env.page._store.close()
      env.page._store = null
      env.device.memory.clear()
      await env.reopen()
      continue
    } else {
      env.advance(26)
      env.finish()
    }

    assert.equal(env.page.data.storageError, '')
    assert.equal(env.device.memory.get(bKey), rawB2)
    const docA3 = JSON.parse(env.device.memory.get(aKey))
    assert.equal(docA3.sequence, 3)
    assert.deepEqual(docA3.tail.map(r => r.elapsedMs), mode === 'finish-test' ? [30000] : [30000, 30050])

    const coldMem = new Map(env.device.memory)
    coldMem.delete(aKey)
    const cold = openTest(mockStorage(coldMem))
    assert.deepEqual(cold.session.records.map(r => r.elapsedMs), [30000])
    cold.close()

    env.page._clearSaveTimer()
    env.page._store.close()
    env.page._store = null
    env.device.memory.clear()
    await env.reopen()
  }
})


// --- v2.0.21: session-store explicit mode guard & backward-compatible isolation ---

test('v2.0.21 openStore 显式拒绝非预期模式且零存储读写、不占 writer 锁', () => {
  const memory = new Map()
  const counts = { get: 0, info: 0, set: 0, remove: 0 }
  const spyStorage = {
    memory,
    getStorageSync(key) { counts.get++; return memory.get(key) ?? '' },
    getStorageInfoSync() { counts.info++; return { keys: Array.from(memory.keys()) } },
    setStorageSync(key, value) { counts.set++; memory.set(key, value) },
    removeStorageSync(key) { counts.remove++; memory.delete(key) }
  }

  for (const badMode of ['interval', 'send-off', null, '', 'unknown', 'pace', 0, false, {}]) {
    assert.throws(
      () => openStore(spyStorage, OWNER, { mode: badMode }),
      /不支持的训练记录模式/,
      `openStore must synchronously reject mode=${String(badMode)}`
    )
  }
  assert.deepEqual(counts, { get: 0, info: 0, set: 0, remove: 0 }, 'rejected modes must trigger zero storage calls')
  assert.equal(memory.size, 0)

  // No writer lock leaked: opening both legacy default mode and swim-test mode succeeds immediately.
  const paceStore = openStore(spyStorage, OWNER)
  const testStore = openStore(spyStorage, OWNER, { mode: 'swim-test' })
  try {
    const beforeCounts = { ...counts }
    // Even while valid writers are open, rejected modes still fail fast with zero storage calls and zero interference.
    for (const badMode of ['interval', 'send-off', null, '', 'unknown']) {
      assert.throws(() => openStore(spyStorage, OWNER, { mode: badMode }), /不支持的训练记录模式/)
    }
    assert.deepEqual(counts, beforeCounts)
  } finally {
    paceStore.close()
    testStore.close()
  }
})

test('v2.0.21 openStore 缺省旧模式与 swim-test 模式读写及命名空间隔离保持 100% 正常', () => {
  const device = mockStorage()

  // 1. Legacy default mode (omitted options) writes under v2: prefix.
  const paceStore = openStore(device, OWNER)
  const validated = Pace.validateConfig({
    mode: 'pace', release: 'manual', lanes: [{ count: 1 }], rounds: 1, distance: 50, period: 60000, stagger: 0, safety: 0
  })
  const paceSession = Pace.createSession('v21-pace-1', OWNER, validated.config, {}, sample(0))
  assert.equal(paceStore.begin(paceSession).ok, true)
  paceStore.close()

  // 2. Explicit { mode: undefined } reads the exact same legacy pace session.
  const paceReopen = openStore(device, OWNER, { mode: undefined })
  assert.equal(paceReopen.session.state.id, 'v21-pace-1')
  paceReopen.close()

  // 3. swim-test mode reads/writes cleanly under isolated test:v1: prefix.
  const testStore = openStore(device, OWNER, { mode: 'swim-test' })
  assert.equal(testStore.session, null, 'swim-test must stay isolated from legacy pace namespace')
  const testSession = Session.createSession('v21-test-1', OWNER, {})
  assert.ok(Session.start(testSession, sample(0)))
  assert.equal(testStore.begin(testSession).ok, true)
  assert.ok(Session.arrive(testSession, sample(30500), Session.SOURCE.SCREEN))
  assert.equal(testStore.save(testSession).ok, true)
  testStore.close()

  // 4. Snapshot bytes before rejected calls remain byte-for-byte identical afterward.
  const snapshotBefore = new Map(device.memory)
  for (const badMode of ['interval', 'send-off', null, '', 'other']) {
    assert.throws(() => openStore(device, OWNER, { mode: badMode }), /不支持的训练记录模式/)
  }
  assert.deepEqual(Array.from(device.memory.entries()), Array.from(snapshotBefore.entries()))

  // 5. Cold reload verifies both namespaces survive untouched.
  const paceCold = openStore(mockStorage(new Map(device.memory)), OWNER)
  const testCold = openStore(mockStorage(new Map(device.memory)), OWNER, { mode: 'swim-test' })
  assert.equal(paceCold.session.state.id, 'v21-pace-1')
  assert.equal(testCold.session.state.id, 'v21-test-1')
  assert.deepEqual(testCold.session.records.map(r => r.elapsedMs), [30500])
  paceCold.close()
  testCold.close()
})
