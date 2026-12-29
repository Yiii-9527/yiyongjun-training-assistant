const { resolveLaneSetSpec } = require('../../core/drill-config')
const { formatScoreMs, formatPeriodPrecise, formatPeriodShort, chinaTimestamp } = require('../../core/send-off')
const {
  RECORD_STATUS,
  getPerformanceStatus,
  getPerformanceOvertimeMs,
  computeSwimmerSetStats,
  computeOverviewStats
} = require('../../core/drill-records')
const { DISCLAIMER, STATUS_LABELS, resolvePersonDisplay } = require('./view-model')

const FILE_PREFIX = 'yyj-drill-sendoff-'
const MAX_FILE_AGE = 24 * 60 * 60 * 1000
const MAX_MATRIX_COLS = 20
let fileSequence = 0

function csvField(value) {
  let field = String(value ?? '')
  if (/^[\s\u0000-\u001f\ufeff]*[=+\-@＝＋－＠]|^[\t\r\n]/.test(field)) field = '’' + field
  return /[",\r\n]/.test(field) ? '"' + field.replace(/"/g, '""') + '"' : field
}

// P2-02: leave athlete name column empty when unbound or missing teamId so CSV never renders "1号,1号".
function displayCsvAthleteName(slotOrRec, maySeeIdentity) {
  const disp = resolvePersonDisplay(slotOrRec, maySeeIdentity, { unverifiedText: '姓名待核验' })
  if (disp.boundName) return disp.boundName
  if (slotOrRec?.athleteId && slotOrRec?.teamId && disp.text === '姓名待核验') return '姓名待核验'
  return ''
}

function hasPeriodOverride(config, setIndex, laneNo) {
  const ov = config.sets[setIndex]?.laneOverrides?.[String(laneNo)]
  return !!(ov && Object.prototype.hasOwnProperty.call(ov, 'periodMs'))
}

function formatMatrixCell(rec) {
  if (!rec) return ''
  const perfStatus = getPerformanceStatus(rec)
  if (perfStatus === RECORD_STATUS.COMPLETED) return formatScoreMs(rec.netMs, true)
  if (perfStatus === RECORD_STATUS.LATE) {
    const perfOvertimeMs = getPerformanceOvertimeMs(rec)
    return perfOvertimeMs > 0
      ? `${formatScoreMs(rec.netMs, true)}(超时+${formatScoreMs(perfOvertimeMs, true)})`
      : `${formatScoreMs(rec.netMs, true)}(超时)`
  }
  if (perfStatus === RECORD_STATUS.MISSED) return '缺趟'
  if (perfStatus === RECORD_STATUS.SKIPPED) return '跳过'
  if (perfStatus === RECORD_STATUS.UNRECORDED) return '未记录'
  return ''
}

function exportDrillReport(session, maySeeIdentity = () => false) {
  const { state, records } = session
  const { config } = state
  const counts = computeOverviewStats(records)
  const startedText = chinaTimestamp(state.startedAtWall)
  const endedText = chinaTimestamp(state.endedAtWall || state.lastWall)
  const totalActiveText = formatScoreMs(state.activeMs, true)
  const laneSummary = config.lanes.map(l => `${l.laneNo}道(${l.swimmerCount}人/${l.swimmerCount <= 1 ? '无错峰' : Math.round(l.staggerMs / 1000) + 's错峰'})`).join('；')
  const setSummary = config.sets.map(s => `第${s.setNo}组:${s.distanceMeters ? s.distanceMeters + 'm ' : ''}${formatPeriodPrecise(s.periodMs)}(${s.periodMs}ms)×${s.repetitions === null ? '无限' : s.repetitions + '趟'}`).join('；')

  // P2-04: include each lane's actual period including overrides and exact milliseconds.
  const actualLanePeriods = []
  for (let sIdx = 0; sIdx < config.sets.length; sIdx++) {
    for (let lIdx = 0; lIdx < config.lanes.length; lIdx++) {
      const cfgLane = config.lanes[lIdx]
      const spec = resolveLaneSetSpec(config, sIdx, cfgLane.laneNo)
      const isOv = hasPeriodOverride(config, sIdx, cfgLane.laneNo)
      actualLanePeriods.push(`第${spec.setNo}组${cfgLane.label}:${formatPeriodPrecise(spec.periodMs)}(${spec.periodMs}ms${isOv ? '/单独包干' : ''})`)
    }
  }

  const csvLines = []
  const pushRow = arr => csvLines.push(arr.map(csvField).join(','))

  // Section A: Overview
  pushRow(['【A. 训练总览】'])
  pushRow(['提示', DISCLAIMER])
  pushRow(['开始时间', startedText])
  pushRow(['结束时间', endedText])
  pushRow(['总有效耗时', totalActiveText])
  pushRow(['泳道配置', laneSummary])
  pushRow(['组次配置', setSummary])
  pushRow(['各道实际包干周期', actualLanePeriods.join('；')])
  pushRow(['正常完成', counts.completed, '超时完成', counts.late, '缺趟', counts.missed, '跳过', counts.skipped, '未记录', counts.unrecorded, '已撤销', counts.revoked])
  pushRow([])

  // Section B: Grouped × Lane round net-time matrix (segmented at 20 cols/chunk)
  pushRow(['【B. 分组×分泳道逐趟净时矩阵】'])
  for (let sIdx = 0; sIdx < config.sets.length; sIdx++) {
    for (let lIdx = 0; lIdx < config.lanes.length; lIdx++) {
      const cfgLane = config.lanes[lIdx]
      const spec = resolveLaneSetSpec(config, sIdx, cfgLane.laneNo)
      const isOv = hasPeriodOverride(config, sIdx, cfgLane.laneNo)
      const periodMeta = `${spec.distanceMeters ? spec.distanceMeters + 'm ' : ''}包干${formatPeriodPrecise(spec.periodMs)}(${spec.periodMs}ms${isOv ? '/单独包干' : ''})`
      const laneRecords = records.filter(r =>
        r.setIndex === sIdx && r.laneNo === cfgLane.laneNo && r.status !== RECORD_STATUS.REVOKED
      )
      const maxRoundRecorded = laneRecords.reduce((m, r) => Math.max(m, r.round), 0)
      const totalCols = Math.max(maxRoundRecorded, spec.repetitions !== null ? spec.repetitions : 0)
      const effectiveCols = Math.max(totalCols, 1)

      for (let startRound = 1; startRound <= effectiveCols; startRound += MAX_MATRIX_COLS) {
        const endRound = Math.min(effectiveCols, startRound + MAX_MATRIX_COLS - 1)
        const isLastSegment = endRound === effectiveCols
        const segTitle = effectiveCols > MAX_MATRIX_COLS
          ? `第${spec.setNo}组 · ${cfgLane.label} · ${periodMeta}（第${startRound}–${endRound}趟）`
          : `第${spec.setNo}组 · ${cfgLane.label} · ${periodMeta}`
        pushRow([segTitle])

        const header = ['号位', '队员']
        for (let rnd = startRound; rnd <= endRound; rnd++) header.push(`第${rnd}趟`)
        if (isLastSegment) header.push('有效趟数', '平均净时', '最快净时', '最慢净时', '波动差')
        pushRow(header)

        for (let slIdx = 0; slIdx < cfgLane.slots.length; slIdx++) {
          const slot = cfgLane.slots[slIdx]
          const byRound = new Map()
          for (let i = 0; i < laneRecords.length; i++) {
            const rec = laneRecords[i]
            if (rec.slotNo === slot.slotNo) byRound.set(rec.round, rec)
          }
          const row = [slot.slotNo + '号', displayCsvAthleteName(slot, maySeeIdentity)]
          for (let rnd = startRound; rnd <= endRound; rnd++) {
            row.push(formatMatrixCell(byRound.get(rnd)))
          }
          if (isLastSegment) {
            const stats = computeSwimmerSetStats(records, sIdx, cfgLane.laneNo, slot.slotNo)
            row.push(
              stats.validCount,
              stats.avgNetMs !== null ? formatScoreMs(stats.avgNetMs, true) : '',
              stats.bestNetMs !== null ? formatScoreMs(stats.bestNetMs, true) : '',
              stats.worstNetMs !== null ? formatScoreMs(stats.worstNetMs, true) : '',
              stats.spreadMs !== null ? formatScoreMs(stats.spreadMs, true) : ''
            )
          }
          pushRow(row)
        }
        pushRow([])
      }
    }
  }

  // Section C: Raw chronological log with integer ms columns (P2-04, zero internal IDs)
  pushRow(['【C. 原始逐趟流水明细】'])
  pushRow(['组', '道', '号位', '队员', '趟次', '包干周期ms', '计划出发', '触壁时刻', '个人净时', '超时量', '计划出发ms', '触壁ms', '个人净时ms', '超时ms', '状态'])
  for (let i = 0; i < records.length; i++) {
    const r = records[i]
    const perfStatus = getPerformanceStatus(r)
    const perfOvertimeMs = getPerformanceOvertimeMs(r)
    pushRow([
      `第${r.setNo}组`,
      `${r.laneNo}道`,
      `${r.slotNo}号`,
      displayCsvAthleteName({ athleteId: r.athleteId, teamId: r.teamId, name: r.athleteName, slotNo: r.slotNo }, maySeeIdentity),
      `第${r.round}趟`,
      r.periodMs,
      formatScoreMs(r.plannedStartMs, true),
      r.sampleMs !== null ? formatScoreMs(r.sampleMs, true) : '',
      r.netMs !== null ? formatScoreMs(r.netMs, true) : '',
      perfOvertimeMs > 0 ? '+' + formatScoreMs(perfOvertimeMs, true) : '',
      r.plannedStartMs,
      r.sampleMs !== null ? r.sampleMs : '',
      r.netMs !== null ? r.netMs : '',
      r.sampleMs !== null ? perfOvertimeMs : '',
      STATUS_LABELS[perfStatus] || perfStatus
    ])
  }

  const csv = '\ufeff' + csvLines.join('\r\n') + '\r\n'

  const textLines = [
    '逸泳君 · 包干模式训练记录',
    DISCLAIMER,
    `时间：${startedText}`,
    `规格：${laneSummary} | ${setSummary}`,
    `实际周期：${actualLanePeriods.join('；')}`,
    `总有效耗时：${totalActiveText}`,
    `统计：完成 ${counts.completed} / 超时完成 ${counts.late} / 缺趟 ${counts.missed} / 跳过 ${counts.skipped} / 未记录 ${counts.unrecorded}`
  ]
  for (let sIdx = 0; sIdx < config.sets.length; sIdx++) {
    for (let lIdx = 0; lIdx < config.lanes.length; lIdx++) {
      const cfgLane = config.lanes[lIdx]
      const spec = resolveLaneSetSpec(config, sIdx, cfgLane.laneNo)
      textLines.push(`\n[第${spec.setNo}组 · ${cfgLane.label} · 包干${formatPeriodShort(spec.periodMs)}]`)
      cfgLane.slots.forEach(slot => {
        const stats = computeSwimmerSetStats(records, sIdx, cfgLane.laneNo, slot.slotNo)
        const disp = resolvePersonDisplay(slot, maySeeIdentity, { unverifiedText: '姓名待核验' })
        const personLabel = (disp.showSlotBadge ? `${slot.slotNo}号 ${disp.text}` : disp.text).replace(/[\r\n\t]+/g, ' ')
        const avg = stats.avgNetMs !== null ? formatScoreMs(stats.avgNetMs, true) : '—'
        const best = stats.bestNetMs !== null ? formatScoreMs(stats.bestNetMs, true) : '—'
        textLines.push(`${personLabel}：有效${stats.validCount}趟 · 均${avg} · 快${best} · 缺${stats.missedCount} · 跳${stats.skippedCount}`)
      })
    }
  }

  return {
    csv,
    text: textLines.join('\n')
  }
}

function copyDrillSummary(device, text, current) {
  if (typeof current === 'function' && !current()) return Promise.resolve(false)
  return new Promise((resolve, reject) => device.setClipboardData({
    data: text,
    success: () => resolve(true),
    fail: reject
  }))
}

function cleanDrillExportFiles(device, now = Date.now()) {
  const root = device.env?.USER_DATA_PATH
  try {
    const fs = root && device.getFileSystemManager?.()
    fs?.readdir({
      dirPath: root,
      success: ({ files }) => (files || []).forEach(file => {
        const match = /^yyj-drill-sendoff-([0-9a-z]+)-\d+\.csv$/.exec(file)
        if (match && now - parseInt(match[1], 36) > MAX_FILE_AGE) {
          fs.unlink({ filePath: root + '/' + file, fail() {} })
        }
      })
    })
  } catch (err) { /* Cleanup failure does not block drill usage. */ }
}

async function shareDrillCsv(device, csv, current) {
  const base = device.env?.USER_DATA_PATH
  if (!base || typeof device.shareFileMessage !== 'function') {
    throw new Error('微信文件分享暂不可用，可复制文本摘要。')
  }
  if (typeof current === 'function' && !current()) return false
  const fs = device.getFileSystemManager()
  const fileName = FILE_PREFIX + Date.now().toString(36) + '-' + (++fileSequence) + '.csv'
  const filePath = base + '/' + fileName
  try {
    await new Promise((resolve, reject) => fs.writeFile({ filePath, data: csv, encoding: 'utf8', success: resolve, fail: reject }))
    if (typeof current === 'function' && !current()) return false
    await new Promise((resolve, reject) => device.shareFileMessage({ filePath, fileName, success: resolve, fail: reject }))
    return true
  } finally {
    try { fs.unlink({ filePath, fail() {} }) } catch (err) { /* Expired file is cleaned on next launch. */ }
  }
}

module.exports = {
  FILE_PREFIX,
  MAX_FILE_AGE,
  MAX_MATRIX_COLS,
  csvField,
  exportDrillReport,
  copyDrillSummary,
  cleanDrillExportFiles,
  shareDrillCsv
}
