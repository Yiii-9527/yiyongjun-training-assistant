const cloud = require('../../utils/cloud')

Page({
  data: {
    savedCount: 0,
    storageError: ''
  },

  onShow() {
    this._refreshStats()
  },

  _refreshStats() {
    const state = cloud.readDemoResultsState()
    if (state.ok) {
      this.setData({ savedCount: state.rows.length, storageError: '' })
    } else {
      this.setData({
        savedCount: 0,
        storageError: state.message || '本地演示存储状态异常'
      })
    }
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
    const res = cloud.clearDemoSavedResults()
    this._refreshStats()
    if (res && res.ok) {
      wx.showToast({ title: '已清空演示成绩', icon: 'none' })
    } else {
      wx.showToast({
        title: (res && res.message) || '清空失败，请重试',
        icon: 'none'
      })
    }
  }
})
