const cloud = require('../../utils/cloud')

Page({
  data: {
    savedCount: 0
  },

  onShow() {
    this._refreshStats()
  },

  _refreshStats() {
    const saved = cloud.listDemoSavedResults()
    this.setData({ savedCount: saved.length })
  },

  onOpenAssistant() {
    wx.navigateTo({
      url: '/training-assistant/pages/session/session'
    })
  },

  onOpenDrillDirect() {
    wx.navigateTo({
      url: '/training-assistant/pages/drill/drill?mode=send-off'
    })
  },

  onResetDemoData() {
    cloud.clearDemoSavedResults()
    this._refreshStats()
    wx.showToast({ title: '已清空演示成绩', icon: 'none' })
  }
})
