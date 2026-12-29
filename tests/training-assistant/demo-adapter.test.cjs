const test = require('node:test')
const assert = require('node:assert/strict')
const cloud = require('../../miniprogram/utils/cloud')
const roster = require('../../miniprogram/training-assistant/adapters/club-roster')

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
