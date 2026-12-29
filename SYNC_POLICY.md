# 商业版与开源版同步维护指引 | Upstream Sync Policy

**维护者 / Maintainer：Leo.Li李逸**

本开源仓库为「逸泳君」训练助手核心模块的独立发布仓库。为了防止商业版与开源版长期演进后失控分叉，后续同步请遵循本文件的白名单、边界隔离与核验清单。

---

## 1. 允许同步的文件白名单（Allowlist）

仅以下模块与纯工具文件允许从上游商业版向本开源仓库同步更新：

1. **训练助手核心分包**：
   - `miniprogram/training-assistant/adapters/`（同步 `mode-host.js` 时保留开源入口兜底路由 `/pages/index/index`）
   - `miniprogram/training-assistant/audio/`（音频文件若变更须同步更新 `audio/NOTICE.md` 及 `scripts/check-oss-hygiene.cjs` 中的 SHA-256 清单）
   - `miniprogram/training-assistant/core/`
   - `miniprogram/training-assistant/interval/`
   - `miniprogram/training-assistant/pages/drill/`（同步 `drill.js` 时保留开源入口兜底路由 `/pages/index/index`）
   - `miniprogram/training-assistant/pages/session/`
   - `miniprogram/training-assistant/shared/`
   - `miniprogram/training-assistant/storage/`
   - `miniprogram/training-assistant/tests/`（同步后保留开源入口路由断言）
2. **基础纯函数工具**：
   - `miniprogram/utils/constants.js`
   - `miniprogram/utils/stroke.js`
   - `miniprogram/utils/time.js`
   - `miniprogram/utils/next-nav-metrics.js`
3. **对应单元测试**：
   - `tests/training-assistant/`（剔除任何涉及主工程非开源页面的跨模块断言）

---

## 2. 严禁同步进入开源仓库的内容（Denylist）

- 生产或测试微信小程序 `appid`（`project.config.json` 必须始终保持 `"touristappid"`）
- `project.private.config.json` 及任何 `.local.json` / `.env` 本地配置文件
- 生产云开发环境配置、后端云函数、数据库结构与管理后台代码
- 主工程非开源业务页面、产品内部规划文档与内部工作日志
- 任何真实用户、教练或运动员的姓名、账号与成绩数据

---

## 3. 每次同步的标准化检查步骤

1. 在干净工作区执行按白名单的差异对比与文件同步，保留开源版独有文件（`miniprogram/utils/cloud.js`、`miniprogram/pages/index/`、`miniprogram/styles/yyj-next.wxss`、`project.config.json` 及合规文档）。
2. 运行脱敏与完整性检查：
   ```bash
   npm run check:hygiene
   ```
3. 在已安装 FFmpeg 的环境中运行完整测试套件（确认 0 failed、0 skipped）：
   ```bash
   npm test
   ```
4. 使用微信开发者工具真机或模拟器回归测验计时 / 包干模式 / 间歇模式（测试完毕后将 `project.config.json` 恢复为 `touristappid`）。
5. 更新 `CHANGELOG.md` 及下方同步记录表后提交并推送。

---

## 4. 版本同步记录表

| 开源版本 | 日期 | 同步摘要 | 完整测试状态（含 FFmpeg） | 卫生检查 |
|---|---|---|---|---|
| `v1.0.0` | 2026-12-29 | 首次独立拆分开源（测验计时 / 包干模式 / 间歇模式三模式合一 + 单机演示适配器 + 完整测试与合规防线） | 100% 通过（0 skipped） | 通过 |
