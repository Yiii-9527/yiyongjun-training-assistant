'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const configV2 = require('../../miniprogram/training-assistant/shared/config-v2')
const intervalPageDef = require('../../miniprogram/training-assistant/interval/interval')
const { buildEmbeddedComponentSpec } = require('../../miniprogram/training-assistant/adapters/mode-controller')
const { clearModeHandoff } = require('../../miniprogram/training-assistant/adapters/mode-handoff')
const { measurePatchBytes } = require('../../miniprogram/training-assistant/interval/interval-view')

const TA_ROOT = path.join(__dirname, '../../miniprogram/training-assistant')
const SHARED_DIR = path.join(TA_ROOT, 'shared')
const INTERVAL_DIR = path.join(TA_ROOT, 'interval')
const WALL = Date.UTC(2026, 11, 28, 10, 0, 0)
const OWNER_A = { account: 'coach-A', scope: 'club-A' }

const UX2_FORBIDDEN_HEX = [
  /#0e7490/i,
  /#0c4a6e/i,
  /#edf7fb/i,
  /#e1f4fb/i,
  /#ecfeff/i,
  /#22d3ee/i,
  /#0f766e/i
]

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
        const selectors = top.header.split(',').map(s => s.trim().replace(/\s+/g, ' ')).filter(Boolean)
        rules.push({ selectors, body })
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

const FORBIDDEN_DIFF_KEYS = new Set([
  'v2MoreOpen',
  'v2InfoVisible',
  'v2InfoKey',
  'v2InfoTitle',
  'v2InfoLines',
  'v2RestCompactText',
  'v2FormulaRestToken',
  'v2RestModeShort',
  'v2RestModeDesc',
  'v2HasCustomDot',
  'v2ActionMenu',
  'formulaMain',
  'formulaRestLabel',
  'formulaLaneText',
  'moreSummary',
  'cfg',
  'access'
])

const FORBIDDEN_DIFF_PATHS = [
  'cfg.formulaMain',
  'cfg.formulaRestLabel',
  'cfg.formulaLaneText',
  'cfg.moreSummary',
  'cfg.',
  'cfg[',
  'v2More',
  'v2Info',
  'v2RestCompact',
  'v2FormulaRest',
  'v2RestMode',
  'v2HasCustom',
  'v2Action',
  'formulaMain',
  'formulaRestLabel',
  'formulaLaneText',
  'moreSummary'
]

function findForbiddenDiffPaths(node, prefix = '', hits = []) {
  if (!node || typeof node !== 'object') return hits
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) {
      findForbiddenDiffPaths(node[i], `${prefix}[${i}]`, hits)
    }
    return hits
  }
  for (const [k, v] of Object.entries(node)) {
    const fullPath = prefix ? `${prefix}.${k}` : k
    const segments = k.replace(/\[(\d+)\]/g, '.$1').split('.')
    const hitKey = FORBIDDEN_DIFF_KEYS.has(k) ||
      FORBIDDEN_DIFF_KEYS.has(fullPath) ||
      segments.some(seg => FORBIDDEN_DIFF_KEYS.has(seg))
    const hitPath = FORBIDDEN_DIFF_PATHS.some(p =>
      k === p || k.startsWith(p) || fullPath === p || fullPath.startsWith(p)
    )
    if (hitKey || hitPath) {
      hits.push(fullPath)
    }
    if (v && typeof v === 'object') {
      findForbiddenDiffPaths(v, fullPath, hits)
    }
  }
  return hits
}

function createMockWx({ owner = OWNER_A, role = 'coach', teamIds = ['t-1'] } = {}) {
  const memory = new Map()
  const toasts = []
  const state = { owner, role, currentMode: 'club', clubStatus: 'active', teamIds }
  let netListener = null

  return {
    memory,
    toasts,
    state,
    triggerNetwork(isConnected) {
      netListener?.({ isConnected })
    },
    getWindowInfo: () => ({ windowWidth: 375, windowHeight: 667, statusBarHeight: 20 }),
    getMenuButtonBoundingClientRect: () => ({ top: 24, height: 32, bottom: 56, left: 280 }),
    setKeepScreenOn() {},
    vibrateShort() {},
    showToast({ title }) { toasts.push(title) },
    setClipboardData({ success }) { success?.() },
    onNetworkStatusChange(fn) { netListener = fn },
    offNetworkStatusChange() { netListener = null },
    onAudioInterruptionBegin() {},
    offAudioInterruptionBegin() {},
    onAudioInterruptionEnd() {},
    offAudioInterruptionEnd() {},
    getStorageSync(k) { return memory.has(k) ? memory.get(k) : '' },
    setStorageSync(k, v) { memory.set(k, v) },
    removeStorageSync(k) { memory.delete(k) },
    createInnerAudioContext() {
      return {
        onPlay() {}, onEnded() {}, onError() {},
        offPlay() {}, offEnded() {}, offError() {},
        play() {}, stop() {}, destroy() {}
      }
    },
    createWebAudioContext() {
      return {
        state: 'running',
        destination: {},
        decodeAudioData(_d, ok) { ok({ sampleRate: 16000, getChannelData: () => new Float32Array(64) }) },
        createBuffer(_c, len, rate) { return { length: len, sampleRate: rate, getChannelData: () => new Float32Array(len) } },
        createBufferSource() { return { connect() {}, disconnect() {}, start() {}, stop() {} } },
        close() {}
      }
    },
    cloud: {
      callFunction({ name, data, success }) {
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
          result = {
            ok: true,
            swimmers: [{ _id: 'sw-1', name: '张三', teamId: data.teamId, swimmerNo: '001', status: 'active', clubId: state.owner.scope }],
            hasMore: false,
            nextCursor: '',
            context: { ...ctx, currentTeamId: data.teamId }
          }
        } else {
          result = { ok: false, error: { code: 'UNKNOWN' } }
        }
        Promise.resolve({ result }).then(success)
      }
    }
  }
}

function mountInterval(t, wxOpts = {}) {
  clearModeHandoff()
  const wxSnap = snapshotDescriptor(global, 'wx')
  const perfSnap = snapshotDescriptor(globalThis, 'performance')
  const wx = createMockWx(wxOpts)
  let nowMono = 0
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: WALL })
  Object.defineProperty(globalThis, 'performance', { configurable: true, value: { timeOrigin: WALL, now: () => nowMono } })
  global.wx = wx

  const spec = buildEmbeddedComponentSpec(intervalPageDef, {
    instanceIdKey: '_hostInstanceId',
    loadedKey: '_intervalLoaded',
    initialDataFactory: intervalPageDef.createIntervalInitialData,
    bindErrorMessage: 'Invalid interval mount',
    onAttached() { this._measure() }
  })

  const createInstance = () => {
    const nextInst = {
      ...spec.methods,
      data: { ...spec.data, embedded: true, hostGen: 1 },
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
    spec.lifetimes.created.call(nextInst)
    spec.lifetimes.attached.call(nextInst)
    spec.lifetimes.ready.call(nextInst)
    nextInst._hostBind({ gen: 1, checkGen: () => true, isLocked: () => false, expectedHandoff: null })
    nextInst.onLoad({ mode: 'interval' })
    nextInst.onShow()
    nextInst._hostActivate()
    return nextInst
  }

  let currentInst = createInstance()

  t.after(() => {
    try {
      spec.lifetimes.detached.call(currentInst)
    } finally {
      clearModeHandoff()
      restoreDescriptor(perfSnap)
      restoreDescriptor(wxSnap)
      t.mock.timers.reset()
    }
  })

  return {
    wx,
    get inst() { return currentInst },
    detach() { spec.lifetimes.detached.call(currentInst) },
    remount() {
      spec.lifetimes.detached.call(currentInst)
      currentInst = createInstance()
      return currentInst
    },
    advance(ms) {
      nowMono += ms
      t.mock.timers.tick(ms)
    }
  }
}

test('config-v2 static scan: shared/config-v2.wxss & config-v2.js meet all native redlines and scope rules', () => {
  const wxss = fs.readFileSync(path.join(SHARED_DIR, 'config-v2.wxss'), 'utf8')
  const js = fs.readFileSync(path.join(SHARED_DIR, 'config-v2.js'), 'utf8')

  // Negative self-proofs for selector scanner.
  assert.ok(findDisallowedComponentSelectors('view { color: #132238; }').some(v => v.type === 'tag'))
  assert.ok(findDisallowedComponentSelectors('.ta-v2-card button { margin: 0; }').some(v => v.type === 'tag'))
  assert.ok(findDisallowedComponentSelectors('#box { padding: 0; }').some(v => v.type === 'id'))
  assert.ok(findDisallowedComponentSelectors('.ta-v2-card[disabled] { opacity: 0.5; }').some(v => v.type === 'attribute'))
  assert.ok(findDisallowedComponentSelectors('* { box-sizing: border-box; }').some(v => v.type === 'universal'))

  // Zero disallowed component selectors in config-v2.wxss.
  assert.deepEqual(findDisallowedComponentSelectors(wxss), [], 'config-v2.wxss must have 0 tag/ID/attribute/universal selectors')

  // All selectors in config-v2.wxss must be strictly scoped under .ta-v2-* and never override global/running classes.
  const rules = parseWxssRules(wxss)
  assert.ok(rules.length > 0)
  for (const rule of rules) {
    for (const sel of rule.selectors) {
      const classes = sel.match(/\.[a-zA-Z0-9_-]+/g) || []
      assert.ok(classes.length > 0, `selector must contain class: ${sel}`)
      for (const cls of classes) {
        assert.ok(cls.startsWith('.ta-v2-'), `config-v2.wxss must use .ta-v2- prefix only, got ${cls} in ${sel}`)
      }
      assert.doesNotMatch(sel, /\.(?:iv-page|iv-dock|iv-btn|ta-mode-bar)\b/)
    }
  }

  // Zero UX-2 forbidden 7 colors, monospace, svg, data:image, external URLs, pages-next, or version strings.
  for (const [name, content] of [['config-v2.wxss', wxss], ['config-v2.js', js]]) {
    for (const hex of UX2_FORBIDDEN_HEX) {
      assert.doesNotMatch(content, hex, `${name} must not contain UX-2 forbidden color ${hex}`)
    }
    assert.doesNotMatch(content, /monospace/i, `${name} must not contain monospace`)
    assert.doesNotMatch(content, /<svg\b/i, `${name} must not contain bare <svg>`)
    assert.doesNotMatch(content, /data:image/i, `${name} must not contain data:image`)
    assert.doesNotMatch(content, /https?:\/\//i, `${name} must not contain external URLs`)
    assert.doesNotMatch(content, /url\s*\(/i, `${name} must not contain CSS url()`)
    assert.doesNotMatch(content, /pages-next/i, `${name} must not reference pages-next`)
    assert.doesNotMatch(content, /v2\.2\.1|v2\.0\.|v1\./i, `${name} must not expose version numbers`)
  }

  // Pure function boundary on config-v2.js: zero wx.*, storage, cloud, engine, clock, or require side effects.
  assert.doesNotMatch(js, /\bwx\./, 'config-v2.js must not call wx.*')
  assert.doesNotMatch(js, /\brequire\s*\(/, 'config-v2.js must remain dependency-free pure functions')
  assert.doesNotMatch(js, /callFunction|StorageSync|setInterval|setTimeout|Date\.now|performance\./)
})

test('config-v2 unit: buildIntervalFormula covers all 3 rest modes, single/multi lanes, and zero fabricated durations', () => {
  const fIndividual = configV2.buildIntervalFormula({
    restMode: 'individual',
    distanceMeters: 50,
    repetitions: 4,
    restSeconds: 20,
    laneCount: 1,
    lanes: [{ laneNo: 1, swimmers: [{ slotId: 'L1-S1' }, { slotId: 'L1-S2' }] }]
  })
  assert.equal(fIndividual.formulaMain, '50m × 4趟 · 歇20s')
  assert.equal(fIndividual.formulaRestLabel, '个人固定休息')
  assert.equal(fIndividual.formulaLaneText, '1道 · 2人')

  const fLane = configV2.buildIntervalFormula({
    restMode: 'lane',
    distanceMeters: 100,
    repetitions: 8,
    restSeconds: 30,
    laneCount: 2,
    lanes: [
      { laneNo: 1, count: 4 },
      { laneNo: 2, count: 3 }
    ]
  })
  assert.equal(fLane.formulaMain, '100m × 8趟 · 歇30s')
  assert.equal(fLane.formulaRestLabel, '单道统一休息')
  assert.equal(fLane.formulaLaneText, '2道 · 7人')

  const fSync = configV2.buildIntervalFormula({
    restMode: 'all_lanes_sync',
    distanceMeters: 150,
    repetitions: 12,
    restSeconds: 45,
    laneCount: 3,
    lanes: [
      { laneNo: 1, swimmerCount: 2 },
      { laneNo: 2, swimmerCount: 5 },
      { laneNo: 3, swimmerCount: 3 }
    ]
  })
  assert.equal(fSync.formulaMain, '150m × 12趟 · 歇45s')
  assert.equal(fSync.formulaRestLabel, '全场统一休息')
  assert.equal(fSync.formulaLaneText, '3道 · 10人')

  // Must NEVER fabricate swim duration or estimated total duration.
  for (const obj of [fIndividual, fLane, fSync]) {
    const serialized = JSON.stringify(obj)
    assert.doesNotMatch(serialized, /游进时长|预计总时长|预计|总时长|≈|V2|v2\.2\.1/i)
  }

  // Safe fallback for empty/invalid inputs.
  const fallback = configV2.buildIntervalFormula(null)
  assert.equal(fallback.formulaMain, '50m × 4趟 · 歇20s')
  assert.equal(fallback.formulaRestLabel, '个人固定休息')
  assert.equal(fallback.formulaLaneText, '1道 · 0人')

  // P2-2: Single-lane activeSwimmerCount fallback is valid, while multi-lane missing details must NEVER multiply.
  const singleActive = configV2.buildIntervalFormula({
    laneCount: 1,
    activeSwimmerCount: 4
  })
  assert.equal(singleActive.totalSwimmers, 4)
  assert.equal(singleActive.formulaLaneText, '1道 · 4人')

  const multiMissingLanes = configV2.buildIntervalFormula({
    laneCount: 3,
    activeSwimmerCount: 4
  })
  assert.equal(multiMissingLanes.totalSwimmers, null)
  assert.equal(multiMissingLanes.formulaLaneText, '3道 · 人数未知')
  assert.doesNotMatch(multiMissingLanes.formulaLaneText, /12人/)

  const multiPartialLanes = configV2.buildIntervalFormula({
    laneCount: 2,
    lanes: [{ laneNo: 1, swimmers: [{ slotId: 'L1-S1' }, { slotId: 'L1-S2' }] }],
    activeSwimmerCount: 2
  })
  assert.equal(multiPartialLanes.totalSwimmers, null)
  assert.equal(multiPartialLanes.formulaLaneText, '2道 · 人数未知')

  const multiMissingLaneCount = configV2.buildIntervalFormula({
    laneCount: 2,
    lanes: [{ laneNo: 1, count: 3 }, { laneNo: 2 }]
  })
  assert.equal(multiMissingLaneCount.totalSwimmers, null)
  assert.equal(multiMissingLaneCount.formulaLaneText, '2道 · 人数未知')

  // Explicit real totalSwimmers is honored even without per-lane arrays.
  const multiExplicitTotal = configV2.buildIntervalFormula({
    laneCount: 3,
    totalSwimmers: 8,
    activeSwimmerCount: 4
  })
  assert.equal(multiExplicitTotal.totalSwimmers, 8)
  assert.equal(multiExplicitTotal.formulaLaneText, '3道 · 8人')

  // Numeric coercion boundary: malformed/non-numeric inputs must never throw or coerce '' / ' ' / [] / bool to 0.
  const malformedInputs = [' ', '', [], true, false, { toString: null }]
  for (const bad of malformedInputs) {
    assert.doesNotThrow(() => {
      const singleFallback = configV2.buildIntervalFormula({
        laneCount: 1,
        totalSwimmers: bad,
        activeSwimmerCount: 4,
        distanceMeters: bad,
        repetitions: bad,
        restSeconds: bad
      })
      assert.equal(singleFallback.distanceMeters, 50)
      assert.equal(singleFallback.repetitions, 4)
      assert.equal(singleFallback.restSeconds, 20)
      assert.equal(singleFallback.totalSwimmers, 4)
      assert.equal(singleFallback.formulaLaneText, '1道 · 4人')

      const badLaneFields = configV2.buildIntervalFormula({
        laneCount: bad,
        lanes: [{ laneNo: 1, swimmers: Array.isArray(bad) ? undefined : bad, count: bad, swimmerCount: bad }],
        totalSwimmers: bad,
        activeSwimmerCount: 3
      })
      assert.equal(badLaneFields.laneCount, 1)
      assert.equal(badLaneFields.totalSwimmers, 3)
      assert.equal(badLaneFields.formulaLaneText, '1道 · 3人')
    })
  }

  // Empty array on lanes[].swimmers stays safe (never throws) and numeric strings with outer whitespace still parse.
  const emptySwimmersLane = configV2.buildIntervalFormula({
    laneCount: 1,
    lanes: [{ laneNo: 1, swimmers: [] }],
    distanceMeters: ' 100 ',
    repetitions: ' 6 ',
    restSeconds: ' 25 '
  })
  assert.equal(emptySwimmersLane.formulaMain, '100m × 6趟 · 歇25s')
  assert.equal(emptySwimmersLane.totalSwimmers, 0)
  assert.equal(emptySwimmersLane.formulaLaneText, '1道 · 0人')
})

test('config-v2 unit: buildIntervalMoreSummary & getConfigV2Tip preserve exact real semantics', () => {
  assert.equal(configV2.buildIntervalMoreSummary({ silentCue: false }), '提示音开')
  assert.equal(configV2.buildIntervalMoreSummary({ silentCue: true }), '提示音关')
  assert.equal(configV2.buildIntervalMoreSummary({ isSilent: false }), '提示音开')
  assert.equal(configV2.buildIntervalMoreSummary({ isSilent: true }), '提示音关')
  assert.equal(configV2.buildIntervalMoreSummary({ staggerCueMode: 'countdown_all' }), '提示音开')
  assert.equal(configV2.buildIntervalMoreSummary({ staggerCueMode: 'silent' }), '提示音关')
  assert.equal(configV2.buildIntervalMoreSummary({}), '提示音开')

  const restTip = configV2.getConfigV2Tip('restMode')
  assert.ok(restTip)
  assert.equal(restTip.key, 'restMode')
  assert.equal(restTip.title, '休息方式说明')
  assert.equal(restTip.lines.length, 3)
  const restJoined = restTip.lines.join('\n')
  assert.match(restJoined, /个人固定休息/)
  assert.match(restJoined, /单道统一休息/)
  assert.match(restJoined, /全场统一休息/)
  assert.doesNotMatch(restJoined, /V2|v2\.2\.1|v2\.0\.|v1\./i)

  const staggerTip = configV2.getConfigV2Tip('stagger')
  assert.ok(staggerTip)
  assert.equal(staggerTip.key, 'stagger')
  assert.equal(staggerTip.title, '错峰间隔说明')
  const staggerJoined = staggerTip.lines.join('\n')
  assert.match(staggerJoined, /错峰间隔（全部泳道）/)
  assert.match(staggerJoined, /0s.*发令出发阶段/)
  assert.match(staggerJoined, /个人固定休息.*首趟.*后续每趟.*触壁.*固定休息.*独立出发/)
  assert.match(staggerJoined, /1 人.*自动忽略/)
  assert.doesNotMatch(staggerJoined, /V2|v2\.2\.1|v2\.0\.|v1\./i)

  // Defensive clone & unknown key safety.
  restTip.lines.push('mutated')
  assert.equal(configV2.getConfigV2Tip('restMode').lines.length, 3)
  assert.equal(configV2.getConfigV2Tip('unknown_key'), null)
  assert.equal(configV2.getConfigV2Tip(''), null)
})

test('config-v2 static isolation: interval.wxml & interval.wxss compliance, five-zone order, and zero version copy', () => {
  const wxml = fs.readFileSync(path.join(INTERVAL_DIR, 'interval.wxml'), 'utf8')
  const wxss = fs.readFileSync(path.join(INTERVAL_DIR, 'interval.wxss'), 'utf8')

  assert.match(wxss, /^@import "\.\.\/shared\/config-v2\.wxss";/, 'interval.wxss must import ../shared/config-v2.wxss at file head')
  assert.deepEqual(findDisallowedComponentSelectors(wxss), [], 'interval.wxss must keep 0 disallowed component selectors')

  for (const [name, content] of [['interval.wxml', wxml], ['interval.wxss', wxss]]) {
    assert.doesNotMatch(content, /<svg\b/i, `${name} must not contain bare <svg>`)
    assert.doesNotMatch(content, /data:image/i, `${name} must not contain data:image`)
    assert.doesNotMatch(content, /https?:\/\//i, `${name} must not contain external URLs`)
    assert.doesNotMatch(content, /pages-next/i, `${name} must not reference pages-next`)
    assert.doesNotMatch(content, /v2\.2\.1|v2\.0\.|v1\./i, `${name} must not contain version strings`)
    for (const hex of UX2_FORBIDDEN_HEX) {
      assert.doesNotMatch(content, hex, `${name} must not contain UX-2 forbidden color ${hex}`)
    }
  }

  // Visible text in interval.wxml must not expose V2 / V3 / version labels.
  const visibleTexts = [...wxml.matchAll(/>([^<]+)</g)].map(m => m[1].trim()).filter(Boolean)
  for (const text of visibleTexts) {
    assert.doesNotMatch(text, /\bV2\b|\bV3\b|v2\.2|v2\.0\.|v1\./i, `visible copy must not contain version label: ${text}`)
  }

  // Five-zone order in IDLE config section: Formula -> Interval Params -> Lanes & Personnel -> Dock (J+K) -> Independent Advanced Sheet -> Info Modal.
  const idxNotice = wxml.indexOf('wx:if="{{notice}}"')
  const idxRecovery = wxml.indexOf('wx:if="{{recovery && recovery.visible}}"')
  const idxFormula = wxml.indexOf('class="ta-v2-formula"')
  const idxParams = wxml.indexOf('class="ta-v2-card ta-v2-params-card"')
  const idxLanes = wxml.indexOf('class="ta-v2-card ta-v2-lanes-card"')
  const idxDock = wxml.indexOf('class="iv-dock ta-v2-dock-config"')
  const idxAdvSheet = wxml.indexOf('class="iv-overlay ta-v2-adv-overlay"')
  const idxInfoModal = wxml.indexOf('class="iv-overlay ta-v2-info-overlay"')
  assert.ok(idxNotice > 0 && idxRecovery > idxNotice)
  assert.ok(idxFormula > idxRecovery, 'protection notices & recovery must sit above collapsible/config zones')
  assert.ok(idxParams > idxFormula && idxLanes > idxParams && idxDock > idxLanes && idxAdvSheet > idxDock && idxInfoModal > idxAdvSheet)

  // Key preserved contracts in interval.wxml.
  assert.match(wxml, /<view class="iv-seg-pair" role="tablist" aria-label="休息方式">/)
  assert.match(wxml, /\{\{v2RestCompactText \|\| cfg\.restTimeText\}\}<\/text>\s*<text class="ta-v2-rest-edit">✎<\/text>/)
  assert.match(wxml, /错峰间隔（全部泳道）/)
  assert.match(wxml, /当前泳道仅 1 人，该道错峰间隔将自动忽略。/)
  assert.match(wxml, /<button class="iv-primary-btn ta-v2-primary-cta" bindtap="onStartInterval">/)

  // Bottom dock must NOT use position: fixed (with non-empty assertion to prevent silent pass).
  const allRules = parseWxssRules(wxss)
  const dockRules = allRules.filter(r => r.selectors.some(s => s.includes('ta-v2-dock-config') || s === '.iv-dock'))
  assert.ok(dockRules.length > 0, 'must match at least one bottom dock rule in interval.wxss')
  assert.ok(dockRules.some(r => r.selectors.includes('.iv-dock')), 'must match .iv-dock rule')
  assert.ok(dockRules.some(r => r.selectors.some(s => s.includes('ta-v2-dock-config'))), 'must match .ta-v2-dock-config rule')
  for (const r of dockRules) {
    assert.doesNotMatch(r.body, /position\s*:\s*fixed/i, 'bottom dock must never use position: fixed')
  }

  // P1-2: Primary config touch targets must reach min-height >= 44px while preserving layout and <= (0,2,0) specificity.
  const requiredMin44Selectors = [
    '.ta-v2-config .ta-v2-history-pill',
    '.ta-v2-config .ta-v2-pill',
    '.ta-v2-config .ta-v2-rest-pill',
    '.ta-v2-config .ta-v2-dist-pill',
    '.ta-v2-config .ta-v2-stagger-pill',
    '.ta-v2-config .ta-v2-slot-chip',
    '.ta-v2-config .ta-v2-step-btn',
    '.ta-v2-config .ta-v2-step-chip',
    '.ta-v2-config .ta-v2-step-rest',
    '.ta-v2-config .ta-v2-rest-trigger',
    '.ta-v2-config .ta-v2-lane-add',
    '.ta-v2-config .ta-v2-more-btn',
    '.ta-v2-config .ta-v2-menu-item',
    '.ta-v2-config .ta-v2-lane-del',
    '.ta-v2-config .ta-v2-lane-tab',
    '.ta-v2-seg-wrap .iv-seg-btn',
    '.ta-v2-dock-config .ta-v2-adv-btn',
    '.ta-v2-dock-config .ta-v2-primary-cta',
    '.ta-v2-adv-sheet .ta-v2-adv-close',
    '.ta-v2-info-dialog .ta-v2-info-close',
    '.ta-v2-info-dialog .ta-v2-info-confirm'
  ]
  for (const targetSel of requiredMin44Selectors) {
    const matched = allRules.filter(r => r.selectors.includes(targetSel))
    assert.ok(matched.length > 0, `expected rule for ${targetSel}`)
    const minHeightMatch = matched.map(r => r.body.match(/min-height\s*:\s*(\d+(?:\.\d+)?)px/i)).find(Boolean)
    assert.ok(minHeightMatch, `${targetSel} must declare min-height in px`)
    assert.ok(Number(minHeightMatch[1]) >= 44, `${targetSel} min-height must be >= 44px, got ${minHeightMatch[1]}px`)
  }

  const pillRule = allRules.find(r => r.selectors.includes('.ta-v2-config .ta-v2-pill'))
  assert.match(pillRule.body, /box-sizing\s*:\s*border-box/i)
  assert.match(pillRule.body, /white-space\s*:\s*nowrap/i)
  assert.match(pillRule.body, /display\s*:\s*inline-flex/i)
  const distPillRule = allRules.find(r => r.selectors.includes('.ta-v2-config .ta-v2-dist-pill'))
  assert.match(distPillRule.body, /box-sizing\s*:\s*border-box/i)
  assert.match(distPillRule.body, /white-space\s*:\s*nowrap/i)
  assert.match(distPillRule.body, /align-items\s*:\s*center/i)
  assert.match(distPillRule.body, /justify-content\s*:\s*center/i)
  assert.match(distPillRule.body, /flex\s*:\s*1\s+1\s+0/i)
  const restPillRule = allRules.find(r => r.selectors.includes('.ta-v2-config .ta-v2-rest-pill'))
  assert.match(restPillRule.body, /box-sizing\s*:\s*border-box/i)
  assert.match(restPillRule.body, /white-space\s*:\s*nowrap/i)
  assert.match(restPillRule.body, /flex\s*:\s*1\s+1\s+0/i)
  const staggerPillRule = allRules.find(r => r.selectors.includes('.ta-v2-config .ta-v2-stagger-pill'))
  assert.match(staggerPillRule.body, /box-sizing\s*:\s*border-box/i)
  const slotChipRule = allRules.find(r => r.selectors.includes('.ta-v2-config .ta-v2-slot-chip'))
  assert.match(slotChipRule.body, /box-sizing\s*:\s*border-box/i)
  assert.match(slotChipRule.body, /align-items\s*:\s*center/i)
  assert.match(slotChipRule.body, /justify-content\s*:\s*center/i)

  // Quick rest presets & single-lap distance blocks must use non-scrolling full-width single-row grids (zero horizontal scroll-view in IDLE config).
  const idleConfigStart = wxml.indexOf('<view class="ta-v2-config">')
  const idleConfigWxml = wxml.slice(idleConfigStart, idxDock)
  assert.doesNotMatch(idleConfigWxml, /<scroll-view\b|scroll-x/i, 'IDLE config section must not use horizontal scroll-view')

  const distBlockStart = wxml.indexOf('class="ta-v2-field-block ta-v2-dist-block"')
  const lanesCardStart = wxml.indexOf('class="ta-v2-card ta-v2-lanes-card"')
  assert.ok(distBlockStart > 0 && lanesCardStart > distBlockStart, 'interval.wxml must contain stacked ta-v2-dist-block before lanes card')
  const distBlockWxml = wxml.slice(distBlockStart, lanesCardStart)
  assert.doesNotMatch(distBlockWxml, /<scroll-view\b|scroll-x/i, 'single-lap distance section must not use horizontal scroll-view')
  assert.match(distBlockWxml, /class="ta-v2-field-head"/)
  assert.match(distBlockWxml, /<text class="ta-v2-row-label">单趟距离<\/text>/)
  assert.match(distBlockWxml, /wx:if="\{\{cfg\.isCustomDistance\}\}"[^>]*>当前 \{\{cfg\.distanceMeters\}\}m<\/text>/)
  assert.match(distBlockWxml, /class="ta-v2-pill-grid ta-v2-dist-grid"/)
  assert.match(distBlockWxml, /wx:for="\{\{cfg\.distPresets\}\}"/)
  assert.match(distBlockWxml, /data-field="distanceMeters"[^>]*data-value="\{\{item\}\}"[^>]*bindtap="onAdjustConfig"/)
  assert.match(distBlockWxml, /bindtap="onOpenDistanceModal"[^>]*>[\s\S]*?自定义[\s\S]*?<\/button>/)

  const sharedWxss = fs.readFileSync(path.join(SHARED_DIR, 'config-v2.wxss'), 'utf8')
  const sharedRules = parseWxssRules(sharedWxss)
  const pillGridRule = sharedRules.find(r => r.selectors.includes('.ta-v2-pill-grid'))
  assert.ok(pillGridRule, 'shared/config-v2.wxss must define .ta-v2-pill-grid')
  assert.match(pillGridRule.body, /display\s*:\s*flex/i)
  assert.match(pillGridRule.body, /flex-wrap\s*:\s*wrap/i)
  assert.match(pillGridRule.body, /width\s*:\s*100%/i)
  assert.match(pillGridRule.body, /box-sizing\s*:\s*border-box/i)
  assert.doesNotMatch(pillGridRule.body, /overflow-x\s*:\s*(?:auto|scroll)/i)

  // Every non-pseudo .ta-v2-* rule in interval.wxss must stay <= (0,2,0) so existing (0,3,0) disabled rules always win.
  const v2Rules = allRules.filter(r => r.selectors.some(s => s.includes('.ta-v2-')))
  assert.ok(v2Rules.length > 0, 'must match .ta-v2-* rules in interval.wxss')
  for (const rule of v2Rules) {
    for (const sel of rule.selectors) {
      if (/:active\b/.test(sel)) continue
      const classTokens = sel.match(/\.[a-zA-Z0-9_-]+/g) || []
      assert.ok(classTokens.length <= 2, `selector ${sel} must have specificity <= (0,2,0), got (0,${classTokens.length},0)`)
    }
  }
})

test('config-v2 runtime: reactive formula/accordion/info modal, cleanup on start/switch/revoke/detach, and zero 50ms diff pollution', async t => {
  const env = mountInterval(t)
  await flushAll()
  const { inst, wx } = env

  // 1. Default IDLE projection & collapsed More Settings.
  assert.equal(inst.data.st, 'IDLE')
  assert.equal(inst.data.v2MoreOpen, false)
  assert.equal(inst.data.v2InfoVisible, false)
  assert.equal(inst.data.cfg.formulaMain, '50m × 4趟 · 歇20s')
  assert.equal(inst.data.cfg.formulaRestLabel, '个人固定休息')
  assert.equal(inst.data.cfg.formulaLaneText, '1道 · 2人')
  assert.equal(inst.data.cfg.moreSummary, '提示音开')

  // 2. Reactive updates across rest mode, distance, reps, restSeconds, lanes & swimmers.
  inst.onSelectRestMode({ currentTarget: { dataset: { mode: 'all_lanes_sync' } } })
  inst.onAdjustConfig({ currentTarget: { dataset: { field: 'distanceMeters', value: 100 } } })
  inst.onAdjustConfig({ currentTarget: { dataset: { field: 'repetitions', value: 6 } } })
  inst.onAdjustConfig({ currentTarget: { dataset: { field: 'restSeconds', value: 30 } } })
  inst.onAddLane()
  inst.onChangeSwimmerCount({ currentTarget: { dataset: { delta: 1 } } })
  assert.equal(inst.data.cfg.formulaMain, '100m × 6趟 · 歇30s')
  assert.equal(inst.data.cfg.formulaRestLabel, '全场统一休息')
  assert.equal(inst.data.cfg.formulaLaneText, '2道 · 5人')

  // 3. Collapsible More Settings & silentCue reverse semantics stay 100% intact.
  assert.equal(inst.onToggleV2More(), true)
  assert.equal(inst.data.v2MoreOpen, true)
  inst.onToggleSilentCue({ detail: { value: false } })
  assert.equal(inst.data.silentCue, true)
  assert.equal(inst.data.cfg.moreSummary, '提示音关')
  assert.equal(inst.data.v2MoreOpen, true, 'toggling switch inside More Settings should keep section expanded')
  inst.onToggleSilentCue({ detail: { value: true } })
  assert.equal(inst.data.silentCue, false)
  assert.equal(inst.data.cfg.moreSummary, '提示音开')
  assert.equal(inst.onToggleV2More(), false)
  assert.equal(inst.data.v2MoreOpen, false)

  // 4. Info modal opens for restMode & stagger, avoids conflict with existing modals.
  assert.equal(inst.onOpenV2Info({ currentTarget: { dataset: { key: 'restMode' } } }), true)
  assert.equal(inst.data.v2InfoVisible, true)
  assert.equal(inst.data.v2InfoTitle, '休息方式说明')
  assert.equal(inst.data.v2InfoLines.length, 3)

  // Opening config modal, roster modal, or history modal automatically dismisses v2Info to avoid stacked overlays.
  assert.equal(inst.onOpenRestModal(), true)
  assert.equal(inst.data.v2InfoVisible, false)
  assert.equal(inst.data.configModal.kind, 'rest')
  // Opening v2Info while configModal is open is blocked.
  assert.equal(inst.onOpenV2Info({ currentTarget: { dataset: { key: 'stagger' } } }), false)
  inst.onCloseConfigModal()

  assert.equal(inst.onOpenV2Info({ currentTarget: { dataset: { key: 'restMode' } } }), true)
  await inst.onOpenRoster({ currentTarget: { dataset: { lane: 1, slot: 'L1-S1' } } })
  assert.equal(inst.data.rosterOpen, true)
  assert.equal(inst.data.v2InfoVisible, false)
  assert.equal(inst.onOpenV2Info({ currentTarget: { dataset: { key: 'stagger' } } }), false)
  inst.onCloseRoster()

  assert.equal(inst.onOpenV2Info({ currentTarget: { dataset: { key: 'stagger' } } }), true)
  inst.onOpenHistory()
  assert.equal(inst.data.historyOpen, true)
  assert.equal(inst.data.v2InfoVisible, false)
  assert.equal(inst.onOpenV2Info({ currentTarget: { dataset: { key: 'restMode' } } }), false)
  inst.onCloseHistory()

  // Offline / onHide automatically close v2Info cleanly.
  assert.equal(inst.onOpenV2Info({ currentTarget: { dataset: { key: 'restMode' } } }), true)
  wx.triggerNetwork(false)
  assert.equal(inst.data.access, 'unknown')
  assert.equal(inst.data.v2InfoVisible, false)
  await inst._verifyAuthorization()
  assert.equal(inst.data.access, 'allowed')

  assert.equal(inst.onOpenV2Info({ currentTarget: { dataset: { key: 'stagger' } } }), true)
  inst.onHide()
  assert.equal(inst.data.v2InfoVisible, false)
  inst.onShow()
  await flushAll()
  assert.equal(inst.data.access, 'allowed')

  // Mode switch automatically closes v2Info without blocking switch.
  assert.equal(inst.onOpenV2Info({ currentTarget: { dataset: { key: 'stagger' } } }), true)
  assert.equal(inst.data.v2InfoVisible, true)
  assert.equal(inst.onSwitchToDrill(), true)
  assert.equal(inst.data.v2InfoVisible, false)
  assert.equal(inst._events.at(-1).name, 'hostswitch')

  // 5. Starting training automatically closes v2Info and keeps _draft / rawConfig / snapshot / 50ms diff 100% V2-free!
  assert.equal(inst.onToggleV2More(), true)
  assert.equal(inst.onOpenV2Info({ currentTarget: { dataset: { key: 'restMode' } } }), true)
  assert.equal(inst.onStartInterval(), true)
  assert.equal(inst.data.st, 'RUNNING')
  assert.equal(inst.data.v2InfoVisible, false)
  assert.equal(inst.data.v2InfoKey, '')
  assert.deepEqual(inst.data.v2InfoLines, [])
  assert.equal(inst.data.v2MoreOpen, false)

  // Verify zero V2/V3 keys in _draft, engine config (rawConfig), preferences, or active snapshot.
  for (const payload of [
    inst._draft,
    inst._engine.getState().config,
    inst._store.loadPreferences().preferences,
    inst._store.loadActiveSnapshot().snapshot
  ]) {
    const serialized = JSON.stringify(payload)
    assert.doesNotMatch(serialized, /v2MoreOpen|v2Info|v2RestCompactText|v2FormulaRestToken|v2RestModeShort|v2RestModeDesc|v2HasCustomDot|v2ActionMenu|formulaMain|formulaRestLabel|formulaLaneText|moreSummary/)
  }

  // Negative self-proofs for recursive/dotted 50ms diff pollution scanner.
  assert.ok(findForbiddenDiffPaths({ 'cfg.formulaMain': '50m × 4趟 · 歇20s' }).includes('cfg.formulaMain'))
  assert.ok(findForbiddenDiffPaths({ 'cfg.formulaRestLabel': '个人固定休息' }).includes('cfg.formulaRestLabel'))
  assert.ok(findForbiddenDiffPaths({ 'cfg.formulaLaneText': '1道 · 2人' }).includes('cfg.formulaLaneText'))
  assert.ok(findForbiddenDiffPaths({ 'cfg.moreSummary': '提示音开' }).includes('cfg.moreSummary'))
  assert.ok(findForbiddenDiffPaths({ formulaMain: '50m × 4趟 · 歇20s' }).includes('formulaMain'))
  assert.ok(findForbiddenDiffPaths({ nested: { moreSummary: '提示音关' } }).includes('nested.moreSummary'))
  assert.ok(findForbiddenDiffPaths({ 'v2InfoLines[0]': 'tip' }).includes('v2InfoLines[0]'))
  assert.ok(findForbiddenDiffPaths({ v2RestCompactText: '0:20' }).includes('v2RestCompactText'))
  assert.ok(findForbiddenDiffPaths({ v2FormulaRestToken: '歇20s' }).includes('v2FormulaRestToken'))
  assert.ok(findForbiddenDiffPaths({ v2RestModeShort: '个人休' }).includes('v2RestModeShort'))
  assert.ok(findForbiddenDiffPaths({ v2RestModeDesc: '触壁即开始休息' }).includes('v2RestModeDesc'))
  assert.ok(findForbiddenDiffPaths({ v2HasCustomDot: true }).includes('v2HasCustomDot'))
  assert.ok(findForbiddenDiffPaths({ v2ActionMenu: 'lane' }).includes('v2ActionMenu'))
  assert.deepEqual(findForbiddenDiffPaths({ t: '00:00.50', f: '00:00.50', e: ['00:00.50'] }), [])

  // Verify 50ms high-frequency diff carries ZERO V2 fields (top-level, dotted, or nested), stays <= 960B, and steady-state emits 0B.
  assert.equal(inst.onOpenV2Info({ currentTarget: { dataset: { key: 'restMode' } } }), false)
  assert.equal(inst.onToggleV2More(), false)
  inst._patches.length = 0
  for (let i = 0; i < 10; i++) env.advance(50)
  assert.ok(inst._patches.length > 0)
  for (const patch of inst._patches) {
    assert.ok(measurePatchBytes(patch) <= 960)
    assert.deepEqual(
      findForbiddenDiffPaths(patch),
      [],
      `50ms diff must not carry any V2/cfg/formula/tip/accordion paths: ${JSON.stringify(patch)}`
    )
  }
  const beforeSteady = inst._patches.length
  inst._emitViewDiff({ highFreq: true })
  assert.equal(inst._patches.length, beforeSteady, 'steady-state diff must return null (0B)')

  // Return to IDLE to verify revocation & detach cleanup.
  inst.onPromptAbandon()
  assert.equal(inst.onConfirmAbandon(), true)
  assert.equal(inst.data.st, 'IDLE')

  // 6. Permission revocation automatically closes & scrubs v2Info.
  assert.equal(inst.onOpenV2Info({ currentTarget: { dataset: { key: 'stagger' } } }), true)
  wx.state.role = 'parent'
  await inst._verifyAuthorization()
  assert.equal(inst.data.access, 'denied')
  assert.equal(inst.data.v2InfoVisible, false)
  assert.equal(inst.data.v2InfoKey, '')
  assert.deepEqual(inst.data.v2InfoLines, [])
  assert.equal(inst.onOpenV2Info({ currentTarget: { dataset: { key: 'restMode' } } }), false)

  // Restore coach role, actively expand More Settings AND open v2Info, then verify detach() cleans both with ZERO extra setData.
  wx.state.role = 'coach'
  await inst._verifyAuthorization()
  assert.equal(inst.data.access, 'allowed')
  assert.equal(inst.onToggleV2More(), true)
  assert.equal(inst.data.v2MoreOpen, true)
  assert.equal(inst.onOpenV2Info({ currentTarget: { dataset: { key: 'restMode' } } }), true)
  assert.equal(inst.data.v2InfoVisible, true)
  assert.equal(inst.data.v2MoreOpen, true)
  const patchesBeforeDetach = inst._patches.length
  env.detach()
  assert.equal(inst._patches.length, patchesBeforeDetach, 'detach() must not emit extra setData')
  assert.equal(inst.data.v2InfoVisible, false)
  assert.equal(inst.data.v2InfoKey, '')
  assert.equal(inst.data.v2InfoTitle, '')
  assert.deepEqual(inst.data.v2InfoLines, [])
  assert.equal(inst.data.v2MoreOpen, false)
  assert.equal(inst.data.v2RestCompactText, '')
  assert.equal(inst.data.v2FormulaRestToken, '')
  assert.equal(inst.data.v2RestModeShort, '')
  assert.equal(inst.data.v2RestModeDesc, '')
  assert.equal(inst.data.v2HasCustomDot, false)
  assert.equal(inst.data.v2ActionMenu, '')
})

test('config-v2 P1-1: blocks v2Info on pending recovery or non-IDLE states and dismisses v2Info before recovery card', async t => {
  // 1. Seed a real persisted paused session snapshot and remount to trigger cold-start pending recovery.
  const env = mountInterval(t)
  await flushAll()
  assert.equal(env.inst.onStartInterval(), true)
  env.advance(200)
  assert.equal(env.inst.onPauseInterval(), true)

  const inst = env.remount()
  await flushAll()

  assert.equal(inst.data.st, 'IDLE')
  assert.ok(inst._pendingRecovery, 'pending recovery snapshot must be loaded on mount')
  assert.equal(inst.data.recovery && inst.data.recovery.visible, true)
  assert.equal(inst.data.v2InfoVisible, false)

  // Must refuse to open v2Info while pending recovery card is active.
  assert.equal(inst.onOpenV2Info({ currentTarget: { dataset: { key: 'restMode' } } }), false)
  assert.equal(inst.onOpenV2Info({ currentTarget: { dataset: { key: 'stagger' } } }), false)
  assert.equal(inst.data.v2InfoVisible, false)

  // Save a copy of the pending snapshot for later recovery-failure overlap checks.
  const savedRecoverySnap = inst._pendingRecovery

  // Once recovery is discarded, IDLE without pending recovery can open v2Info normally.
  assert.equal(inst.onDiscardRecovery(), true)
  assert.equal(inst._pendingRecovery, null)
  assert.equal(inst.data.recovery, null)
  assert.equal(inst.onOpenV2Info({ currentTarget: { dataset: { key: 'restMode' } } }), true)
  assert.equal(inst.data.v2InfoVisible, true)

  // If a residual snapshot clear failure re-exposes the recovery card while v2Info is open,
  // v2Info must dismiss synchronously across onDiscardRecovery, onNewConfig, and _retryClearActiveSnapshot (zero overlap).
  const origClear = inst._store.clearActiveSnapshot.bind(inst._store)
  const origLoad = inst._store.loadActiveSnapshot.bind(inst._store)
  inst._store.clearActiveSnapshot = () => ({ ok: true })
  inst._store.loadActiveSnapshot = () => ({ ok: true, snapshot: savedRecoverySnap })
  assert.equal(inst.onDiscardRecovery(), false)
  assert.equal(inst.data.recovery && inst.data.recovery.visible, true)
  assert.equal(inst.data.v2InfoVisible, false)
  assert.equal(inst.data.v2InfoKey, '')
  assert.deepEqual(inst.data.v2InfoLines, [])

  inst._store.clearActiveSnapshot = origClear
  inst._store.loadActiveSnapshot = origLoad
  assert.equal(inst.onDiscardRecovery(), true)
  assert.equal(inst.onOpenV2Info({ currentTarget: { dataset: { key: 'stagger' } } }), true)
  assert.equal(inst.data.v2InfoVisible, true)
  inst._store.clearActiveSnapshot = () => ({ ok: true })
  inst._store.loadActiveSnapshot = () => ({ ok: true, snapshot: savedRecoverySnap })
  assert.equal(inst.onNewConfig(), false)
  assert.equal(inst.data.recovery && inst.data.recovery.visible, true)
  assert.equal(inst.data.v2InfoVisible, false)

  inst._store.clearActiveSnapshot = origClear
  inst._store.loadActiveSnapshot = origLoad
  assert.equal(inst.onDiscardRecovery(), true)
  assert.equal(inst.onOpenV2Info({ currentTarget: { dataset: { key: 'restMode' } } }), true)
  assert.equal(inst.data.v2InfoVisible, true)
  inst._store.clearActiveSnapshot = () => ({ ok: true })
  inst._store.loadActiveSnapshot = () => ({ ok: true, snapshot: savedRecoverySnap })
  assert.equal(inst._retryClearActiveSnapshot(), false)
  assert.equal(inst.data.recovery && inst.data.recovery.visible, true)
  assert.equal(inst.data.v2InfoVisible, false)

  inst._store.clearActiveSnapshot = origClear
  inst._store.loadActiveSnapshot = origLoad
  assert.equal(inst.onDiscardRecovery(), true)

  // Guard checks on st !== 'IDLE', missing cfg, _pendingRecovery alone, and recovery.visible alone (even when _engine is null).
  const origCfg = inst.data.cfg
  inst.data.cfg = null
  assert.equal(inst.onOpenV2Info({ currentTarget: { dataset: { key: 'restMode' } } }), false)
  inst.data.cfg = origCfg

  inst.data.st = 'FINISHED'
  assert.equal(inst.onOpenV2Info({ currentTarget: { dataset: { key: 'restMode' } } }), false)
  inst.data.st = 'IDLE'

  inst.data.recovery = { visible: true, title: 'mock', detail: 'mock' }
  assert.equal(inst.onOpenV2Info({ currentTarget: { dataset: { key: 'restMode' } } }), false)
  inst.data.recovery = null

  inst._pendingRecovery = savedRecoverySnap
  assert.equal(inst.onOpenV2Info({ currentTarget: { dataset: { key: 'restMode' } } }), false)
  inst._pendingRecovery = null

  // Real RUNNING, PAUSED, and FINISHED transitions all refuse v2Info and keep it closed.
  inst.onAdjustConfig({ currentTarget: { dataset: { field: 'repetitions', value: 1 } } })
  inst.onAdjustConfig({ currentTarget: { dataset: { field: 'staggerSeconds', value: 0 } } })
  assert.equal(inst.onStartInterval(), true)
  assert.equal(inst.data.st, 'RUNNING')
  assert.equal(inst.onOpenV2Info({ currentTarget: { dataset: { key: 'restMode' } } }), false)

  assert.equal(inst.onPauseInterval(), true)
  assert.equal(inst.data.st, 'PAUSED')
  assert.equal(inst.onOpenV2Info({ currentTarget: { dataset: { key: 'stagger' } } }), false)

  assert.equal(inst.onResumeInterval(), true)
  assert.equal(inst.data.st, 'RUNNING')
  inst.onOpenManageDrawer()
  assert.equal(inst.onManageRequestFinishLane(), true)
  assert.equal(inst.onManageConfirmAction(), true)
  assert.equal(inst.data.st, 'FINISHED')
  assert.equal(inst.data.v2InfoVisible, false)
  assert.equal(inst.onOpenV2Info({ currentTarget: { dataset: { key: 'restMode' } } }), false)
})

// ============================================================================
// Drill Configuration Unified Layout V2 Acceptance Tests (V2-D01 ~ V2-D15)
// ============================================================================

const crypto = require('node:crypto')
const drillPageDef = require('../../miniprogram/training-assistant/pages/drill/drill')
const DrillConfig = require('../../miniprogram/training-assistant/core/drill-config')
const { buildDrillComponentSpec } = require('../../miniprogram/training-assistant/adapters/mode-controller')
const { issueModeHandoff, clearAssistantAuthSession } = require('../../miniprogram/training-assistant/adapters/mode-handoff')

const DRILL_DIR = path.join(TA_ROOT, 'pages/drill')

const DRILL_FORBIDDEN_DIFF_KEYS = new Set([
  'v2InfoVisible',
  'v2InfoKey',
  'v2InfoTitle',
  'v2InfoLines',
  'v2FormulaMain',
  'v2FormulaMeta',
  'v2FormulaLeft',
  'v2FormulaLabel',
  'v2PlanEstimate',
  'v2LaneSwimmerMeta',
  'v2PeriodCompactText',
  'v2HasCustomDot',
  'v2ActionMenu',
  'v2MoreSummary',
  'v2MoreIsDefault',
  'v2OverrideSummary',
  'v2CustomDistanceActive',
  'v2StartBlockedReason',
  'advancedOpen',
  'idleConfig'
])

const DRILL_FORBIDDEN_DIFF_PREFIXES = [
  'v2Info',
  'v2Formula',
  'v2Plan',
  'v2LaneSwimmer',
  'v2PeriodCompact',
  'v2HasCustom',
  'v2Action',
  'v2More',
  'v2Override',
  'v2CustomDistance',
  'v2StartBlocked',
  'advancedOpen',
  'idleConfig'
]

function findDrillForbiddenDiffPaths(node, prefix = '', hits = []) {
  if (!node || typeof node !== 'object') return hits
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) {
      findDrillForbiddenDiffPaths(node[i], `${prefix}[${i}]`, hits)
    }
    return hits
  }
  for (const [k, v] of Object.entries(node)) {
    const fullPath = prefix ? `${prefix}.${k}` : k
    const segments = k.replace(/\[(\d+)\]/g, '.$1').split('.')
    const hitKey = DRILL_FORBIDDEN_DIFF_KEYS.has(k) ||
      DRILL_FORBIDDEN_DIFF_KEYS.has(fullPath) ||
      segments.some(seg => DRILL_FORBIDDEN_DIFF_KEYS.has(seg))
    const hitPrefix = DRILL_FORBIDDEN_DIFF_PREFIXES.some(p =>
      k === p || k.startsWith(p) || fullPath === p || fullPath.startsWith(p)
    )
    if (hitKey || hitPrefix) hits.push(fullPath)
    if (v && typeof v === 'object') findDrillForbiddenDiffPaths(v, fullPath, hits)
  }
  return hits
}

function mountDrillV2(t, { embedded = true, autoActivate = true, wxOpts = {} } = {}) {
  clearModeHandoff()
  clearAssistantAuthSession()
  const wxSnap = snapshotDescriptor(global, 'wx')
  const perfSnap = snapshotDescriptor(globalThis, 'performance')
  const wx = createMockWx(wxOpts)
  wx.routes = []
  wx.getStorageInfoSync = () => ({ keys: Array.from(wx.memory.keys()) })
  wx.redirectTo = opts => { wx.routes.push({ api: 'redirectTo', ...opts }); opts.success?.(); opts.complete?.() }
  wx.navigateTo = opts => { wx.routes.push({ api: 'navigateTo', ...opts }); opts.success?.(); opts.complete?.() }
  wx.navigateBack = opts => { wx.routes.push({ api: 'navigateBack', ...opts }); opts.success?.(); opts.complete?.() }
  wx.showModal = opts => { opts.success?.({ confirm: false }) }
  wx.getFileSystemManager = () => ({
    readdir({ success }) { success?.({ files: [] }) },
    writeFile({ success }) { success?.() },
    unlink({ success }) { success?.() }
  })
  wx.shareFileMessage = ({ success }) => { success?.() }
  wx.env = { USER_DATA_PATH: '/mock-user-data' }

  let nowMono = 0
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: WALL })
  Object.defineProperty(globalThis, 'performance', { configurable: true, value: { timeOrigin: WALL, now: () => nowMono } })
  global.wx = wx

  const spec = buildDrillComponentSpec(drillPageDef)
  const createInstance = ({ isEmbedded = embedded, activate = autoActivate } = {}) => {
    const inst = {
      ...spec.methods,
      data: structuredClone({ ...spec.data, embedded: isEmbedded, hostGen: isEmbedded ? 1 : 0 }),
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
    if (isEmbedded && activate) {
      inst._hostBind({ gen: 1, checkGen: () => true, isLocked: () => false, expectedHandoff: null })
      inst.onLoad({ mode: 'send-off' })
      inst.onShow()
      inst._hostActivate()
    } else if (!isEmbedded) {
      inst.onLoad({ mode: 'send-off' })
      inst.onShow()
    }
    return inst
  }

  let currentInst = createInstance()

  t.after(() => {
    try {
      spec.lifetimes.detached.call(currentInst)
    } finally {
      clearModeHandoff()
      clearAssistantAuthSession()
      restoreDescriptor(perfSnap)
      restoreDescriptor(wxSnap)
      t.mock.timers.reset()
    }
  })

  return {
    wx,
    spec,
    get inst() { return currentInst },
    detach() { spec.lifetimes.detached.call(currentInst) },
    remount(opts) {
      spec.lifetimes.detached.call(currentInst)
      currentInst = createInstance(opts)
      return currentInst
    },
    advance(ms) {
      nowMono += ms
      t.mock.timers.tick(ms)
    }
  }
}

test('V2-D01: drill.wxml & drill.wxss 3-segment SHA-256 frozen zones, single <wxs>, zero @import', () => {
  const wxml = fs.readFileSync(path.join(DRILL_DIR, 'drill.wxml'), 'utf8')
  const wxss = fs.readFileSync(path.join(DRILL_DIR, 'drill.wxss'), 'utf8')
  const wxmlLines = wxml.split(/\r?\n/)
  const wxssLines = wxss.split(/\r?\n/)

  assert.equal(
    crypto.createHash('sha256').update(wxmlLines.slice(0, 545).join('\n')).digest('hex'),
    '3d879240c185510c9e6637027e75e8cfd99c01eea5c63a337c98d166d8bea735',
    'drill.wxml L1-545 frozen WXS SHA-256 must match baseline'
  )
  assert.equal(
    crypto.createHash('sha256').update(wxmlLines.slice(0, 564).join('\n')).digest('hex'),
    'b98ba1d022ee54d53a0ccb3cd586cc54560bf3e7348ade69656ad37d62766f6d',
    'drill.wxml L1-564 frozen preview SHA-256 must match baseline'
  )
  assert.ok(
    wxmlLines[564].startsWith('<view wx:else class="drill-page '),
    'drill.wxml L565 opening must remain intact with no inserted line after L564'
  )
  assert.equal(
    crypto.createHash('sha256').update(wxssLines.slice(0, 718).join('\n')).digest('hex'),
    'ffab894b3f65535c2c937b037e858dda2586dfecfddcda290362dd63d12f59b5',
    'drill.wxss L1-718 frozen zone SHA-256 must match baseline'
  )
  assert.equal((wxml.match(/<wxs\b/g) || []).length, 1, 'drill.wxml must keep strictly 1 <wxs> tag')
  assert.doesNotMatch(wxss, /@import\b/i, 'drill.wxss must have zero @import directives')
})

test('V2-D02: drill.wxml protected前置 zones, five-zone order, double-guarded v2Info modal, and non-fixed dock', () => {
  const wxml = fs.readFileSync(path.join(DRILL_DIR, 'drill.wxml'), 'utf8')
  const wxss = fs.readFileSync(path.join(DRILL_DIR, 'drill.wxss'), 'utf8')

  const idxNav = wxml.indexOf('<view class="drill-nav"', wxml.indexOf('<view wx:else class="drill-page'))
  const idxBanner = wxml.indexOf('wx:if="{{unsavedBanner}}"')
  const idxLoading = wxml.indexOf('wx:if="{{loadingGuard}}"')
  const idxGuard = wxml.indexOf('wx:elif="{{guardVisible}}"')
  const idxIdleOuter = wxml.indexOf("access === 'allowed' && !modeBlocked && phase === 'IDLE'")
  const idxModeBar = wxml.indexOf('<view class="ta-mode-bar"', idxIdleOuter)
  const idxNotice = wxml.indexOf('wx:if="{{notice}}"', idxModeBar)
  const idxMetaRow = wxml.indexOf('class="drill-top-meta-row"', idxNotice)
  const idxV2Scope = wxml.indexOf('class="drill-v2-config"', idxMetaRow)
  const idxZ1Formula = wxml.indexOf('class="drill-v2-formula"', idxV2Scope)
  const idxZ2Sets = wxml.indexOf('class="drill-card drill-v2-card drill-v2-sets-card"', idxZ1Formula)
  const idxZ3Lanes = wxml.indexOf('class="drill-card drill-v2-card drill-v2-lanes-card"', idxZ2Sets)
  const idxZ5Dock = wxml.indexOf('class="drill-dock drill-v2-dock"', idxZ3Lanes)
  const idxRunning = wxml.indexOf("access === 'allowed' && !modeBlocked && (phase === 'PREPARING'", idxZ5Dock)
  const idxFinished = wxml.indexOf("access === 'allowed' && !modeBlocked && phase === 'FINISHED'", idxRunning)
  const idxAdvSheet = wxml.indexOf('class="drill-overlay drill-v2-adv-overlay"', idxFinished)
  const idxInfoModal = wxml.indexOf('class="drill-overlay drill-v2-info-overlay"', idxAdvSheet)

  assert.ok(idxNav > 0 && idxBanner > idxNav && idxLoading > idxBanner && idxGuard > idxLoading)
  assert.ok(idxIdleOuter > idxGuard && idxModeBar > idxIdleOuter && idxNotice > idxModeBar && idxMetaRow > idxNotice)
  assert.ok(idxV2Scope > idxMetaRow && idxZ1Formula > idxV2Scope && idxZ2Sets > idxZ1Formula)
  assert.ok(idxZ3Lanes > idxZ2Sets && idxZ5Dock > idxZ3Lanes)
  assert.ok(idxRunning > idxZ5Dock && idxFinished > idxRunning && idxAdvSheet > idxFinished && idxInfoModal > idxAdvSheet)

  assert.ok(
    wxml.includes("access === 'allowed' && !modeBlocked && phase === 'IDLE' && !hostPreview && !handoffPreview && v2InfoVisible"),
    'v2Info modal must carry full WXML double guard'
  )
  assert.ok(
    wxml.includes("access === 'allowed' && !modeBlocked && phase === 'IDLE' && !hostPreview && !handoffPreview && advancedOpen && !v2InfoVisible && !periodModalOpen && !distanceModalOpen && !rosterOpen && !historyOpen"),
    'independent advanced bottom sheet must carry full visual mutual-exclusion guard'
  )

  const allRules = parseWxssRules(wxss)
  const dockRules = allRules.filter(r => r.selectors.some(s => s === '.drill-dock' || s.includes('.drill-v2-dock')))
  assert.ok(dockRules.length >= 2)
  for (const rule of dockRules) {
    assert.doesNotMatch(rule.body, /position\s*:\s*fixed/i, 'bottom dock must never use position: fixed')
  }
})

test('V2-D03: drill IDLE config presets use full-width flex-wrap grids with zero horizontal scroll-view', () => {
  const wxml = fs.readFileSync(path.join(DRILL_DIR, 'drill.wxml'), 'utf8')
  const wxss = fs.readFileSync(path.join(DRILL_DIR, 'drill.wxss'), 'utf8')

  const configStart = wxml.indexOf('<view class="drill-v2-config">')
  const dockStart = wxml.indexOf('class="drill-dock drill-v2-dock"')
  const advStart = wxml.indexOf('class="drill-overlay drill-v2-adv-overlay"')
  const infoStart = wxml.indexOf('class="drill-overlay drill-v2-info-overlay"')
  assert.ok(configStart > 0 && dockStart > configStart && advStart > dockStart && infoStart > advStart)
  const configWxml = wxml.slice(configStart, dockStart)
  const advWxml = wxml.slice(advStart, infoStart)
  const combinedConfigWxml = configWxml + '\n' + advWxml

  assert.doesNotMatch(configWxml, /<scroll-view\b|scroll-x/i, 'IDLE config presets must have zero horizontal scroll-view')
  assert.doesNotMatch(advWxml, /scroll-x/i, 'advanced settings bottom sheet must have zero horizontal scroll')
  assert.ok((combinedConfigWxml.match(/drill-v2-pill-grid/g) || []).length >= 10, 'all preset blocks must use drill-v2-pill-grid')
  assert.ok((combinedConfigWxml.match(/drill-v2-field-head/g) || []).length >= 8, 'stacked field headers must precede preset grids')

  const allRules = parseWxssRules(wxss)
  const pillGridRule = allRules.find(r => r.selectors.includes('.drill-v2-pill-grid'))
  assert.ok(pillGridRule, '.drill-v2-pill-grid rule must exist')
  assert.match(pillGridRule.body, /display\s*:\s*flex/i)
  assert.match(pillGridRule.body, /flex-wrap\s*:\s*wrap/i)
  assert.match(pillGridRule.body, /width\s*:\s*100%/i)
  assert.match(pillGridRule.body, /box-sizing\s*:\s*border-box/i)
  assert.doesNotMatch(pillGridRule.body, /overflow-x\s*:\s*(?:auto|scroll)/i)

  // Single-row quick presets hide 400m & 02:30 (150000ms) at view layer while keeping core presets intact.
  assert.deepEqual([...DrillConfig.DISTANCE_PRESETS], [null, 25, 50, 100, 200, 400])
  assert.deepEqual([...DrillConfig.PERIOD_PRESETS_MS], [45000, 60000, 90000, 105000, 120000, 150000])

  const visibleDistances = DrillConfig.DISTANCE_PRESETS.filter(d => d !== 400)
  assert.deepEqual(visibleDistances, [null, 25, 50, 100, 200], 'quick distance row displays 5 presets + 自定义 = 6 pills')
  const visiblePeriods = DrillConfig.PERIOD_PRESETS_MS.filter(ms => ms !== 150000)
  assert.deepEqual(visiblePeriods, [45000, 60000, 90000, 105000, 120000], 'quick period row displays 5 pills excluding 02:30')

  assert.match(configWxml, /wx:if="\{\{v2CustomDistanceActive\}\}"[^>]*>当前 \{\{idleConfig\.activeSet\.distanceMeters\}\}m<\/text>/)
  assert.match(configWxml, /class="drill-pills drill-v2-pill-grid drill-v2-dist-grid"/)
  assert.match(configWxml, /<block wx:for="\{\{idleConfig\.presets\.distance\}\}" wx:key="value">[\s\S]*?<button wx:if="\{\{item\.value !== 400\}\}"[\s\S]*?drill-v2-dist-pill[\s\S]*?bindtap="onSetDistance"/)
  assert.match(configWxml, /class="drill-pill drill-v2-pill drill-v2-dist-pill \{\{v2CustomDistanceActive \? 'drill-pill-active' : ''\}\}" bindtap="onOpenDistanceModal">[\s\S]*?自定义[\s\S]*?<\/button>/)
  assert.match(configWxml, /class="drill-pills drill-v2-pill-grid drill-v2-period-grid"/)
  assert.match(configWxml, /<block wx:for="\{\{idleConfig\.presets\.period\}\}" wx:key="value">[\s\S]*?<button wx:if="\{\{item\.value !== 150000\}\}"[\s\S]*?drill-v2-period-pill[\s\S]*?bindtap="onSetPeriod"/)
  assert.match(advWxml, /class="drill-v2-more-badge \{\{v2MoreIsDefault \? 'drill-v2-more-badge-default' : 'drill-v2-more-badge-custom'\}\}">\{\{v2MoreSummary\}\}<\/text>/)

  const distPillRule = allRules.find(r => r.selectors.includes('.drill-v2-config .drill-v2-dist-pill'))
  const periodPillRule = allRules.find(r => r.selectors.includes('.drill-v2-config .drill-v2-period-pill'))
  assert.ok(distPillRule && periodPillRule, 'compact single-row pill rules must exist for distance and period')
  for (const [name, rule] of [['.drill-v2-dist-pill', distPillRule], ['.drill-v2-period-pill', periodPillRule]]) {
    assert.match(rule.body, /flex\s*:\s*1\s+1\s+0/i, `${name} must use flex: 1 1 0 for equal-width single row`)
    assert.match(rule.body, /min-width\s*:\s*0/i, `${name} must allow shrinking inside single row`)
    assert.match(rule.body, /white-space\s*:\s*nowrap/i, `${name} must not wrap text internally`)
    assert.match(rule.body, /box-sizing\s*:\s*border-box/i, `${name} must use border-box`)
  }
})

test('V2-D04: poolside wet-hand >=44px touch targets and >=50px start CTA in drill.wxss', () => {
  const wxss = fs.readFileSync(path.join(DRILL_DIR, 'drill.wxss'), 'utf8')
  const allRules = parseWxssRules(wxss)

  const min44Selectors = [
    '.drill-v2-config .drill-chip-btn',
    '.drill-v2-config .drill-v2-more-btn',
    '.drill-v2-config .drill-v2-menu-item',
    '.drill-v2-stagger-row .drill-chip-btn',
    '.drill-v2-config .drill-step-btn',
    '.drill-v2-config .drill-v2-period-step',
    '.drill-v2-config .drill-period-trigger',
    '.drill-v2-config .drill-pill',
    '.drill-v2-config .drill-v2-dist-pill',
    '.drill-v2-config .drill-v2-period-pill',
    '.drill-v2-config .drill-lane-tab',
    '.drill-v2-config .drill-slot-chip',
    '.drill-v2-config .drill-override-chip',
    '.drill-v2-dock .drill-v2-adv-btn',
    '.drill-v2-adv-sheet .drill-v2-adv-close',
    '.drill-v2-config .drill-link-btn',
    '.drill-page .drill-v2-info-btn',
    '.drill-v2-modal .drill-distance-input',
    '.drill-v2-modal .drill-search-input',
    '.drill-v2-modal .drill-chip-btn',
    '.drill-v2-info-dialog .drill-v2-info-close',
    '.drill-v2-info-dialog .drill-v2-info-confirm'
  ]
  for (const sel of min44Selectors) {
    const matched = allRules.filter(r => r.selectors.includes(sel))
    assert.ok(matched.length > 0, `expected rule for ${sel}`)
    const m = matched.map(r => r.body.match(/min-height\s*:\s*(\d+(?:\.\d+)?)px/i)).find(Boolean)
    assert.ok(m, `${sel} must declare min-height in px`)
    assert.ok(Number(m[1]) >= 44, `${sel} min-height must be >= 44px, got ${m[1]}px`)
    assert.ok(matched.some(r => /box-sizing\s*:\s*border-box/i.test(r.body)), `${sel} must set box-sizing: border-box`)
  }

  for (const narrowSel of ['.drill-v2-config .drill-step-btn', '.drill-v2-stagger-row .drill-chip-btn', '.drill-page .drill-v2-info-btn']) {
    const matched = allRules.filter(r => r.selectors.includes(narrowSel))
    const mw = matched.map(r => r.body.match(/min-width\s*:\s*(\d+(?:\.\d+)?)px/i)).find(Boolean)
    assert.ok(mw && Number(mw[1]) >= 44, `${narrowSel} must declare min-width >= 44px`)
  }

  const ctaRule = allRules.find(r => r.selectors.includes('.drill-v2-dock .drill-primary-btn'))
  assert.ok(ctaRule, '.drill-v2-dock .drill-primary-btn rule must exist')
  const ctaHeight = ctaRule.body.match(/min-height\s*:\s*(\d+(?:\.\d+)?)px/i)
  assert.ok(ctaHeight && Number(ctaHeight[1]) >= 50, 'start CTA min-height must be >= 50px')
})

test('V2-D05: exact 3 #1769BF switches, verbatim stagger structure, zero nested buttons, and preserved contracts', () => {
  const wxml = fs.readFileSync(path.join(DRILL_DIR, 'drill.wxml'), 'utf8')

  const switches = wxml.match(/<switch\b[^>]*>/g) || []
  assert.equal(switches.length, 3, 'drill.wxml must have strictly 3 <switch> tags')
  for (const sw of switches) assert.match(sw, /color="#1769BF"/)

  assert.ok(wxml.includes('<button class="drill-chip-btn" data-delta="-1000" bindtap="onAdjustStagger">-1s</button>'))
  assert.ok(wxml.includes('<text class="drill-step-val drill-stagger-val drill-num">{{idleConfig.activeLane.staggerText}}</text>'))
  assert.ok(wxml.includes('<button class="drill-chip-btn" data-delta="1000" bindtap="onAdjustStagger">+1s</button>'))

  let depth = 0
  for (const tok of wxml.matchAll(/<(\/?)button\b/g)) {
    if (tok[1] === '/') depth--
    else {
      assert.equal(depth, 0, 'nested <button> is strictly forbidden')
      depth++
    }
  }
  assert.equal(depth, 0)

  assert.ok(wxml.includes('各道单独包干'))
  assert.equal(wxml.includes('差异周期'), false)
  assert.ok(wxml.includes('bindtap="onSetTouchMode"'))
  assert.ok(wxml.includes('按道独立触壁'))
  assert.ok(wxml.includes('全池智能跟拍'))
  assert.ok(wxml.includes('锁定焦点道'))
  assert.ok(wxml.includes('wx:if="{{idleConfig.laneCount >= 2}}"'))
  assert.ok(wxml.includes('value="{{distanceInput}}"'))
  assert.ok(wxml.includes('value="{{rosterQuery}}"'))
  assert.ok(wxml.includes('{{item.displayLabel}}'))
  assert.equal(/\{\{item\.slotNo\}\}号\s+\{\{item\.name\}\}/.test(wxml), false)
})

function computeWxssSpecificity(selector) {
  let ids = 0
  let classes = 0
  let tags = 0
  let s = selector.trim()
  s = s.replace(/:(where|not|is|has)\(([^()]*)\)/gi, (_, fn, inner) => {
    if (fn.toLowerCase() !== 'where') {
      let best = [0, 0, 0]
      for (const part of inner.split(',')) {
        if (!part.trim()) continue
        const sp = computeWxssSpecificity(part)
        if (compareWxssSpecificity(sp, best) > 0) best = sp
      }
      ids += best[0]
      classes += best[1]
      tags += best[2]
    }
    return ''
  })
  const pseudoElems = s.match(/::[a-zA-Z0-9_-]+/g) || []
  tags += pseudoElems.length
  s = s.replace(/::[a-zA-Z0-9_-]+/g, '')
  const attrs = s.match(/\[[^\]]*\]/g) || []
  classes += attrs.length
  s = s.replace(/\[[^\]]*\]/g, '')
  const idMatches = s.match(/#[a-zA-Z0-9_-]+/g) || []
  ids += idMatches.length
  s = s.replace(/#[a-zA-Z0-9_-]+/g, '')
  const pseudoClasses = s.match(/:[a-zA-Z0-9_-]+(?:\([^)]*\))?/g) || []
  classes += pseudoClasses.length
  s = s.replace(/:[a-zA-Z0-9_-]+(?:\([^)]*\))?/g, '')
  const classMatches = s.match(/\.[a-zA-Z0-9_-]+/g) || []
  classes += classMatches.length
  s = s.replace(/\.[a-zA-Z0-9_-]+/g, '')
  const remainingTags = s.split(/[\s>+~]+/).map(t => t.trim()).filter(t => t && t !== '*')
  tags += remainingTags.length
  return [ids, classes, tags]
}

function compareWxssSpecificity(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] - b[i]
  }
  return 0
}

test('V2-D06: 4 static + >=17 dynamic disabled buttons and high-specificity gray disabled fallback over red danger border', () => {
  const wxml = fs.readFileSync(path.join(DRILL_DIR, 'drill.wxml'), 'utf8')
  const wxss = fs.readFileSync(path.join(DRILL_DIR, 'drill.wxss'), 'utf8')

  const previewBlock = wxml.slice(wxml.indexOf('</wxs>') + 6).match(/^\s*<view wx:if="\{\{[^"]+\}\}" class="drill-page">([\s\S]*?)<view wx:else class="drill-page /)
  assert.ok(previewBlock)
  const disabledButtons = (wxml.match(/<button\b(?:[^">]|"[^"]*")*>/g) || []).filter(tag => /\bdisabled=/.test(tag))
  let staticCount = 0
  let dynamicCount = 0
  for (const tag of disabledButtons) {
    const cond = tag.match(/\bdisabled="\{\{(.+?)\}\}"/)?.[1]
    const cls = tag.match(/\bclass="([^\s"]+)/)?.[1]
    assert.ok(cond && cls)
    if (cond === 'true') {
      assert.ok(previewBlock[1].includes(tag))
      staticCount++
    } else {
      const disabledCls = {
        'drill-lane-pad': 'drill-lane-pad-disabled',
        'drill-reassign-card': 'drill-reassign-card-disabled',
        'drill-primary-pad': 'drill-pad-disabled'
      }[cls] || 'drill-action-disabled'
      assert.ok(tag.includes("{{" + cond + " ? '" + disabledCls + "' : ''}}"), tag)
      dynamicCount++
    }
  }
  assert.equal(staticCount, 4)
  assert.ok(dynamicCount >= 17)

  // Parse appended V2 block from drill.wxss and verify all non-disabled danger selectors stay <= (0,2,0)
  // and strictly below the high-specificity (0,4,0) disabled fallback rule that follows them.
  const appendedWxss = wxss.split(/\r?\n/).slice(2252).join('\n')
  const v2Rules = parseWxssRules(appendedWxss)
  const dangerEntries = []
  for (let ruleIdx = 0; ruleIdx < v2Rules.length; ruleIdx++) {
    for (const sel of v2Rules[ruleIdx].selectors) {
      if (/danger/i.test(sel) && !/disabled/i.test(sel)) {
        dangerEntries.push({ ruleIdx, selector: sel })
      }
    }
  }
  assert.ok(dangerEntries.length > 0, 'parsed V2 non-disabled danger selector set must be non-empty')
  assert.ok(
    dangerEntries.some((e) => /\.drill-v2-danger(?![\w-])/.test(e.selector)),
    'parsed V2 danger selectors must include .drill-v2-danger'
  )

  const fallbackIdx = v2Rules.findIndex(r =>
    r.selectors.some(sel => sel.includes('.drill-v2-config') && sel.includes('.drill-action-disabled'))
  )
  assert.ok(fallbackIdx >= 0, 'high-specificity V2 disabled fallback rule must exist in appended V2 block')
  const fallbackRule = v2Rules[fallbackIdx]
  const fallbackSelectors = fallbackRule.selectors.filter(sel => sel.includes('.drill-action-disabled'))
  assert.ok(fallbackSelectors.length > 0, 'disabled fallback rule must contain .drill-action-disabled selectors')
  for (const fbSel of fallbackSelectors) {
    assert.deepEqual(
      computeWxssSpecificity(fbSel),
      [0, 4, 0],
      `disabled fallback selector ${fbSel} must have specificity (0,4,0)`
    )
  }
  const configFallbackSpec = computeWxssSpecificity(
    fallbackSelectors.find(sel => sel.includes('.drill-v2-config'))
  )
  assert.deepEqual(configFallbackSpec, [0, 4, 0])

  for (const entry of dangerEntries) {
    const spec = computeWxssSpecificity(entry.selector)
    assert.ok(
      compareWxssSpecificity(spec, [0, 2, 0]) <= 0,
      `non-disabled danger selector ${entry.selector} specificity (${spec.join(',')}) must be <= (0,2,0)`
    )
    assert.ok(
      compareWxssSpecificity(spec, configFallbackSpec) < 0,
      `non-disabled danger selector ${entry.selector} specificity (${spec.join(',')}) must be < fallback (${configFallbackSpec.join(',')})`
    )
    assert.ok(
      fallbackIdx > entry.ruleIdx,
      `disabled fallback must follow non-disabled danger selector ${entry.selector}`
    )
  }

  assert.match(fallbackRule.body, /background\s*:\s*#e5edf4/i)
  assert.match(fallbackRule.body, /border-color\s*:\s*#d5e0ec/i)
  assert.match(fallbackRule.body, /color\s*:\s*#516176/i)
  assert.match(fallbackRule.body, /box-shadow\s*:\s*none/i)
  assert.doesNotMatch(fallbackRule.body, /!important/i)

  // Selected states must appear after base states in appended V2 section.
  const v2StartIdx = wxss.indexOf('.drill-v2-config .drill-pill ')
  const pillActiveIdx = wxss.indexOf('.drill-v2-config .drill-pill-active')
  assert.ok(pillActiveIdx > v2StartIdx)
  assert.ok(pillActiveIdx > wxss.indexOf('.drill-v2-config .drill-v2-dist-pill'))
  assert.ok(pillActiveIdx > wxss.indexOf('.drill-v2-config .drill-v2-period-pill'))
  assert.ok(wxss.indexOf('.drill-v2-config .drill-v2-rest-active') > pillActiveIdx)
  assert.ok(wxss.indexOf('.drill-v2-config .drill-lane-tab-active') > wxss.indexOf('.drill-v2-config .drill-lane-tab '))
  assert.ok(wxss.indexOf('.drill-v2-config .drill-slot-bound') > wxss.indexOf('.drill-v2-config .drill-slot-chip'))
  assert.ok(wxss.indexOf('.drill-v2-config .drill-override-active') > wxss.indexOf('.drill-v2-config .drill-override-chip'))

  // Advanced status badge: neutral light-gray static default tag vs light-blue custom emphasis tag.
  const moreBadgeRule = v2Rules.find(r => r.selectors.includes('.drill-v2-more-badge'))
  const moreDefaultRule = v2Rules.find(r => r.selectors.includes('.drill-v2-more-badge-default'))
  const moreCustomRule = v2Rules.find(r => r.selectors.includes('.drill-v2-more-badge-custom'))
  assert.ok(moreBadgeRule && moreDefaultRule && moreCustomRule, 'more badge default/custom rules must exist')
  assert.doesNotMatch(moreDefaultRule.body, /#1565D8|#EAF2FE/i, 'default badge must use neutral gray rather than interactive blue')
  assert.match(moreDefaultRule.body, /background\s*:\s*#F1F5F9/i)
  assert.match(moreDefaultRule.body, /color\s*:\s*#3E4E66/i)
  assert.match(moreCustomRule.body, /color\s*:\s*#1565D8/i)
  assert.match(moreCustomRule.body, /background\s*:\s*#EAF2FE/i)
  assert.ok(wxss.indexOf('.drill-v2-more-badge-custom') > wxss.indexOf('.drill-v2-more-badge-default'))
})

test('V2-D07: full static redlines and zero public version strings in drill.wxml, drill.wxss, and tips', () => {
  const wxml = fs.readFileSync(path.join(DRILL_DIR, 'drill.wxml'), 'utf8')
  const wxss = fs.readFileSync(path.join(DRILL_DIR, 'drill.wxss'), 'utf8')
  const appendedWxss = wxss.split(/\r?\n/).slice(2252).join('\n')

  assert.deepEqual(findDisallowedComponentSelectors(wxss), [], 'drill.wxss must have 0 tag/ID/attribute/universal selectors')
  assert.doesNotMatch(wxss, /monospace/i)
  assert.doesNotMatch(appendedWxss, /!important/i)
  assert.doesNotMatch(appendedWxss, /\.drill-num\b/, 'appended styles must not override .drill-num base rule')

  for (const [name, content] of [['drill.wxml', wxml], ['drill.wxss', wxss]]) {
    for (const hex of UX2_FORBIDDEN_HEX) {
      assert.doesNotMatch(content, hex, `${name} must not contain UX-2 forbidden color ${hex}`)
    }
    assert.doesNotMatch(content, /<svg\b/i, `${name} must not contain bare <svg>`)
    assert.doesNotMatch(content, /data:image/i, `${name} must not contain data:image`)
    assert.doesNotMatch(content, /https?:\/\//i, `${name} must not contain external URLs`)
    assert.doesNotMatch(content, /url\s*\(/i, `${name} must not contain CSS url()`)
    assert.doesNotMatch(content, /pages-next/i, `${name} must not reference pages-next`)
  }
  assert.doesNotMatch(appendedWxss, /v2\.2|v2\.0\.|v1\./i)
  assert.doesNotMatch(wxml, /<text\b[^>]*\bselectable\b/)

  // Illegal WXML expressions outside <wxs>.
  const templateBody = wxml.slice(wxml.indexOf('</wxs>') + 6)
  for (const m of templateBody.matchAll(/\{\{([\s\S]*?)\}\}/g)) {
    const expr = m[1]
    const exprNoStrings = expr.replace(/'[^']*'/g, "''")
    assert.doesNotMatch(exprNoStrings, /\bMath\./, `illegal Math.* in WXML: ${expr}`)
    assert.doesNotMatch(exprNoStrings, /\*\*/, `illegal ** in WXML: ${expr}`)
    assert.doesNotMatch(exprNoStrings, /(?:^|[^&])&(?!&)|(?:^|[^|])\|(?!\|)|[\^~]|<<|>>/, `illegal bitwise op in WXML: ${expr}`)
  }

  // Visible text in drill.wxml and tips must never expose version numbers or V2 labels.
  const strippedText = templateBody
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(?:[^'">]|"[^"]*"|'[^']*')*>/g, '\n')
  const visibleTexts = strippedText.split(/\r?\n/).map(s => s.trim()).filter(Boolean)
  assert.ok(visibleTexts.length > 0)
  for (const text of visibleTexts) {
    const literalOnly = text.replace(/\{\{[\s\S]*?\}\}/g, '')
    assert.doesNotMatch(literalOnly, /\bV2\b|v2\.2|v2\.0\.|v1\./i, `visible copy must not expose version label: ${text}`)
  }

  const { getDrillV2Tip } = drillPageDef._v2Helpers
  for (const key of ['drillCore', 'stagger', 'advanced']) {
    const tip = getDrillV2Tip(key)
    assert.ok(tip && tip.title && tip.lines.length >= 2)
    const joined = tip.title + '\n' + tip.lines.join('\n')
    assert.doesNotMatch(joined, /\bV2\b|v2\.2|v2\.0\.|v1\./i)
  }
  assert.equal(getDrillV2Tip('unknown'), null)
  assert.equal(getDrillV2Tip(''), null)
  assert.equal(getDrillV2Tip(null), null)
})

test('V2-D08: buildDrillV2Formula full matrix, millisecond precision, real swimmer sum, overrides, and malformed-input resilience', () => {
  const { buildDrillV2Formula } = drillPageDef._v2Helpers

  // 1. Default single set.
  const def = DrillConfig.createDefaultConfig()
  const fDef = buildDrillV2Formula(def, { activeSetIndex: 0 })
  assert.equal(fDef.formulaMain, '50m × 10趟 · 每 01:30 出发')
  assert.equal(fDef.formulaMeta, '1道 · 4人')

  // 2. Infinite reps with distance.
  const infCfg = DrillConfig.updateSet(def, 0, { repetitions: null })
  const fInf = buildDrillV2Formula(infCfg, { activeSetIndex: 0 })
  assert.equal(fInf.formulaMain, '50m · 无限趟 · 每 01:30 出发')

  // 3. No distance (finite & infinite).
  const noDist = DrillConfig.updateSet(def, 0, { distanceMeters: null })
  assert.equal(buildDrillV2Formula(noDist, { activeSetIndex: 0 }).formulaMain, '10趟 · 每 01:30 出发')
  const noDistInf = DrillConfig.updateSet(noDist, 0, { repetitions: null })
  assert.equal(buildDrillV2Formula(noDistInf, { activeSetIndex: 0 }).formulaMain, '无限趟 · 每 01:30 出发')

  // 4. Custom millisecond period preserved without rounding (87550ms -> 01:27.550).
  const msCfg = DrillConfig.updateSet(def, 0, { periodMs: 87550 })
  assert.equal(buildDrillV2Formula(msCfg, { activeSetIndex: 0 }).formulaMain, '50m × 10趟 · 每 01:27.550 出发')

  // 5. Multi-set rest semantics (30s, 0=无休整, null=手动继续, last set never implies next-set rest).
  let multi = DrillConfig.addSet(def, 0)
  multi = DrillConfig.updateSet(multi, 0, { restMs: 30000 })
  const fS1 = buildDrillV2Formula(multi, { activeSetIndex: 0 })
  assert.equal(fS1.formulaMain, '第1/2组 · 50m × 10趟 · 每 01:30 出发')
  assert.match(fS1.formulaMeta, /组间休整 30s/)

  const multiZero = DrillConfig.updateSet(multi, 0, { restMs: 0 })
  assert.match(buildDrillV2Formula(multiZero, { activeSetIndex: 0 }).formulaMeta, /组间无休整/)

  const multiManual = DrillConfig.updateSet(multi, 0, { restMs: null })
  assert.match(buildDrillV2Formula(multiManual, { activeSetIndex: 0 }).formulaMeta, /组间手动继续/)

  const fLast = buildDrillV2Formula(multi, { activeSetIndex: 1 })
  assert.equal(fLast.formulaMain, '第2/2组 · 50m × 10趟 · 每 01:30 出发')
  assert.match(fLast.formulaMeta, /最后一组/)
  assert.doesNotMatch(fLast.formulaMeta, /组间休整|组间无休整|组间手动继续/)

  // 6. Multi-lane true sum across unequal lanes; incomplete multi-lane NEVER multiplies single-lane count.
  let unequal = DrillConfig.addLane(def, 1)
  unequal = DrillConfig.updateLaneSettings(unequal, 2, { swimmerCount: 3 })
  unequal = DrillConfig.addLane(unequal, 2)
  unequal = DrillConfig.updateLaneSettings(unequal, 3, { swimmerCount: 5 })
  const fUnequal = buildDrillV2Formula(unequal, { activeSetIndex: 0 })
  assert.equal(fUnequal.totalSwimmers, 12)
  assert.equal(fUnequal.formulaMeta, '3道 · 12人')

  const fIncomplete = buildDrillV2Formula(
    { lanes: [{ laneNo: 1, swimmerCount: 4 }, { laneNo: 2 }, { laneNo: 3 }], sets: def.sets },
    { laneCount: 3, activeLane: { swimmerCount: 4 }, activeSetIndex: 0 }
  )
  assert.equal(fIncomplete.totalSwimmers, null)
  assert.equal(fIncomplete.formulaMeta, '3道 · 人数未知')
  assert.doesNotMatch(fIncomplete.formulaMeta, /12人/)

  // 7. Overrides: period-only vs mixed non-period, plus empty {} and non-existent lane filtering.
  const twoLane = DrillConfig.addLane(def, 1)
  const periodOv = DrillConfig.setLaneOverride(twoLane, 0, 2, { periodMs: 60000 })
  const fPeriodOv = buildDrillV2Formula(periodOv, { activeSetIndex: 0 })
  assert.equal(fPeriodOv.formulaMain, '50m × 10趟 · 默认每 01:30 出发')
  assert.match(fPeriodOv.formulaMeta, /单独包干 2道01:00/)

  const mixedOv = structuredClone(twoLane)
  mixedOv.sets[0].laneOverrides = { '1': {}, '2': { periodMs: 60000, repetitions: 8 }, '5': { periodMs: 45000 } }
  const fMixedOv = buildDrillV2Formula(mixedOv, { activeSetIndex: 0 })
  assert.equal(fMixedOv.formulaMain, '50m × 10趟 · 默认每 01:30 出发（含分道配置）')
  assert.match(fMixedOv.formulaMeta, /分道配置 2道/)
  assert.doesNotMatch(fMixedOv.formulaMeta, /1道|5道/)

  const emptyAndGhostOv = structuredClone(twoLane)
  emptyAndGhostOv.sets[0].laneOverrides = { '1': {}, '4': { periodMs: 45000 } }
  const fGhost = buildDrillV2Formula(emptyAndGhostOv, { activeSetIndex: 0 })
  assert.equal(fGhost.formulaMain, '50m × 10趟 · 每 01:30 出发')
  assert.equal(fGhost.hasActiveOverrides, false)

  // 8. Never fabricate total duration / ETA / version copy.
  for (const res of [fDef, fInf, fS1, fLast, fUnequal, fPeriodOv, fMixedOv]) {
    assert.doesNotMatch(JSON.stringify(res), /预计|总时长|游进时长|完成时间|≈|\bV2\b|v2\.2/)
  }

  // 9. Malformed input crash resistance & P1-02 / P2-02 missing-lanes / invalid activeLane.swimmerCount unknown-count fallback.
  const validSingleActive = buildDrillV2Formula({}, { activeLane: { swimmerCount: 4 } })
  assert.equal(validSingleActive.totalSwimmers, 4)
  assert.equal(validSingleActive.formulaMeta, '1道 · 4人')

  for (const [cfgIn, idleIn] of [
    [{}, {}],
    [{}, undefined],
    [{ sets: def.sets }, {}],
    [{ lanes: [], sets: def.sets }, {}]
  ]) {
    assert.doesNotThrow(() => {
      const missingRes = buildDrillV2Formula(cfgIn, idleIn)
      assert.equal(missingRes.totalSwimmers, null)
      assert.ok(missingRes.formulaMeta.includes('人数未知'), `expected 人数未知, got ${missingRes.formulaMeta}`)
      assert.equal(missingRes.formulaMeta.includes('0人'), false, `must never fabricate 0人: ${missingRes.formulaMeta}`)
    })
  }

  const malformed = [null, undefined, ' ', '', [], true, false, NaN, Infinity, { toString: null }]
  for (const bad of malformed) {
    assert.doesNotThrow(() => {
      const bothBad = buildDrillV2Formula(bad, bad)
      assert.equal(bothBad.totalSwimmers, null)
      assert.ok(bothBad.formulaMeta.includes('人数未知'))
      assert.equal(bothBad.formulaMeta.includes('0人'), false)

      const missingLanesBadActive = buildDrillV2Formula({}, { activeLane: { swimmerCount: bad } })
      assert.equal(missingLanesBadActive.totalSwimmers, null)
      assert.ok(
        missingLanesBadActive.formulaMeta.includes('人数未知'),
        `missing lanes + malformed activeLane.swimmerCount must show 人数未知, got ${missingLanesBadActive.formulaMeta}`
      )
      assert.equal(
        missingLanesBadActive.formulaMeta.includes('0人'),
        false,
        `missing lanes + malformed activeLane.swimmerCount must never output 0人: ${missingLanesBadActive.formulaMeta}`
      )

      const res = buildDrillV2Formula({
        lanes: [{ laneNo: 1, swimmerCount: bad }],
        sets: [{ setNo: 1, distanceMeters: bad, repetitions: bad, periodMs: bad, restMs: bad, laneOverrides: { '1': { periodMs: bad }, 'bad': bad } }]
      }, { activeSetIndex: bad, laneCount: bad })
      assert.equal(typeof res.formulaMain, 'string')
      assert.equal(typeof res.formulaMeta, 'string')
      assert.equal(res.totalSwimmers, null)
      assert.ok(res.formulaMeta.includes('人数未知'))
      assert.equal(res.formulaMeta.includes('0人'), false)
      assert.doesNotMatch(res.formulaMain, /0m|NaN|undefined/)
    })
  }
})

test('V2-D09: buildDrillV2Summaries override summary covers active set, other sets, non-period fields, and ghost filtering', () => {
  const { buildDrillV2Summaries } = drillPageDef._v2Helpers
  const base = DrillConfig.addLane(DrillConfig.createDefaultConfig(), 1)
  let twoSets = DrillConfig.addSet(base, 0)

  // 1. No overrides -> empty string.
  assert.equal(buildDrillV2Summaries(twoSets, { activeSetIndex: 0 }).overrideSummary, '')

  // 2. Active set period-only override.
  const s1Period = DrillConfig.setLaneOverride(twoSets, 0, 2, { periodMs: 87550 })
  assert.equal(buildDrillV2Summaries(s1Period, { activeSetIndex: 0 }).overrideSummary, '本组覆盖：2道 01:27.550')

  // 3. Other set override when active set has none (viewing set 2 while set 1 has override).
  assert.equal(buildDrillV2Summaries(s1Period, { activeSetIndex: 1 }).overrideSummary, '其他组覆盖：第1组(2道 01:27.550)')

  // 4. Both active set mixed non-period override AND other set override.
  const both = structuredClone(s1Period)
  both.sets[1].laneOverrides = {
    '1': {},
    '2': { distanceMeters: 100, repetitions: 6, restMs: 0 },
    '4': { periodMs: 45000 }
  }
  const sumBoth = buildDrillV2Summaries(both, { activeSetIndex: 1 })
  assert.equal(sumBoth.overrideSummary, '本组覆盖：2道(100m/6趟/休整无休整)；其他组：第1组(2道 01:27.550)')

  // 5. Empty & non-existent lane overrides only -> filtered to ''.
  const ghostOnly = structuredClone(twoSets)
  ghostOnly.sets[0].laneOverrides = { '1': {}, '3': { periodMs: 60000 } }
  ghostOnly.sets[1].laneOverrides = { '2': { periodMs: ' ' } }
  assert.equal(buildDrillV2Summaries(ghostOnly, { activeSetIndex: 0 }).overrideSummary, '')
})

test('V2-D10: 8 advanced settings 标准配置/已自定义 summary, 400m custom highlight, 02:30 wheel/+5s, validation auto-expand, and dock blocked reason', async t => {
  const { buildDrillV2Summaries, isDrillV2CustomDistance } = drillPageDef._v2Helpers

  // 0. Custom distance highlight helper treats 400m and arbitrary non-quick distances as custom while keeping 不填/25/50/100/200 as quick presets.
  for (const quickDist of [null, 25, 50, 100, 200]) {
    assert.equal(isDrillV2CustomDistance(quickDist), false, `quick distance ${quickDist} must not trigger custom highlight`)
  }
  for (const customDist of [400, 75, 150, 800, 1500]) {
    assert.equal(isDrillV2CustomDistance(customDist), true, `distance ${customDist}m must trigger custom highlight`)
  }

  // 1. All 8 advanced settings non-default detection (single-lane & multi-lane touchMode) + 标准配置/已自定义 semantics.
  const singleDef = DrillConfig.createDefaultConfig()
  const singleDefRes = buildDrillV2Summaries(singleDef, { laneCount: 1, audio: { touchMode: 'single_all' } })
  assert.equal(singleDefRes.moreSummary, '标准配置')
  assert.equal(singleDefRes.moreIsDefault, true)
  const singleModRes = buildDrillV2Summaries(singleDef, { laneCount: 1, audio: { touchMode: 'focus_lane' } })
  assert.equal(singleModRes.moreIsDefault, false)
  assert.match(singleModRes.moreSummary, /^已自定义 · .*锁定焦点道/)

  const multiDef = DrillConfig.addLane(singleDef, 1)
  const multiDefRes = buildDrillV2Summaries(multiDef, { laneCount: 2, audio: { touchMode: 'per_lane' } })
  assert.equal(multiDefRes.moreSummary, '标准配置')
  assert.equal(multiDefRes.moreIsDefault, true)
  const multiModRes = buildDrillV2Summaries(multiDef, { laneCount: 2, audio: { touchMode: 'single_all' } })
  assert.equal(multiModRes.moreIsDefault, false)
  assert.match(multiModRes.moreSummary, /^已自定义 · .*全池智能跟拍/)

  const allModified = {
    ...multiDef,
    countdownSec: 5,
    readyCue: false,
    staggerCueMode: 'silent',
    announceScore: false,
    multiLaneSoundPolicy: 'all',
    setSyncMode: 'independent',
    touchScope: 'focus_lane',
    graceMs: null
  }
  const modRes = buildDrillV2Summaries(allModified, { laneCount: 2, audio: { touchMode: 'focus_lane' } })
  assert.equal(modRes.moreIsDefault, false)
  assert.ok(modRes.moreSummary.startsWith('已自定义 · '), `expected 已自定义 prefix, got ${modRes.moreSummary}`)
  for (const token of ['锁定焦点道', '准备5s', '准备音关', '静音仅光效', '报时关', '多道全发声', '各道独立衔接', '不限宽限']) {
    assert.ok(modRes.moreSummary.includes(token), `moreSummary missing ${token}: ${modRes.moreSummary}`)
  }

  // 2. Runtime: 标准配置/已自定义 reactive badge, 400m custom highlight & persisted recovery, 02:30 via +5s & wheel, and validation auto-expand.
  const env = mountDrillV2(t)
  await flushAll()
  let { inst } = env
  assert.equal(inst.data.advancedOpen, false)
  assert.equal(inst.data.v2MoreSummary, '标准配置')
  assert.equal(inst.data.v2MoreIsDefault, true)
  assert.equal(inst.data.v2CustomDistanceActive, false)
  assert.equal(inst.data.v2StartBlockedReason, '')

  // Modifying advanced items flips badge to 已自定义 · ... (light-blue state) and restoring flips back to 标准配置 (neutral gray state).
  inst.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 5 } } })
  inst.onToggleSwitch({ currentTarget: { dataset: { field: 'readyCue' } }, detail: { value: false } })
  assert.equal(inst.data.v2MoreIsDefault, false)
  assert.equal(inst.data.v2MoreSummary, '已自定义 · 准备5s · 准备音关')
  inst.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 3 } } })
  inst.onToggleSwitch({ currentTarget: { dataset: { field: 'readyCue' } }, detail: { value: true } })
  assert.equal(inst.data.v2MoreIsDefault, true)
  assert.equal(inst.data.v2MoreSummary, '标准配置')

  // Entering 400 via custom distance modal highlights 自定义 button (v2CustomDistanceActive=true) with no unhighlighted floating state.
  inst.onOpenDistanceModal()
  inst.onDistanceInput({ detail: { value: '400' } })
  inst.onConfirmDistanceModal()
  assert.equal(inst.data.idleConfig.activeSet.distanceMeters, 400)
  assert.equal(inst.data.v2CustomDistanceActive, true)
  assert.ok(inst.data.v2FormulaMain.includes('400m'))

  // Restoring historical 400m config from persisted preferences keeps 自定义 highlighted immediately after remount.
  inst = env.remount({ isEmbedded: true, activate: true })
  await flushAll()
  assert.equal(inst.data.idleConfig.activeSet.distanceMeters, 400)
  assert.equal(inst.data.v2CustomDistanceActive, true, 'restored 400m config must highlight 自定义 button')

  // Switching back to a visible quick preset (50m) clears v2CustomDistanceActive.
  inst.onSetDistance({ currentTarget: { dataset: { value: 50 } } })
  assert.equal(inst.data.idleConfig.activeSet.distanceMeters, 50)
  assert.equal(inst.data.v2CustomDistanceActive, false)

  // 02:30 (150000ms) remains fully settable via +5s stepper and period wheel picker modal.
  inst.onSetPeriod({ currentTarget: { dataset: { value: 120000 } } })
  for (let i = 0; i < 6; i++) {
    inst.onAdjustPeriod({ currentTarget: { dataset: { delta: 5000 } } })
  }
  assert.equal(inst.data.idleConfig.activeSet.periodMs, 150000)
  assert.ok(inst.data.v2FormulaMain.includes('每 02:30 出发'))

  inst.onSetPeriod({ currentTarget: { dataset: { value: 90000 } } })
  inst.onOpenPeriodModal({ currentTarget: { dataset: { target: 'set' } } })
  inst.onPeriodPickerChange({ detail: { value: [2, 30, 0] } })
  inst.onConfirmPeriodModal()
  assert.equal(inst.data.idleConfig.activeSet.periodMs, 150000)
  assert.ok(inst.data.v2FormulaMain.includes('每 02:30 出发'))
  inst.onSetPeriod({ currentTarget: { dataset: { value: 90000 } } })

  // Non-advanced validation error (INVALID_PERIOD): exposes v2StartBlockedReason, keeps advancedOpen collapsed.
  inst._config.sets[0].periodMs = 1000
  inst.onStartDrill()
  assert.equal(inst._session, null)
  assert.ok(inst.data.v2StartBlockedReason.includes('包干周期'))
  assert.equal(inst.data.advancedOpen, false)

  // Any config change automatically clears v2StartBlockedReason.
  inst.onSetPeriod({ currentTarget: { dataset: { value: 90000 } } })
  assert.equal(inst.data.v2StartBlockedReason, '')

  // INVALID_OVERRIDE_PERIOD automatically expands advancedOpen and exposes reason.
  inst.onAddLane()
  inst._config.sets[0].laneOverrides = { '2': { periodMs: 1000 } }
  inst.onStartDrill()
  assert.equal(inst._session, null)
  assert.equal(inst.data.advancedOpen, true, 'INVALID_OVERRIDE_PERIOD must auto-expand advancedOpen')
  assert.ok(inst.data.v2StartBlockedReason.includes('泳道包干周期无效'))

  // Collapse again, clear override, test advanced setting validation code (INVALID_GRACE) -> auto-expands!
  inst.onClearLaneOverride({ currentTarget: { dataset: { lane: 2 } } })
  assert.equal(inst.data.v2StartBlockedReason, '')
  inst.onToggleAdvanced()
  assert.equal(inst.data.advancedOpen, false)
  inst._config.graceMs = 9999
  inst.onStartDrill()
  assert.equal(inst._session, null)
  assert.equal(inst.data.advancedOpen, true, 'INVALID_GRACE must auto-expand advancedOpen')
  assert.ok(inst.data.v2StartBlockedReason.includes('超时宽限窗'))

  // Re-authorization clears v2StartBlockedReason; valid start also clears it.
  inst._config.graceMs = 10000
  await inst._verifyAuthorization()
  assert.equal(inst.data.v2StartBlockedReason, '')

  // P1-01 regression: after start validation failure populates v2StartBlockedReason,
  // switching to a valid different lane or set clears v2StartBlockedReason immediately,
  // while invalid or same-index selections leave it intact.
  inst.onAddSet()
  assert.equal(inst._config.lanes.length, 2)
  assert.equal(inst._config.sets.length, 2)

  inst._config.sets[0].periodMs = 1000
  inst.onStartDrill()
  assert.equal(inst._session, null)
  assert.ok(inst.data.v2StartBlockedReason.includes('包干周期'))

  const curLane = inst._activeLaneNo
  inst.onSelectConfigLane({ currentTarget: { dataset: { lane: curLane } } })
  inst.onSelectConfigLane({ currentTarget: { dataset: { lane: 0 } } })
  inst.onSelectConfigLane({ currentTarget: { dataset: { lane: 99 } } })
  inst.onSelectConfigLane({ currentTarget: { dataset: { lane: ' ' } } })
  assert.ok(inst.data.v2StartBlockedReason.includes('包干周期'), 'same/invalid lane selection must not clear v2StartBlockedReason')

  const targetLane = curLane === 1 ? 2 : 1
  inst.onSelectConfigLane({ currentTarget: { dataset: { lane: targetLane } } })
  assert.equal(inst._activeLaneNo, targetLane)
  assert.equal(inst._v2StartBlockedReason, '')
  assert.equal(inst.data.v2StartBlockedReason, '')

  // Trigger validation failure again and verify switching config set clears v2StartBlockedReason immediately.
  inst.onStartDrill()
  assert.equal(inst._session, null)
  assert.ok(inst.data.v2StartBlockedReason.includes('包干周期'))

  const curSet = inst._activeSetIndex
  inst.onSelectConfigSet({ currentTarget: { dataset: { index: curSet } } })
  inst.onSelectConfigSet({ currentTarget: { dataset: { index: -1 } } })
  inst.onSelectConfigSet({ currentTarget: { dataset: { index: 99 } } })
  inst.onSelectConfigSet({ currentTarget: { dataset: { index: '' } } })
  inst.onSelectConfigSet({ currentTarget: { dataset: { index: ' ' } } })
  assert.ok(inst.data.v2StartBlockedReason.includes('包干周期'), 'same/invalid set selection must not clear v2StartBlockedReason')

  const targetSet = curSet === 0 ? 1 : 0
  inst.onSelectConfigSet({ currentTarget: { dataset: { index: targetSet } } })
  assert.equal(inst._activeSetIndex, targetSet)
  assert.equal(inst._v2StartBlockedReason, '')
  assert.equal(inst.data.v2StartBlockedReason, '')
})

test('V2-D11: v2Info modal mutual exclusion with period, distance, roster, history, and reassign modals', async t => {
  const env = mountDrillV2(t)
  await flushAll()
  const { inst } = env

  // Open valid keys & reject unknown keys.
  assert.equal(inst.onOpenV2Info({ currentTarget: { dataset: { key: 'invalidKey' } } }), false)
  assert.equal(inst.onOpenV2Info({ currentTarget: { dataset: { key: 'drillCore' } } }), true)
  assert.equal(inst.data.v2InfoVisible, true)
  assert.equal(inst.data.v2InfoKey, 'drillCore')
  assert.equal(inst.data.v2InfoTitle, '包干参数说明')

  // Period modal dismisses v2Info and blocks reopening while open.
  inst.onOpenPeriodModal({ currentTarget: { dataset: { target: 'set' } } })
  assert.equal(inst.data.periodModalOpen, true)
  assert.equal(inst.data.v2InfoVisible, false)
  assert.equal(inst.onOpenV2Info({ currentTarget: { dataset: { key: 'stagger' } } }), false)
  inst.onClosePeriodModal()

  // Distance modal dismisses v2Info and blocks reopening while open.
  assert.equal(inst.onOpenV2Info({ currentTarget: { dataset: { key: 'stagger' } } }), true)
  inst.onOpenDistanceModal()
  assert.equal(inst.data.distanceModalOpen, true)
  assert.equal(inst.data.v2InfoVisible, false)
  assert.equal(inst.onOpenV2Info({ currentTarget: { dataset: { key: 'advanced' } } }), false)
  inst.onCloseDistanceModal()

  // Roster modal dismisses v2Info and blocks reopening while open.
  assert.equal(inst.onOpenV2Info({ currentTarget: { dataset: { key: 'advanced' } } }), true)
  await inst.onOpenRoster({ currentTarget: { dataset: { slot: 1 } } })
  assert.equal(inst.data.rosterOpen, true)
  assert.equal(inst.data.v2InfoVisible, false)
  assert.equal(inst.onOpenV2Info({ currentTarget: { dataset: { key: 'drillCore' } } }), false)
  inst.onCloseRoster()

  // History modal dismisses v2Info and blocks reopening while open.
  assert.equal(inst.onOpenV2Info({ currentTarget: { dataset: { key: 'drillCore' } } }), true)
  inst.onOpenHistory()
  assert.equal(inst.data.historyOpen, true)
  assert.equal(inst.data.v2InfoVisible, false)
  assert.equal(inst.onOpenV2Info({ currentTarget: { dataset: { key: 'stagger' } } }), false)
  inst.onCloseHistory()

  // ReassignOpen guard blocks v2Info.
  inst.data.reassignOpen = true
  assert.equal(inst.onOpenV2Info({ currentTarget: { dataset: { key: 'drillCore' } } }), false)
  inst.data.reassignOpen = false
})

test('V2-D12: v2Info blocked on hostPreview, handoffPreview, cold recovery, store faults, revoked auth, and busy locks', async t => {
  // 1. First-frame hostPreview blocks v2Info.
  const previewEnv = mountDrillV2(t, { embedded: true, autoActivate: false })
  assert.equal(previewEnv.inst.data.hostPreview, true)
  previewEnv.inst.onOpenV2Info({ currentTarget: { dataset: { key: 'drillCore' } } })
  assert.equal(previewEnv.inst.data.v2InfoVisible, false)

  // 2. Normal mounted instance for state-guard matrix.
  const inst = previewEnv.remount({ isEmbedded: true, activate: true })
  await flushAll()
  assert.equal(inst.data.access, 'allowed')

  // handoffPreview blocks v2Info.
  inst._handoffPreview = true
  assert.equal(inst.onOpenV2Info({ currentTarget: { dataset: { key: 'drillCore' } } }), false)
  inst._handoffPreview = false

  // Store & recovery faults block v2Info.
  for (const mutate of [
    () => { inst._storeProblem = '写保护'; return () => { inst._storeProblem = '' } },
    () => { inst._quarantinedTeamSession = { owner: OWNER_A }; return () => { inst._quarantinedTeamSession = null } },
    () => { inst._pendingBeginAuthRevoked = true; return () => { inst._pendingBeginAuthRevoked = false } },
    () => { inst._saveFailureKind = 'begin_failed'; return () => { inst._saveFailureKind = '' } },
    () => { inst.data.unsavedBanner = true; return () => { inst.data.unsavedBanner = false } },
    () => { inst.data.rosterBusy = true; return () => { inst.data.rosterBusy = false } },
    () => { inst.data.matching = true; return () => { inst.data.matching = false } },
    () => { inst.data.exporting = true; return () => { inst.data.exporting = false } },
    () => { inst._modeSwitching = { epoch: inst._epoch }; return () => { inst._modeSwitching = null } }
  ]) {
    const restore = mutate()
    try {
      assert.equal(inst.onOpenV2Info({ currentTarget: { dataset: { key: 'drillCore' } } }), false)
    } finally {
      restore()
    }
  }

  // Real store.writeProtected / archiveConflict / reloadRequired / readFailed / unconfirmed / session block v2Info.
  const origStore = inst._store
  for (const faultProp of ['writeProtected', 'archiveConflict', 'reloadRequired', 'readFailed', 'unconfirmed', 'session']) {
    inst._store = { [faultProp]: faultProp === 'session' ? { state: { id: 's-1' } } : true }
    assert.equal(inst.onOpenV2Info({ currentTarget: { dataset: { key: 'drillCore' } } }), false, `store.${faultProp} must block v2Info`)
  }
  inst._store = origStore

  // Offline / denied / expired relayed auth block and dismiss v2Info.
  assert.equal(inst.onOpenV2Info({ currentTarget: { dataset: { key: 'drillCore' } } }), true)
  previewEnv.wx.triggerNetwork(false)
  assert.equal(inst.data.access, 'unknown')
  assert.equal(inst.data.v2InfoVisible, false)
  assert.equal(inst.onOpenV2Info({ currentTarget: { dataset: { key: 'drillCore' } } }), false)

  await inst._verifyAuthorization()
  assert.equal(inst.data.access, 'allowed')

  // Cold-recovered session blocks v2Info.
  inst.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
  inst.onStartDrill()
  previewEnv.advance(200)
  inst.onPause()
  const recoveredInst = previewEnv.remount({ isEmbedded: true, activate: true })
  await flushAll()
  assert.ok(recoveredInst._session, 'cold recovery should restore paused session')
  assert.equal(recoveredInst.data.phase, 'PAUSED')
  assert.equal(recoveredInst.onOpenV2Info({ currentTarget: { dataset: { key: 'drillCore' } } }), false)
})

test('V2-D13: full lifecycle cleanup and zero extra setData on unload/detach', async t => {
  const env = mountDrillV2(t)
  await flushAll()
  const { inst, wx } = env

  // 1. Mode switch closes v2Info cleanly.
  assert.equal(inst.onOpenV2Info({ currentTarget: { dataset: { key: 'drillCore' } } }), true)
  inst.onSwitchToTestTimer()
  assert.equal(inst.data.v2InfoVisible, false)
  assert.equal(inst._events.at(-1).name, 'hostswitch')

  assert.equal(inst.onOpenV2Info({ currentTarget: { dataset: { key: 'stagger' } } }), true)
  inst.onOpenInterval()
  assert.equal(inst.data.v2InfoVisible, false)
  assert.equal(inst._events.at(-1).name, 'hostswitch')

  // 2. Background onHide closes v2Info and scrubs V2 display state.
  assert.equal(inst.onOpenV2Info({ currentTarget: { dataset: { key: 'advanced' } } }), true)
  inst.onToggleAdvanced()
  assert.equal(inst.data.advancedOpen, true)
  inst.onHide()
  assert.equal(inst.data.v2InfoVisible, false)
  assert.equal(inst.data.v2InfoKey, '')
  assert.deepEqual(inst.data.v2InfoLines, [])
  assert.equal(inst.data.advancedOpen, false)
  assert.equal(inst.data.v2FormulaMain, '')

  inst.onShow()
  await flushAll()

  // 3. Permission revocation closes v2Info and blocks reopen.
  assert.equal(inst.onOpenV2Info({ currentTarget: { dataset: { key: 'drillCore' } } }), true)
  wx.state.role = 'parent'
  await inst._verifyAuthorization()
  assert.equal(inst.data.access, 'denied')
  assert.equal(inst.data.v2InfoVisible, false)
  assert.equal(inst.onOpenV2Info({ currentTarget: { dataset: { key: 'drillCore' } } }), false)

  // 4. Restore coach, open v2Info & advancedOpen, then detach() cleans all in memory with ZERO extra setData.
  wx.state.role = 'coach'
  await inst._verifyAuthorization()
  assert.equal(inst.data.access, 'allowed')
  inst.onToggleAdvanced()
  assert.equal(inst.onOpenV2Info({ currentTarget: { dataset: { key: 'drillCore' } } }), true)
  assert.equal(inst.data.v2InfoVisible, true)
  assert.equal(inst.data.advancedOpen, true)
  assert.ok(inst.data.v2FormulaMain.length > 0)

  const patchesBeforeDetach = inst._patches.length
  env.detach()
  assert.equal(inst._patches.length, patchesBeforeDetach, 'detach/unload must emit ZERO extra setData')
  assert.equal(inst.data.v2InfoVisible, false)
  assert.equal(inst.data.v2InfoKey, '')
  assert.equal(inst.data.v2InfoTitle, '')
  assert.deepEqual(inst.data.v2InfoLines, [])
  assert.equal(inst.data.advancedOpen, false)
  assert.equal(inst.data.v2FormulaMain, '')
  assert.equal(inst.data.v2FormulaMeta, '')
  assert.equal(inst.data.v2FormulaLeft, '')
  assert.equal(inst.data.v2FormulaLabel, '')
  assert.equal(inst.data.v2PlanEstimate, '')
  assert.equal(inst.data.v2LaneSwimmerMeta, '')
  assert.equal(inst.data.v2PeriodCompactText, '')
  assert.equal(inst.data.v2HasCustomDot, false)
  assert.equal(inst.data.v2ActionMenu, '')
  assert.equal(inst.data.v2MoreSummary, '')
  assert.equal(inst.data.v2MoreIsDefault, false)
  assert.equal(inst.data.v2OverrideSummary, '')
  assert.equal(inst.data.v2CustomDistanceActive, false)
  assert.equal(inst.data.v2StartBlockedReason, '')
})

test('V2-D14: zero V2 field pollution in _config, preferences, snapshots, archive, _lastVm, and host switch payloads', async t => {
  const env = mountDrillV2(t)
  await flushAll()
  const { inst, wx } = env

  inst.onAddLane()
  inst.onAddSet()
  inst.onToggleAdvanced()
  assert.equal(inst.onOpenV2Info({ currentTarget: { dataset: { key: 'drillCore' } } }), true)
  inst.onSwitchToTestTimer()
  const hostEvt = inst._events.at(-1)
  assert.ok(hostEvt && hostEvt.name === 'hostswitch')
  assert.deepEqual(findDrillForbiddenDiffPaths(hostEvt), [], 'host switch payload must contain ZERO V2 fields')

  // Existence precondition 1: persisted preferences record genuinely exists and is non-empty.
  const prefix = inst._store.prefix
  assert.ok(typeof prefix === 'string' && prefix.length > 0, 'store prefix must be initialized')
  const rawPrefs = wx.memory.get(prefix + 'preferences')
  assert.ok(typeof rawPrefs === 'string' && rawPrefs.length > 0, 'persisted preferences entry must exist')
  const parsedPrefs = JSON.parse(rawPrefs)
  assert.ok(parsedPrefs && typeof parsedPrefs === 'object' && parsedPrefs.config, 'parsed preferences must be non-empty')
  const loadedPrefs = inst._store.readPreferences()
  assert.ok(loadedPrefs && loadedPrefs.config && loadedPrefs.config.lanes.length === 2, 'readPreferences() must return saved preferences')

  // Existence precondition 2: training starts cleanly and persists a valid non-empty running snapshot.
  inst.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
  inst.onStartDrill()
  assert.ok(inst._session && inst._session.state && inst._session.state.id, 'training must start and create active session')
  assert.equal(inst.data.phase, 'RUNNING')
  const sessionId = inst._session.state.id

  env.advance(500)
  const readActiveSnapshots = () => ['a', 'b']
    .map(slot => wx.memory.get(prefix + slot))
    .filter(raw => typeof raw === 'string' && raw.length > 0)
    .map(raw => JSON.parse(raw))
    .filter(doc => doc && typeof doc === 'object' && doc.state && doc.state.id === sessionId)

  const runningSnapshots = readActiveSnapshots()
  assert.ok(runningSnapshots.length >= 1, 'valid non-empty running snapshot must exist in storage')
  assert.ok(
    ['RUNNING', 'PREPARING'].includes(runningSnapshots[0].state.phase),
    `running snapshot phase must be active, got ${runningSnapshots[0].state.phase}`
  )

  inst.onPause()
  assert.equal(inst.data.phase, 'PAUSED')
  const pausedSnapshots = readActiveSnapshots().filter(doc => doc.state.phase === 'PAUSED')
  assert.ok(pausedSnapshots.length >= 1, 'valid non-empty paused snapshot must exist in storage')

  // Existence precondition 3: settlement produces a real non-empty persisted archive record.
  inst.onRequestFinish()
  inst.onConfirmFinish()
  assert.equal(inst.data.phase, 'FINISHED', 'session must enter FINISHED settlement phase')
  assert.equal(inst._store.isArchivedConfirmed(inst._session), true, 'archive must be confirmed')

  const rawArchive = wx.memory.get(prefix + 'archive:' + encodeURIComponent(sessionId))
  assert.ok(typeof rawArchive === 'string' && rawArchive.length > 0, 'persisted archive record must exist')
  const parsedArchive = JSON.parse(rawArchive)
  assert.ok(parsedArchive && typeof parsedArchive === 'object' && parsedArchive.state && parsedArchive.state.id === sessionId, 'parsed archive must be non-empty')
  const historyList = inst._store.listHistory()
  assert.ok(Array.isArray(historyList) && historyList.some(item => item.id === sessionId), 'history list must include archived session')
  const readBackArchive = inst._store.readHistory(sessionId)
  assert.ok(readBackArchive && readBackArchive.state && readBackArchive.state.id === sessionId, 'readHistory() must return real archive record')

  const rawHistoryIndex = wx.memory.get(prefix + 'history-index')
  assert.ok(typeof rawHistoryIndex === 'string' && rawHistoryIndex.length > 0, 'persisted history-index must exist')
  const parsedHistoryIndex = JSON.parse(rawHistoryIndex)
  assert.ok(parsedHistoryIndex && Array.isArray(parsedHistoryIndex.entries) && parsedHistoryIndex.entries.length >= 1)

  // Forbidden V2 field path scans on preferences, snapshots, archive, history-index, _config, _session, and _lastVm.
  assert.deepEqual(findDrillForbiddenDiffPaths(parsedPrefs), [], 'preferences raw payload must contain ZERO forbidden V2 paths')
  assert.deepEqual(findDrillForbiddenDiffPaths(loadedPrefs), [], 'loaded preferences must contain ZERO forbidden V2 paths')
  for (const snap of [...runningSnapshots, ...pausedSnapshots]) {
    assert.deepEqual(findDrillForbiddenDiffPaths(snap), [], 'persisted snapshot must contain ZERO forbidden V2 paths')
  }
  assert.deepEqual(findDrillForbiddenDiffPaths(parsedArchive), [], 'persisted archive must contain ZERO forbidden V2 paths')
  assert.deepEqual(findDrillForbiddenDiffPaths(readBackArchive), [], 'readHistory archive must contain ZERO forbidden V2 paths')
  assert.deepEqual(findDrillForbiddenDiffPaths(parsedHistoryIndex), [], 'history-index must contain ZERO forbidden V2 paths')
  assert.deepEqual(findDrillForbiddenDiffPaths(inst._config), [], '_config must contain ZERO forbidden V2 paths')
  assert.deepEqual(findDrillForbiddenDiffPaths(inst._session), [], '_session must contain ZERO forbidden V2 paths')
  assert.deepEqual(
    findDrillForbiddenDiffPaths(inst._lastVm).filter(p => p !== 'idleConfig' && !p.startsWith('idleConfig.')),
    [],
    '_lastVm must contain ZERO forbidden V2 display paths'
  )

  const storageDump = JSON.stringify([...wx.memory.entries()])
  assert.doesNotMatch(
    storageDump,
    /v2InfoVisible|v2InfoKey|v2InfoTitle|v2InfoLines|v2FormulaMain|v2FormulaMeta|v2FormulaLeft|v2FormulaLabel|v2PlanEstimate|v2LaneSwimmerMeta|v2PeriodCompactText|v2HasCustomDot|v2ActionMenu|v2MoreSummary|v2MoreIsDefault|v2OverrideSummary|v2CustomDistanceActive|v2StartBlockedReason|advancedOpen/,
    'V2 display fields must never pollute persisted storage'
  )
})

test('V2-D15: 50ms high-frequency diff carries ZERO V2 fields (top-level/dotted/nested), respects <1024B budget, and steady-state emits 0B', async t => {
  // Negative self-proofs for drill recursive diff scanner.
  assert.ok(findDrillForbiddenDiffPaths({ v2FormulaMain: '' }).includes('v2FormulaMain'))
  assert.ok(findDrillForbiddenDiffPaths({ v2FormulaLeft: '' }).includes('v2FormulaLeft'))
  assert.ok(findDrillForbiddenDiffPaths({ v2PlanEstimate: '≈15:15' }).includes('v2PlanEstimate'))
  assert.ok(findDrillForbiddenDiffPaths({ v2PeriodCompactText: '1:30' }).includes('v2PeriodCompactText'))
  assert.ok(findDrillForbiddenDiffPaths({ v2HasCustomDot: true }).includes('v2HasCustomDot'))
  assert.ok(findDrillForbiddenDiffPaths({ v2ActionMenu: 'set' }).includes('v2ActionMenu'))
  assert.ok(findDrillForbiddenDiffPaths({ v2LaneSwimmerMeta: '1道 · 4人' }).includes('v2LaneSwimmerMeta'))
  assert.ok(findDrillForbiddenDiffPaths({ nested: { v2PlanEstimate: '' } }).includes('nested.v2PlanEstimate'))
  assert.ok(findDrillForbiddenDiffPaths({ v2InfoVisible: false }).includes('v2InfoVisible'))
  assert.ok(findDrillForbiddenDiffPaths({ 'v2InfoLines[0]': 'x' }).includes('v2InfoLines[0]'))
  assert.ok(findDrillForbiddenDiffPaths({ v2MoreIsDefault: false }).includes('v2MoreIsDefault'))
  assert.ok(findDrillForbiddenDiffPaths({ v2CustomDistanceActive: true }).includes('v2CustomDistanceActive'))
  assert.ok(findDrillForbiddenDiffPaths({ nested: { v2OverrideSummary: '' } }).includes('nested.v2OverrideSummary'))
  assert.ok(findDrillForbiddenDiffPaths({ 'idleConfig.activeSet': {} }).includes('idleConfig.activeSet'))
  assert.deepEqual(findDrillForbiddenDiffPaths({ 'clockPanel.mainText': '00:01.05', 'focusLane.clockMs': 1050 }), [])

  const env = mountDrillV2(t)
  await flushAll()
  const { inst } = env

  // Setup multi-lane training with 400m custom distance, open advanced panel + open info modal before start.
  inst.onAddLane()
  inst.onAddSet()
  inst.onOpenDistanceModal()
  inst.onDistanceInput({ detail: { value: '400' } })
  inst.onConfirmDistanceModal()
  assert.equal(inst.data.v2CustomDistanceActive, true)
  inst.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
  inst.onToggleAdvanced()
  assert.equal(inst.onOpenV2Info({ currentTarget: { dataset: { key: 'drillCore' } } }), true)

  // Start training -> transition cleans V2 fields once.
  inst.onStartDrill()
  assert.equal(inst.data.phase, 'RUNNING')
  assert.equal(inst.data.v2InfoVisible, false)
  assert.equal(inst.data.advancedOpen, false)
  assert.equal(inst.data.v2FormulaMain, '')
  assert.equal(inst.data.v2FormulaMeta, '')
  assert.equal(inst.data.v2FormulaLeft, '')
  assert.equal(inst.data.v2FormulaLabel, '')
  assert.equal(inst.data.v2PlanEstimate, '')
  assert.equal(inst.data.v2LaneSwimmerMeta, '')
  assert.equal(inst.data.v2PeriodCompactText, '')
  assert.equal(inst.data.v2HasCustomDot, false)
  assert.equal(inst.data.v2ActionMenu, '')
  assert.equal(inst.data.v2MoreSummary, '')
  assert.equal(inst.data.v2MoreIsDefault, false)
  assert.equal(inst.data.v2OverrideSummary, '')
  assert.equal(inst.data.v2CustomDistanceActive, false)
  assert.equal(inst.data.v2StartBlockedReason, '')

  // Non-IDLE guards reject v2Info and advanced toggle during RUNNING.
  assert.equal(inst.onOpenV2Info({ currentTarget: { dataset: { key: 'drillCore' } } }), false)
  inst.onToggleAdvanced()
  assert.equal(inst.data.advancedOpen, false)

  // Capture 25 consecutive 50ms ticks (crossing a full second boundary) + steady-state publish.
  inst._patches.length = 0
  for (let i = 0; i < 25; i++) env.advance(50)
  assert.ok(inst._patches.length >= 20, '50ms timer ticks must emit patches')
  for (const patch of inst._patches) {
    assert.deepEqual(
      findDrillForbiddenDiffPaths(patch),
      [],
      `50ms running tick must carry ZERO V2 keys (even empty/null): ${JSON.stringify(patch)}`
    )
    const bytes = Buffer.byteLength(JSON.stringify(patch), 'utf8')
    assert.ok(bytes < 1024, `50ms tick patch exceeded 1024B budget: ${bytes}B`)
  }

  // Steady-state publish emits 0 setData calls (0 bytes).
  const beforeSteady = inst._patches.length
  inst._publish()
  assert.equal(inst._patches.length, beforeSteady, 'steady-state _publish() must emit 0B')
})

test('V3-D16: 64px split formula bar & buildDrillV3PlanEstimate full engine-aligned matrix without contaminating buildDrillV2Formula', () => {
  const {
    buildDrillV2Formula,
    buildDrillV3PlanEstimate,
    formatV3CompactPeriodMs,
    buildDrillV3FormulaLeft,
    getDrillV2Tip
  } = drillPageDef._v2Helpers

  const wxml = fs.readFileSync(path.join(DRILL_DIR, 'drill.wxml'), 'utf8')
  const wxss = fs.readFileSync(path.join(DRILL_DIR, 'drill.wxss'), 'utf8')
  const appendedWxss = wxss.split(/\r?\n/).slice(2252).join('\n')
  const v2Rules = parseWxssRules(appendedWxss)

  // 1. 64px solid-blue split formula bar styles & structure match batch 1 spec.
  assert.match(wxml, /class="drill-v2-formula-left"[\s\S]*?\{\{v2FormulaLeft \|\| v2FormulaMain\}\}[\s\S]*?class="drill-v2-formula-label"[\s\S]*?class="drill-v2-formula-divider"[\s\S]*?class="drill-v2-formula-right"[\s\S]*?\{\{v2PlanEstimate\}\}[\s\S]*?\{\{v2LaneSwimmerMeta\}\}/)
  const formulaRule = v2Rules.find(r => r.selectors.includes('.drill-v2-formula'))
  const dividerRule = v2Rules.find(r => r.selectors.includes('.drill-v2-formula-divider'))
  const estRule = v2Rules.find(r => r.selectors.includes('.drill-v2-formula-est'))
  const labelRule = v2Rules.find(r => r.selectors.includes('.drill-v2-formula-label'))
  const metaRule = v2Rules.find(r => r.selectors.includes('.drill-v2-formula-meta'))
  assert.ok(formulaRule && dividerRule && estRule && labelRule && metaRule)
  assert.match(formulaRule.body, /background\s*:\s*#1565D8/i)
  assert.match(formulaRule.body, /min-height\s*:\s*64px/i)
  assert.match(formulaRule.body, /border-radius\s*:\s*24rpx/i)
  assert.match(formulaRule.body, /flex-direction\s*:\s*row/i)
  assert.match(dividerRule.body, /width\s*:\s*1rpx/i)
  assert.match(dividerRule.body, /rgba\(\s*255\s*,\s*255\s*,\s*255\s*,/i)
  assert.match(estRule.body, /font-size\s*:\s*1[89]px/i)
  assert.match(estRule.body, /font-weight\s*:\s*800/i)
  assert.match(estRule.body, /color\s*:\s*#FFFFFF/i)
  assert.match(labelRule.body, /font-size\s*:\s*11px/i)
  assert.match(labelRule.body, /rgba\(\s*255\s*,\s*255\s*,\s*255\s*,\s*0\.82\s*\)/i)
  assert.match(metaRule.body, /font-size\s*:\s*11\.5px/i)
  assert.match(metaRule.body, /font-weight\s*:\s*600/i)

  // 2. drillCore tip discloses plan estimate exclusions & has zero version strings.
  const coreTip = getDrillV2Tip('drillCore')
  assert.ok(coreTip.lines.some(l => l.includes('计划用时不含准备倒计时、暂停与超时等待')))
  for (const key of ['drillCore', 'stagger', 'advanced']) {
    const tip = getDrillV2Tip(key)
    assert.doesNotMatch(tip.title + '\n' + tip.lines.join('\n'), /\bV2\b|\bV3\b|v2\.2|v2\.0\.|v1\./i)
  }

  // 3. Default config: 1 lane, 4 swimmers, 10 reps, 1:30 (90s), stagger 5s -> 900s + 15s = 915s -> ≈15:15.
  const def = DrillConfig.createDefaultConfig()
  const estDef = buildDrillV3PlanEstimate(def)
  assert.deepEqual(estDef, { kind: 'finite', text: '≈15:15', totalMs: 915000 })
  // Original buildDrillV2Formula remains completely uncontaminated.
  const fDef = buildDrillV2Formula(def, { activeSetIndex: 0 })
  assert.equal(fDef.formulaMain, '50m × 10趟 · 每 01:30 出发')
  assert.doesNotMatch(JSON.stringify(fDef), /≈|计划用时/)
  assert.equal(buildDrillV3FormulaLeft(fDef), '50m × 10趟 · 1:30')

  // 4. Single swimmer ignores stagger -> 90s * 10 + 0 = 900s -> ≈15:00.
  const solo = DrillConfig.updateLaneSettings(def, 1, { swimmerCount: 1, staggerMs: 10000 })
  assert.deepEqual(buildDrillV3PlanEstimate(solo), { kind: 'finite', text: '≈15:00', totalMs: 900000 })

  // 5. Multi-lane unequal swimmers & staggers + per-lane period/reps override.
  let twoLane = DrillConfig.addLane(def, 1)
  twoLane = DrillConfig.updateLaneSettings(twoLane, 2, { swimmerCount: 6, staggerMs: 10000 })
  // Lane 1: 90*10 + 5*3 = 915s; Lane 2: 90*10 + 10*5 = 950s -> max 950s -> ≈15:50.
  assert.deepEqual(buildDrillV3PlanEstimate(twoLane), { kind: 'finite', text: '≈15:50', totalMs: 950000 })
  const ovTwoLane = structuredClone(twoLane)
  ovTwoLane.sets[0].laneOverrides = { '2': { periodMs: 120000, repetitions: 8 } }
  // Lane 1: 915s; Lane 2: 120*8 + 10*5 = 1010s -> ≈16:50.
  assert.deepEqual(buildDrillV3PlanEstimate(ovTwoLane), { kind: 'finite', text: '≈16:50', totalMs: 1010000 })
  const fOv = buildDrillV2Formula(ovTwoLane, { activeSetIndex: 0 })
  assert.match(buildDrillV3FormulaLeft(fOv), /默认 1:30（分道）/)

  // 6. Multi-set synchronized: sum per-set max + lane 1 effective non-final restMs (final set rest ignored).
  let syncMulti = DrillConfig.addSet(twoLane, 0)
  syncMulti = DrillConfig.updateSet(syncMulti, 0, { periodMs: 60000, repetitions: 5, restMs: 30000 })
  syncMulti = DrillConfig.updateSet(syncMulti, 1, { periodMs: 90000, repetitions: 4, restMs: null }) // final set null ignored!
  // Set 1: L1=60*5+15=315s, L2=60*5+50=350s -> max 350s; rest L1=30s; Set 2: L1=375s, L2=410s -> max 410s; total=790s -> ≈13:10.
  assert.deepEqual(buildDrillV3PlanEstimate(syncMulti), { kind: 'finite', text: '≈13:10', totalMs: 790000 })

  // Synchronized with restMs === 0 adds 0; lane 1 override restMs wins over set default and over lane 2 override.
  const syncZero = DrillConfig.updateSet(syncMulti, 0, { restMs: 0 })
  assert.deepEqual(buildDrillV3PlanEstimate(syncZero), { kind: 'finite', text: '≈12:40', totalMs: 760000 })
  const syncLane1RestOv = structuredClone(syncMulti)
  syncLane1RestOv.sets[0].laneOverrides = { '1': { restMs: 60000 }, '2': { restMs: null } }
  assert.deepEqual(buildDrillV3PlanEstimate(syncLane1RestOv), { kind: 'finite', text: '≈13:40', totalMs: 820000 })

  // Synchronized with non-final lane 1 restMs === null -> manual.
  const syncManual = DrillConfig.updateSet(syncMulti, 0, { restMs: null })
  assert.deepEqual(buildDrillV3PlanEstimate(syncManual), { kind: 'manual', text: '手动继续', totalMs: null })
  const syncLane1Manual = structuredClone(syncMulti)
  syncLane1Manual.sets[0].laneOverrides = { '1': { restMs: null } }
  assert.deepEqual(buildDrillV3PlanEstimate(syncLane1Manual), { kind: 'manual', text: '手动继续', totalMs: null })

  // 7. Multi-set independent: each lane sums its own sets + own non-final restMs, then max across lanes.
  const indMulti = structuredClone(syncMulti)
  indMulti.setSyncMode = 'independent'
  indMulti.sets[0].laneOverrides = { '1': { periodMs: 100000, restMs: 120000 }, '2': { periodMs: 45000, restMs: 10000 } }
  indMulti.sets[1].laneOverrides = { '1': { periodMs: 50000 }, '2': { periodMs: 120000 } }
  // L1: (100*5+15) + 120 + (50*4+15) = 515 + 120 + 215 = 850s.
  // L2: (45*5+50) + 10 + (120*4+50) = 275 + 10 + 530 = 815s.
  // Independent max = 850s (≈14:10), whereas synchronized would be max(515,275)+120+max(215,530) = 1165s!
  assert.deepEqual(buildDrillV3PlanEstimate(indMulti), { kind: 'finite', text: '≈14:10', totalMs: 850000 })

  // Independent mode where lane 2 non-final restMs === null -> manual.
  const indLane2Manual = structuredClone(indMulti)
  indLane2Manual.sets[0].laneOverrides['2'].restMs = null
  assert.deepEqual(buildDrillV3PlanEstimate(indLane2Manual), { kind: 'manual', text: '手动继续', totalMs: null })

  // 8. Infinite reps on any set or lane override -> infinite.
  const infSet = DrillConfig.updateSet(def, 0, { repetitions: null })
  assert.deepEqual(buildDrillV3PlanEstimate(infSet), { kind: 'infinite', text: '无限趟', totalMs: null })
  const infOv = structuredClone(syncManual)
  infOv.sets[1].laneOverrides = { '2': { repetitions: null } }
  assert.deepEqual(buildDrillV3PlanEstimate(infOv), { kind: 'infinite', text: '无限趟', totalMs: null })

  // 9. >= 1 hour formatting (≈h:mm:ss) & rounding across hour boundary.
  const oneHour = DrillConfig.updateSet(solo, 0, { periodMs: 90000, repetitions: 40 }) // 3600s
  assert.deepEqual(buildDrillV3PlanEstimate(oneHour), { kind: 'finite', text: '≈1:00:00', totalMs: 3600000 })
  const overHour = DrillConfig.updateSet(solo, 0, { periodMs: 97625, repetitions: 40 }) // 3905s -> 1:05:05
  assert.deepEqual(buildDrillV3PlanEstimate(overHour), { kind: 'finite', text: '≈1:05:05', totalMs: 3905000 })
  const roundToHour = DrillConfig.updateSet(solo, 0, { periodMs: 3599600, repetitions: 1 })
  assert.equal(buildDrillV3PlanEstimate(roundToHour).text, '≈1:00:00')

  // 10. Malformed / missing / non-positive inputs safely degrade to invalid (待完善), never throw.
  const invalidCases = [
    null, undefined, '', 0, true, [], { toString: null },
    {}, { lanes: [], sets: def.sets }, { lanes: def.lanes, sets: [] },
    { ...def, setSyncMode: 'invalid' },
    { lanes: [{ laneNo: 1, swimmerCount: 0, staggerMs: 5000 }], sets: def.sets },
    { lanes: [{ laneNo: 1, swimmerCount: '4', staggerMs: 5000 }], sets: def.sets },
    { lanes: [{ laneNo: 1, swimmerCount: 4, staggerMs: -1 }], sets: def.sets },
    { lanes: def.lanes, sets: [{ periodMs: 0, repetitions: 10 }] },
    { lanes: def.lanes, sets: [{ periodMs: 90000.5, repetitions: 10 }] },
    { lanes: def.lanes, sets: [{ periodMs: 90000, repetitions: 0 }] },
    { lanes: def.lanes, sets: [{ periodMs: 90000, repetitions: '10' }] },
    { lanes: def.lanes, sets: [{ periodMs: 90000, repetitions: 10, laneOverrides: { '1': { periodMs: -5 } } }] },
    { lanes: def.lanes, sets: [{ periodMs: 90000, repetitions: 10, restMs: -100 }, { periodMs: 90000, repetitions: 10 }] },
    // P2-02: duplicate laneNo, missing lane 1, gapped/out-of-order/missing/invalid laneNo must all return invalid.
    { lanes: [{ laneNo: 1, swimmerCount: 4, staggerMs: 5000 }, { laneNo: 1, swimmerCount: 4, staggerMs: 5000 }], sets: def.sets },
    { lanes: [{ laneNo: 2, swimmerCount: 4, staggerMs: 5000 }, { laneNo: 3, swimmerCount: 4, staggerMs: 5000 }], sets: def.sets },
    { lanes: [{ laneNo: 2, swimmerCount: 4, staggerMs: 5000 }, { laneNo: 3, swimmerCount: 4, staggerMs: 5000 }], sets: syncMulti.sets },
    { lanes: [{ laneNo: 1, swimmerCount: 4, staggerMs: 5000 }, { laneNo: 3, swimmerCount: 4, staggerMs: 5000 }], sets: def.sets },
    { lanes: [{ laneNo: 2, swimmerCount: 4, staggerMs: 5000 }, { laneNo: 1, swimmerCount: 4, staggerMs: 5000 }], sets: def.sets },
    { lanes: [{ swimmerCount: 4, staggerMs: 5000 }], sets: def.sets },
    { lanes: [{ laneNo: 0, swimmerCount: 4, staggerMs: 5000 }], sets: def.sets },
    { lanes: [{ laneNo: -1, swimmerCount: 4, staggerMs: 5000 }], sets: def.sets },
    { lanes: [{ laneNo: 1.5, swimmerCount: 4, staggerMs: 5000 }], sets: def.sets },
    { lanes: [{ laneNo: '1', swimmerCount: 4, staggerMs: 5000 }], sets: def.sets }
  ]
  for (const bad of invalidCases) {
    assert.doesNotThrow(() => {
      const res = buildDrillV3PlanEstimate(bad)
      assert.equal(res.kind, 'invalid', `expected invalid for ${JSON.stringify(bad)}`)
      assert.equal(res.text, '待完善')
      assert.equal(res.totalMs, null)
    })
  }

  // 11. Compact period helper precision matrix.
  assert.equal(formatV3CompactPeriodMs(45000), '0:45')
  assert.equal(formatV3CompactPeriodMs(60000), '1:00')
  assert.equal(formatV3CompactPeriodMs(90000), '1:30')
  assert.equal(formatV3CompactPeriodMs(150000), '2:30')
  assert.equal(formatV3CompactPeriodMs(87550), '01:27.550')
  assert.equal(formatV3CompactPeriodMs(null), '--:--')
})

test('V3-D17: 62px blue period hero, compact period projection vs periodPreciseText, single-row presets, inline reps, and 1-4 lane adaptive cards', async t => {
  const wxml = fs.readFileSync(path.join(DRILL_DIR, 'drill.wxml'), 'utf8')
  const wxss = fs.readFileSync(path.join(DRILL_DIR, 'drill.wxss'), 'utf8')
  const appendedWxss = wxss.split(/\r?\n/).slice(2252).join('\n')
  const v2Rules = parseWxssRules(appendedWxss)

  // 1. 62px blue period hero box & 54x44px -5s/+5s steppers & 30-32px big compact display.
  const heroRule = v2Rules.find(r => r.selectors.includes('.drill-v2-period-hero'))
  const periodStepRule = v2Rules.find(r => r.selectors.includes('.drill-v2-config .drill-v2-period-step'))
  const periodBigRule = v2Rules.find(r => r.selectors.includes('.drill-v2-period-big'))
  const stepFaceRule = v2Rules.find(r => r.selectors.includes('.drill-v2-step-face'))
  const pillFaceRule = v2Rules.find(r => r.selectors.includes('.drill-v2-pill-face'))
  assert.ok(heroRule && periodStepRule && periodBigRule && stepFaceRule && pillFaceRule)
  assert.match(heroRule.body, /min-height\s*:\s*62px/i)
  assert.match(periodStepRule.body, /width\s*:\s*54px/i)
  assert.match(periodStepRule.body, /min-height\s*:\s*44px/i)
  assert.match(periodBigRule.body, /font-size\s*:\s*3[0-2]px/i)
  assert.match(periodBigRule.body, /font-weight\s*:\s*800/i)
  assert.match(stepFaceRule.body, /width\s*:\s*36px/i)
  assert.match(stepFaceRule.body, /height\s*:\s*34px/i)
  assert.match(pillFaceRule.body, /height\s*:\s*32px/i)

  // 2. Reps row places 无限 button to the LEFT of stepper - / value / +.
  const repsIdx = wxml.indexOf('class="drill-row-ctrl drill-v2-row drill-v2-reps-row"')
  const restIdx = wxml.indexOf('wx:if="{{idleConfig.showRestRow}}"', repsIdx)
  const repsBlock = wxml.slice(repsIdx, restIdx)
  const idxInfBtn = repsBlock.indexOf('bindtap="onToggleInfiniteReps"')
  const idxMinusBtn = repsBlock.indexOf('data-delta="-1" bindtap="onChangeReps"')
  const idxPlusBtn = repsBlock.indexOf('data-delta="1" bindtap="onChangeReps"')
  assert.ok(idxInfBtn > 0 && idxMinusBtn > idxInfBtn && idxPlusBtn > idxMinusBtn, '无限 button must precede - / value / + stepper')

  // 3. 1-4 lane adaptive horizontal cards: 1 lane 112px, 2-4 lanes equal flex, 42px inner face, bidirectional centering, 2px active outline + pure CSS checkmark.
  const laneTabsRule = v2Rules.find(r => r.selectors.includes('.drill-v2-lane-tabs'))
  const laneSingleRule = v2Rules.find(r => r.selectors.includes('.drill-v2-lane-tabs-single .drill-lane-tab'))
  const laneMultiRule = v2Rules.find(r => r.selectors.includes('.drill-v2-config .drill-lane-tab'))
  const laneFaceRule = v2Rules.find(r => r.selectors.includes('.drill-v2-lane-face'))
  const laneActiveFaceRule = v2Rules.find(r => r.selectors.includes('.drill-lane-tab-active .drill-v2-lane-face'))
  const laneNameRule = v2Rules.find(r => r.selectors.includes('.drill-v2-lane-name'))
  const laneActiveNameRule = v2Rules.find(r => r.selectors.includes('.drill-lane-tab-active .drill-v2-lane-name'))
  const laneMetaRule = v2Rules.find(r => r.selectors.includes('.drill-v2-lane-meta'))
  const laneCheckRule = v2Rules.find(r => r.selectors.includes('.drill-v2-lane-check'))
  assert.ok(laneTabsRule && laneSingleRule && laneMultiRule && laneFaceRule && laneActiveFaceRule && laneNameRule && laneActiveNameRule && laneMetaRule && laneCheckRule)
  assert.match(laneTabsRule.body, /flex-wrap\s*:\s*nowrap/i)
  assert.match(laneSingleRule.body, /112px/i)
  assert.match(laneMultiRule.body, /flex\s*:\s*1\s+1\s+0/i)
  assert.match(laneMultiRule.body, /align-items\s*:\s*center/i)
  assert.match(laneMultiRule.body, /justify-content\s*:\s*center/i)
  assert.match(laneMultiRule.body, /text-align\s*:\s*center/i)
  assert.match(laneFaceRule.body, /height\s*:\s*42px/i)
  assert.match(laneFaceRule.body, /align-items\s*:\s*center/i)
  assert.match(laneFaceRule.body, /justify-content\s*:\s*center/i)
  assert.match(laneFaceRule.body, /text-align\s*:\s*center/i)
  assert.doesNotMatch(laneFaceRule.body, /flex-start|text-align\s*:\s*left/i)
  assert.match(laneNameRule.body, /font-size\s*:\s*(?:14|14\.5|15)px/i)
  assert.match(laneNameRule.body, /font-weight\s*:\s*800/i)
  assert.match(laneNameRule.body, /color\s*:\s*#132238/i)
  assert.match(laneNameRule.body, /text-align\s*:\s*center/i)
  assert.match(laneActiveNameRule.body, /color\s*:\s*#1565D8/i)
  assert.match(laneMetaRule.body, /font-size\s*:\s*(?:11\.5|12)px/i)
  assert.match(laneMetaRule.body, /font-weight\s*:\s*600/i)
  assert.match(laneMetaRule.body, /color\s*:\s*#3E4E66/i)
  assert.match(laneMetaRule.body, /text-align\s*:\s*center/i)
  assert.match(laneActiveFaceRule.body, /2px\s+#1565D8/i)
  assert.match(wxml, /class="drill-v2-lane-check"/)
  assert.match(wxml, /class="drill-v2-count-badge drill-v2-num">\{\{idleConfig\.sets\.length\}\}组<\/text>/)
  assert.match(wxml, /class="drill-v2-count-badge drill-v2-num">\{\{idleConfig\.laneCount\}\}\/4道<\/text>/)

  // 4. Runtime check: v2PeriodCompactText updates while periodPreciseText stays untouched.
  const env = mountDrillV2(t)
  await flushAll()
  const { inst } = env
  assert.equal(inst.data.v2PeriodCompactText, '1:30')
  assert.equal(inst.data.idleConfig.activeSet.periodPreciseText, '01:30.000')
  assert.equal(inst.data.v2PlanEstimate, '≈15:15')
  assert.equal(inst.data.v2LaneSwimmerMeta, '1道 · 4人')
  assert.equal(inst.data.v2FormulaLeft, '50m × 10趟 · 1:30')
  assert.equal(inst.data.v2FormulaLabel, '每趟出发')

  inst.onOpenPeriodModal({ currentTarget: { dataset: { target: 'set' } } })
  inst.onPeriodInput({ currentTarget: { dataset: { part: 'min' } }, detail: { value: '1' } })
  inst.onPeriodInput({ currentTarget: { dataset: { part: 'sec' } }, detail: { value: '27' } })
  inst.onPeriodInput({ currentTarget: { dataset: { part: 'ms' } }, detail: { value: '550' } })
  inst.onConfirmPeriodModal()
  assert.equal(inst.data.v2PeriodCompactText, '01:27.550')
  assert.equal(inst.data.idleConfig.activeSet.periodPreciseText, '01:27.550')
  assert.equal(inst.data.v2FormulaLeft, '50m × 10趟 · 01:27.550')
})

test('V3-D18: set & lane overflow menus stay in .drill-v2-config, clear lane-delete copy, direct handler calls without menu precondition, and lifecycle cleanup', async t => {
  const wxml = fs.readFileSync(path.join(DRILL_DIR, 'drill.wxml'), 'utf8')
  const configStart = wxml.indexOf('<view class="drill-v2-config">')
  const dockStart = wxml.indexOf('class="drill-dock drill-v2-dock"')
  const configWxml = wxml.slice(configStart, dockStart)

  // Both overflow menus live inside .drill-v2-config with exact preserved classes, disabled attrs, and clear lane delete text.
  assert.match(configWxml, /wx:if="\{\{v2ActionMenu === 'set'\}\}"[\s\S]*?<button class="drill-chip-btn drill-v2-menu-item drill-v2-action-copy \{\{!idleConfig\.canAddSet \? 'drill-action-disabled' : ''\}\}" disabled="\{\{!idleConfig\.canAddSet\}\}" bindtap="onDuplicateSet">复制组<\/button>[\s\S]*?<button class="drill-chip-btn drill-v2-menu-item drill-v2-danger \{\{!idleConfig\.canRemoveSet \? 'drill-action-disabled' : ''\}\}" disabled="\{\{!idleConfig\.canRemoveSet\}\}" bindtap="onRemoveSet">删组<\/button>/)
  assert.match(configWxml, /wx:if="\{\{v2ActionMenu === 'lane'\}\}"[\s\S]*?<button class="drill-chip-btn drill-v2-menu-item drill-v2-danger \{\{!idleConfig\.canRemoveLane \? 'drill-action-disabled' : ''\}\}" disabled="\{\{!idleConfig\.canRemoveLane\}\}" bindtap="onRemoveLane">删除当前泳道<\/button>/)

  const env = mountDrillV2(t)
  await flushAll()
  const { inst } = env

  // 1. Direct handler calls work cleanly WITHOUT opening menu first.
  assert.equal(inst.data.v2ActionMenu, '')
  inst.onDuplicateSet()
  assert.equal(inst.data.idleConfig.sets.length, 2)
  inst.onRemoveSet()
  assert.equal(inst.data.idleConfig.sets.length, 1)
  inst.onAddLane()
  assert.equal(inst.data.idleConfig.laneCount, 2)
  inst.onRemoveLane()
  assert.equal(inst.data.idleConfig.laneCount, 1)

  // 2. Toggle open / switch between set & lane / toggle close / reject invalid menu key.
  assert.equal(inst.onToggleV2ActionMenu({ currentTarget: { dataset: { menu: 'unknown' } } }), false)
  assert.equal(inst.onToggleV2ActionMenu({ currentTarget: { dataset: { menu: 'set' } } }), true)
  assert.equal(inst.data.v2ActionMenu, 'set')
  assert.equal(inst.onToggleV2ActionMenu({ currentTarget: { dataset: { menu: 'lane' } } }), true)
  assert.equal(inst.data.v2ActionMenu, 'lane')
  assert.equal(inst.onToggleV2ActionMenu({ currentTarget: { dataset: { menu: 'lane' } } }), true)
  assert.equal(inst.data.v2ActionMenu, '')

  // 3. Executing action from open menu auto-closes menu.
  assert.equal(inst.onToggleV2ActionMenu({ currentTarget: { dataset: { menu: 'set' } } }), true)
  inst.onDuplicateSet()
  assert.equal(inst.data.v2ActionMenu, '')
  assert.equal(inst.data.idleConfig.sets.length, 2)

  // 4. Opening modals, advanced panel, info modal, mode switch, hide, and start drill all close menu.
  assert.equal(inst.onToggleV2ActionMenu({ currentTarget: { dataset: { menu: 'set' } } }), true)
  inst.onOpenV2Info({ currentTarget: { dataset: { key: 'drillCore' } } })
  assert.equal(inst.data.v2ActionMenu, '')
  assert.equal(inst.onToggleV2ActionMenu({ currentTarget: { dataset: { menu: 'set' } } }), false, 'v2Info open blocks action menu')
  inst.onCloseV2Info()

  assert.equal(inst.onToggleV2ActionMenu({ currentTarget: { dataset: { menu: 'lane' } } }), true)
  inst.onToggleAdvanced()
  assert.equal(inst.data.v2ActionMenu, '')
  assert.equal(inst.onToggleV2ActionMenu({ currentTarget: { dataset: { menu: 'lane' } } }), false, 'advancedOpen blocks action menu')
  inst.onToggleAdvanced()

  assert.equal(inst.onToggleV2ActionMenu({ currentTarget: { dataset: { menu: 'set' } } }), true)
  inst.onSwitchToTestTimer()
  assert.equal(inst.data.v2ActionMenu, '')

  assert.equal(inst.onToggleV2ActionMenu({ currentTarget: { dataset: { menu: 'lane' } } }), true)
  inst.onHide()
  assert.equal(inst.data.v2ActionMenu, '')
})

test('V3-D19: J+K bottom dock, orange dot linkage (including override-only), bottom advanced sheet visual exclusion & open guards', async t => {
  const wxml = fs.readFileSync(path.join(DRILL_DIR, 'drill.wxml'), 'utf8')
  const wxss = fs.readFileSync(path.join(DRILL_DIR, 'drill.wxss'), 'utf8')
  const appendedWxss = wxss.split(/\r?\n/).slice(2252).join('\n')
  const v2Rules = parseWxssRules(appendedWxss)

  // 1. J+K dock structure: left 88x52 high-visibility secondary adv button (pure-CSS slider icon + single-line 高级设置 + 10x10 orange dot) + right flex:1 52px start button.
  assert.match(wxml, /class="drill-v2-dock-row"[\s\S]*?<button class="drill-chip-btn drill-v2-adv-btn \{\{advancedOpen \? 'drill-v2-adv-btn-open' : ''\}\} \{\{v2HasCustomDot \? 'drill-v2-adv-btn-custom' : ''\}\}" bindtap="onToggleAdvanced" aria-expanded="\{\{advancedOpen\}\}"[\s\S]*?<view wx:if="\{\{v2HasCustomDot\}\}" class="drill-v2-adv-dot"><\/view>[\s\S]*?class="drill-v2-icon-sliders"[\s\S]*?<text class="drill-v2-adv-btn-text">高级设置<\/text>[\s\S]*?bindtap="onStartDrill"/)
  assert.doesNotMatch(wxml, /drill-v2-adv-btn-line/, 'advanced dock button must show single-line 高级设置 instead of two stacked lines')
  const advBtnRule = v2Rules.find(r => r.selectors.includes('.drill-v2-dock .drill-v2-adv-btn'))
  const advBtnCustomRule = v2Rules.find(r => r.selectors.includes('.drill-v2-dock .drill-v2-adv-btn-custom'))
  const advTextRule = v2Rules.find(r => r.selectors.includes('.drill-v2-adv-btn-text'))
  const advSliderRule = v2Rules.find(r => r.selectors.includes('.drill-v2-icon-sliders'))
  const advDotRule = v2Rules.find(r => r.selectors.includes('.drill-v2-adv-dot'))
  const advScrollRule = v2Rules.find(r => r.selectors.includes('.drill-v2-adv-scroll'))
  assert.ok(advBtnRule && advBtnCustomRule && advTextRule && advSliderRule && advDotRule && advScrollRule)
  assert.match(advBtnRule.body, /flex\s*:\s*0\s+0\s+88px/i)
  assert.match(advBtnRule.body, /width\s*:\s*88px/i)
  assert.match(advBtnRule.body, /min-height\s*:\s*52px/i)
  assert.match(advBtnRule.body, /background\s*:\s*#EAF2FE/i)
  assert.match(advBtnRule.body, /border\s*:\s*1\.5px\s+solid\s+#7FAEF0/i)
  assert.match(advBtnRule.body, /color\s*:\s*#1565D8/i)
  assert.match(advBtnRule.body, /box-shadow\s*:/i)
  assert.match(advBtnCustomRule.body, /border-color\s*:\s*#1565D8/i)
  assert.match(advTextRule.body, /font-size\s*:\s*12px/i)
  assert.match(advTextRule.body, /font-weight\s*:\s*700/i)
  assert.match(advTextRule.body, /color\s*:\s*#1565D8/i)
  assert.match(advTextRule.body, /white-space\s*:\s*nowrap/i)
  assert.match(advDotRule.body, /width\s*:\s*10px/i)
  assert.match(advDotRule.body, /height\s*:\s*10px/i)
  assert.match(advDotRule.body, /background\s*:\s*#F97316/i)
  assert.match(advDotRule.body, /border\s*:\s*2px\s+solid\s+#FFFFFF/i)
  assert.match(advScrollRule.body, /max-height\s*:\s*68vh/i)

  // 2. Runtime orange dot linkage: default false, advanced setting flips true, override-only flips true!
  const env = mountDrillV2(t)
  await flushAll()
  const { inst } = env
  assert.equal(inst.data.v2HasCustomDot, false)

  // Modify an advanced option -> dot lights up; restore -> turns off.
  inst.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 5 } } })
  assert.equal(inst.data.v2HasCustomDot, true)
  inst.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 3 } } })
  assert.equal(inst.data.v2HasCustomDot, false)

  // Add 2nd lane (still default per_lane) -> dot stays false!
  inst.onAddLane()
  assert.equal(inst.data.v2MoreIsDefault, true)
  assert.equal(inst.data.v2HasCustomDot, false)

  // Modify ONLY per-lane override (各道单独包干) -> dot MUST light up!
  inst.onOpenPeriodModal({ currentTarget: { dataset: { target: 'lane', lane: 2 } } })
  inst.onPeriodPickerChange({ detail: { value: [1, 0, 0] } })
  inst.onConfirmPeriodModal()
  assert.equal(inst.data.v2MoreIsDefault, true, '8 general advanced settings remain standard')
  assert.ok(inst.data.v2OverrideSummary.includes('2道 01:00'))
  assert.equal(inst.data.v2HasCustomDot, true, 'per-lane override alone must light up the orange dot')
  assert.equal(inst.data.v2FormulaLabel, '分道包干')

  // Clear per-lane override -> dot turns back off!
  inst.onClearLaneOverride({ currentTarget: { dataset: { lane: 2 } } })
  assert.equal(inst.data.v2OverrideSummary, '')
  assert.equal(inst.data.v2HasCustomDot, false)
  assert.equal(inst.data.v2FormulaLabel, '每趟出发')

  // 3. Open guard on onToggleAdvanced: blocks on handoffPreview / store fault / revoked auth; close always works.
  inst._handoffPreview = true
  assert.equal(inst.onToggleAdvanced(), false)
  assert.equal(inst.data.advancedOpen, false)
  inst._handoffPreview = false

  inst._storeProblem = '写保护'
  assert.equal(inst.onToggleAdvanced(), false)
  assert.equal(inst.data.advancedOpen, false)
  inst._storeProblem = ''

  assert.equal(inst.onToggleAdvanced(), true)
  assert.equal(inst.data.advancedOpen, true)
  // Opening period wheel from advanced sheet keeps advancedOpen=true (WXML hides sheet backdrop via !periodModalOpen).
  inst.onOpenPeriodModal({ currentTarget: { dataset: { target: 'lane', lane: 2 } } })
  assert.equal(inst.data.periodModalOpen, true)
  assert.equal(inst.data.advancedOpen, true)
  inst.onClosePeriodModal()
  assert.equal(inst.data.periodModalOpen, false)
  assert.equal(inst.data.advancedOpen, true)
  // Closing advancedOpen succeeds even if storeProblem arises while open.
  inst._storeProblem = '写保护'
  assert.equal(inst.onToggleAdvanced(), true)
  assert.equal(inst.data.advancedOpen, false)
  inst._storeProblem = ''

  // 4. P1-01 regression: opening advancedOpen is blocked while any business modal or busy lock is active,
  // while v2InfoVisible===true coexistence stays supported and illegal/unloading close emits 0 setData.
  inst.onOpenPeriodModal({ currentTarget: { dataset: { target: 'set' } } })
  assert.equal(inst.data.periodModalOpen, true)
  assert.equal(inst.onToggleAdvanced(), false)
  assert.equal(inst.data.advancedOpen, false)
  inst.onClosePeriodModal()

  inst.onOpenDistanceModal()
  assert.equal(inst.data.distanceModalOpen, true)
  assert.equal(inst.onToggleAdvanced(), false)
  assert.equal(inst.data.advancedOpen, false)
  inst.onCloseDistanceModal()

  await inst.onOpenRoster({ currentTarget: { dataset: { slot: 1 } } })
  assert.equal(inst.data.rosterOpen, true)
  assert.equal(inst.onToggleAdvanced(), false)
  assert.equal(inst.data.advancedOpen, false)
  inst.onCloseRoster()

  inst.onOpenHistory()
  assert.equal(inst.data.historyOpen, true)
  assert.equal(inst.onToggleAdvanced(), false)
  assert.equal(inst.data.advancedOpen, false)
  inst.onCloseHistory()

  for (const [label, mutate] of [
    ['reassignOpen', () => { inst.data.reassignOpen = true; return () => { inst.data.reassignOpen = false } }],
    ['_leaveModalOpen', () => { inst._leaveModalOpen = true; return () => { inst._leaveModalOpen = false } }],
    ['rosterBusy', () => { inst.data.rosterBusy = true; return () => { inst.data.rosterBusy = false } }],
    ['matching', () => { inst.data.matching = true; return () => { inst.data.matching = false } }],
    ['exporting', () => { inst.data.exporting = true; return () => { inst.data.exporting = false } }],
    ['_modeSwitching', () => { inst._modeSwitching = { epoch: inst._epoch }; return () => { inst._modeSwitching = null } }]
  ]) {
    const restore = mutate()
    try {
      assert.equal(inst.onToggleAdvanced(), false, `P1-01: ${label} must block onToggleAdvanced open`)
      assert.equal(inst.data.advancedOpen, false)
    } finally {
      restore()
    }
  }

  // v2InfoVisible===true coexistence with advancedOpen===true stays preserved.
  assert.equal(inst.onOpenV2Info({ currentTarget: { dataset: { key: 'advanced' } } }), true)
  assert.equal(inst.data.v2InfoVisible, true)
  assert.equal(inst.onToggleAdvanced(), true)
  assert.equal(inst.data.advancedOpen, true)
  assert.equal(inst.data.v2InfoVisible, true)
  assert.equal(inst.onToggleAdvanced(), true)
  assert.equal(inst.data.advancedOpen, false)
  inst.onCloseV2Info()

  // Illegal / unloading close clears memory with strictly 0 setData calls.
  assert.equal(inst.onToggleAdvanced(), true)
  assert.equal(inst.data.advancedOpen, true)
  const patchesBeforeHiddenClose = inst._patches.length
  inst._visible = false
  assert.equal(inst.onToggleAdvanced(), true)
  assert.equal(inst.data.advancedOpen, false)
  assert.equal(inst._patches.length, patchesBeforeHiddenClose, 'hidden close must emit 0 setData')
  inst._visible = true

  assert.equal(inst.onToggleAdvanced(), true)
  const patchesBeforeUnloadClose = inst._patches.length
  inst._unloading = true
  assert.equal(inst.onToggleAdvanced(), true)
  assert.equal(inst.data.advancedOpen, false)
  assert.equal(inst._patches.length, patchesBeforeUnloadClose, 'unloading close must emit 0 setData')
  inst._unloading = false

  // 5. P1-03 regression: entering handoffPreview or hostPreview with non-default residual _config
  // MUST derive all view & V2/V3 fields strictly from fresh anonymous default config (zero old config/name leak).
  inst.onSetPeriod({ currentTarget: { dataset: { value: 60000 } } })
  inst.onOpenDistanceModal()
  inst.onDistanceInput({ detail: { value: '400' } })
  inst.onConfirmDistanceModal()
  inst.onChangeSwimmerCount({ currentTarget: { dataset: { delta: 2 } } })
  inst.onOpenPeriodModal({ currentTarget: { dataset: { target: 'lane', lane: 2 } } })
  inst.onPeriodPickerChange({ detail: { value: [2, 0, 0] } })
  inst.onConfirmPeriodModal()
  inst.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 5 } } })
  inst._config = DrillConfig.assignSwimmerToSlot(inst._config, 1, 1, { id: 'sw-1', name: '张三', teamId: 't-1' }).config
  inst._v2StartBlockedReason = 'stale-club-error'
  inst._publish(true)
  assert.equal(inst.data.v2HasCustomDot, true)
  assert.equal(inst.data.v2LaneSwimmerMeta, '2道 · 10人')
  assert.equal(inst.data.v2PeriodCompactText, '1:00')
  assert.equal(inst.data.v2FormulaLabel, '分道包干')
  assert.equal(inst.data.v2MoreIsDefault, false)
  assert.equal(inst.data.v2CustomDistanceActive, true)
  assert.notEqual(inst.data.v2PlanEstimate, '≈15:15')

  const savedAuth = inst._auth
  inst.onToggleAdvanced()
  assert.equal(inst.data.advancedOpen, true)
  inst._auth = null
  inst._handoffPreview = true
  inst._publish(true)
  assert.equal(inst.data.handoffPreview, true)
  assert.equal(inst.data.v2PlanEstimate, '≈15:15')
  assert.equal(inst.data.v2LaneSwimmerMeta, '1道 · 4人')
  assert.equal(inst.data.v2PeriodCompactText, '1:30')
  assert.equal(inst.data.v2FormulaLeft, '50m × 10趟 · 1:30')
  assert.equal(inst.data.v2FormulaLabel, '每趟出发')
  assert.equal(inst.data.v2FormulaMain, '50m × 10趟 · 每 01:30 出发')
  assert.equal(inst.data.v2FormulaMeta, '1道 · 4人')
  assert.equal(inst.data.v2HasCustomDot, false)
  assert.equal(inst.data.v2MoreSummary, '标准配置')
  assert.equal(inst.data.v2MoreIsDefault, true)
  assert.equal(inst.data.v2OverrideSummary, '')
  assert.equal(inst.data.v2CustomDistanceActive, false)
  assert.equal(inst.data.v2StartBlockedReason, '')
  assert.equal(inst.data.advancedOpen, false)
  assert.equal(inst.data.idleConfig.laneCount, 1)
  assert.equal(inst.data.idleConfig.sets.length, 1)
  assert.equal(inst.data.idleConfig.activeSet.distanceMeters, 50)
  assert.equal(inst.data.idleConfig.activeSet.periodMs, 90000)
  assert.equal(JSON.stringify(inst.data).includes('张三'), false, 'handoffPreview must never leak prior athlete names')

  // hostPreview===true also never leaks residual _config into V2/V3 derived fields.
  inst._handoffPreview = false
  inst._auth = savedAuth
  inst.data.hostPreview = true
  inst._publish(true)
  assert.equal(inst.data.v2PlanEstimate, '≈15:15')
  assert.equal(inst.data.v2LaneSwimmerMeta, '1道 · 4人')
  assert.equal(inst.data.v2PeriodCompactText, '1:30')
  assert.equal(inst.data.v2HasCustomDot, false)
  assert.equal(inst.data.v2MoreIsDefault, true)
  assert.equal(inst.data.v2OverrideSummary, '')
  assert.equal(JSON.stringify(inst.data).includes('张三'), false, 'hostPreview must never leak prior athlete names')
  inst.data.hostPreview = false
  inst._v2StartBlockedReason = ''
  inst._publish(true)
})

test('V3-D20: V3 deepened contrast palette, specificity redlines (<=0,2,0 normal / 0,4,0 disabled), and zero V3 labels in visible copy', () => {
  const wxml = fs.readFileSync(path.join(DRILL_DIR, 'drill.wxml'), 'utf8')
  const wxss = fs.readFileSync(path.join(DRILL_DIR, 'drill.wxss'), 'utf8')
  const appendedWxss = wxss.split(/\r?\n/).slice(2252).join('\n')
  const v2Rules = parseWxssRules(appendedWxss)

  // 1. Low-contrast legacy V2 grays removed from appended config styles.
  assert.doesNotMatch(appendedWxss, /#6E7D92|#46566D|#12A26A/i, 'appended drill.wxss must upgrade legacy grays & green to V3 tokens')
  assert.match(appendedWxss, /#132238/i)
  assert.match(appendedWxss, /#3E4E66/i)
  assert.match(appendedWxss, /#5B6B80/i)
  assert.match(appendedWxss, /#0F9D63/i)
  assert.match(appendedWxss, /#E4F6EE/i)
  assert.match(appendedWxss, /#F97316/i)
  assert.match(appendedWxss, /#D93A3F/i)

  // 2. All regular & danger rules in L2253+ stay <= (0,2,0) (with ::after pseudo-element <= (0,2,1)); only explicit disabled fallback uses (0,4,0).
  for (const rule of v2Rules) {
    for (const sel of rule.selectors) {
      if (/:active\b/.test(sel)) continue
      const spec = computeWxssSpecificity(sel)
      if (sel.includes('.drill-action-disabled')) {
        assert.deepEqual(spec, [0, 4, 0], `disabled fallback ${sel} must be (0,4,0)`)
      } else if (/::after\b/.test(sel)) {
        assert.ok(
          compareWxssSpecificity(spec, [0, 2, 1]) <= 0,
          `pseudo-element reset ${sel} specificity (${spec.join(',')}) must be <= (0,2,1)`
        )
      } else {
        assert.ok(
          compareWxssSpecificity(spec, [0, 2, 0]) <= 0,
          `regular/danger selector ${sel} specificity (${spec.join(',')}) must be <= (0,2,0)`
        )
      }
    }
  }

  // 3. Zero V2/V3/version strings anywhere in visible copy of drill.wxml.
  const templateBody = wxml.slice(wxml.indexOf('</wxs>') + 6)
  const visibleTexts = templateBody
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(?:[^'">]|"[^"]*"|'[^']*')*>/g, '\n')
    .split(/\r?\n/).map(s => s.trim()).filter(Boolean)
  for (const text of visibleTexts) {
    const literalOnly = text.replace(/\{\{[\s\S]*?\}\}/g, '')
    assert.doesNotMatch(literalOnly, /\bV2\b|\bV3\b|v2\.2|v2\.0\.|v1\./i, `visible copy must not expose version label: ${text}`)
  }

  // 4. Top meta row & compact history pill pixel-for-pixel alignment with session.wxss baseline while preserving {{disclaimer}} & drill-history-pill first class.
  assert.match(wxml, /<view class="drill-top-meta-row">\s*<text class="drill-disclaimer-inline drill-v2-meta-note">\{\{disclaimer\}\}<\/text>\s*<button class="drill-history-pill drill-v2-history-btn" bindtap="onOpenHistory"[^>]*>\s*<view class="drill-v2-history-face">包干历史<\/view>\s*<\/button>\s*<\/view>/)
  const sessionWxss = fs.readFileSync(path.join(TA_ROOT, 'pages/session/session.wxss'), 'utf8')
  const sessionV2Rules = parseWxssRules(sessionWxss.split(/\r?\n/).slice(316).join('\n'))
  const sMetaRow = sessionV2Rules.find(r => r.selectors.includes('.session-v2-meta-row'))
  const sMetaNote = sessionV2Rules.find(r => r.selectors.includes('.session-v2-meta-note'))
  const sHistBtn = sessionV2Rules.find(r => r.selectors.includes('.session-v2-config .session-v2-history-btn'))
  const sHistFace = sessionV2Rules.find(r => r.selectors.includes('.session-v2-history-face'))
  const dMetaRow = v2Rules.find(r => r.selectors.includes('.drill-page .drill-top-meta-row'))
  const dMetaNote = v2Rules.find(r => r.selectors.includes('.drill-top-meta-row .drill-v2-meta-note'))
  const dHistBtn = v2Rules.find(r => r.selectors.includes('.drill-top-meta-row .drill-v2-history-btn'))
  const dHistFace = v2Rules.find(r => r.selectors.includes('.drill-v2-history-face'))
  assert.ok(sMetaRow && sMetaNote && sHistBtn && sHistFace)
  assert.ok(dMetaRow && dMetaNote && dHistBtn && dHistFace)
  for (const propRe of [/min-height\s*:\s*44px/i, /padding\s*:\s*0\s+4rpx/i, /gap\s*:\s*12rpx/i]) {
    assert.match(sMetaRow.body, propRe)
    assert.match(dMetaRow.body, propRe)
  }
  for (const propRe of [/font-size\s*:\s*12px/i, /font-weight\s*:\s*500/i, /color\s*:\s*#3E4E66/i, /line-height\s*:\s*1\.35/i]) {
    assert.match(sMetaNote.body, propRe)
    assert.match(dMetaNote.body, propRe)
  }
  for (const propRe of [/min-height\s*:\s*44px/i, /padding\s*:\s*0\b/i, /border\s*:\s*0\b/i, /background\s*:\s*transparent/i]) {
    assert.match(sHistBtn.body, propRe)
    assert.match(dHistBtn.body, propRe)
  }
  assert.match(dHistBtn.body, /box-shadow\s*:\s*none/i)
  for (const propRe of [
    /min-height\s*:\s*28px/i,
    /padding\s*:\s*0\s+11px/i,
    /border-radius\s*:\s*999rpx/i,
    /background\s*:\s*#EAF2FE/i,
    /color\s*:\s*#1565D8/i,
    /box-shadow\s*:\s*inset\s+0\s+0\s+0\s+1px\s+#B9D3FA/i,
    /font-size\s*:\s*12px/i,
    /font-weight\s*:\s*700/i
  ]) {
    assert.match(sHistFace.body, propRe)
    assert.match(dHistFace.body, propRe)
  }
})

// ============================================================================
// Session (Swim-Test) Configuration Unified Layout V2 Acceptance Tests (V2-S01 ~ V2-S16)
// ============================================================================

const sessionTimerDef = require('../../miniprogram/training-assistant/pages/session/test-timer')
const TestSession = require('../../miniprogram/training-assistant/core/test-session')
const {
  getAssistantAuthSession,
  consumeModeHandoffWithSession,
  claimAssistantAuthSession
} = require('../../miniprogram/training-assistant/adapters/mode-handoff')
const { DISTANCES, RESULT_STROKES } = require('../../miniprogram/utils/constants')

const SESSION_DIR = path.join(TA_ROOT, 'pages/session')
const SESSION_V2_KEYS = new Set([
  'v2FormulaMain',
  'v2FormulaMeta',
  'v2MoreOpen',
  'v2MoreSummary',
  'v2MoreIsDefault',
  'v2InfoVisible',
  'v2InfoKey',
  'v2InfoTitle',
  'v2InfoLines',
  'v2HandoffPreview'
])
const SESSION_V2_PREFIXES = [
  'v2Formula',
  'v2More',
  'v2Info',
  'v2Handoff'
]

function findSessionForbiddenV2Paths(node, prefix = '', hits = []) {
  if (!node || typeof node !== 'object') return hits
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) {
      findSessionForbiddenV2Paths(node[i], `${prefix}[${i}]`, hits)
    }
    return hits
  }
  for (const [k, v] of Object.entries(node)) {
    const fullPath = prefix ? `${prefix}.${k}` : k
    const segments = k.replace(/\[(\d+)\]/g, '.$1').split('.')
    const hitKey = SESSION_V2_KEYS.has(k) ||
      SESSION_V2_KEYS.has(fullPath) ||
      segments.some(seg => SESSION_V2_KEYS.has(seg))
    const hitPrefix = SESSION_V2_PREFIXES.some(p =>
      k === p || k.startsWith(p) || fullPath === p || fullPath.startsWith(p)
    )
    if (hitKey || hitPrefix) hits.push(fullPath)
    if (v && typeof v === 'object') findSessionForbiddenV2Paths(v, fullPath, hits)
  }
  return hits
}

function createSessionV2Wx({
  owner = OWNER_A,
  role = 'coach',
  teamIds = ['t-1', 't-2'],
  roster = [{ _id: 'sw-1', name: '张三', swimmerNo: '001', teamId: 't-1', status: 'active' }]
} = {}) {
  const memory = new Map()
  const toasts = []
  const routes = []
  const calls = []
  const players = []
  const modals = []
  const state = { owner, role, currentMode: 'club', clubStatus: 'active', teamIds, roster }
  let netListener = null
  let customCloud = null

  const wx = {
    memory, toasts, routes, calls, players, modals, state,
    env: { USER_DATA_PATH: 'wxfile://usr' },
    setCloudResponder(fn) { customCloud = fn },
    triggerNetwork(isConnected) { netListener?.({ isConnected }) },
    getWindowInfo: () => ({ windowWidth: 375, windowHeight: 667, statusBarHeight: 20 }),
    getMenuButtonBoundingClientRect: () => ({ top: 24, height: 32, bottom: 56, left: 280 }),
    setKeepScreenOn() {},
    vibrateShort() {},
    showToast({ title }) { toasts.push(title) },
    showModal(opts) { modals.push(opts) },
    navigateTo(opts) { routes.push({ api: 'navigateTo', url: opts?.url }); opts?.success?.(); opts?.complete?.() },
    redirectTo(opts) { routes.push({ api: 'redirectTo', url: opts?.url }); opts?.success?.(); opts?.complete?.() },
    navigateBack(opts) { routes.push({ api: 'navigateBack', delta: opts?.delta }); opts?.success?.(); opts?.complete?.() },
    setClipboardData({ data, success }) { wx.clipboard = data; success?.() },
    shareFileMessage({ fileName, success }) { wx.sharedFileName = fileName; success?.() },
    onNetworkStatusChange(fn) { netListener = fn },
    offNetworkStatusChange(fn) { if (netListener === fn) netListener = null },
    onAudioInterruptionBegin() {},
    offAudioInterruptionBegin() {},
    onAudioInterruptionEnd() {},
    offAudioInterruptionEnd() {},
    getStorageSync(k) { return memory.has(k) ? memory.get(k) : '' },
    getStorageInfoSync() { return { keys: Array.from(memory.keys()) } },
    setStorageSync(k, v) {
      if (wx.quotaExceeded) throw new Error('storage quota exceeded')
      memory.set(k, v)
    },
    removeStorageSync(k) { memory.delete(k) },
    getFileSystemManager() {
      return {
        readdir({ success }) { success?.({ files: [] }) },
        writeFile({ filePath, data, success }) { memory.set('file:' + filePath, data); success?.() },
        unlink({ filePath }) { memory.delete('file:' + filePath) },
        readFile({ success }) { success?.({ data: new ArrayBuffer(8) }) }
      }
    },
    createInnerAudioContext() {
      const player = {
        onPlay(fn) { this.started = fn },
        onEnded(fn) { this.ended = fn },
        onError(fn) { this.failed = fn },
        offPlay() {}, offEnded() {}, offError() {},
        play() { this.playing = true },
        stop() { this.stopped = true },
        destroy() { this.destroyed = true }
      }
      players.push(player)
      return player
    },
    createWebAudioContext() {
      return {
        state: 'running',
        destination: {},
        decodeAudioData(_d, ok) {
          const buf = { sampleRate: 16000, getChannelData: () => new Float32Array(57912).fill(0.1) }
          if (typeof ok === 'function') ok(buf)
          return Promise.resolve(buf)
        },
        createBuffer(_c, len, rate) {
          return { length: len, sampleRate: rate, getChannelData: () => new Float32Array(len) }
        },
        createBufferSource() { return { connect() {}, disconnect() {}, start() {}, stop() {} } },
        close() {}
      }
    },
    cloud: {
      callFunction({ name, data, success, fail }) {
        calls.push({ name, data: structuredClone(data) })
        if (customCloud) {
          const override = customCloud(name, data)
          if (override !== undefined) {
            Promise.resolve(override).then(res => success({ result: res }), fail)
            return
          }
        }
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
          const matched = state.roster
            .filter(r => r.teamId === data.teamId)
            .map(r => ({ ...r, clubId: state.owner.scope }))
          result = {
            ok: true,
            swimmers: matched,
            hasMore: false,
            nextCursor: '',
            context: { ...ctx, currentTeamId: data.teamId }
          }
        } else if (name === 'getSwimmerDetail') {
          const found = state.roster.find(r => r._id === data.swimmerId)
          if (!found || !state.teamIds.includes(found.teamId)) {
            result = { ok: false, error: { code: 'TEAM_SCOPE_MISMATCH' } }
          } else if (data.safe) {
            result = { ok: true, profile: { swimmerId: found._id, canEdit: true }, performance: { personalBests: [] } }
          } else {
            result = {
              ok: true,
              swimmer: { ...found, clubId: state.owner.scope },
              team: teams.find(t => t._id === found.teamId),
              context: ctx
            }
          }
        } else if (name === 'saveResult') {
          result = {
            ok: true,
            result: { _id: 'saved-' + data.requestId, swimmerId: data.swimmerId },
            isPersonalBest: false
          }
        } else {
          result = { ok: false, error: { code: 'UNKNOWN' } }
        }
        Promise.resolve({ result }).then(success)
      }
    }
  }
  return wx
}

function mountSessionV2(t, { wxOpts = {}, withHost = false } = {}) {
  clearModeHandoff()
  clearAssistantAuthSession()
  const wxSnap = snapshotDescriptor(global, 'wx')
  const perfSnap = snapshotDescriptor(globalThis, 'performance')
  const pagesSnap = snapshotDescriptor(global, 'getCurrentPages')

  const wx = createSessionV2Wx(wxOpts)
  let nowMono = 0
  let finger = 0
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

  const patches = []
  const unloadingSetDataCalls = []
  let activeChild = null
  let renderedMode = 'session'
  let page = null
  const shellRoute = { route: 'pages/index/index' }
  let pageStack = []

  function spawnChild(mode) {
    const spec = mode === 'drill' ? drillSpec : intervalSpec
    const inst = {
      ...spec.methods,
      data: structuredClone({ ...spec.data, embedded: true, hostGen: page.data.hostMountGen }),
      _patches: [],
      _events: [],
      setData(patch) {
        this._patches.push(structuredClone(patch))
        applyPatch(this.data, patch)
      },
      triggerEvent(name, detail) {
        this._events.push({ name, detail })
        if (name === 'hostready') {
          return mode === 'drill' ? page.onHostDrillReady({ detail }) : page.onHostIntervalReady({ detail })
        }
        if (name === 'hostswitch') return page.onHostModeSwitch({ detail })
        if (name === 'hostback') return page.onHostChildBack({ detail })
      }
    }
    spec.lifetimes.created.call(inst)
    spec.lifetimes.attached.call(inst)
    return { spec, inst }
  }

  function createPage() {
    let unloading = false
    renderedMode = 'session'
    activeChild = null
    const inst = {
      ...sessionTimerDef,
      route: 'training-assistant/pages/session/session',
      data: structuredClone(sessionTimerDef.data),
      onUnload() {
        unloading = true
        return sessionTimerDef.onUnload.call(this)
      },
      setData(patch) {
        const cloned = structuredClone(patch)
        if (unloading) unloadingSetDataCalls.push(Object.keys(cloned))
        patches.push(cloned)
        const prevMode = renderedMode
        applyPatch(this.data, cloned)
        if (withHost) {
          const nextMode = Object.prototype.hasOwnProperty.call(cloned, 'activeMode') ? cloned.activeMode : renderedMode
          renderedMode = nextMode
          if (prevMode !== nextMode) {
            if (activeChild) {
              const departing = activeChild
              activeChild = null
              departing.spec.lifetimes.detached.call(departing.inst)
            }
            if (nextMode === 'drill' || nextMode === 'interval') {
              activeChild = spawnChild(nextMode)
              activeChild.spec.lifetimes.ready.call(activeChild.inst)
            }
          }
        }
      }
    }
    if (withHost) {
      inst.selectComponent = function (selector) {
        if (selector === '#drillHost' && this.data.activeMode === 'drill') return activeChild?.inst || null
        if (selector === '#intervalHost' && this.data.activeMode === 'interval') return activeChild?.inst || null
        return null
      }
    }
    pageStack = [shellRoute, inst]
    global.getCurrentPages = () => pageStack
    inst.onLoad()
    inst.onShow()
    return inst
  }

  page = createPage()

  t.after(() => {
    try {
      page.onUnload()
    } finally {
      clearModeHandoff()
      clearAssistantAuthSession()
      restoreDescriptor(pagesSnap)
      restoreDescriptor(perfSnap)
      restoreDescriptor(wxSnap)
      t.mock.timers.reset()
    }
  })

  function advance(ms) {
    nowMono += ms
    t.mock.timers.tick(ms)
  }

  function contact({ generation = page.data.generation, phase = page.data.phase, id = ++finger, x = 20, y = 30 } = {}) {
    const point = { identifier: id, clientX: x, clientY: y }
    const target = { dataset: { generation, phase } }
    return {
      point,
      start: { currentTarget: target, timeStamp: nowMono, touches: [point] },
      end: { currentTarget: target, timeStamp: nowMono, touches: [], changedTouches: [point] }
    }
  }

  function press() {
    const g = contact()
    page.onPrimaryTouchStart(g.start)
    page.onPrimaryTouchEnd(g.end)
    return g
  }

  function finish() {
    page.onEndPrompt()
    page.onEndConfirm()
    assert.equal(page.data.phase, 'FINISHED')
  }

  function playingPlayer() {
    return wx.players.find(p => p.playing && !p.destroyed)
  }

  function playAllVoiceCues() {
    const files = ['short-whistles', 'long-whistle', 'ready']
    for (let i = 0; i < files.length; i++) {
      if (i > 0) press()
      const p = playingPlayer()
      assert.ok(p && p.src.endsWith('/' + files[i] + '.m4a'), `expected cue ${files[i]}`)
      p.started()
      p.ended()
    }
    press()
    const startPlayer = playingPlayer()
    assert.ok(startPlayer && startPlayer.src.endsWith('/start.wav'), 'expected start.wav cue')
    startPlayer.started()
    assert.equal(page.data.phase, 'RUNNING')
  }

  return {
    wx,
    patches,
    unloadingSetDataCalls,
    get page() { return page },
    getChild: () => activeChild?.inst || null,
    advance,
    contact,
    press,
    finish,
    playAllVoiceCues,
    async reopen() {
      page.onUnload()
      page = createPage()
      await flushAll()
      return page
    }
  }
}

test('V2-S01: session.wxml 3-segment SHA-256 frozen zones, wx:elif continuity, unique primary touch bindings, activeMode===session, and zero drill require', () => {
  const wxml = fs.readFileSync(path.join(SESSION_DIR, 'session.wxml'), 'utf8')
  const timerSrc = fs.readFileSync(path.join(SESSION_DIR, 'test-timer.js'), 'utf8')
  const lines = wxml.split(/\r?\n/)

  assert.equal(
    crypto.createHash('sha256').update(lines.slice(0, 48).join('\n')).digest('hex'),
    '8c558c42033547e595afb6f0fc20eb267291d8c47056532e7ba5a36eaa667b51',
    'session.wxml L1-48 frozen zone SHA-256 must match baseline'
  )

  const midStart = lines.indexOf('      </block>')
  const historyOpenIdx = lines.findIndex((line, i) => i > midStart && line.includes('wx:if="{{historyOpen}}"'))
  assert.ok(midStart > 48 && historyOpenIdx > midStart, 'must locate frozen middle block boundaries')
  const historyCloseIdx = lines.findIndex((line, i) => i > historyOpenIdx && line === '  </view>' && lines[i - 1] === '    </view>' && lines[i - 2] === '      </scroll-view>')
  assert.ok(historyCloseIdx > historyOpenIdx, 'must locate frozen historyOpen close line')
  assert.equal(
    crypto.createHash('sha256').update(lines.slice(midStart, historyCloseIdx + 1).join('\n')).digest('hex'),
    '0504d86415be1825eb52bcec1c39427b702e4e84730f750f576e2e2598671bf0',
    'session.wxml original L90-268 frozen zone SHA-256 must match baseline'
  )

  const tailStart = lines.findIndex((line, i) => i > historyCloseIdx && line === '</view>')
  assert.ok(tailStart > historyCloseIdx, 'must locate frozen tail block starting with session root </view>')
  assert.equal(
    crypto.createHash('sha256').update(lines.slice(tailStart, tailStart + 12).join('\n')).digest('hex'),
    'cde35768ca2070a99e30500a7854b266e1ca7be49c148b32ada784050871ff7d',
    'session.wxml original L269-280 frozen zone SHA-256 must match baseline'
  )

  // wx:if / wx:elif continuity preserved verbatim.
  assert.match(wxml, /<\/scroll-view>\r?\n\r?\n  <view wx:elif="\{\{phase === 'PREPARING'\}\}" class="swim-ready">/)

  // Unique shared primary button with exact 4 catchtouch* bindings & root touch guard.
  assert.equal((wxml.match(/class="swim-primary" disabled="\{\{!timingAvailable\}\}"/g) || []).length, 1)
  for (const attr of [
    'catchtouchstart="onPrimaryTouchStart"',
    'catchtouchmove="onPrimaryTouchMove"',
    'catchtouchend="onPrimaryTouchEnd"',
    'catchtouchcancel="onPrimaryTouchCancel"'
  ]) {
    assert.equal((wxml.match(new RegExp(attr, 'g')) || []).length, 1, `must keep strictly 1 ${attr}`)
  }
  assert.equal((wxml.match(/capture-bind:touchstart="onTouchGuard"/g) || []).length, 1)

  // activeMode === 'session' strictly enforced (never 'test').
  assert.doesNotMatch(wxml, /activeMode\s*===\s*'test'/)
  assert.ok(wxml.includes("<view wx:if=\"{{activeMode === 'session'}}\" class=\"timer-page swim-test"))
  assert.ok(wxml.includes("wx:if=\"{{activeMode === 'session' && phase === 'IDLE' && access === 'allowed' && !v2HandoffPreview && !kickPending && !storageError && !rosterOpen && !historyOpen && !confirmEnd && !submitting && !exporting && !matching && !leaving && v2InfoVisible}}\""))

  // Forbidden methods and cross-mode require absent in test-timer.js.
  assert.equal(sessionTimerDef.onStart, undefined)
  assert.equal(sessionTimerDef.onResume, undefined)
  assert.doesNotMatch(timerSrc, /require\s*\([^)]*drill/i)
})

test('V2-S02: session.wxss L1-316 SHA-256 frozen baseline, single @import, pure-class scoped rules, zero forbidden colors/tokens, and scoped tabular-nums', () => {
  const wxss = fs.readFileSync(path.join(SESSION_DIR, 'session.wxss'), 'utf8')
  const wxssLines = wxss.split(/\r?\n/)

  assert.equal(
    crypto.createHash('sha256').update(wxssLines.slice(0, 316).join('\n')).digest('hex'),
    '22f769e37e5233142844c43fb9232e238b504b5da1710d596b1006b2481b87ae',
    'session.wxss L1-316 frozen baseline SHA-256 must match verbatim'
  )
  assert.equal((wxss.match(/@import\b/gi) || []).length, 1, 'session.wxss must keep strictly 1 @import')

  const appendedWxss = wxssLines.slice(316).join('\n')
  assert.ok(appendedWxss.trim().length > 0, 'appended .session-v2-* stylesheet must be non-empty')
  assert.deepEqual(findDisallowedComponentSelectors(appendedWxss), [], 'appended session.wxss must use pure class selectors only')
  assert.doesNotMatch(appendedWxss, /!important/i)
  assert.doesNotMatch(appendedWxss, /monospace/i)
  assert.doesNotMatch(wxss, /#0B5FE8/i)
  for (const hex of UX2_FORBIDDEN_HEX) {
    assert.doesNotMatch(appendedWxss, hex, `appended session.wxss must not contain forbidden color ${hex}`)
  }
  assert.doesNotMatch(appendedWxss, /<svg\b/i)
  assert.doesNotMatch(appendedWxss, /data:image/i)
  assert.doesNotMatch(appendedWxss, /https?:\/\//i)
  assert.doesNotMatch(appendedWxss, /url\s*\(/i)
  assert.doesNotMatch(appendedWxss, /pages-next/i)
  assert.doesNotMatch(appendedWxss, /v2\.2|v2\.0\.|v1\./i)

  const appendedRules = parseWxssRules(appendedWxss)
  assert.ok(appendedRules.length >= 25)
  const forbiddenOverrideRe = /(?:^|[\s>+~])(?:page|\.(?:timer-page|swim-test|timer-nav|timer-back|ta-mode-bar|ta-mode-tab|swim-heading|swim-primary|swim-dock|swim-pb|swim-gap|ta-drill-host|timer-overlay|swim-switch|swim-credit|swim-meta|swim-card|swim-stack))(?![\w-])/
  for (const rule of appendedRules) {
    for (const sel of rule.selectors) {
      assert.equal(forbiddenOverrideRe.test(sel), false, `appended selector must not override existing selector: ${sel}`)
      assert.match(sel, /\.session-v2-/, `appended selector must be scoped under .session-v2-*: ${sel}`)
    }
    if (/tabular-nums/i.test(rule.body)) {
      assert.deepEqual(rule.selectors, ['.session-v2-num'], 'tabular-nums in appended block must be restricted strictly to .session-v2-num')
    }
  }

  // Gap classes in full session.wxss must NEVER carry tabular-nums.
  const allRules = parseWxssRules(wxss)
  for (const rule of allRules) {
    if (rule.selectors.some(s => /\.swim-gap/.test(s))) {
      assert.doesNotMatch(rule.body, /tabular-nums/i, 'gap selectors must never use tabular-nums')
    }
  }
})

test('V2-S03: session.wxml five-zone order, neutral meta copy, natural absence of lanes/swimmers, zero nested buttons, and zero public version strings', () => {
  const wxml = fs.readFileSync(path.join(SESSION_DIR, 'session.wxml'), 'utf8')
  const [idleWxml, liveWxml] = wxml.split('wx:elif="{{phase === \'PREPARING\'}}"')

  const idxModeBar = idleWxml.indexOf('<view class="ta-mode-bar"')
  const idxV2Config = idleWxml.indexOf('<view class="session-v2-config">', idxModeBar)
  const idxMetaRow = idleWxml.indexOf('class="session-v2-meta-row"', idxV2Config)
  const idxFormula = idleWxml.indexOf('class="session-v2-formula"', idxMetaRow)
  const idxParamsCard = idleWxml.indexOf('class="session-v2-card"', idxFormula)
  const idxMoreCard = idleWxml.indexOf('class="session-v2-card session-v2-more-card"', idxParamsCard)
  const idxOutsideFeedback = idleWxml.indexOf('wx:if="{{storageError || notice || audioNote}}"', idxMoreCard)

  assert.ok(idxModeBar > 0 && idxV2Config > idxModeBar && idxMetaRow > idxV2Config)
  assert.ok(idxFormula > idxMetaRow && idxParamsCard > idxFormula && idxMoreCard > idxParamsCard && idxOutsideFeedback > idxMoreCard)

  const normalizedLiveWxml = liveWxml.replace(/\r\n/g, '\n')
  const idxPrimaryDock = normalizedLiveWxml.indexOf('class="swim-primary" disabled="{{!timingAvailable}}"')
  const idxHistoryModal = normalizedLiveWxml.indexOf('wx:if="{{historyOpen}}"', idxPrimaryDock)
  const idxV2InfoModal = normalizedLiveWxml.indexOf('class="timer-overlay session-v2-info-overlay"', idxHistoryModal)
  const idxRootClose = normalizedLiveWxml.indexOf('\n</view>\n<drill-panel', idxV2InfoModal)
  assert.ok(idxPrimaryDock > 0 && idxHistoryModal > idxPrimaryDock && idxV2InfoModal > idxHistoryModal && idxRootClose > idxV2InfoModal)

  // Light meta row uses neutral true copy and NEVER copies drill/interval disclaimer.
  assert.ok(idleWxml.includes('>训练辅助计时<'))
  assert.equal(idleWxml.includes('不计入正式成绩与 PB'), false)
  assert.match(idleWxml, /<button[^>]*class="session-v2-history-btn"[^>]*bindtap="onHistory"[^>]*>[\s\S]*?本机历史[\s\S]*?<\/button>/)

  // Natural absence of Zone 3 (lanes / pre-selected swimmers / stagger / split timing).
  const v2ConfigSlice = idleWxml.slice(idxV2Config, idxOutsideFeedback)
  assert.doesNotMatch(v2ConfigSlice, /泳道|加道|删道|错峰|号位|分段计时|绑定队员/)

  // Zero nested <button> across entire session.wxml.
  let depth = 0
  for (const tok of wxml.matchAll(/<(\/?)button\b/g)) {
    if (tok[1] === '/') depth--
    else {
      assert.equal(depth, 0, 'nested <button> is strictly forbidden in session.wxml')
      depth++
    }
  }
  assert.equal(depth, 0)

  // Zero illegal WXML expressions & zero UX-2 forbidden colors or <svg>/data:image in WXML.
  for (const hex of UX2_FORBIDDEN_HEX) {
    assert.doesNotMatch(v2ConfigSlice, hex)
  }
  assert.doesNotMatch(wxml, /<svg\b|data:image/i)
  for (const m of wxml.matchAll(/\{\{([\s\S]*?)\}\}/g)) {
    const exprNoStrings = m[1].replace(/'[^']*'/g, "''")
    assert.doesNotMatch(exprNoStrings, /\bMath\.|\*\*|(?:^|[^&])&(?!&)|(?:^|[^|])\|(?!\|)|[\^~]|<<|>>/)
  }

  // User-visible text in session.wxml and tips must never expose V2/V3/v2.2/v2.0./v1. version labels.
  const visibleTexts = wxml
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(?:[^'">]|"[^"]*"|'[^']*')*>/g, '\n')
    .split(/\r?\n/).map(s => s.trim()).filter(Boolean)
  for (const text of visibleTexts) {
    const literalOnly = text.replace(/\{\{[\s\S]*?\}\}/g, '')
    assert.doesNotMatch(literalOnly, /\bV2\b|\bV3\b|v2\.2|v2\.0\.|v1\./i, `visible copy must not expose version label: ${text}`)
  }
  const tip = sessionTimerDef._v2Helpers.getSessionV2Tip('sessionCore')
  assert.ok(tip && tip.title && tip.lines.length >= 3)
  assert.doesNotMatch(tip.title + '\n' + tip.lines.join('\n'), /\bV2\b|\bV3\b|v2\.2|v2\.0\.|v1\./i)
})

test('V2-S04: zero horizontal scroll-view, V3 compact split formula & single-row 7-dist/5-stroke grids, >=44px outer touch targets, specificity <= (0,2,0), and rule order', () => {
  const wxml = fs.readFileSync(path.join(SESSION_DIR, 'session.wxml'), 'utf8')
  const wxss = fs.readFileSync(path.join(SESSION_DIR, 'session.wxss'), 'utf8')
  const v2Start = wxml.indexOf('<view class="session-v2-config">')
  const v2End = wxml.indexOf('</block>', v2Start)
  const v2Wxml = wxml.slice(v2Start, v2End)

  assert.doesNotMatch(v2Wxml, /<scroll-view\b|scroll-x/i, 'IDLE config must have zero horizontal scroll-view')
  assert.equal((v2Wxml.match(/class="session-v2-seg-group"/g) || []).length, 3, 'poolLength, strokeType, and startMode must use .session-v2-seg-group')
  assert.equal((v2Wxml.match(/class="session-v2-dist-row"/g) || []).length, 1, 'distanceMeters must use dedicated single-row .session-v2-dist-row')
  assert.equal((v2Wxml.match(/class="session-v2-stroke-row"/g) || []).length, 1, 'stroke must use dedicated single-row .session-v2-stroke-row')
  assert.match(v2Wxml, /class="session-v2-info-btn"[^>]*aria-label="[^"]+"/)
  assert.match(v2Wxml, /class="session-v2-more-head"[^>]*aria-expanded="\{\{v2MoreOpen\}\}"/)
  assert.match(v2Wxml, /class="session-v2-icon-info"/)
  assert.match(v2Wxml, /class="session-v2-chevron /)

  const appendedWxss = wxss.split(/\r?\n/).slice(316).join('\n')
  const rules = parseWxssRules(appendedWxss)

  // Solid-blue 64px split formula tokens (left project + 1rpx vertical divider + right start mode).
  const formulaRule = rules.find(r => r.selectors.includes('.session-v2-formula'))
  const formulaMainRule = rules.find(r => r.selectors.includes('.session-v2-formula-main'))
  const formulaDividerRule = rules.find(r => r.selectors.includes('.session-v2-formula-divider'))
  const formulaModeRule = rules.find(r => r.selectors.includes('.session-v2-formula-mode'))
  const formulaLabelRule = rules.find(r => r.selectors.includes('.session-v2-formula-label'))
  assert.ok(formulaRule && formulaMainRule && formulaDividerRule && formulaModeRule && formulaLabelRule)
  assert.match(formulaRule.body, /background\s*:\s*#1565D8/i)
  assert.match(formulaRule.body, /min-height\s*:\s*64px/i)
  assert.match(formulaRule.body, /border-radius\s*:\s*24rpx/i)
  assert.match(formulaRule.body, /flex-direction\s*:\s*row/i)
  assert.match(formulaMainRule.body, /font-size\s*:\s*2[0-2]px/i)
  assert.match(formulaMainRule.body, /font-weight\s*:\s*800/i)
  assert.match(formulaMainRule.body, /color\s*:\s*#FFFFFF/i)
  assert.match(formulaDividerRule.body, /width\s*:\s*1rpx/i)
  assert.match(formulaDividerRule.body, /rgba\(\s*255\s*,\s*255\s*,\s*255\s*,/i)
  assert.match(formulaModeRule.body, /font-size\s*:\s*1[7-9]px/i)
  assert.match(formulaModeRule.body, /font-weight\s*:\s*800/i)
  assert.match(formulaModeRule.body, /color\s*:\s*#FFFFFF/i)
  assert.match(formulaLabelRule.body, /font-size\s*:\s*11px/i)
  assert.match(formulaLabelRule.body, /rgba\(\s*255\s*,\s*255\s*,\s*255\s*,\s*0\.82\s*\)/i)

  // Dedicated single-row 7-equal distance row & 5-equal stroke row with zero horizontal scrolling.
  const distRowRule = rules.find(r => r.selectors.includes('.session-v2-dist-row'))
  const distPillRule = rules.find(r => r.selectors.includes('.session-v2-config .session-v2-dist-pill'))
  const distFaceRule = rules.find(r => r.selectors.includes('.session-v2-dist-face'))
  const strokeRowRule = rules.find(r => r.selectors.includes('.session-v2-stroke-row'))
  const strokePillRule = rules.find(r => r.selectors.includes('.session-v2-config .session-v2-stroke-pill'))
  const pillFaceRule = rules.find(r => r.selectors.includes('.session-v2-pill-face'))
  assert.ok(distRowRule && distPillRule && distFaceRule && strokeRowRule && strokePillRule && pillFaceRule)
  assert.match(distRowRule.body, /display\s*:\s*flex/i)
  assert.match(distRowRule.body, /flex-wrap\s*:\s*nowrap/i)
  assert.match(distRowRule.body, /width\s*:\s*100%/i)
  assert.match(distRowRule.body, /gap\s*:\s*(?:3px|6rpx)/i)
  assert.doesNotMatch(distRowRule.body, /overflow-x\s*:\s*(?:auto|scroll)/i)
  assert.match(distPillRule.body, /flex\s*:\s*1\s+1\s+0/i)
  assert.match(distPillRule.body, /min-width\s*:\s*0/i)
  assert.match(distFaceRule.body, /padding\s*:\s*0\s+2px/i)
  const distFs = distFaceRule.body.match(/font-size\s*:\s*(\d+(?:\.\d+)?)px/i)
  assert.ok(distFs && Number(distFs[1]) >= 11.5 && Number(distFs[1]) <= 12, 'distance pill font-size must be 11.5-12px')
  assert.match(strokeRowRule.body, /display\s*:\s*flex/i)
  assert.match(strokeRowRule.body, /flex-wrap\s*:\s*nowrap/i)
  assert.match(strokeRowRule.body, /width\s*:\s*100%/i)
  assert.doesNotMatch(strokeRowRule.body, /overflow-x\s*:\s*(?:auto|scroll)/i)
  assert.match(strokePillRule.body, /flex\s*:\s*1\s+1\s+0/i)
  assert.match(strokePillRule.body, /min-width\s*:\s*0/i)
  const faceHeight = pillFaceRule.body.match(/height\s*:\s*(\d+(?:\.\d+)?)px/i)
  assert.ok(faceHeight && Number(faceHeight[1]) >= 32 && Number(faceHeight[1]) <= 34, 'inner visual capsule height must be 32-34px')

  // All regular rules <= (0,2,0).
  for (const rule of rules) {
    for (const sel of rule.selectors) {
      if (/:active\b/.test(sel)) continue
      const spec = computeWxssSpecificity(sel)
      assert.ok(compareWxssSpecificity(spec, [0, 2, 0]) <= 0, `selector ${sel} specificity (${spec.join(',')}) must be <= (0,2,0)`)
    }
  }

  // >= 44px outer touch targets with border-box.
  for (const sel of [
    '.session-v2-config .session-v2-history-btn',
    '.session-v2-config .session-v2-pill',
    '.session-v2-config .session-v2-more-head',
    '.session-v2-config .session-v2-info-btn',
    '.session-v2-info-dialog .session-v2-info-close',
    '.session-v2-info-dialog .session-v2-info-confirm'
  ]) {
    const matched = rules.find(r => r.selectors.includes(sel))
    assert.ok(matched, `expected rule for ${sel}`)
    const m = matched.body.match(/min-height\s*:\s*(\d+(?:\.\d+)?)px/i)
    assert.ok(m && Number(m[1]) >= 44, `${sel} min-height must be >= 44px`)
    assert.match(matched.body, /box-sizing\s*:\s*border-box/i)
  }
  for (const sel of [
    '.session-v2-config .session-v2-history-btn',
    '.session-v2-config .session-v2-pill'
  ]) {
    const matched = rules.find(r => r.selectors.includes(sel))
    assert.match(matched.body, /background\s*:\s*transparent/i, `${sel} must use transparent outer hit area`)
  }
  const infoBtnRule = rules.find(r => r.selectors.includes('.session-v2-config .session-v2-info-btn'))
  assert.match(infoBtnRule.body, /min-width\s*:\s*44px/i)

  // Active & custom rules strictly AFTER base & default rules.
  const idxActiveFace = appendedWxss.indexOf('.session-v2-pill-active .session-v2-pill-face')
  assert.ok(idxActiveFace > appendedWxss.indexOf('.session-v2-pill-face'))
  assert.ok(idxActiveFace > appendedWxss.indexOf('.session-v2-dist-face'))
  assert.ok(idxActiveFace > appendedWxss.indexOf('.session-v2-stroke-face'))
  assert.ok(appendedWxss.indexOf('.session-v2-more-badge-custom') > appendedWxss.indexOf('.session-v2-more-badge-default'))
})

test('V2-S05: five real parameters preserve legacy regex ordering and canonical persistence', async t => {
  const wxml = fs.readFileSync(path.join(SESSION_DIR, 'session.wxml'), 'utf8')
  const [idle, live] = wxml.split('wx:elif="{{phase === \'PREPARING\'}}"')

  assert.match(idle, /类型<\/text>[\s\S]*?wx:for="\{\{strokeTypes\}\}"[^>]*data-field="strokeType"/)
  assert.match(idle, /wx:for="\{\{strokeOptions\}\}"[^>]*baseStroke === item[^>]*data-field="stroke"/)
  assert.match(idle, /wx:if="\{\{kickPending\}\}"[^>]*>混合泳不支持打腿，请选择一种打腿泳姿/)
  assert.doesNotMatch(live, /data-field="stroke(?:Type)?"/, 'no stroke/strokeType field allowed after PREPARING')

  const env = mountSessionV2(t)
  await flushAll()
  const { page } = env
  assert.equal(page.data.v2FormulaMain, '50m 自由泳')
  assert.equal(page.data.v2FormulaMeta, '25m池 · 手动按表')

  page.onOption({ currentTarget: { dataset: { field: 'poolLength', value: 50 } } })
  page.onOption({ currentTarget: { dataset: { field: 'distanceMeters', value: 100 } } })
  page.onOption({ currentTarget: { dataset: { field: 'strokeType', value: '打腿' } } })
  page.onOption({ currentTarget: { dataset: { field: 'stroke', value: '仰泳' } } })
  page.onOption({ currentTarget: { dataset: { field: 'startMode', value: 'voice' } } })

  assert.deepEqual(page.data.config, {
    poolLength: 50, distanceMeters: 100, stroke: '仰泳打腿', startMode: 'voice', announce: true
  })
  assert.equal(page.data.v2FormulaMain, '100m 仰泳打腿')
  assert.equal(page.data.v2FormulaMeta, '50m池 · 语音发令')
})

test('V2-S06: buildSessionV2Formula & getSessionV2Tip full matrix (9 strokes, kickPending, malformed inputs, whitelist)', () => {
  const { buildSessionV2Formula, getSessionV2Tip } = sessionTimerDef._v2Helpers

  // Default.
  assert.deepEqual(buildSessionV2Formula(TestSession.DEFAULT_CONFIG, false), {
    formulaMain: '50m 自由泳',
    formulaMeta: '25m池 · 手动按表'
  })

  // All 9 canonical strokes x 7 distances x 2 pools x 2 start modes.
  assert.equal(RESULT_STROKES.length, 9)
  for (const stroke of RESULT_STROKES) {
    for (const distanceMeters of DISTANCES) {
      const f = buildSessionV2Formula({ poolLength: 50, distanceMeters, stroke, startMode: 'voice' }, false)
      assert.equal(f.formulaMain, `${distanceMeters}m ${stroke}`)
      assert.equal(f.formulaMeta, '50m池 · 语音发令')
      assert.doesNotMatch(f.formulaMain, /打腿打腿/)
      assert.doesNotMatch(f.formulaMain + ' ' + f.formulaMeta, /道|人|组|预计|总时长|分段|\bV2\b|v2\.2/)
    }
  }

  // kickPending takes precedence and never repeats 打腿打腿 even if stroke is a kick stroke.
  assert.deepEqual(
    buildSessionV2Formula({ poolLength: 25, distanceMeters: 50, stroke: '混合泳', startMode: 'manual' }, true),
    { formulaMain: '50m 打腿 · 待选泳姿', formulaMeta: '25m池 · 手动按表' }
  )
  assert.deepEqual(
    buildSessionV2Formula({ poolLength: 50, distanceMeters: 200, stroke: '自由泳打腿', startMode: 'voice' }, true),
    { formulaMain: '200m 打腿 · 待选泳姿', formulaMeta: '50m池 · 语音发令' }
  )

  // Malformed inputs never throw and safely degrade.
  const malformed = [null, undefined, ' ', '', [], true, false, NaN, Infinity, { toString: null }, '混合泳打腿', '自由泳打腿打腿']
  for (const bad of malformed) {
    assert.doesNotThrow(() => {
      const r1 = buildSessionV2Formula(bad, bad)
      assert.equal(typeof r1.formulaMain, 'string')
      assert.equal(typeof r1.formulaMeta, 'string')
      assert.doesNotMatch(r1.formulaMain + r1.formulaMeta, /NaN|undefined|null|打腿打腿/)

      const r2 = buildSessionV2Formula({
        poolLength: bad, distanceMeters: bad, stroke: bad, startMode: bad
      }, false)
      assert.equal(r2.formulaMain, '— 泳姿待确认')
      assert.equal(r2.formulaMeta, '池长待确认 · 发令待确认')

      const r3 = buildSessionV2Formula({
        poolLength: bad, distanceMeters: bad, stroke: bad, startMode: bad
      }, true)
      assert.equal(r3.formulaMain, '— 打腿 · 待选泳姿')
    })
  }

  // Whitelist & prototype safety for getSessionV2Tip.
  const tip = getSessionV2Tip('sessionCore')
  assert.ok(tip && tip.key === 'sessionCore' && tip.title && tip.lines.length >= 3)
  assert.doesNotMatch(tip.title + tip.lines.join(' '), /coach-|club-|t-\d|sw-\d|\bV2\b|v2\.2/)
  tip.lines.push('mutated')
  assert.notEqual(getSessionV2Tip('sessionCore').lines.at(-1), 'mutated', 'returned lines must be a defensive copy')
  for (const badKey of ['', ' ', 'unknown', '__proto__', 'constructor', 'toString', null, undefined, [], { toString: null }]) {
    assert.doesNotThrow(() => assert.equal(getSessionV2Tip(badKey), null))
  }
})

test('V2-S07: more settings collapsed by default, static gray/blue status badges, summary helper, and announce preference persistence', async t => {
  const { buildSessionV2MoreSummary } = sessionTimerDef._v2Helpers
  const wxml = fs.readFileSync(path.join(SESSION_DIR, 'session.wxml'), 'utf8')
  const wxss = fs.readFileSync(path.join(SESSION_DIR, 'session.wxss'), 'utf8')

  // Static <text> status badge has zero tap handlers.
  const badgeMatch = wxml.match(/<text[^>]*class="session-v2-more-badge[^"]*"[^>]*>[\s\S]*?<\/text>/)
  assert.ok(badgeMatch, 'more settings badge <text> must exist')
  assert.doesNotMatch(badgeMatch[0], /\b(?:bind|catch)\w+=/i, 'status badge must be static text with no click handler')

  // Neutral gray default badge (V3 deepened contrast) vs light-blue custom badge tokens.
  const rules = parseWxssRules(wxss.split(/\r?\n/).slice(316).join('\n'))
  const defRule = rules.find(r => r.selectors.includes('.session-v2-more-badge-default'))
  const custRule = rules.find(r => r.selectors.includes('.session-v2-more-badge-custom'))
  assert.ok(defRule && custRule)
  assert.match(defRule.body, /background\s*:\s*#F1F5F9/i)
  assert.match(defRule.body, /color\s*:\s*#3E4E66/i)
  assert.match(defRule.body, /border-color\s*:\s*#E2E8F0/i)
  assert.match(defRule.body, /font-weight\s*:\s*600/i)
  assert.match(custRule.body, /background\s*:\s*#EAF2FE/i)
  assert.match(custRule.body, /color\s*:\s*#1565D8/i)
  assert.match(custRule.body, /border-color\s*:\s*#C4D9FA/i)
  assert.match(custRule.body, /font-weight\s*:\s*700/i)

  // Summary helper & malformed-input resilience.
  assert.deepEqual(buildSessionV2MoreSummary({ announce: true }), {
    moreSummary: '成绩播报已开启 · 音频署名与说明',
    moreIsDefault: true
  })
  assert.deepEqual(buildSessionV2MoreSummary({ announce: false }), {
    moreSummary: '成绩播报已关闭 · 音频署名与说明',
    moreIsDefault: false
  })
  for (const bad of [null, undefined, ' ', [], true, false, { announce: 'false' }, { announce: 0 }, { toString: null }]) {
    assert.deepEqual(buildSessionV2MoreSummary(bad), {
      moreSummary: '成绩播报已开启 · 音频署名与说明',
      moreIsDefault: true
    })
  }

  // Runtime toggle & announce persistence across reopen.
  const env = mountSessionV2(t)
  await flushAll()
  assert.equal(env.page.data.v2MoreOpen, false)
  assert.equal(env.page.data.v2MoreIsDefault, true)
  assert.equal(env.page.data.v2MoreSummary, '成绩播报已开启 · 音频署名与说明')

  assert.equal(env.page.onToggleV2More(), true)
  assert.equal(env.page.data.v2MoreOpen, true)
  env.page.onAnnounceChange({ detail: { value: false } })
  assert.equal(env.page.data.config.announce, false)
  assert.equal(env.page.data.v2MoreIsDefault, false)
  assert.equal(env.page.data.v2MoreSummary, '成绩播报已关闭 · 音频署名与说明')

  const reopened = await env.reopen()
  assert.equal(reopened.data.v2MoreOpen, false, 'more settings must default collapsed on reopen')
  assert.equal(reopened.data.config.announce, false, 'announce preference must persist across reopen')
  assert.equal(reopened.data.v2MoreIsDefault, false)
  assert.equal(reopened.data.v2MoreSummary, '成绩播报已关闭 · 音频署名与说明')
})

test('V2-S08: verbatim audio credit migration (exact 3 user-select, zero selectable) and exact 2 #1769BF switches outside buttons', () => {
  const wxml = fs.readFileSync(path.join(SESSION_DIR, 'session.wxml'), 'utf8')

  assert.equal((wxml.match(/<text\b[^>]*\buser-select\b/g) || []).length, 3)
  assert.doesNotMatch(wxml, /<text\b[^>]*\bselectable\b/)

  const moreBodyMatch = wxml.match(/<view wx:if="\{\{v2MoreOpen\}\}" class="session-v2-more-body">([\s\S]*?)<\/view>\s*<\/view>\s*<\/view>/)
  assert.ok(moreBodyMatch, 'v2MoreOpen body must exist as sibling outside fold button')
  const moreBody = moreBodyMatch[1]
  assert.equal((moreBody.match(/<text\b[^>]*\buser-select\b/g) || []).length, 3)
  for (const snippet of [
    '音频署名 · zh_syllabs © 2013 Wang Chen、Lopez Hugo、Vion Nicolas。录音 Chen Wang。16 个音节经裁切、归一化、变速、拼接及 AAC 转码，改编录音沿用 CC BY-SA 3.0。',
    '来源 https://github.com/hugolpz/audio-cmn/tree/master/64k/syllabs',
    '许可 https://creativecommons.org/licenses/by-sa/3.0/',
    '英文口令由 speak.js / eSpeak 1.45.04 合成。短哨、长哨和电子发令信号由项目本地合成。'
  ]) {
    assert.ok(moreBody.includes(snippet), `missing verbatim audio credit snippet: ${snippet}`)
  }

  // Exact 2 switches with #1769BF across entire session.wxml, and never nested inside <button>.
  const switches = wxml.match(/<switch\b[^>]*>/g) || []
  assert.equal(switches.length, 2)
  for (const sw of switches) assert.match(sw, /color="#1769BF"/)

  let btnDepth = 0
  for (const tok of wxml.matchAll(/<(\/?)(button|switch)\b/g)) {
    if (tok[2] === 'button') btnDepth += tok[1] === '/' ? -1 : 1
    else assert.equal(btnDepth, 0, '<switch> must never be nested inside <button>')
  }
})

test('V2-S09: complete v2Info mutual-exclusion guard matrix, native modal tracking, and safely-closed previous group never blocks Group 2', async t => {
  const env = mountSessionV2(t)
  await flushAll()
  const { page, wx } = env
  const openCore = () => page.onOpenV2Info({ currentTarget: { dataset: { key: 'sessionCore' } } })

  // Whitelist enforcement.
  assert.equal(page.onOpenV2Info({ currentTarget: { dataset: { key: 'invalid' } } }), false)
  assert.equal(openCore(), true)
  assert.equal(page.data.v2InfoVisible, true)
  assert.equal(page.data.v2InfoKey, 'sessionCore')
  assert.equal(page.onCloseV2Info(), true)
  assert.equal(page.data.v2InfoVisible, false)
  assert.equal(page.onCloseV2Info(), false)

  // Exhaustive guard matrix (every flag must block onOpenV2Info).
  const guardMutations = [
    ['!_visible', () => { page._visible = false; return () => { page._visible = true } }],
    ['_unloading', () => { page._unloading = true; return () => { page._unloading = false } }],
    ['_unloaded', () => { page._unloaded = true; return () => { page._unloaded = false } }],
    ['activeMode!=session', () => { page.data.activeMode = 'drill'; return () => { page.data.activeMode = 'session' } }],
    ['host non-session', () => { const prev = page._host; page._host = { getActiveMode: () => 'interval', isLocked: () => false }; return () => { page._host = prev } }],
    ['host locked', () => { const prev = page._host; page._host = { getActiveMode: () => 'session', isLocked: () => true }; return () => { page._host = prev } }],
    ['_drillNavigating', () => { page._drillNavigating = { epoch: page._epoch }; return () => { page._drillNavigating = null } }],
    ['_handoffPreview', () => { page._handoffPreview = true; return () => { page._handoffPreview = false } }],
    ['data.v2HandoffPreview', () => { page.data.v2HandoffPreview = true; return () => { page.data.v2HandoffPreview = false } }],
    ['_needsResume', () => { page._needsResume = true; return () => { page._needsResume = false } }],
    ['_storeProblem', () => { page._storeProblem = 'err'; return () => { page._storeProblem = '' } }],
    ['_storageError', () => { page._storageError = 'err'; return () => { page._storageError = '' } }],
    ['_preferenceError', () => { page._preferenceError = 'err'; return () => { page._preferenceError = '' } }],
    ['_saveTimer', () => { page._saveTimer = 1; return () => { page._saveTimer = null } }],
    ['!_store', () => { const s = page._store; page._store = null; return () => { page._store = s } }],
    ['_store.review', () => { const s = page._store; page._store = { review: true, session: null }; return () => { page._store = s } }],
    ['unclosed _store.session', () => { const s = page._store; page._store = { review: false, session: { state: { id: 'u-1', closed: false } }, isArchived: () => false }; return () => { page._store = s } }],
    ['_kickPending', () => { page._kickPending = true; return () => { page._kickPending = false } }],
    ['_pendingKickDraft', () => { page._pendingKickDraft = { ...OWNER_A, config: page._config }; return () => { page._pendingKickDraft = null } }],
    ['rosterOpen', () => { page.data.rosterOpen = true; return () => { page.data.rosterOpen = false } }],
    ['historyOpen', () => { page.data.historyOpen = true; return () => { page.data.historyOpen = false } }],
    ['confirmEnd', () => { page.data.confirmEnd = true; return () => { page.data.confirmEnd = false } }],
    ['_endPrompt', () => { page._endPrompt = true; return () => { page._endPrompt = false } }],
    ['_submitRun', () => { page._submitRun = {}; return () => { page._submitRun = null } }],
    ['_exportRun', () => { page._exportRun = {}; return () => { page._exportRun = null } }],
    ['_matchRun', () => { page._matchRun = {}; return () => { page._matchRun = null } }],
    ['rosterBusy', () => { page.data.rosterBusy = true; return () => { page.data.rosterBusy = false } }],
    ['matching', () => { page.data.matching = true; return () => { page.data.matching = false } }],
    ['submitting', () => { page.data.submitting = true; return () => { page.data.submitting = false } }],
    ['exporting', () => { page.data.exporting = true; return () => { page.data.exporting = false } }],
    ['_leaving', () => { page._leaving = {}; return () => { page._leaving = null } }],
    ['_leavingAssistant', () => { page._leavingAssistant = true; return () => { page._leavingAssistant = false } }],
    ['data.leaving', () => { page.data.leaving = true; return () => { page.data.leaving = false } }],
    ['_contact', () => { page._contact = {}; return () => { page._contact = null } }],
    ['nativeModal in flight', () => { page._v2NativeModalCount = 1; return () => { page._v2NativeModalCount = 0 } }],
    ['expired relayed auth', () => {
      const prevExp = page._handoffAuthExpiresAt
      const prevAuth = page._auth
      page._handoffAuthExpiresAt = Date.now() - 1
      return () => {
        page._handoffAuthExpiresAt = prevExp
        page._auth = prevAuth
      }
    }]
  ]

  for (const [label, mutate] of guardMutations) {
    const restore = mutate()
    try {
      assert.equal(openCore(), false, `guard [${label}] must block onOpenV2Info`)
      assert.equal(page.data.v2InfoVisible, false)
    } finally {
      restore()
    }
  }
  assert.equal(openCore(), true, 'all guards restored -> onOpenV2Info must succeed again')
  page.onCloseV2Info()

  // Native wx.showModal tracking on onRemoveHistory & idempotent release across success + complete.
  env.press(); env.advance(12000); env.press(); env.finish()
  // Group 1 finished -> onKeepLocal closes & archives it, leaving _store.session non-null with closed === true!
  const group1Id = page._session.state.id
  page.onKeepLocal()
  assert.equal(page.data.phase, 'IDLE')
  assert.ok(page._store.session && page._store.session.state.closed === true, 'closed group stays in _store.session for writer begin check')
  assert.equal(openCore(), true, 'CRITICAL: safely closed & archived previous group in _store.session must NOT block Group 2 v2Info')
  page.onCloseV2Info()

  // Open history -> trigger onRemoveHistory native modal -> verify _v2NativeModalCount blocks while in-flight and decrements idempotently.
  page.onHistory()
  page.onRemoveHistory({ currentTarget: { dataset: { id: group1Id } } })
  assert.equal(page._v2NativeModalCount, 1)
  assert.equal(wx.modals.length, 1)
  const m = wx.modals[0]
  assert.equal(openCore(), false)
  m.success({ confirm: false })
  m.complete({ errMsg: 'showModal:ok' })
  assert.equal(page._v2NativeModalCount, 0, 'success + complete must decrement idempotently to 0')
  page.onCloseHistory()
  assert.equal(openCore(), true)
  page.onCloseV2Info()

  // Group 2: submit(stay) -> onBack() closes & archives -> reopen -> _store.session is closed & archived -> MUST NOT block v2Info!
  env.press(); env.advance(15000); env.press(); env.finish()
  await page.onOpenRoster({ currentTarget: { dataset: {} } })
  await page.onChooseAthlete({ currentTarget: { dataset: { id: 'sw-1' } } })
  page.onCloseRoster()
  await page.onSubmit({ currentTarget: { dataset: { destination: 'stay' } } })
  page.onBack()
  const reopened = await env.reopen()
  assert.equal(reopened.data.phase, 'IDLE')
  assert.ok(reopened._store.session && reopened._store.session.state.closed === true)
  assert.equal(
    reopened.onOpenV2Info({ currentTarget: { dataset: { key: 'sessionCore' } } }),
    true,
    'reopened page with safely closed archived _store.session must allow v2Info'
  )
  reopened.onCloseV2Info()

  // Group 3: submit(next) -> advances to IDLE with closed _store.session -> MUST NOT block v2Info!
  env.press(); env.advance(16000); env.press(); env.finish()
  await reopened.onOpenRoster({ currentTarget: { dataset: {} } })
  await reopened.onChooseAthlete({ currentTarget: { dataset: { id: 'sw-1' } } })
  reopened.onCloseRoster()
  await reopened.onSubmit({ currentTarget: { dataset: { destination: 'next' } } })
  assert.equal(reopened.data.phase, 'IDLE')
  assert.ok(reopened._store.session && reopened._store.session.state.closed === true)
  assert.equal(
    reopened.onOpenV2Info({ currentTarget: { dataset: { key: 'sessionCore' } } }),
    true,
    'onSubmit(next) closed previous group must NOT block next group v2Info'
  )
})

test('V2-S10: opening v2Info then starting (manual/voice), opening history, resuming history, kickPending, storage retry, identity switch, auth loss, and onHide cleans cleanly', async t => {
  const env = mountSessionV2(t)
  await flushAll()
  const { page, wx } = env
  const openInfo = () => assert.equal(page.onOpenV2Info({ currentTarget: { dataset: { key: 'sessionCore' } } }), true)

  // 1. Manual start merges cleanup into L724 with 0 extra setData.
  page.onToggleV2More()
  openInfo()
  assert.equal(page.data.v2MoreOpen, true)
  assert.equal(page.data.v2InfoVisible, true)
  env.patches.length = 0
  env.press()
  assert.equal(page.data.phase, 'RUNNING')
  assert.equal(page.data.v2InfoVisible, false)
  assert.equal(page.data.v2MoreOpen, false)
  // Expect strictly 2 patches: L724 (clock reset + merged V2 close) + _beginRun _publish().
  assert.equal(env.patches.length, 2, 'manual start must merge V2 close into L724 with 0 extra setData')
  env.advance(10000); env.press(); env.finish()
  page.onKeepLocal()

  // 2. Voice start merges cleanup into L724 with 0 extra setData.
  page.onOption({ currentTarget: { dataset: { field: 'startMode', value: 'voice' } } })
  page.onToggleV2More()
  openInfo()
  env.patches.length = 0
  env.press()
  assert.equal(page.data.phase, 'PREPARING')
  assert.equal(page.data.v2InfoVisible, false)
  assert.equal(page.data.v2MoreOpen, false)
  assert.equal(env.patches.length, 2, 'voice start must merge V2 close into L724 with 0 extra setData')
  page.onCancelStart()
  page.onOption({ currentTarget: { dataset: { field: 'startMode', value: 'manual' } } })

  // 3. onHistory in IDLE merges v2Info close into the single history setData.
  openInfo()
  env.patches.length = 0
  page.onHistory()
  assert.equal(page.data.historyOpen, true)
  assert.equal(page.data.v2InfoVisible, false)
  assert.equal(env.patches.length, 1, 'onHistory must merge v2Info close into single setData')
  page.onCloseHistory()

  // 4. Kick pending trigger dismisses v2Info synchronously in _publish.
  page.onOption({ currentTarget: { dataset: { field: 'stroke', value: '混合泳' } } })
  openInfo()
  page.onOption({ currentTarget: { dataset: { field: 'strokeType', value: '打腿' } } })
  assert.equal(page.data.kickPending, true)
  assert.equal(page.data.v2InfoVisible, false)
  assert.equal(page.data.v2FormulaMain, '50m 打腿 · 待选泳姿')
  page.onOption({ currentTarget: { dataset: { field: 'stroke', value: '自由泳' } } })

  // 5. onRetryStorage closes v2Info in IDLE.
  openInfo()
  page.onRetryStorage()
  assert.equal(page.data.v2InfoVisible, false)

  // 6. Identity switch (Coach A -> Coach B, both allowed) resets v2Info & v2MoreOpen cleanly.
  page.onToggleV2More()
  openInfo()
  wx.state.owner = { account: 'coach-B', scope: 'club-B' }
  await page.onVerify()
  assert.equal(page.data.access, 'allowed')
  assert.equal(page.data.v2InfoVisible, false)
  assert.equal(page.data.v2MoreOpen, false)

  // 7. Permission revocation (denied) & offline (unknown) close v2Info & scrub V2 display.
  openInfo()
  wx.triggerNetwork(false)
  assert.equal(page.data.access, 'unknown')
  assert.equal(page.data.v2InfoVisible, false)
  assert.equal(page.data.v2FormulaMain, '')
  wx.triggerNetwork(true)
  await flushAll()
  assert.equal(page.data.access, 'allowed')

  openInfo()
  wx.state.role = 'parent'
  await page.onVerify()
  assert.equal(page.data.access, 'denied')
  assert.equal(page.data.v2InfoVisible, false)
  assert.equal(page.data.v2FormulaMain, '')
  wx.state.role = 'coach'
  await page.onVerify()

  // 8. Background onHide closes v2Info & collapses v2MoreOpen cleanly.
  page.onToggleV2More()
  openInfo()
  page.onHide()
  assert.equal(page.data.v2InfoVisible, false)
  assert.equal(page.data.v2MoreOpen, false)
  assert.equal(page.data.v2FormulaMain, '')
  page.onShow()
  await flushAll()

  // 9. History takeover (onResumeHistory) collapses v2MoreOpen and closes v2Info BEFORE leaving IDLE,
  // emitting ZERO V2 keys in any setData invoked while page._phase() !== 'IDLE' and 0 extra setData.
  env.press(); env.advance(11000); env.press(); env.finish()
  const takeId = page._session.state.id
  await page.onOpenRoster({ currentTarget: { dataset: {} } })
  await page.onChooseAthlete({ currentTarget: { dataset: { id: 'sw-1' } } })
  page.onCloseRoster()
  wx.setCloudResponder(name => name === 'saveResult' ? { ok: false, error: { code: 'RESULT_SAVE_RETRYABLE' } } : undefined)
  await page.onSubmit({ currentTarget: { dataset: { destination: 'stay' } } })
  wx.setCloudResponder(null)
  page.onKeepLocal()
  wx.modals.at(-1).success({ confirm: true })
  assert.equal(page.data.phase, 'IDLE')

  const runResumeWithPhaseIntercept = () => {
    const origSetData = page.setData
    const trace = []
    page.setData = function (patch) {
      trace.push({
        phase: this._phase(),
        patch: structuredClone(patch),
        keys: Object.keys(patch)
      })
      return origSetData.call(this, patch)
    }
    try {
      page.onResumeHistory()
    } finally {
      page.setData = origSetData
    }
    return trace
  }

  // 9a. Normal flow with v2MoreOpen expanded before opening history.
  page.onToggleV2More()
  assert.equal(page.data.v2MoreOpen, true)
  page.onHistory()
  page.onReadHistory({ currentTarget: { dataset: { id: takeId } } })
  assert.equal(page.data.historyRetry, true)
  const resumeTrace1 = runResumeWithPhaseIntercept()
  assert.equal(resumeTrace1.length, 2, 'onResumeHistory with v2MoreOpen must emit strictly 2 setData calls (0 extra)')
  assert.equal(resumeTrace1[0].phase, 'IDLE', 'V2 & history cleanup must happen while _phase() is still IDLE')
  assert.equal(resumeTrace1[0].patch.v2MoreOpen, false)
  assert.ok(resumeTrace1.some(entry => entry.phase !== 'IDLE'), 'must observe post-adopt non-IDLE patch')
  for (const entry of resumeTrace1) {
    if (entry.phase !== 'IDLE') {
      assert.deepEqual(
        findSessionForbiddenV2Paths(entry.patch),
        [],
        `non-IDLE (${entry.phase}) setData during onResumeHistory must carry ZERO V2 keys`
      )
      for (const key of entry.keys) {
        assert.equal(SESSION_V2_KEYS.has(key), false, `non-IDLE patch key must not be V2 key: ${key}`)
      }
    }
  }
  assert.equal(page._phase(), 'FINISHED')
  assert.equal(page.data.phase, 'FINISHED')
  assert.equal(page.data.historyOpen, false)
  assert.equal(page.data.v2MoreOpen, false)
  assert.equal(page.data.v2InfoVisible, false)
  assert.equal(page._session.state.id, takeId)

  // 9b. Combined v2MoreOpen + residual v2Info* also cleans strictly in IDLE with 0 extra setData and 0 non-IDLE V2 keys.
  page.onKeepLocal()
  wx.modals.at(-1).success({ confirm: true })
  assert.equal(page.data.phase, 'IDLE')
  page.onToggleV2More()
  page.onHistory()
  page.onReadHistory({ currentTarget: { dataset: { id: takeId } } })
  assert.equal(page.data.historyRetry, true)
  Object.assign(page.data, {
    v2InfoVisible: true,
    v2InfoKey: 'sessionCore',
    v2InfoTitle: '测验参数与发令说明',
    v2InfoLines: ['residual']
  })
  const resumeTrace2 = runResumeWithPhaseIntercept()
  assert.equal(resumeTrace2.length, 2, 'onResumeHistory with v2MoreOpen + residual v2Info must emit strictly 2 setData calls')
  assert.equal(resumeTrace2[0].phase, 'IDLE')
  assert.equal(resumeTrace2[0].patch.v2MoreOpen, false)
  assert.equal(resumeTrace2[0].patch.v2InfoVisible, false)
  assert.ok(resumeTrace2.some(entry => entry.phase !== 'IDLE'))
  for (const entry of resumeTrace2) {
    if (entry.phase !== 'IDLE') {
      assert.deepEqual(findSessionForbiddenV2Paths(entry.patch), [])
    }
  }
  assert.equal(page._phase(), 'FINISHED')
  assert.equal(page.data.phase, 'FINISHED')
  assert.equal(page.data.historyOpen, false)
  assert.equal(page.data.v2MoreOpen, false)
  assert.equal(page.data.v2InfoVisible, false)
  assert.equal(page.data.v2InfoKey, '')
  assert.equal(page.data.v2InfoTitle, '')
  assert.deepEqual(page.data.v2InfoLines, [])
})

test('V2-S10b: onCloseV2Info with residual v2InfoVisible emits strictly 0 setData and clears memory across hidden, non-session, non-IDLE, handoffPreview, unauthorized, and unloading/unloaded states', async t => {
  const env = mountSessionV2(t)
  await flushAll()
  const { page } = env

  const seedResidualV2Info = () => {
    Object.assign(page.data, {
      v2InfoVisible: true,
      v2InfoKey: 'sessionCore',
      v2InfoTitle: '测验参数与发令说明',
      v2InfoLines: ['残留说明']
    })
  }

  const assertMemoryCleared = label => {
    assert.equal(page.data.v2InfoVisible, false, `${label}: v2InfoVisible must be cleared in memory`)
    assert.equal(page.data.v2InfoKey, '', `${label}: v2InfoKey must be cleared in memory`)
    assert.equal(page.data.v2InfoTitle, '', `${label}: v2InfoTitle must be cleared in memory`)
    assert.deepEqual(page.data.v2InfoLines, [], `${label}: v2InfoLines must be cleared in memory`)
  }

  // Sanity check: in normal visible, authorized, non-preview session IDLE state, onCloseV2Info emits strictly 1 setData.
  seedResidualV2Info()
  env.patches.length = 0
  assert.equal(page.onCloseV2Info(), true)
  assert.equal(env.patches.length, 1, 'normal IDLE session close must emit strictly 1 setData')
  assert.deepEqual(env.patches[0], {
    v2InfoVisible: false,
    v2InfoKey: '',
    v2InfoTitle: '',
    v2InfoLines: []
  })
  assertMemoryCleared('normal IDLE')

  const illegalStates = [
    ['hidden (!_visible)', () => { page._visible = false; return () => { page._visible = true } }],
    ['non-session activeMode', () => { page.data.activeMode = 'drill'; return () => { page.data.activeMode = 'session' } }],
    ['host non-session mode', () => {
      const prev = page._host
      page._host = { getActiveMode: () => 'interval', isLocked: () => false }
      return () => { page._host = prev }
    }],
    ['host locked', () => {
      const prev = page._host
      page._host = { getActiveMode: () => 'session', isLocked: () => true }
      return () => { page._host = prev }
    }],
    ['PREPARING phase', () => {
      const prev = page._session
      page._session = { state: { phase: 'PREPARING' } }
      return () => { page._session = prev }
    }],
    ['RUNNING phase', () => {
      const prev = page._session
      page._session = { state: { phase: 'RUNNING' } }
      return () => { page._session = prev }
    }],
    ['FINISHED phase', () => {
      const prev = page._session
      page._session = { state: { phase: 'FINISHED' } }
      return () => { page._session = prev }
    }],
    ['handoff preview flag', () => { page._handoffPreview = true; return () => { page._handoffPreview = false } }],
    ['v2HandoffPreview data flag', () => { page.data.v2HandoffPreview = true; return () => { page.data.v2HandoffPreview = false } }],
    ['auth denied', () => {
      const prev = page._auth
      page._auth = { status: 'denied' }
      return () => { page._auth = prev }
    }],
    ['auth unknown', () => {
      const prev = page._auth
      page._auth = { status: 'unknown' }
      return () => { page._auth = prev }
    }],
    ['auth null', () => {
      const prev = page._auth
      page._auth = null
      return () => { page._auth = prev }
    }],
    ['owner scope mismatch', () => {
      const prev = page._owner
      page._owner = { account: 'coach-B', scope: 'club-B' }
      return () => { page._owner = prev }
    }],
    ['owner missing (null)', () => {
      const prev = page._owner
      page._owner = null
      return () => { page._owner = prev }
    }],
    ['empty owner & auth missing account/scope', () => {
      const prevOwner = page._owner
      const prevAuth = page._auth
      page._owner = {}
      page._auth = { status: 'allowed' }
      return () => { page._owner = prevOwner; page._auth = prevAuth }
    }],
    ['leaving assistant', () => {
      const prev = page._leavingAssistant
      page._leavingAssistant = true
      return () => { page._leavingAssistant = prev }
    }],
    ['expired relayed auth', () => {
      const prevExp = page._handoffAuthExpiresAt
      page._handoffAuthExpiresAt = Date.now() - 1
      return () => { page._handoffAuthExpiresAt = prevExp }
    }],
    ['exact expiry boundary relayed auth', () => {
      const prevExp = page._handoffAuthExpiresAt
      page._handoffAuthExpiresAt = Date.now()
      return () => { page._handoffAuthExpiresAt = prevExp }
    }],
    ['unloading state', () => { page._unloading = true; return () => { page._unloading = false } }],
    ['unloaded state', () => { page._unloaded = true; return () => { page._unloaded = false } }]
  ]

  for (const [label, mutate] of illegalStates) {
    seedResidualV2Info()
    const restore = mutate()
    env.patches.length = 0
    try {
      assert.equal(page.onCloseV2Info(), true, `${label}: residual v2Info should be cleared`)
      assert.equal(env.patches.length, 0, `${label}: onCloseV2Info must emit strictly 0 setData`)
      assertMemoryCleared(label)
    } finally {
      restore()
    }
  }

  // Deadline-crossing boundary regression: onCloseV2Info must NOT perform a second clock check via _hasScope(),
  // must NEVER trigger _enforceRelayedAuthFreshness/_expireRelayedAuth/_publish, and must keep normal close intact.
  const origHasScope = page._hasScope
  const origEnforceFreshness = page._enforceRelayedAuthFreshness
  const origExpireRelayedAuth = page._expireRelayedAuth
  const origPublish = page._publish
  const sideEffects = { hasScope: 0, enforceFreshness: 0, expireRelayedAuth: 0, publish: 0 }
  page._hasScope = function (...args) { sideEffects.hasScope++; return origHasScope.apply(this, args) }
  page._enforceRelayedAuthFreshness = function (...args) { sideEffects.enforceFreshness++; return origEnforceFreshness.apply(this, args) }
  page._expireRelayedAuth = function (...args) { sideEffects.expireRelayedAuth++; return origExpireRelayedAuth.apply(this, args) }
  page._publish = function (...args) { sideEffects.publish++; return origPublish.apply(this, args) }
  const origDateNow = Date.now
  const prevExp = page._handoffAuthExpiresAt
  const prevOwner = page._owner
  try {
    const deadline = WALL + 5000
    // (a) Clock crosses deadline between 1st and 2nd Date.now() while owner mismatches -> strictly 0 setData,
    // 0 _hasScope/_publish side effects, auth untouched, and memory cleared.
    let nowCalls = 0
    Date.now = () => (++nowCalls === 1 ? deadline - 1 : deadline)
    page._handoffAuthExpiresAt = deadline
    page._owner = { account: 'coach-B', scope: 'club-B' }
    seedResidualV2Info()
    env.patches.length = 0
    assert.equal(page.onCloseV2Info(), true)
    assert.equal(nowCalls, 1, 'onCloseV2Info must read Date.now at most once')
    assert.deepEqual(sideEffects, { hasScope: 0, enforceFreshness: 0, expireRelayedAuth: 0, publish: 0 })
    assert.equal(env.patches.length, 0, 'deadline-crossing owner mismatch must emit strictly 0 setData')
    assert.equal(page._auth.status, 'allowed', 'must not mutate auth status via implicit expiry')
    assert.equal(page._handoffAuthExpiresAt, deadline)
    assertMemoryCleared('deadline-crossing owner mismatch')

    // (b) Clock crosses deadline between 1st and 2nd Date.now() while valid owner & unexpired at 1st check ->
    // strictly 1 single clock read, 0 _hasScope/_expireRelayedAuth/_publish side effects, and normal 1 setData close.
    nowCalls = 0
    page._owner = prevOwner
    seedResidualV2Info()
    env.patches.length = 0
    assert.equal(page.onCloseV2Info(), true)
    assert.equal(nowCalls, 1, 'valid unexpired close must read Date.now strictly once (no TOCTOU second read)')
    assert.deepEqual(sideEffects, { hasScope: 0, enforceFreshness: 0, expireRelayedAuth: 0, publish: 0 })
    assert.equal(env.patches.length, 1, 'valid unexpired close must emit strictly 1 v2Info clear setData')
    assert.deepEqual(env.patches[0], {
      v2InfoVisible: false,
      v2InfoKey: '',
      v2InfoTitle: '',
      v2InfoLines: []
    })
    assert.equal(page._auth.status, 'allowed')
    assert.equal(page._handoffAuthExpiresAt, deadline)
    assertMemoryCleared('valid unexpired boundary close')
  } finally {
    Date.now = origDateNow
    page._handoffAuthExpiresAt = prevExp
    page._owner = prevOwner
    page._hasScope = origHasScope
    page._enforceRelayedAuthFreshness = origEnforceFreshness
    page._expireRelayedAuth = origExpireRelayedAuth
    page._publish = origPublish
  }

  // Real onUnload() followed by residual v2InfoVisible -> strictly 0 setData and memory cleared.
  page.onUnload()
  seedResidualV2Info()
  const patchesAfterUnload = env.patches.length
  assert.equal(page.onCloseV2Info(), true)
  assert.equal(env.patches.length, patchesAfterUnload, 'post-onUnload residual onCloseV2Info must emit strictly 0 setData')
  assert.deepEqual(env.unloadingSetDataCalls, [])
  assertMemoryCleared('post-onUnload residual')
})

test('V2-S11: same-owner _pendingKickDraft survives cross-mode round-trip & hide/show, while club/account switch isolates completely', async t => {
  const env = mountSessionV2(t, { withHost: true })
  await flushAll()
  const { page, wx } = env

  // Activate kickPending on Coach A / Club A.
  page.onOption({ currentTarget: { dataset: { field: 'stroke', value: '混合泳' } } })
  page.onOption({ currentTarget: { dataset: { field: 'strokeType', value: '打腿' } } })
  assert.equal(page._kickPending, true)
  assert.ok(page._pendingKickDraft)
  assert.equal(page.data.v2FormulaMain, '50m 打腿 · 待选泳姿')

  // Round-trip session -> drill -> session preserves same-owner _pendingKickDraft.
  assert.equal(page.onOpenDrill(), true)
  await flushAll()
  assert.equal(page.data.activeMode, 'drill')
  assert.equal(page.data.v2FormulaMain, '')
  assert.ok(page._pendingKickDraft, 'UI cleanup on deactivate must NEVER delete same-owner _pendingKickDraft')
  env.getChild().onSwitchToTestTimer()
  await flushAll()
  assert.equal(page.data.activeMode, 'session')
  assert.equal(page._kickPending, true)
  assert.equal(page.data.kickPending, true)
  assert.equal(page.data.v2FormulaMain, '50m 打腿 · 待选泳姿')

  // Round-trip session -> interval -> session preserves same-owner _pendingKickDraft.
  assert.equal(page.onOpenInterval(), true)
  await flushAll()
  assert.equal(page.data.activeMode, 'interval')
  assert.ok(page._pendingKickDraft)
  env.getChild().onSwitchToSession()
  await flushAll()
  assert.equal(page.data.activeMode, 'session')
  assert.equal(page._kickPending, true)
  assert.equal(page.data.v2FormulaMain, '50m 打腿 · 待选泳姿')

  // Hide -> Show under same owner preserves _pendingKickDraft.
  page.onHide()
  page.onShow()
  await flushAll()
  assert.equal(page._kickPending, true)
  assert.equal(page.data.v2FormulaMain, '50m 打腿 · 待选泳姿')

  // Switching club isolates and clears _pendingKickDraft completely.
  wx.state.owner = { account: 'coach-A', scope: 'club-B' }
  await page.onVerify()
  assert.equal(page._kickPending, false)
  assert.equal(page._pendingKickDraft, null)
  assert.equal(page.data.kickPending, false)
  assert.equal(page.data.v2FormulaMain, '50m 自由泳')
})

test('V2-S12: zero V2 pollution across real persisted preferences, snapshots, archive, history, 10-field saveResult, handoff, and internal config/session', async t => {
  // Negative self-proof for recursive V2 scanner.
  assert.ok(findSessionForbiddenV2Paths({ v2FormulaMain: '' }).includes('v2FormulaMain'))
  assert.ok(findSessionForbiddenV2Paths({ v2InfoVisible: false }).includes('v2InfoVisible'))
  assert.ok(findSessionForbiddenV2Paths({ 'v2InfoLines[0]': 'x' }).includes('v2InfoLines[0]'))
  assert.ok(findSessionForbiddenV2Paths({ nested: { v2MoreIsDefault: true } }).includes('nested.v2MoreIsDefault'))
  assert.ok(findSessionForbiddenV2Paths({ deep: [{ v2HandoffPreview: false }] }).includes('deep[0].v2HandoffPreview'))
  assert.deepEqual(findSessionForbiddenV2Paths({ clock: '00:01.05', arrivalCount: 1 }), [])

  const env = mountSessionV2(t)
  await flushAll()
  const { page, wx } = env

  page.onOption({ currentTarget: { dataset: { field: 'poolLength', value: 50 } } })
  page.onOption({ currentTarget: { dataset: { field: 'distanceMeters', value: 100 } } })
  page.onOption({ currentTarget: { dataset: { field: 'stroke', value: '蛙泳' } } })
  page.onToggleV2More()
  page.onAnnounceChange({ detail: { value: false } })
  assert.equal(page.onOpenV2Info({ currentTarget: { dataset: { key: 'sessionCore' } } }), true)

  // Existence precondition 1: real non-empty persisted preferences.
  const baseKey = 'yyj:training-assistant:test:v1:' + encodeURIComponent(OWNER_A.account) + ':' + encodeURIComponent(OWNER_A.scope) + ':'
  const rawPrefs = wx.memory.get(baseKey + 'preferences')
  assert.ok(typeof rawPrefs === 'string' && rawPrefs.length > 0, 'persisted preferences must exist')
  const parsedPrefs = JSON.parse(rawPrefs)
  assert.equal(parsedPrefs.config.distanceMeters, 100)
  assert.deepEqual(findSessionForbiddenV2Paths(parsedPrefs), [])
  assert.deepEqual(findSessionForbiddenV2Paths(page._store.readPreferences()), [])

  // Existence precondition 2: running snapshot exists and is non-empty.
  env.press()
  env.advance(31250)
  env.press()
  env.advance(24)
  const sessionId = page._session.state.id
  const snaps = ['a', 'b']
    .map(slot => wx.memory.get(baseKey + slot))
    .filter(raw => typeof raw === 'string' && raw.length > 0)
    .map(raw => JSON.parse(raw))
  assert.ok(snaps.length >= 1, 'persisted running snapshot must exist')
  for (const snap of snaps) assert.deepEqual(findSessionForbiddenV2Paths(snap), [])

  // Existence precondition 3: settlement -> roster match -> 10-field saveResult -> confirmed archive -> history.
  env.finish()
  await page.onOpenRoster({ currentTarget: { dataset: {} } })
  await page.onChooseAthlete({ currentTarget: { dataset: { id: 'sw-1' } } })
  page.onCloseRoster()
  await page.onSubmit({ currentTarget: { dataset: { destination: 'next' } } })

  const saveCalls = wx.calls.filter(c => c.name === 'saveResult').map(c => c.data)
  assert.equal(saveCalls.length, 1, 'real saveResult cloud request must be sent')
  assert.deepEqual(
    Object.keys(saveCalls[0]).sort(),
    ['distance', 'poolType', 'remark', 'requestId', 'resultDate', 'sourceType', 'stroke', 'swimmerId', 'timeSeconds', 'timeText'].sort()
  )
  assert.deepEqual(findSessionForbiddenV2Paths(saveCalls[0]), [])

  const rawArchive = wx.memory.get(baseKey + 'archive:' + encodeURIComponent(sessionId))
  assert.ok(typeof rawArchive === 'string' && rawArchive.length > 0, 'persisted archive must exist')
  assert.deepEqual(findSessionForbiddenV2Paths(JSON.parse(rawArchive)), [])
  assert.deepEqual(findSessionForbiddenV2Paths(page._store.readArchive(sessionId)), [])

  page.onHistory()
  assert.ok(page.data.archives.length >= 1, 'history list must be non-empty')
  page.onReadHistory({ currentTarget: { dataset: { id: sessionId } } })
  assert.ok(page.data.historyResult, 'history detail must be non-empty')
  assert.deepEqual(findSessionForbiddenV2Paths(page.data.archives), [])
  assert.deepEqual(findSessionForbiddenV2Paths(page.data.historyResult), [])
  page.onCloseHistory()

  // Internal models & handoff payloads strictly exist with valid business fields and carry ZERO V2 keys.
  assert.ok(TestSession.DEFAULT_CONFIG && typeof TestSession.DEFAULT_CONFIG === 'object' && TestSession.DEFAULT_CONFIG.distanceMeters === 50)
  assert.deepEqual(findSessionForbiddenV2Paths(TestSession.DEFAULT_CONFIG), [])
  assert.ok(page._config && typeof page._config === 'object' && page._config.distanceMeters === 100)
  assert.deepEqual(findSessionForbiddenV2Paths(page._config), [])
  assert.ok(page.data.config && typeof page.data.config === 'object' && page.data.config.distanceMeters === 100)
  assert.deepEqual(findSessionForbiddenV2Paths(page.data.config), [])

  const handoffSession = getAssistantAuthSession()
  assert.ok(handoffSession && typeof handoffSession === 'object', 'live assistant auth handoff session must exist before V2 scan')
  assert.equal(handoffSession.status, 'allowed')
  assert.equal(handoffSession.account, OWNER_A.account)
  assert.equal(handoffSession.scope, OWNER_A.scope)
  assert.ok(Number.isFinite(handoffSession.verifiedAt) && handoffSession.verifiedAt > 0)
  assert.ok(Number.isFinite(handoffSession.expiresAt) && handoffSession.expiresAt > handoffSession.verifiedAt)
  assert.ok(Number.isSafeInteger(handoffSession.sessionGeneration) && handoffSession.sessionGeneration > 0)
  assert.deepEqual(findSessionForbiddenV2Paths(handoffSession), [])

  page.onOpenDrill()
  const handoff = consumeModeHandoffWithSession('send-off')
  assert.ok(handoff && typeof handoff === 'object' && handoff.ticket && typeof handoff.ticket === 'object', 'real mode handoff payload must exist')
  assert.equal(handoff.ticket.fromMode, 'swim-test')
  assert.equal(handoff.ticket.targetMode, 'send-off')
  assert.ok(Number.isFinite(handoff.ticket.createdAt) && handoff.ticket.createdAt > 0)
  assert.ok(Number.isSafeInteger(handoff.sessionGeneration) && handoff.sessionGeneration > 0)
  assert.deepEqual(findSessionForbiddenV2Paths(handoff), [])

  const relayed = claimAssistantAuthSession('send-off', handoff)
  assert.ok(relayed && typeof relayed === 'object' && relayed.auth && typeof relayed.auth === 'object', 'claimed relay payload must exist')
  assert.equal(relayed.auth.status, 'allowed')
  assert.equal(relayed.auth.account, OWNER_A.account)
  assert.equal(relayed.auth.scope, OWNER_A.scope)
  assert.ok(Number.isFinite(relayed.verifiedAt) && relayed.verifiedAt > 0)
  assert.ok(Number.isFinite(relayed.expiresAt) && relayed.expiresAt > relayed.verifiedAt)
  assert.deepEqual(findSessionForbiddenV2Paths(relayed), [])

  const storageDump = JSON.stringify([...wx.memory.entries()])
  assert.doesNotMatch(
    storageDump,
    /v2FormulaMain|v2FormulaMeta|v2MoreOpen|v2MoreSummary|v2MoreIsDefault|v2InfoVisible|v2InfoKey|v2InfoTitle|v2InfoLines|v2HandoffPreview/
  )
})

test('V2-S13: manual & voice running >=25 50ms ticks emit strictly [clock] with ZERO V2 keys, steady 100ms emits 2 [clock], and arrivals/undo/non-IDLE emit ZERO V2 keys', async t => {
  const env = mountSessionV2(t)
  await flushAll()
  const { page } = env

  for (const mode of ['manual', 'voice']) {
    page.onOption({ currentTarget: { dataset: { field: 'startMode', value: mode } } })
    page.onToggleV2More()
    assert.equal(page.onOpenV2Info({ currentTarget: { dataset: { key: 'sessionCore' } } }), true)

    // Start (L724 cleans V2 while still in IDLE; all subsequent non-IDLE patches must have 0 V2 keys).
    env.patches.length = 0
    env.press()
    // Patch[0] is the IDLE-exit L724 reset; every patch after Patch[0] is non-IDLE.
    const postStartPatches = env.patches.slice(1)
    assert.ok(postStartPatches.length >= 1)
    for (const p of postStartPatches) {
      assert.deepEqual(findSessionForbiddenV2Paths(p), [], `${mode} start transition _publish must carry ZERO V2 keys`)
    }

    if (mode === 'voice') {
      env.patches.length = 0
      env.playAllVoiceCues()
      for (const p of env.patches) {
        assert.deepEqual(findSessionForbiddenV2Paths(p), [], 'voice PREPARING->RUNNING patches must carry ZERO V2 keys')
      }
    }
    assert.equal(page.data.phase, 'RUNNING')
    assert.equal(page.data.v2InfoVisible, false)
    assert.equal(page.data.v2MoreOpen, false)

    // 25 consecutive 50ms display ticks -> strictly ['clock'] each, 0 V2 keys.
    env.patches.length = 0
    for (let i = 0; i < 25; i++) env.advance(50)
    assert.equal(env.patches.length, 25, `${mode}: 25 x 50ms must emit strictly 25 clock patches`)
    for (const p of env.patches) {
      assert.deepEqual(Object.keys(p), ['clock'], `${mode}: 50ms tick must emit strictly ['clock']`)
      assert.deepEqual(findSessionForbiddenV2Paths(p), [])
    }

    // Steady 100ms window -> strictly 2 ['clock'] patches.
    env.patches.length = 0
    env.advance(100)
    assert.equal(env.patches.length, 2, `${mode}: steady 100ms must emit strictly 2 clock patches`)
    assert.deepEqual(env.patches.map(p => Object.keys(p)), [['clock'], ['clock']])

    // Arrival + 24ms snapshot + undo + finish -> ZERO V2 keys in any patch.
    env.patches.length = 0
    env.press()
    env.advance(24)
    page.onUndo()
    env.finish()
    for (const p of env.patches) {
      assert.deepEqual(findSessionForbiddenV2Paths(p), [], `${mode}: arrival/snapshot/undo/finish must carry ZERO V2 keys`)
    }

    // Non-IDLE v2Info & v2More blocked cleanly.
    assert.equal(page.onOpenV2Info({ currentTarget: { dataset: { key: 'sessionCore' } } }), false)
    assert.equal(page.onToggleV2More(), false)

    page.onKeepLocal()
    assert.equal(page.data.phase, 'IDLE')
  }
})

test('V2-S14: shared host atomic switch commit count unchanged and child execution produces strictly 0 host setData increments', async t => {
  const env = mountSessionV2(t, { withHost: true })
  await flushAll()
  const { page } = env

  // 1. session -> drill -> session with v2Info & v2MoreOpen active.
  page.onToggleV2More()
  assert.equal(page.onOpenV2Info({ currentTarget: { dataset: { key: 'sessionCore' } } }), true)
  env.patches.length = 0
  assert.equal(page.onOpenDrill(), true)
  assert.equal(env.patches.length, 1, 'session -> drill must commit in strictly 1 atomic host setData')
  assert.equal(page.data.activeMode, 'drill')
  assert.equal(page.data.v2InfoVisible, false)
  assert.equal(page.data.v2MoreOpen, false)
  assert.equal(page.data.v2FormulaMain, '')
  await flushAll()

  const drillChild = env.getChild()
  assert.ok(drillChild && drillChild.data.access === 'allowed')
  const hostPatchesBeforeDrillRun = env.patches.length
  drillChild.onSetAudioOption({ currentTarget: { dataset: { field: 'countdownSec', value: 0 } } })
  drillChild.onStartDrill()
  assert.equal(drillChild.data.phase, 'RUNNING')
  for (let i = 0; i < 20; i++) env.advance(50)
  assert.equal(env.patches.length, hostPatchesBeforeDrillRun, 'drill running 20 ticks must add strictly 0 host setData calls')
  drillChild.onPause()
  assert.equal(drillChild.data.phase, 'PAUSED')
  drillChild.onRequestFinish()
  drillChild.onConfirmFinish()
  assert.equal(drillChild.data.phase, 'FINISHED')
  drillChild.onReturnToSetup()
  assert.equal(drillChild.data.phase, 'IDLE')
  assert.equal(env.patches.length, hostPatchesBeforeDrillRun, 'drill finish/reset must add strictly 0 host setData calls')

  // Return to session -> atomic commit & IDLE V2 state restored.
  env.patches.length = 0
  drillChild.onSwitchToTestTimer()
  assert.equal(env.patches.length, 1, 'drill -> session must commit in strictly 1 atomic host setData')
  assert.equal(page.data.activeMode, 'session')
  assert.equal(page.data.v2FormulaMain, '50m 自由泳')
  assert.equal(page.data.v2FormulaMeta, '25m池 · 手动按表')
  assert.equal(page.data.v2MoreOpen, false)
  assert.equal(page.data.v2InfoVisible, false)
  await flushAll()

  // 2. session -> interval -> session with v2Info & v2MoreOpen active.
  page.onToggleV2More()
  assert.equal(page.onOpenV2Info({ currentTarget: { dataset: { key: 'sessionCore' } } }), true)
  env.patches.length = 0
  assert.equal(page.onOpenInterval(), true)
  assert.equal(env.patches.length, 1, 'session -> interval must commit in strictly 1 atomic host setData')
  assert.equal(page.data.activeMode, 'interval')
  assert.equal(page.data.v2InfoVisible, false)
  assert.equal(page.data.v2MoreOpen, false)
  await flushAll()

  const ivChild = env.getChild()
  assert.ok(ivChild && ivChild.data.access === 'allowed')
  const hostPatchesBeforeIvRun = env.patches.length
  ivChild.onAdjustConfig({ currentTarget: { dataset: { field: 'repetitions', value: 2 } } })
  ivChild.onAdjustConfig({ currentTarget: { dataset: { field: 'staggerSeconds', value: 0 } } })
  assert.equal(ivChild.onStartInterval(), true)
  for (let i = 0; i < 20; i++) env.advance(50)
  assert.equal(env.patches.length, hostPatchesBeforeIvRun, 'interval running 20 ticks must add strictly 0 host setData calls')
  ivChild.onOpenManageDrawer()
  ivChild.onManageRequestFinishLane()
  ivChild.onManageConfirmAction()
  ivChild.onNewConfig()
  assert.equal(env.patches.length, hostPatchesBeforeIvRun)

  env.patches.length = 0
  ivChild.onSwitchToSession()
  assert.equal(env.patches.length, 1, 'interval -> session must commit in strictly 1 atomic host setData')
  assert.equal(page.data.activeMode, 'session')
  assert.equal(page.data.v2FormulaMain, '50m 自由泳')
  assert.equal(page.data.v2InfoVisible, false)
  assert.equal(page.data.v2MoreOpen, false)
})

test('V2-S15: onUnload and late callbacks emit strictly ZERO extra setData while cleaning V2 memory state', async t => {
  const env = mountSessionV2(t)
  await flushAll()
  const { page, wx } = env

  // Prepare open V2 state + pending verify + pending native modal.
  page.onToggleV2More()
  assert.equal(page.onOpenV2Info({ currentTarget: { dataset: { key: 'sessionCore' } } }), true)
  assert.equal(page.data.v2MoreOpen, true)
  assert.equal(page.data.v2InfoVisible, true)
  assert.ok(page.data.v2FormulaMain.length > 0)

  let resolveLateAuth
  wx.setCloudResponder(name => name === 'getUserContext' ? new Promise(r => { resolveLateAuth = r }) : undefined)
  const lateVerify = page._verifyAuthorization()
  page._showTrackedModal({ title: 'late', content: 'late', success() {} })
  const pendingModal = wx.modals.at(-1)
  assert.equal(page._v2NativeModalCount, 1)

  const patchesBeforeUnload = env.patches.length
  page.onUnload()
  assert.equal(env.patches.length, patchesBeforeUnload, 'onUnload must emit strictly 0 setData')
  assert.deepEqual(env.unloadingSetDataCalls, [])
  assert.equal(page._v2NativeModalCount, 0)
  assert.equal(page.data.v2InfoVisible, false)
  assert.equal(page.data.v2InfoKey, '')
  assert.equal(page.data.v2InfoTitle, '')
  assert.deepEqual(page.data.v2InfoLines, [])
  assert.equal(page.data.v2MoreOpen, false)
  assert.equal(page.data.v2FormulaMain, '')
  assert.equal(page.data.v2FormulaMeta, '')
  assert.equal(page.data.v2MoreSummary, '')
  assert.equal(page.data.v2MoreIsDefault, true)
  assert.equal(page.data.v2HandoffPreview, false)

  // Fire late callbacks after unload -> ALL must emit strictly 0 setData.
  assert.equal(page.onOpenV2Info({ currentTarget: { dataset: { key: 'sessionCore' } } }), false)
  assert.equal(page.onCloseV2Info(), false)
  assert.equal(page.onToggleV2More(), false)
  pendingModal.success({ confirm: true })
  pendingModal.complete({})
  resolveLateAuth({
    ok: true, currentMode: 'club',
    user: { _id: OWNER_A.account, currentClubId: OWNER_A.scope, status: 'active' },
    club: { _id: OWNER_A.scope, status: 'active' },
    member: { clubId: OWNER_A.scope, status: 'active', role: 'coach', teamIds: ['t-1'] },
    context: { currentClubId: OWNER_A.scope, role: 'coach', teamIds: ['t-1'] }
  })
  await lateVerify
  page._queueSnapshot()
  env.advance(200)
  assert.equal(env.patches.length, patchesBeforeUnload, 'all late callbacks after unload must emit strictly 0 setData')
  assert.deepEqual(env.unloadingSetDataCalls, [])
})

test('V2-S16: end-to-end multi-group session workflow preserves V2 formula, custom badge, voice start, archive submit, and Group 2 v2Info readiness', async t => {
  const env = mountSessionV2(t)
  await flushAll()
  const { page } = env

  page.onOption({ currentTarget: { dataset: { field: 'poolLength', value: 50 } } })
  page.onOption({ currentTarget: { dataset: { field: 'distanceMeters', value: 100 } } })
  page.onOption({ currentTarget: { dataset: { field: 'strokeType', value: '打腿' } } })
  page.onOption({ currentTarget: { dataset: { field: 'stroke', value: '仰泳' } } })
  page.onOption({ currentTarget: { dataset: { field: 'startMode', value: 'voice' } } })
  page.onToggleV2More()
  page.onAnnounceChange({ detail: { value: false } })

  assert.equal(page.data.v2FormulaMain, '100m 仰泳打腿')
  assert.equal(page.data.v2FormulaMeta, '50m池 · 语音发令')
  assert.equal(page.data.v2MoreIsDefault, false)
  assert.equal(page.data.v2MoreSummary, '成绩播报已关闭 · 音频署名与说明')

  env.press()
  env.playAllVoiceCues()
  env.advance(64320)
  env.press()
  env.advance(210)
  env.press()
  page.onUndo()
  env.finish()

  assert.equal(page.data.results.length, 1)
  assert.equal(page.data.revoked.length, 1)
  await page.onOpenRoster({ currentTarget: { dataset: {} } })
  await page.onChooseAthlete({ currentTarget: { dataset: { id: 'sw-1' } } })
  page.onCloseRoster()
  await page.onSubmit({ currentTarget: { dataset: { destination: 'next' } } })

  assert.equal(page.data.phase, 'IDLE')
  assert.equal(page.data.v2FormulaMain, '100m 仰泳打腿')
  assert.equal(page.data.v2FormulaMeta, '50m池 · 语音发令')
  assert.equal(page.data.v2MoreIsDefault, false)
  assert.equal(page.data.v2MoreSummary, '成绩播报已关闭 · 音频署名与说明')
  assert.equal(page.data.v2MoreOpen, false)
  assert.equal(page.data.v2InfoVisible, false)
  assert.equal(page.onOpenV2Info({ currentTarget: { dataset: { key: 'sessionCore' } } }), true)
  assert.equal(page.data.v2InfoVisible, true)
  assert.equal(page.data.v2InfoTitle, '测验参数与发令说明')
})

test('V3-S17: session V3 split formula bar, 5项 solid badge, 7-dist single-row a11y, single-row advanced fold with orange dot, contrast tokens, and sanitized handoffPreview config', async t => {
  const wxml = fs.readFileSync(path.join(SESSION_DIR, 'session.wxml'), 'utf8')
  const wxss = fs.readFileSync(path.join(SESSION_DIR, 'session.wxss'), 'utf8')
  const v2Start = wxml.indexOf('<view class="session-v2-config">')
  const v2End = wxml.indexOf('</block>', v2Start)
  const v2Wxml = wxml.slice(v2Start, v2End)
  const appendedWxss = wxss.split(/\r?\n/).slice(316).join('\n')
  const rules = parseWxssRules(appendedWxss)

  // 1. 64px split formula bar structure: left project + divider + right start mode.
  assert.match(v2Wxml, /class="session-v2-formula-left"[\s\S]*?\{\{v2FormulaMain\}\}[\s\S]*?\{\{config\.poolLength\}\}m池[\s\S]*?测验项目/)
  assert.match(v2Wxml, /<view class="session-v2-formula-divider"><\/view>/)
  assert.match(v2Wxml, /class="session-v2-formula-right"[\s\S]*?\{\{config\.startMode === 'voice' \? '语音发令' : '手动按表'\}\}[\s\S]*?发令方式/)
  assert.doesNotMatch(v2Wxml, /总时长|预计成绩|分段计时/)

  // 2. Card header title "测验项目" + solid count badge "5项" + sibling info button.
  assert.match(v2Wxml, /<text class="session-v2-card-title">测验项目<\/text>\s*<text class="session-v2-count-badge">5项<\/text>/)
  const cardTitleRule = rules.find(r => r.selectors.includes('.session-v2-card-title'))
  const countBadgeRule = rules.find(r => r.selectors.includes('.session-v2-count-badge'))
  assert.ok(cardTitleRule && countBadgeRule)
  assert.match(cardTitleRule.body, /color\s*:\s*#132238/i)
  assert.match(cardTitleRule.body, /font-size\s*:\s*16px/i)
  assert.match(cardTitleRule.body, /font-weight\s*:\s*800/i)
  assert.match(countBadgeRule.body, /color\s*:\s*#3E4E66/i)
  assert.match(countBadgeRule.body, /background\s*:\s*#EEF3F9/i)
  assert.match(countBadgeRule.body, /font-size\s*:\s*12px/i)
  assert.match(countBadgeRule.body, /font-weight\s*:\s*700/i)

  // 3. 7 distances single-row display text "{{item}}m" + aria-label="{{item}}米".
  assert.match(v2Wxml, /wx:for="\{\{distanceOptions\}\}"[^>]*data-field="distanceMeters"[^>]*aria-label="\{\{item\}\}米"[^>]*>[\s\S]*?\{\{item\}\}m<\/view>/)
  assert.equal((v2Wxml.match(/session-v2-field-inline/g) || []).length, 3)
  assert.equal((v2Wxml.match(/session-v2-field-stack/g) || []).length, 2)
  const labelRule = rules.find(r => r.selectors.includes('.session-v2-field-label'))
  assert.ok(labelRule)
  assert.match(labelRule.body, /font-size\s*:\s*14px/i)
  assert.match(labelRule.body, /font-weight\s*:\s*700/i)
  assert.match(labelRule.body, /color\s*:\s*#132238/i)

  // 4. Single-row collapsed "高级设置" bar with !v2MoreIsDefault pure-CSS orange dot (#F97316) & concise summary.
  assert.match(v2Wxml, /<text class="session-v2-more-title">高级设置<\/text>/)
  assert.match(v2Wxml, /<view wx:if="\{\{!v2MoreIsDefault\}\}" class="session-v2-more-dot"><\/view>/)
  assert.match(v2Wxml, /<text class="session-v2-more-summary">\{\{config\.announce \? '成绩播报已开启' : '成绩播报已关闭'\}\}<\/text>/)
  const moreHeadRule = rules.find(r => r.selectors.includes('.session-v2-config .session-v2-more-head'))
  const moreLeftRule = rules.find(r => r.selectors.includes('.session-v2-more-left'))
  const moreDotRule = rules.find(r => r.selectors.includes('.session-v2-more-dot'))
  assert.ok(moreHeadRule && moreLeftRule && moreDotRule)
  const moreH = moreHeadRule.body.match(/min-height\s*:\s*(\d+(?:\.\d+)?)px/i)
  assert.ok(moreH && Number(moreH[1]) >= 44 && Number(moreH[1]) <= 48, 'collapsed advanced bar height must be 44-48px')
  assert.match(moreLeftRule.body, /flex-direction\s*:\s*row/i)
  assert.match(moreDotRule.body, /background\s*:\s*#F97316/i)

  // 5. V3 deepened contrast palette compliance across appended stylesheet (zero legacy #6E7D92 / #46566D / #516176).
  assert.doesNotMatch(appendedWxss, /#6E7D92|#46566D|#516176/i, 'appended session.wxss must upgrade low-contrast V2 grays to V3 palette')
  const metaNoteRule = rules.find(r => r.selectors.includes('.session-v2-meta-note'))
  const pillFaceRule = rules.find(r => r.selectors.includes('.session-v2-pill-face'))
  const activeFaceRule = rules.find(r => r.selectors.includes('.session-v2-pill-active .session-v2-pill-face'))
  const moreSummaryRule = rules.find(r => r.selectors.includes('.session-v2-more-summary'))
  const creditRule = rules.find(r => r.selectors.includes('.session-v2-more-body .session-v2-credit'))
  assert.ok(metaNoteRule && pillFaceRule && activeFaceRule && moreSummaryRule && creditRule)
  assert.match(metaNoteRule.body, /color\s*:\s*#3E4E66/i)
  assert.match(pillFaceRule.body, /color\s*:\s*#3E4E66/i)
  assert.match(activeFaceRule.body, /background\s*:\s*#EAF2FE/i)
  assert.match(activeFaceRule.body, /color\s*:\s*#1565D8/i)
  assert.match(activeFaceRule.body, /#1565D8/i)
  assert.match(moreSummaryRule.body, /color\s*:\s*#5B6B80/i)
  assert.match(creditRule.body, /color\s*:\s*#5B6B80/i)

  // 6. Verify handoffPreview sanitizes data.config to default 25m / manual / announce=true (zero cross-club residual).
  const env = mountSessionV2(t)
  await flushAll()
  env.page.onOption({ currentTarget: { dataset: { field: 'poolLength', value: 50 } } })
  env.page.onOption({ currentTarget: { dataset: { field: 'startMode', value: 'voice' } } })
  env.page.onAnnounceChange({ detail: { value: false } })
  assert.equal(env.page.data.config.poolLength, 50)
  assert.equal(env.page.data.config.startMode, 'voice')
  assert.equal(env.page.data.config.announce, false)
  env.page._auth = null
  env.page._handoffPreview = true
  env.page._publish()
  assert.equal(env.page.data.v2HandoffPreview, true)
  assert.deepEqual(env.page.data.config, TestSession.DEFAULT_CONFIG)
  assert.equal(env.page.data.config.poolLength, 25)
  assert.equal(env.page.data.config.startMode, 'manual')
  assert.equal(env.page.data.config.announce, true)
  assert.equal(env.page.data.v2FormulaMain, '50m 自由泳')
  assert.equal(env.page.data.v2MoreIsDefault, true)
})

// ============================================================================
// Interval Configuration V3 Acceptance Tests (V3-I01 ~ V3-I05)
// ============================================================================

test('V3-I01: 64px split formula bar with #9FF0C9 green rest & right short mode, zero fabricated durations, and top meta/history pill parity with session & drill', async t => {
  const wxml = fs.readFileSync(path.join(INTERVAL_DIR, 'interval.wxml'), 'utf8')
  const wxss = fs.readFileSync(path.join(INTERVAL_DIR, 'interval.wxss'), 'utf8')
  const scopedWxss = wxss.split(/\r?\n/).slice(1845).join('\n')
  const ivRules = parseWxssRules(scopedWxss)

  // 1. 64px solid-blue split formula bar WXML & WXSS parity with session & drill, with #9FF0C9 green rest highlight.
  assert.match(wxml, /class="ta-v2-formula-left"[\s\S]*?\{\{cfg\.distanceMeters\}\}m × \{\{cfg\.repetitions\}\}趟 · [\s\S]*?class="ta-v2-formula-rest-hl">\{\{v2FormulaRestToken\}\}<\/text>[\s\S]*?class="ta-v2-formula-label">每趟间歇<\/text>[\s\S]*?<view class="ta-v2-formula-divider"><\/view>[\s\S]*?class="ta-v2-formula-right"[\s\S]*?class="ta-v2-formula-mode-short">\{\{v2RestModeShort\}\}<\/text>[\s\S]*?class="ta-v2-formula-lane-meta ta-v2-num">\{\{cfg\.formulaLaneText\}\}<\/text>/)
  const formulaRule = ivRules.find(r => r.selectors.includes('.ta-v2-config .ta-v2-formula'))
  const exprRule = ivRules.find(r => r.selectors.includes('.ta-v2-formula-expr'))
  const restHlRule = ivRules.find(r => r.selectors.includes('.ta-v2-formula-rest-hl'))
  const labelRule = ivRules.find(r => r.selectors.includes('.ta-v2-formula-label'))
  const dividerRule = ivRules.find(r => r.selectors.includes('.ta-v2-formula-divider'))
  const modeShortRule = ivRules.find(r => r.selectors.includes('.ta-v2-formula-mode-short'))
  const laneMetaRule = ivRules.find(r => r.selectors.includes('.ta-v2-formula-lane-meta'))
  assert.ok(formulaRule && exprRule && restHlRule && labelRule && dividerRule && modeShortRule && laneMetaRule)
  assert.match(formulaRule.body, /background\s*:\s*#1565D8/i)
  assert.match(formulaRule.body, /min-height\s*:\s*64px/i)
  assert.match(formulaRule.body, /border-radius\s*:\s*24rpx/i)
  assert.match(formulaRule.body, /flex-direction\s*:\s*row/i)
  assert.match(exprRule.body, /font-size\s*:\s*1[89]px/i)
  assert.match(exprRule.body, /font-weight\s*:\s*800/i)
  assert.match(restHlRule.body, /color\s*:\s*#9FF0C9/i)
  assert.match(labelRule.body, /font-size\s*:\s*11px/i)
  assert.match(labelRule.body, /rgba\(\s*255\s*,\s*255\s*,\s*255\s*,\s*0\.82\s*\)/i)
  assert.match(dividerRule.body, /width\s*:\s*1rpx/i)
  assert.match(dividerRule.body, /rgba\(\s*255\s*,\s*255\s*,\s*255\s*,/i)
  assert.match(modeShortRule.body, /font-size\s*:\s*1[89]px/i)
  assert.match(modeShortRule.body, /font-weight\s*:\s*800/i)
  assert.match(modeShortRule.body, /color\s*:\s*#FFFFFF/i)
  assert.match(laneMetaRule.body, /font-size\s*:\s*11\.5px/i)
  assert.match(laneMetaRule.body, /font-weight\s*:\s*600/i)

  // Must NEVER fabricate total duration / ETA / ≈ / infinite reps / per-lane independent rest duration.
  const idleStart = wxml.indexOf('<view class="ta-v2-config">')
  const dockEnd = wxml.indexOf('<!-- RUNNING / PAUSED', idleStart)
  const idleSection = wxml.slice(idleStart, dockEnd)
  assert.doesNotMatch(idleSection, /预计总时长|计划用时|完成时间|≈|无限|各道独立休息|repPresets/)

  // 2. Top meta row & history pill pixel-for-pixel alignment with session.wxss & drill.wxss.
  assert.match(wxml, /<view class="iv-top-meta ta-v2-meta-row">\s*<text class="iv-disclaimer-inline ta-v2-disclaimer">\{\{disclaimer\}\}<\/text>\s*<button class="iv-history-pill ta-v2-history-pill" bindtap="onOpenHistory"[^>]*>\s*<view class="ta-v2-history-face">间歇历史\{\{cfg\.historyCount > 0 \? ' \(' \+ cfg\.historyCount \+ '\)' : ''\}\}<\/view>\s*<\/button>\s*<\/view>/)
  const sessionWxss = fs.readFileSync(path.join(TA_ROOT, 'pages/session/session.wxss'), 'utf8')
  const drillWxss = fs.readFileSync(path.join(TA_ROOT, 'pages/drill/drill.wxss'), 'utf8')
  const sRules = parseWxssRules(sessionWxss.split(/\r?\n/).slice(316).join('\n'))
  const dRules = parseWxssRules(drillWxss.split(/\r?\n/).slice(2252).join('\n'))
  const iMetaRow = ivRules.find(r => r.selectors.includes('.ta-v2-config .ta-v2-meta-row'))
  const iMetaNote = ivRules.find(r => r.selectors.includes('.ta-v2-meta-row .ta-v2-disclaimer'))
  const iHistBtn = ivRules.find(r => r.selectors.includes('.ta-v2-config .ta-v2-history-pill'))
  const iHistFace = ivRules.find(r => r.selectors.includes('.ta-v2-history-face'))
  const sHistFace = sRules.find(r => r.selectors.includes('.session-v2-history-face'))
  const dHistFace = dRules.find(r => r.selectors.includes('.drill-v2-history-face'))
  assert.ok(iMetaRow && iMetaNote && iHistBtn && iHistFace && sHistFace && dHistFace)
  for (const propRe of [/min-height\s*:\s*44px/i, /padding\s*:\s*0\s+4rpx/i, /gap\s*:\s*12rpx/i]) {
    assert.match(iMetaRow.body, propRe)
  }
  for (const propRe of [/font-size\s*:\s*12px/i, /font-weight\s*:\s*500/i, /color\s*:\s*#3E4E66/i, /line-height\s*:\s*1\.35/i]) {
    assert.match(iMetaNote.body, propRe)
  }
  for (const propRe of [/min-height\s*:\s*44px/i, /padding\s*:\s*0\b/i, /border\s*:\s*0\b/i, /background\s*:\s*transparent/i, /box-shadow\s*:\s*none/i]) {
    assert.match(iHistBtn.body, propRe)
  }
  for (const propRe of [
    /min-height\s*:\s*28px/i,
    /padding\s*:\s*0\s+11px/i,
    /border-radius\s*:\s*999rpx/i,
    /background\s*:\s*#EAF2FE/i,
    /color\s*:\s*#1565D8/i,
    /box-shadow\s*:\s*inset\s+0\s+0\s+0\s+1px\s+#B9D3FA/i,
    /font-size\s*:\s*12px/i,
    /font-weight\s*:\s*700/i,
    /line-height\s*:\s*1\b/i
  ]) {
    assert.match(iHistFace.body, propRe)
    assert.match(sHistFace.body, propRe)
    assert.match(dHistFace.body, propRe)
  }

  // 3. Pure helpers & runtime formula projection across all 3 modes & rest boundary values.
  const { formatV3RestCompact, formatV3RestFormulaToken, buildIntervalV3Display } = intervalPageDef._v3Helpers
  assert.equal(formatV3RestCompact(5), '0:05')
  assert.equal(formatV3RestCompact(20), '0:20')
  assert.equal(formatV3RestCompact(60), '1:00')
  assert.equal(formatV3RestCompact(90), '1:30')
  assert.equal(formatV3RestCompact(600), '10:00')
  assert.equal(formatV3RestFormulaToken(5), '歇5s')
  assert.equal(formatV3RestFormulaToken(20), '歇20s')
  assert.equal(formatV3RestFormulaToken(59), '歇59s')
  assert.equal(formatV3RestFormulaToken(60), '歇1:00')
  assert.equal(formatV3RestFormulaToken(90), '歇1:30')
  assert.equal(formatV3RestFormulaToken(600), '歇10:00')
  assert.equal(buildIntervalV3Display({ restMode: 'individual', restSeconds: 20 }).v2RestModeShort, '个人休')
  assert.equal(buildIntervalV3Display({ restMode: 'lane', restSeconds: 30 }).v2RestModeShort, '单道休')
  assert.equal(buildIntervalV3Display({ restMode: 'all_lanes_sync', restSeconds: 90 }).v2RestModeShort, '全场休')

  const env = mountInterval(t)
  await flushAll()
  const { inst } = env
  assert.equal(inst.data.v2RestCompactText, '0:20')
  assert.equal(inst.data.cfg.restTimeText, '00:20')
  assert.equal(inst.data.v2FormulaRestToken, '歇20s')
  assert.equal(inst.data.v2RestModeShort, '个人休')
  assert.equal(inst.data.v2RestModeDesc, '触壁即开始休息')

  inst.onSelectRestMode({ currentTarget: { dataset: { mode: 'lane' } } })
  assert.equal(inst.data.v2RestModeShort, '单道休')
  assert.equal(inst.data.v2RestModeDesc, '每道末位触壁统一休息')

  inst.onSelectRestMode({ currentTarget: { dataset: { mode: 'all_lanes_sync' } } })
  assert.equal(inst.data.v2RestModeShort, '全场休')
  assert.equal(inst.data.v2RestModeDesc, '全场末位触壁统一休息')

  assert.equal(inst.onOpenRestModal(), true)
  assert.equal(inst.onRestWheelChange({ detail: { value: [1, 30] } }), true)
  assert.equal(inst.onConfirmRestModal(), true)
  assert.equal(inst.data.v2RestCompactText, '1:30')
  assert.equal(inst.data.cfg.restTimeText, '01:30')
  assert.equal(inst.data.v2FormulaRestToken, '歇1:30')
})

test('V3-I02: single-row 3-mode segment, 62px green core rest box with desc, 6-rest/6-distance single-row presets, and compact reps stepper', () => {
  const wxml = fs.readFileSync(path.join(INTERVAL_DIR, 'interval.wxml'), 'utf8')
  const wxss = fs.readFileSync(path.join(INTERVAL_DIR, 'interval.wxss'), 'utf8')
  const scopedWxss = wxss.split(/\r?\n/).slice(1845).join('\n')
  const ivRules = parseWxssRules(scopedWxss)

  // 1. Card title "间歇参数" (#132238 16px/800) without overriding .iv-heading + sibling info button.
  assert.match(wxml, /<text class="ta-v2-card-title">间歇参数<\/text>/)
  const titleRule = ivRules.find(r => r.selectors.includes('.ta-v2-config .ta-v2-card-title'))
  assert.ok(titleRule)
  assert.match(titleRule.body, /font-size\s*:\s*16px/i)
  assert.match(titleRule.body, /font-weight\s*:\s*800/i)
  assert.match(titleRule.body, /color\s*:\s*#132238/i)

  // 2. Single-row 3-mode segment (44px outer / 34px inner face) preserving .iv-seg-pair.
  const segBtnRule = ivRules.find(r => r.selectors.includes('.ta-v2-seg-wrap .iv-seg-btn'))
  const segFaceRule = ivRules.find(r => r.selectors.includes('.ta-v2-seg-face'))
  const segActiveFaceRule = ivRules.find(r => r.selectors.includes('.iv-seg-btn-active .ta-v2-seg-face'))
  assert.ok(segBtnRule && segFaceRule && segActiveFaceRule)
  assert.match(segBtnRule.body, /flex\s*:\s*1\s+1\s+0/i)
  assert.match(segBtnRule.body, /min-height\s*:\s*44px/i)
  assert.match(segFaceRule.body, /height\s*:\s*3[2-4]px/i)
  assert.match(segActiveFaceRule.body, /background\s*:\s*#EAF2FE/i)
  assert.match(segActiveFaceRule.body, /color\s*:\s*#1565D8/i)

  // 3. 62px green core rest hero (#E4F6EE + #0F9D63), 54x44px -5s/+5s, 30-32px/800 big compact time, migrated mode desc.
  const heroRule = ivRules.find(r => r.selectors.includes('.ta-v2-config .ta-v2-rest-hero'))
  const stepRestRule = ivRules.find(r => r.selectors.includes('.ta-v2-config .ta-v2-step-rest'))
  const restBigRule = ivRules.find(r => r.selectors.includes('.ta-v2-rest-big'))
  const restEditRule = ivRules.find(r => r.selectors.includes('.ta-v2-rest-edit'))
  const restDescRule = ivRules.find(r => r.selectors.includes('.ta-v2-rest-mode-desc'))
  assert.ok(heroRule && stepRestRule && restBigRule && restEditRule && restDescRule)
  assert.match(heroRule.body, /min-height\s*:\s*62px/i)
  assert.match(heroRule.body, /background\s*:\s*#E4F6EE/i)
  assert.match(stepRestRule.body, /width\s*:\s*54px/i)
  assert.match(stepRestRule.body, /min-height\s*:\s*44px/i)
  assert.match(stepRestRule.body, /color\s*:\s*#0F9D63/i)
  assert.match(restBigRule.body, /font-size\s*:\s*3[0-2]px/i)
  assert.match(restBigRule.body, /font-weight\s*:\s*800/i)
  assert.match(restEditRule.body, /color\s*:\s*#0F9D63/i)
  assert.match(wxml, /class="ta-v2-rest-hero"[\s\S]*?class="ta-v2-rest-big ta-v2-num">\{\{v2RestCompactText \|\| cfg\.restTimeText\}\}<\/text>[\s\S]*?class="ta-v2-rest-mode-desc">\{\{v2RestModeDesc\}\}<\/text>/)

  // 4. 6 rest presets & 6 distance pills single-row non-scrolling (44px outer / 32px inner face) + green active rest pill.
  const restGridRule = ivRules.find(r => r.selectors.includes('.ta-v2-config .ta-v2-rest-grid'))
  const distGridRule = ivRules.find(r => r.selectors.includes('.ta-v2-config .ta-v2-dist-grid'))
  const pillFaceRule = ivRules.find(r => r.selectors.includes('.ta-v2-pill-face'))
  const restActiveFaceRule = ivRules.find(r => r.selectors.includes('.ta-v2-pill-rest-active .ta-v2-rest-face'))
  const stepFaceRule = ivRules.find(r => r.selectors.includes('.ta-v2-step-face'))
  assert.ok(restGridRule && distGridRule && pillFaceRule && restActiveFaceRule && stepFaceRule)
  assert.match(restGridRule.body, /flex-wrap\s*:\s*nowrap/i)
  assert.match(distGridRule.body, /flex-wrap\s*:\s*nowrap/i)
  assert.match(pillFaceRule.body, /height\s*:\s*32px/i)
  assert.match(restActiveFaceRule.body, /background\s*:\s*#E4F6EE/i)
  assert.match(restActiveFaceRule.body, /color\s*:\s*#0F9D63/i)
  assert.match(restActiveFaceRule.body, /#0F9D63/i)
  assert.match(stepFaceRule.body, /width\s*:\s*36px/i)
  assert.match(stepFaceRule.body, /height\s*:\s*34px/i)
})

test('V3-I03: 1-4 lane horizontal centered cards, 删除末道（第X道） overflow menu, direct onRemoveLane(), and preserved global stagger', async t => {
  const wxml = fs.readFileSync(path.join(INTERVAL_DIR, 'interval.wxml'), 'utf8')
  const wxss = fs.readFileSync(path.join(INTERVAL_DIR, 'interval.wxss'), 'utf8')
  const scopedWxss = wxss.split(/\r?\n/).slice(1845).join('\n')
  const ivRules = parseWxssRules(scopedWxss)

  // 1. Solid count badge {{cfg.laneCount}}/4道 + overflow menu with exact 删除末道（第{{cfg.laneCount}}道） copy.
  assert.match(wxml, /<text class="ta-v2-card-title">泳道与人员<\/text>\s*<text class="ta-v2-count-badge ta-v2-num">\{\{cfg\.laneCount\}\}\/4道<\/text>/)
  assert.match(wxml, /wx:if="\{\{v2ActionMenu === 'lane'\}\}" class="ta-v2-action-menu"[\s\S]*?<button class="iv-chip-btn ta-v2-menu-item ta-v2-lane-del \{\{!cfg\.canRemoveLane \? 'iv-action-disabled' : ''\}\}" disabled="\{\{!cfg\.canRemoveLane\}\}" bindtap="onRemoveLane"[^>]*>删除末道（第\{\{cfg\.laneCount\}\}道）<\/button>/)
  assert.doesNotMatch(wxml, /删除当前道|删除当前泳道/)

  // 2. 1-4 lane horizontal adaptive bidirectionally centered cards + 15x15 pure CSS corner check + 2px #1565D8 active border.
  const countBadgeRule = ivRules.find(r => r.selectors.includes('.ta-v2-count-badge'))
  const laneTabsRule = ivRules.find(r => r.selectors.includes('.ta-v2-config .ta-v2-lane-tabs'))
  const laneSingleRule = ivRules.find(r => r.selectors.includes('.ta-v2-lane-tabs-single .ta-v2-lane-tab'))
  const laneTabRule = ivRules.find(r => r.selectors.includes('.ta-v2-config .ta-v2-lane-tab'))
  const laneFaceRule = ivRules.find(r => r.selectors.includes('.ta-v2-lane-face'))
  const laneActiveFaceRule = ivRules.find(r => r.selectors.includes('.ta-v2-lane-tab-active .ta-v2-lane-face'))
  const laneNameRule = ivRules.find(r => r.selectors.includes('.ta-v2-config .ta-v2-lane-name'))
  const laneActiveNameRule = ivRules.find(r => r.selectors.includes('.ta-v2-lane-tab-active .ta-v2-lane-name'))
  const laneMetaRule = ivRules.find(r => r.selectors.includes('.ta-v2-config .ta-v2-lane-meta'))
  const laneCheckRule = ivRules.find(r => r.selectors.includes('.ta-v2-lane-check'))
  assert.ok(countBadgeRule && laneTabsRule && laneSingleRule && laneTabRule && laneFaceRule && laneActiveFaceRule && laneNameRule && laneActiveNameRule && laneMetaRule && laneCheckRule)
  assert.match(countBadgeRule.body, /background\s*:\s*#EEF3F9/i)
  assert.match(countBadgeRule.body, /color\s*:\s*#3E4E66/i)
  assert.match(laneTabsRule.body, /flex-wrap\s*:\s*nowrap/i)
  assert.match(laneSingleRule.body, /112px/i)
  assert.match(laneTabRule.body, /flex\s*:\s*1\s+1\s+0/i)
  assert.match(laneTabRule.body, /align-items\s*:\s*center/i)
  assert.match(laneTabRule.body, /justify-content\s*:\s*center/i)
  assert.match(laneTabRule.body, /text-align\s*:\s*center/i)
  assert.match(laneFaceRule.body, /height\s*:\s*42px/i)
  assert.match(laneFaceRule.body, /align-items\s*:\s*center/i)
  assert.match(laneFaceRule.body, /justify-content\s*:\s*center/i)
  assert.match(laneFaceRule.body, /text-align\s*:\s*center/i)
  assert.doesNotMatch(laneFaceRule.body, /flex-start|text-align\s*:\s*left/i)
  assert.match(laneNameRule.body, /font-size\s*:\s*14px/i)
  assert.match(laneNameRule.body, /font-weight\s*:\s*800/i)
  assert.match(laneNameRule.body, /color\s*:\s*#132238/i)
  assert.match(laneActiveNameRule.body, /color\s*:\s*#1565D8/i)
  assert.match(laneMetaRule.body, /font-size\s*:\s*12px/i)
  assert.match(laneMetaRule.body, /font-weight\s*:\s*600/i)
  assert.match(laneMetaRule.body, /color\s*:\s*#3E4E66/i)
  assert.match(laneActiveFaceRule.body, /2px\s+#1565D8/i)
  assert.match(laneCheckRule.body, /width\s*:\s*15px/i)
  assert.match(laneCheckRule.body, /height\s*:\s*15px/i)

  // 3. Runtime: direct onRemoveLane() works WITHOUT menu open; menu toggles & auto-closes cleanly; global stagger stays shared.
  const env = mountInterval(t)
  await flushAll()
  const { inst } = env

  assert.equal(inst.data.v2ActionMenu, '')
  inst.onAddLane()
  assert.equal(inst.data.cfg.laneCount, 2)
  inst.onRemoveLane()
  assert.equal(inst.data.cfg.laneCount, 1)

  assert.equal(inst.onToggleV2ActionMenu({ currentTarget: { dataset: { menu: 'unknown' } } }), false)
  assert.equal(inst.onToggleV2ActionMenu({ currentTarget: { dataset: { menu: 'lane' } } }), true)
  assert.equal(inst.data.v2ActionMenu, 'lane')
  assert.equal(inst.onToggleV2ActionMenu({ currentTarget: { dataset: { menu: 'lane' } } }), true)
  assert.equal(inst.data.v2ActionMenu, '')

  inst.onAddLane()
  assert.equal(inst.onToggleV2ActionMenu({ currentTarget: { dataset: { menu: 'lane' } } }), true)
  inst.onRemoveLane()
  assert.equal(inst.data.cfg.laneCount, 1)
  assert.equal(inst.data.v2ActionMenu, '')

  // Global stagger shared across lanes.
  inst.onAddLane()
  inst.onAdjustConfig({ currentTarget: { dataset: { field: 'staggerSeconds', value: 10 } } })
  inst.onSelectConfigLane({ currentTarget: { dataset: { lane: 1 } } })
  assert.equal(inst.data.cfg.staggerSeconds, 10)
  assert.equal(inst.data.v2ActionMenu, '')

  // Opening v2Info, v2More, modals, switch, or hide automatically closes action menu.
  assert.equal(inst.onToggleV2ActionMenu({ currentTarget: { dataset: { menu: 'lane' } } }), true)
  assert.equal(inst.onOpenV2Info({ currentTarget: { dataset: { key: 'stagger' } } }), true)
  assert.equal(inst.data.v2ActionMenu, '')
  assert.equal(inst.onToggleV2ActionMenu({ currentTarget: { dataset: { menu: 'lane' } } }), false)
  inst.onCloseV2Info()

  assert.equal(inst.onToggleV2ActionMenu({ currentTarget: { dataset: { menu: 'lane' } } }), true)
  assert.equal(inst.onToggleV2More(), true)
  assert.equal(inst.data.v2ActionMenu, '')
  assert.equal(inst.onToggleV2ActionMenu({ currentTarget: { dataset: { menu: 'lane' } } }), false)
  assert.equal(inst.onToggleV2More(), false)
})

test('V3-I04: J+K bottom dock (88x52 adv button + slider icon + 10px orange dot), independent bottom sheet visual exclusion, and open/close safety guards', async t => {
  const wxml = fs.readFileSync(path.join(INTERVAL_DIR, 'interval.wxml'), 'utf8')
  const wxss = fs.readFileSync(path.join(INTERVAL_DIR, 'interval.wxss'), 'utf8')
  const scopedWxss = wxss.split(/\r?\n/).slice(1845).join('\n')
  const ivRules = parseWxssRules(scopedWxss)

  // 1. J+K dock WXML & WXSS parity with drill.
  assert.match(wxml, /class="ta-v2-dock-row"[\s\S]*?<button class="iv-chip-btn ta-v2-adv-btn \{\{v2MoreOpen \? 'ta-v2-adv-btn-open' : ''\}\} \{\{v2HasCustomDot \? 'ta-v2-adv-btn-custom' : ''\}\}" bindtap="onToggleV2More" aria-expanded="\{\{v2MoreOpen\}\}"[\s\S]*?<view wx:if="\{\{v2HasCustomDot\}\}" class="ta-v2-adv-dot"><\/view>[\s\S]*?class="ta-v2-icon-sliders"[\s\S]*?<text class="ta-v2-adv-btn-text">高级设置<\/text>[\s\S]*?<button class="iv-primary-btn ta-v2-primary-cta" bindtap="onStartInterval">/)
  const advBtnRule = ivRules.find(r => r.selectors.includes('.ta-v2-dock-config .ta-v2-adv-btn'))
  const advBtnCustomRule = ivRules.find(r => r.selectors.includes('.ta-v2-dock-config .ta-v2-adv-btn-custom'))
  const advTextRule = ivRules.find(r => r.selectors.includes('.ta-v2-adv-btn-text'))
  const advSliderRule = ivRules.find(r => r.selectors.includes('.ta-v2-icon-sliders'))
  const advDotRule = ivRules.find(r => r.selectors.includes('.ta-v2-adv-dot'))
  const ctaRule = ivRules.find(r => r.selectors.includes('.ta-v2-dock-config .ta-v2-primary-cta'))
  assert.ok(advBtnRule && advBtnCustomRule && advTextRule && advSliderRule && advDotRule && ctaRule)
  assert.match(advBtnRule.body, /flex\s*:\s*0\s+0\s+88px/i)
  assert.match(advBtnRule.body, /width\s*:\s*88px/i)
  assert.match(advBtnRule.body, /min-height\s*:\s*52px/i)
  assert.match(advBtnRule.body, /background\s*:\s*#EAF2FE/i)
  assert.match(advBtnRule.body, /border\s*:\s*1\.5px\s+solid\s+#7FAEF0/i)
  assert.match(advBtnRule.body, /color\s*:\s*#1565D8/i)
  assert.match(advBtnCustomRule.body, /border-color\s*:\s*#1565D8/i)
  assert.match(advTextRule.body, /font-size\s*:\s*12px/i)
  assert.match(advTextRule.body, /font-weight\s*:\s*700/i)
  assert.match(advTextRule.body, /white-space\s*:\s*nowrap/i)
  assert.match(advSliderRule.body, /width\s*:\s*18px/i)
  assert.match(advSliderRule.body, /height\s*:\s*14px/i)
  assert.match(advDotRule.body, /width\s*:\s*10px/i)
  assert.match(advDotRule.body, /height\s*:\s*10px/i)
  assert.match(advDotRule.body, /background\s*:\s*#F97316/i)
  assert.match(advDotRule.body, /border\s*:\s*2px\s+solid\s+#FFFFFF/i)
  assert.match(ctaRule.body, /min-height\s*:\s*52px/i)

  // 2. Independent bottom sheet WXML visual mutual-exclusion guard + #1769BF switch + 标准配置/已自定义 badge.
  assert.ok(
    wxml.includes("access === 'allowed' && !modeBlocked && !guardVisible && st === 'IDLE' && cfg && !(recovery && recovery.visible) && v2MoreOpen && !v2InfoVisible && !configModal && !rosterOpen && !historyOpen && !manageOpen"),
    'advanced bottom sheet must enforce full visual mutual exclusion with recovery, v2Info, and all business modals'
  )
  assert.match(wxml, /class="ta-v2-more-badge \{\{v2HasCustomDot \? 'ta-v2-more-badge-custom' : 'ta-v2-more-badge-default'\}\}">\{\{v2HasCustomDot \? '已自定义' : '标准配置'\}\}<\/text>/)
  assert.match(wxml, /<switch class="iv-switch" checked="\{\{!silentCue\}\}" color="#1769BF" bindchange="onToggleSilentCue" \/>/)

  // 3. Runtime: orange dot linkage & open/close safety guards (recovery, preview, unauthorized, modal exclusion).
  const env = mountInterval(t)
  await flushAll()
  const { inst } = env

  assert.equal(inst.data.v2HasCustomDot, false)
  assert.equal(inst.onToggleV2More(), true)
  assert.equal(inst.data.v2MoreOpen, true)
  inst.onToggleSilentCue({ detail: { value: false } })
  assert.equal(inst.data.silentCue, true)
  assert.equal(inst.data.v2HasCustomDot, true)
  inst.onToggleSilentCue({ detail: { value: true } })
  assert.equal(inst.data.silentCue, false)
  assert.equal(inst.data.v2HasCustomDot, false)
  assert.equal(inst.onToggleV2More(), false)

  // Open guard blocks on pendingRecovery, _handoffPreview, hostPreview, guardVisible, and open modals.
  inst.data.recovery = { visible: true, title: 'mock', detail: 'mock' }
  assert.equal(inst.onToggleV2More(), false)
  assert.equal(inst.data.v2MoreOpen, false)
  inst.data.recovery = null

  inst._handoffPreview = true
  assert.equal(inst.onToggleV2More(), false)
  inst._handoffPreview = false

  inst.data.hostPreview = true
  inst.onToggleV2More()
  assert.equal(inst.data.v2MoreOpen, false)
  inst.onToggleV2ActionMenu({ currentTarget: { dataset: { menu: 'lane' } } })
  assert.equal(inst.data.v2ActionMenu, '')
  inst.data.hostPreview = false

  // Close (true -> false) ALWAYS succeeds even if recovery or v2InfoVisible is present while open.
  assert.equal(inst.onToggleV2More(), true)
  assert.equal(inst.data.v2MoreOpen, true)
  assert.equal(inst.onOpenV2Info({ currentTarget: { dataset: { key: 'restMode' } } }), true)
  assert.equal(inst.data.v2InfoVisible, true)
  assert.equal(inst.data.v2MoreOpen, true, 'v2MoreOpen state stays compatible while WXML suppresses double overlay')
  assert.equal(inst.onToggleV2More(), false, 'closing v2MoreOpen must always succeed')
  assert.equal(inst.data.v2MoreOpen, false)
  inst.onCloseV2Info()

  // P1-02 regression: IDLE write-protection (_storeProtected / storeProtected) with NO recovery card
  // strictly blocks opening v2MoreOpen & v2ActionMenu, while close branch stays available (0 setData when illegal/unloading).
  assert.equal(inst._pendingRecovery, null)
  assert.equal(inst.data.recovery, null)
  for (const [label, mutate] of [
    ['_storeProtected only', () => { inst._storeProtected = true; return () => { inst._storeProtected = false } }],
    ['data.storeProtected only', () => { inst.data.storeProtected = true; return () => { inst.data.storeProtected = false } }],
    ['both storeProtected flags', () => {
      inst._storeProtected = true
      inst.data.storeProtected = true
      return () => { inst._storeProtected = false; inst.data.storeProtected = false }
    }]
  ]) {
    const restore = mutate()
    try {
      assert.equal(inst.onToggleV2More(), false, `P1-02: ${label} must block opening v2MoreOpen`)
      assert.equal(inst.data.v2MoreOpen, false)
      assert.equal(inst.onToggleV2ActionMenu({ currentTarget: { dataset: { menu: 'lane' } } }), false, `P1-02: ${label} must block opening v2ActionMenu`)
      assert.equal(inst.data.v2ActionMenu, '')
    } finally {
      restore()
    }
  }
  // Close branch still works under IDLE write protection.
  assert.equal(inst.onToggleV2More(), true)
  assert.equal(inst.data.v2MoreOpen, true)
  inst._storeProtected = true
  inst.data.storeProtected = true
  assert.equal(inst.onToggleV2More(), false)
  assert.equal(inst.data.v2MoreOpen, false)
  inst._storeProtected = false
  inst.data.storeProtected = false

  assert.equal(inst.onToggleV2ActionMenu({ currentTarget: { dataset: { menu: 'lane' } } }), true)
  assert.equal(inst.data.v2ActionMenu, 'lane')
  inst._storeProtected = true
  inst.data.storeProtected = true
  assert.equal(inst.onToggleV2ActionMenu({ currentTarget: { dataset: { menu: 'lane' } } }), true)
  assert.equal(inst.data.v2ActionMenu, '')
  inst._storeProtected = false
  inst.data.storeProtected = false

  // Closing in hidden/unloading state clears memory with strictly 0 setData calls.
  assert.equal(inst.onToggleV2More(), true)
  const ivPatchesBeforeHiddenMore = inst._patches.length
  inst._visible = false
  assert.equal(inst.onToggleV2More(), false)
  assert.equal(inst.data.v2MoreOpen, false)
  assert.equal(inst._patches.length, ivPatchesBeforeHiddenMore, 'hidden v2More close must emit 0 setData')
  inst._visible = true

  assert.equal(inst.onToggleV2ActionMenu({ currentTarget: { dataset: { menu: 'lane' } } }), true)
  const ivPatchesBeforeHiddenMenu = inst._patches.length
  inst._visible = false
  assert.equal(inst.onToggleV2ActionMenu({ currentTarget: { dataset: { menu: 'lane' } } }), true)
  assert.equal(inst.data.v2ActionMenu, '')
  assert.equal(inst._patches.length, ivPatchesBeforeHiddenMenu, 'hidden v2ActionMenu close must emit 0 setData')
  inst._visible = true

  // Seed real persisted paused snapshot with custom V3 state -> remount -> P2-01 recovery card clears ALL V3 display & formula fields,
  // blocks opening overlays, and discarding recovery regenerates full V3 & formula fields cleanly.
  inst.onSelectRestMode({ currentTarget: { dataset: { mode: 'lane' } } })
  inst.onAdjustConfig({ currentTarget: { dataset: { field: 'restSeconds', value: 90 } } })
  inst.onToggleSilentCue({ detail: { value: false } })
  assert.equal(inst.data.v2HasCustomDot, true)
  assert.equal(inst.data.v2RestCompactText, '1:30')
  assert.equal(inst.data.v2FormulaRestToken, '歇1:30')
  assert.equal(inst.data.v2RestModeShort, '单道休')

  assert.equal(inst.onStartInterval(), true)
  env.advance(150)
  assert.equal(inst.onPauseInterval(), true)
  const inst2 = env.remount()
  await flushAll()
  assert.equal(inst2.data.recovery && inst2.data.recovery.visible, true)
  assert.equal(inst2.onToggleV2More(), false)
  assert.equal(inst2.onToggleV2ActionMenu({ currentTarget: { dataset: { menu: 'lane' } } }), false)

  const assertV3ClearedOnRecovery = (target, label) => {
    assert.equal(target.data.v2RestCompactText, '', `${label}: v2RestCompactText must be cleared`)
    assert.equal(target.data.v2FormulaRestToken, '', `${label}: v2FormulaRestToken must be cleared`)
    assert.equal(target.data.v2RestModeShort, '', `${label}: v2RestModeShort must be cleared`)
    assert.equal(target.data.v2RestModeDesc, '', `${label}: v2RestModeDesc must be cleared`)
    assert.equal(target.data.v2HasCustomDot, false, `${label}: v2HasCustomDot must be cleared`)
    assert.equal(target.data.v2ActionMenu, '', `${label}: v2ActionMenu must be cleared`)
    assert.equal(target.data.v2MoreOpen, false, `${label}: v2MoreOpen must be false`)
    assert.equal(target.data.cfg.formulaMain, '', `${label}: cfg.formulaMain must be cleared`)
    assert.equal(target.data.cfg.formulaRestLabel, '', `${label}: cfg.formulaRestLabel must be cleared`)
    assert.equal(target.data.cfg.formulaLaneText, '', `${label}: cfg.formulaLaneText must be cleared`)
    assert.equal(target.data.cfg.moreSummary, '', `${label}: cfg.moreSummary must be cleared`)
  }
  assert.match(
    wxml,
    /<view\s+wx:if="\{\{cfg\.formulaMain\}\}"\s+class="ta-v2-formula"/,
    'P2-01: interval.wxml formula bar outer container must guard on wx:if="{{cfg.formulaMain}}" to avoid half-rendered bar during recovery'
  )
  const assertV3RestoredOnIdle = (target, label) => {
    assert.equal(target.data.recovery, null, `${label}: recovery must be cleared`)
    assert.equal(target.data.v2RestCompactText, '1:30', `${label}: v2RestCompactText must regenerate`)
    assert.equal(target.data.v2FormulaRestToken, '歇1:30', `${label}: v2FormulaRestToken must regenerate`)
    assert.equal(target.data.v2RestModeShort, '单道休', `${label}: v2RestModeShort must regenerate`)
    assert.equal(target.data.v2RestModeDesc, '每道末位触壁统一休息', `${label}: v2RestModeDesc must regenerate`)
    assert.equal(target.data.v2HasCustomDot, true, `${label}: v2HasCustomDot must regenerate`)
    assert.equal(target.data.cfg.formulaMain, '50m × 4趟 · 歇90s', `${label}: cfg.formulaMain must regenerate`)
    assert.equal(target.data.cfg.formulaRestLabel, '单道统一休息', `${label}: cfg.formulaRestLabel must regenerate`)
    assert.equal(target.data.cfg.formulaLaneText, '1道 · 2人', `${label}: cfg.formulaLaneText must regenerate`)
    assert.equal(target.data.cfg.moreSummary, '提示音关', `${label}: cfg.moreSummary must regenerate`)
  }

  assertV3ClearedOnRecovery(inst2, 'cold-mount recovery')
  const savedSnap = inst2._pendingRecovery
  assert.equal(inst2.onDiscardRecovery(), true)
  assertV3RestoredOnIdle(inst2, 'post-onDiscardRecovery IDLE')

  // Residual snapshot clear failure re-exposing recovery card across onDiscardRecovery / _retryClearActiveSnapshot / onNewConfig
  // must also clear all V3 display & formula fields, and subsequent retry-clear restores full IDLE V3 & formula fields.
  const origClear = inst2._store.clearActiveSnapshot.bind(inst2._store)
  const origLoad = inst2._store.loadActiveSnapshot.bind(inst2._store)
  for (const [label, triggerFail] of [
    ['onDiscardRecovery fail', () => inst2.onDiscardRecovery()],
    ['_retryClearActiveSnapshot fail', () => inst2._retryClearActiveSnapshot()],
    ['onNewConfig fail', () => inst2.onNewConfig()]
  ]) {
    inst2._store.clearActiveSnapshot = () => ({ ok: true })
    inst2._store.loadActiveSnapshot = () => ({ ok: true, snapshot: savedSnap })
    assert.equal(triggerFail(), false, `${label} must fail on residual snapshot`)
    assert.equal(inst2.data.recovery && inst2.data.recovery.visible, true)
    assertV3ClearedOnRecovery(inst2, label)

    inst2._store.clearActiveSnapshot = origClear
    inst2._store.loadActiveSnapshot = origLoad
    assert.equal(inst2._retryClearActiveSnapshot(), true, `${label}: retry clear must succeed`)
    assertV3RestoredOnIdle(inst2, `${label} -> retryClear IDLE`)
  }
})

test('V3-I05: V3 deepened contrast tokens, zero nested buttons/switches, zero !important, and end-to-end 50ms/storage/archive/host zero pollution', async t => {
  const wxml = fs.readFileSync(path.join(INTERVAL_DIR, 'interval.wxml'), 'utf8')
  const wxss = fs.readFileSync(path.join(INTERVAL_DIR, 'interval.wxss'), 'utf8')
  const scopedWxss = wxss.split(/\r?\n/).slice(1845).join('\n')

  // 1. Contrast, specificity & P1-04 disabled-priority redline scan on scoped interval V3 stylesheet (L1847+).
  assert.doesNotMatch(scopedWxss, /#6E7D92|#46566D|#12A26A/i, 'scoped interval.wxss must upgrade low-contrast V2 grays/green to V3 tokens')
  assert.doesNotMatch(scopedWxss, /!important/i, 'scoped interval.wxss must have 0 !important')
  assert.doesNotMatch(wxss, /\.iv-page\s+\.iv-step-btn\.iv-step-hit\.iv-action-disabled/, 'P1-04: (0,4,0) stepper disabled override must be removed')
  const scopedV3Wxss = wxss.split(/\r?\n/).slice(1846).join('\n')
  const scopedV3Rules = parseWxssRules(scopedV3Wxss)
  assert.ok(scopedV3Rules.length > 0, 'L1847+ V3 stylesheet must contain rules')
  for (const rule of scopedV3Rules) {
    for (const sel of rule.selectors) {
      if (/:active\b/.test(sel)) continue
      const spec = computeWxssSpecificity(sel)
      assert.ok(
        compareWxssSpecificity(spec, [0, 2, 0]) <= 0,
        `P1-04: every L1847+ non-active selector must stay <= (0,2,0) so L1435-1444 (0,3,0) disabled rules win, got ${sel} (${spec.join(',')})`
      )
    }
  }
  const baseDisabledRule = parseWxssRules(wxss).find(r => r.selectors.includes('.iv-page .iv-step-btn.iv-action-disabled'))
  assert.ok(baseDisabledRule, 'L1435-1444 .iv-page .iv-step-btn.iv-action-disabled (0,3,0) rule must remain intact')
  assert.deepEqual(computeWxssSpecificity('.iv-page .iv-step-btn.iv-action-disabled'), [0, 3, 0])
  assert.match(baseDisabledRule.body, /background\s*:\s*#e5edf4/i)
  assert.match(baseDisabledRule.body, /border-color\s*:\s*#d5e0ec/i)
  assert.match(baseDisabledRule.body, /color\s*:\s*#516176/i)
  const stepFaceIdx = scopedV3Rules.findIndex(r => r.selectors.includes('.ta-v2-step-face'))
  const stepFaceDisabledIdx = scopedV3Rules.findIndex(r => r.selectors.includes('.iv-action-disabled .ta-v2-step-face'))
  assert.ok(stepFaceIdx >= 0 && stepFaceDisabledIdx > stepFaceIdx, '.iv-action-disabled .ta-v2-step-face must follow .ta-v2-step-face')
  const stepFaceDisabledRule = scopedV3Rules[stepFaceDisabledIdx]
  assert.match(stepFaceDisabledRule.body, /background\s*:\s*#E5EDF4/i)
  assert.match(stepFaceDisabledRule.body, /#D5E0EC/i)
  assert.match(stepFaceDisabledRule.body, /color\s*:\s*#516176/i)
  assert.doesNotMatch(stepFaceDisabledRule.body, /#1565D8/i)
  assert.match(scopedWxss, /#132238/i)
  assert.match(scopedWxss, /#3E4E66/i)
  assert.match(scopedWxss, /#5B6B80/i)
  assert.match(scopedWxss, /#0F9D63/i)
  assert.match(scopedWxss, /#E4F6EE/i)
  assert.match(scopedWxss, /#9FF0C9/i)
  assert.match(scopedWxss, /#F97316/i)
  assert.match(scopedWxss, /#D93A3F/i)

  // 2. Zero nested <button> and zero <switch> inside <button> across entire interval.wxml.
  let btnDepth = 0
  for (const tok of wxml.matchAll(/<(\/?)(button|switch)\b/g)) {
    if (tok[2] === 'button') {
      if (tok[1] === '/') btnDepth--
      else {
        assert.equal(btnDepth, 0, 'nested <button> is strictly forbidden in interval.wxml')
        btnDepth++
      }
    } else {
      assert.equal(btnDepth, 0, '<switch> must never be nested inside <button> in interval.wxml')
    }
  }
  assert.equal(btnDepth, 0)

  // 3. End-to-end archive/storage/host zero pollution with new V3 fields.
  const env = mountInterval(t)
  await flushAll()
  const { inst, wx } = env

  inst.onSelectRestMode({ currentTarget: { dataset: { mode: 'lane' } } })
  inst.onAdjustConfig({ currentTarget: { dataset: { field: 'repetitions', value: 1 } } })
  inst.onAdjustConfig({ currentTarget: { dataset: { field: 'restSeconds', value: 90 } } })
  inst.onAdjustConfig({ currentTarget: { dataset: { field: 'staggerSeconds', value: 0 } } })
  inst.onToggleV2More()
  inst.onToggleSilentCue({ detail: { value: false } })
  assert.equal(inst.data.v2HasCustomDot, true)
  assert.equal(inst.data.v2RestCompactText, '1:30')
  assert.equal(inst.data.v2FormulaRestToken, '歇1:30')
  assert.equal(inst.data.v2RestModeShort, '单道休')

  // Start -> scrub V3 fields -> 50ms ticks carry 0 V2/V3 keys -> finish -> archive -> storage dump 0 V2/V3 keys.
  assert.equal(inst.onStartInterval(), true)
  assert.equal(inst.data.v2RestCompactText, '')
  assert.equal(inst.data.v2FormulaRestToken, '')
  assert.equal(inst.data.v2RestModeShort, '')
  assert.equal(inst.data.v2RestModeDesc, '')
  assert.equal(inst.data.v2HasCustomDot, false)
  assert.equal(inst.data.v2ActionMenu, '')
  assert.equal(inst.data.v2MoreOpen, false)

  inst._patches.length = 0
  for (let i = 0; i < 15; i++) env.advance(50)
  assert.ok(inst._patches.length > 0)
  for (const patch of inst._patches) {
    assert.ok(measurePatchBytes(patch) <= 960)
    assert.deepEqual(findForbiddenDiffPaths(patch), [])
  }

  inst.onOpenManageDrawer()
  assert.equal(inst.onManageRequestFinishLane(), true)
  assert.equal(inst.onManageConfirmAction(), true)
  assert.equal(inst.data.st, 'FINISHED')
  assert.equal(inst.onSaveArchive(), true)

  const history = inst._store.listHistory()
  assert.equal(history.length, 1)
  const archived = inst._store.loadArchive(history[0].sessionId)
  assert.equal(archived.ok, true)
  assert.deepEqual(findForbiddenDiffPaths(archived.archive), [])

  const storageDump = JSON.stringify([...wx.memory.entries()])
  assert.doesNotMatch(
    storageDump,
    /v2MoreOpen|v2InfoVisible|v2InfoKey|v2InfoTitle|v2InfoLines|v2RestCompactText|v2FormulaRestToken|v2RestModeShort|v2RestModeDesc|v2HasCustomDot|v2ActionMenu/
  )
})

test('V3-D21 / v2.2.6: _resolveTargetHostPreview 统一判定、_publish/_buildV2PublishPatch 口径一致与默认配置一致原子退出守卫', async t => {
  const env = mountDrillV2(t, { embedded: true, autoActivate: false })
  const { inst } = env

  // 1. Pre-activation: hostPreview=true, _hostActivated=false -> strictly stays preview even with exitHostPreview=true.
  assert.equal(inst.data.hostPreview, true)
  assert.equal(inst._hostActivated, false)
  assert.equal(inst._resolveTargetHostPreview('allowed'), true)
  assert.equal(inst._resolveTargetHostPreview('allowed', { exitHostPreview: true }), true)
  assert.equal(inst._resolveTargetHostPreview('checking', { exitHostPreview: true }), true)

  // Bind, load, show (no handoff -> checking), activate -> _hostActivated becomes true while access=checking.
  inst._hostBind({ gen: 1, checkGen: () => true, isLocked: () => false, expectedHandoff: null })
  inst.onLoad({ mode: 'send-off' })
  inst.onShow()
  inst._hostActivate()
  assert.equal(inst._hostActivated, true)
  assert.equal(inst.data.hostPreview, true)
  assert.equal(inst._resolveTargetHostPreview('checking', { exitHostPreview: true }), true)
  assert.equal(inst._resolveTargetHostPreview('allowed'), true, 'bare _publish without exitHostPreview preserves manual hostPreview test contract')
  assert.equal(inst._resolveTargetHostPreview('allowed', { exitHostPreview: true }), false)

  // Async auth resolves -> atomically exits hostPreview=false.
  await flushAll()
  assert.equal(inst.data.hostPreview, false)
  assert.equal(inst.data.access, 'allowed')
  assert.equal(inst._resolveTargetHostPreview('allowed'), false)
  assert.equal(inst._resolveTargetHostPreview('checking'), false)

  // 2. Non-default config + simulated pre-exit preview -> atomic exit updates idleConfig & all V2/V3 fields in 1 patch.
  inst.onOpenDistanceModal()
  inst.onDistanceInput({ detail: { value: '400' } })
  inst.onConfirmDistanceModal()
  inst.onSetPeriod({ currentTarget: { dataset: { value: 60000 } } })
  inst.onChangeSwimmerCount({ currentTarget: { dataset: { delta: 1 } } })
  inst.onAddLane()
  inst._config = DrillConfig.assignSwimmerToSlot(inst._config, 1, 1, { id: 'sw-v21', name: '李四', teamId: 't-1' }).config
  inst._savePreferences()

  // P1-01: a full publish after activation must keep the explicitly requested anonymous preview.
  assert.equal(inst._hostActivated, true)
  inst._preferencesError = '旧配置保存失败'
  inst.data.hostPreview = true
  const beforePreview = inst._patches.length
  inst._publish(true)
  assert.equal(inst._patches.length, beforePreview + 1)
  assert.equal(inst._patches.at(-1).hostPreview, true)
  assert.equal(inst.data.hostPreview, true)
  assert.equal(inst.data.idleConfig.activeSet.distanceMeters, 50)
  assert.equal(inst.data.v2FormulaLeft, '50m × 10趟 · 1:30')
  assert.equal(inst.data.v2LaneSwimmerMeta, '1道 · 4人')
  assert.equal(inst.data.unsavedBanner, false)
  assert.doesNotMatch(JSON.stringify(inst.data), /旧配置保存失败|李四|sw-v21|400m ×/)
  inst._preferencesError = ''

  // Simulate pre-activation preview with non-default _config in memory.
  inst._hostActivated = false
  inst.data.hostPreview = true
  inst._publish(true, { exitHostPreview: true })
  assert.equal(inst.data.hostPreview, true)
  assert.equal(inst.data.v2FormulaLeft, '50m × 10趟 · 1:30')
  assert.equal(inst.data.v2LaneSwimmerMeta, '1道 · 4人')
  assert.equal(inst.data.idleConfig.activeSet.distanceMeters, 50)
  assert.equal(JSON.stringify(inst.data).includes('李四'), false)

  // _hostActivate() triggers _onHostActivate() -> single atomic setData commits 400m/1:00/2道·10人 + hostPreview=false.
  const patchesBeforeActivate = inst._patches.length
  inst._hostActivate()
  assert.equal(inst._patches.length, patchesBeforeActivate + 1, '_hostActivate must emit exactly 1 atomic setData')
  const atomicPatch = inst._patches.at(-1)
  assert.equal(atomicPatch.hostPreview, false)
  assert.equal(atomicPatch.v2FormulaLeft, '400m × 10趟 · 1:00')
  assert.equal(atomicPatch.v2LaneSwimmerMeta, '2道 · 10人')
  assert.equal(atomicPatch.v2PeriodCompactText, '1:00')
  assert.equal(atomicPatch.idleConfig.activeSet.distanceMeters, 400)
  assert.equal(atomicPatch.idleConfig.activeSet.periodMs, 60000)
  assert.equal(atomicPatch.idleConfig.laneCount, 2)
  assert.equal(inst.data.hostPreview, false)
  assert.equal(inst.data.v2FormulaLeft, '400m × 10趟 · 1:00')
  assert.equal(inst.data.v2LaneSwimmerMeta, '2道 · 10人')

  // 3. Default-equal config + non-force _publish(false, { exitHostPreview: true }) still emits hostPreview: false even when VM diff is empty.
  inst._config = DrillConfig.createDefaultConfig()
  inst._hostActivated = false
  inst.data.hostPreview = true
  inst._publish(true, { exitHostPreview: true })
  assert.equal(inst.data.hostPreview, true)
  inst._hostActivated = true
  const beforeNonForceExit = inst._patches.length
  inst._publish(false, { exitHostPreview: true })
  assert.equal(inst._patches.length, beforeNonForceExit + 1, 'non-force exit with identical default config must still emit hostPreview: false')
  assert.equal(inst._patches.at(-1).hostPreview, false)
  assert.equal(inst.data.hostPreview, false)
})
