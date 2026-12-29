const cloud = require('./utils/cloud')

App({
  onLaunch() {
    // 开源独立版默认启用本地单机演示模式（无需开通微信云开发即可完整体验三模式）。
    // 若需接入自有后端，可替换为 cloud.setBackendAdapter(yourAdapter)；
    // 若需直连您自己的微信云开发环境，请移除下一行并调用 wx.cloud.init({ env: 'your-env-id' })。
    cloud.enableDemoMode(true)
  },
  globalData: {}
})
