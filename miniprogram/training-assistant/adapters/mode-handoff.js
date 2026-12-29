const DEFAULT_TTL_MS = 30000
const MAX_TTL_MS = 30000
const AUTH_SESSION_TTL_MS = 60000
const MAX_AUTH_TTL_MS = AUTH_SESSION_TTL_MS
const AUTH_HIDE_TTL_MS = 30000
const ALLOWED_MODES = new Set(['swim-test', 'send-off', 'interval'])
const ALLOWED_ROLES = new Set(['clubAdmin', 'coach'])

// Pure in-memory one-shot pre-render ticket and assistant auth relay.
// Never persists to disk, URL params, or app-wide mutable state.
let pendingTicket = null
let pendingTicketMeta = null
let authSession = null
let authOwnerMode = ''
let inFlightTransfer = null
let sessionGenerationSeq = 0

function cleanText(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function sameTeamList(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function sanitizeAuthPayload(auth) {
  if (!auth || typeof auth !== 'object' || auth.status !== 'allowed') return null
  if (auth.currentMode !== undefined && auth.currentMode !== 'club') return null

  const account = cleanText(auth.account) || cleanText(auth.userId)
  const scope = cleanText(auth.scope) || cleanText(auth.clubId)
  const role = cleanText(auth.role)
  if (!account || !scope || !ALLOWED_ROLES.has(role)) return null
  if (!Array.isArray(auth.teamScope) || !Array.isArray(auth.teams)) return null

  const teamScopeSet = new Set()
  for (let i = 0; i < auth.teamScope.length; i++) {
    const id = cleanText(auth.teamScope[i])
    if (id) teamScopeSet.add(id)
  }
  const teamScope = Array.from(teamScopeSet).sort()

  const teamMap = new Map()
  for (let i = 0; i < auth.teams.length; i++) {
    const row = auth.teams[i]
    if (!row || typeof row !== 'object') return null
    const id = cleanText(row.id)
    if (!id) return null
    if (role === 'coach' && !teamScopeSet.has(id)) return null
    if (!teamMap.has(id)) {
      teamMap.set(id, Object.freeze({ id, name: cleanText(row.name) || '未命名队伍' }))
    }
  }
  const teams = Object.freeze(Array.from(teamMap.values()))
  return {
    account,
    scope,
    role,
    teamScope: Object.freeze(teamScope),
    teams
  }
}

function cloneAuthView(session) {
  if (!session) return null
  return {
    status: 'allowed',
    account: session.account,
    scope: session.scope,
    role: session.role,
    teamScope: session.teamScope.slice(),
    teams: session.teams.map(t => ({ id: t.id, name: t.name }))
  }
}

function clearAssistantAuthSession() {
  authSession = null
  authOwnerMode = ''
  inFlightTransfer = null
  if (pendingTicketMeta) {
    pendingTicketMeta = {
      sessionGeneration: null,
      issuedGeneration: pendingTicketMeta.issuedGeneration || 0
    }
  }
}

function validateLiveAuthSession(now = Date.now()) {
  if (!authSession) return null
  if (!Number.isFinite(authSession.verifiedAt) ||
    !Number.isFinite(authSession.expiresAt) ||
    now < authSession.verifiedAt ||
    now >= authSession.expiresAt ||
    (now - authSession.verifiedAt) >= AUTH_SESSION_TTL_MS) {
    clearAssistantAuthSession()
    return null
  }
  if (authSession.hiddenAt !== null) {
    if (!Number.isFinite(authSession.hiddenAt) ||
      now < authSession.hiddenAt ||
      (now - authSession.hiddenAt) >= AUTH_HIDE_TTL_MS) {
      clearAssistantAuthSession()
      return null
    }
  }
  return authSession
}

function setAssistantAuthSession(auth, { mode = '', preserveGeneration = 0 } = {}) {
  const clean = sanitizeAuthPayload(auth)
  if (!clean) {
    clearAssistantAuthSession()
    return null
  }
  const now = Date.now()
  const existing = authSession &&
    Number.isSafeInteger(preserveGeneration) &&
    preserveGeneration > 0 &&
    authSession.sessionGeneration === preserveGeneration &&
    authSession.account === clean.account &&
    authSession.scope === clean.scope &&
    authSession.role === clean.role &&
    sameTeamList(authSession.teamScope, clean.teamScope)
    ? authSession
    : null
  const sessionGeneration = existing ? existing.sessionGeneration : ++sessionGenerationSeq
  authSession = Object.freeze({
    status: 'allowed',
    account: clean.account,
    scope: clean.scope,
    role: clean.role,
    teamScope: clean.teamScope,
    teams: clean.teams,
    verifiedAt: now,
    expiresAt: now + AUTH_SESSION_TTL_MS,
    hiddenAt: null,
    sessionGeneration
  })
  if (ALLOWED_MODES.has(mode)) {
    authOwnerMode = mode
  }
  if (inFlightTransfer && inFlightTransfer.sessionGeneration !== sessionGeneration) {
    inFlightTransfer = null
  }
  return authSession
}

function getAssistantAuthSession() {
  return validateLiveAuthSession()
}

function parseExpectedHandoff(options) {
  if (!options || typeof options !== 'object') return null
  const ticket = options.ticket
  if (!ticket || typeof ticket !== 'object') return null
  const rawGen = options.sessionGeneration === undefined ? 0 : options.sessionGeneration
  if (typeof rawGen !== 'number' || !Number.isSafeInteger(rawGen) || rawGen < 0) return null
  return { ticket, sessionGeneration: rawGen }
}

function matchesPendingMetaGen(meta, expectedGen) {
  if (!meta || typeof meta !== 'object') return false
  if (expectedGen > 0) {
    return meta.sessionGeneration === expectedGen || meta.issuedGeneration === expectedGen
  }
  return !meta.sessionGeneration && !meta.issuedGeneration
}

function cancelOwnedHandoff(expected) {
  let matchedOwned = false
  if (pendingTicket === expected.ticket && matchesPendingMetaGen(pendingTicketMeta, expected.sessionGeneration)) {
    pendingTicket = null
    pendingTicketMeta = null
    matchedOwned = true
  }
  if (inFlightTransfer &&
    inFlightTransfer.ticket === expected.ticket &&
    expected.sessionGeneration > 0 &&
    inFlightTransfer.sessionGeneration === expected.sessionGeneration) {
    inFlightTransfer = null
    matchedOwned = true
  }
  return matchedOwned
}

function issueModeHandoff({ fromMode, targetMode, ttlMs = DEFAULT_TTL_MS, sessionGeneration = 0 } = {}) {
  if (typeof fromMode !== 'string' || typeof targetMode !== 'string' ||
    fromMode === targetMode || !ALLOWED_MODES.has(fromMode) || !ALLOWED_MODES.has(targetMode)) {
    pendingTicket = null
    pendingTicketMeta = null
    inFlightTransfer = null
    return null
  }
  const truncated = Number.isFinite(ttlMs) ? Math.trunc(ttlMs) : 0
  const safeTtl = truncated > 0
    ? Math.min(MAX_TTL_MS, truncated)
    : DEFAULT_TTL_MS
  const now = Date.now()
  pendingTicket = Object.freeze({
    fromMode,
    targetMode,
    createdAt: now,
    ttlMs: safeTtl
  })
  const issuedGen = Number.isSafeInteger(sessionGeneration) && sessionGeneration > 0 ? sessionGeneration : 0
  const live = issuedGen > 0
    ? validateLiveAuthSession(now)
    : null
  if (live && live.sessionGeneration === issuedGen) {
    pendingTicketMeta = { sessionGeneration: live.sessionGeneration, issuedGeneration: live.sessionGeneration }
    inFlightTransfer = {
      fromMode,
      targetMode,
      sessionGeneration: live.sessionGeneration,
      ticket: pendingTicket,
      consumed: false,
      adopted: false
    }
  } else {
    pendingTicketMeta = { sessionGeneration: null, issuedGeneration: issuedGen }
    inFlightTransfer = null
  }
  return pendingTicket
}

function consumeModeHandoffWithSession(targetMode, options) {
  if (arguments.length > 1) {
    const expected = parseExpectedHandoff(options)
    if (!expected || !pendingTicket || !pendingTicketMeta) return null
    if (pendingTicket !== expected.ticket || pendingTicket.targetMode !== targetMode) return null
    if (!matchesPendingMetaGen(pendingTicketMeta, expected.sessionGeneration)) return null
    const ticket = pendingTicket
    const meta = pendingTicketMeta
    const now = Date.now()
    if (now < ticket.createdAt || (now - ticket.createdAt) >= ticket.ttlMs) {
      pendingTicket = null
      pendingTicketMeta = null
      if (inFlightTransfer && inFlightTransfer.ticket === ticket) {
        inFlightTransfer = null
      }
      return null
    }
    if (expected.sessionGeneration > 0) {
      const live = validateLiveAuthSession(now)
      if (meta.sessionGeneration !== expected.sessionGeneration ||
        !live ||
        live.sessionGeneration !== expected.sessionGeneration) {
        pendingTicket = null
        pendingTicketMeta = null
        if (inFlightTransfer &&
          inFlightTransfer.ticket === ticket &&
          inFlightTransfer.sessionGeneration === expected.sessionGeneration) {
          inFlightTransfer = null
        }
        return null
      }
      pendingTicket = null
      pendingTicketMeta = null
      let boundGeneration = null
      if (inFlightTransfer &&
        inFlightTransfer.ticket === ticket &&
        inFlightTransfer.targetMode === targetMode &&
        inFlightTransfer.sessionGeneration === live.sessionGeneration &&
        !inFlightTransfer.consumed &&
        !inFlightTransfer.adopted) {
        boundGeneration = live.sessionGeneration
        inFlightTransfer.consumed = true
      } else if (inFlightTransfer && inFlightTransfer.ticket === ticket) {
        inFlightTransfer = null
      }
      return boundGeneration ? { ticket, sessionGeneration: boundGeneration } : null
    }
    pendingTicket = null
    pendingTicketMeta = null
    return { ticket, sessionGeneration: null }
  }
  if (!pendingTicket) return null
  const ticket = pendingTicket
  const meta = pendingTicketMeta
  const now = Date.now()
  if (now < ticket.createdAt || (now - ticket.createdAt) >= ticket.ttlMs) {
    pendingTicket = null
    pendingTicketMeta = null
    if (inFlightTransfer && inFlightTransfer.ticket === ticket) {
      inFlightTransfer = null
    }
    return null
  }
  if (ticket.targetMode !== targetMode) return null
  pendingTicket = null
  pendingTicketMeta = null
  let boundGeneration = null
  if (meta && Number.isSafeInteger(meta.sessionGeneration) && meta.sessionGeneration > 0) {
    const live = validateLiveAuthSession(now)
    if (live &&
      live.sessionGeneration === meta.sessionGeneration &&
      inFlightTransfer &&
      inFlightTransfer.ticket === ticket &&
      inFlightTransfer.targetMode === targetMode &&
      inFlightTransfer.sessionGeneration === live.sessionGeneration &&
      !inFlightTransfer.consumed &&
      !inFlightTransfer.adopted) {
      boundGeneration = live.sessionGeneration
      inFlightTransfer.consumed = true
    } else if (inFlightTransfer && inFlightTransfer.ticket === ticket) {
      inFlightTransfer = null
    }
  }
  return { ticket, sessionGeneration: boundGeneration }
}

function consumeModeHandoff(targetMode) {
  const res = consumeModeHandoffWithSession(targetMode)
  return res ? res.ticket : null
}

function claimAssistantAuthSession(targetMode, proof) {
  if (!ALLOWED_MODES.has(targetMode) || !inFlightTransfer) return null
  const transfer = inFlightTransfer
  if (transfer.targetMode !== targetMode ||
    transfer.consumed !== true ||
    transfer.adopted !== false ||
    !transfer.ticket) {
    return null
  }
  const matchesProof = proof === transfer.ticket ||
    (!!proof && typeof proof === 'object' &&
      proof.ticket === transfer.ticket &&
      (proof.sessionGeneration === undefined || proof.sessionGeneration === transfer.sessionGeneration))
  if (!matchesProof) return null
  const now = Date.now()
  if (now < transfer.ticket.createdAt || (now - transfer.ticket.createdAt) >= transfer.ticket.ttlMs) {
    inFlightTransfer = null
    return null
  }
  const live = validateLiveAuthSession(now)
  if (!live || live.sessionGeneration !== transfer.sessionGeneration) {
    inFlightTransfer = null
    return null
  }
  transfer.adopted = true
  inFlightTransfer = null
  if (live.hiddenAt !== null) {
    authSession = Object.freeze({
      status: live.status,
      account: live.account,
      scope: live.scope,
      role: live.role,
      teamScope: live.teamScope,
      teams: live.teams,
      verifiedAt: live.verifiedAt,
      expiresAt: live.expiresAt,
      hiddenAt: null,
      sessionGeneration: live.sessionGeneration
    })
  }
  authOwnerMode = targetMode
  return {
    sessionGeneration: authSession.sessionGeneration,
    verifiedAt: authSession.verifiedAt,
    expiresAt: authSession.expiresAt,
    auth: cloneAuthView(authSession)
  }
}

function markAssistantHidden({ mode = '', sessionGeneration = 0 } = {}) {
  const now = Date.now()
  const live = validateLiveAuthSession(now)
  if (!live) return
  if (Number.isSafeInteger(sessionGeneration) && sessionGeneration > 0 && live.sessionGeneration !== sessionGeneration) {
    return
  }
  if (inFlightTransfer &&
    inFlightTransfer.fromMode === mode &&
    inFlightTransfer.sessionGeneration === live.sessionGeneration) {
    return
  }
  if (authOwnerMode && mode && authOwnerMode !== mode) {
    return
  }
  if (live.hiddenAt === null) {
    authSession = Object.freeze({
      status: live.status,
      account: live.account,
      scope: live.scope,
      role: live.role,
      teamScope: live.teamScope,
      teams: live.teams,
      verifiedAt: live.verifiedAt,
      expiresAt: live.expiresAt,
      hiddenAt: now,
      sessionGeneration: live.sessionGeneration
    })
  }
}

function onAssistantPageUnload({ mode = '', sessionGeneration = 0 } = {}) {
  if (!authSession) return
  if (Number.isSafeInteger(sessionGeneration) && sessionGeneration > 0 && authSession.sessionGeneration !== sessionGeneration) {
    return
  }
  if (inFlightTransfer &&
    inFlightTransfer.fromMode === mode &&
    inFlightTransfer.sessionGeneration === authSession.sessionGeneration) {
    return
  }
  if (authOwnerMode && mode && authOwnerMode !== mode) {
    return
  }
  clearAssistantAuthSession()
}

function cancelModeHandoff(options) {
  if (arguments.length === 0) {
    pendingTicket = null
    pendingTicketMeta = null
    inFlightTransfer = null
    return
  }
  const expected = parseExpectedHandoff(options)
  if (!expected) return
  cancelOwnedHandoff(expected)
}

function clearModeHandoff(options) {
  if (arguments.length === 0) {
    pendingTicket = null
    pendingTicketMeta = null
    clearAssistantAuthSession()
    return
  }
  const expected = parseExpectedHandoff(options)
  if (!expected) return
  const matchedOwned = cancelOwnedHandoff(expected)
  if (matchedOwned &&
    expected.sessionGeneration > 0 &&
    authSession &&
    authSession.sessionGeneration === expected.sessionGeneration &&
    !pendingTicket &&
    !inFlightTransfer) {
    clearAssistantAuthSession()
  }
}

module.exports = {
  DEFAULT_TTL_MS,
  MAX_TTL_MS,
  AUTH_SESSION_TTL_MS,
  MAX_AUTH_TTL_MS,
  AUTH_HIDE_TTL_MS,
  setAssistantAuthSession,
  getAssistantAuthSession,
  clearAssistantAuthSession,
  issueModeHandoff,
  consumeModeHandoff,
  consumeModeHandoffWithSession,
  claimAssistantAuthSession,
  markAssistantHidden,
  onAssistantPageUnload,
  cancelModeHandoff,
  clearModeHandoff
}
