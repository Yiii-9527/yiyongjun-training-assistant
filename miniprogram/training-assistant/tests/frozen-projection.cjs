const Engine = require('./frozen-engine.cjs')
const { clockText } = require('../pages/session/projection')

const STATUS = {
  WAITING: '未出发', COUNTDOWN: '计划待发', RUNNING: '游进中', OVERDUE: '超时',
  FINISHED: '已到边', LATE: '超时完成', STOPPED: '未出发', HELD_BY_PREV: '前趟未到边', HELD: '待补发',
  SKIPPED: '已跳过', ABORTED: '主动中止', NEEDS_REVIEW: '待复核', VOID: '已作废', UNDONE: '已撤销'
}
const PHASE = { LIVE: '训练中', PAUSED: '排程暂停', INTERRUPTED: '待确认恢复', RECALLED: '已召回' }
const HOLD_HINTS = {
  previous: '到边后按本道空位和安全间隔接续。', capacity: '并发位已满，空出位置后可补发。',
  missed: '已错过原计划。', retry: '可补发重游本趟。', safety: '请等待泳道发令安全间隔。'
}
const TONE = { RUNNING: 'live', OVERDUE: 'overdue', LATE: 'late', FINISHED: 'recorded',
  HELD: 'missed', HELD_BY_PREV: 'missed', ABORTED: 'missed', NEEDS_REVIEW: 'missed' }
const AUDIO = { failed: '发令音未确认', muted: '声音关闭 · 请现场发令', pending: '正在播放发令音',
  playing: '发令音已播放', confirmed: '现场发令已确认', expired: '本批发令音操作已到期' }

function scoreText(ms) {
  return (Math.round(ms / 10) / 100).toFixed(2) + ' s'
}

function qualified(slot, names) {
  return slot.lane + '道 ' + slot.position + '号' + (names && slot.person ? ' · ' + slot.person.name : '')
}

function launchAction(state, now, settings, options = {}) {
  if (!settings.canLaunch) return null
  const offer = Engine.launchOffer(state, now, options)
  if (!offer && !options.kind && Engine.canArm(state, options.lane)) {
    return { kind: 'arm', key: [state.id, 'arm', options.lane, state.epoch, state.planOffset].join('|'),
      lane: options.lane, slotId: '', label: '准备本道' }
  }
  return offer ? {
    kind: offer.kind, key: offer.key, lane: offer.slots[0].lane, slotId: offer.slots[0].id,
    label: (offer.kind === 'makeup' ? '补发 ' : '发令 ') + offer.slots[0].position + '号' +
      (offer.slots.length > 1 ? '等' + offer.slots.length + '人' : '')
  } : null
}

function recordStatus(record) {
  return record.status === 'FINISHED' && record.finishedAt >= record.deadline ? 'LATE' : record.status
}

function recordLabel(record) {
  if (record.status === 'SKIPPED') return (record.missed ? '错过发令' : '未出发') + ' · 已跳过'
  return STATUS[recordStatus(record)] || record.status
}

function renderRecord(record, slot, names) {
  const hasScore = Number.isSafeInteger(record.elapsedMs)
  return {
    id: record.id, revision: record.revision, round: record.round, name: qualified(slot, names),
    status: recordLabel(record), late: recordStatus(record) === 'LATE', valid: record.status === 'FINISHED', hasScore,
    score: hasScore ? scoreText(record.elapsedMs) : '—'
  }
}

function swimDisplay(state, slot, now, settings) {
  const feedback = settings.continuations?.get(slot.id)
  const status = Engine.slotStatus(state, slot, now)
  const caption = '第 ' + slot.active.round + ' 趟 · ' + STATUS[status]
  return {
    status, caption, padCaption: caption, tone: TONE[status], padTone: TONE[status],
    detail: clockText(settings.zeroAttempt === slot.active.id ? 0 : now - slot.active.startedAt, true),
    feedback: feedback?.id === slot.active.id && now < feedback.until ? feedback.text : '',
    aria: qualified(slot, settings.names) + ' ' + caption + (settings.canFinish ? ' 到边' : '')
  }
}

function slotView(state, slot, index, now, settings) {
  const records = index.bySlot.get(slot.id) || []
  const round = slot.active?.round ?? Math.min(slot.round, state.config.rounds)
  // A later finish of an earlier swim can follow a skip in the record log.
  const settled = !slot.active && (!Engine.hasPlan(state, slot) || Engine.terminal(state) || slot.hold === 'retry')
  const outcome = settled ? records.find(record => record.round === round) : null
  const last = records[0]
  let status = Engine.slotStatus(state, slot, now)
  if (settled) status = outcome ? recordStatus(outcome) : 'STOPPED'
  else if (!slot.active && status === 'HELD_BY_PREV') status = 'HELD'
  const caption = '第 ' + round + ' 趟 · ' + (outcome ? recordLabel(outcome) : STATUS[status])
  const attemptId = settings.canFinish && slot.active ? slot.active.id : ''
  const score = last?.status === 'FINISHED' ? scoreText(last.elapsedMs) : ''
  const lastText = last ? '第 ' + last.round + ' 趟 · ' + recordLabel(last) : ''
  return {
    id: slot.id, position: slot.position, name: settings.names && slot.person ? slot.person.name : '',
    round, status, caption, lastText, attemptId, tone: TONE[status] || 'idle',
    padTone: !slot.active && last ? TONE[recordStatus(last)] || 'idle' : TONE[status] || 'idle',
    padCaption: !slot.active && last ? lastText : caption,
    detail: score, feedback: '', key: attemptId ? attemptId + '/' + (last?.revision || 0) : '',
    aria: qualified(slot, settings.names) + ' ' + caption,
    ...(slot.active ? swimDisplay(state, slot, now, settings) : {})
  }
}

function roundText(rounds) {
  const low = Math.min(...rounds)
  const high = Math.max(...rounds)
  return '第 ' + low + (low === high ? '' : '–' + high) + ' 趟'
}

function collectRun(state, cache) {
  if (cache.state !== state) {
    cache.padOrder = cache.state ? [] : cache.padOrder || []
    cache.state = state
    cache.actionVersion = 0
    cache.lanes = []
    cache.panelLaunch = null
    cache.byLane = state.lanes.map(() => [])
    cache.laneNumbers = state.lanes.map((_, i) => i + 1)
    cache.slots = new Map()
    state.slots.forEach(slot => {
      cache.byLane[slot.lane - 1].push(slot)
      cache.slots.set(slot.id, slot)
    })
    cache.revision = null
  }
  if (cache.revision === state.revision) return
  cache.revision = state.revision
  cache.boundaries = new Set()
  if (state.phase === 'LIVE') {
    state.lanes.forEach(lane => {
      if (lane.lastLaunchAt !== null) cache.boundaries.add(lane.lastLaunchAt + state.config.safety)
    })
    for (const slot of state.slots) {
      if (!Engine.hasPlan(state, slot)) continue
      // A held swimmer's makeup is constrained by their following plan, not the held deadline.
      const following = slot.afterRetry || { round: slot.round + 1, hold: '' }
      if (slot.hold && (!state.config.safety || following.hold || !Engine.hasPlan(state, following))) continue
      const nominal = Engine.nominalDue(state, slot, slot.hold ? following.round : slot.round)
      if (nominal === null) continue
      const due = nominal + state.planOffset
      for (const at of [due - Engine.LEAD_MS, due, due + Engine.launchWindow(state) + 1, due - state.config.safety + 1]) {
        cache.boundaries.add(at)
      }
    }
  }
  cache.plans = Engine.nextPlans(state, state.at)
  cache.active = cache.byLane.map(group => group.filter(slot => slot.active))
  cache.held = cache.byLane.map(group => group.filter(slot => slot.hold && Engine.hasPlan(state, slot)).length)
  const activeRounds = cache.active.flat().map(slot => slot.active.round)
  cache.pending = state.slots.some(slot => Engine.hasPlan(state, slot))
  const rounds = activeRounds.length ? activeRounds : state.slots.filter(slot => Engine.hasPlan(state, slot)).map(slot => slot.round)
  cache.roundText = roundText(rounds.length ? rounds : [state.config.rounds])
  cache.next = cache.laneNumbers.map((number, i) => {
    const plan = cache.plans.lanes[i]
    if (state.phase !== 'LIVE') return PHASE[state.phase] || '排程已结束'
    if (plan?.slots.length) return '下次计划 · ' + roundText(plan.slots.map(slot => slot.round))
    if (cache.held[i]) return '有趟次待补发'
    if (Engine.canArm(state, number)) return '等待本道发令'
    return '暂无待发计划'
  })
}

// Positions are recycled only for a newly active swimmer. A finish leaves every target in place.
function finishPads(group, capacity, active, previous) {
  const order = previous ? previous.slice() : group.slice(0, capacity).map(slot => slot.position - 1)
  const activePositions = new Set(active.map(slot => slot.position - 1))
  activePositions.forEach(index => {
    if (order.includes(index)) return
    const free = order.findIndex(position => !activePositions.has(position))
    if (free >= 0) order[free] = index
  })
  return order
}

function currentCue(signal, id, now) {
  return !!id && signal?.id === id && now >= signal.at && now - signal.at < 4500
}

function projectCue(state, cache, signal, now, settings) {
  const plan = cache.plans.all
  const recent = currentCue(signal, signal?.id, now)
  const remaining = plan ? Math.max(0, plan.due - (Engine.planNow(state, now) + state.planOffset)) : 0
  let title = state.phase === 'RECALLED' ? '确认后可手动补发' : state.phase === 'INTERRUPTED'
    ? '请确认后继续排程' : cache.active.some(group => group.length) ? '已发人员仍可到边' : '等待继续排程'
  let time = ''
  if (state.phase === 'LIVE') {
    title = PHASE.LIVE
    if (recent && now - signal.at < 900) title = '已发令'
    else if (plan && remaining > 0) {
      const first = plan.slots.some(slot => state.lanes[slot.lane - 1].anchor === null)
      title = remaining > Engine.LEAD_MS ? '距下次计划' : first ? '首发倒计时' : '发令倒计时'
      time = clockText(remaining, remaining <= Engine.LEAD_MS)
    } else if (recent) title = '已发令'
    else if (plan && state.config.release === 'manual') title = '等待计划发令'
    else if (cache.next.includes('有趟次待补发')) title = '有趟次待处理'
    else if (!plan && !cache.active.some(group => group.length)) title = cache.pending ? '等待泳道发令' : '趟次已处理'
  }
  if (cache.signal !== signal || cache.signalNames !== settings.names || cache.signalRevision !== state.revision) {
    cache.signal = signal
    cache.signalNames = settings.names
    cache.signalRevision = state.revision
    cache.cueGroups = signal ? Object.entries(signal.groups).map(([lane, ids]) => ({
      lane, text: lane + ' 道 · ' + ids.map(id => {
        const slot = cache.slots.get(id)
        return slot.position + '号' + (settings.names && slot.person ? ' ' + slot.person.name : '')
      }).join('、')
    })) : []
  }
  return {
    phase: PHASE[state.phase], roundText: cache.roundText, title, time, groups: cache.cueGroups,
    id: signal?.id || '', note: signal ? AUDIO[signal.status] : '',
    replay: recent && settings.canLaunch && state.config.sound && signal.status === 'failed',
    confirm: recent && settings.canLaunch && ['failed', 'muted'].includes(signal.status)
  }
}

function groupClock(state, first, now) {
  if (first === null) return '00:00.00'
  if (state.groupClockUncertain || now < first) return '待复核'
  return clockText(now - first, true)
}

function laneActions(state, group, lane, people, now, settings) {
  const candidate = Engine.finishTarget(state, lane)
  const release = launchAction(state, now, settings, { lane }) ||
    launchAction(state, now, settings, { lane, kind: 'makeup' })
  if (candidate) {
    const person = people[candidate.position - 1]
    return {
      main: { kind: 'finish', key: person.key, lane, slotId: candidate.id, position: candidate.position, attemptId: person.attemptId,
        label: candidate.position + '号到边', disabled: !person.attemptId },
      alternate: release
    }
  }
  const remaining = group.some(slot => Engine.hasPlan(state, slot))
  const label = !remaining ? '已完成' : state.phase !== 'LIVE' ? '排程暂停'
    : !settings.canLaunch ? '待核验' : state.config.release === 'auto' ? '自动等待' : '等待计划'
  return { main: release || { kind: '', key: '', lane, slotId: '', label, disabled: true }, alternate: null }
}

function versionAction(cache, action, old) {
  if (!action) return null
  action.version = old && old.kind === action.kind && old.key === action.key ? old.version : ++cache.actionVersion
  return action
}

function projectRun(session, index, now, settings, cache = {}) {
  const state = session.state
  collectRun(state, cache)
  cache.nextBoundary = Infinity
  for (const at of cache.boundaries) if (at > now && at < cache.nextBoundary) cache.nextBoundary = at
  cache.first = index.firstStartedAt
  const previous = cache.lanes || []
  const lanes = cache.byLane.map((group, i) => {
    const active = cache.active[i]
    let overdue = 0
    active.forEach(slot => {
      if (cache.first === null || slot.active.startedAt < cache.first) cache.first = slot.active.startedAt
      if (now >= slot.active.deadline) overdue++
    })
    const order = finishPads(group, state.lanes[i].capacity, active, cache.padOrder[i])
    cache.padOrder[i] = order
    const people = group.map((slot, j) => {
      const person = slotView(state, slot, index, now, settings)
      const old = previous[i]?.people[j]
      if (slot.active && old?.attemptId === slot.active.id && settings.hiddenPads?.size &&
        settings.hiddenPads.has('timer-pad-' + (i + 1) + '-' + order.indexOf(j))) person.detail = old.detail
      return person
    })
    const { main, alternate } = laneActions(state, group, i + 1, people, now, settings)
    return {
      number: i + 1, main: versionAction(cache, main, previous[i]?.main),
      alternate: versionAction(cache, alternate, previous[i]?.alternate),
      people, pads: order.map((index, place) => ({ place, index })),
      header: { next: cache.next[i], active: active.length, held: cache.held[i], overdue }
    }
  })
  cache.lanes = lanes
  const limit = settings.recentLimit || 1
  if (cache.index !== index || cache.recentNames !== settings.names || cache.limit !== limit) {
    cache.index = index
    cache.recentNames = settings.names
    cache.limit = limit
    cache.recent = index.scores.slice(0, limit).map(record => renderRecord(record, cache.slots.get(record.slotId), settings.names))
  }
  const selected = cache.slots.get(settings.slotPanel)
  const slotLaunch = selected ? launchAction(state, now, settings, { target: selected.id, kind: 'makeup' }) : null
  cache.panelLaunch = versionAction(cache, slotLaunch, cache.panelLaunch)
  const selectedPlan = selected && Engine.hasPlan(state, selected)
  const slotPanel = selected ? {
    title: qualified(selected, settings.names), nextRound: selectedPlan ? selected.round : null,
    skip: settings.canSkip && selectedPlan && Engine.nominalDue(state, selected) !== null,
    id: selected.id, launch: slotLaunch,
    hint: !selectedPlan ? '已处理全部趟次。' : slotLaunch ? '当前可手动补发。' : !selected.active && selected.hold && settings.canLaunch
      ? '等待泳道空位和安全间隔。' : HOLD_HINTS[selected.hold] || '',
    choices: cache.byLane[selected.lane - 1].map(slot => ({ id: slot.id, name: qualified(slot, settings.names) }))
  } : null
  const paused = state.phase !== 'LIVE'
  return {
    lanes, sessionId: state.id, groupTime: groupClock(state, cache.first, now), groupReady: cache.first === null, recent: cache.recent, moreScores: index.scores.length > limit, slotPanel,
    cue: projectCue(state, cache, settings.signal, now, settings),
    runSettings: { sound: state.config.sound, keepAwake: state.config.keepAwake, editable: settings.canResume },
    control: { paused,
      canManage: settings.names && settings.canFinish, pauseDisabled: !settings.canPause || (paused && !settings.canResume) }
  }
}

// A display beat edits only live clocks and time-dependent labels in the last published view.
function displayPatch(state, cache, view, now, settings) {
  const patch = {}
  function update(object, field, value, prefix = '') {
    if (object[field] === value) return
    object[field] = value
    patch[prefix + field] = value
  }
  update(view, 'groupTime', groupClock(state, cache.first, now))
  cache.active.forEach((active, i) => {
    let overdue = 0
    for (const slot of active) {
      const j = slot.position - 1
      const person = view.lanes[i].people[j]
      const prefix = 'lanes[' + i + '].people[' + j + '].'
      const late = now >= slot.active.deadline
      if (late) overdue++
      if (settings.hiddenPads?.size && settings.hiddenPads.has('timer-pad-' + (i + 1) + '-' + cache.padOrder[i].indexOf(j))) continue
      if (late !== (person.status === 'OVERDUE')) {
        const display = swimDisplay(state, slot, now, settings)
        for (const field of Object.keys(display)) update(person, field, display[field], prefix)
      } else {
        update(person, 'detail', clockText(now - slot.active.startedAt, true), prefix)
        if (person.feedback && now >= settings.continuations.get(slot.id).until) update(person, 'feedback', '', prefix)
      }
    }
    update(view.lanes[i].header, 'overdue', overdue, 'lanes[' + i + '].header.')
  })
  const cue = projectCue(state, cache, settings.signal, now, settings)
  for (const field of Object.keys(cue)) update(view.cue, field, cue[field], 'cue.')
  return patch
}

function resultRows(state, slot, records, settings) {
  const rows = []
  const byRound = new Map()
  records.forEach(record => {
    if (record.round > settings.resultLimit) return
    if (!byRound.has(record.round)) byRound.set(record.round, [])
    byRound.get(record.round).push(record)
  })
  for (let round = 1; round <= Math.min(state.config.rounds, settings.resultLimit); round++) {
    const entries = byRound.get(round)
    if (entries) rows.push(...entries.map(record => renderRecord(record, slot, settings.names)))
    else rows.push({
      id: slot.id + '/round/' + round, round, score: '—',
      status: Engine.missedRound(state, slot, round, state.endedAt) ? '错过发令' : '未出发'
    })
  }
  return rows
}

function projectResults(session, index, settings) {
  const state = session.state
  const lanes = state.lanes.map((_, i) => ({
    number: i + 1, open: i + 1 === settings.resultLane, completed: 0, planned: 0, people: []
  }))
  state.slots.forEach(slot => {
    const lane = lanes[slot.lane - 1]
    const completed = index.scoresBySlot.get(slot.id)?.length || 0
    lane.completed += completed
    lane.planned += state.config.rounds
    if (!lane.open) return
    const open = slot.id === settings.resultSlot
    lane.people.push({
      id: slot.id, position: slot.position, name: settings.names && slot.person ? slot.person.name : '', completed, planned: state.config.rounds, open,
      more: open && state.config.rounds > settings.resultLimit,
      rows: open ? resultRows(state, slot, index.bySlot.get(slot.id) || [], settings) : []
    })
  })
  return {
    lanes, completed: index.scores.length, planned: state.slots.length * state.config.rounds,
    rounds: state.config.rounds, distance: state.config.distance, swimmers: state.slots.length
  }
}

module.exports = { clockText, currentCue, displayPatch, projectRun, projectResults, qualified, renderRecord, scoreText }
