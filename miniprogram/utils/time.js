function pad2(n) {
  return String(n).padStart(2, '0')
}

function round2(n) {
  return Math.round(Number(n) * 100) / 100
}

function secondsToSwimTime(seconds) {
  const total = round2(seconds)
  if (!isFinite(total) || total < 0) throw new Error('成绩秒数不合法')

  if (total < 60) {
    return total.toFixed(2).padStart(5, '0').replace(/^0(?=\d{2}\.)/, '')
  }

  if (total < 3600) {
    const minutes = Math.floor(total / 60)
    const remain = round2(total - minutes * 60)
    return `${pad2(minutes)}:${remain.toFixed(2).padStart(5, '0')}`
  }

  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total - hours * 3600) / 60)
  const remain = round2(total - hours * 3600 - minutes * 60)
  return `${pad2(hours)}:${pad2(minutes)}:${remain.toFixed(2).padStart(5, '0')}`
}

function swimTimeToSeconds(input) {
  if (input === undefined || input === null) throw new Error('请输入成绩')
  let raw = String(input).trim()
  if (!raw) throw new Error('请输入成绩')

  raw = raw.replace(/，/g, '.').replace(/。/g, '.').replace(/：/g, ':')

  const cnMatch = raw.match(/^(?:(\d+)\s*分)?\s*(\d+)\s*秒\s*(\d{1,2})?$/)
  if (cnMatch) {
    const m = Number(cnMatch[1] || 0)
    const s = Number(cnMatch[2] || 0)
    const cs = Number((cnMatch[3] || '0').padEnd(2, '0')) / 100
    return round2(m * 60 + s + cs)
  }

  if (/^\d+(\.\d{1,2})?$/.test(raw)) {
    return round2(Number(raw))
  }

  const parts = raw.split(':')
  if (parts.length === 2 || parts.length === 3) {
    const nums = parts.map(Number)
    if (nums.some(n => !isFinite(n) || n < 0)) throw new Error('成绩格式错误')
    if (parts.length === 2) {
      const [m, s] = nums
      if (s >= 60) throw new Error('秒数不能超过 59.99')
      return round2(m * 60 + s)
    }
    const [h, m, s] = nums
    if (m >= 60 || s >= 60) throw new Error('分秒数不能超过 59.99')
    return round2(h * 3600 + m * 60 + s)
  }

  throw new Error('成绩格式错误，请输入如 31.28、01:01.85')
}

function getFormatBySeconds(seconds) {
  if (seconds < 60) return 'SS.xx'
  if (seconds < 3600) return 'MM:SS.xx'
  return 'HH:MM:SS.xx'
}

function normalizeSwimTime(input) {
  const resultSeconds = swimTimeToSeconds(input)
  const resultText = secondsToSwimTime(resultSeconds)
  const resultFormat = getFormatBySeconds(resultSeconds)
  return { resultInput: String(input).trim(), resultText, resultSeconds, resultFormat }
}

function formatSecondsDiff(seconds) {
  const n = Math.abs(round2(seconds))
  return `${n.toFixed(2)}秒`
}

module.exports = { normalizeSwimTime, swimTimeToSeconds, secondsToSwimTime, formatSecondsDiff }
