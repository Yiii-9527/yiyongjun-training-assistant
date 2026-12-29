# 参与贡献与商业授权说明 | Contributing Guide

感谢你关注 **逸泳君 · 训练助手（YiYongJun Training Assistant）**！
本项目由 **Leo.Li李逸** 创建与维护。在提交 Issue 或 Pull Request 前，请先阅读以下说明。

---

## 1. 社区维护与版权归属说明（重要）

为了保证本项目同时具备**健康的开源生态**与**清晰的版权结构**（以保留版权方未来提供商业双许可 Dual License 的可行性）：

1. **当前阶段以 Issue 反馈与核心作者维护为主**：非常欢迎通过 Issue 提交 Bug 报告、泳池实战场景建议、真机兼容性反馈或文档改进意见。
2. **提交 PR 前请先开 Issue 沟通**：在编写较大改动前，建议先在 Issue 中讨论设计方案与适用范围，避免重复工作。
3. **外部代码贡献的版权与 CLA 预留**：
   - 未经明确授权说明，合并外部贡献者代码可能影响项目版权完整性与双许可（Dual License）能力。
   - 若您提交 Pull Request，在项目正式引入贡献者许可协议（CLA）前，维护者可能会仅作参考、由核心作者独立重写，或在合并前要求以书面/公开记录形式明确贡献许可与商业再授权同意。

---

## 2. 本地开发与提交前检查

### 环境准备
- **Node.js**：>= 20.0.0（无需安装任何第三方 npm 依赖）
- **FFmpeg（可选，完整音频测试需要）**：将 `ffmpeg` 加入系统 `PATH`，或通过环境变量 `FFMPEG_PATH` 指定可执行文件路径
- **微信开发者工具**：导入仓库根目录即可，默认使用测试号 `touristappid`

### 启用提交前 / 推送前自动脱敏 Hook（强烈推荐）
在微信开发者工具中使用测试号真机调试时，工具可能会改写本地 `project.config.json` 中的 `appid`。请务必启用本仓库内置的 `pre-commit`（检查实际暂存区内容）与 `pre-push`（检查待推送提交快照）防线（均带 `100755` 可执行权限，兼容 Windows / macOS / Linux），避免误提交个人测试号或敏感配置：

```bash
npm run setup:hooks
```

### 提交前必跑命令
```bash
# 1. 运行脱敏、AppID、合规文件与音频 SHA-256 校验
npm run check:hygiene

# 2. 运行完整单元测试套件（已配置 FFmpeg 时将执行全部测试且 0 skipped）
npm test
```

### 隐私与卫生红线
- `project.config.json` 中的 `appid` 必须保持为 `"touristappid"`。
- 切勿提交 `project.private.config.json`、`.env`、真实云开发环境 ID、个人手机号/邮箱或真实泳者姓名数据。
- 所有新增文档与测试数据请使用虚拟示例标识。
