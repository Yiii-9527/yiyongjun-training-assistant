const test = require('node:test')
const assert = require('node:assert/strict')
const Config = require('../../miniprogram/training-assistant/core/drill-config')
const Engine = require('../../miniprogram/training-assistant/core/drill-engine')
const Exp = require('../../miniprogram/training-assistant/pages/drill/export')
const { DISCLAIMER } = require('../../miniprogram/training-assistant/pages/drill/view-model')

const OWNER = { account: 'coach-secret-acc', scope: 'club-secret-id' }
const WALL = Date.UTC(2026, 11, 20, 10, 0, 0)

test('CSV export includes UTF-8 BOM, CRLF, 3 sections, disclaimer, >20 round segmentation, formula escaping, and zero sensitive/internal IDs', () => {
  let cfg = Config.createDefaultConfig()
  cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 2, staggerMs: 5000 })
  cfg = Config.updateSet(cfg, 0, { periodMs: 60000, repetitions: 25, restMs: 0, distanceMeters: 50 })
  cfg = Config.assignSwimmerToSlot(cfg, 1, 1, { id: 'ath-secret-01', name: '=CMD|"/C calc"!A0', teamId: 'team-secret-01' }).config
  cfg = Config.assignSwimmerToSlot(cfg, 1, 2, { id: 'ath-secret-02', name: '李四', teamId: 'team-restricted' }).config
  cfg.countdownSec = 0

  const session = Engine.createDrillSession({ id: 'sess-secret-99', owner: OWNER, config: cfg, wallNow: WALL })
  session.state.owner.openid = 'openid-leak'
  Engine.advanceClock(session, { time: 0, wall: WALL })
  for (let r = 1; r <= 25; r++) {
    const base = (r - 1) * 60000
    Engine.recordTouch(session, { time: base + 50000, wall: WALL + base + 50000 }, { slotNo: 1 })
    Engine.recordTouch(session, { time: base + 5000 + 51000, wall: WALL + base + 56000 }, { slotNo: 2 })
  }
  Engine.finishSession(session, { activeMs: 25 * 60000, wallNow: WALL + 25 * 60000 })

  const { csv, text } = Exp.exportDrillReport(session, ({ teamId }) => teamId === 'team-secret-01')

  // UTF-8 BOM + CRLF.
  assert.ok(csv.startsWith('\ufeff'))
  assert.ok(csv.includes('\r\n'))
  assert.ok(!/(?<!\r)\n/.test(csv))

  // All 3 sections + disclaimer.
  assert.ok(csv.includes('【A. 训练总览】'))
  assert.ok(csv.includes('【B. 分组×分泳道逐趟净时矩阵】'))
  assert.ok(csv.includes('【C. 原始逐趟流水明细】'))
  assert.ok(csv.includes(DISCLAIMER))
  assert.ok(text.includes(DISCLAIMER))

  // >20 rounds automatically segmented.
  assert.ok(csv.includes('第1–20趟'))
  assert.ok(csv.includes('第21–25趟'))
  assert.ok(csv.includes('平均净时') && csv.includes('波动差'))

  // OWASP formula injection escaped.
  assert.ok(csv.includes('’=CMD'))
  assert.equal(csv.includes(',=CMD'), false)

  // Unauthorized team athlete name redacted.
  assert.ok(csv.includes('姓名待核验'))
  assert.equal(csv.includes('李四'), false)

  // Zero internal IDs or sensitive strings in CSV or clipboard text.
  for (const forbidden of [
    'coach-secret-acc', 'club-secret-id', 'ath-secret-01', 'ath-secret-02',
    'team-secret-01', 'team-restricted', 'sess-secret-99', 'openid-leak'
  ]) {
    assert.equal(csv.includes(forbidden), false, `CSV leaked ${forbidden}`)
    assert.equal(text.includes(forbidden), false, `Text leaked ${forbidden}`)
  }
})

test('shareDrillCsv creates isolated filename, cleans temp file in finally, and cleanDrillExportFiles removes >24h files', async () => {
  const files = new Map()
  const deleted = []
  let sharedName = ''
  const now = Date.UTC(2026, 11, 20, 12, 0, 0)
  const oldFile = Exp.FILE_PREFIX + (now - 25 * 3600 * 1000).toString(36) + '-1.csv'
  const freshFile = Exp.FILE_PREFIX + (now - 1 * 3600 * 1000).toString(36) + '-2.csv'
  const foreignFile = 'yyj-swim-test-' + (now - 48 * 3600 * 1000).toString(36) + '-1.csv'
  files.set('wxfile://usr/' + oldFile, 'x')
  files.set('wxfile://usr/' + freshFile, 'y')
  files.set('wxfile://usr/' + foreignFile, 'z')

  const device = {
    env: { USER_DATA_PATH: 'wxfile://usr' },
    getFileSystemManager() {
      return {
        readdir({ success }) { success({ files: [oldFile, freshFile, foreignFile] }) },
        writeFile({ filePath, data, success }) { files.set(filePath, data); success() },
        unlink({ filePath }) { deleted.push(filePath); files.delete(filePath) }
      }
    },
    shareFileMessage({ fileName, fail }) {
      sharedName = fileName
      fail({ errMsg: 'share error' })
    }
  }

  Exp.cleanDrillExportFiles(device, now)
  assert.equal(files.has('wxfile://usr/' + oldFile), false)
  assert.equal(files.has('wxfile://usr/' + freshFile), true)
  assert.equal(files.has('wxfile://usr/' + foreignFile), true)

  await assert.rejects(() => Exp.shareDrillCsv(device, '\ufeffok', () => true))
  assert.ok(sharedName.startsWith(Exp.FILE_PREFIX))
  assert.equal(files.has('wxfile://usr/' + sharedName), false)
  assert.ok(deleted.some(p => p.endsWith(sharedName)))
})

// --- v2.0.16 P0-05.3 / P1-03 / P1-11 / P2-04 / UI-4 Regression Tests ---

test('P2-04: CSV includes actual per-lane millisecond periods (with override tags) and 5 raw integer ms columns', () => {
  let cfg = Config.createDefaultConfig()
  cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 1, staggerMs: 0 })
  cfg = Config.addLane(cfg, 1)
  cfg = Config.updateSet(cfg, 0, { periodMs: 90000, repetitions: 2, restMs: 0, distanceMeters: 100 })
  cfg = Config.setLaneOverride(cfg, 0, 2, { periodMs: 87550 })
  cfg.countdownSec = 0

  const s = Engine.createDrillSession({ id: 'csv-ms-cols', owner: OWNER, config: cfg, wallNow: WALL })
  Engine.advanceClock(s, { time: 0, wall: WALL })
  Engine.recordTouch(s, { time: 89996, wall: WALL + 89996 }, { laneNo: 1, slotNo: 1 })
  Engine.recordTouch(s, { time: 88055, wall: WALL + 88055 }, { laneNo: 2, slotNo: 1 })
  Engine.finishSession(s, { activeMs: 90000, wallNow: WALL + 90000 })

  const { csv, text } = Exp.exportDrillReport(s, () => true)
  // Actual per-lane periods with ms & override label in overview and matrix headers.
  assert.ok(csv.includes('各道实际包干周期'))
  assert.ok(csv.includes('01:30.000(90000ms)'))
  assert.ok(csv.includes('01:27.550(87550ms/单独包干)'))
  // Raw integer ms columns in Section C (leading '+' escaped for spreadsheet formula safety).
  assert.ok(csv.includes('包干周期ms,计划出发,触壁时刻,个人净时,超时量,计划出发ms,触壁ms,个人净时ms,超时ms,状态'))
  assert.ok(csv.includes(',87550,00:00.00,01:28.06,01:28.06,’+00:00.51,0,88055,88055,505,超时完成'))
  // P1-11: 89996ms rounds to 01:30.00 matching scoreWords!
  assert.ok(csv.includes(',90000,00:00.00,01:30.00,01:30.00,,0,89996,89996,0,完成'))
  // Zero "1号 1号" duplication in text summary.
  assert.equal(text.includes('1号 1号'), false)
  assert.ok(text.includes('1号：'))
})

test('P0-05.3: athleteId missing teamId is strictly redacted to slot label in CSV and text summary', () => {
  let cfg = Config.createDefaultConfig()
  cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 1, staggerMs: 0 })
  cfg = Config.assignSwimmerToSlot(cfg, 1, 1, { id: 'ath-no-team', name: '隐秘姓名', teamId: '' }).config
  cfg.countdownSec = 0

  const s = Engine.createDrillSession({ id: 'redact-no-team', owner: OWNER, config: cfg, wallNow: WALL })
  Engine.advanceClock(s, { time: 0, wall: WALL })
  Engine.recordTouch(s, { time: 45000, wall: WALL + 45000 })
  Engine.finishSession(s, { activeMs: 45000, wallNow: WALL + 45000 })

  const { csv, text } = Exp.exportDrillReport(s, () => true)
  assert.equal(csv.includes('隐秘姓名'), false)
  assert.equal(text.includes('隐秘姓名'), false)
  assert.ok(csv.includes(',1号,'))
  assert.equal(text.includes('1号 1号'), false)
})

test('P1-03: >200 missed rounds in infinite mode export intact without truncation', () => {
  let cfg = Config.createDefaultConfig()
  cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 1, staggerMs: 0 })
  cfg = Config.updateSet(cfg, 0, { periodMs: 10000, repetitions: null, restMs: 0 })
  cfg.countdownSec = 0
  cfg.graceMs = null
  const s = Engine.createDrillSession({ id: 'exp-inf-250', owner: OWNER, config: cfg, wallNow: WALL })
  Engine.advanceClock(s, { time: 0, wall: WALL })
  Engine.recordTouch(s, { time: 2515000, wall: WALL + 2515000 })
  Engine.finishSession(s, { activeMs: 2515000, wallNow: WALL + 2515000 })

  const { csv } = Exp.exportDrillReport(s, () => true)
  assert.ok(csv.includes('第251趟'))
  assert.ok(csv.includes('第241–251趟') || csv.includes('第241–252趟'))
  assert.ok(csv.includes('缺趟,250'))
})

// --- v2.0.16 Round-2 P2 Regression Suite (P2-01..P2-04) ---

const fs = require('node:fs')
const path = require('node:path')
const { buildDrillViewModel } = require('../../miniprogram/training-assistant/pages/drill/view-model')

test('P2-01..P2-04: reliable pace >=3 vs <3 fallback, CSV empty unbound name, centisecond overtime in matrix/logs, and session.wxss specificity', () => {
  let cfg = Config.createDefaultConfig()
  cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 2, staggerMs: 5000 })
  cfg = Config.updateSet(cfg, 0, { periodMs: 60000, repetitions: 5, restMs: 0 })
  cfg = Config.assignSwimmerToSlot(cfg, 1, 1, { id: 'a-1', name: '李明', teamId: 't-1' }).config
  // Slot 2 intentionally left unbound.
  cfg.countdownSec = 0
  cfg.graceMs = 10000

  const s = Engine.createDrillSession({ id: 'p2-all', owner: OWNER, config: cfg, wallNow: WALL })
  Engine.advanceClock(s, { time: 0, wall: WALL })

  // P2-A: 0 samples shows "计划顺序候选".
  const vm0 = buildDrillViewModel({
    session: s,
    config: cfg,
    auth: { status: 'allowed' },
    activeMs: 10000,
    maySeeName: ({ athleteId }) => athleteId === 'a-1'
  })
  assert.equal(vm0.focusLane.rows[0].paceRefText, '')
  assert.equal(vm0.focusLane.rows[0].etaHintText, '')
  assert.match(vm0.focusLane.rows[0].statusText, /计划顺序候选/)
  assert.match(vm0.dock.primarySubtitle, /计划顺序候选/)

  // With 1..2 valid samples (2 rounds), UI aligns wording to "动态跟拍 · 样本积累中" (never misleading "均" or ETA).
  for (let r = 1; r <= 2; r++) {
    const base = (r - 1) * 60000
    Engine.recordTouch(s, { time: base + 40000, wall: WALL + base + 40000 }, { slotNo: 1 })
    Engine.recordTouch(s, { time: base + 5000 + 48000, wall: WALL + base + 53000 }, { slotNo: 2 })
  }
  const vm2 = buildDrillViewModel({
    session: s,
    config: cfg,
    auth: { status: 'allowed' },
    activeMs: 2 * 60000 + 10000,
    maySeeName: ({ athleteId }) => athleteId === 'a-1'
  })
  assert.equal(vm2.focusLane.rows[0].paceRefText, '')
  assert.equal(vm2.focusLane.rows[0].etaHintText, '')
  assert.match(vm2.focusLane.rows[0].statusText, /动态跟拍 · 样本积累中/)
  assert.match(vm2.dock.primarySubtitle, /动态跟拍 · 样本积累中/)

  // Add 3rd sample for slot 1 -> shows "参考配速" and concise "预计还有 Ns".
  Engine.recordTouch(s, { time: 2 * 60000 + 40000, wall: WALL + 2 * 60000 + 40000 }, { slotNo: 1 })
  const vm3 = buildDrillViewModel({
    session: s,
    config: cfg,
    auth: { status: 'allowed' },
    activeMs: 3 * 60000 + 10000,
    maySeeName: ({ athleteId }) => athleteId === 'a-1'
  })
  assert.match(vm3.focusLane.rows[0].paceRefText, /^参考配速 /)
  assert.equal(vm3.focusLane.rows[0].paceRefText.includes('均'), false)
  assert.match(vm3.focusLane.rows[0].etaHintText, /^预计还有 \d+s$/)

  // Record a 505ms overtime finish for unbound slot 2 round 3 (start 125000 + period 60000 + 505 = 185505).
  Engine.recordTouch(s, { time: 185505, wall: WALL + 185505 }, { slotNo: 2 })
  const vm3Dock = buildDrillViewModel({
    session: s,
    config: cfg,
    auth: { status: 'allowed' },
    activeMs: 190000,
    maySeeName: ({ athleteId }) => athleteId === 'a-1'
  })
  assert.match(vm3Dock.dock.primarySubtitle, /参考配速 .*预计还有 \d+s/)
  Engine.finishSession(s, { activeMs: 3 * 60000 + 50000, wallNow: WALL + 230000 })

  // P2-03: settlement matrix & recent logs format 505ms overtime as +00:00.51 (never +0s).
  const vmEnd = buildDrillViewModel({
    session: s,
    config: cfg,
    auth: { status: 'allowed' },
    activeMs: s.state.activeMs,
    maySeeName: ({ athleteId }) => athleteId === 'a-1'
  })
  const slot2Cell = vmEnd.settlement.matrices[0].rows[1].cells[2].text
  assert.ok(slot2Cell.includes('+00:00.51'), `expected +00:00.51 in cell, got ${slot2Cell}`)
  assert.equal(slot2Cell.includes('+0s'), false)
  const lateLog = vmEnd.settlement.recentLogs.find(l => l.status === 'LATE')
  assert.ok(lateLog && lateLog.overtimeText.includes('+00:00.51'))
  assert.equal(lateLog.overtimeText.includes('+0s'), false)

  // P2-02: CSV leaves unbound athlete column empty (zero "2号,2号").
  const { csv } = Exp.exportDrillReport(s, ({ athleteId }) => athleteId === 'a-1')
  assert.equal(csv.includes('2号,2号'), false)
  assert.ok(csv.includes('2号,,00:48.00,00:48.00,01:00.51(超时+00:00.51)'))

  // P2-04: session.wxss raises .ta-mode-bar .ta-mode-tab specificity.
  const sessionWxss = fs.readFileSync(path.join(__dirname, '../../miniprogram/training-assistant/pages/session/session.wxss'), 'utf8')
  assert.ok(sessionWxss.includes('.ta-mode-bar .ta-mode-tab {'))
  assert.ok(sessionWxss.includes('.ta-mode-bar .ta-mode-tab-active {'))
  assert.ok(sessionWxss.includes('.ta-mode-bar .ta-mode-tab-upcoming {'))
})

// --- v2.0.17 17-A: Unified Performance Status in CSV, Summary, and Legacy Snapshot ---

test('17-A: chase chain, exact period boundary, repeat net overtime, legacy LATE snapshot, and non-timing statuses unify across CSV, summary, and settlement', () => {
  const Records = require('../../miniprogram/training-assistant/core/drill-records')
  let cfg = Config.createDefaultConfig()
  cfg = Config.updateLaneSettings(cfg, 1, { swimmerCount: 1, staggerMs: 0 })
  cfg = Config.updateSet(cfg, 0, { periodMs: 30000, repetitions: 5, restMs: 0 })
  cfg.countdownSec = 0
  cfg.graceMs = 10000

  const s = Engine.createDrillSession({ id: 'exp-17a', owner: OWNER, config: cfg, wallNow: WALL })
  Engine.advanceClock(s, { time: 0, wall: WALL })
  Engine.recordTouch(s, { time: 24640, wall: WALL + 24640 })
  Engine.recordTouch(s, { time: 62840, wall: WALL + 62840 }) // R2 net 32840 -> LATE +00:02.84
  Engine.recordTouch(s, { time: 91840, wall: WALL + 91840 }) // R3 net 29000 -> COMPLETED (lag 1.84s)
  Engine.recordTouch(s, { time: 120840, wall: WALL + 120840 }) // R4 net 29000 -> COMPLETED (lag 0.84s)
  Engine.recordTouch(s, { time: 150840, wall: WALL + 150840 }) // R5 net 30000 === period -> COMPLETED
  Engine.finishSession(s, { activeMs: 155000, wallNow: WALL + 155000 })

  const { csv, text } = Exp.exportDrillReport(s, () => true)
  assert.ok(csv.includes('正常完成,4,超时完成,1,缺趟,0,跳过,0,未记录,0,已撤销,0'))
  assert.ok(text.includes('统计：完成 4 / 超时完成 1 / 缺趟 0 / 跳过 0 / 未记录 0'))
  // Matrix keeps 00:32.84(超时+00:02.84) for R2 and plain net times for R3/R4/R5.
  assert.ok(csv.includes('00:24.64,00:32.84(超时+00:02.84),00:29.00,00:29.00,00:30.00'))
  // Section C keeps exact column schema, escapes '+' for formula safety, and reports 0 overtime for chasing net-ok rounds.
  assert.ok(csv.includes(',30000,00:30.00,01:02.84,00:32.84,’+00:02.84,30000,62840,32840,2840,超时完成'))
  assert.ok(csv.includes(',30000,01:00.00,01:31.84,00:29.00,,60000,91840,29000,0,完成'))
  assert.ok(csv.includes(',30000,01:30.00,02:00.84,00:29.00,,90000,120840,29000,0,完成'))
  assert.ok(csv.includes(',30000,02:00.00,02:30.84,00:30.00,,120000,150840,30000,0,完成'))

  // Repeat net overtime while chasing: R1 24640 -> R2 62840 (net 32840, +00:02.84) -> R3 93840 (net 31000, perfOT +00:01.00, NOT +00:03.84).
  const sRep = Engine.createDrillSession({ id: 'exp-17a-rep', owner: OWNER, config: cfg, wallNow: WALL })
  Engine.advanceClock(sRep, { time: 0, wall: WALL })
  Engine.recordTouch(sRep, { time: 24640, wall: WALL + 24640 })
  Engine.recordTouch(sRep, { time: 62840, wall: WALL + 62840 })
  Engine.recordTouch(sRep, { time: 93840, wall: WALL + 93840 })
  Engine.finishSession(sRep, { activeMs: 95000, wallNow: WALL + 95000 })
  const repExport = Exp.exportDrillReport(sRep, () => true)
  assert.ok(repExport.csv.includes('00:24.64,00:32.84(超时+00:02.84),00:31.00(超时+00:01.00)'))
  assert.ok(repExport.csv.includes(',30000,01:00.00,01:33.84,00:31.00,’+00:01.00,60000,93840,31000,1000,超时完成'))
  assert.equal(repExport.csv.includes('+00:03.84'), false)

  // Legacy LATE snapshot compatibility (zero migration) + non-timing statuses unchanged.
  let cfgLegacy = Config.createDefaultConfig()
  cfgLegacy = Config.updateLaneSettings(cfgLegacy, 1, { swimmerCount: 1, staggerMs: 0 })
  cfgLegacy = Config.updateSet(cfgLegacy, 0, { periodMs: 30000, repetitions: 5, restMs: 0 })
  cfgLegacy.countdownSec = 0
  const sLegacy = {
    state: {
      id: 'legacy-17a',
      phase: 'FINISHED',
      startedAtWall: WALL,
      endedAtWall: WALL + 120000,
      lastWall: WALL + 120000,
      activeMs: 120000,
      config: cfgLegacy
    },
    records: [
      { id: 'leg-1', setIndex: 0, setNo: 1, laneNo: 1, slotNo: 1, athleteId: '', athleteName: '1号', teamId: '', round: 1, periodMs: 30000, plannedStartMs: 0, sampleMs: 91840, netMs: 29000, overtimeMs: 1840, status: 'LATE', source: 'screen_touch', createdAtWall: WALL + 91840, linkedToRecordId: '', reassignedFrom: '' },
      Records.createDrillRecord({ id: 'leg-2', setIndex: 0, setNo: 1, laneNo: 1, slotNo: 1, round: 2, periodMs: 30000, plannedStartMs: 30000, sampleMs: null, netMs: null, overtimeMs: 0, status: 'MISSED' }),
      Records.createDrillRecord({ id: 'leg-3', setIndex: 0, setNo: 1, laneNo: 1, slotNo: 1, round: 3, periodMs: 30000, plannedStartMs: 60000, sampleMs: null, netMs: null, overtimeMs: 0, status: 'SKIPPED' }),
      Records.createDrillRecord({ id: 'leg-4', setIndex: 0, setNo: 1, laneNo: 1, slotNo: 1, round: 4, periodMs: 30000, plannedStartMs: 90000, sampleMs: null, netMs: null, overtimeMs: 0, status: 'UNRECORDED' }),
      Records.createDrillRecord({ id: 'leg-5', setIndex: 0, setNo: 1, laneNo: 1, slotNo: 1, round: 5, periodMs: 30000, plannedStartMs: 120000, sampleMs: 155000, netMs: 35000, overtimeMs: 5000, status: 'REVOKED' })
    ]
  }
  const legExport = Exp.exportDrillReport(sLegacy, () => true)
  assert.ok(legExport.csv.includes('正常完成,1,超时完成,0,缺趟,1,跳过,1,未记录,1,已撤销,1'))
  assert.ok(legExport.text.includes('统计：完成 1 / 超时完成 0 / 缺趟 1 / 跳过 1 / 未记录 1'))
  assert.ok(legExport.csv.includes('1号,,00:29.00,缺趟,跳过,未记录'))
  assert.ok(legExport.csv.includes(',30000,00:00.00,01:31.84,00:29.00,,0,91840,29000,0,完成'))
  const vmLegacy = buildDrillViewModel({ session: sLegacy, config: cfgLegacy, auth: { status: 'allowed' }, activeMs: 120000, maySeeName: () => true })
  assert.equal(vmLegacy.settlement.overview.completed, 1)
  assert.equal(vmLegacy.settlement.overview.late, 0)
  assert.equal(vmLegacy.settlement.matrices[0].rows[0].cells[0].tone, 'ok')
  assert.equal(vmLegacy.settlement.matrices[0].rows[0].cells[0].lagText, '滞后 1.84s')
  const legLog = vmLegacy.settlement.recentLogs.find(l => l.id === 'leg-1')
  assert.equal(legLog.status, 'COMPLETED')
  assert.equal(legLog.statusLabel, '完成')
  assert.equal(legLog.overtimeText, '')
  assert.equal(legLog.lagText, '滞后 1.84s')
})
