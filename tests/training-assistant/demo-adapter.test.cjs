const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const cloud = require('../../miniprogram/utils/cloud')
const roster = require('../../miniprogram/training-assistant/adapters/club-roster')
const Session = require('../../miniprogram/training-assistant/core/test-session')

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

function buildRealSessionSubmission(athlete, elapsedMs = 28100) {
  const wall = 1767000000000
  const session = Session.createSession(
    'r4-' + cloud.createResultRequestId(),
    { account: 'demo_coach_001', scope: 'demo_club_001' },
    {
      ...Session.DEFAULT_CONFIG,
      poolLength: 25,
      distanceMeters: 50,
      stroke: '自由泳',
      startMode: 'manual'
    }
  )
  assert.equal(Session.start(session, { time: 1000, wall, mode: 'monotonic' }), true)
  const rec = Session.arrive(session, { time: 1000 + elapsedMs, wall: wall + elapsedMs, mode: 'monotonic' }, Session.SOURCE.SCREEN)
  assert.ok(rec, 'arrival record must be created')
  assert.equal(Session.finish(session, { time: 1000 + elapsedMs + 1000, wall: wall + elapsedMs + 1000, mode: 'monotonic' }), true)
  assert.ok(Session.bind(session, rec.recordId, athlete, wall + elapsedMs + 1200), 'athlete must bind cleanly')
  assert.ok(Session.markPending(session, rec, wall + elapsedMs + 1500), 'submission must be built and marked pending')
  return { session, record: rec, submission: rec.submission }
}

test('real test-session -> club-roster -> demo adapter end-to-end flow preserves requestId idempotency and original PB', async t => {
  const env = installMockStorage()
  t.after(() => {
    cloud.resetBackendAdapter()
    env.restore()
    cloud.clearDemoSavedResults()
  })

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

  const fasterPb = await roster.predictPB(first.id, { stroke: '自由泳', distance: 50, poolType: '25m短池', timeSeconds: 28.1 }, () => true, cloud)
  const slowerPb = await roster.predictPB(first.id, { stroke: '自由泳', distance: 50, poolType: '25m短池', timeSeconds: 31.2 }, () => true, cloud)
  assert.equal(fasterPb, true)
  assert.equal(slowerPb, false)

  // Real submission produced by core/test-session.js carries `requestId` (not `clientRequestId`).
  const { submission } = buildRealSessionSubmission(verified, 28100)
  assert.ok(typeof submission.requestId === 'string' && submission.requestId.length > 0)
  assert.equal(submission.clientRequestId, undefined)

  const firstSave = await cloud.callSaveResult(submission)
  assert.equal(firstSave.ok, true)
  assert.equal(firstSave.result.ok, true)
  assert.equal(firstSave.result.isPersonalBest, true)
  assert.equal(cloud.listDemoSavedResults().length, 1)

  // Retrying the exact same real submission must return original _id & PB without creating a duplicate.
  const retrySave = await cloud.callSaveResult(submission)
  assert.equal(retrySave.ok, true)
  assert.equal(retrySave.result.ok, true)
  assert.equal(retrySave.result.result._id, firstSave.result.result._id)
  assert.equal(retrySave.result.isPersonalBest, true)
  assert.equal(cloud.listDemoSavedResults().length, 1)

  // Reusing the same requestId with a different time or swimmer must be rejected explicitly.
  const tamperedTime = await cloud.callSaveResult({ ...submission, timeSeconds: 27.5 })
  assert.equal(tamperedTime.result.ok, false)
  assert.equal(tamperedTime.result.error.code, 'IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_PAYLOAD')

  const tamperedSwimmer = await cloud.callSaveResult({ ...submission, swimmerId: page.rows[1].id })
  assert.equal(tamperedSwimmer.result.ok, false)
  assert.equal(tamperedSwimmer.result.error.code, 'IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_PAYLOAD')
  assert.equal(cloud.listDemoSavedResults().length, 1)
})

test('write succeeds on disk then readback throws -> retry with real requestId recovers original record without duplication', async t => {
  let failNextRead = false
  const env = installMockStorage({}, {
    onGet(key, store) {
      if (failNextRead) {
        failNextRead = false
        throw new Error('transient readback error')
      }
      return store.has(key) ? store.get(key) : ''
    },
    onSet(key, value, store) {
      // Persist succeeds, then simulate readback failure right after write.
      store.set(key, value)
      failNextRead = true
    }
  })
  t.after(() => {
    cloud.resetBackendAdapter()
    env.restore()
    cloud.clearDemoSavedResults()
  })

  const { submission } = buildRealSessionSubmission({ id: 'demo_swimmer_01', teamId: 'demo_team_a', name: '示例泳者 01' }, 28100)

  const firstAttempt = await cloud.callSaveResult(submission)
  assert.equal(firstAttempt.ok, true)
  assert.equal(firstAttempt.result.ok, false)
  assert.equal(firstAttempt.result.error.code, 'RESULT_SAVE_RETRYABLE')
  assert.equal(firstAttempt.result.error.outcome, 'unconfirmed')

  // Storage actually already holds the persisted record.
  const storedBeforeRetry = cloud.listDemoSavedResults()
  assert.equal(storedBeforeRetry.length, 1)
  const persistedId = storedBeforeRetry[0]._id

  // Retry with the exact same submission must recognize the persisted requestId and return the original record.
  const retryAttempt = await cloud.callSaveResult(submission)
  assert.equal(retryAttempt.ok, true)
  assert.equal(retryAttempt.result.ok, true)
  assert.equal(retryAttempt.result.result._id, persistedId)
  assert.equal(retryAttempt.result.isPersonalBest, true)
  assert.equal(cloud.listDemoSavedResults().length, 1)
})

test('legacy clientRequestId payloads remain compatible and reject mismatched reuse', async t => {
  const env = installMockStorage()
  t.after(() => {
    cloud.resetBackendAdapter()
    env.restore()
    cloud.clearDemoSavedResults()
  })

  const legacyPayload = {
    clientRequestId: cloud.createResultRequestId(),
    swimmerId: 'demo_swimmer_01',
    stroke: '自由泳',
    distance: 50,
    poolType: '25m短池',
    timeSeconds: 28.5
  }
  const first = await cloud.callSaveResult(legacyPayload)
  assert.equal(first.result.ok, true)
  assert.equal(first.result.isPersonalBest, true)

  const retry = await cloud.callSaveResult(legacyPayload)
  assert.equal(retry.result.ok, true)
  assert.equal(retry.result.result._id, first.result.result._id)
  assert.equal(retry.result.isPersonalBest, true)
  assert.equal(cloud.listDemoSavedResults().length, 1)

  const conflict = await cloud.callSaveResult({ ...legacyPayload, timeSeconds: 27.9 })
  assert.equal(conflict.result.ok, false)
  assert.equal(conflict.result.error.code, 'IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_PAYLOAD')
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

test('storage write failure returns explicit failed outcome without claiming success or desyncing storage', async t => {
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
    requestId: cloud.createResultRequestId(),
    swimmerId: 'demo_swimmer_01',
    stroke: '自由泳',
    distance: 50,
    poolType: '25m短池',
    timeSeconds: 28.1
  })
  assert.equal(res.ok, true)
  assert.equal(res.result.ok, false)
  assert.equal(res.result.error.code, 'DEMO_STORAGE_WRITE_FAILED')
  assert.equal(res.result.error.outcome, 'failed')
  assert.equal(cloud.listDemoSavedResults().length, 0)
})

test('silent storage drop after setStorageSync returns retryable unconfirmed outcome', async t => {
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
    requestId: cloud.createResultRequestId(),
    swimmerId: 'demo_swimmer_01',
    stroke: '自由泳',
    distance: 50,
    poolType: '25m短池',
    timeSeconds: 28.4
  })
  assert.equal(res.result.ok, false)
  assert.equal(res.result.error.code, 'RESULT_SAVE_RETRYABLE')
  assert.equal(res.result.error.outcome, 'unconfirmed')
  assert.equal(cloud.listDemoSavedResults().length, 0)
})

test('corrupted array elements (e.g. [null], missing fields, negative time) are detected and pause PB prediction', async t => {
  const corruptedPayloads = [
    '[null]',
    '[{}]',
    JSON.stringify([{ _id: 'r1', requestId: 'req-1', swimmerId: 'demo_swimmer_01', stroke: '自由泳', distance: 50, poolType: '25m短池', timeSeconds: -5 }]),
    JSON.stringify([{ _id: 'r1', swimmerId: 'demo_swimmer_01', stroke: '自由泳', distance: 50, poolType: '25m短池', timeSeconds: 29.0 }]),
    JSON.stringify({ bad: true })
  ]

  for (const raw of corruptedPayloads) {
    const env = installMockStorage({ [cloud.DEMO_RESULTS_KEY]: raw })
    try {
      const state = cloud.readDemoResultsState()
      assert.equal(state.ok, false, `expected corruption for payload ${raw}`)
      assert.equal(state.code, 'DEMO_STORAGE_CORRUPTED')

      // PB prediction must pause (return null) rather than guess from partial seed data.
      const pb = await roster.predictPB('demo_swimmer_01', { stroke: '自由泳', distance: 50, poolType: '25m短池', timeSeconds: 28.0 }, () => true, cloud)
      assert.equal(pb, null)

      // Save must refuse to overwrite corrupted storage silently.
      const saveRes = await cloud.callSaveResult({
        requestId: cloud.createResultRequestId(),
        swimmerId: 'demo_swimmer_01',
        stroke: '自由泳',
        distance: 50,
        poolType: '25m短池',
        timeSeconds: 29.0
      })
      assert.equal(saveRes.result.ok, false)
      assert.equal(saveRes.result.error.code, 'DEMO_STORAGE_CORRUPTED')
      assert.equal(env.store.get(cloud.DEMO_RESULTS_KEY), raw)
    } finally {
      env.restore()
      cloud.clearDemoSavedResults()
    }
  }
})

test('invalid JSON storage surfaces DEMO_STORAGE_READ_FAILED and recovers after clear', async t => {
  const corruptEnv = installMockStorage({ [cloud.DEMO_RESULTS_KEY]: '{not-valid-json' })
  t.after(() => {
    corruptEnv.restore()
    cloud.clearDemoSavedResults()
  })

  const state = cloud.readDemoResultsState()
  assert.equal(state.ok, false)
  assert.equal(state.code, 'DEMO_STORAGE_READ_FAILED')

  const cleared = cloud.clearDemoSavedResults()
  assert.equal(cleared.ok, true)
  assert.equal(cloud.readDemoResultsState().ok, true)
})

test('invalid score payloads (including boolean coercion like true) are rejected with TIME_SECONDS_INVALID', async t => {
  const env = installMockStorage()
  t.after(() => {
    env.restore()
    cloud.clearDemoSavedResults()
  })

  for (const badPayload of [
    { requestId: cloud.createResultRequestId(), swimmerId: 'demo_swimmer_01', stroke: '自由泳', distance: 50, poolType: '25m短池', timeSeconds: 0 },
    { requestId: cloud.createResultRequestId(), swimmerId: 'demo_swimmer_01', stroke: '自由泳', distance: 50, poolType: '25m短池', timeSeconds: true },
    { requestId: cloud.createResultRequestId(), swimmerId: 'demo_swimmer_01', stroke: '自由泳', distance: true, poolType: '25m短池', timeSeconds: 28.5 },
    { requestId: cloud.createResultRequestId(), swimmerId: 'demo_swimmer_01', stroke: '未知泳姿', distance: 50, poolType: '25m短池', timeSeconds: 28.5 }
  ]) {
    const res = await cloud.callSaveResult(badPayload)
    assert.equal(res.result.ok, false)
    assert.equal(res.result.error.code, 'TIME_SECONDS_INVALID')
  }
  assert.equal(cloud.listDemoSavedResults().length, 0)
})

test('boolean timeSeconds stored in cache is rejected as DEMO_STORAGE_CORRUPTED and pauses PB prediction', async () => {
  const raw = JSON.stringify([{
    _id: 'r-bool',
    requestId: 'req-bool-1',
    swimmerId: 'demo_swimmer_01',
    stroke: '自由泳',
    distance: 50,
    poolType: '25m短池',
    timeSeconds: true,
    isPersonalBest: true,
    savedAt: 1767000000000
  }])
  const env = installMockStorage({ [cloud.DEMO_RESULTS_KEY]: raw })
  try {
    const state = cloud.readDemoResultsState()
    assert.equal(state.ok, false)
    assert.equal(state.code, 'DEMO_STORAGE_CORRUPTED')

    const pb = await roster.predictPB('demo_swimmer_01', { stroke: '自由泳', distance: 50, poolType: '25m短池', timeSeconds: 28.1 }, () => true, cloud)
    assert.equal(pb, null)
  } finally {
    env.restore()
    cloud.clearDemoSavedResults()
  }
})

test('partial wx storage API (getStorageSync without setStorageSync) degrades consistently to memory store', async t => {
  const prevWx = global.wx
  global.wx = {
    getStorageSync() { return '' }
  }
  t.after(() => {
    if (prevWx === undefined) delete global.wx
    else global.wx = prevWx
    cloud.clearDemoSavedResults()
  })
  cloud.clearDemoSavedResults()

  const saveRes = await cloud.callSaveResult({
    requestId: cloud.createResultRequestId(),
    swimmerId: 'demo_swimmer_01',
    stroke: '自由泳',
    distance: 50,
    poolType: '25m短池',
    timeSeconds: 28.6
  })
  assert.equal(saveRes.result.ok, true)
  const state = cloud.readDemoResultsState()
  assert.equal(state.ok, true)
  assert.equal(state.source, 'memory')
  assert.equal(state.rows.length, 1)
})

test('clearDemoSavedResults and index page handle storage remove failure honestly', () => {
  const existing = JSON.stringify([{
    _id: 'r1',
    requestId: 'req-existing-1',
    swimmerId: 'demo_swimmer_01',
    stroke: '自由泳',
    distance: 50,
    poolType: '25m短池',
    timeSeconds: 29.5,
    isPersonalBest: true,
    savedAt: 1767000000000
  }])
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

test('demo archive enforces MAX_DEMO_RESULTS FIFO cap with zero ID collisions even at frozen timestamp', async t => {
  const env = installMockStorage()
  const origNow = Date.now
  Date.now = () => 1767000000000
  t.after(() => {
    Date.now = origNow
    env.restore()
    cloud.clearDemoSavedResults()
  })

  const total = cloud.MAX_DEMO_RESULTS + 25
  for (let i = 0; i < total; i++) {
    const res = await cloud.callSaveResult({
      requestId: `cap-req-${i}`,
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
  assert.equal(saved[0].requestId, 'cap-req-25')
  assert.equal(saved.at(-1).requestId, `cap-req-${total - 1}`)
  const uniqueIds = new Set(saved.map(item => item._id))
  assert.equal(uniqueIds.size, cloud.MAX_DEMO_RESULTS, 'all retained record IDs must be strictly unique')
})
