const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const Engine = require('./frozen-engine.cjs')
const { createClock } = require('../core/clock')
const { openStore } = require('../storage/session-store')
const { authorize, permits, readRoster } = require('../adapters/club-roster')
const { createCues } = require('../audio/cues')
const { projectRun, projectResults, scoreText } = require('./frozen-projection.cjs')

const owner = { account: 'test-account', scope: 'test-scope' }
const sample = (time, mode = 'monotonic') => ({ time, wall: 1000000 + time, mode, fault: '' })

function fixture(options = {}, { owner: sessionOwner = owner, id = 'test-session', byLane = false } = {}) {
  const validated = Engine.validateConfig({
    lanes: [{ count: 1, capacity: 1 }], rounds: 3, distance: 50, period: 10000, stagger: 0,
    safety: 0, mode: 'pace', release: 'auto', sound: true, ...options
  })
  assert.ok(validated.config, validated.error)
  return Engine.createSession(id, sessionOwner, validated.config, {}, sample(0), byLane)
}

function cmd(session, time, type, options = {}) {
  return Engine.apply(session, { type, ...options }, sample(time))
}

function launch(session, time, options = {}) {
  options = { kind: 'makeup', ...options }
  const offer = Engine.launchOffer(session.state, time, options)
  assert.ok(offer, 'expected launch offer')
  return cmd(session, time, 'LAUNCH', { ...options, kind: offer.kind, key: offer.key }).launch
}

function finish(session, time, id, capture = time, canContinue = true) {
  return cmd(session, time, 'FINISH', { attemptId: id, sample: sample(capture), canContinue }).finish
}

function slot(session, id = '1-1') {
  return session.state.slots.find(item => item.id === id)
}

function dueOf(session, id) {
  const due = Engine.nominalDue(session.state, slot(session, id))
  return due === null ? null : due + session.state.planOffset
}

function mockStorage(values = new Map()) {
  return {
    values, operations: [], fail: () => false,
    getStorageInfoSync() { return { keys: [...values.keys()] } },
    getStorageSync(key) {
      this.operations.push(['read', key])
      return values.get(key) || ''
    },
    setStorageSync(key, value) {
      if (this.fail(key)) throw { errMsg: 'storage quota exceeded' }
      this.operations.push(['write', key])
      values.set(key, value)
    },
    removeStorageSync(key) { this.operations.push(['remove', key]); values.delete(key) }
  }
}

test('config validates lane counts and positive integer periods at millisecond resolution', () => {
  assert.equal(fixture({ period: '1', safety: '1234' }).state.config.period, 1)
  const draft = fixture().state.config
  for (const period of ['', '0', '-5', '12.5', 'NaN']) assert.ok(Engine.validateConfig({ ...draft, period }).error)
  assert.ok(Engine.validateConfig({ ...draft, lanes: [{ count: 11, capacity: 1 }] }).error)
  assert.ok(Engine.validateConfig({ ...draft, lanes: [{ count: 1, capacity: 5 }] }).error)
})

test('simultaneous release shares an actual clock and event across lanes, respecting each cap', () => {
  const session = fixture({ lanes: [{ count: 4, capacity: 2 }, { count: 3, capacity: 3 }] })
  assert.equal(cmd(session, 1999, 'WAKE').changed, false)
  const event = cmd(session, 2005, 'WAKE').launch
  assert.equal(event.attempts.length, 5)
  assert.ok(event.attempts.every(attempt => attempt.eventId === event.id && attempt.startedAt === 2005))
  assert.equal(new Set(event.attempts.map(attempt => attempt.id)).size, 5)
  assert.deepEqual(Engine.laneCounts(session.state), [2, 3])
  assert.equal(slot(session, '1-3').hold, 'capacity')
})

test('staggered batches release same positions across lanes on one queue', () => {
  const session = fixture({ stagger: 400, lanes: [{ count: 3, capacity: 3 }, { count: 2, capacity: 2 }] })
  assert.deepEqual(cmd(session, 2000, 'WAKE').launch.attempts.map(row => row.slotId), ['1-1', '2-1'])
  assert.equal(cmd(session, 2399, 'WAKE').changed, false)
  assert.deepEqual(cmd(session, 2400, 'WAKE').launch.attempts.map(row => row.slotId), ['1-2', '2-2'])
  assert.deepEqual(cmd(session, 2800, 'WAKE').launch.attempts.map(row => row.slotId), ['1-3'])
})

test('a delayed automatic wake releases at most the most recent due batch', () => {
  const session = fixture({ stagger: 100, lanes: [{ count: 4, capacity: 4 }] })
  cmd(session, 2000, 'WAKE')
  const event = cmd(session, 2350, 'WAKE').launch
  assert.deepEqual(event.attempts.map(row => row.slotId), ['1-4'])
  assert.equal(cmd(session, 2351, 'WAKE').changed, false)
  assert.deepEqual(session.state.slots.map(row => row.hold), ['', 'missed', 'missed', ''])
})

test('the first actual start establishes the lane anchor and later lateness preserves it', () => {
  const session = fixture({ stagger: 1000, lanes: [{ count: 2, capacity: 2 }] })
  const first = cmd(session, 2150, 'WAKE').launch.attempts[0]
  assert.equal(first.planned, 2150)
  assert.equal(session.state.lanes[0].anchor, 2150)
  assert.equal(dueOf(session), 12150)
  assert.equal(dueOf(session, '1-2'), 3150)
  const second = cmd(session, 3380, 'WAKE').launch.attempts[0]
  assert.equal(second.startedAt, 3380)
  assert.equal(second.planned, 3150)
  assert.equal(dueOf(session, '1-2'), 13150)
  assert.equal(session.state.lanes[0].anchor, first.startedAt)
})

test('pause freezes pending plan time while a swimmer keeps timing and can finish', () => {
  const session = fixture({ stagger: 1000, lanes: [{ count: 2, capacity: 2 }] })
  const launch1 = cmd(session, 2000, 'WAKE').launch
  cmd(session, 2500, 'PAUSE')
  assert.equal(Engine.nextPlans(session.state, 14000).all.remaining, 500)
  assert.equal(cmd(session, 14000, 'WAKE').changed, false)
  assert.equal(Engine.slotStatus(session.state, slot(session), 14000), 'OVERDUE')
  assert.equal(finish(session, 14000, launch1.attempts[0].id).elapsedMs, 12000)
  cmd(session, 14500, 'RESUME')
  assert.equal(dueOf(session, '1-2'), 15000)
  assert.equal(cmd(session, 15000, 'WAKE').launch.attempts[0].slotId, '1-2')
})

test('recall aborts without a score and re-swimming gets a new ID for the same round', () => {
  const session = fixture()
  const first = cmd(session, 2000, 'WAKE').launch.attempts[0]
  cmd(session, 4000, 'RECALL')
  assert.equal(session.records[0].status, 'ABORTED')
  assert.equal(session.records[0].elapsedMs, undefined)
  assert.equal(finish(session, 4300, first.id), undefined)
  cmd(session, 5000, 'RESUME')
  assert.equal(cmd(session, 5000, 'WAKE').changed, false)
  const retry = launch(session, 5000, { target: '1-1' }).attempts[0]
  assert.equal(retry.round, first.round)
  assert.notEqual(retry.id, first.id)
})

test('a previous swim holds only its own due round while another swimmer progresses', () => {
  const session = fixture({ stagger: 400, period: 1000, lanes: [{ count: 2, capacity: 2 }] })
  const first = cmd(session, 2000, 'WAKE').launch.attempts[0]
  const second = cmd(session, 2400, 'WAKE').launch.attempts[0]
  finish(session, 2600, second.id)
  cmd(session, 3000, 'WAKE')
  assert.equal(slot(session).hold, 'previous')
  assert.equal(cmd(session, 3400, 'WAKE').launch.attempts[0].slotId, '1-2')
  assert.equal(finish(session, 3500, first.id).elapsedMs, 1500)
  assert.equal(slot(session).active.round, 2)
  assert.equal(slot(session, '1-2').active.startedAt, 3400)
})

test('makeup respects both the previous release and the upcoming scheduled release', () => {
  const session = fixture({ stagger: 1000, safety: 650, lanes: [{ count: 3, capacity: 3 }] })
  cmd(session, 2000, 'WAKE')
  cmd(session, 3400, 'WAKE')
  assert.equal(slot(session, '1-2').hold, 'missed')
  const options = { target: '1-2', kind: 'makeup' }
  assert.equal(Engine.launchOffer(session.state, 3400, options), null)
  cmd(session, 4000, 'WAKE')
  assert.equal(Engine.launchOffer(session.state, 4649, options), null)
  const makeup = launch(session, 4650, options).attempts[0]
  assert.equal(makeup.planned, 3000)
  assert.equal(makeup.startedAt, 4650)
  assert.equal(dueOf(session), 12000)
  assert.equal(dueOf(session, '1-2'), 13000)
  assert.equal(dueOf(session, '1-3'), 14000)
})

test('manual plan and makeup require an explicit current offer', () => {
  const session = fixture({ release: 'manual', lanes: [{ count: 2, capacity: 1 }] })
  assert.equal(cmd(session, 2000, 'WAKE').launch, undefined)
  const old = Engine.launchOffer(session.state, 2000)
  const first = launch(session, 2001, { kind: 'plan' }).attempts[0]
  finish(session, 4500, first.id)
  assert.equal(cmd(session, 4500, 'LAUNCH', old).changed, false)
  const makeup = launch(session, 4500)
  assert.equal(makeup.kind, 'makeup')
  assert.equal(makeup.attempts[0].startedAt, 4500)
  assert.equal(makeup.attempts[0].planned, 2001)
})

test('skip records one round without timing it or moving another swimmer', () => {
  const session = fixture({ stagger: 400, lanes: [{ count: 2, capacity: 2 }] })
  assert.equal(cmd(session, 500, 'SKIP', { slotId: '1-1', round: 1 }).changed, true)
  assert.equal(cmd(session, 550, 'SKIP', { slotId: '1-1', round: 1 }).changed, false)
  assert.equal(session.records[0].status, 'SKIPPED')
  assert.equal(dueOf(session), null)
  assert.equal(cmd(session, 2000, 'WAKE').launch, undefined)
  assert.equal(dueOf(session), 12000)
  assert.equal(dueOf(session, '1-2'), 2400)
})

test('skip while an earlier swim is active or paused survives recall and re-swim', () => {
  const session = fixture({ rounds: 4 })
  const original = cmd(session, 2000, 'WAKE').launch.attempts[0]
  cmd(session, 3000, 'PAUSE')
  assert.equal(cmd(session, 4000, 'SKIP', { slotId: '1-1', round: 2 }).changed, true)
  assert.equal(slot(session).active.id, original.id)
  cmd(session, 4500, 'RECALL')
  cmd(session, 5500, 'RESUME')
  const retry = launch(session, 5500).attempts[0]
  assert.equal(retry.round, 1)
  assert.equal(slot(session).round, 3)
  assert.equal(dueOf(session), 24500)
  assert.deepEqual(session.records.map(record => record.status), ['SKIPPED', 'ABORTED'])
})

test('the core rejects a club swimmer assigned to more than one slot', () => {
  const session = fixture({ lanes: [{ count: 1, capacity: 1 }, { count: 1, capacity: 1 }] })
  const swimmer = { id: 'test', name: '同一人', teamId: 'team-1' }
  assert.throws(() => Engine.createSession('other', owner, session.state.config, {
    '1-1': swimmer, '2-1': swimmer
  }, sample(0)), /同一运动员/)
})

test('last round stays active over deadline and stores raw milliseconds', () => {
  const session = fixture({ rounds: 1 })
  const first = cmd(session, 2000, 'WAKE').launch.attempts[0]
  cmd(session, 30500, 'WAKE')
  assert.equal(Engine.slotStatus(session.state, slot(session), 30500), 'OVERDUE')
  assert.equal(session.records.length, 0)
  const score = finish(session, 30500, first.id, 30415)
  assert.equal(score.elapsedMs, 28415)
  assert.equal(score.finishedWall, sample(30415).wall)
  assert.equal(scoreText(score.elapsedMs), '28.42 s')
})

test('stable finish candidate prefers overdue and rejects a stale attempt instead of advancing', () => {
  const session = fixture({ stagger: 400, period: 1000, lanes: [{ count: 2, capacity: 2 }] })
  cmd(session, 2000, 'WAKE')
  cmd(session, 2400, 'WAKE')
  const first = Engine.finishTarget(session.state)
  assert.equal(first.id, '1-1')
  const id = first.active.id
  assert.ok(finish(session, 3100, id))
  assert.equal(finish(session, 3110, id), undefined)
  assert.equal(Engine.finishTarget(session.state).id, '1-2')
  assert.ok(finish(session, 3140, slot(session, '1-2').active.id))
  assert.equal(Engine.history(session.records).scores.length, 2)
})

test('correction reopens the original attempt and retains the original sample', () => {
  const session = fixture()
  const first = cmd(session, 2000, 'WAKE').launch.attempts[0]
  const score = finish(session, 5000, first.id)
  assert.equal(cmd(session, 5100, 'CORRECT', { attemptId: first.id, revision: score.revision }).correction, 'UNDONE')
  assert.equal(slot(session).active.startedAt, 2000)
  assert.equal(session.records[0].elapsedMs, 3000)
  assert.equal(session.records[1].amendsRevision, score.revision)
  assert.equal(finish(session, 6000, first.id).elapsedMs, 4000)
  assert.equal(Engine.history(session.records).scores.length, 1)
})

test('correction after lane capacity was reused voids the score without changing other attempts', () => {
  const session = fixture({ lanes: [{ count: 2, capacity: 1 }] })
  const first = cmd(session, 2000, 'WAKE').launch.attempts[0]
  const score = finish(session, 4000, first.id)
  const other = launch(session, 5000).attempts[0]
  assert.equal(cmd(session, 5200, 'CORRECT', { attemptId: score.id, revision: score.revision }).correction, 'VOID')
  assert.equal(slot(session, '1-2').active.id, other.id)
  assert.equal(session.records[1].elapsedMs, 2000)
})

test('ending a group retains finished scores and records uncompleted swims as aborted', () => {
  const session = fixture({ lanes: [{ count: 2, capacity: 2 }] })
  const [first, second] = cmd(session, 2000, 'WAKE').launch.attempts
  finish(session, 4200, first.id)
  cmd(session, 4450, 'END')
  assert.equal(session.state.phase, 'ENDED')
  assert.deepEqual(session.records.map(record => record.status), ['FINISHED', 'ABORTED'])
  assert.equal(finish(session, 4500, second.id), undefined)
})

test('correcting the latest score after ending only voids it and confirms the new archive revision', () => {
  const storage = mockStorage()
  const writer = openStore(storage, owner)
  const session = fixture()
  writer.begin(session)
  const attempt = cmd(session, 2000, 'WAKE').launch.attempts[0]
  const score = finish(session, 3300, attempt.id)
  cmd(session, 3500, 'END')
  assert.ok(writer.save(session).ok)
  assert.ok(writer.archive(session).ok)
  assert.equal(cmd(session, 4000, 'CORRECT', { attemptId: score.id, revision: score.revision }).correction, 'VOID')
  assert.equal(session.state.phase, 'ENDED')
  assert.equal(session.state.endedAt, 3500)
  assert.equal(slot(session).active, null)
  assert.equal(writer.isArchived(session), false)
  assert.ok(writer.save(session).ok)
  assert.ok(writer.archive(session).ok)
  assert.equal(session.records[0].elapsedMs, 1300)
  assert.equal(Engine.history(openStore(mockStorage(storage.values), owner).session.records).scores.length, 0)
})

test('an interruption freezes scheduling through a long background stay and requires explicit resume', () => {
  const session = fixture({ stagger: 500, lanes: [{ count: 2, capacity: 2 }] })
  const first = cmd(session, 2000, 'WAKE').launch.attempts[0]
  cmd(session, 2300, 'INTERRUPT')
  assert.equal(cmd(session, 60000, 'WAKE').changed, false)
  assert.equal(finish(session, 60200, first.id).elapsedMs, 58200)
  cmd(session, 60500, 'RESUME')
  assert.equal(dueOf(session, '1-2'), 60700)
  assert.equal(cmd(session, 60500, 'WAKE').changed, false)
})

test('clock detects rollback, unverified wall-only gaps and monotonic discontinuity', () => {
  let wall = 10000
  let mono = 50
  const clock = createClock({ wallNow: () => wall, monotonicNow: () => mono })
  wall += 3000
  mono += 3000
  assert.equal(clock.sample({ background: true }).time, 3000)
  wall--
  mono++
  assert.equal(clock.sample().fault, 'wall-backward')
  const stalled = createClock({ wallNow: () => wall, monotonicNow: () => mono })
  wall += 4000
  assert.equal(stalled.sample({ background: true }).fault, 'clock-gap')
  const repeated = createClock({ wallNow: () => wall, monotonicNow: () => mono })
  for (let i = 0; i < 5; i++) {
    wall += 200
    assert.equal(repeated.sample().fault, '')
  }
  wall += 200
  assert.equal(repeated.sample().fault, 'clock-gap')
  const wallClock = createClock({ wallNow: () => wall, monotonicNow: null })
  wall += 100
  assert.equal(wallClock.sample().time, 100)
  wall += 5000
  assert.equal(wallClock.sample().fault, 'unverified-wall-gap')
  const shortBackground = createClock({ wallNow: () => wall, monotonicNow: null })
  wall += 20
  assert.equal(shortBackground.sample({ background: true }).fault, 'unverified-wall-gap')
})

test('clock loss marks only active attempts for review and keeps completed records', () => {
  const session = fixture({ lanes: [{ count: 2, capacity: 2 }] })
  const [first, second] = cmd(session, 2000, 'WAKE').launch.attempts
  finish(session, 3000, first.id)
  Engine.apply(session, { type: 'REVIEW_CLOCK' }, { ...sample(3500), fault: 'wall-backward' })
  assert.equal(session.state.phase, 'INTERRUPTED')
  assert.equal(session.records[1].id, second.id)
  assert.equal(session.records[1].status, 'NEEDS_REVIEW')
  assert.equal(Engine.history(session.records).scores[0].id, first.id)
})

test('save failure retains the sample and a cold reader can load the last confirmed snapshot', () => {
  const storage = mockStorage()
  const writer = openStore(storage, owner)
  const session = fixture()
  assert.ok(writer.begin(session).ok)
  const event = cmd(session, 2000, 'WAKE').launch
  assert.ok(writer.save(session).ok)
  const captured = finish(session, 3000, event.attempts[0].id)
  storage.fail = () => true
  assert.deepEqual(writer.save(session), { ok: false, error: 'capacity' })
  const cold = openStore(mockStorage(new Map(storage.values)), owner)
  assert.equal(cold.session.state.slots[0].active.id, event.attempts[0].id)
  assert.equal(cold.session.records.length, 0)
  writer.close()
  const retry = openStore(storage, owner)
  assert.equal(retry.session.records[0], captured)
  storage.fail = () => false
  assert.ok(retry.save(retry.session).ok)
  assert.equal(openStore(mockStorage(new Map(storage.values)), owner).session.records[0].id, captured.id)
})

test('a writer resumes from a restored snapshot and retains both durable snapshots', () => {
  const storage = mockStorage()
  const first = openStore(storage, owner)
  first.begin(fixture())
  assert.throws(() => openStore(storage, owner), /另一个页面/)
  first.close()
  const writer = openStore(storage, owner)
  const session = writer.session
  cmd(session, 2000, 'WAKE')
  assert.ok(writer.save(session).ok)
  const latest = [...storage.values.keys()].find(key => key.endsWith(':b'))
  const valid = JSON.parse(storage.values.get(latest))
  assert.equal(valid.state.revision, 2)
  storage.values.set(latest, '{')
  const fallback = openStore(mockStorage(storage.values), owner)
  assert.equal(fallback.session.state.revision, 1)
  assert.equal(fallback.recoveredOlder, true)
})

test('a failed readback leaves the confirmed slot recoverable and a retry preserves the original milliseconds', () => {
  const storage = mockStorage()
  const writer = openStore(storage, owner)
  const session = fixture()
  assert.ok(writer.begin(session).ok)
  const attempt = cmd(session, 2000, 'WAKE').launch.attempts[0]
  finish(session, 4321, attempt.id)
  const set = storage.setStorageSync
  storage.setStorageSync = function (key, value) { set.call(this, key, value.slice(0, -1)) }
  assert.deepEqual(writer.save(session), { ok: false, error: 'write' })
  const fallback = openStore(mockStorage(new Map(storage.values)), owner)
  assert.equal(fallback.session.state.revision, 1)
  assert.equal(fallback.recoveredOlder, true)
  storage.setStorageSync = set
  assert.ok(writer.save(session).ok)
  const restored = openStore(mockStorage(new Map(storage.values)), owner)
  assert.equal(restored.session.records[0].elapsedMs, 2321)
})

test('archival requires a confirmed snapshot, keeps score blocks and protects recovery keys from cleanup', () => {
  const storage = mockStorage()
  const writer = openStore(storage, owner)
  const session = fixture({ rounds: 27, period: 1000 })
  writer.begin(session)
  for (let i = 0; i < 26; i++) {
    const now = 2000 + 1000 * i
    const event = cmd(session, now, 'WAKE').launch
    finish(session, now + 500, event.attempts[0].id)
  }
  cmd(session, 27700, 'END')
  assert.equal(writer.archive(session).ok, false)
  assert.ok(writer.save(session).ok)
  assert.ok(writer.archive(session).ok)
  assert.equal(writer.listArchives().length, 0)
  const next = fixture()
  next.state.id = 'next-session'
  assert.ok(writer.begin(next).ok)
  assert.equal(writer.removeArchive(session.state.id), false)
  cmd(next, 2000, 'WAKE')
  assert.ok(writer.save(next).ok)
  assert.equal(writer.listArchives()[0].id, session.state.id)
  assert.equal(writer.removeArchive(session.state.id), true)
  assert.ok(openStore(mockStorage(storage.values), owner).session.state.slots[0].active)
})

test('missing score block falls back to the other durable snapshot', () => {
  const storage = mockStorage()
  const writer = openStore(storage, owner)
  const session = fixture({ rounds: 25, period: 1000 })
  writer.begin(session)
  for (let i = 0; i < 24; i++) {
    const now = 2000 + i * 1000
    const started = cmd(session, now, 'WAKE').launch
    finish(session, now + 500, started.attempts[0].id)
    writer.save(session)
  }
  const backup = openStore(mockStorage(new Map(storage.values)), owner)
  assert.equal(backup.session.records.length, 24)
  storage.values.delete([...storage.values.keys()].find(key => key.includes(':records:')))
  const cold = openStore(mockStorage(storage.values), owner)
  assert.equal(cold.session.records.length, 23)
  assert.ok(cold.recoveredOlder)
})

const cloudResult = value => ({ ok: true, result: { ok: true, ...value } })

function identityPayload(sessionOwner = owner, role = 'coach', teamIds = ['team-1']) {
  const { account, scope } = sessionOwner
  return {
    currentMode: 'club', isPlatformAdmin: true,
    user: { _id: account, status: 'active', currentClubId: scope },
    club: { _id: scope, status: 'active' },
    member: { role, status: 'active', clubId: scope, teamIds },
    context: { role, currentClubId: scope, teamIds }
  }
}

function teamRow(id, sessionOwner = owner) {
  return { _id: id, clubId: sessionOwner.scope, status: 'active', teamName: '队伍 ' + id }
}

function rosterData(swimmers, { role = 'coach', sessionOwner = owner, teamId = 'team-1', ...page } = {}) {
  return {
    swimmers: swimmers.map(row => ({ clubId: sessionOwner.scope, teamId, ...row })),
    context: { role, status: 'active', currentClubId: sessionOwner.scope, currentTeamId: teamId, teamIds: [teamId] },
    ...page
  }
}

function deferred() {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

test('admission uses current club membership even if the account is also a platform admin', async () => {
  const api = {
    callListTeams: async options => {
      assert.equal(options.mode, 'picker')
      return cloudResult({ teams: [teamRow('team-1'), teamRow('team-2')] })
    },
    callGetUserContext: async () => cloudResult(identityPayload(owner, 'coach', ['team-1', 'team-2']))
  }
  let check = await authorize(() => true, api)
  assert.equal(check.status, 'allowed')
  assert.ok(permits(check, owner, [{ teamId: 'team-2' }]))
  assert.equal(permits(check, owner, [{ teamId: 'unknown' }]), false)
  api.callGetUserContext = async () => cloudResult({ isPlatformAdmin: true, member: null })
  assert.equal((await authorize(() => true, api)).status, 'denied')
  api.callGetUserContext = async () => cloudResult(identityPayload())
  assert.equal((await authorize(() => true, api)).status, 'unknown')
  api.callListTeams = async () => ({ ok: false })
  assert.equal((await authorize(() => true, api)).status, 'unknown')
  api.callListTeams = async () => ({ ok: true, result: { ok: false, error: { code: 'ACTIVE_MEMBER_NOT_FOUND' } } })
  assert.equal((await authorize(() => true, api)).status, 'denied')
  api.callListTeams = async () => cloudResult({ teams: [teamRow('team-1', { scope: 'different-club' })] })
  check = await authorize(() => true, api)
  assert.equal(check.status, 'unknown')
  assert.equal(check.teams, undefined)
})

test('roster pagination crosses empty pages, deduplicates IDs and rejects stalled cursors', async () => {
  const cursors = []
  const auth = { ...owner, status: 'allowed', role: 'coach', teamScope: ['team-1'], teams: [{ id: 'team-1' }] }
  const query = { teamId: 'team-1', auth, keyword: '王' }
  const start = { cursor: '', swimmers: new Set(['u1']), visited: new Set() }
  const api = {
    callGetUserContext: async () => cloudResult(identityPayload()),
    callListSwimmers: async request => {
      assert.equal(request.teamId, query.teamId)
      cursors.push(request.cursor)
      const swimmers = request.cursor ? [{ _id: 'u1' }, { _id: 'u2', name: '王兰' }, { _id: 'u2' }] : []
      return cloudResult(rosterData(swimmers, { hasMore: !request.cursor, nextCursor: 'a' }))
    }
  }
  const page = await readRoster(query, start, () => true, api)
  assert.deepEqual(cursors, ['', 'a'])
  assert.deepEqual(page.rows, [{ id: 'u2', name: '王兰', teamId: 'team-1' }])
  api.callListSwimmers = async () => cloudResult(rosterData([], { hasMore: true, nextCursor: 'same' }))
  await assert.rejects(readRoster(query, start, () => true, api), /分页未推进/)
  assert.equal(await readRoster(query, start, () => false, api), null)
  api.callListSwimmers = async () => ({ ok: false })
  await assert.rejects(readRoster(query, start, () => true, api), /名单读取失败/)
})

test('projection covers all requested lane and concurrency combinations with stable positions', () => {
  const combinations = [[1, 10], [2, 8], [3, 8], [4, 6], [4, 10], [5, 6], [6, 4], [6, 10]]
  for (const [lanes, count] of combinations) {
    for (const capacity of [1, 2, 4]) {
      const session = fixture({ lanes: Array.from({ length: lanes }, () => ({ count, capacity })) })
      const started = cmd(session, 2000, 'WAKE').launch
      const index = Engine.history(session.records)
      const settings = { names: true, canFinish: true }
      const overview = projectRun(session, index, 2000, settings)
      assert.deepEqual(overview.lanes.map(lane => lane.number), Array.from({ length: lanes }, (_, i) => i + 1))
      const people = (history, time) => projectRun(session, history, time, settings).lanes.map(lane => lane.people)
      const before = people(index, 2000)
      assert.equal(before.flat().length, lanes * count)
      assert.equal(before.flat().filter(person => person.attemptId).length, lanes * capacity)
      finish(session, 3500, started.attempts[0].id)
      const updated = Engine.history(session.records)
      assert.deepEqual(people(updated, 3500).map(group => group.map(person => person.id)),
        before.map(group => group.map(person => person.id)))
      assert.equal(projectRun(session, updated, 3500, settings).recent[0].id, started.attempts[0].id)
    }
  }
})

test('audio reports playback start, detects device errors and destroys obsolete players', () => {
  let player
  const status = []
  const cue = createCues({
    createInnerAudioContext() {
      player = {
        onPlay(fn) { this.started = fn }, onEnded(fn) { this.ended = fn }, onError(fn) { this.failed = fn },
        play() {}, destroy() { this.destroyed = true }
      }
      return player
    }
  })
  cue.play('start', value => status.push(value))
  assert.match(player.src, /start\.wav$/)
  player.started()
  player.ended()
  assert.equal(player.destroyed, true)
  cue.play('start', value => status.push(value))
  player.failed()
  assert.deepEqual(status, [true, false])
  assert.equal(player.destroyed, true)
  cue.stop()
})

function ui(value, dataset = {}) {
  return { currentTarget: { dataset }, detail: { value } }
}

function chooseParameters(page) {
  page.onMode(ui(null, { mode: 'pace' }))
  page.onDurationOpen(ui(null, { field: 'period', title: '周期时长' }))
  page.onDurationChange(ui([1, 0, 0, 0, 0]))
  page.onDurationConfirm()
  page.onRounds(ui(8))
  page.onDistanceChoice(ui(2))
  page.onReleaseChoice(ui(null, { release: 'auto' }))
}

function chooseLanes(page, counts) {
  page.onLaneCount(ui(counts.length))
  counts.forEach((count, index) => page.onLaneField(ui(count, { field: 'count', index })))
}

function pageHarness(t) {
  const storage = mockStorage()
  let membership = 'allowed'
  let role = 'coach'
  let currentOwner = owner
  let time = 0
  let origin = 0
  let backgroundFault = false
  const device = {
    ...storage,
    getWindowInfo: () => ({ windowHeight: 580 }),
    setKeepScreenOn: ({ keepScreenOn }) => { device.awake = keepScreenOn },
    vibrateShort() {},
    onNetworkStatusChange(listener) { device.networkListener = listener },
    offNetworkStatusChange(listener) {
      if (device.networkListener === listener) device.networkListener = null
    },
    createInnerAudioContext: () => { throw new Error('no local decoder') },
    showModal: options => options.success({ confirm: true }),
    showToast() {},
    cloud: {
      callFunction({ name, data, success }) {
        if (device.cloudOverride?.(name, data, success) === true) return
        if (membership === 'unknown') return success({})
        if (name === 'listTeams') return success({ result: {
          ok: true, teams: [teamRow('team-1', currentOwner)]
        } })
        if (name === 'listSwimmers') return success({ result: {
          ok: true, ...rosterData([{ _id: 'real-person', name: '测试运动员' }], { sessionOwner: currentOwner, role })
        } })
        assert.equal(name, 'getUserContext')
        return success({ result: {
          ok: true, ...identityPayload(currentOwner, membership === 'denied' ? 'parent' : role)
        } })
      }
    }
  }
  global.wx = device
  const pageDefinition = require('./frozen-page.cjs')
  const patches = []
  const page = {
    ...pageDefinition,
    data: structuredClone(pageDefinition.data),
    setData(patch, callback) {
      patches.push(Object.keys(patch))
      Object.entries(patch).forEach(([key, value]) => {
        const parts = key.replace(/\[(\d+)\]/g, '.$1').split('.')
        const property = parts.pop()
        let target = this.data
        parts.forEach(part => { target = target[part] })
        target[property] = structuredClone(value)
      })
      if (callback) callback()
    }
  }
  page.onLoad()
  page.onShow()
  t.after(() => {
    page.onUnload()
    delete global.wx
  })

  async function start({ launch = true, byLane = false, awake = true, config, assignments = {} } = {}) {
    await page._verifyAuthorization()
    if (config) {
      page._startSession({ ...fixture().state.config, ...config, keepAwake: awake }, assignments, page._auth, byLane)
    } else {
      chooseParameters(page)
      chooseLanes(page, [4, 4])
      page.onOpenRoster(ui(null, { lane: 1 }))
      await page.onRosterTeam(ui(1))
      page.onAssign(ui(null, { id: 'real-person' }))
      page.onConfirmRoster()
      for (const lane of [1, 2]) page.onNumbered(ui(null, { lane }))
      if (awake) page.onDraftPreference(ui(1, { field: 'keepAwake' }))
      await page.onStart({ currentTarget: { dataset: { byLane } } })
    }
    origin = page._session.state.startedAt
    page._clock = {
      sample(options) {
        const value = sample(time + origin)
        if (options && options.background && backgroundFault) value.fault = 'clock-gap'
        return value
      }
    }
    if (launch) {
      time = 2000
      page._command({ type: 'WAKE' })
    }
    assert.equal(page.data.screen, 'session')
    assert.equal(device.awake, awake)
  }
  return {
    page, device, start, patches, at(value) { time = value },
    identity(value) { currentOwner = value },
    membership(value) { membership = value }, role(value) { role = value },
    failBackgroundClock() { backgroundFault = true }
  }
}

function binding(page, laneNumber, source, position = 1) {
  const lane = page.data.lanes[laneNumber - 1]
  const person = lane.people[position - 1]
  const action = source === 'card' ? { kind: 'finish', slotId: person.id, attemptId: person.attemptId, key: person.key }
    : source === 'main' ? lane.main : source === 'panel' ? page.data.slotPanel.launch : lane.alternate
  return { sessionId: page.data.sessionId, foreground: page.data.foreground, source, lane: laneNumber, slotId: action.slotId || '', kind: action.kind,
    key: action.key, attemptId: action.attemptId || '', version: action.version ?? action.key }
}

function touch(page, selection, phase, id = 1, x = 42) {
  let dataset = selection
  if (typeof selection === 'string') {
    const target = Engine.findActive(page._session.state, selection)
    dataset = target ? binding(page, target.lane, 'card', target.position) : { attemptId: selection }
  }
  const point = { identifier: id, clientX: x, clientY: 36 }
  return { currentTarget: { dataset }, touches: phase === 'end' ? [] : [point],
    changedTouches: [point], timeStamp: 99999999 }
}

test('Page finish gestures capture JS clock time and reject swipes, conflicts, cancellation and stale targets', async t => {
  const env = pageHarness(t)
  const { page } = env
  await env.start()
  const first = slot(page._session).active.id
  const other = slot(page._session, '1-2').active.id
  assert.equal(page.data.cue.note, '发令音未确认')
  env.at(3000)
  page.onStopStart(touch(page, first, 'start'))
  page.onStopMove(touch(page, first, 'move', 1, 80))
  page.onStopEnd(touch(page, first, 'end'))
  page.onStopStart(touch(page, first, 'start'))
  page.onTouchGuard({ touches: [{ identifier: 1 }, { identifier: 2 }] })
  page.onStopEnd(touch(page, first, 'end'))
  page.onStopStart(touch(page, first, 'start'))
  page._cancelTouch()
  page.onStopEnd(touch(page, first, 'end'))
  page.onStopStart(touch(page, first, 'start'))
  page.onPause()
  page.onResume()
  page.onStopEnd(touch(page, first, 'end'))
  page.onStopStart(touch(page, first, 'start'))
  page.onStopEnd(touch(page, other, 'end'))
  assert.equal(page._session.records.length, 0)
  page.onStopStart(touch(page, first, 'start'))
  env.at(3010)
  page.onStopEnd(touch(page, first, 'end'))
  page.onStopStart(touch(page, first, 'start'))
  page.onStopEnd(touch(page, first, 'end'))
  env.at(3050)
  page.onStopStart(touch(page, other, 'start', 2))
  page.onStopEnd(touch(page, other, 'end', 2))
  assert.deepEqual(page._session.records.map(record => record.elapsedMs), [1000, 1050])
  assert.equal(page.data.saveText, '已保存')
  page.onEnd()
  assert.equal(page._session.state.phase, 'ENDED')
  assert.equal(env.device.awake, false)
})

test('Page hides names on an uncertain check, preserves active exits and detaches on verified revocation', async t => {
  const env = pageHarness(t)
  const { page } = env
  await env.start()
  assert.match(JSON.stringify(page.data.lanes), /测试运动员/)
  env.at(3300)
  env.membership('unknown')
  env.device.networkListener({ isConnected: false })
  assert.doesNotMatch(JSON.stringify(page.data), /测试运动员/)
  assert.equal(page._session.state.phase, 'LIVE')
  const attempt = slot(page._session, '1-2').active.id
  page.onStopStart(touch(page, attempt, 'start'))
  page.onStopEnd(touch(page, attempt, 'end'))
  page.onHide()
  assert.equal(env.device.awake, false)
  assert.equal(env.device.networkListener, null)
  page.onShow()
  await page._verifyAuthorization()
  assert.equal(page.data.screen, 'unknown')
  page.onResume()
  assert.equal(page._session.state.phase, 'INTERRUPTED')
  assert.equal(page._session.records[0].status, 'FINISHED')
  const before = new Map(env.device.values)
  env.membership('denied')
  await page._verifyAuthorization()
  assert.equal(page.data.screen, 'denied')
  assert.equal(page._session, null)
  assert.equal(page._store, null)
  assert.deepEqual(env.device.values, before)
  assert.doesNotMatch(JSON.stringify(page.data), /测试运动员/)
})

test('Page requires confirmation on background return and quarantines discontinued active clocks', async t => {
  const env = pageHarness(t)
  const { page } = env
  await env.start()
  env.at(3000)
  page.onHide()
  assert.equal(page._session.state.phase, 'INTERRUPTED')
  env.failBackgroundClock()
  env.at(6000)
  page.onShow()
  await page._verifyAuthorization()
  assert.equal(page.data.control.paused, true)
  assert.equal(page.data.control.pauseDisabled, false)
  assert.equal(page._session.state.slots.filter(item => item.active).length, 0)
  assert.ok(page._session.records.every(record => record.status === 'NEEDS_REVIEW'))
  page.onResume()
  assert.equal(page._session.state.phase, 'LIVE')
  assert.equal(page._session.records.some(record => record.status === 'FINISHED'), false)
})

test('per-lane commands establish actual anchors independently, then keep the fixed stagger', () => {
  const session = fixture({ stagger: 400, lanes: [{ count: 2 }, { count: 2 }] }, { byLane: true })
  assert.equal(dueOf(session), null)
  assert.equal(cmd(session, 500, 'ARM', { lane: 1 }).changed, true)
  const first = cmd(session, 2550, 'WAKE').launch
  assert.deepEqual(first.attempts.map(attempt => attempt.slotId), ['1-1'])
  assert.equal(session.state.lanes[0].anchor, 2550)
  assert.equal(dueOf(session, '1-2'), 2950)
  assert.equal(dueOf(session, '2-1'), null)
  assert.equal(cmd(session, 2800, 'ARM', { lane: 2 }).changed, true)
  cmd(session, 2950, 'WAKE')
  const second = cmd(session, 5000, 'WAKE').launch
  assert.deepEqual(second.attempts.map(attempt => attempt.slotId), ['2-1'])
  assert.deepEqual(session.state.lanes.map(lane => lane.anchor), [2550, 5000])
  assert.equal(dueOf(session, '2-2'), 5400)
})

test('stagger may cross a cycle and groups different rounds with the same nominal start', () => {
  const session = fixture({ period: 1000, stagger: 1000, lanes: [{ count: 3 }] })
  const opening = cmd(session, 2000, 'WAKE').launch.attempts[0]
  finish(session, 2500, opening.id)
  const crossed = cmd(session, 3000, 'WAKE').launch.attempts
  assert.deepEqual(crossed.map(({ slotId, round, planned }) => [slotId, round, planned]), [
    ['1-1', 2, 3000], ['1-2', 1, 3000]
  ])
  finish(session, 3500, crossed[1].id)
  const next = cmd(session, 4000, 'WAKE').launch.attempts
  assert.deepEqual(next.map(({ slotId, round }) => [slotId, round]), [['1-2', 2], ['1-3', 1]])
  assert.equal(slot(session).active.id, crossed[0].id)
  assert.equal(slot(session).hold, 'previous')
  assert.equal(Engine.launchOffer(session.state, 4100, { kind: 'makeup', target: '1-1' }), null)
})

test('defaults track actual group size up to four and preserve explicit lower concurrency', () => {
  const session = fixture({ lanes: [{ count: 4 }, { count: 2 }, { count: 8 }, { count: 4, capacity: 2 }] })
  assert.deepEqual(session.state.lanes.map(lane => lane.capacity), [4, 2, 4, 2])
  cmd(session, 2000, 'WAKE')
  assert.deepEqual(Engine.laneCounts(session.state), [4, 2, 4, 2])
  assert.deepEqual(session.state.slots.filter(slot => slot.lane === 1).map(slot => slot.hold), ['', '', '', ''])
  assert.equal(slot(session, '4-3').hold, 'capacity')
  assert.equal(Engine.launchOffer(session.state, 2050, { kind: 'makeup', target: '4-3' }), null)
})

test('auto accepts 250 ms and manual accepts two seconds, each with an explicit path for missed first starts', () => {
  const auto = fixture()
  assert.equal(cmd(auto, 2250, 'WAKE').launch.at, 2250)
  const missedAuto = fixture()
  assert.equal(cmd(missedAuto, 2251, 'WAKE').launch, undefined)
  assert.equal(slot(missedAuto).hold, 'missed')
  assert.equal(cmd(missedAuto, 5000, 'WAKE').launch, undefined)
  assert.equal(launch(missedAuto, 5001, { target: '1-1' }).at, 5001)
  assert.equal(missedAuto.state.lanes[0].anchor, 5001)

  const manual = fixture({ release: 'manual' })
  assert.equal(Engine.launchOffer(manual.state, 1999, { kind: 'plan' }), null)
  assert.equal(launch(manual, 4000, { kind: 'plan' }).at, 4000)
  const missedManual = fixture({ release: 'manual' })
  assert.equal(Engine.launchOffer(missedManual.state, 4001, { kind: 'plan' }), null)
  cmd(missedManual, 4001, 'WAKE')
  assert.equal(slot(missedManual).hold, 'missed')
  assert.equal(Engine.launchOffer(missedManual.state, 4010, { kind: 'plan' }), null)
  assert.equal(launch(missedManual, 4200).kind, 'makeup')
})

test('90 second arrival retains the original integer sample and shows hundredths', () => {
  const session = fixture({ period: 100000 })
  const attempt = cmd(session, 2000, 'WAKE').launch.attempts[0]
  const result = finish(session, 92011, attempt.id, 92000)
  assert.equal(result.elapsedMs, 90000)
  assert.equal(result.finishedAt, 92000)
  assert.equal(result.round, 1)
  assert.equal(result.id, attempt.id)
  assert.equal(scoreText(result.elapsedMs), '90.00 s')
})

test('a 102 second arrival completes the original overtime attempt and starts the next round on contact', () => {
  const session = fixture({ period: 100000, lanes: [{ count: 2 }] })
  const first = cmd(session, 2000, 'WAKE').launch.attempts
  finish(session, 92000, first[1].id)
  const second = cmd(session, 102000, 'WAKE').launch.attempts
  assert.deepEqual(second.map(attempt => attempt.slotId), ['1-2'])
  assert.equal(slot(session).active.id, first[0].id)
  assert.equal(slot(session).hold, 'previous')
  assert.equal(Engine.slotStatus(session.state, slot(session), 103999), 'OVERDUE')
  assert.equal(session.records.length, 1)
  const late = finish(session, 104017, first[0].id, 104000)
  assert.equal(late.id, first[0].id)
  assert.equal(late.elapsedMs, 102000)
  assert.equal(late.round, 1)
  assert.equal(slot(session).active.round, 2)
  assert.equal(cmd(session, 107000, 'WAKE').launch, undefined)
  assert.equal(slot(session).active.startedAt, 104000)
})

test('a ten-second pause shifts held and future plans on one clock so both third rounds start at 32 seconds', () => {
  for (const action of ['skip', 'makeup']) {
    const session = fixture({ lanes: [{ count: 2 }], safety: 500 })
    const [a, b] = cmd(session, 2000, 'WAKE').launch.attempts
    finish(session, 9000, a.id)
    cmd(session, 12300, 'WAKE')
    finish(session, 12600, b.id, 12600, false) // A finish-only authorization leaves the makeup pending.
    cmd(session, 12800, 'SKIP', { slotId: '1-1', round: 2 })
    assert.equal(dueOf(session), 22000)
    assert.equal(slot(session, '1-2').hold, 'previous')
    cmd(session, 13000, 'PAUSE')
    assert.equal(session.state.frozenAt, 13000)
    cmd(session, 23000, 'RESUME')
    assert.equal(session.state.planOffset, 10000)
    assert.equal(dueOf(session), 32000)
    assert.equal(dueOf(session, '1-2'), 22000)
    assert.equal(slot(session, '1-2').hold, 'previous')
    assert.equal(cmd(session, 23499, 'WAKE').launch, undefined)
    if (action === 'skip') cmd(session, 23500, 'SKIP', { slotId: '1-2', round: 2 })
    else {
      const makeup = launch(session, 23500, { target: '1-2' }).attempts[0]
      assert.equal(makeup.planned, 22000)
      finish(session, 25500, makeup.id)
    }
    assert.equal(dueOf(session, '1-2'), 32000)
    assert.equal(cmd(session, 31999, 'WAKE').launch, undefined)
    const next = cmd(session, 32000, 'WAKE').launch.attempts
    assert.deepEqual(next.map(({ round, startedAt }) => [round, startedAt]), [[3, 32000], [3, 32000]])
    assert.equal(session.state.lanes[0].anchor, 2000)
  }
})

test('one explicit makeup cannot drain older rounds even when several periods have elapsed', () => {
  const session = fixture({ rounds: 5, period: 1000 })
  const first = cmd(session, 2000, 'WAKE').launch.attempts[0]
  cmd(session, 3100, 'WAKE')
  finish(session, 6000, first.id, 6000, false)
  const makeup = launch(session, 6001, { target: '1-1' }).attempts[0]
  finish(session, 6500, makeup.id, 6500, false)
  assert.equal(makeup.round, 2)
  for (const now of [6501, 7000, 13000]) assert.equal(cmd(session, now, 'WAKE').launch, undefined)
  assert.equal(slot(session).round, 3)
  assert.equal(slot(session).hold, 'missed')
  assert.deepEqual(session.records.map(record => record.round), [1, 2])
})

test('confirmed archives and reads are isolated across accounts and clubs, even for the same session ID', () => {
  const storage = mockStorage()
  const anotherAccount = { account: 'other-account', scope: owner.scope }
  const anotherClub = { account: owner.account, scope: 'other-club' }
  const writer = openStore(storage, owner)
  const session = fixture()
  writer.begin(session)
  const attempt = cmd(session, 2000, 'WAKE').launch.attempts[0]
  finish(session, 3341, attempt.id)
  cmd(session, 5000, 'END')
  assert.ok(writer.save(session).ok && writer.archive(session).ok)
  const next = fixture({}, { id: 'next' })
  assert.ok(writer.begin(next).ok)
  cmd(next, 2000, 'WAKE')
  assert.ok(writer.save(next).ok)
  assert.deepEqual(writer.listArchives().map(item => item.id), ['test-session'])
  writer.close()

  const protectedValues = new Map(storage.values)
  storage.operations.length = 0
  assert.throws(() => openStore(storage), /账号和俱乐部/)
  assert.deepEqual(storage.operations, [])
  for (const otherOwner of [anotherAccount, anotherClub]) {
    const other = openStore(storage, otherOwner)
    assert.equal(other.session, null)
    assert.deepEqual(other.listArchives(), [])
    assert.equal(other.removeArchive('test-session'), false)
    assert.deepEqual(other.begin(fixture()), { ok: false, error: 'writer' })
    assert.ok(other.begin(fixture({}, { owner: otherOwner })).ok)
    other.close()
  }
  assert.ok(storage.operations.every(([, key]) => !protectedValues.has(key)))
  for (const [key, value] of protectedValues) assert.equal(storage.values.get(key), value)
  const original = openStore(storage, owner)
  assert.equal(original.session.state.id, 'next')
  assert.deepEqual(original.listArchives().map(item => item.id), ['test-session'])
})

test('unscoped older snapshots are flagged without reads and retain confirmed scores byte for byte', () => {
  const legacyKey = 'yyj:training-assistant:v1:a'
  const legacyArchive = 'yyj:training-assistant:v1:archive:old'
  const legacyBytes = JSON.stringify({
    sequence: 3, state: { owner: { account: 'opaque', scope: 'old-scope' }, config: { cadence: 'personal' } },
    tail: [{ id: 'confirmed', status: 'FINISHED', elapsedMs: 90123 }]
  })
  const storage = mockStorage(new Map([[legacyKey, legacyBytes], [legacyArchive, legacyBytes]]))
  const store = openStore(storage, owner)
  assert.equal(store.legacyReview, true)
  assert.equal(store.session, null)
  assert.deepEqual(store.listArchives(), [])
  assert.equal(store.removeArchive('old'), false)
  assert.ok(store.begin(fixture()).ok)
  assert.ok(storage.operations.every(([, key]) => key !== legacyKey && key !== legacyArchive))
  assert.equal(storage.values.get(legacyKey), legacyBytes)
  assert.equal(storage.values.get(legacyArchive), legacyBytes)
})

test('a scoped snapshot without proof of the plan clock enters review with the original bytes preserved', () => {
  const storage = mockStorage()
  const writer = openStore(storage, owner)
  const session = fixture()
  writer.begin(session)
  const first = cmd(session, 2000, 'WAKE').launch.attempts[0]
  finish(session, 3003, first.id)
  assert.ok(writer.save(session).ok)
  writer.close()
  const key = [...storage.values.keys()].find(key => key.endsWith(':b'))
  const snapshot = JSON.parse(storage.values.get(key))
  delete snapshot.state.lanes[0].anchor
  const raw = JSON.stringify(snapshot)
  storage.values.set(key, raw)
  const check = openStore(storage, owner)
  assert.equal(check.review, true)
  assert.equal(check.session, null)
  assert.equal(check.begin(fixture()).ok, false)
  assert.equal(storage.values.get(key), raw)
  assert.equal(JSON.parse(storage.values.get(key)).tail[0].elapsedMs, 1003)
})

test('unconfirmed ownership prevents reuse of a scoped recovery slot even with a valid alternate slot', () => {
  const storage = mockStorage()
  const writer = openStore(storage, owner)
  const session = fixture()
  writer.begin(session)
  const attempt = cmd(session, 2000, 'WAKE').launch.attempts[0]
  finish(session, 4321, attempt.id)
  assert.ok(writer.save(session).ok)
  writer.close()
  const key = [...storage.values.keys()].find(key => key.endsWith(':b'))
  const snapshot = JSON.parse(storage.values.get(key))
  snapshot.state.owner.scope = 'another-club'
  const bytes = JSON.stringify(snapshot)
  storage.values.set(key, bytes)
  const review = openStore(storage, owner)
  assert.equal(review.review, true)
  assert.equal(review.session, null)
  assert.equal(review.begin(fixture()).ok, false)
  assert.equal(storage.values.get(key), bytes)
})

test('authorization checks account, role and coach team scope again after the list response', async () => {
  for (const changed of [
    identityPayload({ ...owner, account: 'new-account' }),
    identityPayload({ ...owner, scope: 'new-club' }),
    identityPayload(owner, 'clubAdmin'),
    identityPayload(owner, 'coach', ['team-2'])
  ]) {
    const list = deferred()
    const requested = deferred()
    let value = identityPayload()
    const api = {
      callGetUserContext: async () => cloudResult(value),
      callListTeams: async () => { requested.resolve(); return list.promise }
    }
    const checking = authorize(() => true, api)
    await requested.promise
    value = changed
    list.resolve(cloudResult({ teams: [teamRow('team-1')] }))
    assert.deepEqual(await checking, { status: 'unknown', changed: true })
  }
})

test('roster checks role, club and team on every page and rejects names after the account changes', async () => {
  const auth = { ...owner, status: 'allowed', role: 'coach', teamScope: ['team-1'], teams: [{ id: 'team-1' }] }
  const query = { teamId: 'team-1', auth, keyword: '' }
  const start = { cursor: '', swimmers: new Set(), visited: new Set() }
  const row = { _id: 'real-person', name: '过期名单' }
  let identity = identityPayload()
  const api = { callGetUserContext: async () => cloudResult(identity) }
  for (const bad of [
    rosterData([row], { role: 'clubAdmin' }), rosterData([row], { teamId: 'team-9' }),
    rosterData([{ ...row, clubId: 'other' }]), rosterData([{ ...row, teamId: 'team-9' }])
  ]) {
    api.callListSwimmers = async () => cloudResult(bad)
    await assert.rejects(readRoster(query, start, () => true, api), /权限发生变化/)
  }
  api.callListSwimmers = async () => {
    identity = identityPayload({ ...owner, account: 'other' })
    return cloudResult(rosterData([row]))
  }
  await assert.rejects(readRoster(query, start, () => true, api), /权限发生变化/)
})

test('results project only expanded swimmers and distinguish finishes, misses, review and aborts', () => {
  const session = fixture({ period: 1000, rounds: 5, lanes: [{ count: 4 }, { count: 2 }] })
  const release = cmd(session, 2000, 'WAKE').launch.attempts
  finish(session, 2900, release[0].id)
  cmd(session, 3260, 'WAKE')
  finish(session, 3270, release[1].id)
  cmd(session, 3300, 'REVIEW_CLOCK')
  cmd(session, 3400, 'RESUME')
  launch(session, 3410, { kind: 'makeup', target: '1-3' })
  cmd(session, 3490, 'END')
  const index = Engine.history(session.records)
  let view = projectResults(session, index, { resultLane: 0, resultSlot: '', resultLimit: 24 })
  assert.equal(view.completed, 2)
  assert.ok(view.lanes.every(lane => !lane.open && lane.people.length === 0))
  view = projectResults(session, index, { resultLane: 1, resultSlot: '', resultLimit: 24 })
  assert.ok(view.lanes[0].people.every(person => person.rows.length === 0))
  assert.equal(view.lanes[1].people.length, 0)

  const statuses = id => projectResults(session, index, {
    resultLane: 1, resultSlot: id, resultLimit: 24
  }).lanes[0].people.find(person => person.id === id).rows.map(row => row.status)
  assert.deepEqual(statuses('1-1').slice(0, 3), ['已到边', '错过发令', '未出发'])
  assert.deepEqual(statuses('1-2').slice(0, 3), ['超时完成', '待复核', '未出发'])
  assert.deepEqual(statuses('1-3').slice(0, 4), ['主动中止', '待复核', '错过发令', '未出发'])
  assert.equal(index.scores[0].elapsedMs, 1270)
})

test('default page route runs the first countdown and scheduled release with complete cue groups', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const env = pageHarness(t)
  const { page, device } = env
  assert.deepEqual(device.operations, [])
  await env.start({ launch: false, awake: false })
  page._publish()
  assert.equal(page.data.cue.title, '首发倒计时')
  assert.ok(page.data.lanes.every(lane => lane.main.disabled && !lane.alternate))
  assert.equal(page.data.control.pauseDisabled, false)
  assert.deepEqual(page._session.state.slots.filter(slot => slot.active), [])
  env.at(1999)
  t.mock.timers.tick(1999)
  assert.deepEqual(Engine.laneCounts(page._session.state), [0, 0])
  env.at(2000)
  t.mock.timers.tick(1)
  assert.deepEqual(Engine.laneCounts(page._session.state), [4, 4])
  assert.equal(page.data.cue.title, '已发令')
  assert.deepEqual(page.data.cue.groups.map(group => group.text), [
    '1 道 · 1号 测试运动员、2号、3号、4号', '2 道 · 1号、2号、3号、4号'
  ])
  const time = page._session.state.slots[0].active.startedAt
  assert.ok(page._session.state.slots.every(slot => slot.active.startedAt === time))
})

test('each modal cancellation preserves a live schedule and remains resumable when already paused', async t => {
  const env = pageHarness(t)
  const { page } = env
  await env.start()
  for (const action of ['onEnd', 'onRecall']) {
    const session = page._session
    let modal
    env.device.showModal = options => { modal = options }
    let state = structuredClone(session.state)
    page[action]()
    modal.success({ confirm: false })
    assert.deepEqual(session.state, state)
    assert.equal(page.data.control.pauseDisabled, false)
    assert.equal(page.data.control.paused, false)

    page.onPause()
    state = structuredClone(session.state)
    page[action]()
    modal.success({ confirm: false })
    assert.deepEqual(session.state, state)
    assert.equal(page.data.control.paused, true)
    assert.equal(page.data.control.pauseDisabled, false)
    page.onTogglePause()
    assert.equal(session.state.phase, 'LIVE')
  }
  assert.deepEqual(page._session.records, [])
})

test('the page switches clubs under the same account without reading or sealing the previous club', async t => {
  const env = pageHarness(t)
  const { page, device } = env
  await env.start()
  const previousId = page._session.state.id
  const previous = new Map(device.values)
  device.operations.length = 0
  const other = { ...owner, scope: 'other-club' }
  env.identity(other)
  await page._verifyAuthorization()
  assert.equal(page.data.screen, 'config')
  assert.equal(page._session, null)
  assert.doesNotMatch(JSON.stringify(page.data), /测试运动员/)
  assert.ok(device.operations.every(([, key]) => !previous.has(key)))
  assert.deepEqual(device.values, previous)
  await env.start()
  assert.deepEqual(page._session.state.owner, other)
  env.identity(owner)
  await page._verifyAuthorization()
  assert.equal(page._session.state.id, previousId)
  assert.equal(page._session.state.phase, 'INTERRUPTED')
  assert.ok(page._session.records.every(record => record.status === 'NEEDS_REVIEW'))
})

test('late authorization and late team responses cannot open storage or refill a newer page generation', async t => {
  const env = pageHarness(t)
  const { page, device } = env
  await page._verifyAuthorization()
  for (const endpoint of ['getUserContext', 'listTeams']) {
    const received = deferred()
    let reply
    device.cloudOverride = (name, options, success) => {
      if (name !== endpoint) return false
      reply = success
      received.resolve()
      return true
    }
    const pending = page._verifyAuthorization()
    await received.promise
    const previous = { ...owner, scope: 'other-' + endpoint }
    page.onHide()
    env.identity(previous)
    device.cloudOverride = null
    page.onShow()
    await page._verifyAuthorization()
    device.operations.length = 0
    reply({ result: { ok: true, ...(endpoint === 'getUserContext' ? identityPayload()
      : { teams: [{ ...teamRow('team-1'), teamName: '过期队伍' }] }) } })
    assert.equal(await pending, null)
    assert.equal(page._auth.scope, previous.scope)
    assert.deepEqual(device.operations, [])
    assert.doesNotMatch(JSON.stringify(page.data), /过期队伍/)
  }
})

test('late named roster data is discarded and only the current authorized roster can fill the page', async t => {
  const env = pageHarness(t)
  const { page, device } = env
  await page._verifyAuthorization()
  const requested = deferred()
  let reply
  device.cloudOverride = (name, options, success) => {
    if (name !== 'listSwimmers') return false
    reply = success
    requested.resolve()
    return true
  }
  chooseParameters(page)
  chooseLanes(page, [1])
  page.onOpenRoster(ui(null, { lane: 1 }))
  const pending = page.onRosterTeam(ui(1))
  await requested.promise
  const other = { ...owner, scope: 'other-club' }
  env.identity(other)
  await page._verifyAuthorization()
  reply({ result: { ok: true, ...rosterData([{ _id: 'old', name: '其他俱乐部运动员' }]) } })
  await pending
  assert.doesNotMatch(JSON.stringify(page.data), /其他俱乐部运动员/)
  assert.deepEqual(page.data.rosterRows, [])
  device.cloudOverride = null
  chooseParameters(page)
  chooseLanes(page, [1])
  page.onOpenRoster(ui(null, { lane: 1 }))
  await page.onRosterTeam(ui(1))
  assert.deepEqual(page.data.rosterRows.map(row => row.name), ['测试运动员'])
})

test('page mode selection isolates unopened modes from the package session and storage', async t => {
  const env = pageHarness(t)
  const { page } = env
  await page._verifyAuthorization()
  for (const mode of ['interval', 'watch']) {
    page.onMode({ currentTarget: { dataset: { mode } } })
    const prior = new Map(env.device.values)
    await page.onStart()
    assert.equal(page._session, null)
    assert.match(page.data.modeNote, /暂未开放/)
    assert.equal(page.data.draft.mode, '')
    assert.deepEqual(env.device.values, prior)
  }
  page.onMode({ currentTarget: { dataset: { mode: 'pace' } } })
  assert.equal(page.data.modeNote, '')
  await env.start({ launch: false })
  assert.equal(page._session.state.config.mode, 'pace')
})

test('stable page patches preserve lane and swimmer positions across overtime and fixed-size notices', async t => {
  const env = pageHarness(t)
  const { page, patches } = env
  await env.start()
  const positions = page.data.lanes.map(lane => lane.people.map(person => person.id))
  patches.length = 0
  env.at(64000)
  page._notice = '计时通知'
  page._publish()
  assert.equal(page.data.lanes[0].people[0].tone, 'overdue')
  assert.match(page.data.lanes[0].people[0].caption, /超时/)
  assert.deepEqual(page.data.lanes.map(lane => lane.people.map(person => person.id)), positions)
  assert.equal(page.data.recent.length, 0)
  assert.ok(patches[0].some(key => key.startsWith('lanes[0].people')))
  assert.ok(patches.every(keys => !keys.includes('lanes') && !keys.includes('recent')))
  const count = patches.length
  page._publish()
  assert.equal(patches.length, count)

  const wxml = fs.readFileSync(require.resolve('../pages/session/session.wxml'), 'utf8')
  const wxss = fs.readFileSync(require.resolve('../pages/session/session.wxss'), 'utf8')
  // The registered route renders R4. The R3 engine, controller and stable patches are exercised above.
  assert.doesNotMatch(wxml, /<template name="(?:frozenPaceSession|laneAction|finishPad)"/)
  assert.match(wxml, /wx:for="\{\{board\}\}" wx:key="id">\s*<view class="swim-board-row/)
  assert.doesNotMatch(wxss, /\.timer-(?:board|touch|person-overdue|clock-line)\s*\{/)
  assert.match(wxss, /\.timer-scroll\s*\{[^}]*min-height: 0/)
  assert.match(wxss, /\.swim-compact \.swim-primary\s*\{[^}]*min-height: 64px/)
  assert.match(wxml, /phase === 'RUNNING'[\s\S]*?<scroll-view[\s\S]*?swim-board-row[\s\S]*?<\/scroll-view>[\s\S]*?onPrimaryTouchStart/)
})

function inspectSlot(session, time = session.state.at, lane = 1, position = 1) {
  return projectRun(session, Engine.history(session.records), time, { canFinish: true })
    .lanes[lane - 1].people[position - 1]
}

test('blank setup never writes a session and reveals each required stage after an explicit choice', async t => {
  const { page, device } = pageHarness(t)
  await page._verifyAuthorization()
  const draft = page.data.draft
  assert.deepEqual(draft, { mode: '', period: null, rounds: null, distance: '', release: '', lanes: [],
    stagger: null, safety: null, sound: null, keepAwake: null })
  assert.equal(page.data.advanced, false)
  const before = new Map(device.values)
  const blocked = async message => {
    assert.equal(page.data.progress.ready, false)
    await page.onStart()
    assert.match(page.data.configError, message)
    assert.equal(page._session, null)
    assert.deepEqual(device.values, before)
  }
  await blocked(/模式/)
  page.onLaneCount(ui(6))
  assert.deepEqual(page.data.draft.lanes, [])
  page.onMode(ui(null, { mode: 'pace' }))
  assert.equal(page.data.progress.mode, true)
  page.onMode(ui(null, { mode: 'interval' }))
  assert.equal(page.data.draft.mode, 'pace')
  page.onDurationOpen(ui(null, { field: 'period' }))
  page.onDurationConfirm()
  assert.equal(page.data.draft.period, null)
  page.onDurationChange(ui([0, 45, 1, 2, 3]))
  page.onDurationConfirm()
  assert.equal(page.data.draft.period, 45123)
  await blocked(/趟数/)
  page.onRounds(ui(3))
  await blocked(/距离/)
  page.onDistanceChoice(ui(6))
  page.onConfigInput(ui('1.5'))
  await blocked(/正整数/)
  page.onConfigInput(ui('75'))
  await blocked(/发令方式/)
  page.onReleaseChoice(ui(null, { release: 'manual' }))
  assert.equal(page.data.progress.params, true)
  await blocked(/泳道数量/)
  page.onLaneCount(ui(2))
  assert.ok(page.data.draft.lanes.every(lane => lane.count === null && lane.capacity === null && !lane.numbered))
  page.onLaneField(ui(2, { index: 0, field: 'count' }))
  await blocked(/2 道人数/)
  page.onLaneField(ui(1, { index: 1, field: 'count' }))
  assert.equal(page.data.progress.counts, true)
  page.onNumbered(ui(null, { lane: 1 }))
  await blocked(/2 道编组/)
  page.onNumbered(ui(null, { lane: 2 }))
  await page.onStart(ui(null, { byLane: true }))
  assert.deepEqual(page._session.state.config, { mode: 'pace', period: 45123, rounds: 3, distance: 75,
    release: 'manual', lanes: [{ count: 2, capacity: 2 }, { count: 1, capacity: 1 }],
    stagger: 0, safety: 3000, sound: true, keepAwake: false })
  assert.ok(page._session.state.lanes.every(lane => lane.armedFor === null))
})

test('optional zero intervals and explicit preferences survive validation independently of fixed rules', async t => {
  const { page } = pageHarness(t)
  await page._verifyAuthorization()
  chooseParameters(page)
  chooseLanes(page, [6])
  page.onNumbered(ui(null, { lane: 1 }))
  page.onAdvanced()
  page.onDurationOpen(ui(null, { field: 'safety' }))
  page.onDurationConfirm()
  page.onDurationOpen(ui(null, { field: 'stagger' }))
  page.onDurationChange(ui([0, 1, 5, 0, 0]))
  page.onDurationConfirm()
  page.onDraftPreference(ui(2, { field: 'sound' }))
  page.onDraftPreference(ui(1, { field: 'keepAwake' }))
  page.onLaneField(ui(2, { index: 0, field: 'capacity' }))
  await page.onStart()
  const config = page._session.state.config
  assert.deepEqual([config.safety, config.stagger, config.sound, config.keepAwake, config.lanes[0].capacity], [0, 1500, false, true, 2])
})

test('club rows enter only the chosen lane on confirmation, and uncovered positions require consent', async t => {
  const { page, device } = pageHarness(t)
  await page._verifyAuthorization()
  chooseParameters(page)
  chooseLanes(page, [2, 3])
  let requests = 0
  device.cloudOverride = (name, data, success) => {
    if (name !== 'listSwimmers') return false
    requests++
    success({ result: { ok: true, ...rosterData(['a', 'b', 'c'].map(id => ({ _id: id, name: '同名' }))) } })
    return true
  }
  page.onOpenRoster(ui(null, { lane: 2 }))
  assert.equal(requests, 0)
  assert.equal(page.data.rosterTeam, -1)
  await page.onRosterTeam(ui(1))
  assert.deepEqual(page._assignments, {})
  page.onAssign(ui(null, { id: 'a' }))
  page.onAssign(ui(null, { id: 'b' }))
  page.onEditSelection(ui(null, { id: 'b', action: 'up' }))
  assert.deepEqual(page._assignments, {})
  page.onCloseRoster()
  assert.deepEqual(page._assignments, {})
  page.onOpenRoster(ui(null, { lane: 2 }))
  await page.onRosterTeam(ui(1))
  page.onAssign(ui(null, { id: 'a' }))
  page.onAssign(ui(null, { id: 'b' }))
  page.onEditSelection(ui(null, { id: 'b', action: 'up' }))
  page.onConfirmRoster()
  assert.deepEqual(Object.entries(page._assignments).map(([key, p]) => [key, p.id]), [['2-1', 'b'], ['2-2', 'a']])
  page.onOpenRoster(ui(null, { lane: 1 }))
  await page.onRosterTeam(ui(1))
  assert.ok(page.data.rosterRows.filter(row => row.assigned).every(row => ['a', 'b'].includes(row.id)))
  page.onAssign(ui(null, { id: 'b' }))
  assert.deepEqual(page.data.rosterSelected, [])
  page.onCloseRoster()
  page.onNumbered(ui(null, { lane: 1 }))
  await page.onStart()
  assert.equal(page._session, null)
  page.onNumbered(ui(null, { lane: 2 }))
  await page.onStart()
  assert.deepEqual(page._session.state.slots.map(s => s.person?.id || null), [null, null, 'b', 'a', null])
})

test('a confirmed removal, lane clear or changed headcount requires the coach to review new empty positions', async t => {
  const { page } = pageHarness(t)
  await page._verifyAuthorization()
  chooseParameters(page)
  chooseLanes(page, [3])
  page.onOpenRoster(ui(null, { lane: 1 }))
  await page.onRosterTeam(ui(1))
  page.onAssign(ui(null, { id: 'real-person' }))
  page.onConfirmRoster()
  page.onNumbered(ui(null, { lane: 1 }))
  assert.equal(page.data.progress.ready, true)
  page.onOpenRoster(ui(null, { lane: 1 }))
  page.onEditSelection(ui(null, { id: 'real-person', action: 'remove' }))
  page.onCloseRoster()
  assert.equal(page._assignments['1-1'].id, 'real-person')
  page.onOpenRoster(ui(null, { lane: 1 }))
  page.onEditSelection(ui(null, { action: 'clear' }))
  page.onConfirmRoster()
  assert.deepEqual(page._assignments, {})
  assert.equal(page.data.progress.ready, false)
  page.onNumbered(ui(null, { lane: 1 }))
  page.onLaneField(ui(4, { index: 0, field: 'count' }))
  assert.equal(page.data.progress.ready, false)
})

test('a start awaiting online authorization cannot consume a subsequently edited draft', async t => {
  const { page, device } = pageHarness(t)
  await page._verifyAuthorization()
  chooseParameters(page)
  chooseLanes(page, [1])
  page.onNumbered(ui(null, { lane: 1 }))
  let release
  const wait = deferred()
  device.cloudOverride = (name, data, success) => {
    if (name !== 'listTeams') return false
    release = () => success({ result: { ok: true, teams: [teamRow('team-1')] } })
    wait.resolve()
    return true
  }
  const start = page.onStart()
  await wait.promise
  page.onRounds(ui(4))
  release()
  await start
  assert.equal(page._session, null)
  assert.equal(page.data.starting, false)
  assert.equal(device.operations.some(([op]) => op === 'write'), false)
})

test('reconfiguration confirms in live and results views and starts with an entirely blank draft', async t => {
  const env = pageHarness(t)
  const { page, device } = env
  await env.start()
  const blank = require('./frozen-configuration.cjs').initialDraft()
  device.showModal = options => options.success({ confirm: false })
  page.onReconfigure()
  assert.equal(page.data.screen, 'session')
  device.showModal = options => options.success({ confirm: true })
  page.onEnd()
  assert.equal(page.data.screen, 'results')
  device.showModal = options => options.success({ confirm: false })
  page.onReconfigure()
  assert.equal(page.data.screen, 'results')
  device.showModal = options => options.success({ confirm: true })
  page.onReconfigure()
  assert.equal(page.data.screen, 'config')
  assert.deepEqual(page.data.draft, blank)
  assert.equal(page.data.distanceChoice, 0)
  assert.equal(page.data.progress.ready, false)
  assert.deepEqual(page._assignments, {})
  assert.equal(page.data.advanced, false)
  assert.equal(page.data.durations.period, '请选择')
  assert.deepEqual(page.data.lanes, [])
  assert.equal(page.data.rosterTeam, -1)
  assert.equal(page._store.isArchived(page._session), true)
})

test('skipping the final round with no start never projects a finish or increments valid scores', () => {
  const session = fixture({ rounds: 1 })
  cmd(session, 1000, 'SKIP', { slotId: '1-1', round: 1 })
  const person = inspectSlot(session)
  assert.equal(person.status, 'SKIPPED')
  assert.equal(person.caption, '第 1 趟 · 未出发 · 已跳过')
  assert.doesNotMatch(person.padCaption + person.aria, /到边/)
  assert.equal(person.detail, '')
  cmd(session, 1500, 'END')
  const view = projectResults(session, Engine.history(session.records), { resultLane: 1, resultSlot: '1-1', resultLimit: 24 })
  assert.equal(view.completed, 0)
  assert.equal(view.lanes[0].people[0].rows[0].status, '未出发 · 已跳过')
})

test('middle skips preserve the upcoming round and a late earlier finish cannot relabel a skipped last round', () => {
  const session = fixture({ rounds: 3 })
  const first = cmd(session, 2000, 'WAKE').launch.attempts[0]
  cmd(session, 3000, 'SKIP', { slotId: '1-1', round: 2 })
  let person = inspectSlot(session)
  assert.equal(person.status, 'RUNNING')
  assert.match(person.lastText, /第 2 趟.*已跳过/)
  assert.equal(slot(session).round, 3)
  cmd(session, 3200, 'SKIP', { slotId: '1-1', round: 3 })
  finish(session, 12200, first.id)
  person = inspectSlot(session)
  assert.equal(person.status, 'SKIPPED')
  assert.match(person.caption, /第 3 趟.*已跳过/)
  assert.match(person.padCaption, /第 1 趟.*超时完成/)
  assert.equal(Engine.history(session.records).scores.length, 1)
})

test('normal, overtime and never-started final slots show the actual outcome and the raw sample', () => {
  const session = fixture({ rounds: 1, lanes: [{ count: 3, capacity: 2 }] })
  const [a, b] = cmd(session, 2000, 'WAKE').launch.attempts
  finish(session, 3547, a.id)
  finish(session, 12001, b.id)
  assert.equal(inspectSlot(session).status, 'FINISHED')
  assert.equal(inspectSlot(session, 12001, 1, 2).status, 'LATE')
  cmd(session, 13000, 'END')
  assert.equal(inspectSlot(session, 13000, 1, 3).status, 'STOPPED')
  const index = Engine.history(session.records)
  const view = projectResults(session, index, { resultLane: 1, resultSlot: '1-1', resultLimit: 2 })
  assert.equal(view.completed, 2)
  assert.equal(view.lanes[0].people[0].rows[0].score, '1.55 s')
  assert.deepEqual(index.scores.map(score => score.elapsedMs), [10001, 1547])
})

test('recall and clock review keep different labels on the original round', () => {
  for (const [command, status, text] of [['RECALL', 'ABORTED', '主动中止'], ['REVIEW_CLOCK', 'NEEDS_REVIEW', '待复核']]) {
    const session = fixture()
    cmd(session, 2000, 'WAKE')
    cmd(session, 2100, command)
    const person = inspectSlot(session)
    assert.equal(person.status, status)
    assert.equal(person.caption, '第 1 趟 · ' + text)
    assert.equal(person.attemptId, '')
    assert.equal(person.detail, '')
  }
})

test('undone attempts resume their clock and void scores retain raw details without a valid-score treatment', () => {
  const session = fixture({ rounds: 1, lanes: [{ count: 2, capacity: 1 }] })
  const first = cmd(session, 2000, 'WAKE').launch.attempts[0]
  const score = finish(session, 3123, first.id)
  cmd(session, 3200, 'CORRECT', { attemptId: score.id, revision: score.revision })
  let person = inspectSlot(session)
  assert.equal(person.attemptId, first.id)
  assert.match(person.lastText, /已撤销/)
  assert.equal(person.status, 'RUNNING')
  let index = Engine.history(session.records)
  const rows = () => projectResults(session, index, { resultLane: 1, resultSlot: '1-1', resultLimit: 1 }).lanes[0].people[0].rows
  assert.equal(rows()[0].valid, false)
  assert.equal(rows()[0].hasScore, true)
  const revised = finish(session, 4000, first.id)
  launch(session, 5000, { target: '1-2' })
  cmd(session, 5100, 'CORRECT', { attemptId: revised.id, revision: revised.revision })
  person = inspectSlot(session)
  assert.equal(person.status, 'VOID')
  assert.match(person.padCaption, /已作废/)
  index = Engine.history(session.records)
  assert.equal(index.scores.length, 0)
  assert.equal(rows()[0].valid, false)
  assert.equal(rows()[0].score, '2.00 s')
  assert.equal(index.bySlot.get('1-1')[0].elapsedMs, 2000)
})

test('the matrix covers every group size and concurrency with fixed numbered positions', () => {
  for (const [lanes, count] of [[1, 1], [2, 4], [3, 5], [3, 6], [4, 8], [5, 10], [6, 10]]) {
    for (let capacity = 1; capacity <= 4; capacity++) {
      const session = fixture({ lanes: Array.from({ length: lanes }, () => ({ count, capacity })) })
      cmd(session, 2000, 'WAKE')
      session.state.slots.forEach(s => { s.person = { id: s.id, name: '同名长姓名'.repeat(8) } })
      const view = projectRun(session, Engine.history(session.records), 2100, { names: true, canFinish: true })
      assert.deepEqual(view.lanes.map(lane => lane.number), Array.from({ length: lanes }, (_, i) => i + 1))
      for (const lane of view.lanes) {
        assert.deepEqual(lane.people.map(item => item.position), Array.from({ length: count }, (_, i) => i + 1))
        assert.equal(lane.header.active, Math.min(count, capacity))
        assert.ok(lane.people.every(p => !p.name.includes('号') && p.aria.startsWith(lane.number + '道 ' + p.position + '号')))
        assert.equal(lane.pads.filter(pad => lane.people[pad.index].attemptId).length, Math.min(count, capacity))
        assert.equal(lane.main.slotId, lane.number + '-1')
        assert.doesNotMatch(lane.header.next, /可发令|下一位/)
      }
    }
  }
})

test('when a later position takes a free pad, other active pads and the full lane roster stay in place', () => {
  const session = fixture({ rounds: 1, lanes: [{ count: 10, capacity: 4 }] })
  const first = cmd(session, 2000, 'WAKE').launch.attempts
  const cache = {}
  const view = () => projectRun(session, Engine.history(session.records), session.state.at, { canFinish: true }, cache)
  const before = view()
  finish(session, 3000, first[1].id)
  const after = view()
  assert.deepEqual(after.lanes[0].pads, before.lanes[0].pads)
  assert.equal(after.lanes[0].people[1].padTone, 'recorded')
  launch(session, 4000, { target: '1-10' })
  const next = view()
  assert.deepEqual(next.lanes[0].pads.map(p => p.index), [0, 9, 2, 3])
  assert.deepEqual(next.lanes[0].people.map(p => p.position), [1,2,3,4,5,6,7,8,9,10])
  assert.equal(next.lanes[0].people[9].attemptId, slot(session, '1-10').active.id)
})

test('every live lane ticks and hidden views stop receiving display updates', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const env = pageHarness(t)
  const { page, patches } = env
  await env.start()
  patches.length = 0
  env.at(2999)
  t.mock.timers.tick(160)
  for (const i of [0, 1]) assert.ok(patches.flat().some(key => key.startsWith('lanes[' + i + '].people')))
  assert.ok(page.data.lanes.every(lane => lane.header.active === 4 && lane.people.length === 4))
  page.onHide()
  patches.length = 0
  t.mock.timers.tick(60000)
  assert.deepEqual(patches, [])
  assert.equal(page._displayTimer, null)
})

test('one recent finish expands to three, then more, while original touch samples remain selectable', async t => {
  const env = pageHarness(t)
  const { page } = env
  await env.start()
  const pads = structuredClone(page.data.lanes[0].pads)
  for (let i = 0; i < 4; i++) {
    const id = page.data.lanes[0].people[pads[i].index].attemptId
    env.at(3001 + i * 40)
    page.onStopStart(touch(page, id, 'start'))
    env.at(3011 + i * 40)
    page.onStopEnd(touch(page, id, 'end'))
    assert.deepEqual(page.data.lanes[0].pads, pads)
    assert.equal(page.data.lanes.length, 2)
  }
  assert.equal(page.data.recent.length, 1)
  page.onRunPane(ui(null, { pane: 'recent' }))
  assert.equal(page.data.recent.length, 3)
  assert.equal(page.data.moreScores, true)
  page.onMoreScores()
  assert.equal(page.data.recent.length, 4)
  page.onScore(ui(null, page.data.recent[3]))
  assert.equal(page.data.scorePanel.ms, 1001)
  assert.equal(page.data.scorePanel.correctable, false)
  page.onClosePanel()
  page.onRunPane(ui(null, { pane: '' }))
  assert.equal(page.data.recent.length, 1)
})

test('storage failure and unknown authorization preserve independent recovery actions and every active target', async t => {
  const env = pageHarness(t)
  const { page, device } = env
  await env.start()
  const pads = structuredClone(page.data.lanes[0].pads)
  const first = slot(page._session).active.id
  env.at(3100)
  device.fail = () => true
  page.onStopStart(touch(page, first, 'start'))
  page.onStopEnd(touch(page, first, 'end'))
  assert.equal(page.data.saveText, '保存失败')
  assert.equal(page.data.control.paused, true)
  env.membership('unknown')
  await page._verifyAuthorization()
  assert.match(page.data.accessNote, /授权待核验/)
  assert.match(page.data.storageError, /保存失败/)
  assert.equal(page.data.alertLabel, '保存失败 +1')
  page.onRunPane(ui(null, { pane: 'status' }))
  assert.deepEqual(page.data.lanes[0].pads, pads)
  assert.equal(page.data.lanes[0].people.filter(person => person.attemptId).length, 3)
  assert.doesNotMatch(JSON.stringify(page.data), /测试运动员/)
  env.membership('allowed')
  await page._verifyAuthorization()
  device.fail = () => false
  page.onRetryStorage()
  assert.equal(page.data.saveText, '已保存')
  assert.equal(page.data.alertLabel, '')
  page.onResume()
  assert.equal(page.data.control.paused, false)
  assert.equal(page._session.records[0].elapsedMs, 1100)
})

test('results keep a single lane and swimmer expanded and retry a failed archive from the same snapshot', async t => {
  const env = pageHarness(t)
  const { page, device } = env
  await env.start()
  const id = slot(page._session).active.id
  env.at(3345)
  page.onStopStart(touch(page, id, 'start'))
  page.onStopEnd(touch(page, id, 'end'))
  device.fail = key => key.includes('archive:')
  page.onEnd()
  assert.equal(page.data.screen, 'results')
  assert.equal(page.data.saveText, '待归档')
  assert.match(page.data.storageError, /归档失败/)
  assert.equal(page.data.results.completed, 1)
  assert.ok(page.data.results.lanes.every(lane => !lane.open && !lane.people.length))
  page.onResultLane(ui(null, { lane: 1 }))
  page.onResultSlot(ui(null, { id: '1-1' }))
  assert.equal(page.data.results.lanes[0].people[0].rows[0].score, '1.35 s')
  page.onResultSlot(ui(null, { id: '1-2' }))
  assert.equal(page.data.results.lanes[0].people[0].rows.length, 0)
  page.onResultLane(ui(null, { lane: 2 }))
  assert.deepEqual(page.data.results.lanes.map(lane => lane.number), [1, 2])
  assert.deepEqual(page.data.results.lanes.map(lane => lane.open), [false, true])
  assert.ok(page.data.results.lanes[1].people.every(person => !person.rows.length))
  page.onResultLane(ui(null, { lane: 2 }))
  assert.ok(page.data.results.lanes.every(lane => !lane.open))
  page.onReconfigure()
  assert.equal(page.data.screen, 'results')
  device.fail = () => false
  page.onRetryStorage()
  assert.equal(page.data.saveText, '已保存')
  assert.equal(page._store.isArchived(page._session), true)
  assert.equal(page._session.records[0].elapsedMs, 1345)
})

test('the running page skips a last round through its confirmed slot action and agrees with results', async t => {
  const { page } = pageHarness(t)
  await page._verifyAuthorization()
  chooseParameters(page)
  page.onRounds(ui(1))
  chooseLanes(page, [1])
  page.onNumbered(ui(null, { lane: 1 }))
  await page.onStart()
  page.onOpenSlot(ui(null, { id: '1-1' }))
  assert.equal(page.data.slotPanel.skip, true)
  page.onSkip()
  const person = page.data.lanes[0].people[0]
  assert.equal(person.caption, person.padCaption)
  assert.match(person.caption, /未出发 · 已跳过/)
  assert.doesNotMatch(person.caption + person.padCaption, /已到边/)
  assert.deepEqual(page.data.recent, [])
  page.onEnd()
  page.onResultLane(ui(null, { lane: 1 }))
  page.onResultSlot(ui(null, { id: '1-1' }))
  assert.equal(page.data.results.lanes[0].people[0].rows[0].status, '未出发 · 已跳过')
  assert.equal(page.data.results.completed, 0)
})

test('the original 400 ms duplicate guard still applies to an undone and reopened attempt', async t => {
  const env = pageHarness(t)
  const { page } = env
  await env.start()
  const id = page.data.lanes[0].people[0].attemptId
  const stop = time => {
    env.at(time)
    page.onStopStart(touch(page, id, 'start'))
    page.onStopEnd(touch(page, id, 'end'))
  }
  stop(3000)
  page.onScore(ui(null, page.data.recent[0]))
  page.onCorrect()
  assert.equal(page.data.lanes[0].people[0].attemptId, id)
  stop(3399)
  assert.deepEqual(page._session.records.map(r => r.status), ['FINISHED', 'UNDONE'])
  stop(3400)
  assert.deepEqual(page._session.records.map(r => r.elapsedMs), [1000, 1000, 1400])
  assert.equal(page.data.recent.length, 1)
})

test('opening the management pane cancels a sampled touch and cancelling a recall restores the targets immediately', async t => {
  const env = pageHarness(t)
  const { page, device } = env
  await env.start()
  const id = page.data.lanes[0].people[0].attemptId
  env.at(3100)
  page.onStopStart(touch(page, id, 'start'))
  page.onRunPane(ui(null, { pane: 'manage' }))
  page.onStopEnd(touch(page, id, 'end'))
  assert.deepEqual(page._session.records, [])
  let modal
  device.showModal = options => { modal = options }
  page.onRecall()
  page._publish()
  assert.ok(page.data.lanes[1].people.every(person => !person.attemptId))
  modal.success({ confirm: false })
  assert.equal(page.data.runPane, 'manage')
  assert.equal(page._session.state.phase, 'LIVE')
  assert.ok(page.data.lanes[1].people.every(person => person.attemptId))
  const live = page.data.lanes[1].people[0].attemptId
  page.onStopStart(touch(page, live, 'start'))
  page.onStopEnd(touch(page, live, 'end'))
  assert.equal(page._session.records[0].id, live)
})

test('future manual plans have no launch action and a legal overtime finish continues silently', () => {
  const session = fixture({ rounds: 2, period: 1000, release: 'manual' })
  const view = now => projectRun(session, Engine.history(session.records), now,
    { canLaunch: true, canFinish: true, slotPanel: '1-1' })
  assert.equal(view(1999).lanes[0].main.disabled, true)
  assert.match(view(1999).lanes[0].header.next, /下次计划/)
  assert.equal(view(2000).lanes[0].main.kind, 'plan')
  const [first] = launch(session, 2000, { kind: 'plan' }).attempts
  cmd(session, 3000, 'WAKE')
  assert.equal(view(3000).slotPanel.launch, null)
  finish(session, 3100, first.id)
  const after = view(3100)
  assert.match(after.lanes[0].people[0].caption, /第 2 趟 · 游进中/)
  assert.match(after.lanes[0].people[0].lastText, /第 1 趟 · 超时完成/)
  assert.equal(after.lanes[0].header.active, 1)
  assert.equal(after.lanes[0].header.held, 0)
  assert.equal(after.lanes[0].main.kind, 'finish')
  assert.equal(after.slotPanel.launch, null)
})

function runView(session, time, cache = {}) {
  return projectRun(session, Engine.history(session.records), time, { names: true, canLaunch: true, canFinish: true }, cache)
}

function press(env, data, down, up = down) {
  env.at(down)
  env.page.onStopStart(touch(env.page, data, 'start'))
  env.at(up)
  env.page.onStopEnd(touch(env.page, data, 'end'))
}

test('an exhausted 7100 lane cannot supersede the legal 7000 start at 7150', () => {
  const session = fixture({ rounds: 1, lanes: [{ count: 1 }, { count: 1 }] }, { byLane: true })
  cmd(session, 5000, 'ARM', { lane: 2 })
  cmd(session, 5100, 'ARM', { lane: 1 })
  cmd(session, 6000, 'SKIP', { slotId: '1-1', round: 1 })
  const result = cmd(session, 7150, 'WAKE')
  assert.deepEqual(result.launch.attempts.map(a => [a.slotId, a.startedAt]), [['2-1', 7150]])
  assert.equal(slot(session, '2-1').hold, '')
  assert.equal(session.state.lanes[0].launchRevision, 0)
  assert.equal(session.state.lanes[0].lastLaunchAt, null)
  assert.equal(Engine.nextWake(session.state, 7150), null)
  assert.equal(cmd(session, 7150, 'WAKE').changed, false)
})

test('an anchor-only 7100 lane keeps its stagger and the real 7000 offer in both release modes', () => {
  for (const release of ['auto', 'manual']) {
    const session = fixture({ release, stagger: 400, lanes: [{ count: 2 }, { count: 1 }] }, { byLane: true })
    cmd(session, 5000, 'ARM', { lane: 2 })
    cmd(session, 5100, 'ARM', { lane: 1 })
    cmd(session, 5500, 'SKIP', { slotId: '1-1', round: 1 })
    assert.equal(Engine.warningAt(session.state, 5500), release === 'auto' ? 7000 : null)
    let batch = cmd(session, 7150, 'WAKE').launch
    if (release === 'manual') batch = launch(session, 7150, { kind: 'plan' })
    assert.deepEqual(batch.attempts.map(a => a.slotId), ['2-1'])
    assert.equal(session.state.lanes[0].anchor, 7100)
    assert.equal(session.state.lanes[0].lastLaunchAt, null)
    assert.equal(session.state.lanes[0].launchRevision, 0)
    assert.equal(dueOf(session, '1-2'), 7500)
    assert.equal(dueOf(session, '1-1'), 17100)
    assert.equal(Engine.nextWake(session.state, 7150), 7500)
    const next = release === 'auto' ? cmd(session, 7500, 'WAKE').launch : launch(session, 7500, { kind: 'plan' })
    assert.deepEqual(next.attempts.map(a => [a.slotId, a.planned]), [['1-2', 7500]])
  }
})

test('a missed first start can be skipped and anchored without inventing a release or waking forever', () => {
  const session = fixture({ release: 'manual' })
  cmd(session, 4001, 'WAKE')
  assert.equal(slot(session).hold, 'missed')
  cmd(session, 4100, 'SKIP', { slotId: '1-1', round: 1 })
  assert.equal(Engine.launchOffer(session.state, 4100), null)
  const anchored = cmd(session, 4100, 'WAKE')
  assert.ok(anchored.changed)
  assert.equal(anchored.launch, undefined)
  assert.equal(session.state.eventNumber, 0)
  assert.equal(Engine.nextWake(session.state, 4100), 12000)
  assert.ok(!cmd(session, 4100, 'WAKE').changed)
})

test('an empty cue stays silent, leaves the group stopwatch ready and exits exhausted scheduling', async t => {
  const env = pageHarness(t)
  const { page } = env
  const sounds = []
  page._cues.play = kind => sounds.push(kind)
  await env.start({ config: { rounds: 2 }, launch: false })
  env.at(100)
  page._command({ type: 'SKIP', slotId: '1-1', round: 1 })
  assert.equal(Engine.warningAt(page._session.state, page._clock.sample().time), null)
  env.at(2000)
  const result = page._command({ type: 'WAKE' })
  assert.ok(result.changed)
  assert.equal(result.launch, undefined)
  assert.equal(page.data.groupTime, '00:00.00')
  assert.equal(page.data.groupReady, true)
  assert.notEqual(page.data.cue.title, '已发令')
  assert.equal(page.data.cue.id, '')
  assert.deepEqual(sounds, [])
  page._command({ type: 'SKIP', slotId: '1-1', round: 2 })
  assert.equal(page.data.lanes[0].main.label, '已完成')
  assert.equal(Engine.nextWake(page._session.state, page._clock.sample().time), null)
})

test('4499 ms permits replay and onsite confirmation of the original batch without another revision', async t => {
  const env = pageHarness(t)
  const { page } = env
  await env.start()
  const before = structuredClone(page._session)
  const id = page.data.cue.id
  assert.equal(id, slot(page._session).active.eventId)
  const played = []
  page._cues.play = (kind, status) => { played.push(kind); status(false) }
  env.at(6499)
  page._refreshDisplay(page._sample())
  assert.equal(page.data.cue.replay, true)
  page.onReplayCue(ui(null, { id }))
  assert.deepEqual(played, ['start'])
  page.onConfirmCue(ui(null, { id }))
  assert.equal(page.data.cue.note, '现场发令已确认')
  assert.deepEqual(page._session, before)
})

test('4500 ms, future timestamps and delayed clicks reject replay and confirmation with a fresh clock', async t => {
  const env = pageHarness(t)
  const { page } = env
  await env.start()
  const id = page.data.cue.id
  const before = structuredClone(page._session)
  const played = []
  page._cues.play = kind => played.push(kind)
  env.at(1999)
  page._publish()
  assert.equal(page.data.cue.replay, false)
  page.onConfirmCue(ui(null, { id }))
  env.at(6499)
  page._publish()
  assert.equal(page.data.cue.confirm, true)
  env.at(6500)
  page.onReplayCue(ui(null, { id }))
  page.onConfirmCue(ui(null, { id }))
  assert.deepEqual(played, [])
  assert.equal(page.data.cue.replay, false)
  assert.equal(page.data.cue.confirm, false)
  assert.equal(page._signal.status, 'failed')
  assert.deepEqual(page._session, before)
})

test('distinct launches in the same millisecond have separate cue identities and callbacks', async t => {
  const env = pageHarness(t)
  const { page } = env
  await env.start({ config: { release: 'manual', lanes: [{ count: 1 }, { count: 1 }] }, launch: false })
  const callbacks = []
  page._cues.play = (kind, cb) => { callbacks.push(cb); cb(false) }
  env.at(2000)
  page._publish()
  press(env, binding(page, 1, 'main'), 2000)
  const oldId = page.data.cue.id
  press(env, binding(page, 2, 'main'), 2000)
  const id = page.data.cue.id
  assert.ok(oldId && id && oldId !== id)
  assert.deepEqual(page.data.cue.groups.map(g => g.lane), ['2'])
  const original = structuredClone(page._session)
  callbacks[0](true)
  page.onReplayCue(ui(null, { id: oldId }))
  page.onConfirmCue(ui(null, { id: oldId }))
  assert.equal(callbacks.length, 2)
  assert.equal(page._signal.status, 'failed')
  page.onReplayCue(ui(null, { id }))
  env.at(6500)
  callbacks[2](false)
  assert.equal(page.data.cue.replay, false)
  assert.equal(page.data.cue.confirm, false)
  assert.deepEqual(page._session, original)
})

test('52 seconds records the swim and waits for the fixed 60 second point in both modes', () => {
  for (const release of ['auto', 'manual']) {
    const s = fixture({ period: 60000, release })
    const batch = release === 'auto' ? cmd(s, 2000, 'WAKE').launch : launch(s, 2000, { kind: 'plan' })
    const score = finish(s, 54175, batch.attempts[0].id, 54000)
    assert.equal(score.elapsedMs, 52000)
    assert.equal(slot(s).active, null)
    assert.equal(dueOf(s), 62000)
    assert.equal(cmd(s, 61999, 'WAKE').launch, undefined)
    const next = release === 'auto' ? cmd(s, 62000, 'WAKE').launch : launch(s, 62000, { kind: 'plan' })
    assert.equal(next.attempts[0].round, 2)
  }
})

test('72 seconds records 72000 ms and silently opens exactly one attempt in the same revision and sample', () => {
  const s = fixture({ period: 60000 })
  const first = cmd(s, 2000, 'WAKE').launch.attempts[0]
  cmd(s, 62000, 'WAKE')
  const revision = s.state.revision
  const r = cmd(s, 74135, 'FINISH', { attemptId: first.id, sample: sample(74000), canContinue: true })
  assert.equal(r.finish.elapsedMs, 72000)
  assert.equal(r.finish.revision, revision + 1)
  assert.equal(s.state.revision, r.finish.revision)
  assert.equal(r.launch, undefined)
  assert.equal(r.continued, slot(s).active)
  assert.equal(r.continued.startedAt, r.finish.finishedAt)
  assert.equal(r.continued.startedWall, r.finish.finishedWall)
  assert.equal(r.continued.startSource, r.finish.sampleSource)
  assert.deepEqual([r.continued.round, r.continued.planned, r.continued.deadline], [2, 62000, 122000])
  assert.equal(s.state.lanes[0].anchor, 2000)
  assert.equal(dueOf(s), 122000)
  assert.equal(cmd(s, 74136, 'FINISH', { attemptId: first.id, sample: sample(74000), canContinue: true }).changed, false)
  assert.equal(cmd(s, 74137, 'CORRECT', { attemptId: first.id, revision: r.finish.revision }).correction, 'VOID')
  assert.equal(slot(s).active.id, r.continued.id)
})

test('a swim spanning several windows advances one round per real arrival and stops on the last round', () => {
  const s = fixture({ period: 1000, rounds: 3 })
  const first = cmd(s, 2000, 'WAKE').launch.attempts[0]
  finish(s, 15000, first.id)
  assert.equal(slot(s).active.round, 2)
  assert.equal(slot(s).active.startedAt, 15000)
  const secondId = slot(s).active.id
  for (const t of [15100, 17000, 30000]) assert.equal(cmd(s, t, 'WAKE').launch, undefined)
  assert.equal(s.records.length, 1)
  finish(s, 31000, secondId)
  assert.deepEqual(Engine.laneCounts(s.state), [1])
  assert.equal(slot(s).active.round, 3)
  finish(s, 32000, slot(s).active.id)
  assert.equal(slot(s).active, null)
  assert.deepEqual(s.records.map(r => [r.round, r.elapsedMs]), [[1, 13000], [2, 16000], [3, 1000]])
})

test('a legal same-lane plan keeps its place at capacity, with spare capacity both starts are retained', () => {
  for (const release of ['auto', 'manual']) for (const capacity of [1, 2]) {
    const s = fixture({ period: 60000, stagger: 60000, release, lanes: [{ count: 2, capacity }] })
    const scheduled = t => release === 'auto' ? cmd(s, t, 'WAKE').launch : launch(s, t, { kind: 'plan' })
    const first = scheduled(2000).attempts[0]
    finish(s, 62150, first.id)
    assert.equal(s.records[0].elapsedMs, 60150)
    assert.equal(!!slot(s).active, capacity === 2)
    assert.deepEqual(scheduled(62150).attempts.map(a => a.slotId), ['1-2'])
    assert.deepEqual(Engine.laneCounts(s.state), [capacity])
  }
})

test('a continuation respects preceding, upcoming and currently legal same-lane safety intervals', () => {
  for (const stagger of [59500, 60500, 60110]) {
    const s = fixture({ period: 60000, stagger, safety: 1000, lanes: [{ count: 2, capacity: 2 }] })
    const first = cmd(s, 2000, 'WAKE').launch.attempts[0]
    if (stagger === 59500) cmd(s, 61500, 'WAKE')
    finish(s, 62110, first.id)
    assert.equal(slot(s).active, null)
    assert.equal(s.records[0].elapsedMs, 60110)
    if (stagger !== 59500) assert.equal(cmd(s, 2000 + stagger, 'WAKE').launch.attempts[0].slotId, '1-2')
  }
})

test('an unrelated lane cannot prevent a legal continuation or consume the other lane’s offer', () => {
  const s = fixture({ period: 60000, safety: 3000, lanes: [{ count: 1 }, { count: 1 }] })
  const [a, b] = cmd(s, 2000, 'WAKE').launch.attempts
  finish(s, 20000, b.id)
  const result = cmd(s, 62000, 'FINISH', { attemptId: a.id, sample: sample(62000), canContinue: true })
  assert.equal(result.continued.startedAt, 62000)
  assert.equal(slot(s, '2-1').hold, '')
  assert.deepEqual(cmd(s, 62000, 'WAKE').launch.attempts.map(a => a.slotId), ['2-1'])
})

test('finish-only permission, pause, recall and inconsistent clock samples cannot start a new swim', () => {
  for (const mode of ['no grant', 'paused', 'recalled', 'other clock']) {
    const s = fixture()
    const first = cmd(s, 2000, 'WAKE').launch.attempts[0]
    if (mode === 'paused') cmd(s, 5000, 'PAUSE')
    if (mode === 'recalled') cmd(s, 5000, 'RECALL')
    const command = { type: 'FINISH', attemptId: first.id, sample: sample(15000) }
    if (mode !== 'no grant') command.canContinue = true
    const result = Engine.apply(s, command, sample(15050, mode === 'other clock' ? 'wall' : 'monotonic'))
    assert.equal(result.continued, undefined)
    assert.equal(!!result.finish, mode === 'no grant' || mode === 'paused')
    if (result.finish) assert.equal(result.finish.elapsedMs, 13000)
  }
})

test('a release between press and lift preserves the arrival and the other swimmer’s actual start', async t => {
  const env = pageHarness(t)
  const { page } = env
  await env.start({ config: { period: 60000, stagger: 61000, safety: 1000, lanes: [{ count: 2, capacity: 2 }] } })
  const data = binding(page, 1, 'main')
  env.at(62990)
  page.onStopStart(touch(page, data, 'start'))
  env.at(63000)
  const other = page._command({ type: 'WAKE' }).launch.attempts[0]
  env.at(63045)
  page.onStopEnd(touch(page, data, 'end'))
  assert.equal(page._session.records[0].elapsedMs, 60990)
  assert.equal(slot(page._session).active, null)
  assert.equal(slot(page._session, '1-2').active.id, other.id)
  assert.equal(page._session.state.lanes[0].lastLaunchAt, other.startedAt)
})

test('press before a plan and validation afterward preserves a still-legal ordinary release', () => {
  const s = fixture({ period: 60000 })
  const first = cmd(s, 2000, 'WAKE').launch.attempts[0]
  cmd(s, 62000, 'WAKE')
  const previous = finish(s, 62030, first.id, 61999)
  assert.equal(previous.elapsedMs, 59999)
  assert.equal(slot(s).active, null)
  assert.equal(slot(s).hold, '')
  const next = cmd(s, 62030, 'WAKE').launch.attempts[0]
  assert.equal(next.startedAt, 62030)
  assert.equal(next.planned, 62000)
})

test('pause offsets and explicitly skipped rounds still decide when an overtime finish may continue', () => {
  const s = fixture({ period: 60000, rounds: 4 })
  const a = cmd(s, 2000, 'WAKE').launch.attempts[0]
  cmd(s, 3000, 'SKIP', { slotId: '1-1', round: 2 })
  cmd(s, 5000, 'PAUSE')
  cmd(s, 15000, 'RESUME')
  finish(s, 74000, a.id)
  assert.equal(slot(s).active, null)
  assert.equal(dueOf(s), 132000)
  assert.equal(cmd(s, 132000, 'WAKE').launch.attempts[0].round, 3)
  assert.deepEqual(s.records.map(r => [r.round, r.status]), [[2, 'SKIPPED'], [1, 'FINISHED']])
})

test('one snapshot contains the score and its continuation and repeated projections never resubmit it', () => {
  const storage = mockStorage()
  const store = openStore(storage, owner)
  const s = fixture({ period: 60000 })
  store.begin(s)
  const first = cmd(s, 2000, 'WAKE').launch.attempts[0]
  store.save(s)
  finish(s, 74110, first.id, 74000)
  assert.ok(store.save(s).ok)
  const snapshot = openStore(mockStorage(new Map(storage.values)), owner).session
  assert.deepEqual(snapshot, s)
  const before = structuredClone(snapshot)
  for (const time of [74110, 75110, 87110]) assert.equal(runView(snapshot, time).lanes[0].main.attemptId, slot(s).active.id)
  assert.equal(cmd(snapshot, 87110, 'FINISH', { attemptId: first.id, sample: sample(74000), canContinue: true }).changed, false)
  assert.deepEqual(snapshot, before)
})

test('group timing starts with the first real attempt, survives pauses, completed records and one hour', () => {
  const s = fixture({ period: 10000000, lanes: [{ count: 1 }, { count: 1 }] }, { byLane: true })
  cmd(s, 10000, 'ARM', { lane: 2 })
  cmd(s, 10500, 'ARM', { lane: 1 })
  assert.equal(runView(s, 11999).groupTime, '00:00.00')
  assert.equal(runView(s, 11999).groupReady, true)
  cmd(s, 12150, 'WAKE')
  cmd(s, 12575, 'WAKE')
  assert.equal(runView(s, 12575).groupTime, '00:00.42')
  const first = slot(s, '2-1').active
  finish(s, 13500, first.id)
  finish(s, 14000, slot(s).active.id)
  cmd(s, 14100, 'PAUSE')
  const view = runView(s, 12150 + 3600123)
  assert.equal(view.groupTime, '1:00:00.12')
  assert.equal(view.groupReady, false)
})

test('discontinuity after a scored swim persists group-clock review through resume and storage', () => {
  const s = fixture()
  const first = cmd(s, 2000, 'WAKE').launch.attempts[0]
  finish(s, 3000, first.id)
  cmd(s, 3100, 'REVIEW_CLOCK', { reason: 'cold' })
  assert.equal(runView(s, 3100).groupTime, '待复核')
  cmd(s, 4000, 'RESUME')
  const storage = mockStorage()
  openStore(storage, owner).begin(s)
  const restored = openStore(mockStorage(new Map(storage.values)), owner).session
  assert.equal(runView(restored, 81000).groupTime, '待复核')
  assert.equal(restored.records[0].elapsedMs, 1000)
  const unstarted = fixture()
  cmd(unstarted, 1000, 'REVIEW_CLOCK')
  cmd(unstarted, 2000, 'RESUME')
  cmd(unstarted, 3000, 'WAKE')
  assert.equal(runView(unstarted, 3500).groupTime, '00:00.50')
})

test('each active clock uses its actual staggered start and continues beyond the fixed deadline', () => {
  const s = fixture({ period: 60000, stagger: 5000, lanes: [{ count: 2 }] })
  cmd(s, 2050, 'WAKE')
  const second = cmd(s, 7200, 'WAKE').launch.attempts[0]
  assert.equal(second.planned, 7050)
  const a = runView(s, 74050)
  assert.deepEqual(a.lanes[0].people.map(p => [p.detail, p.status]), [['01:12.00', 'OVERDUE'], ['01:06.85', 'OVERDUE']])
  assert.equal(a.groupTime, '01:12.00')
  assert.equal(s.records.length, 0)
  const b = runView(s, 75555)
  assert.deepEqual(b.lanes[0].people.map(p => p.detail), ['01:13.50', '01:08.35'])
})

test('a legal continuation stays on its pad, first paints zero and then uses the press clock', async t => {
  const env = pageHarness(t)
  const { page } = env
  const audio = []
  page._cues.play = (kind, cb) => { audio.push(kind); if (cb) cb(true) }
  await env.start({ config: { period: 60000, lanes: [{ count: 2 }] } })
  const first = binding(page, 1, 'card', 1)
  const other = binding(page, 1, 'card', 2)
  const order = structuredClone(page.data.lanes[0].pads)
  const signal = page.data.cue.id
  press(env, first, 74000, 74135)
  const [p, peer] = page.data.lanes[0].people
  assert.notEqual(p.attemptId, first.attemptId)
  assert.deepEqual(page.data.lanes[0].pads, order)
  assert.equal(p.detail, '00:00.00')
  assert.match(p.caption, /第 2 趟 · 游进中/)
  assert.match(p.feedback, /72.00 s 已记/)
  assert.equal(peer.attemptId, other.attemptId)
  assert.equal(peer.detail, '01:12.13')
  assert.equal(page.data.cue.id, signal)
  assert.notEqual(page.data.cue.title, '已发令')
  assert.deepEqual(audio, ['start'])
  page.onStopEnd(touch(page, first, 'end'))
  press(env, first, 74150)
  env.at(74295)
  page._refreshDisplay(page._sample())
  assert.equal(page.data.lanes[0].people[0].detail, '00:00.29')
  assert.equal(page.data.lanes[0].people[1].detail, '01:12.29')
  env.at(77000)
  page._refreshDisplay(page._sample())
  assert.equal(page.data.lanes[0].people[0].feedback, '')
  assert.equal(page._session.records.length, 1)
  assert.equal(page._session.records[0].elapsedMs, 72000)
})

test('a verified foreground return recomputes each in-flight stopwatch from the continuous clock', async t => {
  const env = pageHarness(t)
  const { page } = env
  await env.start({ config: { stagger: 1000, lanes: [{ count: 2 }] } })
  env.at(3100)
  page._command({ type: 'WAKE' })
  env.at(3500)
  page.onHide()
  env.at(9350)
  page.onShow()
  await page._verifyAuthorization()
  assert.equal(page.data.groupTime, '00:07.35')
  assert.deepEqual(page.data.lanes[0].people.map(p => p.detail), ['00:07.35', '00:06.25'])
  assert.ok(page.data.control.paused)
})

test('the lane candidate follows actual start order even when a later makeup has an earlier deadline', () => {
  const s = fixture({ stagger: 1000, lanes: [{ count: 3 }] })
  const first = cmd(s, 2000, 'WAKE').launch.attempts[0]
  const third = cmd(s, 4000, 'WAKE').launch.attempts[0]
  finish(s, 4010, first.id)
  const second = launch(s, 4125, { target: '1-2' }).attempts[0]
  assert.ok(second.deadline < third.deadline)
  assert.equal(Engine.finishTarget(s.state, 1).active.id, third.id)
  assert.equal(runView(s, 4200).lanes[0].main.label, '3号到边')
})

test('a lane main key, an overtaker card and another lane can all record at the same millisecond', async t => {
  const env = pageHarness(t)
  const { page } = env
  await env.start()
  const overtaker = binding(page, 1, 'card', 3)
  const first = binding(page, 1, 'main')
  const otherLane = binding(page, 2, 'main')
  assert.equal(first.slotId, '1-1')
  press(env, { ...first, lane: 2 }, 3010)
  assert.equal(page._session.records.length, 0)
  for (const data of [overtaker, otherLane, first]) press(env, data, 3010)
  assert.deepEqual(page._session.records.map(r => [r.slotId, r.elapsedMs]), [['1-3', 1010], ['2-1', 1010], ['1-1', 1010]])
  assert.equal(page.data.lanes[0].main.slotId, '1-2')
})

test('replacing a pressed candidate or reopening the same attempt rejects the old button version', async t => {
  const env = pageHarness(t)
  const { page } = env
  await env.start()
  const original = binding(page, 1, 'main')
  env.at(3000)
  page.onStopStart(touch(page, original, 'start'))
  const sample = page._sample()
  const { finish } = page._command({ type: 'FINISH', attemptId: original.attemptId, sample })
  assert.notEqual(binding(page, 1, 'main').attemptId, original.attemptId)
  page._command({ type: 'CORRECT', attemptId: finish.id, revision: finish.revision })
  const reopened = binding(page, 1, 'main')
  assert.equal(reopened.attemptId, original.attemptId)
  assert.notEqual(reopened.version, original.version)
  page.onStopEnd(touch(page, reopened, 'end'))
  assert.ok(slot(page._session).active)
  assert.deepEqual(page._session.records.map(r => r.status), ['FINISHED', 'UNDONE'])
})

test('a lane can offer manual release alongside its finish key and rejects an expired held offer', async t => {
  const env = pageHarness(t)
  const { page } = env
  await env.start({ config: { release: 'manual', stagger: 5000, lanes: [{ count: 2 }] }, launch: false })
  env.at(2000)
  page._publish()
  press(env, binding(page, 1, 'main'), 2000)
  env.at(7000)
  page._refreshDisplay(page._sample())
  assert.equal(page.data.lanes[0].main.kind, 'finish')
  const offer = binding(page, 1, 'offer')
  assert.equal(offer.slotId, '1-2')
  press(env, offer, 9000, 9001)
  assert.equal(slot(page._session, '1-2').active, null)
  assert.equal(page._session.records.length, 0)
  assert.equal(slot(page._session).active.round, 1)
})

test('a separately locked manual offer can start its swimmer while the lane finish target stays put', async t => {
  const env = pageHarness(t)
  const { page } = env
  await env.start({ config: { release: 'manual', stagger: 500, lanes: [{ count: 2 }] }, launch: false, byLane: true })
  press(env, binding(page, 1, 'main'), 100)
  env.at(2100)
  page._refreshDisplay(page._sample())
  press(env, binding(page, 1, 'main'), 2100)
  const first = binding(page, 1, 'main')
  env.at(2600)
  page._refreshDisplay(page._sample())
  press(env, binding(page, 1, 'offer'), 2600, 2620)
  assert.deepEqual(binding(page, 1, 'main'), first)
  assert.equal(slot(page._session, '1-2').active.startedAt - slot(page._session).active.startedAt, 520)
  assert.equal(page._session.records.length, 0)
})

test('loss of launch authorization during contact retains the original score and suppresses continuation', async t => {
  const env = pageHarness(t)
  const { page } = env
  await env.start({ config: { period: 60000 } })
  const data = binding(page, 1, 'card')
  env.at(74000)
  page.onStopStart(touch(page, data, 'start'))
  env.membership('unknown')
  await page._verifyAuthorization()
  env.at(74075)
  page.onStopEnd(touch(page, data, 'end'))
  assert.equal(page._session.records[0].elapsedMs, 72000)
  assert.equal(slot(page._session).active, null)
  assert.equal(page._session.state.eventNumber, 1)
})

test('a failed atomic save pauses scheduling and retry stores both halves of the arrival', async t => {
  const env = pageHarness(t)
  const { page, device } = env
  await env.start({ config: { period: 60000 } })
  const data = binding(page, 1, 'main')
  device.fail = () => true
  press(env, data, 74000, 74090)
  const nextId = slot(page._session).active.id
  assert.equal(page._session.state.phase, 'PAUSED')
  assert.equal(page.data.saveText, '保存失败')
  const old = openStore(mockStorage(new Map(device.values)), owner).session
  assert.equal(old.records.length, 0)
  assert.equal(slot(old).active.id, data.attemptId)
  device.fail = () => false
  page.onRetryStorage()
  const recovered = openStore(mockStorage(new Map(device.values)), owner).session
  assert.equal(recovered.records[0].elapsedMs, 72000)
  assert.equal(slot(recovered).active.startedAt, recovered.records[0].finishedAt)
  assert.equal(slot(recovered).active.id, nextId)
  press(env, binding(page, 1, 'main'), 150000)
  assert.equal(slot(page._session).active, null)
  assert.equal(page._session.state.eventNumber, 2)
})

test('a steady 160 ms beat samples once and transmits exactly 24 personal clock fields and one group field', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const env = pageHarness(t)
  const { page, patches } = env
  await env.start({ config: { period: 60000, lanes: Array.from({ length: 6 }, () => ({ count: 10, capacity: 4 })) } })
  const index = page._index
  const lanes = page._runCache.lanes
  const sampleClock = page._clock.sample
  let samples = 0
  page._clock.sample = opts => { samples++; return sampleClock(opts) }
  const expected = ['groupTime']
  for (let i = 0; i < 6; i++) for (let j = 0; j < 4; j++) expected.push('lanes[' + i + '].people[' + j + '].detail')
  patches.length = 0
  env.at(2500)
  t.mock.timers.tick(160)
  assert.equal(samples, 1)
  assert.deepEqual(patches, [expected])
  assert.equal(index, page._index)
  assert.equal(lanes, page._runCache.lanes)
  t.mock.timers.tick(160)
  assert.deepEqual(patches, [expected])
  assert.equal(page.data.lanes[5].people[3].detail, '00:00.50')
})

test('an intervening release with a spare place and a safe gap preserves both actual starts', () => {
  for (const safety of [0, 1000]) {
    const s = fixture({ period: 60000, stagger: 63000, safety, lanes: [{ count: 2, capacity: 2 }] })
    const first = cmd(s, 2000, 'WAKE').launch.attempts[0]
    const laneRevision = s.state.lanes[0].launchRevision
    const other = cmd(s, 65000, 'WAKE').launch.attempts[0]
    const result = cmd(s, 65100, 'FINISH', { attemptId: first.id, sample: sample(63000), canContinue: true, laneRevision })
    assert.equal(result.finish.elapsedMs, 61000)
    assert.equal(result.continued.startedAt, 63000)
    assert.equal(s.state.lanes[0].lastLaunchAt, 65000)
    assert.equal(slot(s, '1-2').active.id, other.id)
    assert.deepEqual(Engine.laneCounts(s.state), [2])
  }
})

test('a closer intervening launch remains a safety conflict after that swimmer has finished', () => {
  const s = fixture({ period: 60000, stagger: 61000, safety: 1000, lanes: [{ count: 3, capacity: 3 }] })
  const first = cmd(s, 2000, 'WAKE').launch.attempts[0]
  const laneRevision = s.state.lanes[0].launchRevision
  const close = cmd(s, 63000, 'WAKE').launch.attempts[0]
  finish(s, 65000, close.id)
  cmd(s, 124000, 'WAKE')
  const result = cmd(s, 124100, 'FINISH', { attemptId: first.id, sample: sample(62995), canContinue: true, laneRevision })
  assert.equal(result.finish.elapsedMs, 60995)
  assert.equal(result.continued, undefined)
  assert.equal(s.state.lanes[0].lastLaunchAt, 124000)
})

test('a queued touch from an old foreground cannot act on the same surviving attempt', async t => {
  const env = pageHarness(t)
  const { page } = env
  await env.start()
  const data = binding(page, 1, 'main')
  env.at(2300)
  page.onHide()
  env.at(2400)
  page.onShow()
  await page._verifyAuthorization()
  const fresh = binding(page, 1, 'main')
  assert.equal(fresh.attemptId, data.attemptId)
  assert.notEqual(fresh.foreground, data.foreground)
  press(env, data, 2500)
  assert.equal(page._session.records.length, 0)
  press(env, fresh, 2510)
  assert.equal(page._session.records[0].id, data.attemptId)
})

test('the 12 px touch boundary is inclusive and a second touch cancels the original contact', async t => {
  const env = pageHarness(t)
  const { page } = env
  await env.start()
  const data = binding(page, 1, 'main')
  env.at(3100)
  page.onStopStart(touch(page, data, 'start'))
  page.onStopEnd(touch(page, data, 'end', 1, 55))
  page.onStopStart(touch(page, data, 'start'))
  const multi = touch(page, data, 'start')
  multi.touches.push({ identifier: 2, clientX: 42, clientY: 36 })
  page.onStopStart(multi)
  page.onStopEnd(touch(page, data, 'end'))
  assert.equal(page._session.records.length, 0)
  page.onStopStart(touch(page, data, 'start'))
  page.onStopMove(touch(page, data, 'move', 1, 54))
  page.onStopEnd(touch(page, data, 'end', 1, 54))
  assert.equal(page._session.records[0].id, data.attemptId)
})

test('offscreen cards skip display patches and return to the live clock after scrolling', async t => {
  const env = pageHarness(t)
  const { page, device, patches } = env
  let update
  let detached = false
  device.createIntersectionObserver = (pageScope, options) => {
    assert.equal(pageScope, page)
    assert.equal(options.observeAll, true)
    return {
      relativeTo(selector) { assert.equal(selector, '.timer-run-scroll'); return this },
      observe(selector, callback) { assert.equal(selector, '.timer-touch'); update = callback },
      disconnect() { detached = true }
    }
  }
  await env.start()
  update({ id: 'timer-pad-2-0', intersectionRatio: 0 })
  env.at(2700)
  patches.length = 0
  page._refreshDisplay(page._sample())
  assert.equal(page.data.lanes[1].people[0].detail, '00:00.00')
  assert.ok(patches.flat().includes('lanes[0].people[0].detail'))
  assert.ok(!patches.flat().includes('lanes[1].people[0].detail'))
  env.at(62001)
  page._command({ type: 'WAKE' })
  assert.equal(page.data.lanes[1].people[0].detail, '00:00.00')
  update({ id: 'timer-pad-2-0', intersectionRatio: 0.5 })
  env.at(62700)
  page._refreshDisplay(page._sample())
  assert.equal(page.data.lanes[1].people[0].detail, '01:00.70')
  page.onHide()
  assert.ok(detached)
  update({ id: 'timer-pad-2-0', intersectionRatio: 0 })
  assert.equal(page._hiddenPads, null)
})

test('a scheduler wake between display beats sends no extra stopwatch update', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const env = pageHarness(t)
  const { page, patches } = env
  await env.start()
  env.at(2160)
  t.mock.timers.tick(160)
  env.at(2320)
  t.mock.timers.tick(160)
  assert.equal(page.data.groupTime, '00:00.32')
  patches.length = 0
  env.at(2400)
  t.mock.timers.tick(80)
  assert.deepEqual(patches, [])
  env.at(2480)
  t.mock.timers.tick(80)
  assert.equal(page.data.groupTime, '00:00.48')
  assert.equal(patches.length, 1)
})
