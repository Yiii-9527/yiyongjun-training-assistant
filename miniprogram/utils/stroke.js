const { STROKES, KICK_BASE_STROKES, KICK_STROKES, RESULT_STROKES } = require('./constants')

const SHORT_LABELS = {
  自由泳打腿: '自打腿', 蛙泳打腿: '蛙打腿', 仰泳打腿: '仰打腿', 蝶泳打腿: '蝶打腿'
}
const COMPACT_LABELS = {
  自由泳: '自', 蛙泳: '蛙', 仰泳: '仰', 蝶泳: '蝶', 混合泳: '混',
  自由泳打腿: '自腿', 蛙泳打腿: '蛙腿', 仰泳打腿: '仰腿', 蝶泳打腿: '蝶腿'
}

function isKickStroke(value) {
  return KICK_STROKES.includes(value)
}

function isValidResultStroke(value) {
  return RESULT_STROKES.includes(value)
}

// 两张打腿枚举表按相同顺序一一对应。
function splitStrokeSelection(value) {
  const index = KICK_STROKES.indexOf(value)
  if (index >= 0) return { isKick: true, baseStroke: KICK_BASE_STROKES[index] }
  return { isKick: false, baseStroke: STROKES.includes(value) ? value : '' }
}

function composeStrokeValue(baseStroke, isKick) {
  if (isKick !== true) return STROKES.includes(baseStroke) ? baseStroke : ''
  const index = KICK_BASE_STROKES.indexOf(baseStroke)
  return index >= 0 ? KICK_STROKES[index] : ''
}

function getStrokeOptions(isKick) {
  return isKick === true ? KICK_BASE_STROKES : STROKES
}

function getStrokeLabel(value, style) {
  if (!isValidResultStroke(value)) return typeof value === 'string' ? value : ''
  if (style === 'compact') return COMPACT_LABELS[value]
  if (style === 'short' && isKickStroke(value)) return SHORT_LABELS[value]
  return value
}

module.exports = {
  isKickStroke, isValidResultStroke, splitStrokeSelection,
  composeStrokeValue, getStrokeOptions, getStrokeLabel
}
