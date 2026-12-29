const { resolveLaneSetSpec } = require('./drill-config')

const PRIORITY_RANK = Object.freeze({
  P0_GO: 0,
  P0_TICK: 1,
  P1_GO: 2,
  P1_TICK: 3,
  P2_END: 4,
  P2_READY: 5,
  P3_ANNOUNCE: 6
})

const MAX_MISSED_SAFETY = 100000
const SILENCE_PRE_GO_MS = 3000
const SILENCE_POST_GO_MS = 600

function plannedStartMs(anchorMs, periodMs, staggerMs, round, slotNo) {
  return anchorMs + (round - 1) * periodMs + (slotNo - 1) * staggerMs
}

function plannedDeadlineMs(anchorMs, periodMs, staggerMs, round, slotNo) {
  return plannedStartMs(anchorMs, periodMs, staggerMs, round, slotNo) + periodMs
}

function computeNetResult(sampleMs, plannedStart, periodMs, effectiveStart = plannedStart) {
  const actualStart = Number.isSafeInteger(effectiveStart) ? Math.max(plannedStart, effectiveStart) : plannedStart
  const deadlineMs = plannedStart + periodMs
  const netMs = sampleMs - actualStart
  const overtimeMs = Math.max(0, sampleMs - deadlineMs)
  return {
    netMs,
    overtimeMs,
    isLate: sampleMs > deadlineMs
  }
}

function lanePlannedEndMs(anchorMs, spec) {
  if (!spec || spec.repetitions === null) return null
  return anchorMs + spec.repetitions * spec.periodMs + (spec.swimmerCount - 1) * spec.staggerMs
}

function groupPlannedEndMs(state, setIndex) {
  const config = state.config
  let maxEnd = 0
  for (let i = 0; i < state.lanes.length; i++) {
    const lane = state.lanes[i]
    if (lane.setIndex !== setIndex) continue
    const spec = resolveLaneSetSpec(config, setIndex, lane.laneNo)
    const endMs = lanePlannedEndMs(lane.setAnchorMs, spec)
    if (endMs === null) return null
    if (endMs > maxEnd) maxEnd = endMs
  }
  return maxEnd > 0 ? maxEnd : null
}

function checkMissedRoundsOverflow(anchorMs, spec, completedRound, slotNo, sampleMs) {
  if (!spec || spec.periodMs <= 0 || !Number.isFinite(sampleMs)) {
    return { overflow: false, missedCount: 0 }
  }
  const firstRoundStart = anchorMs + (slotNo - 1) * spec.staggerMs
  const nextRoundCandidate = completedRound + 1
  if (sampleMs <= firstRoundStart) return { overflow: false, missedCount: 0 }
  const nextDeadlineMs = plannedDeadlineMs(anchorMs, spec.periodMs, spec.staggerMs, nextRoundCandidate, slotNo)
  if (sampleMs < nextDeadlineMs) return { overflow: false, missedCount: 0 }
  const lastFullyPassedRound = Math.floor((sampleMs - firstRoundStart) / spec.periodMs)
  const upperBound = spec.repetitions !== null ? Math.min(lastFullyPassedRound, spec.repetitions) : lastFullyPassedRound
  const missedCount = Math.max(0, upperBound - completedRound)
  return { overflow: missedCount > MAX_MISSED_SAFETY, missedCount }
}

function missedRoundsAfterLateFinish(anchorMs, spec, completedRound, slotNo, sampleMs) {
  const firstRoundStart = anchorMs + (slotNo - 1) * spec.staggerMs
  const nextRoundCandidate = completedRound + 1
  if (!spec || spec.periodMs <= 0 || sampleMs <= firstRoundStart) {
    return {
      missedRounds: [],
      nextRound: spec && spec.repetitions !== null && nextRoundCandidate > spec.repetitions ? null : nextRoundCandidate,
      overflow: false
    }
  }
  const nextDeadlineMs = plannedDeadlineMs(anchorMs, spec.periodMs, spec.staggerMs, nextRoundCandidate, slotNo)
  if (sampleMs < nextDeadlineMs) {
    return {
      missedRounds: [],
      nextRound: spec && spec.repetitions !== null && nextRoundCandidate > spec.repetitions ? null : nextRoundCandidate,
      overflow: false
    }
  }
  const lastFullyPassedRound = Math.floor((sampleMs - firstRoundStart) / spec.periodMs)
  const upperBound = spec.repetitions !== null ? Math.min(lastFullyPassedRound, spec.repetitions) : lastFullyPassedRound
  const missedCount = Math.max(0, upperBound - completedRound)
  if (missedCount > MAX_MISSED_SAFETY) {
    return { missedRounds: [], nextRound: null, overflow: true, missedCount }
  }
  const missedRounds = []
  if (upperBound > completedRound) {
    for (let r = completedRound + 1; r <= upperBound; r++) {
      const deadline = plannedDeadlineMs(anchorMs, spec.periodMs, spec.staggerMs, r, slotNo)
      if (sampleMs >= deadline) missedRounds.push(r)
    }
  }
  const candidateNext = missedRounds.length
    ? missedRounds[missedRounds.length - 1] + 1
    : nextRoundCandidate
  const nextRound = spec.repetitions !== null && candidateNext > spec.repetitions ? null : candidateNext
  return { missedRounds, nextRound, overflow: false }
}

function isLaneAudible(config, focusLaneNo, laneNo) {
  if (config.staggerCueMode === 'silent') return false
  return config.multiLaneSoundPolicy === 'all' || laneNo === focusLaneNo
}

function shouldEmitWaveTicks(cueMode, isFirstWave) {
  if (cueMode === 'countdown_all') return true
  if (cueMode === 'countdown_first_wave') return isFirstWave
  return false
}

function pushIfInRange(events, event, fromExclusiveMs, toInclusiveMs) {
  if (event.atMs > fromExclusiveMs && event.atMs <= toInclusiveMs) {
    events.push(event)
  }
}

function collectPrepEvents(state, fromExclusiveMs, toInclusiveMs, events) {
  const { config, focusLaneNo, prepDurationMs } = state
  if (!prepDurationMs || prepDurationMs <= 0) return
  const silent = config.staggerCueMode === 'silent'
  const laneNo = focusLaneNo
  if (config.readyCue) {
    pushIfInRange(events, {
      atMs: 0,
      kind: 'ready',
      assetKind: 'ready',
      rank: PRIORITY_RANK.P2_READY,
      audible: !silent,
      laneNo,
      setIndex: 0,
      round: 0,
      waveNo: 0
    }, fromExclusiveMs, toInclusiveMs)
  }
  if (shouldEmitWaveTicks(config.staggerCueMode, true)) {
    const offsets = config.readyCue && prepDurationMs <= 3000 ? [2000, 1000] : [3000, 2000, 1000]
    for (const offset of offsets) {
      const tickMs = prepDurationMs - offset
      if (tickMs < 0) continue
      pushIfInRange(events, {
        atMs: tickMs,
        kind: 'countdown_tick',
        assetKind: 'start',
        rank: PRIORITY_RANK.P0_TICK,
        audible: !silent,
        countdownSec: offset / 1000,
        laneNo,
        setIndex: 0,
        round: 1,
        waveNo: 1
      }, fromExclusiveMs, toInclusiveMs)
    }
  }
}

function collectLaneEvents(state, lane, fromExclusiveMs, toInclusiveMs, events) {
  const config = state.config
  const audible = isLaneAudible(config, state.focusLaneNo, lane.laneNo)
  const silent = config.staggerCueMode === 'silent'

  if (lane.lanePhase === 'RESTING') {
    if (lane.restEndMs !== null && lane.setIndex < config.sets.length - 1) {
      const restDuration = lane.restStartMs !== null ? lane.restEndMs - lane.restStartMs : 0
      const nextSetIndex = lane.setIndex + 1
      if (config.readyCue && restDuration > 3000 && lane.restStartMs !== null) {
        pushIfInRange(events, {
          atMs: lane.restEndMs - 4000 >= lane.restStartMs + 1000 ? lane.restEndMs - 4000 : lane.restStartMs + 1000,
          kind: 'ready',
          assetKind: 'ready',
          rank: PRIORITY_RANK.P2_READY,
          audible,
          laneNo: lane.laneNo,
          setIndex: nextSetIndex,
          round: 0,
          waveNo: 0
        }, fromExclusiveMs, toInclusiveMs)
      }
      if (shouldEmitWaveTicks(config.staggerCueMode, true)) {
        for (const offset of [3000, 2000, 1000]) {
          const tickMs = lane.restEndMs - offset
          if (lane.restStartMs !== null && tickMs <= lane.restStartMs) continue
          pushIfInRange(events, {
            atMs: tickMs,
            kind: 'countdown_tick',
            assetKind: 'start',
            rank: PRIORITY_RANK.P0_TICK,
            audible: audible && !silent,
            countdownSec: offset / 1000,
            laneNo: lane.laneNo,
            setIndex: nextSetIndex,
            round: 1,
            waveNo: 1
          }, fromExclusiveMs, toInclusiveMs)
        }
      }
    }
    return
  }

  if (lane.lanePhase !== 'ACTIVE') return
  const spec = resolveLaneSetSpec(config, lane.setIndex, lane.laneNo)
  if (!spec) return

  const periodMs = spec.periodMs
  const staggerMs = spec.staggerMs
  const waveCount = staggerMs > 0 ? spec.swimmerCount : 1
  const maxStagger = (waveCount - 1) * staggerMs

  // Compute tight round window covering (fromExclusiveMs - maxStagger, toInclusiveMs + 3000]
  const minStart = fromExclusiveMs - maxStagger
  const maxStart = toInclusiveMs + SILENCE_PRE_GO_MS
  const firstRound = Math.max(1, Math.floor((minStart - lane.setAnchorMs) / periodMs) + 1)
  let lastRound = Math.max(1, Math.floor((maxStart - lane.setAnchorMs) / periodMs) + 1)
  if (spec.repetitions !== null) lastRound = Math.min(lastRound, spec.repetitions)

  for (let r = firstRound; r <= lastRound; r++) {
    for (let waveNo = 1; waveNo <= waveCount; waveNo++) {
      const goMs = plannedStartMs(lane.setAnchorMs, periodMs, staggerMs, r, waveNo)
      const isFirstWave = waveNo === 1
      const goRank = isFirstWave ? PRIORITY_RANK.P0_GO : PRIORITY_RANK.P1_GO
      const tickRank = isFirstWave ? PRIORITY_RANK.P0_TICK : PRIORITY_RANK.P1_TICK

      // Avoid duplicating initial prep countdown ticks which collectPrepEvents / RESTING already emit.
      const isInitialSetStart = r === 1 && isFirstWave
      if (!isInitialSetStart && shouldEmitWaveTicks(config.staggerCueMode, isFirstWave)) {
        for (const offset of [3000, 2000, 1000]) {
          const tickMs = goMs - offset
          if (tickMs < lane.setAnchorMs) continue
          pushIfInRange(events, {
            atMs: tickMs,
            kind: 'countdown_tick',
            assetKind: 'start',
            rank: tickRank,
            audible: audible && !silent,
            countdownSec: offset / 1000,
            laneNo: lane.laneNo,
            setIndex: lane.setIndex,
            round: r,
            waveNo
          }, fromExclusiveMs, toInclusiveMs)
        }
      }

      pushIfInRange(events, {
        atMs: goMs,
        kind: 'go',
        assetKind: 'long',
        rank: goRank,
        audible: audible && !silent,
        laneNo: lane.laneNo,
        setIndex: lane.setIndex,
        round: r,
        waveNo
      }, fromExclusiveMs, toInclusiveMs)
    }
  }

  // Set/session end short-whistles cue.
  if (spec.repetitions !== null && lane.endWhistleFiredForSet !== lane.setIndex) {
    const endMs = config.setSyncMode === 'synchronized'
      ? groupPlannedEndMs(state, lane.setIndex)
      : lanePlannedEndMs(lane.setAnchorMs, spec)
    if (endMs !== null) {
      const isFinalSet = lane.setIndex >= config.sets.length - 1
      pushIfInRange(events, {
        atMs: endMs,
        kind: isFinalSet ? 'session_end' : 'set_end',
        assetKind: 'shorts',
        rank: PRIORITY_RANK.P2_END,
        audible: audible && !silent,
        laneNo: lane.laneNo,
        setIndex: lane.setIndex,
        round: spec.repetitions,
        waveNo: waveCount
      }, fromExclusiveMs, toInclusiveMs)
    }
  }
}

function collectDueAudioEvents(state, fromExclusiveMs, toInclusiveMs) {
  if (!state || !state.config || toInclusiveMs <= fromExclusiveMs) return []
  const events = []
  if (state.phase === 'PREPARING' || fromExclusiveMs < state.prepDurationMs) {
    collectPrepEvents(state, fromExclusiveMs, toInclusiveMs, events)
  }
  for (let i = 0; i < state.lanes.length; i++) {
    collectLaneEvents(state, state.lanes[i], fromExclusiveMs, toInclusiveMs, events)
  }
  events.sort((a, b) => a.atMs - b.atMs || a.rank - b.rank || a.laneNo - b.laneNo || a.waveNo - b.waveNo)
  return events
}

function findNextAudibleEventMs(state, afterMs) {
  if (!state || !state.config || state.config.staggerCueMode === 'silent') return Infinity
  let maxHorizon = 15000
  for (let i = 0; i < state.lanes.length; i++) {
    const lane = state.lanes[i]
    if (lane.lanePhase === 'RESTING' && lane.restEndMs !== null) {
      maxHorizon = Math.max(maxHorizon, lane.restEndMs - afterMs + 5000)
    } else if (lane.lanePhase === 'ACTIVE') {
      const spec = resolveLaneSetSpec(state.config, lane.setIndex, lane.laneNo)
      if (spec) {
        const span = spec.periodMs * 2 + spec.swimmerCount * spec.staggerMs + 5000
        maxHorizon = Math.max(maxHorizon, span)
      }
    }
  }
  const events = collectDueAudioEvents(state, afterMs, afterMs + maxHorizon)
  for (let i = 0; i < events.length; i++) {
    if (events[i].audible) return events[i].atMs
  }
  return Infinity
}

function isInCountdownSilenceZone(state, activeMs) {
  if (!state || !state.config || state.config.staggerCueMode === 'silent') return false
  const events = collectDueAudioEvents(
    state,
    Math.max(-1, activeMs - SILENCE_POST_GO_MS),
    activeMs + SILENCE_PRE_GO_MS
  )
  for (let i = 0; i < events.length; i++) {
    const ev = events[i]
    if (!ev.audible) continue
    if (ev.kind === 'go') {
      if (activeMs >= ev.atMs - SILENCE_PRE_GO_MS && activeMs <= ev.atMs + SILENCE_POST_GO_MS) {
        return true
      }
    } else if (ev.kind === 'countdown_tick' && ev.atMs <= activeMs + 1000 && ev.atMs >= activeMs - 500) {
      return true
    } else if ((ev.kind === 'set_end' || ev.kind === 'session_end') &&
      activeMs >= ev.atMs - 1000 && activeMs <= ev.atMs + 1200) {
      return true
    }
  }
  return false
}

function formatDurationMs(ms, fractions = true) {
  const safe = Number.isFinite(ms) ? Math.trunc(ms) : 0
  const neg = safe < 0
  const abs = Math.abs(safe)
  const centis = Math.floor(abs / 10)
  const totalSec = Math.floor(centis / 100)
  const hours = Math.floor(totalSec / 3600)
  const minutes = Math.floor(totalSec / 60) % 60
  const seconds = totalSec % 60
  const cs = String(centis % 100).padStart(2, '0')
  const body = hours > 0
    ? `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
    : `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
  return (neg ? '-' : '') + body + (fractions ? '.' + cs : '')
}

function formatScoreMs(ms, fractions = true) {
  const safe = Number.isFinite(ms) ? ms : 0
  const neg = safe < 0
  const abs = Math.abs(safe)
  const centis = Math.round(abs / 10)
  const totalSec = Math.floor(centis / 100)
  const hours = Math.floor(totalSec / 3600)
  const minutes = Math.floor(totalSec / 60) % 60
  const seconds = totalSec % 60
  const cs = String(centis % 100).padStart(2, '0')
  const body = hours > 0
    ? `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
    : `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
  return (neg ? '-' : '') + body + (fractions ? '.' + cs : '')
}

function formatTenthsMs(ms, { round = false } = {}) {
  const safe = Number.isFinite(ms) ? ms : 0
  const neg = safe < 0
  const abs = Math.abs(safe)
  const tenths = round ? Math.round(abs / 100) : Math.floor(abs / 100)
  const totalSec = Math.floor(tenths / 10)
  const hours = Math.floor(totalSec / 3600)
  const minutes = Math.floor(totalSec / 60) % 60
  const seconds = totalSec % 60
  const d = tenths % 10
  const body = hours > 0
    ? `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
    : `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
  return (neg ? '-' : '') + body + '.' + d
}

function formatPeriodPrecise(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '--:--.---'
  const safe = Math.round(ms)
  const minutes = Math.floor(safe / 60000)
  const seconds = Math.floor((safe % 60000) / 1000)
  const millis = safe % 1000
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.${String(millis).padStart(3, '0')}`
}

function formatPeriodShort(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '--:--'
  const safe = Math.round(ms)
  if (safe % 1000 !== 0) return formatPeriodPrecise(safe)
  const totalSec = Math.floor(safe / 1000)
  const minutes = Math.floor(totalSec / 60)
  const seconds = totalSec % 60
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
}

function chinaTimestamp(wallMs) {
  if (!Number.isFinite(wallMs)) return ''
  return new Date(wallMs + 8 * 60 * 60 * 1000).toISOString().slice(0, 19).replace('T', ' ')
}

function chinaHourMinute(wallMs) {
  const ts = chinaTimestamp(wallMs)
  return ts ? ts.slice(11, 16) : ''
}

module.exports = {
  PRIORITY_RANK,
  MAX_MISSED_SAFETY,
  SILENCE_PRE_GO_MS,
  SILENCE_POST_GO_MS,
  plannedStartMs,
  plannedDeadlineMs,
  computeNetResult,
  lanePlannedEndMs,
  groupPlannedEndMs,
  checkMissedRoundsOverflow,
  missedRoundsAfterLateFinish,
  isLaneAudible,
  collectDueAudioEvents,
  findNextAudibleEventMs,
  isInCountdownSilenceZone,
  formatDurationMs,
  formatScoreMs,
  formatTenthsMs,
  formatPeriodPrecise,
  formatPeriodShort,
  chinaTimestamp,
  chinaHourMinute
}
