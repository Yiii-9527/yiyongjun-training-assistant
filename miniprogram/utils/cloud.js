/**
 * 逸泳君 · 训练助手开源版 - 后端适配层与本地演示模式
 * Author: Leo.Li李逸
 *
 * 支持三种接入方式（优先级从高到低）：
 * 1. 自定义后端适配器：调用 setBackendAdapter(customAdapter) 接入任意自有后端（REST / GraphQL / 自建服务）。
 * 2. 单机演示模式：调用 enableDemoMode()（app.js 默认开启），或当前运行环境未注入 wx.cloud.callFunction 时，
 *    自动使用内置本地模拟数据（2 支示例队伍、10 名虚拟泳者、本地测验成绩入档），零云开发依赖开箱即用。
 *    说明：演示模式本地存储仅保留最近 200 条入档成绩（FIFO 淘汰）；演示 PB 判定与幂等去重范围
 *    仅覆盖内置初始示例 PB 与当前保留的最近 200 条记录。
 * 3. 微信云开发直连：在 app.js 中移除 enableDemoMode() 并完成 wx.cloud.init({ env }) 后，
 *    自动转发至同名云函数（getUserContext / listTeams / listSwimmers / getSwimmerDetail / saveResult）。
 *
 * 安全提醒：开源前端校验不可替代生产服务端鉴权。接入真实后端时，服务端必须独立校验用户身份、
 * 俱乐部/队伍权限边界、成绩参数合法性，并按 requestId 实现幂等防重提交。
 */

const DEMO_RESULTS_KEY = 'yyj:oss:demo-results:v1'
const MAX_DEMO_RESULTS = 200
const MAX_TIME_SECONDS = 86400
const DEMO_CLUB_ID = 'demo_club_001'
const DEMO_USER_ID = 'demo_coach_001'
const DEMO_MEMBER_ID = 'demo_member_001'

const DEMO_TEAMS = Object.freeze([
  Object.freeze({
    _id: 'demo_team_a',
    clubId: DEMO_CLUB_ID,
    teamName: '示例一队（竞技组）',
    status: 'active'
  }),
  Object.freeze({
    _id: 'demo_team_b',
    clubId: DEMO_CLUB_ID,
    teamName: '示例二队（基础组）',
    status: 'active'
  })
])

const DEMO_TEAM_IDS = Object.freeze(DEMO_TEAMS.map(t => t._id))

const DEMO_SWIMMERS = Object.freeze([
  Object.freeze({ _id: 'demo_swimmer_01', clubId: DEMO_CLUB_ID, teamId: 'demo_team_a', name: '示例泳者 01', swimmerNo: 'D001', status: 'active' }),
  Object.freeze({ _id: 'demo_swimmer_02', clubId: DEMO_CLUB_ID, teamId: 'demo_team_a', name: '示例泳者 02', swimmerNo: 'D002', status: 'active' }),
  Object.freeze({ _id: 'demo_swimmer_03', clubId: DEMO_CLUB_ID, teamId: 'demo_team_a', name: '示例泳者 03', swimmerNo: 'D003', status: 'active' }),
  Object.freeze({ _id: 'demo_swimmer_04', clubId: DEMO_CLUB_ID, teamId: 'demo_team_a', name: '示例泳者 04', swimmerNo: 'D004', status: 'active' }),
  Object.freeze({ _id: 'demo_swimmer_05', clubId: DEMO_CLUB_ID, teamId: 'demo_team_a', name: '示例泳者 05', swimmerNo: 'D005', status: 'active' }),
  Object.freeze({ _id: 'demo_swimmer_06', clubId: DEMO_CLUB_ID, teamId: 'demo_team_a', name: '示例泳者 06', swimmerNo: 'D006', status: 'active' }),
  Object.freeze({ _id: 'demo_swimmer_07', clubId: DEMO_CLUB_ID, teamId: 'demo_team_b', name: '示例泳者 07', swimmerNo: 'D007', status: 'active' }),
  Object.freeze({ _id: 'demo_swimmer_08', clubId: DEMO_CLUB_ID, teamId: 'demo_team_b', name: '示例泳者 08', swimmerNo: 'D008', status: 'active' }),
  Object.freeze({ _id: 'demo_swimmer_09', clubId: DEMO_CLUB_ID, teamId: 'demo_team_b', name: '示例泳者 09', swimmerNo: 'D009', status: 'active' }),
  Object.freeze({ _id: 'demo_swimmer_10', clubId: DEMO_CLUB_ID, teamId: 'demo_team_b', name: '示例泳者 10', swimmerNo: 'D010', status: 'active' })
])

const INITIAL_DEMO_PBS = Object.freeze({
  demo_swimmer_01: [
    { stroke: '自由泳', distance: 50, poolType: '25m短池', bestSeconds: 29.8 },
    { stroke: '自由泳', distance: 100, poolType: '25m短池', bestSeconds: 65.4 }
  ],
  demo_swimmer_02: [
    { stroke: '蛙泳', distance: 50, poolType: '25m短池', bestSeconds: 36.2 },
    { stroke: '自由泳', distance: 50, poolType: '50m长池', bestSeconds: 31.5 }
  ],
  demo_swimmer_03: [
    { stroke: '仰泳', distance: 100, poolType: '25m短池', bestSeconds: 74.6 }
  ]
})

let resultRequestCounter = 0
let demoRecordSeq = 0
let memorySavedResults = []
let customBackendAdapter = null
let forceDemoMode = false

function cleanText(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function createResultRequestId() {
  resultRequestCounter = (resultRequestCounter + 1) % 1679616
  const timestamp = Date.now().toString(36)
  const counter = resultRequestCounter.toString(36).padStart(4, '0')
  const randomPart = () => Math.random().toString(36).slice(2, 12).padEnd(10, '0')
  return `oss_result_v1.${timestamp}.${counter}.${randomPart()}.${randomPart()}`
}

function createDemoRecordId() {
  demoRecordSeq += 1
  const ts = Date.now().toString(36)
  const seq = demoRecordSeq.toString(36).padStart(5, '0')
  const rand = Math.random().toString(36).slice(2, 8).padEnd(6, '0')
  return `demo_res_${ts}_${seq}_${rand}`
}

function extractRequestId(obj) {
  if (!obj || typeof obj !== 'object') return ''
  return cleanText(obj.requestId) || cleanText(obj.clientRequestId)
}

function isPlainRecordObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function isValidTimeSeconds(value) {
  const num = Number(value)
  return Number.isFinite(num) && num > 0 && num <= MAX_TIME_SECONDS
}

function isValidDistance(value) {
  const num = Number(value)
  return Number.isSafeInteger(num) && num > 0 && num <= 100000
}

function normalizeStoredDemoRecord(row) {
  if (!isPlainRecordObject(row)) return null
  const id = cleanText(row._id)
  const swimmerId = cleanText(row.swimmerId)
  const stroke = cleanText(row.stroke)
  const poolType = cleanText(row.poolType)
  const distance = Number(row.distance)
  const timeSeconds = Number(row.timeSeconds)
  if (!id || !swimmerId || !stroke || !poolType) return null
  if (!isValidDistance(distance) || !isValidTimeSeconds(timeSeconds)) return null

  if (row.requestId !== undefined && typeof row.requestId !== 'string') return null
  if (row.clientRequestId !== undefined && typeof row.clientRequestId !== 'string') return null
  const requestId = extractRequestId(row)
  if (!requestId) return null

  const resultDate = row.resultDate === undefined ? '' : cleanText(row.resultDate)
  if (row.resultDate !== undefined && typeof row.resultDate !== 'string') return null

  return {
    _id: id,
    requestId,
    swimmerId,
    stroke,
    distance,
    poolType,
    timeSeconds,
    ...(resultDate ? { resultDate } : {}),
    isPersonalBest: row.isPersonalBest === true,
    savedAt: Number.isFinite(Number(row.savedAt)) ? Number(row.savedAt) : 0
  }
}

function validateAndNormalizeRows(rawRows) {
  if (!Array.isArray(rawRows)) return null
  const normalized = []
  for (let i = 0; i < rawRows.length; i++) {
    const clean = normalizeStoredDemoRecord(rawRows[i])
    if (!clean) return null
    normalized.push(clean)
  }
  return normalized
}

function sameSubmissionPayload(existing, incoming) {
  if (!existing || !incoming) return false
  if (existing.swimmerId !== incoming.swimmerId) return false
  if (existing.stroke !== incoming.stroke) return false
  if (Number(existing.distance) !== Number(incoming.distance)) return false
  if (existing.poolType !== incoming.poolType) return false
  if (Math.round(Number(existing.timeSeconds) * 100) !== Math.round(Number(incoming.timeSeconds) * 100)) return false
  const leftDate = cleanText(existing.resultDate)
  const rightDate = cleanText(incoming.resultDate)
  if (leftDate && rightDate && leftDate !== rightDate) return false
  return true
}

function isCloudAvailable() {
  return !!(typeof wx !== 'undefined' && wx.cloud && typeof wx.cloud.callFunction === 'function')
}

function hasHostStorageRead() {
  return !!(typeof wx !== 'undefined' && typeof wx.getStorageSync === 'function')
}

function hasHostStorageWrite() {
  return !!(typeof wx !== 'undefined' && typeof wx.setStorageSync === 'function')
}

function hasHostStorageRemove() {
  return !!(typeof wx !== 'undefined' && typeof wx.removeStorageSync === 'function')
}

function safeCallFunction(name, data = {}) {
  return new Promise(resolve => {
    if (!isCloudAvailable()) {
      resolve({
        ok: false,
        error: {
          message: 'CloudBase is not available in the current runtime.'
        }
      })
      return
    }

    try {
      wx.cloud.callFunction({
        name,
        data,
        success(res) {
          resolve({
            ok: true,
            result: res.result,
            raw: res
          })
        },
        fail(err) {
          resolve({
            ok: false,
            error: err
          })
        }
      })
    } catch (err) {
      resolve({
        ok: false,
        error: err
      })
    }
  })
}

function isSafeUserContextOptions(options = {}) {
  return !!options && (options.safe === true || options.forNextUi === true || options.mode === 'safe')
}

function readDemoResultsState() {
  if (!hasHostStorageRead()) {
    return {
      ok: true,
      source: 'memory',
      rows: memorySavedResults.slice()
    }
  }
  try {
    const raw = wx.getStorageSync(DEMO_RESULTS_KEY)
    if (raw === '' || raw === undefined || raw === null) {
      memorySavedResults = []
      return { ok: true, source: 'storage', rows: [] }
    }
    let parsed = null
    if (Array.isArray(raw)) {
      parsed = raw
    } else if (typeof raw === 'string') {
      parsed = JSON.parse(raw)
    } else {
      return {
        ok: false,
        source: 'storage',
        code: 'DEMO_STORAGE_CORRUPTED',
        message: '本地演示存储数据格式异常，请清空演示存储后重试。',
        rows: []
      }
    }

    const normalized = validateAndNormalizeRows(parsed)
    if (!normalized) {
      return {
        ok: false,
        source: 'storage',
        code: 'DEMO_STORAGE_CORRUPTED',
        message: '本地演示存储记录结构损坏，请清空演示存储后重试。',
        rows: []
      }
    }
    memorySavedResults = normalized.slice()
    return { ok: true, source: 'storage', rows: normalized }
  } catch (err) {
    return {
      ok: false,
      source: 'storage',
      code: 'DEMO_STORAGE_READ_FAILED',
      message: '本地演示存储读取失败，请检查存储状态后重试。',
      error: err,
      rows: []
    }
  }
}

function writeDemoResultsState(rows) {
  const normalized = Array.isArray(rows) ? rows.slice() : []
  const trimmed = normalized.length > MAX_DEMO_RESULTS
    ? normalized.slice(normalized.length - MAX_DEMO_RESULTS)
    : normalized
  const trimmedCount = normalized.length - trimmed.length

  if (!hasHostStorageWrite()) {
    memorySavedResults = trimmed.slice()
    return { ok: true, outcome: 'confirmed', source: 'memory', rows: trimmed.slice(), trimmedCount }
  }

  const serialized = JSON.stringify(trimmed)
  try {
    wx.setStorageSync(DEMO_RESULTS_KEY, serialized)
  } catch (err) {
    return {
      ok: false,
      outcome: 'failed',
      source: 'storage',
      code: 'DEMO_STORAGE_WRITE_FAILED',
      message: '本地演示存储写入失败，成绩未保存，请清理空间后重试。',
      error: err
    }
  }

  // setStorageSync succeeded; readback failure means the persistence outcome is unconfirmed
  // and must be retried with the original requestId rather than treated as a fresh record.
  if (hasHostStorageRead()) {
    try {
      const readBack = wx.getStorageSync(DEMO_RESULTS_KEY)
      const confirmed = readBack === serialized ||
        (Array.isArray(readBack) && JSON.stringify(readBack) === serialized)
      if (!confirmed) {
        return {
          ok: false,
          outcome: 'unconfirmed',
          source: 'storage',
          code: 'RESULT_SAVE_RETRYABLE',
          message: '入档结果未确认，可用原请求重试。'
        }
      }
    } catch (err) {
      return {
        ok: false,
        outcome: 'unconfirmed',
        source: 'storage',
        code: 'RESULT_SAVE_RETRYABLE',
        message: '入档结果未确认，可用原请求重试。',
        error: err
      }
    }
  }

  memorySavedResults = trimmed.slice()
  return { ok: true, outcome: 'confirmed', source: 'storage', rows: trimmed.slice(), trimmedCount }
}

function listDemoSavedResults() {
  const state = readDemoResultsState()
  return state.ok ? state.rows : []
}

function clearDemoSavedResults() {
  if (!hasHostStorageRemove()) {
    memorySavedResults = []
    return { ok: true, source: 'memory' }
  }
  try {
    wx.removeStorageSync(DEMO_RESULTS_KEY)
    if (hasHostStorageRead()) {
      const remaining = wx.getStorageSync(DEMO_RESULTS_KEY)
      if (remaining !== '' && remaining !== undefined && remaining !== null) {
        return {
          ok: false,
          source: 'storage',
          code: 'DEMO_STORAGE_CLEAR_UNCONFIRMED',
          message: '本地演示存储清空未确认，请重试。'
        }
      }
    }
    memorySavedResults = []
    return { ok: true, source: 'storage' }
  } catch (err) {
    return {
      ok: false,
      source: 'storage',
      code: 'DEMO_STORAGE_CLEAR_FAILED',
      message: '本地演示存储清空失败，请重试。',
      error: err
    }
  }
}

function buildSwimmerPersonalBests(swimmerId, savedRows) {
  const bestMap = new Map()
  const seed = INITIAL_DEMO_PBS[swimmerId] || []
  for (let i = 0; i < seed.length; i++) {
    const item = seed[i]
    const key = `${item.stroke}|${item.distance}|${item.poolType}`
    bestMap.set(key, { ...item })
  }
  const saved = Array.isArray(savedRows) ? savedRows : []
  for (let i = 0; i < saved.length; i++) {
    const row = saved[i]
    if (!row || row.swimmerId !== swimmerId) continue
    const sec = Number(row.timeSeconds)
    if (!isValidTimeSeconds(sec)) continue
    const key = `${row.stroke}|${Number(row.distance)}|${row.poolType}`
    const prev = bestMap.get(key)
    if (!prev || sec < prev.bestSeconds) {
      bestMap.set(key, {
        stroke: row.stroke,
        distance: Number(row.distance),
        poolType: row.poolType,
        bestSeconds: sec
      })
    }
  }
  return Array.from(bestMap.values())
}

const defaultDemoAdapter = {
  async callGetUserContext() {
    return {
      ok: true,
      result: {
        ok: true,
        currentMode: 'club',
        user: {
          _id: DEMO_USER_ID,
          status: 'active',
          currentClubId: DEMO_CLUB_ID
        },
        member: {
          _id: DEMO_MEMBER_ID,
          clubId: DEMO_CLUB_ID,
          role: 'coach',
          status: 'active',
          teamIds: DEMO_TEAM_IDS.slice()
        },
        club: {
          _id: DEMO_CLUB_ID,
          name: '逸泳君开源示例俱乐部',
          status: 'active'
        },
        context: {
          currentClubId: DEMO_CLUB_ID,
          role: 'coach',
          status: 'active',
          teamIds: DEMO_TEAM_IDS.slice()
        }
      }
    }
  },

  async callListTeams() {
    return {
      ok: true,
      result: {
        ok: true,
        teams: DEMO_TEAMS.map(team => ({ ...team }))
      }
    }
  },

  async callListSwimmers(params = {}) {
    const teamId = cleanText(params.teamId)
    if (!DEMO_TEAM_IDS.includes(teamId)) {
      return {
        ok: true,
        result: {
          ok: false,
          error: { code: 'PERMISSION_DENIED', message: '示例队伍不存在' }
        }
      }
    }
    const keyword = cleanText(params.keyword).toLowerCase()
    const pageSize = Math.max(1, Math.min(Number(params.pageSize) || 25, 50))
    const offset = Number.isInteger(Number(params.cursor)) && Number(params.cursor) >= 0 ? Number(params.cursor) : 0

    const filtered = DEMO_SWIMMERS.filter(item => {
      if (item.teamId !== teamId) return false
      if (!keyword) return true
      return item.name.toLowerCase().includes(keyword) || item.swimmerNo.toLowerCase().includes(keyword)
    })

    const slice = filtered.slice(offset, offset + pageSize).map(item => ({ ...item }))
    const nextOffset = offset + slice.length
    const hasMore = nextOffset < filtered.length

    return {
      ok: true,
      result: {
        ok: true,
        context: {
          role: 'coach',
          status: 'active',
          currentClubId: DEMO_CLUB_ID,
          currentTeamId: teamId,
          teamIds: DEMO_TEAM_IDS.slice()
        },
        swimmers: slice,
        hasMore,
        nextCursor: hasMore ? String(nextOffset) : ''
      }
    }
  },

  async callGetSwimmerDetail(params = {}) {
    const swimmerId = cleanText(params.swimmerId)
    const swimmer = DEMO_SWIMMERS.find(item => item._id === swimmerId)
    if (!swimmer) {
      return {
        ok: true,
        result: {
          ok: false,
          error: { code: 'SWIMMER_NOT_FOUND', message: '未找到示例运动员' }
        }
      }
    }
    const team = DEMO_TEAMS.find(item => item._id === swimmer.teamId)
    const storageState = readDemoResultsState()
    // When historical demo storage cannot be read safely, return personalBests: null so
    // club-roster.predictPB pauses PB prediction (returns null) instead of guessing from partial data.
    const performance = storageState.ok
      ? { personalBests: buildSwimmerPersonalBests(swimmer._id, storageState.rows) }
      : { personalBests: null, storageDegraded: true, storageErrorCode: storageState.code }

    return {
      ok: true,
      result: {
        ok: true,
        context: {
          role: 'coach',
          status: 'active',
          currentClubId: DEMO_CLUB_ID,
          teamIds: DEMO_TEAM_IDS.slice()
        },
        swimmer: { ...swimmer },
        team: team ? { ...team } : null,
        profile: {
          canEdit: true,
          swimmerId: swimmer._id
        },
        performance
      }
    }
  },

  async callSaveResult(submission = {}) {
    const swimmerId = cleanText(submission.swimmerId)
    const swimmer = DEMO_SWIMMERS.find(item => item._id === swimmerId)
    if (!swimmer) {
      return {
        ok: true,
        result: {
          ok: false,
          error: { code: 'SWIMMER_NOT_FOUND', message: '运动员不存在' }
        }
      }
    }

    const stroke = cleanText(submission.stroke)
    const poolType = cleanText(submission.poolType)
    const distance = Number(submission.distance)
    const timeSeconds = Number(submission.timeSeconds ?? submission.resultSeconds)
    const resultDate = cleanText(submission.resultDate)
    if (!stroke || !poolType || !isValidDistance(distance) || !isValidTimeSeconds(timeSeconds)) {
      return {
        ok: true,
        result: {
          ok: false,
          error: { code: 'TIME_SECONDS_INVALID', message: '成绩超出现有入档范围。' }
        }
      }
    }

    const storageState = readDemoResultsState()
    if (!storageState.ok) {
      return {
        ok: true,
        result: {
          ok: false,
          error: {
            code: storageState.code,
            message: storageState.message
          }
        }
      }
    }

    const saved = storageState.rows.slice()
    const requestId = extractRequestId(submission)
    const incomingPayload = {
      swimmerId,
      stroke,
      distance,
      poolType,
      timeSeconds,
      ...(resultDate ? { resultDate } : {})
    }

    if (requestId) {
      const existing = saved.find(row => extractRequestId(row) === requestId)
      if (existing) {
        if (!sameSubmissionPayload(existing, incomingPayload)) {
          return {
            ok: true,
            result: {
              ok: false,
              error: {
                code: 'IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_PAYLOAD',
                message: '原请求的成绩或归属已变化，请核查现有档案。'
              }
            }
          }
        }
        return {
          ok: true,
          result: {
            ok: true,
            isPersonalBest: existing.isPersonalBest === true,
            result: {
              _id: existing._id,
              swimmerId: existing.swimmerId
            }
          }
        }
      }
    }

    const prevBests = buildSwimmerPersonalBests(swimmerId, saved)
    const matched = prevBests.find(item => item.stroke === stroke && Number(item.distance) === distance && item.poolType === poolType)
    const isPersonalBest = !matched || timeSeconds < matched.bestSeconds

    const recordId = createDemoRecordId()
    saved.push({
      _id: recordId,
      requestId: requestId || createResultRequestId(),
      swimmerId,
      stroke,
      distance,
      poolType,
      timeSeconds,
      ...(resultDate ? { resultDate } : {}),
      isPersonalBest,
      savedAt: Date.now()
    })

    const writeResult = writeDemoResultsState(saved)
    if (!writeResult.ok) {
      return {
        ok: true,
        result: {
          ok: false,
          error: {
            code: writeResult.code,
            message: writeResult.message,
            outcome: writeResult.outcome
          }
        }
      }
    }

    return {
      ok: true,
      result: {
        ok: true,
        isPersonalBest,
        result: {
          _id: recordId,
          swimmerId
        }
      }
    }
  }
}

const cloudBaseAdapter = {
  callGetUserContext(options = {}) {
    if (!isSafeUserContextOptions(options)) return safeCallFunction('getUserContext')
    return safeCallFunction('getUserContext', {
      safe: true,
      forNextUi: true,
      mode: 'safe'
    })
  },
  callListTeams(data) {
    return safeCallFunction('listTeams', data)
  },
  callListSwimmers(data) {
    return safeCallFunction('listSwimmers', data)
  },
  callGetSwimmerDetail(data) {
    return safeCallFunction('getSwimmerDetail', data)
  },
  callSaveResult(data) {
    return safeCallFunction('saveResult', data)
  }
}

function getAdapter() {
  if (customBackendAdapter) return customBackendAdapter
  if (forceDemoMode) return defaultDemoAdapter
  if (isCloudAvailable()) return cloudBaseAdapter
  return defaultDemoAdapter
}

function enableDemoMode(enabled = true) {
  forceDemoMode = Boolean(enabled)
}

function setBackendAdapter(adapter) {
  if (!adapter || typeof adapter !== 'object') {
    throw new Error('Backend adapter must be an object implementing the required methods.')
  }
  const required = [
    'callGetUserContext',
    'callListTeams',
    'callListSwimmers',
    'callGetSwimmerDetail',
    'callSaveResult'
  ]
  for (let i = 0; i < required.length; i++) {
    if (typeof adapter[required[i]] !== 'function') {
      throw new Error(`Backend adapter is missing method: ${required[i]}`)
    }
  }
  customBackendAdapter = adapter
}

function resetBackendAdapter() {
  customBackendAdapter = null
  forceDemoMode = false
}

function callGetUserContext(options) {
  return getAdapter().callGetUserContext(options)
}

function callListTeams(params) {
  return getAdapter().callListTeams(params)
}

function callListSwimmers(params) {
  return getAdapter().callListSwimmers(params)
}

function callGetSwimmerDetail(params) {
  return getAdapter().callGetSwimmerDetail(params)
}

function callSaveResult(submission) {
  return getAdapter().callSaveResult(submission)
}

module.exports = {
  DEMO_RESULTS_KEY,
  MAX_DEMO_RESULTS,
  isCloudAvailable,
  safeCallFunction,
  createResultRequestId,
  callGetUserContext,
  callListTeams,
  callListSwimmers,
  callGetSwimmerDetail,
  callSaveResult,
  enableDemoMode,
  setBackendAdapter,
  resetBackendAdapter,
  readDemoResultsState,
  listDemoSavedResults,
  clearDemoSavedResults
}
