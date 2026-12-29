const STROKES = ['自由泳', '蛙泳', '仰泳', '蝶泳', '混合泳']
const KICK_BASE_STROKES = ['自由泳', '蛙泳', '仰泳', '蝶泳']
const KICK_STROKES = ['自由泳打腿', '蛙泳打腿', '仰泳打腿', '蝶泳打腿']
const RESULT_STROKES = STROKES.concat(KICK_STROKES)
const DISTANCES = [25, 50, 100, 200, 400, 800, 1500]
const POOL_TYPES = ['25m短池', '50m长池']
const SOURCE_TYPES = ['训练', '测试', '比赛']
const SECTION_TYPES = ['热身准备', '技术练习', '主训练', '专项强化', '测试计时', '放松整理']
const INTENSITIES = ['低', '中', '高', '比赛强度']

module.exports = {
  STROKES, KICK_BASE_STROKES, KICK_STROKES, RESULT_STROKES,
  DISTANCES, POOL_TYPES, SOURCE_TYPES, SECTION_TYPES, INTENSITIES
}
