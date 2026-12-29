const { chinaTimestamp, formatScore, rankedRecords } = require('../../core/test-session')
const { testRecordStatus } = require('./projection')

const CSV_HEADER = ['排名', '原始到达序号', '运动员姓名', '成绩文本', '原始毫秒', '项目', '池长', '手动计时标识', '记录状态', '测验时间']
const FILE_PREFIX = 'yyj-swim-test-'
const MAX_FILE_AGE = 24 * 60 * 60 * 1000
let fileSequence = 0

function csvField(value) {
  let field = String(value ?? '')
  // A visible, non-formula prefix survives spreadsheet re-saving, including when the input starts with whitespace.
  if (/^[\s\u0000-\u001f\ufeff]*[=+\-@＝＋－＠]|^[\t\r\n]/.test(field)) field = '’' + field
  return /[",\r\n]/.test(field) ? '"' + field.replace(/"/g, '""') + '"' : field
}

function exportResults(session, maySeeIdentity) {
  const { config, startTimestamp } = session.state
  const project = `${config.distanceMeters}米${config.stroke}`
  const pool = `${config.poolLength}米`
  const timing = config.startMode === 'voice' ? '手动计时（语音发令）' : '手动计时'
  const timestamp = chinaTimestamp(startTimestamp)
  const name = record => record.athleteId ? (maySeeIdentity(record) ? record.athleteName : '姓名待核验') : '未匹配'
  const ranked = rankedRecords(session)
  const revoked = session.records.filter(record => record.status === 'revoked')
  const csvRows = ranked.concat(revoked).map(record => [
    record.rank, record.arrivalOrder, name(record), formatScore(record.elapsedMs), record.elapsedMs,
    project, pool, timing, testRecordStatus(record), timestamp
  ])
  const textRows = ranked.map(record => {
    const displayName = name(record).replace(/[\r\n\t]+/g, ' ')
    return `${record.rank}. ${displayName}  ${formatScore(record.elapsedMs)}  ${testRecordStatus(record)}`
  })
  return {
    csv: '\ufeff' + [CSV_HEADER, ...csvRows].map(row => row.map(csvField).join(',')).join('\r\n') + '\r\n',
    text: [`${project} · ${pool}池 · ${timing}`, timestamp, ...(textRows.length ? textRows : ['暂无有效成绩'])].join('\n')
  }
}

function copyResults(device, text) {
  return new Promise((resolve, reject) => device.setClipboardData({ data: text, success: resolve, fail: reject }))
}

function cleanExportFiles(device, now = Date.now()) {
  const root = device.env?.USER_DATA_PATH
  try {
    const fs = root && device.getFileSystemManager?.()
    fs?.readdir({ dirPath: root, success: ({ files }) => files.forEach(file => {
      const match = /^yyj-swim-test-([0-9a-z]+)-\d+\.csv$/.exec(file)
      if (match && now - parseInt(match[1], 36) > MAX_FILE_AGE) fs.unlink({ filePath: root + '/' + file, fail() {} })
    }) })
  } catch (err) {
    // The active share still disposes of its own file when the share callback returns.
  }
}

async function shareResults(device, csv, current) {
  const base = device.env?.USER_DATA_PATH
  if (!base || typeof device.shareFileMessage !== 'function') throw new Error('微信文件分享暂不可用，可复制文本成绩单。')
  const fs = device.getFileSystemManager()
  const fileName = FILE_PREFIX + Date.now().toString(36) + '-' + ++fileSequence + '.csv'
  const filePath = base + '/' + fileName
  try {
    await new Promise((resolve, reject) => fs.writeFile({ filePath, data: csv, encoding: 'utf8', success: resolve, fail: reject }))
    if (!current()) return false
    await new Promise((resolve, reject) => device.shareFileMessage({ filePath, fileName, success: resolve, fail: reject }))
    return true
  } finally {
    try { fs.unlink({ filePath, fail() {} }) } catch (err) { /* An expired file can be removed on next launch. */ }
  }
}

module.exports = { exportResults, copyResults, shareResults, cleanExportFiles }
