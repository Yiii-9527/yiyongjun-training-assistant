function deepCloneData(value) {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) {
    const out = new Array(value.length)
    for (let i = 0; i < value.length; i++) {
      out[i] = deepCloneData(value[i])
    }
    return out
  }
  const out = {}
  const keys = Object.keys(value)
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]
    out[k] = deepCloneData(value[k])
  }
  return out
}

function createDrillInitialData(templateData) {
  return deepCloneData(templateData && typeof templateData === 'object' ? templateData : {})
}

let nextInstanceId = 0

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function isValidHostGen(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function isEmbeddedMode(inst) {
  return inst?._hostBound === true && isValidHostGen(inst._hostGen)
}

function isEmbeddedDrill(inst) {
  return isEmbeddedMode(inst)
}

function canHandshake(inst) {
  return !inst._standalonePage && inst.data.embedded === true && isValidHostGen(inst.data.hostGen)
}

const DRILL_EMBEDDED_OPTIONS = Object.freeze({
  instanceIdKey: '_drillInstanceId',
  loadedKey: '_drillLoaded',
  initialDataFactory: createDrillInitialData,
  bindErrorMessage: 'Invalid drill mount',
  onAttached() {
    this._measure()
  }
})

function buildEmbeddedComponentSpec(pageDef, options = {}) {
  const opts = options && typeof options === 'object' ? options : {}
  const instanceIdKey = typeof opts.instanceIdKey === 'string' && opts.instanceIdKey && !UNSAFE_KEYS.has(opts.instanceIdKey)
    ? opts.instanceIdKey
    : '_hostInstanceId'
  const loadedKey = typeof opts.loadedKey === 'string' && opts.loadedKey && !UNSAFE_KEYS.has(opts.loadedKey)
    ? opts.loadedKey
    : '_modeLoaded'
  const initialDataFactory = typeof opts.initialDataFactory === 'function'
    ? opts.initialDataFactory
    : createDrillInitialData
  const bindErrorMessage = typeof opts.bindErrorMessage === 'string' && opts.bindErrorMessage
    ? opts.bindErrorMessage
    : 'Invalid embedded mount'
  const onAttached = typeof opts.onAttached === 'function' ? opts.onAttached : null
  const measureHook = typeof opts.measure === 'function' ? opts.measure : null

  const methods = {}
  const keys = Object.keys(pageDef || {})
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]
    if (key === 'data' || key === 'properties' || key === 'lifetimes') continue
    const fn = pageDef[key]
    if (typeof fn !== 'function') continue
    // Keep lifecycle calls available while the first frame has no interactive controls.
    if (/^on/.test(key) && !['onLoad', 'onShow', 'onResize', 'onHide', 'onUnload'].includes(key)) {
      methods[key] = function (...args) {
        if (this.data.hostPreview || this._hostDetached || this._unloaded) return
        return fn.apply(this, args)
      }
    } else {
      methods[key] = fn
    }
  }

  methods.onLoad = function (loadOptions) {
    this._standalonePage = !isEmbeddedMode(this)
    this[loadedKey] = true
    if (this._standalonePage && typeof this.setData === 'function') this.setData({ hostPreview: false })
    if (typeof pageDef?.onLoad === 'function') return pageDef.onLoad.call(this, loadOptions)
  }

  methods._hostBind = function _hostBind({ gen, checkGen, isLocked, expectedHandoff } = {}) {
    if (this._hostDetached || this._unloaded || this._standalonePage || this._hostBound ||
      !this._componentReady || !canHandshake(this) || !isValidHostGen(gen) || this.data.hostGen !== gen || !checkGen?.()) {
      throw new Error(bindErrorMessage)
    }
    this._hostBound = true
    this._hostGen = gen
    this._hostCheckGen = typeof checkGen === 'function' ? checkGen : null
    this._hostIsLocked = typeof isLocked === 'function' ? isLocked : null
    this._hostExpectedHandoff = expectedHandoff && typeof expectedHandoff === 'object' &&
      expectedHandoff.ticket && typeof expectedHandoff.ticket === 'object'
      ? {
          ticket: expectedHandoff.ticket,
          sessionGeneration: Number.isSafeInteger(expectedHandoff.sessionGeneration) && expectedHandoff.sessionGeneration > 0
            ? expectedHandoff.sessionGeneration
            : 0
        }
      : null

    if (!this._rawSetData && typeof this.setData === 'function') {
      this._rawSetData = this.setData
      this.setData = (patch, cb) => {
        if (this._unloaded || this._hostDetached || !this._hostCheckGen?.()) return
        // Only authorization transitions affect the preview. Forward timer patches verbatim.
        if (patch && patch.access !== undefined) {
          patch = {
            ...patch,
            hostPreview: !this._hostActivated ||
              patch.access === 'checking' ||
              patch.hostPreview === true,
            loadingGuard: false, loadingTitle: '', loadingDesc: ''
          }
        } else if (patch && patch.hostPreview === false && (!this._hostActivated || this.data?.access === 'checking')) {
          patch = { ...patch, hostPreview: true }
        }
        return this._rawSetData.call(this, patch, cb)
      }
    }

    if (!this._rawTriggerEvent && typeof this.triggerEvent === 'function') {
      this._rawTriggerEvent = this.triggerEvent
      this.triggerEvent = (name, detail, eventOptions) => {
        if (this._unloaded || this._hostDetached || !this._hostCheckGen?.()) return
        return this._rawTriggerEvent.call(this, name, detail, eventOptions)
      }
    }
  }

  methods._hostActivate = function () {
    if (this._unloaded || this._unloading || this._hostDetached || this._visible === false) return
    if (typeof this._hostCheckGen === 'function' && !this._hostCheckGen()) return
    this._hostActivated = true
    if (this.data.access !== 'checking') {
      if (typeof this._onHostActivate === 'function' && this._onHostActivate() === true) {
        return
      }
      if (this._unloaded || this._unloading || this._hostDetached || this._visible === false) return
      this.setData({ hostPreview: false })
    }
  }

  methods._hostTeardown = function _hostTeardown() {
    try {
      if (this[loadedKey] && !this._unloaded && typeof this.onUnload === 'function') this.onUnload()
    } finally {
      this._unloaded = true
      this._hostBound = false
      this._hostActivated = false
      this._hostGen = 0
      this._hostCheckGen = null
      this._hostIsLocked = null
      this._hostExpectedHandoff = null
      this._approvedHostBack = null
    }
  }

  const initialData = initialDataFactory === createDrillInitialData
    ? createDrillInitialData(pageDef?.data)
    : deepCloneData((() => {
        const out = initialDataFactory(pageDef?.data)
        return out && typeof out === 'object' ? out : {}
      })())
  initialData.hostPreview = null
  return {
    properties: {
      embedded: { type: Boolean, value: false },
      hostGen: { type: Number, value: 0 }
    },
    data: initialData,
    lifetimes: {
      created() {
        this[instanceIdKey] = ++nextInstanceId
        this._componentReady = false
        this._standalonePage = false
        this._hostBound = false
        this._hostGen = 0
        this._hostDetached = false
        this._hostActivated = false
        this._hostExpectedHandoff = null
      },
      attached() {
        if (!this.data || this.data === initialData) this.data = deepCloneData(initialData)
        // A shallow copy of the component definition must not share mutable defaults.
        for (const key of Object.keys(initialData)) {
          const value = initialData[key]
          if (value && typeof value === 'object' && this.data[key] === value) {
            this.data[key] = deepCloneData(value)
          }
        }
        if (canHandshake(this)) {
          this.setData({ hostPreview: true, loadingGuard: false, loadingTitle: '', loadingDesc: '' })
          if (onAttached) onAttached.call(this, this)
          else if (measureHook) measureHook.call(this, this)
          else if (typeof this._measure === 'function') this._measure()
        }
      },
      ready() {
        if (this._hostDetached || this._unloaded) return
        this._componentReady = true
        if (canHandshake(this)) {
          this.triggerEvent('hostready', { hostGen: this.data.hostGen, instanceId: this[instanceIdKey] })
        }
      },
      detached() {
        this._hostDetached = true
        this._hostTeardown()
      }
    },
    methods
  }
}

function registerEmbeddedMode(pageDef, options) {
  if (typeof Component === 'function') {
    Component(buildEmbeddedComponentSpec(pageDef, options))
    return 'component'
  }
  if (typeof Page === 'function') {
    Page(pageDef)
    return 'page'
  }
  return 'module'
}

function buildDrillComponentSpec(drillPage) {
  return buildEmbeddedComponentSpec(drillPage, DRILL_EMBEDDED_OPTIONS)
}

function registerDualModeDrill(drillPage) {
  return registerEmbeddedMode(drillPage, DRILL_EMBEDDED_OPTIONS)
}

module.exports = {
  deepCloneData,
  createDrillInitialData,
  isEmbeddedDrill,
  buildDrillComponentSpec,
  registerDualModeDrill,
  buildEmbeddedComponentSpec,
  registerEmbeddedMode
}
