const {
  issueModeHandoff,
  getAssistantAuthSession,
  cancelModeHandoff,
  clearModeHandoff
} = require('./mode-handoff')

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

const DEFAULT_MODE_SPECS = Object.freeze({
  session: Object.freeze({
    kind: 'root',
    handoffMode: 'swim-test',
    enabled: true
  }),
  drill: Object.freeze({
    kind: 'child',
    handoffMode: 'send-off',
    selector: '#drillHost',
    instanceIdKey: '_drillInstanceId',
    loadMode: 'send-off',
    enabled: true
  }),
  interval: Object.freeze({
    kind: 'child',
    handoffMode: 'interval',
    selector: '#intervalHost',
    instanceIdKey: '_hostInstanceId',
    loadMode: 'interval',
    enabled: true
  })
})

function buildReadOnlyModeSpecs(customSpecs) {
  if (!customSpecs || typeof customSpecs !== 'object') return DEFAULT_MODE_SPECS
  const out = Object.create(null)
  const keys = Object.keys(customSpecs)
  for (let i = 0; i < keys.length; i++) {
    const mode = keys[i]
    if (!mode || UNSAFE_KEYS.has(mode)) continue
    const raw = customSpecs[mode]
    if (!raw || typeof raw !== 'object') continue
    out[mode] = Object.freeze({ ...raw })
  }
  return Object.freeze(out)
}

function getModeSpec(specs, mode) {
  if (!specs || typeof mode !== 'string' || !mode || UNSAFE_KEYS.has(mode)) return null
  if (!Object.prototype.hasOwnProperty.call(specs, mode)) return null
  const spec = specs[mode]
  return spec && typeof spec === 'object' ? spec : null
}

function isValidRootSpec(spec) {
  return Boolean(
    spec &&
    spec.kind === 'root' &&
    spec.enabled === true &&
    typeof spec.handoffMode === 'string' && spec.handoffMode.trim()
  )
}

function isValidChildSpec(spec) {
  return Boolean(
    spec &&
    spec.kind === 'child' &&
    spec.enabled === true &&
    typeof spec.selector === 'string' && spec.selector.trim() &&
    typeof spec.instanceIdKey === 'string' && spec.instanceIdKey.trim() && !UNSAFE_KEYS.has(spec.instanceIdKey) &&
    typeof spec.handoffMode === 'string' && spec.handoffMode.trim() &&
    typeof spec.loadMode === 'string' && spec.loadMode.trim()
  )
}

function hasChildTeardown(child) {
  return Boolean(child && (typeof child._hostTeardown === 'function' || typeof child.onUnload === 'function'))
}

function isThenable(value) {
  if (value == null || (typeof value !== 'object' && typeof value !== 'function')) return false
  try {
    return typeof value.then === 'function'
  } catch (err) {
    return true
  }
}

function isValidSyncBackApproval(approval) {
  if (approval === true) return true
  if (approval === null || typeof approval !== 'object' || isThenable(approval)) return false
  return Object.prototype.toString.call(approval) === '[object Object]'
}

function parsePathSegments(path) {
  return String(path).replace(/\[(\d+)\]/g, '.$1').split('.')
}

function applyPatchToData(data, patch) {
  if (!data || !patch || typeof patch !== 'object') return
  const keys = Object.keys(patch)
  for (let i = 0; i < keys.length; i++) {
    const rawKey = keys[i]
    const parts = parsePathSegments(rawKey)
    let cur = data
    let blocked = false
    for (let j = 0; j < parts.length - 1; j++) {
      const seg = parts[j]
      if (UNSAFE_KEYS.has(seg)) {
        blocked = true
        break
      }
      const nextSeg = parts[j + 1]
      if (cur[seg] === undefined || cur[seg] === null || typeof cur[seg] !== 'object') {
        cur[seg] = /^\d+$/.test(nextSeg) ? [] : {}
      }
      cur = cur[seg]
    }
    if (blocked) continue
    const leaf = parts[parts.length - 1]
    if (!UNSAFE_KEYS.has(leaf)) {
      cur[leaf] = patch[rawKey]
    }
  }
}

function mergePatch(target, patch) {
  if (!patch || typeof patch !== 'object') return
  const keys = Object.keys(patch)
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]
    if (!key.includes('.') && !key.includes('[')) {
      const prefixDot = key + '.'
      const prefixBracket = key + '['
      const existing = Object.keys(target)
      for (let j = 0; j < existing.length; j++) {
        const ek = existing[j]
        if (ek.startsWith(prefixDot) || ek.startsWith(prefixBracket)) {
          delete target[ek]
        }
      }
    }
    target[key] = patch[key]
  }
}

function readTopPage(fallback) {
  if (typeof getCurrentPages !== 'function') return fallback
  const pages = getCurrentPages() || []
  return pages.length ? pages[pages.length - 1] : fallback
}

// A failed single-page back may launch one redirect. Each API can report both
// success/fail and complete, and callbacks from either leg can arrive late.
function navigateBackWithFallback({ current, canRedirect, finish }) {
  const singlePage = typeof getCurrentPages === 'function' && (getCurrentPages() || []).length === 1
  function run(api, options, allowRedirect) {
    let settled = false
    const done = (ok, failed = !ok) => {
      if (settled || !current()) return
      settled = true
      if (failed && allowRedirect && singlePage && canRedirect() && typeof wx.redirectTo === 'function') {
        run('redirectTo', { url: '/pages/index/index' }, false)
      } else {
        finish(ok)
      }
    }
    try {
      wx[api]({
        ...options,
        success: () => done(true),
        fail: () => done(false),
        complete: res => done(/:ok\b/.test(res?.errMsg || ''), /:fail\b/.test(res?.errMsg || ''))
      })
    } catch (err) {
      done(false)
    }
  }
  run('navigateBack', { delta: 1 }, true)
}

function createModeHost(hostPage, { mountTimeoutMs = 2000, backTimeoutMs = 2000, backRetryMs = 250, modeSpecs: customModeSpecs } = {}) {
  const safeBackRetryMs = Math.max(50, Math.min(backRetryMs, backTimeoutMs))
  const modeSpecs = customModeSpecs === undefined ? DEFAULT_MODE_SPECS : buildReadOnlyModeSpecs(customModeSpecs)
  const host = {
    _activeMode: 'session',
    _hostGen: 1,
    _opLock: null,
    _pageVisible: false,
    _unloaded: false,
    _activeChild: null,
    _mountedGen: 0,
    _pendingReady: null,
    _pendingResize: null,
    _pendingHandoff: null,
    _mountTimer: null,
    _backTimer: null,
    _backToken: 0,
    _hostPageRef: readTopPage(hostPage),

    get _drillChild() {
      return this._activeMode === 'drill' ? this._activeChild : null
    },

    get _drillMountedGen() {
      return this._activeMode === 'drill' ? this._mountedGen : 0
    },

    _getModeSpec(mode) {
      return getModeSpec(modeSpecs, mode)
    },

    _isChildMode(mode) {
      return isValidChildSpec(this._getModeSpec(mode))
    },

    getActiveMode() {
      return this._activeMode
    },

    getHostGen() {
      return this._hostGen
    },

    isLocked() {
      return this._opLock !== null
    },

    _releaseLock(token) {
      if (this._opLock && (!token || this._opLock.token === token)) {
        this._opLock = null
      }
    },

    _beginHandoff(source, fromMode, targetMode) {
      const sessionGeneration = source._handoffSessionGeneration || 0
      const ticket = issueModeHandoff({ fromMode, targetMode, sessionGeneration })
      if (!ticket) return false
      this._pendingHandoff = { ticket, sessionGeneration }
      return true
    },

    _abortHandoff() {
      const pending = this._pendingHandoff
      if (!pending) return
      this._pendingHandoff = null
      const live = getAssistantAuthSession()
      // The relay is shared. Only revoke the ticket and authorization owned by this handoff.
      if (live && live.sessionGeneration !== pending.sessionGeneration) cancelModeHandoff(pending)
      else clearModeHandoff(pending)
    },

    _finishHandoff(target) {
      // onShow claims synchronously. A missing/expired proof requires fresh authorization.
      if (target._relayedAuthActive) this._pendingHandoff = null
      else this._abortHandoff()
    },

    _clearMountWatchdog() {
      if (this._mountTimer !== null) {
        clearTimeout(this._mountTimer)
        this._mountTimer = null
      }
    },

    _armMountWatchdog(expectedGen, expectedMode = this._activeMode) {
      this._clearMountWatchdog()
      const timer = setTimeout(() => {
        if (this._mountTimer !== timer) return
        this._mountTimer = null
        if (this._unloaded || !this._pageVisible || this._activeMode !== expectedMode || this._hostGen !== expectedGen) return
        if (this._mountedGen === expectedGen && this._activeChild) return
        this._rollbackToSession()
      }, mountTimeoutMs)
      this._mountTimer = timer
    },

    _selectModeComponent(mode) {
      const spec = this._getModeSpec(mode)
      if (!isValidChildSpec(spec)) return null
      if (typeof hostPage.selectComponent !== 'function') return null
      try {
        return hostPage.selectComponent(spec.selector) || null
      } catch (err) {
        return null
      }
    },

    _selectDrillComponent() {
      return this._selectModeComponent('drill')
    },

    batchHostSetData(fn) {
      if (!hostPage._hostRawSetData && typeof hostPage.setData === 'function') {
        hostPage._hostRawSetData = hostPage.setData
      }
      const rawSetData = hostPage._hostRawSetData
      const prevSetData = hostPage.setData
      const mergedPatch = {}
      const nestedBatch = prevSetData !== rawSetData
      if (!nestedBatch) {
        hostPage.setData = patch => {
          applyPatchToData(hostPage.data, patch)
          mergePatch(mergedPatch, patch)
        }
      }
      try {
        return fn()
      } finally {
        if (!nestedBatch) {
          hostPage.setData = prevSetData
          if (!hostPage._unloading && !this._unloaded && typeof rawSetData === 'function' && Object.keys(mergedPatch).length > 0) {
            rawSetData.call(hostPage, mergedPatch)
          }
        }
      }
    },

    onHostPageLoad() {
      this._hostPageRef = readTopPage(hostPage)
      this._activeMode = 'session'
      this._unloaded = false
      this._opLock = null
      this._activeChild = null
      this._mountedGen = 0
      this._pendingReady = null
      this._pendingResize = null
      this._clearMountWatchdog()
      this._clearBackWatchdog()
    },

    isTopHostPage() {
      if (typeof getCurrentPages !== 'function') return false
      const pages = getCurrentPages() || []
      if (!pages.length) return false
      const top = pages[pages.length - 1]
      return top === hostPage || top?._host === this || (!!this._hostPageRef && top === this._hostPageRef)
    },

    canSwitchFromSession() {
      if (this._unloaded || this.isLocked() || this._activeMode !== 'session' || !this._pageVisible) return false
      if (!hostPage._visible || hostPage._unloading || hostPage._unloaded || hostPage._leaving || hostPage._leavingAssistant) {
        return false
      }
      if (hostPage._rejectIfHandoffSyncing()) return false
      if (!hostPage._hasScope() || hostPage._auth?.status !== 'allowed') return false
      if (hostPage._phase() !== 'IDLE' || hostPage._session) return false
      if (hostPage._submitRun || hostPage._exportRun || hostPage._matchRun ||
        hostPage.data?.submitting || hostPage.data?.exporting || hostPage.data?.matching ||
        hostPage.data?.leaving || hostPage.data?.rosterOpen || hostPage.data?.historyOpen ||
        hostPage.data?.confirmEnd || hostPage._endPrompt || hostPage._contact || hostPage._needsResume) {
        return false
      }
      if (hostPage._storageError || hostPage._storeProblem || hostPage._preferenceError ||
        hostPage._saveTimer || !hostPage._store || hostPage._store.review) {
        return false
      }
      if (typeof hostPage._closeSessionSafely === 'function' && !hostPage._closeSessionSafely()) return false
      return true
    },

    _matchesModeEvent(mode, detail) {
      const spec = this._getModeSpec(mode)
      if (!isValidChildSpec(spec)) return false
      return !this._unloaded && this._activeMode === mode && hostPage.data?.activeMode === mode &&
        detail?.hostGen === this._hostGen && Number.isSafeInteger(detail.instanceId) && detail.instanceId > 0
    },

    _matchesDrillEvent(detail) {
      return this._matchesModeEvent('drill', detail)
    },

    _activeEventChild(detail, mode = this._activeMode) {
      const spec = this._getModeSpec(mode)
      if (!isValidChildSpec(spec)) return null
      if (!this._matchesModeEvent(mode, detail) || !this._pageVisible || this.isLocked()) return null
      const child = this._activeChild
      if (!child || this._mountedGen !== this._hostGen || child._hostGen !== this._hostGen ||
        child[spec.instanceIdKey] !== detail.instanceId || child._hostBound !== true || !child._hostActivated ||
        !child._componentReady || !child._visible || child._unloading || child._unloaded ||
        child._hostDetached || child._leavingAssistant || child.data?.hostPreview) return null
      return child
    },

    canSwitchFromDrill(child) {
      if (this._unloaded || this.isLocked() || this._activeMode !== 'drill' || !this._pageVisible) return false
      if (!child || child !== this._drillChild) return false
      if (!child._visible || child._unloading || child._unloaded || child._hostDetached ||
        child._leavingAssistant || child._modeBlocked) {
        return false
      }
      if (typeof child._enforceRelayedAuthFreshness === 'function' && !child._enforceRelayedAuthFreshness()) {
        return false
      }
      if (child._handoffPreview || !child._hasScope() || child._auth?.status !== 'allowed') return false
      if (child._session || child.data?.phase !== 'IDLE') return false
      if (child._exportRun || child._matchRun || child._rosterActiveToken || child._leaveModalOpen ||
        child.data?.exporting || child.data?.matching || child.data?.rosterBusy ||
        child.data?.rosterOpen || child.data?.historyOpen || child.data?.reassignOpen ||
        child.data?.periodModalOpen || child.data?.distanceModalOpen || child._confirmFinishOpen) {
        return false
      }
      if (typeof child._hasAnyContactOrRawTouch === 'function' && child._hasAnyContactOrRawTouch()) return false
      if (typeof child._hasActiveContacts === 'function' && child._hasActiveContacts()) return false
      if (child._saveTimer || child._sessionStorageError || child._storeProblem ||
        child._preferencesError || child._saveFailureKind || child._pendingBeginAuthRevoked) {
        return false
      }
      const store = child._store
      if (!store || store.unconfirmed || store.writeProtected || store.review ||
        store.archiveConflict || store.archiveReadError || store.reloadRequired ||
        store.readFailed || store.protectionReason) {
        return false
      }
      if (typeof child._hasUnsavedSessionChanges === 'function' && child._hasUnsavedSessionChanges()) return false
      return true
    },

    _canSwitchFromChild(mode, spec, child) {
      if (mode === 'drill') return this.canSwitchFromDrill(child)
      if (this._unloaded || this.isLocked() || this._activeMode !== mode || !this._pageVisible) return false
      if (!child || child !== this._activeChild) return false
      if (!child._visible || child._unloading || child._unloaded || child._hostDetached ||
        child._leavingAssistant || child._modeBlocked) {
        return false
      }
      const hasSpecGuard = typeof spec?.canSwitchFrom === 'function'
      const hasChildGuard = typeof child._guardActiveLeave === 'function'
      if (!hasSpecGuard && !hasChildGuard) return false
      if (hasSpecGuard) {
        try {
          if (spec.canSwitchFrom(child, hostPage, this) !== true) return false
        } catch (err) {
          return false
        }
      }
      return true
    },

    _approveChildLeaveForSwitch(mode, spec, child) {
      if (mode === 'drill' || typeof child._guardActiveLeave === 'function') {
        if (typeof child._guardActiveLeave !== 'function') return false
        let allowed = false
        try {
          child._guardActiveLeave('modeSwitch', () => { allowed = true })
        } catch (err) {
          return false
        }
        return allowed
      }
      return typeof spec?.canSwitchFrom === 'function'
    },

    switchToMode(targetMode, event) {
      const targetSpec = this._getModeSpec(targetMode)
      if (!targetSpec || targetSpec.enabled !== true || targetMode === this._activeMode) return false
      if (this._unloaded || this.isLocked() || !this._pageVisible) return false

      const sourceMode = this._activeMode
      const sourceSpec = this._getModeSpec(sourceMode)
      if (!sourceSpec || sourceSpec.enabled !== true) return false
      if (sourceSpec.handoffMode === targetSpec.handoffMode) return false

      if (sourceSpec.kind === 'root' && targetSpec.kind === 'child') {
        if (!isValidRootSpec(sourceSpec) || !isValidChildSpec(targetSpec)) return false
        if (!this.canSwitchFromSession()) return false
        const token = {}
        const lock = { type: 'switch', target: targetMode, gen: this._hostGen, token }
        this._opLock = lock
        if (!this._beginHandoff(hostPage, sourceSpec.handoffMode, targetSpec.handoffMode)) {
          this._releaseLock(token)
          return false
        }
        let nextGen = this._hostGen
        try {
          this.batchHostSetData(() => {
            hostPage._hostDeactivateSession()
            nextGen = ++this._hostGen
            lock.gen = nextGen
            this._activeMode = targetMode
            this._activeChild = null
            this._mountedGen = 0
            this._pendingReady = null
            this._pendingResize = null
            this._armMountWatchdog(nextGen, targetMode)
            hostPage.setData({ activeMode: targetMode, hostMountGen: nextGen })
          })
        } catch (err) {
          this._rollbackToSession()
          return false
        }
        return !this._unloaded && this._activeMode === targetMode && this._hostGen === nextGen
      }

      if (sourceSpec.kind === 'child' && targetSpec.kind === 'root') {
        if (targetMode !== 'session' || !isValidChildSpec(sourceSpec) || !isValidRootSpec(targetSpec)) return false
        const child = this._activeEventChild(event?.detail, sourceMode)
        if (!hasChildTeardown(child)) return false
        if (!this._canSwitchFromChild(sourceMode, sourceSpec, child)) return false
        const token = {}
        const lock = { type: 'switch', target: 'session', gen: this._hostGen, token }
        this._opLock = lock
        if (!this._approveChildLeaveForSwitch(sourceMode, sourceSpec, child)) {
          this._releaseLock(token)
          return false
        }
        if (!this._beginHandoff(child, sourceSpec.handoffMode, targetSpec.handoffMode)) {
          this._releaseLock(token)
          return false
        }
        let nextGen = this._hostGen
        try {
          this._clearMountWatchdog()
          this._pendingReady = null
          this._pendingResize = null
          if (typeof child._hostTeardown === 'function') child._hostTeardown()
          else if (typeof child.onUnload === 'function') child.onUnload()
          else throw new Error('Child teardown missing')
          this._activeChild = null
          this._mountedGen = 0
          nextGen = ++this._hostGen
          lock.gen = nextGen
          this._activeMode = 'session'
          this.batchHostSetData(() => {
            hostPage.setData({ activeMode: 'session' })
            hostPage._hostReactivateSession({ shouldShow: this._pageVisible })
          })
          this._finishHandoff(hostPage)
          if (this._hostGen === nextGen) this._releaseLock(token)
          return true
        } catch (err) {
          this._rollbackToSession()
          return false
        }
      }

      if (sourceSpec.kind === 'child' && targetSpec.kind === 'child') {
        if (!isValidChildSpec(sourceSpec) || !isValidChildSpec(targetSpec)) return false
        const child = this._activeEventChild(event?.detail, sourceMode)
        if (!hasChildTeardown(child)) return false
        if (!this._canSwitchFromChild(sourceMode, sourceSpec, child)) return false
        const token = {}
        const lock = { type: 'switch', target: targetMode, gen: this._hostGen, token }
        this._opLock = lock
        if (!this._approveChildLeaveForSwitch(sourceMode, sourceSpec, child)) {
          this._releaseLock(token)
          return false
        }
        if (!this._beginHandoff(child, sourceSpec.handoffMode, targetSpec.handoffMode)) {
          this._releaseLock(token)
          return false
        }
        let nextGen = this._hostGen
        try {
          this._clearMountWatchdog()
          this._pendingReady = null
          this._pendingResize = null
          if (typeof child._hostTeardown === 'function') child._hostTeardown()
          else if (typeof child.onUnload === 'function') child.onUnload()
          else throw new Error('Child teardown missing')
          this._activeChild = null
          this._mountedGen = 0
          nextGen = ++this._hostGen
          lock.gen = nextGen
          this._activeMode = targetMode
          this._armMountWatchdog(nextGen, targetMode)
          this.batchHostSetData(() => {
            hostPage.setData({ activeMode: targetMode, hostMountGen: nextGen })
          })
        } catch (err) {
          this._rollbackToSession()
          return false
        }
        return !this._unloaded && this._activeMode === targetMode && this._hostGen === nextGen
      }

      return false
    },

    switchToDrill() {
      return this.switchToMode('drill')
    },

    onModeReady(mode, event) {
      const spec = this._getModeSpec(mode)
      if (!isValidChildSpec(spec)) return false
      const detail = event?.detail
      if (!this._matchesModeEvent(mode, detail) || this._activeChild) return false
      const child = this._selectModeComponent(mode)
      if (!child || child[spec.instanceIdKey] !== detail.instanceId || child.data?.hostGen !== detail.hostGen ||
        !child._componentReady || child._hostDetached || child._unloaded || child._unloading) return false
      if (!this._pageVisible) {
        this._pendingReady = { mode, hostGen: detail.hostGen, instanceId: detail.instanceId }
        return true
      }
      const lock = this._opLock
      if (lock?.type !== 'switch' || lock.target !== mode || lock.gen !== detail.hostGen) return false
      const gen = detail.hostGen
      const checkGen = () => !this._unloaded && this._activeMode === mode &&
        this._hostGen === gen && this._activeChild === child
      const expectedHandoff = this._pendingHandoff
        ? { ticket: this._pendingHandoff.ticket, sessionGeneration: this._pendingHandoff.sessionGeneration }
        : null
      this._activeChild = child
      try {
        child._hostBind({ gen, checkGen, isLocked: () => this.isLocked(), expectedHandoff })
        if (!child._hostBound || child._hostGen !== gen) throw new Error('Child binding failed')
        child.onLoad({ mode: spec.loadMode })
        if (!checkGen() || !this._pageVisible || child._hostDetached || child._unloaded) throw new Error('Child mount aborted')
        child.onShow()
        if (this._pendingResize?.mode === mode && this._pendingResize.gen === gen) {
          child.onResize?.(this._pendingResize.arg)
        }
        if (!checkGen() || !this._pageVisible || !child._visible || child._hostDetached || child._unloaded) {
          throw new Error('Child activation aborted')
        }
        child._hostActivate()
        this._finishHandoff(child)
        this._mountedGen = gen
        this._pendingResize = null
        this._clearMountWatchdog()
        this._releaseLock(lock.token)
        return true
      } catch (err) {
        if (checkGen()) this._rollbackToSession()
        return false
      }
    },

    onDrillReady(event) {
      return this.onModeReady('drill', event)
    },

    switchToSession(event) {
      return this.switchToMode('session', event)
    },

    _rollbackToSession() {
      this._abortHandoff()
      this._clearMountWatchdog()
      this._pendingReady = null
      this._pendingResize = null
      const child = this._activeChild
      this._activeChild = null
      this._mountedGen = 0
      if (child) {
        try {
          if (typeof child._hostTeardown === 'function') child._hostTeardown()
          else child.onUnload?.()
        } catch (err) { /* Cleanup best-effort during rollback. */ }
      }
      this._hostGen++
      this._activeMode = 'session'
      this._opLock = null
      if (this._unloaded || hostPage._unloading) return
      try {
        this.batchHostSetData(() => {
          hostPage.setData({ activeMode: 'session' })
          hostPage._hostReactivateSession({ shouldShow: this._pageVisible })
        })
      } catch (err) { /* Keep lock cleared so user can retry or navigate back. */ }
    },

    forwardShow() {
      if (this._unloaded) return true
      this._pageVisible = true
      if (this._opLock?.type === 'back' && this._backTimer === null && this._opLock.current?.()) {
        this._armBackWatchdog(this._opLock)
      }
      const activeMode = this._activeMode
      if (!this._isChildMode(activeMode)) return false
      if (this._activeChild && this._mountedGen === this._hostGen) {
        this._activeChild.onShow?.()
      } else {
        if (!this._opLock) this._opLock = { type: 'switch', target: activeMode, gen: this._hostGen, token: {} }
        if (this._mountTimer === null) this._armMountWatchdog(this._hostGen, activeMode)
        const pending = this._pendingReady
        this._pendingReady = null
        if (pending && pending.mode === activeMode) {
          this.onModeReady(activeMode, { detail: { hostGen: pending.hostGen, instanceId: pending.instanceId } })
        }
      }
      return true
    },

    forwardHide() {
      if (this._opLock && this._opLock.type === 'switch' && this._activeMode === 'session' &&
        this._isChildMode(this._opLock.target)) {
        return false
      }
      this._pageVisible = false
      this._clearBackWatchdog()
      const activeMode = this._activeMode
      if (!this._isChildMode(activeMode)) return false
      if (this._activeChild && this._mountedGen === this._hostGen) {
        this._activeChild._approvedHostBack = null
        this._activeChild.onHide?.()
      } else {
        this._clearMountWatchdog()
        this._abortHandoff()
        if (this._opLock && this._opLock.type === 'switch' && this._opLock.target === activeMode) {
          this._releaseLock(this._opLock.token)
        }
      }
      return true
    },

    forwardResize(res) {
      const activeMode = this._activeMode
      if (!this._isChildMode(activeMode)) return false
      if (this._activeChild && this._mountedGen === this._hostGen) {
        this._pendingResize = null
        this._activeChild.onResize?.(res)
      } else {
        this._pendingResize = { mode: activeMode, gen: this._hostGen, arg: res }
      }
      return true
    },

    forwardUnload() {
      if (this._unloaded) return
      const activeMode = this._activeMode
      const activeChild = this._activeChild
      this._unloaded = true
      this._pageVisible = false
      this._abortHandoff()
      this._pendingReady = null
      this._pendingResize = null
      this._clearMountWatchdog()
      this._clearBackWatchdog()
      this._backToken++
      this._opLock = null
      this._hostGen++
      const child = activeChild || (this._isChildMode(activeMode) ? this._selectModeComponent(activeMode) : null)
      this._activeChild = null
      this._mountedGen = 0
      if (child) {
        try {
          if (typeof child._hostTeardown === 'function') child._hostTeardown()
          else child.onUnload?.()
        } catch (err) { /* Ensure host unload always finishes. */ }
      }
    },

    _clearBackWatchdog() {
      if (this._backTimer !== null) clearTimeout(this._backTimer)
      this._backTimer = null
    },

    _armBackWatchdog(lock, delayMs = backTimeoutMs) {
      this._clearBackWatchdog()
      const timer = setTimeout(() => {
        if (this._backTimer !== timer || !lock.current()) return
        this._backTimer = null
        if (!this._pageVisible) return
        if (this.isTopHostPage()) {
          lock.finish(false)
          return
        }
        // Page is still visible, but stack top is temporarily empty or unconfirmed.
        // Recheck under the same token until stack top recovers, page hides/unloads, or token invalidates.
        this._armBackWatchdog(lock, safeBackRetryMs)
      }, delayMs)
      this._backTimer = timer
    },

    startBack(target, onSettled) {
      const token = ++this._backToken
      const gen = this._hostGen
      const current = () => !this._unloaded && this._hostGen === gen && this._backToken === token &&
        this._opLock?.type === 'back' && this._opLock.token === token
      const finish = ok => {
        if (!current()) return
        this._clearBackWatchdog()
        this._backToken++
        this._releaseLock(token)
        onSettled(ok)
      }
      this._opLock = { type: 'back', target, gen, token, current, finish }
      this._armBackWatchdog(this._opLock)
      navigateBackWithFallback({ current, finish, canRedirect: () => this._pageVisible && this.isTopHostPage() })
    },

    handleSessionBack() {
      if (this._unloaded || !this._pageVisible || this.isLocked() || this._activeMode !== 'session') return false
      if (hostPage._submitRun || hostPage._exportRun || hostPage._leaving || hostPage._unloading) return false
      if (hostPage._phase() === 'RUNNING' && hostPage._canTime()) {
        hostPage.onEndPrompt()
        return false
      }
      if (typeof hostPage._closeSessionSafely === 'function' && !hostPage._closeSessionSafely()) return false
      if (hostPage._phase() === 'PREPARING') hostPage._cancelStart()
      hostPage._navigateBack()
      return true
    },

    handleChildBack(event) {
      const activeMode = this._activeMode
      const spec = this._getModeSpec(activeMode)
      if (!isValidChildSpec(spec)) return false
      const detail = event?.detail
      const child = this._activeEventChild(detail, activeMode)
      if (!child) return false

      if (activeMode === 'drill') {
        const approved = child._approvedHostBack
        if (!approved || approved.leaveGen !== detail.leaveGen || child._leaveGen !== detail.leaveGen ||
          approved.epoch !== child._epoch || approved.authRound !== child._authRound ||
          approved.sessionId !== child._session?.state?.id ||
          approved.revision !== child._session?.state?.revision) return false
        child._approvedHostBack = null

        const hadUnverifiedRelay = Boolean(
          child._relayedAuthActive ||
          (Number.isFinite(child._handoffAuthExpiresAt) && child._handoffAuthExpiresAt > 0)
        )
        const leaveEpoch = ++child._epoch
        child._leavingAssistant = true
        child._authorization = null
        child._authorizationMeta = null
        child._clearHandoffExpiryTimer?.()
        child._handoffAuthExpiresAt = 0
        child._relayedAuthActive = false
        child._handoffSessionGeneration = 0
        clearModeHandoff()
        if (hadUnverifiedRelay) {
          child._auth = null
          child._handoffPreview = false
          child._closeModalsSilently?.()
          child._publish?.(true)
        }

        this.startBack(activeMode, ok => {
          if (ok || child._unloaded || child._hostDetached || child._leaveGen !== approved.leaveGen) return
          child._leavingAssistant = false
          // A network change invalidates the old authorization, not the pending back operation.
          if (child._epoch !== leaveEpoch) return
          if (this._pageVisible && child._visible && this.isTopHostPage()) {
            child._publish(true)
            child._toast('请再按一次返回首页。')
            if (hadUnverifiedRelay || !child._hasScope()) child._verifyAuthorization()
          }
        })
        return true
      }

      const verifyBack = typeof spec.verifyChildBack === 'function'
        ? spec.verifyChildBack
        : (typeof child._verifyHostBack === 'function' ? (c, d) => c._verifyHostBack(d) : null)
      if (!verifyBack) return false
      let approval = null
      try {
        approval = verifyBack(child, detail, hostPage, this)
      } catch (err) {
        return false
      }
      if (!isValidSyncBackApproval(approval)) return false

      const runChildBackRecovery = () => {
        if (child._unloaded || child._hostDetached) return
        child._leavingAssistant = false
        const state = { visible: Boolean(this._pageVisible && child._visible), isTop: this.isTopHostPage() }
        try {
          if (typeof spec.onChildBackFailed === 'function') {
            spec.onChildBackFailed(child, approval, state)
          } else if (typeof spec.recoverChildBack === 'function') {
            spec.recoverChildBack(child, approval, state)
          } else if (typeof child._onHostBackFailed === 'function') {
            child._onHostBackFailed(approval, state)
          } else if (typeof child._recoverHostBack === 'function') {
            child._recoverHostBack(approval, state)
          } else if (state.visible && state.isTop) {
            child._publish?.(true)
            child._toast?.('请再按一次返回首页。')
          }
        } catch (err) { /* Keep host responsive if recovery hook throws. */ }
      }

      child._approvedHostBack = null
      child._leavingAssistant = true
      try {
        child._clearHandoffExpiryTimer?.()
        child._handoffAuthExpiresAt = 0
        child._relayedAuthActive = false
        child._handoffSessionGeneration = 0
        clearModeHandoff()
        if (typeof spec.prepareChildBack === 'function') {
          spec.prepareChildBack(child, approval, detail)
        } else {
          child._prepareHostBack?.(approval, detail)
        }
      } catch (err) {
        child._approvedHostBack = null
        child._leavingAssistant = false
        child._handoffAuthExpiresAt = 0
        child._relayedAuthActive = false
        child._handoffSessionGeneration = 0
        runChildBackRecovery()
        return false
      }

      this.startBack(activeMode, ok => {
        if (ok) return
        runChildBackRecovery()
      })
      return true
    }
  }

  return host
}

module.exports = {
  DEFAULT_MODE_SPECS,
  createModeHost,
  navigateBackWithFallback
}
