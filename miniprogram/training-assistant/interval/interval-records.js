const { REST_MODES } = require('./interval-config')

const RECORD_STATUS = Object.freeze({
  VALID: 'VALID',
  SKIPPED: 'SKIPPED'
})

const VALID_RECORD_STATUSES = Object.freeze([RECORD_STATUS.VALID, RECORD_STATUS.SKIPPED])

function formatDurationMs(ms) {
  if (!Number.isFinite(ms) || ms < 0) return ''
  const totalCs = Math.round(ms / 10)
  const cs = totalCs % 100
  const totalSec = Math.floor(totalCs / 100)
  const sec = totalSec % 60
  const min = Math.floor(totalSec / 60)
  const pad2 = n => (n < 10 ? '0' + n : String(n))
  return `${pad2(min)}:${pad2(sec)}.${pad2(cs)}`
}

function escapeCsvCell(value) {
  let str = value === null || value === undefined ? '' : String(value)
  if (/^[\t\r]/.test(str) || /^[\s\u0000-\u001f\ufeff]*[=+\-@＝＋－＠]/.test(str)) {
    str = "'" + str
  }
  if (/[",\r\n]/.test(str)) {
    return '"' + str.replace(/"/g, '""') + '"'
  }
  return str
}

function createIntervalRecord({
  recordId,
  actionId,
  laneNo,
  slotId,
  swimmerId = null,
  name,
  order,
  round,
  status,
  distanceMeters,
  startMs = null,
  touchMs = null,
  netMs = null,
  recordedAtMs
}) {
  const isValid = status === RECORD_STATUS.VALID
  return {
    recordId: String(recordId),
    actionId: String(actionId),
    laneNo,
    slotId: String(slotId),
    swimmerId: swimmerId ? String(swimmerId) : null,
    name: String(name || ''),
    order,
    round,
    status: isValid ? RECORD_STATUS.VALID : RECORD_STATUS.SKIPPED,
    distanceMeters: isValid ? distanceMeters : 0,
    startMs: Number.isSafeInteger(startMs) ? startMs : null,
    touchMs: Number.isSafeInteger(touchMs) ? touchMs : null,
    netMs: isValid && Number.isSafeInteger(netMs) && netMs >= 0 ? netMs : null,
    recordedAtMs: Number.isSafeInteger(recordedAtMs) ? recordedAtMs : 0
  }
}

function emptyStats() {
  return {
    validCount: 0,
    skippedCount: 0,
    totalNetMs: 0,
    avgNetMs: null,
    fastestMs: null,
    slowestMs: null,
    totalDistanceMeters: 0
  }
}

function accumulateRecord(stats, rec, fallbackDistance) {
  if (!rec) return
  if (rec.status === RECORD_STATUS.VALID && Number.isSafeInteger(rec.netMs) && rec.netMs >= 0) {
    stats.validCount++
    stats.totalNetMs += rec.netMs
    if (stats.fastestMs === null || rec.netMs < stats.fastestMs) stats.fastestMs = rec.netMs
    if (stats.slowestMs === null || rec.netMs > stats.slowestMs) stats.slowestMs = rec.netMs
    const dist = Number.isSafeInteger(rec.distanceMeters) && rec.distanceMeters > 0
      ? rec.distanceMeters
      : fallbackDistance
    stats.totalDistanceMeters += dist
  } else if (rec.status === RECORD_STATUS.SKIPPED) {
    stats.skippedCount++
  }
}

function finalizeStats(stats) {
  stats.avgNetMs = stats.validCount > 0 ? Math.round(stats.totalNetMs / stats.validCount) : null
  return stats
}

function extractSessionData(source) {
  if (!source || typeof source !== 'object') {
    throw new Error('缺少间歇训练会话数据。')
  }
  const state = typeof source.getState === 'function' ? source.getState() : source
  const config = state.config
  if (!config || !Array.isArray(config.lanes)) {
    throw new Error('间歇训练会话缺少有效配置。')
  }
  const records = Array.isArray(state.records) ? state.records : []
  const lanes = Array.isArray(state.lanes) ? state.lanes : []
  return { state, config, records, lanes }
}

function summarizeIntervalRecords(source) {
  const { config, records, lanes } = extractSessionData(source)
  const overall = emptyStats()
  const swimmerMap = new Map()
  const laneSummaryList = []
  const swimmerSummaryList = []

  const withdrawnSet = new Set()
  for (let i = 0; i < lanes.length; i++) {
    const lane = lanes[i]
    if (!lane || !Array.isArray(lane.swimmers)) continue
    for (let j = 0; j < lane.swimmers.length; j++) {
      const sw = lane.swimmers[j]
      if (sw && sw.withdrawn) withdrawnSet.add(`${lane.laneNo}:${sw.slotId}`)
    }
  }

  for (let i = 0; i < config.lanes.length; i++) {
    const cfgLane = config.lanes[i]
    const laneStats = Object.assign({ laneNo: cfgLane.laneNo, label: cfgLane.label || `${cfgLane.laneNo}道`, swimmers: [] }, emptyStats())
    for (let j = 0; j < cfgLane.swimmers.length; j++) {
      const sw = cfgLane.swimmers[j]
      const key = `${cfgLane.laneNo}:${sw.slotId}`
      const swStats = Object.assign({
        laneNo: cfgLane.laneNo,
        slotId: sw.slotId,
        swimmerId: sw.swimmerId || null,
        name: sw.name,
        order: sw.order,
        withdrawn: withdrawnSet.has(key),
        records: []
      }, emptyStats())
      swimmerMap.set(key, { swStats, laneStats })
      laneStats.swimmers.push(swStats)
      swimmerSummaryList.push(swStats)
    }
    laneSummaryList.push(laneStats)
  }

  for (let i = 0; i < records.length; i++) {
    const rec = records[i]
    if (!rec || !VALID_RECORD_STATUSES.includes(rec.status)) continue
    const key = `${rec.laneNo}:${rec.slotId}`
    const target = swimmerMap.get(key)
    accumulateRecord(overall, rec, config.distanceMeters)
    if (target) {
      accumulateRecord(target.laneStats, rec, config.distanceMeters)
      accumulateRecord(target.swStats, rec, config.distanceMeters)
      target.swStats.records.push({
        round: rec.round,
        status: rec.status,
        distanceMeters: rec.status === RECORD_STATUS.VALID ? (rec.distanceMeters || config.distanceMeters) : 0,
        startMs: rec.startMs,
        touchMs: rec.touchMs,
        netMs: rec.status === RECORD_STATUS.VALID ? rec.netMs : null
      })
    }
  }

  finalizeStats(overall)
  for (let i = 0; i < laneSummaryList.length; i++) {
    finalizeStats(laneSummaryList[i])
  }
  for (let i = 0; i < swimmerSummaryList.length; i++) {
    finalizeStats(swimmerSummaryList[i])
  }

  return {
    overall,
    lanes: laneSummaryList,
    swimmers: swimmerSummaryList
  }
}

function exportIntervalSummaryText(source) {
  const { state, config } = extractSessionData(source)
  const summary = summarizeIntervalRecords(state)
  const modeText = {
    [REST_MODES.INDIVIDUAL]: '配置A·按个人触壁固定休息',
    [REST_MODES.LANE]: '配置B·全道统一休息',
    [REST_MODES.ALL_LANES_SYNC]: '配置C·全场统一休息'
  }[config.restMode]
  const lines = [
    `【间歇训练成绩汇总】`,
    `模式：${modeText}`,
    `配置：${config.laneCount}道 × ${config.repetitions}趟 × ${config.distanceMeters}m｜固定休息${config.restSeconds}s｜错峰${config.staggerSeconds}s`,
    `总有效计时：${formatDurationMs(state.activeMs || 0)}`,
    `总计：有效${summary.overall.validCount}趟｜跳过${summary.overall.skippedCount}趟｜有效距离${summary.overall.totalDistanceMeters}m｜平均${formatDurationMs(summary.overall.avgNetMs) || '--'}｜最快${formatDurationMs(summary.overall.fastestMs) || '--'}｜最慢${formatDurationMs(summary.overall.slowestMs) || '--'}`
  ]

  for (let i = 0; i < summary.lanes.length; i++) {
    const lane = summary.lanes[i]
    lines.push(`--- 第${lane.laneNo}道（有效${lane.validCount}趟 / 跳过${lane.skippedCount}趟 / ${lane.totalDistanceMeters}m） ---`)
    for (let j = 0; j < lane.swimmers.length; j++) {
      const sw = lane.swimmers[j]
      const tag = sw.withdrawn ? '[已上岸]' : ''
      const avg = formatDurationMs(sw.avgNetMs) || '--'
      const best = formatDurationMs(sw.fastestMs) || '--'
      const worst = formatDurationMs(sw.slowestMs) || '--'
      lines.push(
        `  ${sw.order + 1}. ${sw.name}(${sw.slotId})${tag}：有效${sw.validCount}趟 跳过${sw.skippedCount}趟 距离${sw.totalDistanceMeters}m 累计${formatDurationMs(sw.totalNetMs)} 均${avg} 快${best} 慢${worst}`
      )
    }
  }

  return lines.join('\n')
}

function exportIntervalCsv(source) {
  const { state, config, records } = extractSessionData(source)
  const summary = summarizeIntervalRecords(state)
  const rows = []
  const pushRow = cols => rows.push(cols.map(escapeCsvCell).join(','))

  pushRow(['【队员汇总】'])
  pushRow([
    '泳道',
    '顺序',
    '槽位ID',
    '队员ID',
    '姓名',
    '状态',
    '有效趟数',
    '跳过趟数',
    '累计有效距离(m)',
    '累计有效净时(ms)',
    '平均单趟(ms)',
    '平均单趟',
    '最快单趟(ms)',
    '最快单趟',
    '最慢单趟(ms)',
    '最慢单趟'
  ])

  for (let i = 0; i < summary.swimmers.length; i++) {
    const sw = summary.swimmers[i]
    pushRow([
      sw.laneNo,
      sw.order + 1,
      sw.slotId,
      sw.swimmerId || '',
      sw.name,
      sw.withdrawn ? '已上岸' : '正常',
      sw.validCount,
      sw.skippedCount,
      sw.totalDistanceMeters,
      sw.totalNetMs,
      sw.avgNetMs === null ? '' : sw.avgNetMs,
      formatDurationMs(sw.avgNetMs),
      sw.fastestMs === null ? '' : sw.fastestMs,
      formatDurationMs(sw.fastestMs),
      sw.slowestMs === null ? '' : sw.slowestMs,
      formatDurationMs(sw.slowestMs)
    ])
  }

  pushRow([])
  pushRow(['【单趟明细】'])
  pushRow([
    '泳道',
    '顺序',
    '槽位ID',
    '队员ID',
    '姓名',
    '趟次',
    '记录状态',
    '有效距离(m)',
    '单趟净时(ms)',
    '单趟净时',
    '出发时刻(ms)',
    '触壁时刻(ms)'
  ])

  for (let i = 0; i < records.length; i++) {
    const rec = records[i]
    if (!rec || !VALID_RECORD_STATUSES.includes(rec.status)) continue
    const isValid = rec.status === RECORD_STATUS.VALID
    pushRow([
      rec.laneNo,
      (Number.isSafeInteger(rec.order) ? rec.order : 0) + 1,
      rec.slotId,
      rec.swimmerId || '',
      rec.name,
      rec.round,
      isValid ? '有效' : '跳过',
      isValid ? (rec.distanceMeters || config.distanceMeters) : 0,
      isValid && rec.netMs !== null ? rec.netMs : '',
      isValid ? formatDurationMs(rec.netMs) : '',
      rec.startMs === null ? '' : rec.startMs,
      rec.touchMs === null ? '' : rec.touchMs
    ])
  }

  return rows.join('\n')
}

module.exports = {
  RECORD_STATUS,
  VALID_RECORD_STATUSES,
  formatDurationMs,
  escapeCsvCell,
  createIntervalRecord,
  summarizeIntervalRecords,
  exportIntervalSummaryText,
  exportIntervalCsv
}
