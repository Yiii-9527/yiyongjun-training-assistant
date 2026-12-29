const ROOT = '/training-assistant/audio/'
const FILES = { start: 'start.wav', ready: 'ready.m4a', shorts: 'short-whistles.m4a', long: 'long-whistle.m4a' }
const WORDS = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '十', '百', '千', '分', '秒', '小']
// Cumulative slice boundaries use the 16 kHz source timeline, before AAC tail padding.
const WORD_FRAMES = [3120, 2480, 3760, 2320, 3600, 5680, 3600, 2640, 2400, 5280, 5672, 3200, 2720, 1920, 4640, 4880]
const SPEECH_RATE = 16000
const ANNOUNCE_DELAY_MS = 110
const MIN_SAMPLE_RATE = 8000
const MAX_SAMPLE_RATE = 192000
const MAX_PCM_PEAK = 2
const MIN_CLIP_PEAK = 1e-3

function createCues(device) {
  let current = null
  const warmed = new Map()

  function makePlayer(kind) {
    const player = device.createInnerAudioContext()
    try {
      player.src = ROOT + FILES[kind]
      return player
    } catch (err) {
      dispose(player)
      throw err
    }
  }

  function dispose(player) {
    try { player.stop?.() } catch (err) { /* Destroy still releases the instance. */ }
    try { player.destroy() } catch (err) { /* Device audio is optional. */ }
  }

  function preload(...kinds) {
    kinds.forEach(kind => {
      if (FILES[kind] && !warmed.has(kind)) {
        try { warmed.set(kind, makePlayer(kind)) } catch (err) { /* Playback will report a failure if still unavailable. */ }
      }
    })
  }

  function stop() {
    if (!current) return
    const cue = current
    current = null
    clearTimeout(cue.timer)
    try {
      if (cue.player.offPlay) cue.player.offPlay(cue.onPlay)
      if (cue.player.offEnded) cue.player.offEnded(cue.onEnded)
      if (cue.player.offError) cue.player.offError(cue.onError)
    } catch (err) {
      // Device audio is optional for timer operation.
    }
    dispose(cue.player)
  }

  function play(kind, onStatus = () => {}, onComplete = () => {}) {
    if (!FILES[kind]) return onStatus(false)
    stop()
    let cue
    try {
      const player = warmed.get(kind) || makePlayer(kind)
      warmed.delete(kind)
      cue = { player }
      current = cue
      cue.onPlay = () => {
        if (current !== cue || cue.started) return
        cue.started = true
        clearTimeout(cue.timer)
        onStatus(true)
        if (current === cue) {
          cue.timer = kind === 'start' ? setTimeout(stop, 900) : setTimeout(cue.onError, 4500)
        }
      }
      cue.onEnded = () => {
        if (current !== cue) return
        if (!cue.started) return cue.onError()
        stop()
        onComplete()
      }
      cue.onError = () => {
        if (current !== cue) return
        stop()
        onStatus(false)
      }
      player.onPlay(cue.onPlay)
      player.onEnded(cue.onEnded)
      player.onError(cue.onError)
      cue.timer = setTimeout(cue.onError, 700)
      player.play()
    } catch (err) {
      stop()
      onStatus(false)
    }
  }

  function close() {
    stop()
    warmed.forEach(dispose)
    warmed.clear()
  }

  return { play, stop, preload, close }
}

function integerWords(value) {
  if (value < 10 || value > 9999) return String(value).split('')
  const words = []
  const units = ['千', '百', '十', '']
  const digits = String(value).padStart(4, '0')
  let zero = false
  for (let i = 0; i < digits.length; i++) {
    const digit = digits[i]
    if (digit === '0') {
      zero = words.length > 0
      continue
    }
    if (zero) words.push('0')
    zero = false
    if (i !== 2 || digit !== '1' || words.length) words.push(digit)
    if (units[i]) words.push(units[i])
  }
  return words
}

function scoreWords(elapsedMs) {
  const hundredths = Math.round(elapsedMs / 10)
  const totalSeconds = Math.floor(hundredths / 100)
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor(totalSeconds / 60) % 60
  const seconds = totalSeconds % 60
  const words = hours ? [...integerWords(hours), '小', '时'] : []
  if (hours || minutes) words.push(...integerWords(minutes), '分')
  if ((hours || minutes) && seconds > 0 && seconds < 10) words.push('0')
  return words.concat(integerWords(seconds), '秒', String(hundredths % 100).padStart(2, '0').split(''))
}

function sliceWords(buffer) {
  if (!buffer || typeof buffer.getChannelData !== 'function') throw new Error('Invalid decoded voice buffer')
  const rate = buffer.sampleRate
  if (!Number.isFinite(rate) || rate < MIN_SAMPLE_RATE || rate > MAX_SAMPLE_RATE) throw new Error('Invalid decoded voice rate')
  if (buffer.numberOfChannels !== undefined && (!Number.isInteger(buffer.numberOfChannels) || buffer.numberOfChannels < 1)) {
    throw new Error('Invalid decoded voice channels')
  }
  const source = buffer.getChannelData(0)
  if (!(source instanceof Float32Array) || !source.length) throw new Error('Invalid decoded voice PCM')
  if (buffer.length !== undefined && buffer.length !== source.length) throw new Error('Invalid decoded voice frames')
  // Copy decoded channel PCM immediately into JS-owned memory so native AudioBuffer collection cannot corrupt cached clips.
  const pcm = new Float32Array(source.length)
  pcm.set(source)
  if (pcm.buffer === source.buffer) throw new Error('Shared decoded voice buffer')
  for (let i = 0; i < pcm.length; i++) {
    const sample = pcm[i]
    if (!Number.isFinite(sample) || Math.abs(sample) > MAX_PCM_PEAK) throw new Error('Invalid decoded voice samples')
  }
  const clips = new Map()
  let sourceEnd = 0
  let begin = 0
  WORD_FRAMES.forEach((frames, i) => {
    sourceEnd += frames
    const scaledEnd = sourceEnd * rate / SPEECH_RATE
    // Resampling can round the final decoded frame down (e.g. at 44.1 kHz).
    if (Math.floor(scaledEnd) > pcm.length) throw new Error('Incomplete local voice asset')
    const end = Math.min(Math.round(scaledEnd), pcm.length)
    if (end <= begin) throw new Error('Empty local voice clip')
    let peak = 0
    for (let j = begin; j < end; j++) {
      const amplitude = Math.abs(pcm[j])
      if (amplitude > peak) peak = amplitude
    }
    if (peak < MIN_CLIP_PEAK) throw new Error('Silent local voice clip')
    clips.set(WORDS[i], pcm.subarray(begin, end))
    begin = end
  })
  clips.set('时', clips.get('十'))
  return { clips, rate }
}

function createAnnouncer(device, onError = () => {}) {
  let context
  let bank
  let loading
  let enabled = false
  let closed = false
  let generation = 0
  let lifetime = 0
  let timer
  let active

  function load() {
    if (bank) return Promise.resolve(bank)
    if (loading) return loading
    const version = lifetime
    const pending = (async () => {
      if (!context) context = device.createWebAudioContext()
      const decoder = context
      const fs = device.getFileSystemManager()
      const read = filePath => new Promise((resolve, reject) => fs.readFile({ filePath, success: result => resolve(result.data), fail: reject }))
      let data
      try { data = await read(ROOT + 'score-words.m4a') } catch (err) { data = await read(ROOT.slice(1) + 'score-words.m4a') }
      if (closed || version !== lifetime) return null
      const words = await new Promise((resolve, reject) => {
        let settled = false
        const onDecoded = decoded => {
          if (settled) return
          settled = true
          if (closed || version !== lifetime) return resolve(null)
          try { resolve(sliceWords(decoded)) } catch (err) { reject(err) }
        }
        const onDecodeError = err => {
          if (settled) return
          settled = true
          reject(err)
        }
        const task = decoder.decodeAudioData(data, onDecoded, onDecodeError)
        if (task && typeof task.then === 'function') task.then(onDecoded, onDecodeError)
      })
      if (closed || version !== lifetime) return null
      bank = words
      return bank
    })().finally(() => { if (loading === pending) loading = null })
    loading = pending
    return loading
  }

  function disconnect(node) {
    try { node.disconnect?.() } catch (err) { /* An ended node can already be disconnected. */ }
  }

  function stop() {
    generation++
    clearTimeout(timer)
    if (!active) return
    const node = active
    active = null
    try { node.stop(0) } catch (err) { /* A finished node needs only to be disconnected. */ }
    disconnect(node)
  }

  function setEnabled(value) {
    enabled = value && !closed
    if (!enabled) stop()
    else {
      const version = lifetime
      load().catch(() => { if (enabled && version === lifetime) onError() })
    }
  }

  function announce(elapsedMs) {
    if (!enabled) return
    stop()
    const request = generation
    const current = () => enabled && request === generation
    timer = setTimeout(async () => {
      try {
        const words = await load()
        if (!words || !current()) return
        if (context.state === 'suspended') await context.resume()
        if (!current()) return
        const clips = scoreWords(elapsedMs).map(word => words.clips.get(word))
        const size = clips.reduce((sum, clip) => sum + clip.length, 0)
        const buffer = context.createBuffer(1, size, words.rate)
        const channel = typeof buffer.copyToChannel === 'function' ? null : buffer.getChannelData(0)
        let offset = 0
        clips.forEach(clip => {
          if (channel) channel.set(clip, offset)
          else buffer.copyToChannel(clip, 0, offset)
          offset += clip.length
        })
        const node = context.createBufferSource()
        node.buffer = buffer
        node.onended = () => {
          if (active === node) active = null
          disconnect(node)
        }
        node.connect(context.destination)
        active = node
        node.start(0)
      } catch (err) {
        if (current()) {
          stop()
          onError()
        }
      }
    }, ANNOUNCE_DELAY_MS)
  }

  function release() {
    lifetime++
    setEnabled(false)
    loading = null
    bank = null
    try { Promise.resolve(context?.close?.()).catch(() => {}) } catch (err) { /* Playback has already stopped. */ }
    context = null
  }

  function close() {
    closed = true
    release()
  }

  return { setEnabled, announce, stop, release, close }
}

module.exports = { createCues, createAnnouncer, scoreWords }
