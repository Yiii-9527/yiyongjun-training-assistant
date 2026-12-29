# 更新日志 | Changelog

本文件记录 **逸泳君 · 训练助手（YiYongJun Training Assistant）** 开源版本的重要变更。
作者 / Author：**Leo.Li李逸**

---

## [1.0.0] - 2026-12-29

### Added
- 独立拆分开源「逸泳君 · 训练助手」微信小程序核心分包：
  - **测验计时模式**：离线语音/哨声发令、普通话压缩音频成绩播报、多道触壁到达计时、PB 预判、CSV/纯文本成绩单导出。
  - **包干模式**：多泳道多队员错峰发令、分道自定义包干周期、精确净时与超时状态判定、分组×分泳道逐趟净时矩阵与流水 CSV 报告导出。
  - **间歇模式**：个人独立休息 / 泳道同步休息 / 全道同步休息三模式与双槽防丢本地存储。
  - **三模式统一宿主**：统一模式切换、权限接力、屏幕常亮管理与生命周期防重入守卫。
- 新增零云开发依赖的单机演示首页（`miniprogram/pages/index/`）与本地演示/后端适配层（`miniprogram/utils/cloud.js`），支持通过 `setBackendAdapter()` 无侵入接入自有后端。
- 完善演示存储可靠性与真实测验入档幂等：统一 `requestId` 幂等（兼容历史 `clientRequestId`）与载荷冲突拒绝、写入成功但回读异常后的安全重试恢复、数组元素结构校验与损坏时 PB 判定降级暂停、200 条 FIFO 容量保护及无碰撞记录 ID 生成。
- 新增零依赖脱敏校验脚本（`scripts/check-oss-hygiene.cjs`，支持 `--staged` 实际暂存区校验、`--rev` 提交快照校验、AGPL-3.0 全文 SHA-256 与 `audio/NOTICE.md` 双向哈希核对）、跨平台可执行 Git Hook（`.githooks/pre-commit` 与 `.githooks/pre-push`，`100755`）及 GitHub Actions 自动化 CI（含 FFmpeg 完整音频测试）。
- 完善开源合规与治理文档：`LICENSE`（GNU AGPL-3.0-only）、`NOTICE.md`、`TRADEMARK.md`、`CONTRIBUTING.md`、`SECURITY.md`、`SYNC_POLICY.md` 及 Issue/PR 模板。
