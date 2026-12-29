## 变更说明
请简述本 PR 的修改目标与关联 Issue。

> 提醒：提交较大代码变更前，请先阅读 [CONTRIBUTING.md](./CONTRIBUTING.md) 并开 Issue 沟通版权与维护规则。

## 提交前自查清单
- [ ] 已确认 `project.config.json` 中 `appid` 仍为 `"touristappid"`，未包含个人测试号或生产 AppID
- [ ] 未提交 `project.private.config.json`、`.env`、真实云环境 ID 或真实用户数据
- [ ] 已运行 `npm run check:hygiene` 并通过
- [ ] 已运行 `npm test` 并全部通过（如有 FFmpeg 环境请确认 0 skipped）
- [ ] 如涉及文案或音频改动，已核对 `NOTICE.md` 与 `TRADEMARK.md` 合规要求
