const cloud = require('../../utils/cloud')

const TRAINING_ROLES = ['clubAdmin', 'coach']
const DENIED = [
  'USER_NOT_FOUND', 'USER_NOT_ACTIVE', 'CLUB_REQUIRED', 'CLUB_NOT_AVAILABLE',
  'ACTIVE_MEMBER_NOT_FOUND', 'PERMISSION_DENIED'
]

function payload(response) {
  return response && response.ok === true && response.result && response.result.ok === true
    ? response.result : null
}

function text(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function sameOwner(left, right) {
  return !!left && !!right && left.account === right.account && left.scope === right.scope
}

function sameIdentity(left, right) {
  return left?.status === 'allowed' && right?.status === 'allowed' && sameOwner(left, right) &&
    left.role === right.role && left.teamScope.length === right.teamScope.length &&
    left.teamScope.every((id, index) => id === right.teamScope[index])
}

async function readIdentity(current, api) {
  // The full context exposes IDs. The safe projection only exposes labels and opaque fingerprints.
  const value = payload(await api.callGetUserContext())
  if (!current()) return null
  if (!value) return { status: 'unknown' }
  const { user, member, club, context } = value
  if (value.currentMode !== 'club' || user?.status !== 'active' || member?.status !== 'active' ||
    club?.status !== 'active' || !TRAINING_ROLES.includes(member.role)) return { status: 'denied' }

  const account = text(user._id)
  const scope = text(club._id)
  if (!account || !scope || user.currentClubId !== scope || member.clubId !== scope ||
    context?.currentClubId !== scope || context.role !== member.role ||
    !Array.isArray(member.teamIds) || !Array.isArray(context.teamIds)) return { status: 'unknown', changed: true }

  const teamScope = [...new Set(member.teamIds.map(text).filter(Boolean))].sort()
  const contextualTeams = [...new Set(context.teamIds.map(text).filter(Boolean))].sort()
  if (teamScope.length !== contextualTeams.length || teamScope.some((id, i) => id !== contextualTeams[i])) {
    return { status: 'unknown', changed: true }
  }
  return { status: 'allowed', account, scope, role: member.role, teamScope }
}

async function authorize(current, api = cloud) {
  const identity = await readIdentity(current, api)
  if (!current() || identity?.status !== 'allowed') return current() ? identity : null

  // Picker rows carry club IDs and use strict current-club membership.
  const response = await api.callListTeams({ picker: true, mode: 'picker' })
  if (!current()) return null
  const list = payload(response)
  if (!list) {
    const error = response && response.result && response.result.error
    return { status: DENIED.includes(error?.code) ? 'denied' : 'unknown' }
  }

  const verified = await readIdentity(current, api)
  if (!current()) return null
  if (verified?.status !== 'allowed') return verified
  if (!sameIdentity(identity, verified) || !Array.isArray(list.teams)) return { status: 'unknown', changed: true }
  const teams = []
  for (const row of list.teams) {
    const id = text(row?._id)
    if (!id || row.clubId !== verified.scope ||
      (verified.role === 'coach' && !verified.teamScope.includes(id))) return { status: 'unknown', changed: true }
    if (row.status === 'active' && !row.disabledAt && !teams.some(team => team.id === id)) {
      teams.push({ id, name: text(row.teamName || row.name) || '未命名队伍' })
    }
  }
  return { ...verified, teams }
}

function permits(auth, owner, people) {
  return auth?.status === 'allowed' && sameOwner(auth, owner) &&
    people.every(person => !person || auth.teams.some(team => team.id === person.teamId))
}

function emptyRosterPage() {
  return { swimmers: new Set(), visited: new Set(), cursor: '' }
}

async function readRoster(query, page, current, api = cloud) {
  const { auth, teamId, keyword } = query
  const invalid = () => new Error('名单权限发生变化，请重新核验授权。')
  if (!permits(auth, auth, [{ teamId }])) throw invalid()
  const before = await readIdentity(current, api)
  if (!current()) return null
  if (!sameIdentity(auth, before)) throw invalid()
  const rows = []
  const swimmers = new Set(page.swimmers)
  const visited = new Set(page.visited)
  let cursor = page.cursor
  let hasMore = true
  while (hasMore && !rows.length) {
    const response = await api.callListSwimmers({ status: 'active', teamId, keyword, cursor, pageSize: 25 })
    if (!current()) return null
    const value = payload(response)
    if (!value || !Array.isArray(value.swimmers)) throw new Error('名单读取失败，可使用运动员编号。')
    const context = value.context
    if (context?.role !== auth.role || context.status !== 'active' || context.currentClubId !== auth.scope ||
      context.currentTeamId !== teamId || (auth.role === 'coach' && !context.teamIds?.includes(teamId)) ||
      value.swimmers.some(row => row?.clubId !== auth.scope || row.teamId !== teamId)) throw invalid()

    value.swimmers.forEach(swimmer => {
      const id = text(swimmer._id)
      if (!id || swimmers.has(id)) return
      swimmers.add(id)
      const swimmerNo = text(swimmer.swimmerNo)
      rows.push({ id, name: text(swimmer.name) || '未命名运动员', teamId, ...(swimmerNo ? { swimmerNo } : {}) })
    })
    hasMore = value.hasMore === true
    visited.add(cursor)
    if (hasMore) {
      const next = text(value.nextCursor)
      if (!next || visited.has(next)) throw new Error('名单分页未推进，请重新查询。')
      cursor = next
    }
  }
  const after = await readIdentity(current, api)
  if (!current()) return null
  if (!sameIdentity(auth, after)) throw invalid()
  return { rows, swimmers, visited, cursor, hasMore }
}

async function verifyAthlete(auth, candidate, current, api = cloud) {
  if (!permits(auth, auth, [candidate])) throw new Error('该运动员的队伍权限已变更。')
  const result = payload(await api.callGetSwimmerDetail({ swimmerId: candidate.id, lite: true }))
  if (!current()) return null
  const verified = await readIdentity(current, api)
  if (!current()) return null
  if (!sameIdentity(auth, verified)) {
    const error = new Error('俱乐部身份或队伍权限待重新核验。')
    error.code = 'ROSTER_AUTH_CHANGED'
    throw error
  }
  const swimmer = result?.swimmer
  const team = result?.team
  if (!swimmer || swimmer._id !== candidate.id || swimmer.clubId !== auth.scope || swimmer.teamId !== candidate.teamId ||
    (swimmer.status && swimmer.status !== 'active') || result.context?.currentClubId !== auth.scope || result.context?.role !== auth.role ||
    result.context?.status !== 'active' || (auth.role === 'coach' && !result.context?.teamIds?.includes(candidate.teamId)) ||
    team?._id !== candidate.teamId || team.clubId !== auth.scope || (team.status && team.status !== 'active')) {
    throw new Error('当前运动员或队伍已变更，或暂时无法核验。')
  }
  return { id: candidate.id, teamId: candidate.teamId, name: text(swimmer.name) || '未命名运动员' }
}

async function predictPB(athleteId, project, current, api = cloud) {
  const result = payload(await api.callGetSwimmerDetail({ swimmerId: athleteId, safe: true }))
  const bests = result?.performance?.personalBests
  if (!current() || result?.profile?.canEdit !== true || result.profile.swimmerId !== athleteId || !Array.isArray(bests)) return null
  const matches = bests.filter(item => item.stroke === project.stroke && Number(item.distance) === project.distance && item.poolType === project.poolType)
  if (!matches.length) return true
  return matches.length === 1 && Number(matches[0].bestSeconds) > 0 ? project.timeSeconds < Number(matches[0].bestSeconds) : null
}

module.exports = { authorize, permits, readRoster, sameIdentity, sameOwner, emptyRosterPage, verifyAthlete, predictPB }
