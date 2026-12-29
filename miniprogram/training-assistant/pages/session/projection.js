const TestSession = require('../../core/test-session')

function clockText(ms, fractions = false) {
  const centiseconds = Math.floor(Math.max(0, ms) / 10)
  const totalMinutes = Math.floor(centiseconds / 6000)
  const hours = totalMinutes >= 60 ? Math.floor(totalMinutes / 60) + ':' : ''
  const minutes = String(totalMinutes % 60).padStart(2, '0')
  const seconds = String(Math.floor(centiseconds / 100) % 60).padStart(2, '0')
  return hours + minutes + ':' + seconds + (fractions ? '.' + String(centiseconds % 100).padStart(2, '0') : '')
}

function testRecordStatus(record) {
  if (record.status === 'revoked') return '已撤销'
  if (record.archiveStatus === 'submitted') return '已入档'
  if (record.archiveStatus === 'pending') return '入档待确认'
  if (record.archiveStatus === 'failed') return '入档失败'
  return record.athleteId ? '未入档' : '未匹配 · 未入档'
}

function difference(cs) {
  return cs == null ? '—' : (cs >= 0 ? '+' : '') + (cs / 100).toFixed(2)
}

function liveRow(record, position, adjacentCs) {
  return {
    id: record.recordId, arrivalOrder: record.arrivalOrder, score: TestSession.formatScore(record.elapsedMs),
    timeCs: position.timeCs, rank: position.rank,
    leaderGap: position.leaderGapCs ? difference(position.leaderGapCs) : '—', adjacentGap: difference(adjacentCs)
  }
}

function appendLiveRow(record, rows) {
  const previous = rows[rows.length - 1]
  const timeCs = TestSession.centiseconds(record.elapsedMs)
  return liveRow(record, TestSession.placing(timeCs, rows.length, rows[0], previous), previous ? timeCs - previous.timeCs : null)
}

function projectTest(session, maySeeIdentity, predictions) {
  const ranked = TestSession.rankedRecords(session)
  if (session.state.phase === TestSession.PHASE.RUNNING) {
    return { arrivalCount: ranked.length, board: ranked.map(record => liveRow(record, record, record.adjacentCs)) }
  }
  const render = record => {
    const visible = record.athleteId && maySeeIdentity(record)
    const prediction = visible && record.archiveStatus === 'unsubmitted' ? predictions?.get(record.recordId) : null
    const pbText = record.archiveStatus === 'submitted'
      ? (record.isPersonalBest ? 'PB 已确认' : 'PB 未刷新')
      : prediction === true ? '预计刷新 PB' : prediction === false ? '预计未刷新 PB' : visible ? 'PB 待确认' : ''
    return {
      id: record.recordId, rank: record.rank || '', arrivalOrder: record.arrivalOrder, score: TestSession.formatScore(record.elapsedMs),
      leaderGap: record.leaderGapCs ? difference(record.leaderGapCs) : '—', adjacentGap: difference(record.adjacentCs),
      name: visible ? record.athleteName : record.athleteId ? '姓名待核验' : '待匹配', status: testRecordStatus(record),
      pbText: visible ? pbText : '', pbConfirmed: !!visible && record.archiveStatus === 'submitted' && record.isPersonalBest === true, error: visible ? record.archiveError || '' : '',
      canMatch: record.status === 'valid' && !record.submission && (!record.athleteId || !!visible)
    }
  }
  return {
    arrivalCount: ranked.length,
    results: ranked.map(render), revoked: session.records.filter(record => record.status === 'revoked').map(render)
  }
}

module.exports = { clockText, projectTest, testRecordStatus, appendLiveRow }
