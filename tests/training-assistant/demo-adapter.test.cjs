const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const cloud = require('../../miniprogram/utils/cloud')
const roster = require('../../miniprogram/training-assistant/adapters/club-roster')

function installMockStorage(initial = {}, hooks = {}) {
  const prevWx = global.wx
  const store = new Map(Object.entries(initial))
  const toasts = []
  global.wx = {
    getStorageSync(key) {
      if (typeof hooks.onGet === 'function') return hooks.onGet(key, store)
      return store.has(key) ? store.get(key) : ''
    },
    setStorageSync(key, value) {
      if (typeof hooks.onSet === 'function') return hooks.onSet(key, value, store)
      store.set(key, value)
    },
    removeStorageSync(key) {
      if (typeof hooks.onRemove === 'function') return hooks.onRemove(key, store)
      store.delete(key)
    },
    showToast(opts) {
      toasts.push(opts?.title || '')
    },
    navigateTo() {}
  }
  return {
    store,
    toasts,
    restore() {
      if (prevWx === undefined) delete global.wx
      else global.wx = prevWx
    }
  }
}

test('standalone demo adapter works end-to-end with club-roster, PB prediction, and idempotent result archive', async t => {
  t.after(() => {
    cloud.resetBackendAdapter()
    cloud.clearDemoSavedResults()
  })
  cloud.clearDemoSavedResults()

  const auth = await roster.authorize(() => true, cloud)
  assert.equal(auth.status, 'allowed')
  assert.equal(auth.role, 'coach')
  assert.equal(auth.teams.length, 2)

  const page = await roster.readRoster(
    { auth, teamId: auth.teams[0].id, keyword: '' },
    roster.emptyRosterPage(),
    () => true,
    cloud
  )
  assert.ok(page.rows.length >= 6)
  assert.equal(page.hasMore, false)

  const first = page.rows[0]
  const verified = await roster.verifyAthlete(auth, first, () => true, cloud)
  assert.equal(verified.id, first.id)
  assert.equal(verified.teamId, first.teamId)

  const fasterPb = await roster.predictPB(first.id, { stroke: '自由泳', distance: 50, poolType: '25m短池', timeSeconds: 28.5 }, () => true, cloud)
  const slowerPb = await roster.predictPB(first.id, { stroke: '自由泳', distance: 50, poolType: '25m短池', timeSeconds: 31.2 }, () => true, cloud)
  assert.equal(fasterPb, true)
  assert.equal(slowerPb, false)

  const reqId = cloud.createResultRequestId()
  const payload = {
    clientRequestId: reqId,
    swimmerId: first.id,
    stroke: '自由泳',
    distance: 50,
    poolType: '25m短池',
    timeSeconds: 28.5
  }
  const firstSave = await cloud.callSaveResult(payload)
  assert.equal(firstSave.ok, true)
  assert.equal(firstSave.result.ok, true)
  assert.equal(firstSave.result.isPersonalBest, true)
  assert.equal(cloud.listDemoSavedResults().length, 1)

  // Retry with the same clientRequestId must be idempotent.
  const retrySave = await cloud.callSaveResult(payload)
  assert.equal(retrySave.result.result._id, firstSave.result.result._id)
  assert.equal(cloud.listDemoSavedResults().length, 1)
})

test('setBackendAdapter validates required methods and delegates cleanly', async t => {
  t.after(() => cloud.resetBackendAdapter())

  assert.throws(() => cloud.setBackendAdapter({}), /missing method/)

  const calls = []
  cloud.setBackendAdapter({
    async callGetUserContext(opt) { calls.push(['ctx', opt]); return { ok: true, result: { ok: true } } },
    async callListTeams(opt) { calls.push(['teams', opt]); return { ok: true, result: { ok: true, teams: [] } } },
    async callListSwimmers(opt) { calls.push(['swimmers', opt]); return { ok: true, result: { ok: true, swimmers: [] } } },
    async callGetSwimmerDetail(opt) { calls.push(['detail', opt]); return { ok: true, result: { ok: true } } },
    async callSaveResult(opt) { calls.push(['save', opt]); return { ok: true, result: { ok: true } } }
  })

  await cloud.callGetUserContext({ safe: true })
  await cloud.callListTeams({ picker: true })
  assert.equal(calls.length, 2)
  assert.equal(calls[0][0], 'ctx')
  assert.equal(calls[1][0], 'teams')
})

test('enableDemoMode forces local demo adapter even when wx.cloud.callFunction exists', async t => {
  const prevWx = global.wx
  t.after(() => {
    cloud.resetBackendAdapter()
    if (prevWx === undefined) delete global.wx
    else global.wx = prevWx
  })

  let cloudCalls = 0
  global.wx = {
    cloud: {
      callFunction({ success }) {
        cloudCalls++
        success({ result: { ok: false, error: { code: 'SHOULD_NOT_CALL' } } })
      }
    }
  }

  cloud.enableDemoMode(true)
  const res = await cloud.callGetUserContext()
  assert.equal(cloudCalls, 0)
  assert.equal(res.ok, true)
  assert.equal(res.result.ok, true)
})

test('storage write failure returns explicit error without claiming success or desyncing storage', async t => {
  const env = installMockStorage({}, {
    onSet() {
      throw new Error('storage quota exceeded')
    }
  })
  t.after(() => {
    cloud.resetBackendAdapter()
    env.restore()
    cloud.clearDemoSavedResults()
  })

  const res = await cloud.callSaveResult({
    clientRequestId: cloud.createResultRequestId(),
    swimmerId: 'demo_swimmer_01',
    stroke: '自由泳',
    distance: 50,
    poolType: '25m短池',
    timeSeconds: 28.1
  })
  assert.equal(res.ok, true)
  assert.equal(res.result.ok, false)
  assert.equal(res.result.error.code, 'DEMO_STORAGE_WRITE_FAILED')
  assert.equal(cloud.listDemoSavedResults().length, 0)
})

test('unconfirmed storage readback after setStorageSync rejects save cleanly', async t => {
  const env = installMockStorage({}, {
    onSet() {
      // Simulate silent drop: setStorageSync does not throw, but nothing is persisted.
    }
  })
  t.after(() => {
    cloud.resetBackendAdapter()
    env.restore()
    cloud.clearDemoSavedResults()
  })

  const res = await cloud.callSaveResult({
    clientRequestId: cloud.createResultRequestId(),
    swimmerId: 'demo_swimmer_01',
    stroke: '自由泳',
    distance: 50,
    poolType: '25m短池',
    timeSeconds: 28.4
  })
  assert.equal(res.result.ok, false)
  assert.equal(res.result.error.code, 'DEMO_STORAGE_WRITE_UNCONFIRMED')
  assert.equal(cloud.listDemoSavedResults().length, 0)
})

test('corrupted or unreadable storage surfaces explicit error and prevents silent overwrite', async t => {
  const corruptEnv = installMockStorage({ [cloud.DEMO_RESULTS_KEY]: '{not-valid-json' })
  t.after(() => {
    corruptEnv.restore()
    cloud.clearDemoSavedResults()
  })

  const state = cloud.readDemoResultsState()
  assert.equal(state.ok, false)
  assert.equal(state.code, 'DEMO_STORAGE_READ_FAILED')

  const saveRes = await cloud.callSaveResult({
    clientRequestId: cloud.createResultRequestId(),
    swimmerId: 'demo_swimmer_01',
    stroke: '自由泳',
    distance: 50,
    poolType: '25m短池',
    timeSeconds: 29.0
  })
  assert.equal(saveRes.result.ok, false)
  assert.equal(saveRes.result.error.code, 'DEMO_STORAGE_READ_FAILED')
  assert.equal(corruptEnv.store.get(cloud.DEMO_RESULTS_KEY), '{not-valid-json')

  // Clearing corrupted storage recovers cleanly.
  const cleared = cloud.clearDemoSavedResults()
  assert.equal(cleared.ok, true)
  assert.equal(cloud.readDemoResultsState().ok, true)
})

test('non-array storage payload is flagged as DEMO_STORAGE_CORRUPTED', () => {
  const env = installMockStorage({ [cloud.DEMO_RESULTS_KEY]: JSON.stringify({ bad: true }) })
  try {
    const state = cloud.readDemoResultsState()
    assert.equal(state.ok, false)
    assert.equal(state.code, 'DEMO_STORAGE_CORRUPTED')
  } finally {
    env.restore()
    cloud.clearDemoSavedResults()
  }
})

test('clearDemoSavedResults and index page handle storage remove failure honestly', () => {
  const existing = JSON.stringify([{ _id: 'r1', swimmerId: 'demo_swimmer_01', stroke: '自由泳', distance: 50, poolType: '25m短池', timeSeconds: 29.5 }])
  const env = installMockStorage({ [cloud.DEMO_RESULTS_KEY]: existing }, {
    onRemove() {
      throw new Error('removeStorageSync denied')
    }
  })

  const indexPath = require.resolve(path.join(__dirname, '../../miniprogram/pages/index/index.js'))
  const prevPage = global.Page
  let pageDef = null
  try {
    global.Page = def => { pageDef = def }
    delete require.cache[indexPath]
    require(indexPath)

    const page = {
      ...pageDef,
      data: structuredClone(pageDef.data),
      setData(patch) { Object.assign(this.data, patch) }
    }
    page.onShow()
    assert.equal(page.data.savedCount, 1)
    assert.equal(page.data.storageError, '')

    page.onResetDemoData()
    assert.equal(page.data.savedCount, 1)
    assert.match(env.toasts.at(-1), /清空失败/)
  } finally {
    delete require.cache[indexPath]
    if (prevPage === undefined) delete global.Page
    else global.Page = prevPage
    env.restore()
    cloud.clearDemoSavedResults()
  }
})

test('demo archive enforces MAX_DEMO_RESULTS capacity cap cleanly via FIFO trimming', async t => {
  const env = installMockStorage()
  t.after(() => {
    env.restore()
    cloud.clearDemoSavedResults()
  })

  const total = cloud.MAX_DEMO_RESULTS + 5
  for (let i = 0; i < total; i++) {
    const res = await cloud.callSaveResult({
      clientRequestId: `cap-req-${i}`,
      swimmerId: 'demo_swimmer_01',
      stroke: '自由泳',
      distance: 50,
      poolType: '25m短池',
      timeSeconds: 30 + (i % 10) * 0.1
    })
    assert.equal(res.result.ok, true)
  }

  const saved = cloud.listDemoSavedResults()
  assert.equal(saved.length, cloud.MAX_DEMO_RESULTS)
  assert.equal(saved[0].clientRequestId, 'cap-req-5')
  assert.equal(saved.at(-1).clientRequestId, `cap-req-${total - 1}`)
})
