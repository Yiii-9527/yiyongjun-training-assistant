const test = require('node:test')
const assert = require('node:assert/strict')
const { createDrillCues, estimateAnnounceDurationMs, FALLBACK_UNLOCK_MS } = require('../../miniprogram/training-assistant/audio/drill-cues')
const { scoreWords } = require('../../miniprogram/training-assistant/audio/cues')
const Config = require('../../miniprogram/training-assistant/core/drill-config')
const SendOff = require('../../miniprogram/training-assistant/core/send-off')
const Engine = require('../../miniprogram/training-assistant/core/drill-engine')

function createMockDevice() {
  const players = []
  const nodes = []
  let readCalls = 0
  return {
    players,
    nodes,
    get readCalls() { return readCalls },
    createInnerAudioContext() {
      const p = {
        src: '',
        playCount: 0,
        stopped: false,
        destroyed: false,
        onPlay(fn) { this._onPlay = fn },
        onEnded(fn) { this._onEnded = fn },
        onError(fn) { this._onError = fn },
        offPlay() { this._onPlay = null },
        offEnded() { this._onEnded = null },
        offError() { this._onError = null },
        play() { this.playCount++; this._onPlay?.() },
        stop() { this.stopped = true },
        destroy() { this.destroyed = true }
      }
      players.push(p)
      return p
    },
    getFileSystemManager() {
      return {
        readFile({ success }) {
          readCalls++
          success({ data: new ArrayBuffer(16) })
        }
      }
    },
    createWebAudioContext() {
      return {
        state: 'running',
        destination: {},
        decodeAudioData(_data, ok) {
          const buf = new Float32Array(57912).fill(0.2)
          ok({ sampleRate: 16000, getChannelData: () => buf })
        },
        createBuffer(_c, len, rate) {
          return { length: len, sampleRate: rate, getChannelData: () => new Float32Array(len) }
        },
        createBufferSource() {
          const n = { connect() {}, disconnect() {}, start() { this.started = true }, stop() { this.stopped = true } }
          nodes.push(n)
          return n
        },
        close() {}
      }
    }
  }
}

test('estimateAnnounceDurationMs uses exact scoreWords formula', () => {
  const netMs = 55120
  const expected = scoreWords(netMs).length * 356 + 110 + 400
  assert.equal(estimateAnnounceDurationMs(netMs), expected)
})

test('4 lanes departing simultaneously merge into ONE whistle play without stop truncation', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const device = createMockDevice()
  const dc = createDrillCues(device)
  dc.configure({ announceScore: true, staggerCueMode: 'countdown_all', readyCue: true })

  const beforeCount = device.players.filter(p => p.playCount > 0).length
  const events = [1, 2, 3, 4].map(laneNo => ({
    atMs: 3000,
    kind: 'go',
    assetKind: 'long',
    rank: SendOff.PRIORITY_RANK.P0_GO,
    audible: true,
    laneNo
  }))
  const res = dc.dispatchScheduledCues(events, 3000)
  assert.equal(res.played.length, 1)
  assert.equal(res.merged, 3)

  // A second call within 100ms merges cleanly without replaying.
  const res2 = dc.dispatchScheduledCues([events[1]], 3050)
  assert.equal(res2.played.length, 0)
  assert.equal(res2.merged, 1)
  const playedNow = device.players.filter(p => p.playCount > 0).length - beforeCount
  assert.equal(playedNow, 1)

  // Outer fallback timer unlocks even if onEnded never fires (e.g. start.wav 900ms behavior).
  t.mock.timers.tick(FALLBACK_UNLOCK_MS.long + 10)
  assert.equal(dc.isLocked, false)
  dc.close()
})

test('priority arbitration: P0 beats P1/P2/P3 and lower-priority cue never stops active cue', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const device = createMockDevice()
  const dc = createDrillCues(device)
  dc.configure({ announceScore: true, staggerCueMode: 'countdown_all', readyCue: true })

  const batch = [
    { atMs: 10000, kind: 'ready', assetKind: 'ready', rank: SendOff.PRIORITY_RANK.P2_READY, audible: true, laneNo: 1 },
    { atMs: 10000, kind: 'go', assetKind: 'long', rank: SendOff.PRIORITY_RANK.P0_GO, audible: true, laneNo: 1 },
    { atMs: 10000, kind: 'countdown_tick', assetKind: 'start', rank: SendOff.PRIORITY_RANK.P1_TICK, audible: true, laneNo: 2 }
  ]
  const res = dc.dispatchScheduledCues(batch, 10000)
  assert.equal(res.played[0].assetKind, 'long')
  assert.equal(res.dropped, 2)

  // Lower priority arrival during lock is dropped, never interrupts.
  const low = dc.dispatchScheduledCues([
    { atMs: 10150, kind: 'ready', assetKind: 'ready', rank: SendOff.PRIORITY_RANK.P2_READY, audible: true, laneNo: 1 }
  ], 10150)
  assert.equal(low.played.length, 0)
  assert.equal(low.dropped, 1)
  assert.equal(dc.isLocked, true)

  // Start tick unlock via outer fallback timer (650ms < cues.js 900ms).
  t.mock.timers.tick(FALLBACK_UNLOCK_MS.long + 1)
  dc.dispatchScheduledCues([
    { atMs: 20000, kind: 'countdown_tick', assetKind: 'start', rank: SendOff.PRIORITY_RANK.P0_TICK, audible: true, laneNo: 1 }
  ], 20000)
  assert.equal(dc.isLocked, true)
  t.mock.timers.tick(FALLBACK_UNLOCK_MS.start + 1)
  assert.equal(dc.isLocked, false)
  dc.close()
})

test('arrival voice skips immediately in silence zone or insufficient window and never queues', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const device = createMockDevice()
  const dc = createDrillCues(device)
  dc.configure({ announceScore: true, staggerCueMode: 'countdown_all', readyCue: true })

  // In countdown silence zone -> skip immediately.
  assert.equal(dc.announceArrival(55000, { activeMs: 58000, nextAudibleEventMs: 80000, inCountdownZone: true }).reason, 'SILENCE_ZONE')
  // Insufficient window before next whistle -> skip immediately.
  const need = estimateAnnounceDurationMs(55000)
  const tight = dc.announceArrival(55000, { activeMs: 10000, nextAudibleEventMs: 10000 + need - 100, inCountdownZone: false })
  assert.equal(tight.announced, false)
  assert.equal(tight.reason, 'INSUFFICIENT_WINDOW')

  // Sufficient window -> announces.
  const ok = dc.announceArrival(55000, { activeMs: 10000, nextAudibleEventMs: 10000 + need + 500, inCountdownZone: false })
  assert.equal(ok.announced, true)
  t.mock.timers.tick(150)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(device.nodes.length, 1)

  // Scheduled cue stops announcer immediately.
  dc.dispatchScheduledCues([
    { atMs: 10200, kind: 'go', assetKind: 'long', rank: SendOff.PRIORITY_RANK.P0_GO, audible: true, laneNo: 1 }
  ], 10200)
  assert.equal(device.nodes[0].stopped, true)
  dc.close()
})

test('staggerCueMode and multiLaneSoundPolicy filter audible events accurately', () => {
  let cfg = Config.createDefaultConfig()
  cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 2, staggerMs: 5000 })
  cfg = Config.addLane(cfg, 1)
  cfg = Config.updateSet(cfg, 0, { periodMs: 60000, repetitions: 2, restMs: 0 })
  cfg.countdownSec = 0
  cfg.multiLaneSoundPolicy = 'focus'
  cfg.staggerCueMode = 'countdown_first_wave'

  const s = Engine.createDrillSession({ id: 'cue-policy', owner: { account: 'a', scope: 'b' }, config: cfg, wallNow: 0 })
  // Second wave in round 1 is at 5000 -> countdown_first_wave emits NO ticks at 2000/3000/4000.
  const ticks = SendOff.collectDueAudioEvents(s.state, 1500, 4500)
  assert.equal(ticks.filter(e => e.kind === 'countdown_tick').length, 0)
  // Lane 2 go at 5000 is NOT audible under focus policy when focusLaneNo === 1.
  const gos = SendOff.collectDueAudioEvents(s.state, 4900, 5100)
  assert.equal(gos.find(e => e.laneNo === 1).audible, true)
  assert.equal(gos.find(e => e.laneNo === 2).audible, false)

  // Switch to silent -> zero audible events.
  s.state.config.staggerCueMode = 'silent'
  assert.equal(SendOff.collectDueAudioEvents(s.state, -1, 60000).some(e => e.audible), false)
})

// --- v2.0.16 P1 High-Risk Regression Tests ---

const { MAX_CUE_LATENESS_MS } = require('../../miniprogram/training-assistant/audio/drill-cues')

test('P1-06: default 3s countdown with readyCue ON emits ready at 0ms and ticks at 1000/2000ms with zero collision', () => {
  let cfg = Config.createDefaultConfig()
  cfg.countdownSec = 3
  cfg.readyCue = true
  cfg.staggerCueMode = 'countdown_all'
  const s = Engine.createDrillSession({ id: 'prep-3s', owner: { account: 'a', scope: 'b' }, config: cfg, wallNow: 0 })

  const at0 = SendOff.collectDueAudioEvents(s.state, -1, 0)
  assert.deepEqual(at0.map(e => e.kind), ['ready'])
  const at1000 = SendOff.collectDueAudioEvents(s.state, 0, 1000)
  assert.deepEqual(at1000.map(e => [e.kind, e.countdownSec]), [['countdown_tick', 2]])
  const at2000 = SendOff.collectDueAudioEvents(s.state, 1000, 2000)
  assert.deepEqual(at2000.map(e => [e.kind, e.countdownSec]), [['countdown_tick', 1]])
  const at3000 = SendOff.collectDueAudioEvents(s.state, 2000, 3000)
  assert.ok(at3000.some(e => e.kind === 'go' && e.atMs === 3000))

  // 5s preset emits ready at 0ms and full 3-2-1 ticks at 2000/3000/4000ms.
  cfg.countdownSec = 5
  const s5 = Engine.createDrillSession({ id: 'prep-5s', owner: { account: 'a', scope: 'b' }, config: cfg, wallNow: 0 })
  const all5 = SendOff.collectDueAudioEvents(s5.state, -1, 4999)
  assert.deepEqual(all5.map(e => [e.kind, e.atMs]), [
    ['ready', 0],
    ['countdown_tick', 2000],
    ['countdown_tick', 3000],
    ['countdown_tick', 4000]
  ])

  // readyCue OFF with 3s emits full 3-2-1 ticks at 0/1000/2000ms.
  cfg.countdownSec = 3
  cfg.readyCue = false
  const sNoReady = Engine.createDrillSession({ id: 'prep-no-ready', owner: { account: 'a', scope: 'b' }, config: cfg, wallNow: 0 })
  assert.deepEqual(SendOff.collectDueAudioEvents(sNoReady.state, -1, 2999).map(e => e.atMs), [0, 1000, 2000])
})

test('P1-08: cues delayed beyond 250ms lateness window are dropped silently without late replay', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const device = createMockDevice()
  const dc = createDrillCues(device)
  dc.configure({ announceScore: false, staggerCueMode: 'countdown_all', readyCue: true })

  const events = [
    { atMs: 10000, kind: 'go', assetKind: 'long', rank: SendOff.PRIORITY_RANK.P0_GO, audible: true, laneNo: 1 },
    { atMs: 10500 - MAX_CUE_LATENESS_MS - 10, kind: 'countdown_tick', assetKind: 'start', rank: SendOff.PRIORITY_RANK.P0_TICK, audible: true, laneNo: 1 }
  ]
  const res = dc.dispatchScheduledCues(events, 10500)
  assert.equal(res.played.length, 0)
  assert.equal(res.staleDropped, 2)
  assert.equal(res.visual.length, 0)

  // Event at exact 250ms lateness boundary plays normally.
  const fresh = dc.dispatchScheduledCues([
    { atMs: 10500 - MAX_CUE_LATENESS_MS, kind: 'go', assetKind: 'long', rank: SendOff.PRIORITY_RANK.P0_GO, audible: true, laneNo: 1 }
  ], 10500)
  assert.equal(fresh.played.length, 1)
  dc.close()
})

test('P1-07: release() closes WebAudio context and allows clean re-warm on resume; stopAnnounce() cuts active voice', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let webClosed = 0
  let webCreated = 0
  const device = createMockDevice()
  const origCreateWeb = device.createWebAudioContext
  device.createWebAudioContext = function () {
    webCreated++
    const ctx = origCreateWeb.call(this)
    const origClose = ctx.close
    ctx.close = () => { webClosed++; return origClose?.call(ctx) }
    return ctx
  }

  const dc = createDrillCues(device)
  dc.configure({ announceScore: true, staggerCueMode: 'countdown_all', readyCue: true })
  assert.equal(webCreated, 1)
  dc.release()
  assert.equal(webClosed, 1)

  // Re-configure after release recreates WebAudio cleanly.
  dc.setInterrupted(false)
  dc.configure({ announceScore: true, staggerCueMode: 'countdown_all', readyCue: true })
  assert.equal(webCreated, 2)

  // Active voice stops immediately on stopAnnounce().
  dc.announceArrival(42000, { activeMs: 10000, nextAudibleEventMs: 80000, inCountdownZone: false })
  t.mock.timers.tick(150)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(device.nodes.length, 1)
  dc.stopAnnounce()
  assert.equal(device.nodes[0].stopped, true)
  dc.close()
})

test('old-generation fallback timer never unlocks a newer cue lock', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const device = createMockDevice()
  const dc = createDrillCues(device)
  // Keep players silent (do not fire onEnded) so fallback timers control unlock.
  device.createInnerAudioContext = function () {
    return {
      src: '', playCount: 0,
      onPlay() {}, onEnded() {}, onError() {},
      offPlay() {}, offEnded() {}, offError() {},
      play() { this.playCount++ }, stop() {}, destroy() {}
    }
  }
  dc.configure({ announceScore: false, staggerCueMode: 'countdown_all', readyCue: true })
  const first = dc.dispatchScheduledCues([
    { atMs: 1000, kind: 'countdown_tick', assetKind: 'start', rank: SendOff.PRIORITY_RANK.P0_TICK, audible: true, laneNo: 1 }
  ], 1000)
  assert.equal(first.played.length, 1)
  t.mock.timers.tick(300)
  // Higher priority cue supersedes at t=300ms (new generation, 1800ms unlock).
  const second = dc.dispatchScheduledCues([
    { atMs: 1300, kind: 'go', assetKind: 'long', rank: SendOff.PRIORITY_RANK.P0_GO, audible: true, laneNo: 1 }
  ], 1300)
  assert.equal(second.played.length, 1)
  // Old start fallback timer would have fired at t=650ms (350ms from now) — MUST NOT unlock newer cue!
  t.mock.timers.tick(400)
  assert.equal(dc.isLocked, true)
  assert.equal(dc.activeCue.assetKind, 'long')
  t.mock.timers.tick(1500)
  assert.equal(dc.isLocked, false)
  dc.close()
})

// --- v2.0.16 Round-2 High-Risk Counterexample Tests (P1-02) ---

test('P1-02: pause stuck right after 60000ms set boundary (59980 tick -> 60010 pause -> 60060 resume) never replays stale 60000ms GO whistle', () => {
  let cfg = Config.createDefaultConfig()
  cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 1, staggerMs: 0 })
  cfg = Config.updateSet(cfg, 0, { periodMs: 60000, repetitions: 1, restMs: 0 })
  cfg = Config.addSet(cfg, 0)
  cfg = Config.updateSet(cfg, 1, { periodMs: 60000, repetitions: 1, restMs: 0 })
  cfg.countdownSec = 0

  const s = Engine.createDrillSession({ id: 'p102-boundary-pause', owner: { account: 'a', scope: 'b' }, config: cfg, wallNow: 0 })
  Engine.advanceClock(s, { time: 0, wall: 0, mode: 'monotonic', fault: '' })
  Engine.advanceClock(s, { time: 59980, wall: 59980, mode: 'monotonic', fault: '' })
  assert.equal(s.state.lanes[0].setIndex, 0)

  // Pause at 60010ms silently advances across the 60000ms boundary and advances cueCursorMs to 60010ms.
  const p = Engine.pauseSession(s, { activeMs: 60010, wallNow: 60010, reason: 'manual' })
  assert.equal(p.ok, true)
  assert.equal(s.state.lanes[0].setIndex, 1)
  assert.equal(s.state.cueCursorMs >= 60010, true)

  // Resume at 60060ms -> first tick MUST NOT replay stale 60000ms GO whistle!
  const r = Engine.resumeSession(s, { wallNow: 60060 })
  assert.equal(r.ok, true)
  const firstAfterResume = Engine.advanceClock(s, { time: 60060, wall: 60060, mode: 'monotonic', fault: '' })
  assert.equal(firstAfterResume.dueCues.some(c => c.kind === 'go' && c.atMs === 60000), false)
  assert.equal(firstAfterResume.dueCues.length, 0)
})
