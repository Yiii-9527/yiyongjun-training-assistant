const MAX_CLOCK_SKEW_MS = 1000
const MAX_WALL_GAP_MS = 2500

function standardMonotonicSource() {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    const source = performance
    const origin = source.timeOrigin
    const now = source.now
    return () => performance === source && source.timeOrigin === origin && source.now === now
      ? now.call(source)
      : NaN
  }
  return null
}

function createClock({
  wallNow = Date.now,
  monotonicNow = standardMonotonicSource(),
  initialTime = 0
} = {}) {
  let wall = wallNow()
  let mono = readMonotonic()
  const wallOrigin = wall
  const monoOrigin = mono
  const mode = Number.isFinite(mono) ? 'monotonic' : 'wall'
  let time = initialTime
  let fault = ''

  function readMonotonic() {
    try {
      return monotonicNow ? monotonicNow() : NaN
    } catch (err) {
      return NaN
    }
  }

  function sample({ background = false } = {}) {
    const nextWall = wallNow()
    const wallDelta = nextWall - wall
    const nextMono = mode === 'monotonic' ? readMonotonic() : NaN
    const monoDelta = nextMono - mono
    if (!fault) {
      if (!Number.isFinite(wallDelta) || wallDelta < 0) fault = 'wall-backward'
      else if (mode === 'monotonic') {
        if (!Number.isFinite(monoDelta) || monoDelta < 0) fault = 'monotonic-reset'
        else if ((background && wallDelta > 0 && monoDelta === 0) ||
          Math.abs(monoDelta - wallDelta) > MAX_CLOCK_SKEW_MS ||
          Math.abs((nextMono - monoOrigin) - (nextWall - wallOrigin)) > MAX_CLOCK_SKEW_MS) fault = 'clock-gap'
        else time += monoDelta
      } else if (background || wallDelta > MAX_WALL_GAP_MS) {
        fault = 'unverified-wall-gap'
      } else {
        time += wallDelta
      }
    }
    wall = nextWall
    mono = nextMono
    return { time: Math.floor(time), wall: nextWall, mode, fault }
  }

  return { sample }
}

module.exports = { createClock }
