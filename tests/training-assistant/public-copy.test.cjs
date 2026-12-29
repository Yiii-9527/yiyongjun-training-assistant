const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const Config = require('../../miniprogram/training-assistant/core/drill-config')
const timerPage = require('../../miniprogram/training-assistant/pages/session/test-timer')
const drillPageDef = require('../../miniprogram/training-assistant/pages/drill/drill')
const { createModeHost } = require('../../miniprogram/training-assistant/adapters/mode-host')

const REPO_ROOT = path.join(__dirname, '../..')

function evalDrillGuardDesc(wxml, { modeBlocked, modeBlockedIsInterval, modeBlockedNote, accessNote }) {
  const m = wxml.match(/class="drill-guard-desc">\{\{([\s\S]*?)\}\}<\/text>/)
  assert.ok(m, 'drill-guard-desc binding must exist in drill.wxml')
  const fn = new Function('modeBlocked', 'modeBlockedIsInterval', 'modeBlockedNote', 'accessNote', `return (${m[1]})`)
  return fn(modeBlocked, modeBlockedIsInterval, modeBlockedNote, accessNote)
}

test('training-assistant WXML tabs remove all v2.0.x / v1.x strings and keep unified labels', () => {
  const sessionWxml = fs.readFileSync(path.join(REPO_ROOT, 'miniprogram/training-assistant/pages/session/session.wxml'), 'utf8')
  const drillWxml = fs.readFileSync(path.join(REPO_ROOT, 'miniprogram/training-assistant/pages/drill/drill.wxml'), 'utf8')
  const intervalWxml = fs.readFileSync(path.join(REPO_ROOT, 'miniprogram/training-assistant/interval/interval.wxml'), 'utf8')

  for (const [name, content] of [['session.wxml', sessionWxml], ['drill.wxml', drillWxml], ['interval.wxml', intervalWxml]]) {
    assert.doesNotMatch(content, /v2\.0\./i, `${name} must not expose v2.0.x`)
    assert.doesNotMatch(content, /v1\./i, `${name} must not expose v1.x`)
    const bar = content.match(/<view class="ta-mode-bar"[\s\S]*?<\/view>/)
    assert.ok(bar, `${name} must contain ta-mode-bar`)
    const labels = [...bar[0].matchAll(/>([^<]+)<\/button>/g)].map(m => m[1].trim())
    assert.deepEqual(labels, ['测验计时', '包干模式', '间歇模式'])
  }
})

test('interval mode tab routes cleanly through shared host in session/embedded drill and shows versionless guidance in standalone mode', () => {
  const toasts = []
  const wxSnap = Object.getOwnPropertyDescriptor(global, 'wx')
  try {
    global.wx = { showToast({ title }) { toasts.push(title) } }

    // 1. Session with host mounted forwards onOpenInterval -> host.switchToMode('interval').
    const switched = []
    const sessionHost = {
      ...timerPage,
      data: structuredClone(timerPage.data),
      _visible: true,
      _unloading: false,
      selectComponent: () => null,
      setData() {}
    }
    sessionHost._host = createModeHost(sessionHost)
    const origSwitch = sessionHost._host.switchToMode
    sessionHost._host.switchToMode = (mode, ev) => {
      switched.push(mode)
      return origSwitch.call(sessionHost._host, mode, ev)
    }
    sessionHost.onOpenInterval()
    assert.deepEqual(switched, ['interval'])

    // Session without host shows safe versionless guidance.
    const standaloneSession = {
      ...timerPage,
      data: structuredClone(timerPage.data),
      _visible: true,
      _unloading: false,
      _host: null
    }
    toasts.length = 0
    assert.equal(standaloneSession.onOpenInterval(), false)
    assert.deepEqual(toasts, ['请从训练助手顶部进入间歇模式'])
    assert.doesNotMatch(toasts[0], /v2\.0\.|v1\./i)

    // 2. Embedded drill emits hostswitch(targetMode: 'interval').
    const emitted = []
    const embeddedDrill = {
      ...drillPageDef,
      data: structuredClone({ ...drillPageDef.data, embedded: true }),
      _visible: true,
      _unloading: false,
      _unloaded: false,
      _hostDetached: false,
      _hostBound: true,
      _hostGen: 3,
      _drillInstanceId: 9,
      _handoffAuthExpiresAt: 0,
      triggerEvent(name, detail) { emitted.push({ name, detail }) }
    }
    embeddedDrill.onOpenInterval()
    assert.deepEqual(emitted, [{
      name: 'hostswitch',
      detail: { hostGen: 3, instanceId: 9, targetMode: 'interval' }
    }])

    // 3. Standalone drill shows safe versionless guidance instead of navigating to an empty page.
    const standaloneDrill = {
      ...drillPageDef,
      data: structuredClone({ ...drillPageDef.data, embedded: false }),
      _visible: true,
      _unloading: false,
      _hostBound: false
    }
    toasts.length = 0
    standaloneDrill.onOpenInterval()
    assert.deepEqual(toasts, ['请从训练助手顶部进入间歇模式'])
    assert.doesNotMatch(toasts[0], /v2\.0\.|v1\./i)
  } finally {
    if (wxSnap) Object.defineProperty(global, 'wx', wxSnap)
    else delete global.wx
  }
})

test('P2-01 仅 interval 替换版本文案，其他错误和权限提示原样展示', () => {
  const drillWxml = fs.readFileSync(path.join(REPO_ROOT, 'miniprogram/training-assistant/pages/drill/drill.wxml'), 'utf8')
  const intervalCheck = Config.validateRouteMode('interval')
  const unknownCheck = Config.validateRouteMode('pyramid')

  assert.equal(intervalCheck.ok, false)
  assert.match(intervalCheck.message, /v2\.0\.17/, 'internal drill-config contract remains frozen')

  const wxSnap = Object.getOwnPropertyDescriptor(global, 'wx')
  const loadBlocked = mode => {
    const page = { ...drillPageDef, data: structuredClone(drillPageDef.data), setData(p) { Object.assign(this.data, p) } }
    page.onLoad({ mode })
    try { return { ...page.data } } finally { page.onUnload() }
  }
  let interval, unknown
  try {
    global.wx = {}
    interval = loadBlocked('interval')
    unknown = loadBlocked('pyramid')
  } finally {
    if (wxSnap) Object.defineProperty(global, 'wx', wxSnap)
    else delete global.wx
  }
  assert.equal(interval.modeBlockedIsInterval, true)
  assert.equal(unknown.modeBlockedIsInterval, false)
  assert.equal(interval.modeBlockedNote, intervalCheck.message)
  assert.equal(unknown.modeBlockedNote, unknownCheck.message)
  const renderedInterval = evalDrillGuardDesc(drillWxml, interval)
  const renderedUnknown = evalDrillGuardDesc(drillWxml, unknown)
  assert.equal(evalDrillGuardDesc(drillWxml, { ...unknown, modeBlockedNote: '维护中请稍后' }), '维护中请稍后')
  assert.equal(evalDrillGuardDesc(drillWxml, { ...interval, modeBlocked: false, accessNote: '身份待核验' }), '身份待核验')
  assert.equal(renderedInterval, '请从训练助手顶部进入间歇模式。')
  assert.doesNotMatch(renderedInterval, /v2\.0\.|v1\./i)
  assert.equal(renderedUnknown, '当前训练模式暂未开放。')
  assert.doesNotMatch(renderedUnknown, /v2\.0\.|v1\./i)
})
