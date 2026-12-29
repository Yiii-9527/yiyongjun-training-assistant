const { slotId, validateConfig } = require('./frozen-engine.cjs')
const { permits, readRoster, sameIdentity, emptyRosterPage } = require('../adapters/club-roster')
const { clockText } = require('./frozen-projection.cjs')

const modeOptions = [
  { value: 'pace', label: '周期包干' },
  { value: 'interval', label: '间歇', message: '间歇模式暂未开放。' },
  { value: 'watch', label: '测试', message: '测试模式暂未开放。' }
]
const releaseOptions = [{ value: 'auto', label: '自动发令' }, { value: 'manual', label: '手动发令' }]
const minutes = Array.from({ length: 61 }, (_, i) => String(i).padStart(2, '0'))
const seconds = minutes.slice(0, 60)
const digits = Array.from({ length: 10 }, (_, i) => i)
const distances = [25, 50, 100, 200, 400]
const distanceOptions = ['请选择', ...distances.map(value => value + ' 米'), '自定义']
const fixedRules = { stagger: 0, safety: 3000, sound: true, keepAwake: false }

function durationText(ms) {
  return ms == null ? '请选择' : clockText(ms) + '.' + String(ms % 1000).padStart(3, '0')
}

function durationView(draft) {
  return { period: durationText(draft.period), stagger: durationText(draft.stagger), safety: durationText(draft.safety) }
}

function initialDraft() {
  return {
    mode: '', period: null, rounds: null, distance: '', release: '', lanes: [],
    stagger: null, safety: null, sound: null, keepAwake: null
  }
}

function configurationState(draft, assignments) {
  const mode = draft.mode === 'pace'
  const distance = /^\d+$/.test(draft.distance) && Number.isSafeInteger(Number(draft.distance)) && Number(draft.distance) > 0
  const params = mode && draft.period > 0 && draft.rounds > 0 && distance && releaseOptions.some(item => item.value === draft.release)
  const grouped = draft.lanes.map(lane => {
    let named = 0
    for (let i = 1; i <= lane.count; i++) if (assignments[slotId(lane.number, i)]) named++
    return { named, ready: !!lane.count && (named === lane.count || lane.numbered) }
  })
  const counts = !!draft.lanes.length && draft.lanes.every(lane => !!lane.count)
  const missingCount = draft.lanes.find(lane => !lane.count)
  const missingGroup = grouped.findIndex(lane => !lane.ready)
  let hint = ''
  if (!mode) hint = '请选择训练模式'
  else if (!draft.period) hint = '请选择周期时长'
  else if (!draft.rounds) hint = '请选择训练趟数'
  else if (!distance) hint = draft.distance ? '每趟距离须为正整数' : '请选择每趟距离'
  else if (!params) hint = '请选择发令方式'
  else if (!draft.lanes.length) hint = '请选择泳道数量'
  else if (missingCount) hint = '请选择 ' + missingCount.number + ' 道人数'
  else if (missingGroup >= 0) hint = '请为 ' + (missingGroup + 1) + ' 道编组或选择使用编号'
  return { mode, params, counts, grouped, ready: !hint, hint, total: draft.lanes.reduce((n, lane) => n + (lane.count || 0), 0) }
}

function peopleInLane(assignments, lane) {
  return Array.from({ length: lane.count }, (_, i) => assignments[slotId(lane.number, i + 1)]).filter(Boolean)
}

const configuration = {
  _resetRoster(close = false) {
    this._rosterRequest++
    this._rosterPage = emptyRosterPage()
    this._rosterRows = []
    const data = { rosterRows: [], moreRoster: false, rosterBusy: false, rosterNote: '' }
    if (close) {
      this._rosterSelection = []
      Object.assign(data, { rosterOpen: false, rosterLane: 0, rosterTeam: -1, rosterQuery: '', rosterSelected: [] })
    }
    this.setData(data)
  },

  _resetConfiguration() {
    this._assignments = {}
    this._resetRoster(true)
    const draft = initialDraft()
    this._draftRevision++
    this.setData({ draft, durations: durationView(draft), progress: configurationState(draft, {}),
      advanced: false, duration: null, distanceChoice: 0, configError: '', modeNote: '', starting: false })
  },

  _draftChanged(fields = {}, extra = {}) {
    const draft = { ...this.data.draft, ...fields }
    const patch = { ...extra, progress: configurationState(draft, this._assignments), configError: '' }
    Object.keys(fields).forEach(key => { patch['draft.' + key] = fields[key] })
    this._draftRevision++
    this.setData(patch)
  },

  onMode(event) {
    const option = modeOptions.find(item => item.value === event.currentTarget.dataset.mode)
    if (!option) return
    if (option.message) { this.setData({ modeNote: option.message }); return }
    this._draftChanged({ mode: option.value }, { modeNote: '' })
  },

  onConfigInput(event) {
    if (this.data.distanceChoice !== distanceOptions.length - 1) return
    this._draftChanged({ distance: event.detail.value })
  },

  onDistanceChoice(event) {
    const distanceChoice = Number(event.detail.value)
    this._draftChanged({ distance: String(distances[distanceChoice - 1] || '') }, { distanceChoice })
  },

  onRounds(event) {
    const rounds = Number(event.detail.value)
    this._draftChanged({ rounds: rounds || null })
  },

  onReleaseChoice(event) {
    const release = event.currentTarget.dataset.release
    if (releaseOptions.some(item => item.value === release)) this._draftChanged({ release })
  },

  onLaneCount(event) {
    const count = Number(event.detail.value)
    if (!this.data.progress.params || !Number.isInteger(count) || count < 0 || count > 6) return
    const lanes = this.data.draft.lanes.slice(0, count)
    while (lanes.length < count) lanes.push({ number: lanes.length + 1, count: null, capacity: null, numbered: false })
    Object.keys(this._assignments).forEach(id => {
      if (Number(id.split('-')[0]) > count) delete this._assignments[id]
    })
    this._draftChanged({ lanes })
  },

  onLaneField(event) {
    const { index, field } = event.currentTarget.dataset
    const value = Number(event.detail.value)
    const lanes = this.data.draft.lanes.slice()
    const lane = lanes[index]
    if (!lane || !['count', 'capacity'].includes(field) || !Number.isInteger(value) ||
      value < 0 || value > (field === 'count' ? 10 : 4)) return
    lanes[index] = { ...lane, [field]: value || null }
    if (field === 'count' && value !== lane.count) {
      lanes[index].numbered = false
      for (let i = value + 1; i <= lane.count; i++) delete this._assignments[slotId(lane.number, i)]
    }
    this._draftChanged({ lanes })
  },

  onNumbered(event) {
    const index = Number(event.currentTarget.dataset.lane) - 1
    const lanes = this.data.draft.lanes.slice()
    if (!this.data.progress.counts || !lanes[index]) return
    lanes[index] = { ...lanes[index], numbered: !lanes[index].numbered }
    this._draftChanged({ lanes })
  },

  onDraftPreference(event) {
    const { field } = event.currentTarget.dataset
    if (!['sound', 'keepAwake'].includes(field)) return
    this._draftChanged({ [field]: [null, true, false][Number(event.detail.value)] })
  },

  onAdvanced() {
    this.setData({ advanced: !this.data.advanced })
  },

  onDurationOpen(event) {
    const { field, title } = event.currentTarget.dataset
    if (!['period', 'stagger', 'safety'].includes(field)) return
    const ms = this.data.draft[field] ?? 0
    this.setData({ duration: { field, title, ms, text: durationText(ms),
      value: [Math.floor(ms / 60000), Math.floor(ms / 1000) % 60,
        Math.floor(ms / 100) % 10, Math.floor(ms / 10) % 10, ms % 10], minutes, seconds, digits } })
  },

  onDurationChange(event) {
    if (!this.data.duration) return
    const [min, sec, tenths, hundredths, thousandths] = event.detail.value
    const ms = min * 60000 + sec * 1000 + tenths * 100 + hundredths * 10 + thousandths
    this.setData({ 'duration.ms': ms, 'duration.text': durationText(ms), 'duration.value': event.detail.value })
  },

  onDurationClose() {
    this.setData({ duration: null })
  },

  onDurationConfirm(event) {
    if (!this.data.duration) return
    const { field } = this.data.duration
    const ms = event?.currentTarget?.dataset.clear && field !== 'period' ? null : this.data.duration.ms
    if (field === 'period' && !ms) return
    this._draftChanged({ [field]: ms }, { duration: null, ['durations.' + field]: durationText(ms) })
  },

  onOpenRoster(event) {
    const number = Number(event.currentTarget.dataset.lane)
    const lane = this.data.draft.lanes[number - 1]
    if (this.data.screen !== 'config' || this._auth?.status !== 'allowed' || !this.data.progress.counts || !lane) return
    this._resetRoster(true)
    this._rosterSelection = peopleInLane(this._assignments, lane)
    this.setData({ rosterOpen: true, rosterLane: number, rosterSelected: this._rosterSelection.slice(),
      rosterNote: this._auth.teams.length ? '' : '暂无可选队伍，可返回使用编号。' })
  },

  onCloseRoster() {
    this._resetRoster(true)
  },

  onRosterTeam(event) {
    this._resetRoster()
    this.setData({ rosterTeam: Number(event.detail.value) - 1, rosterQuery: '' })
    return this._loadRoster()
  },

  onRosterInput(event) {
    this._resetRoster()
    this.setData({ rosterQuery: event.detail.value })
  },

  onSearchRoster() {
    this._resetRoster()
    return this._loadRoster()
  },

  onMoreRoster() {
    if (this.data.moreRoster) return this._loadRoster()
  },

  async _loadRoster() {
    const auth = this._auth
    const team = auth && auth.status === 'allowed' && auth.teams[this.data.rosterTeam]
    if (!team || !this.data.rosterOpen || this.data.rosterBusy || this.data.screen !== 'config') return
    const request = ++this._rosterRequest
    const foreground = this._foreground
    const network = this._networkRevision
    const current = () => this._visible && this._foreground === foreground && this._networkRevision === network &&
      this.data.screen === 'config' && this.data.rosterOpen && request === this._rosterRequest &&
      sameIdentity(this._auth, auth) && this._auth.teams[this.data.rosterTeam]?.id === team.id
    this.setData({ rosterBusy: true, rosterNote: '正在读取名单…' })
    try {
      const page = await readRoster({ teamId: team.id, keyword: this.data.rosterQuery.trim(), auth }, this._rosterPage, current)
      if (!current() || !page) return
      this._rosterPage = page
      this._rosterRows = this._rosterRows.concat(page.rows)
      this._syncRosterRows({ rosterBusy: false, moreRoster: page.hasMore, rosterNote: this._rosterRows.length ? '' : '没有找到运动员。' })
    } catch (err) {
      if (!current()) return
      this._resetRoster()
      this.setData({ rosterNote: err.message || '名单读取失败，请重试。' })
      await this._verifyAuthorization()
    }
  },

  _syncRosterRows(extra = {}) {
    const other = new Set(Object.entries(this._assignments).filter(([id]) => !id.startsWith(this.data.rosterLane + '-'))
      .map(([, person]) => person.id))
    const selected = new Set(this._rosterSelection.map(person => person.id))
    this.setData({ ...extra, rosterSelected: this._rosterSelection.slice(),
      rosterRows: this._rosterRows.map(row => ({ ...row, assigned: other.has(row.id), selected: selected.has(row.id) })) })
  },

  onAssign(event) {
    if (!this.data.rosterOpen || this._auth?.status !== 'allowed') return
    const person = this.data.rosterRows.find(row => row.id === event.currentTarget.dataset.id)
    if (!person || person.assigned || person.selected) return
    if (this._rosterSelection.length >= this.data.draft.lanes[this.data.rosterLane - 1].count) return this._toast('这条泳道已排满')
    this._rosterSelection.push(this._rosterRows.find(row => row.id === person.id))
    this._syncRosterRows()
  },

  onEditSelection(event) {
    const { id, action } = event.currentTarget.dataset
    const people = this._rosterSelection
    const i = people.findIndex(person => person.id === id)
    if (!this.data.rosterOpen) return
    if (action === 'clear') people.length = 0
    else if (i < 0) return
    else if (action === 'remove') people.splice(i, 1)
    else if (action === 'up' && i > 0) people.splice(i - 1, 0, people.splice(i, 1)[0])
    this._syncRosterRows()
  },

  onConfirmRoster() {
    const number = this.data.rosterLane
    const lanes = this.data.draft.lanes.slice()
    const lane = lanes[number - 1]
    const people = this._rosterSelection
    if (!this.data.rosterOpen || !lane || people.length > lane.count || !permits(this._auth, this._draftOwner, people)) return
    const saved = peopleInLane(this._assignments, lane)
    if (saved.length !== people.length || people.some((person, i) => person.id !== saved[i].id)) {
      lanes[number - 1] = { ...lane, numbered: false }
    }
    for (let i = 1; i <= lane.count; i++) {
      const id = slotId(number, i)
      if (people[i - 1]) this._assignments[id] = people[i - 1]
      else delete this._assignments[id]
    }
    this._resetRoster(true)
    this._draftChanged({ lanes })
  },

  async onStart(event) {
    if (this.data.starting || this.data.rosterOpen || this.data.screen !== 'config' || !this._store) return
    const byLane = event?.currentTarget?.dataset.byLane === true
    const draft = this.data.draft
    const progress = configurationState(draft, this._assignments)
    if (!progress.ready) { this.setData({ configError: progress.hint }); return }
    const config = { ...draft }
    Object.keys(fixedRules).forEach(field => { config[field] = draft[field] ?? fixedRules[field] })
    const validated = validateConfig(config)
    if (!validated.config) { this.setData({ configError: validated.error }); return }
    const revision = this._draftRevision
    const foreground = this._foreground
    const network = this._networkRevision
    const previous = this._auth
    this.setData({ starting: true, configError: '' })
    const auth = await this._verifyAuthorization()
    if (!this._visible || foreground !== this._foreground) return
    this.setData({ starting: false })
    if (revision !== this._draftRevision || network !== this._networkRevision || this.data.rosterOpen) return
    if (!sameIdentity(auth, previous) || !permits(auth, previous, Object.values(this._assignments)) || this.data.screen !== 'config') {
      this.setData({ configError: '请先在线确认当前俱乐部授权。' })
      return
    }
    this._startSession(validated.config, this._assignments, auth, byLane)
  }
}

module.exports = { configuration, configurationState, distanceOptions, durationView, initialDraft, modeOptions, releaseOptions }
