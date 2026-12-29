const LEAD_MS = 2000
const AUTO_WINDOW_MS = 250
const MANUAL_WINDOW_MS = 2000

function integer(value, min, max = Number.MAX_SAFE_INTEGER) {
  const text = String(value == null ? '' : value).trim()
  const number = Number(text)
  return /^\d+$/.test(text) && Number.isSafeInteger(number) && number >= min && number <= max ? number : null
}

function validateConfig(draft) {
  if (draft.mode !== 'pace') return { error: '当前开放周期包干。' }
  const lanes = (draft.lanes || []).map(lane => {
    const count = integer(lane.count, 1, 10)
    return { count, capacity: lane.capacity == null ? Math.min(count, 4) : integer(lane.capacity, 1, 4) }
  })
  if (!lanes.length || lanes.length > 6 || lanes.some(lane => !lane.count || !lane.capacity)) {
    return { error: '请配置 1–6 条泳道，每道 1–10 人，并发 1–4 人。' }
  }
  const rounds = integer(draft.rounds, 1)
  const distance = integer(draft.distance, 1)
  const period = integer(draft.period, 1)
  const stagger = integer(draft.stagger, 0)
  const safety = integer(draft.safety, 0)
  if (!rounds || !distance || !period || stagger === null || safety === null) {
    return { error: '趟数、距离和周期须为正整数。错峰及补发间隔须为非负整数。' }
  }
  if (rounds * period + stagger * 9 + safety + LEAD_MS >= Number.MAX_SAFE_INTEGER / 2) {
    return { error: '配置的计划时长超出可计时范围。' }
  }
  if (!['manual', 'auto'].includes(draft.release)) return { error: '请选择发令方式。' }
  return { config: {
    mode: draft.mode, lanes, rounds, distance, period, stagger, safety, release: draft.release,
    sound: !!draft.sound, keepAwake: !!draft.keepAwake
  } }
}

function slotId(lane, position) {
  return lane + '-' + position
}

function createSession(id, owner, config, assignments, clock, byLane = false) {
  const validated = validateConfig(config)
  if (!validated.config) throw new Error(validated.error)
  config = validated.config
  const lanes = config.lanes.map(lane => ({
    capacity: lane.capacity, anchor: null, armedFor: byLane ? null : clock.time + LEAD_MS,
    startMissed: false, lastLaunchAt: null, launchRevision: 0, makeupUntil: 0
  }))
  const slots = []
  const swimmers = new Set()
  config.lanes.forEach((lane, laneIndex) => {
    for (let position = 1; position <= lane.count; position++) {
      const id = slotId(laneIndex + 1, position)
      const person = assignments[id] || null
      if (person && swimmers.has(person.id)) throw new Error('同一运动员只能编入一个号位。')
      if (person) swimmers.add(person.id)
      slots.push({
        id, lane: laneIndex + 1, position, person,
        round: 1, hold: '', active: null, progressRevision: 0
      })
    }
  })
  return {
    state: {
      id, owner, config, lanes, slots, revision: 1, eventNumber: 0, epoch: 0,
      phase: 'LIVE', reason: '', planOffset: 0, frozenAt: null,
      startedAt: clock.time, createdWall: clock.wall, at: clock.time
    },
    records: []
  }
}

function terminal(state) {
  return state.phase === 'ENDED'
}

function inLane(slot, lane) {
  return !lane || slot.lane === lane
}

function hasPlan(state, slot) {
  return slot.round <= state.config.rounds
}

function laneCounts(state) {
  const counts = state.lanes.map(() => 0)
  state.slots.forEach(slot => { if (slot.active) counts[slot.lane - 1]++ })
  return counts
}

function planNow(state, now) {
  return state.frozenAt ?? now - state.planOffset
}

function firstPosition(state, slot) {
  return state.config.stagger === 0 || slot.position === 1
}

function nominalDue(state, slot, round = slot.round) {
  const lane = state.lanes[slot.lane - 1]
  if (lane.anchor === null) return round === 1 && firstPosition(state, slot) ? lane.armedFor : null
  return lane.anchor + (round - 1) * state.config.period + (slot.position - 1) * state.config.stagger
}

function planEntries(state, lane) {
  const entries = []
  state.lanes.forEach((item, index) => {
    const number = index + 1
    if ((!lane || lane === number) && item.anchor === null && item.armedFor !== null && !item.startMissed) {
      if (state.slots.some(slot => slot.lane === number && hasPlan(state, slot))) {
        entries.push({ lane: number, due: item.armedFor, starters: startSlots(state, number) })
      }
    }
  })
  state.slots.forEach(slot => {
    if (!inLane(slot, lane) || !hasPlan(state, slot) || slot.hold) return
    if (state.lanes[slot.lane - 1].anchor === null) return
    entries.push({ lane: slot.lane, due: nominalDue(state, slot), slot })
  })
  return entries.sort((a, b) => a.due - b.due || a.lane - b.lane ||
    (a.slot?.position || 0) - (b.slot?.position || 0))
}

function startSlots(state, lane) {
  return state.slots.filter(slot => slot.lane === lane && slot.round === 1 &&
    firstPosition(state, slot) && hasPlan(state, slot) && !slot.hold)
}

function canArm(state, lane) {
  return state.phase === 'LIVE' && state.slots.some(slot => inLane(slot, lane) &&
    hasPlan(state, slot) && state.lanes[slot.lane - 1].anchor === null && state.lanes[slot.lane - 1].armedFor === null)
}

function launchWindow(state) {
  return state.config.release === 'auto' ? AUTO_WINDOW_MS : MANUAL_WINDOW_MS
}

function makeOffer(state, kind, due, slots, starts = []) {
  if (!slots.length) return null
  const key = [state.id, kind, due, state.planOffset, ...starts, ...slots.map(slot => slot.id + '/' + slot.round)].join('|')
  return { kind, key, due, slots, starts }
}

function preparePlan(state, now, lane, automatic) {
  const time = planNow(state, now)
  const counts = laneCounts(state)
  const entries = planEntries(state, lane).filter(entry => {
    if (entry.due > time || time - entry.due > launchWindow(state)) return false
    const index = entry.lane - 1
    const item = state.lanes[index]
    return counts[index] < item.capacity && entry.due + state.planOffset >= item.makeupUntil &&
      (entry.slot ? !entry.slot.active : entry.starters.length > 0)
  })
  if (!entries.length) return null
  const due = entries[automatic ? entries.length - 1 : 0].due
  const slots = []
  const starts = []
  entries.forEach(entry => {
    if (entry.due !== due) return
    const index = entry.lane - 1
    if (!entry.slot) starts.push(entry.lane)
    const group = entry.slot ? [entry.slot] : entry.starters
    group.forEach(slot => {
      if (counts[index] >= state.lanes[index].capacity) return
      counts[index]++
      slots.push(slot)
    })
  })
  return makeOffer(state, 'plan', due, slots, starts)
}

function safeForMakeup(state, slot, now, lastLaunchAt = state.lanes[slot.lane - 1].lastLaunchAt) {
  const gap = state.config.safety
  if (!gap) return true
  if (lastLaunchAt !== null && now - lastLaunchAt < gap) return false
  const time = planNow(state, now)
  const window = launchWindow(state)
  const following = slot.afterRetry || { round: slot.round + 1, hold: '' }
  return !state.slots.some(other => {
    if (other.lane !== slot.lane) return false
    const next = other === slot ? following : other
    if (!hasPlan(state, next) || next.hold) return false
    const due = nominalDue(state, other, next.round)
    return due !== null && (!other.active || due > time) && due >= time - window && due < time + gap
  })
}

function launchOffer(state, now, { lane, target, kind } = {}) {
  if (state.phase !== 'LIVE') return null
  if (kind !== 'makeup') return state.config.release === 'manual' ? preparePlan(state, now, lane, false) : null
  const counts = laneCounts(state)
  const candidates = state.slots.filter(slot => inLane(slot, lane) && (!target || slot.id === target) &&
    !slot.active && slot.hold && hasPlan(state, slot) && nominalDue(state, slot) !== null &&
    counts[slot.lane - 1] < state.lanes[slot.lane - 1].capacity && safeForMakeup(state, slot, now))
  candidates.sort((a, b) => nominalDue(state, a) - nominalDue(state, b) || a.lane - b.lane || a.position - b.position)
  if (!candidates.length) return null
  const due = nominalDue(state, candidates[0])
  const slots = candidates.filter(slot => {
    const index = slot.lane - 1
    if (nominalDue(state, slot) !== due || counts[index] >= state.lanes[index].capacity) return false
    counts[index]++
    return true
  })
  const starts = [...new Set(slots.filter(slot => state.lanes[slot.lane - 1].anchor === null).map(slot => slot.lane))]
  return makeOffer(state, 'makeup', due, slots, starts)
}

function firstPlan(state, now, entries) {
  if (!entries.length) return null
  const due = entries[0].due
  const slots = entries.filter(entry => entry.due === due)
    .flatMap(entry => entry.slot ? [entry.slot] : startSlots(state, entry.lane).slice(0, state.lanes[entry.lane - 1].capacity))
  return { due: due + state.planOffset, remaining: Math.max(0, due - planNow(state, now)), slots }
}

function nextPlans(state, now) {
  const entries = planEntries(state).filter(entry => entry.slot ? !entry.slot.active : entry.starters.length)
  return {
    all: firstPlan(state, now, entries),
    lanes: state.lanes.map((_, i) => firstPlan(state, now, entries.filter(entry => entry.lane === i + 1)))
  }
}

function warningAt(state, now) {
  if (state.phase !== 'LIVE' || state.config.release !== 'auto' || !state.config.sound) return null
  const time = planNow(state, now)
  const counts = laneCounts(state)
  const next = planEntries(state).find(entry => {
    const index = entry.lane - 1
    return entry.due > time && (entry.slot ? !entry.slot.active : entry.starters.length > 0) &&
      entry.due + state.planOffset >= state.lanes[index].makeupUntil && counts[index] < state.lanes[index].capacity
  })
  return next ? next.due + state.planOffset : null
}

function nextWake(state, now) {
  if (state.phase !== 'LIVE') return null
  const time = planNow(state, now)
  let next = Infinity
  planEntries(state).forEach(entry => {
    const anchorOnly = !entry.slot && !entry.starters.length
    const wake = anchorOnly || entry.due > time || state.config.release === 'auto' ? entry.due : entry.due + MANUAL_WINDOW_MS + 1
    next = Math.min(next, wake)
  })
  return Number.isFinite(next) ? next + state.planOffset : null
}

function classifyDue(state, now, { freeze = false, superseded, onlyLane } = {}) {
  const counts = laneCounts(state)
  const time = planNow(state, now)
  const missed = due => time - due > launchWindow(state) || (freeze && due < time) ||
    (superseded !== undefined && due < superseded)
  let changed = false
  planEntries(state, onlyLane).forEach(({ lane, due, slot, starters }) => {
    if (due > time) return
    const item = state.lanes[lane - 1]
    if (!slot) {
      if (starters.length && missed(due)) {
        item.startMissed = true
        starters.forEach(target => { target.hold = 'missed' })
        changed = true
      }
      return
    }
    if (slot.active) slot.hold = 'previous'
    else if (counts[lane - 1] >= item.capacity) slot.hold = 'capacity'
    else if (due + state.planOffset < item.makeupUntil) slot.hold = 'safety'
    else if (missed(due)) slot.hold = 'missed'
    if (slot.hold) changed = true
  })
  return changed
}

function establishEmptyAnchors(state, now) {
  const time = planNow(state, now)
  let changed = false
  for (const entry of planEntries(state)) {
    if (entry.slot || entry.starters.length || entry.due > time) continue
    const lane = state.lanes[entry.lane - 1]
    lane.anchor = entry.due
    lane.armedFor = null
    changed = true
  }
  return changed
}

function advancePlan(state, slot, now) {
  const next = slot.afterRetry || { round: slot.round + 1, hold: '' }
  slot.round = next.round
  slot.hold = next.hold
  delete slot.afterRetry
  const due = nominalDue(state, slot)
  if (!slot.hold && hasPlan(state, slot) && due !== null && due < planNow(state, now)) slot.hold = 'missed'
  slot.progressRevision = state.revision + 1
}

function releaseBatch(state, offer, clock) {
  const id = state.id + (offer.kind === 'continuation' ? ':continue:' : ':launch:') + ++state.eventNumber
  const time = planNow(state, clock.time)
  offer.starts.forEach(number => {
    const lane = state.lanes[number - 1]
    lane.anchor = time
    lane.armedFor = null
    lane.startMissed = false
  })
  const attempts = offer.slots.map(slot => {
    const planned = nominalDue(state, slot) + state.planOffset
    const attempt = {
      id: id + ':' + slot.id, eventId: id, slotId: slot.id, round: slot.round, planned,
      startedAt: clock.time, startedWall: clock.wall, startSource: clock.mode, epoch: state.epoch,
      deadline: planned + state.config.period
    }
    slot.active = attempt
    advancePlan(state, slot, clock.time)
    const lane = state.lanes[slot.lane - 1]
    lane.lastLaunchAt = Math.max(lane.lastLaunchAt ?? clock.time, clock.time)
    lane.launchRevision = state.revision + 1
    if (offer.kind !== 'plan' && state.config.safety > 0) {
      lane.makeupUntil = Math.max(lane.makeupUntil, clock.time + state.config.safety)
    }
    return attempt
  })
  return { id, at: clock.time, attempts, kind: offer.kind }
}

// Reserve the places that another swimmer can legally take during this touch.
// The caller has already freed the arriving swimmer's place.
function canContinue(session, slot, command, now) {
  const state = session.state
  const at = command.sample.time
  const lane = state.lanes[slot.lane - 1]
  if (command.canContinue !== true) return false
  const intervening = lane.lastLaunchAt > at ||
    (command.laneRevision !== undefined && command.laneRevision !== lane.launchRevision)
  const gap = state.config.safety
  if (intervening && gap) {
    // A later release can hide a closer one. Include swimmers who have already finished.
    const ids = new Set(state.slots.filter(s => s.lane === slot.lane).map(s => s.id))
    const tooClose = a => a && ids.has(a.slotId) && Math.abs(a.startedAt - at) < gap
    if (state.slots.some(s => tooClose(s.active)) || session.records.some(tooClose)) return false
  }
  if ((!intervening && at < lane.makeupUntil) ||
    !safeForMakeup(state, slot, at, intervening ? null : lane.lastLaunchAt)) return false
  const free = lane.capacity - laneCounts(state)[slot.lane - 1]
  if (free <= 0) return false
  let reserved = 0
  for (const other of state.slots) {
    if (other === slot || other.lane !== slot.lane || other.active || !hasPlan(state, other)) continue
    const due = nominalDue(state, other) + state.planOffset
    const makeupAtContact = other.hold && safeForMakeup(state, other, at)
    const ready = other.hold ? makeupAtContact || safeForMakeup(state, other, now)
      : due >= lane.makeupUntil && due >= at - launchWindow(state) && due <= now
    if (ready) {
      reserved++
      const firstAvailable = other.hold ? (makeupAtContact ? at : now) : Math.max(at, due)
      if (reserved >= free || firstAvailable - at < gap) return false
    }
  }
  return true
}

function append(session, attempt, status, extra = {}) {
  const record = { ...attempt, ...extra, status, revision: session.state.revision + 1 }
  session.records.push(record)
  return record
}

function freeze(state, now) {
  if (state.frozenAt !== null) return
  classifyDue(state, now, { freeze: true })
  state.frozenAt = planNow(state, now)
}

function endActive(session, status, clock, retry) {
  const state = session.state
  state.slots.forEach(slot => {
    if (!slot.active) return
    const review = status === 'NEEDS_REVIEW' ? { clockFault: clock.fault || 'unverified-domain' } : {}
    append(session, slot.active, status, { closedAt: clock.time, closedWall: clock.wall, ...review })
    if (retry) {
      slot.afterRetry = { round: slot.round, hold: slot.hold }
      slot.round = slot.active.round
      slot.hold = 'retry'
    }
    slot.active = null
  })
}

function findActive(state, id) {
  return id ? state.slots.find(slot => slot.active && slot.active.id === id) : null
}

function finishTarget(state, lane) {
  let target = null
  state.slots.forEach(slot => {
    if (!inLane(slot, lane) || !slot.active) return
    if (!target || slot.active.startedAt < target.active.startedAt ||
      (slot.active.startedAt === target.active.startedAt && (slot.lane < target.lane ||
        (slot.lane === target.lane && slot.position < target.position)))) target = slot
  })
  return target
}

function history(records) {
  const byAttempt = new Map()
  let firstStartedAt = null
  records.forEach(record => {
    if (Number.isSafeInteger(record.startedAt) && (firstStartedAt === null || record.startedAt < firstStartedAt)) {
      firstStartedAt = record.startedAt
    }
    byAttempt.delete(record.id)
    byAttempt.set(record.id, record)
  })
  const latest = Array.from(byAttempt.values()).reverse()
  const bySlot = new Map()
  const scoresBySlot = new Map()
  const scores = []
  latest.forEach(record => {
    if (!bySlot.has(record.slotId)) bySlot.set(record.slotId, [])
    bySlot.get(record.slotId).push(record)
    if (record.status === 'FINISHED') {
      if (!scoresBySlot.has(record.slotId)) scoresBySlot.set(record.slotId, [])
      scoresBySlot.get(record.slotId).push(record)
      scores.push(record)
    }
  })
  return { bySlot, scores, scoresBySlot, firstStartedAt }
}

function apply(session, command, clock) {
  const state = session.state
  const now = Math.max(state.at, clock.time)
  const revision = state.revision + 1
  const result = { changed: false }
  if (terminal(state) && command.type !== 'CORRECT') return result
  const slot = command.slotId ? state.slots.find(item => item.id === command.slotId) : null
  switch (command.type) {
    case 'ARM': {
      if (clock.fault || !canArm(state, command.lane)) return result
      const due = planNow(state, now) + LEAD_MS
      state.lanes.forEach((item, index) => {
        if ((!command.lane || command.lane === index + 1) && item.anchor === null && item.armedFor === null) item.armedFor = due
      })
      result.changed = true
      break
    }
    case 'WAKE': {
      if (state.phase !== 'LIVE' || clock.fault) return result
      const anchored = establishEmptyAnchors(state, now)
      result.changed = classifyDue(state, now) || anchored
      if (state.config.release !== 'auto') break
      const offer = preparePlan(state, now, null, true)
      if (!offer) break
      classifyDue(state, now, { superseded: offer.due })
      result.launch = releaseBatch(state, offer, clock)
      classifyDue(state, now)
      result.changed = true
      break
    }
    case 'LAUNCH': {
      if (clock.fault) return result
      const offer = launchOffer(state, now, command)
      if (!offer || offer.key !== command.key) return result
      result.launch = releaseBatch(state, offer, clock)
      classifyDue(state, now)
      result.changed = true
      break
    }
    case 'FINISH': {
      const target = findActive(state, command.attemptId)
      const sample = command.sample
      if (!target || clock.fault || !sample || sample.fault || !Number.isSafeInteger(sample.time) ||
        sample.mode !== target.active.startSource || sample.mode !== clock.mode ||
        sample.time < target.active.startedAt || sample.time > clock.time) return result
      result.finish = append(session, target.active, 'FINISHED', {
        finishedAt: sample.time, finishedWall: sample.wall, sampleSource: sample.mode,
        elapsedMs: sample.time - target.active.startedAt, progressRevision: target.progressRevision
      })
      target.active = null
      if (state.phase === 'LIVE') {
        const due = nominalDue(state, target)
        if (hasPlan(state, target) && due !== null && due <= planNow(state, sample.time)) {
          if (!target.hold) target.hold = 'previous'
          if (sample.time >= result.finish.deadline && canContinue(session, target, command, now)) {
            const batch = releaseBatch(state, { kind: 'continuation', starts: [], slots: [target] }, sample)
            result.continued = batch.attempts[0]
          }
        } else if (target.hold === 'previous' && due > planNow(state, sample.time)) {
          // A wake between press and release may have seen the earlier swim still active.
          target.hold = ''
        }
        classifyDue(state, now, { onlyLane: target.lane })
      }
      result.changed = true
      break
    }
    case 'SKIP': {
      const due = slot && nominalDue(state, slot)
      if (clock.fault || due == null || command.round !== slot.round || !hasPlan(state, slot)) return result
      append(session, {
        id: state.id + ':skip:' + revision, slotId: slot.id, round: slot.round, planned: due + state.planOffset
      }, 'SKIPPED', { closedAt: now, missed: !!slot.hold && slot.hold !== 'retry' })
      advancePlan(state, slot, now)
      const lane = state.lanes[slot.lane - 1]
      if (lane.anchor === null) {
        const remaining = state.slots.filter(item => item.lane === slot.lane && hasPlan(state, item))
        if (!remaining.length) lane.armedFor = null
        if (!remaining.some(item => item.round === 1 && firstPosition(state, item))) lane.startMissed = false
      }
      result.changed = true
      break
    }
    case 'CORRECT': {
      const score = history(session.records).scores[0]
      if (!score || score.id !== command.attemptId || score.revision !== command.revision || clock.fault) return result
      const target = state.slots.find(item => item.id === score.slotId)
      const lane = state.lanes[target.lane - 1]
      const canReopen = (state.phase === 'LIVE' || state.phase === 'PAUSED') &&
        score.epoch === state.epoch && !target.active && target.progressRevision === score.progressRevision &&
        lane.launchRevision < score.revision && laneCounts(state)[target.lane - 1] < lane.capacity
      append(session, score, canReopen ? 'UNDONE' : 'VOID', { amendedAt: now, amendsRevision: score.revision })
      if (canReopen) {
        const { id, eventId, slotId, round, planned, startedAt, startedWall, startSource, epoch, deadline } = score
        target.active = { id, eventId, slotId, round, planned, startedAt, startedWall, startSource, epoch, deadline }
      }
      result.correction = canReopen ? 'UNDONE' : 'VOID'
      result.changed = true
      break
    }
    case 'PREFERENCES': {
      const { field, value } = command
      if (!['sound', 'keepAwake'].includes(field) || typeof value !== 'boolean' || state.config[field] === value) return result
      state.config[field] = value
      result.changed = true
      break
    }
    case 'PAUSE':
      if (state.phase !== 'LIVE') return result
      freeze(state, now)
      state.phase = 'PAUSED'
      state.reason = command.reason || 'coach'
      result.changed = true
      break
    case 'INTERRUPT':
      freeze(state, now)
      state.phase = 'INTERRUPTED'
      state.reason = command.reason || 'background'
      result.changed = true
      break
    case 'REVIEW_CLOCK':
    case 'RECALL':
      freeze(state, now)
      if (command.type === 'REVIEW_CLOCK' && state.lanes.some(lane => lane.launchRevision > 0)) {
        state.groupClockUncertain = true
      }
      endActive(session, command.type === 'RECALL' ? 'ABORTED' : 'NEEDS_REVIEW', clock, true)
      state.phase = command.type === 'RECALL' ? 'RECALLED' : 'INTERRUPTED'
      state.reason = command.reason || (command.type === 'RECALL' ? 'recall' : 'clock')
      state.epoch++
      result.changed = true
      break
    case 'RESUME':
      if (state.phase === 'LIVE' || state.frozenAt === null || clock.fault) return result
      state.planOffset = now - state.frozenAt
      state.phase = 'LIVE'
      state.reason = ''
      state.frozenAt = null
      result.changed = true
      break
    case 'END':
      freeze(state, now)
      endActive(session, 'ABORTED', clock, false)
      state.phase = 'ENDED'
      state.reason = ''
      state.endedAt = now
      state.endedWall = clock.wall
      result.changed = true
      break
  }
  if (result.changed) {
    state.revision = revision
    state.at = now
  }
  return result
}

function slotStatus(state, slot, now) {
  if (slot.active) return now >= slot.active.deadline ? 'OVERDUE' : 'RUNNING'
  if (!hasPlan(state, slot)) return 'FINISHED'
  if (terminal(state)) return 'STOPPED'
  if (slot.hold === 'previous') return 'HELD_BY_PREV'
  if (slot.hold) return 'HELD'
  const due = nominalDue(state, slot)
  return due !== null && due - planNow(state, now) <= LEAD_MS ? 'COUNTDOWN' : 'WAITING'
}

function missedRound(state, slot, round, now) {
  const due = nominalDue(state, slot, round)
  if (round === slot.round && slot.hold && slot.hold !== 'retry') return true
  return due !== null && due < planNow(state, now)
}

module.exports = {
  LEAD_MS, apply, canArm, createSession, findActive, finishTarget, hasPlan, history, laneCounts,
  launchOffer, launchWindow, missedRound, nextPlans, nextWake, nominalDue, planNow, slotId, slotStatus, terminal, validateConfig, warningAt
}
