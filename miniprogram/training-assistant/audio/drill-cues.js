const { createCues, createAnnouncer, scoreWords } = require('./cues')

const MERGE_WINDOW_MS = 100
const MAX_CUE_LATENESS_MS = 250
const ANNOUNCE_DELAY_MS = 110
const ANNOUNCE_SAFETY_PAD_MS = 400
const MS_PER_VOICE_WORD = 356

const FALLBACK_UNLOCK_MS = Object.freeze({
  start: 650,
  ready: 1400,
  long: 1800,
  shorts: 2400
})

function estimateAnnounceDurationMs(netMs) {
  const safe = Number.isFinite(netMs) && netMs >= 0 ? netMs : 0
  return scoreWords(safe).length * MS_PER_VOICE_WORD + ANNOUNCE_DELAY_MS + ANNOUNCE_SAFETY_PAD_MS
}

function createDrillCues(device, { onVoiceError } = {}) {
  const cues = createCues(device)
  const announcer = createAnnouncer(device, () => {
    if (typeof onVoiceError === 'function') onVoiceError()
  })

  let cueGeneration = 0
  let unlockTimer = null
  let activeLock = null
  let announceEnabled = false
  let interrupted = false
  let closed = false

  function clearUnlockTimer() {
    if (unlockTimer !== null) {
      clearTimeout(unlockTimer)
      unlockTimer = null
    }
  }

  function releaseLock(gen) {
    if (gen !== undefined && gen !== cueGeneration) return
    clearUnlockTimer()
    activeLock = null
  }

  function stopCue() {
    cueGeneration++
    clearUnlockTimer()
    activeLock = null
    cues.stop()
  }

  function stopAnnounce() {
    announcer.stop()
  }

  function stopAll() {
    stopCue()
    announcer.stop()
  }

  function configure({ announceScore = true, staggerCueMode = 'countdown_all', readyCue = true } = {}) {
    if (closed) return
    announceEnabled = announceScore === true
    announcer.setEnabled(announceEnabled && !interrupted)
    if (staggerCueMode === 'silent') {
      cues.close()
      return
    }
    const preloadList = ['long', 'shorts']
    if (staggerCueMode === 'countdown_all' || staggerCueMode === 'countdown_first_wave') {
      preloadList.push('start')
    }
    if (readyCue) preloadList.push('ready')
    cues.preload(...preloadList)
  }

  function setInterrupted(flag) {
    interrupted = !!flag
    if (interrupted) {
      stopAll()
      announcer.setEnabled(false)
    } else if (!closed) {
      announcer.setEnabled(announceEnabled)
    }
  }

  function playCue(event, nowActiveMs) {
    const assetKind = event.assetKind
    if (!FALLBACK_UNLOCK_MS[assetKind]) return { played: false, reason: 'UNKNOWN_ASSET' }

    const scheduledMs = Number.isFinite(event.atMs) ? event.atMs : nowActiveMs
    if (activeLock) {
      const sameAsset = activeLock.assetKind === assetKind
      const deltaScheduled = Math.abs(scheduledMs - activeLock.scheduledMs)
      const deltaNow = Math.abs(nowActiveMs - activeLock.startedAtMs)
      if (sameAsset && (deltaScheduled <= MERGE_WINDOW_MS || deltaNow <= MERGE_WINDOW_MS)) {
        return { played: false, merged: true, reason: 'MERGED' }
      }
      if (event.rank > activeLock.rank) {
        return { played: false, merged: false, reason: 'LOWER_PRIORITY' }
      }
    }

    // Higher or equal priority (non-merged) cue takes the audio channel immediately.
    announcer.stop()
    const gen = ++cueGeneration
    clearUnlockTimer()
    activeLock = {
      generation: gen,
      assetKind,
      rank: event.rank,
      scheduledMs,
      startedAtMs: nowActiveMs
    }

    const fallbackMs = FALLBACK_UNLOCK_MS[assetKind]
    unlockTimer = setTimeout(() => {
      releaseLock(gen)
    }, fallbackMs)

    cues.play(
      assetKind,
      ok => {
        if (gen !== cueGeneration) return
        if (!ok) releaseLock(gen)
      },
      () => {
        if (gen !== cueGeneration) return
        releaseLock(gen)
      }
    )

    return { played: true, assetKind, rank: event.rank, generation: gen }
  }

  function dispatchScheduledCues(events, nowActiveMs = 0) {
    const results = {
      played: [],
      merged: 0,
      dropped: 0,
      staleDropped: 0,
      visual: []
    }
    if (closed || interrupted || !Array.isArray(events) || !events.length) return results

    const audible = []
    for (let i = 0; i < events.length; i++) {
      const ev = events[i]
      if (!ev) continue
      const isStale = ev.stale === true ||
        (Number.isFinite(ev.atMs) && Number.isFinite(nowActiveMs) && (nowActiveMs - ev.atMs) > MAX_CUE_LATENESS_MS)
      if (isStale) {
        results.dropped++
        results.staleDropped++
        continue
      }
      if (ev.kind === 'go' || ev.kind === 'countdown_tick' || ev.kind === 'set_end' || ev.kind === 'session_end') {
        results.visual.push(ev)
      }
      if (ev.audible) audible.push(ev)
    }
    if (!audible.length) return results

    // Sort highest priority first, then earliest timestamp.
    audible.sort((a, b) => a.rank - b.rank || a.atMs - b.atMs || (a.laneNo || 0) - (b.laneNo || 0))

    // Merge identical-asset events within MERGE_WINDOW_MS and pick the single highest-priority cue.
    const winner = audible[0]
    for (let i = 1; i < audible.length; i++) {
      const candidate = audible[i]
      if (candidate.assetKind === winner.assetKind && Math.abs(candidate.atMs - winner.atMs) <= MERGE_WINDOW_MS) {
        results.merged++
      } else {
        results.dropped++
      }
    }

    const outcome = playCue(winner, nowActiveMs)
    if (outcome.played) {
      results.played.push(winner)
    } else if (outcome.merged) {
      results.merged++
    } else {
      results.dropped++
    }
    return results
  }

  function announceArrival(netMs, {
    activeMs = 0,
    nextAudibleEventMs = Infinity,
    inCountdownZone = false
  } = {}) {
    if (closed || interrupted || !announceEnabled) {
      return { announced: false, reason: 'DISABLED' }
    }
    if (!Number.isFinite(netMs) || netMs < 0) {
      return { announced: false, reason: 'INVALID_TIME' }
    }
    if (activeLock) {
      return { announced: false, reason: 'CUE_ACTIVE' }
    }
    if (inCountdownZone) {
      return { announced: false, reason: 'SILENCE_ZONE' }
    }
    const estimatedMs = estimateAnnounceDurationMs(netMs)
    if (Number.isFinite(nextAudibleEventMs) && (nextAudibleEventMs - activeMs) < estimatedMs) {
      return { announced: false, reason: 'INSUFFICIENT_WINDOW', estimatedMs }
    }
    announcer.announce(netMs)
    return { announced: true, estimatedMs }
  }

  function close() {
    if (closed) return
    closed = true
    stopAll()
    cues.close()
    announcer.close()
  }

  function release() {
    stopAll()
    cues.close()
    announcer.release()
  }

  return {
    configure,
    dispatchScheduledCues,
    announceArrival,
    stopCue,
    stopAnnounce,
    stopAll,
    setInterrupted,
    release,
    close,
    get isLocked() { return activeLock !== null },
    get activeCue() { return activeLock ? { ...activeLock } : null }
  }
}

module.exports = {
  MERGE_WINDOW_MS,
  MAX_CUE_LATENESS_MS,
  ANNOUNCE_DELAY_MS,
  ANNOUNCE_SAFETY_PAD_MS,
  MS_PER_VOICE_WORD,
  FALLBACK_UNLOCK_MS,
  estimateAnnounceDurationMs,
  createDrillCues
}
