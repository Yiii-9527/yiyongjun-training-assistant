# 逸泳君 · 游泳训练助手 | YiYongJun Training Assistant

> 面向游泳教练、泳队与游泳爱好者的微信小程序「训练助手」开源核心模块（三模式合一：测验计时 / 包干模式 / 间歇模式）。
>
> **Open-source Swimming Training Assistant module for WeChat Mini Program**, created by **Leo.Li李逸** and extracted from **逸泳君 (YiYongJun)** — featuring Swim Test Timing, Multi-Lane Send-Off Drills, and Interval Training with offline audio cues and zero-backend standalone demo mode.

**作者 / Author：Leo.Li李逸**

[![License: AGPL v3](https://img.shields.io/badge/License-AGPL_v3-blue.svg)](./LICENSE)
[![WeChat Mini Program](https://img.shields.io/badge/Platform-WeChat%20Mini%20Program-07C160.svg)](#快速上手--quick-start)
[![CI](https://github.com/Yiii-9527/yiyongjun-training-assistant/actions/workflows/ci.yml/badge.svg)](https://github.com/Yiii-9527/yiyongjun-training-assistant/actions/workflows/ci.yml)

---

## 模块亮点 | Key Features

本模块抽离自微信小程序 **「逸泳君」** 的池边高频训练场景，主打**低延迟触壁计时、多道并行、离线语音播报与断电防丢存储**：

### 1. 测验计时模式（Swim Test Timer）
- **双发令方式**：支持手动秒表起表，以及标准「短哨 → 长哨 → Take your marks → 发令音」离线语音自动发令。
- **实时成绩播报**：内置紧凑普通话数字音频词库（`score-words.m4a`，仅 8 KB），触壁即刻语音播报成绩，支持无网络泳池环境。
- **多道到达与排位**：快速触屏记录到达次序、支持撤销误触、绑定队员名单、PB（个人最好成绩）预判与一键入档。
- **成绩导出**：一键复制纯文本成绩单，或导出防表格公式注入的 UTF-8 CSV 文件通过微信直接分享。

### 2. 包干模式（Multi-Lane Send-Off Drill）
- **多泳道多队员错峰发令**：支持多泳道、每道多名队员错峰出发（Stagger），支持分道自定义包干周期（Lane Override）与多组配置。
- **精确净时与超时判定**：自动计算每位队员的计划出发时刻、触壁时刻、个人净时与超时量，区分正常完成 / 超时完成 / 缺趟 / 跳过 / 未记录。
- **结构化训练报告导出**：自动生成包含「A. 训练总览 + B. 分组×分泳道逐趟净时矩阵 + C. 原始毫秒流水明细」的 CSV 报告与微信群纯文本摘要。

### 3. 间歇模式（Interval Training）
- **三种休息编排**：支持「个人独立休息」「泳道内同步休息」「全道统一同步休息」三种经典游泳间歇训练逻辑。
- **高可靠本地持久化**：内置双槽原子写入（A/B Slot）与异常恢复机制，防止泳池边锁屏、切后台或闪退导致当次训练数据丢失。

### 4. 三模式统一宿主（Unified Mode Host）
- 通过 `mode-host` 与 `mode-handoff` 统一承载三模式无缝切换、权限接力、硬件屏幕常亮管理与生命周期防重入保护。

---

## 界面预览 | Screenshots

| 测验计时（Swim Test Timer） | 包干模式（Send-Off Drill） | 间歇模式（Interval Training） |
| :---: | :---: | :---: |
| <img src="./docs/screenshots/test-timer.jpg" alt="测验计时模式界面" width="260" /> | <img src="./docs/screenshots/send-off.jpg" alt="包干模式界面" width="260" /> | <img src="./docs/screenshots/interval.jpg" alt="间歇模式界面" width="260" /> |
| 语音/哨声发令 · 泳姿距离快选 · 离线成绩播报 | 多泳道错峰包干 · 组次与周期配置 · 矩阵导出 | 个人/单道/全场三休息模式 · 绿色核心间歇卡片 |

---

## 快速上手 | Quick Start

本开源版已完全剥离私有云函数与生产配置，内置**零云开发依赖的本地单机演示适配器**（`miniprogram/utils/cloud.js`），开箱即用：

### 方式一：微信开发者工具运行
1. 克隆或下载本仓库：
   ```bash
   git clone https://github.com/Yiii-9527/yiyongjun-training-assistant.git
   ```
2. 打开**微信开发者工具** → 选择「导入项目」。
3. 项目目录选择本仓库根目录（包含 `project.config.json`）。
4. AppID 可保持默认的测试号 `touristappid`（或本地临时切换为您自己的测试 AppID 进行真机预览），**无需开通微信云开发**。
5. 编译后即可从演示首页进入「训练助手」，直接体验测验计时、包干模式与间歇模式（内置 2 支示例队伍、10 名虚拟泳者与本地入档演示；演示存储仅保留最近 200 条记录，演示 PB 统计与幂等去重覆盖初始示例 PB 及最近 200 条记录）。

> **本地调试防误提交提醒**：若在微信开发者工具中使用测试号真机调试，工具可能会修改本地 `project.config.json` 中的 `appid`。建议执行一次 `npm run setup:hooks` 启用本地 `.githooks/pre-commit`（检查 Git 实际暂存区）与 `.githooks/pre-push`（检查待推送提交快照）双重防线，防止测试号 AppID 或私密文件进入 Git 历史。

### 方式二：运行自动化测试 | Running Tests

模块内置完整的 Node.js 原生测试套件（**零第三方 npm 依赖**，要求 Node.js >= 20）：

```bash
# 1. 运行脱敏、AppID、合规文件与音频 SHA-256 校验
npm run check:hygiene

# 2. 运行全部单元测试
npm test
```

#### 关于 FFmpeg 测试环境说明
- **仅安装 Node.js（未安装 FFmpeg）**：可运行全部普通逻辑、状态机、UI 投影、存储与适配器单元测试，自动跳过 3 项涉及真实 AAC 音频解码的集成测试（位于 `miniprogram/training-assistant/tests/test-timer.test.cjs`）。
- **已安装 FFmpeg（完整复现 100% 音频与核心测试，0 skipped）**：
  - 将 `ffmpeg` 加入系统 `PATH`，或通过环境变量 `FFMPEG_PATH` 指定可执行文件路径后执行 `npm test`：
    ```bash
    # macOS / Linux
    FFMPEG_PATH=/usr/bin/ffmpeg npm test

    # Windows PowerShell
    $env:FFMPEG_PATH="C:\path\to\ffmpeg.exe"; npm test
    ```
- **GitHub Actions CI**：[.github/workflows/ci.yml](./.github/workflows/ci.yml) 会自动安装 `ffmpeg`，依次执行卫生脱敏检查与全量测试，并校验 0 skipped，确保 3 项 AAC 音频测试在 CI 中实际运行。

---

## 目录结构 | Project Structure

```text
yiyongjun-training-assistant/
├── .github/
│   ├── workflows/ci.yml                    # 自动脱敏校验 + Node + FFmpeg 全量测试 CI
│   ├── ISSUE_TEMPLATE/                     # Bug / 功能建议模板
│   └── pull_request_template.md            # PR 核查模板
├── .githooks/                              # pre-commit（暂存区）与 pre-push（待推提交）脱敏防线
├── docs/screenshots/                       # 三模式脱敏真机界面截图（不计入小程序分包体积）
├── scripts/check-oss-hygiene.cjs           # 零依赖 AppID / 隐私 / LICENSE / 音频 SHA-256 检查脚本
├── miniprogram/
│   ├── app.js / app.json / app.wxss        # 开源独立版入口配置（无云开发依赖）
│   ├── pages/index/                        # 单机演示首页
│   ├── styles/yyj-next.wxss                # 最小公共卡片样式（仅保留 .yyj-next-card）
│   ├── utils/
│   │   ├── cloud.js                        # 本地演示适配器 + 自定义后端注入接口
│   │   ├── constants.js                    # 泳姿 / 距离 / 池长常量
│   │   ├── stroke.js                       # 泳姿文案工具
│   │   ├── time.js                         # 游泳成绩时间格式化
│   │   └── next-nav-metrics.js             # 顶部胶囊导航安全区计算
│   └── training-assistant/                 # ★ 训练助手核心分包
│       ├── adapters/                       # 名单校验、三模式宿主与接力控制
│       ├── audio/                          # 离线发令/播报引擎、音频文件与 NOTICE.md
│       ├── core/                           # 测验与包干纯函数引擎、单调时钟、排程计算
│       ├── interval/                       # 间歇模式组件、引擎、存储与视图差分
│       ├── pages/session/                  # 测验计时主页面与三模式承载页
│       ├── pages/drill/                    # 包干模式页面/组件与矩阵报告导出
│       ├── shared/                         # 三模式统一配置页样式与公式构建
│       ├── storage/                        # 本地双槽防丢存储与归档管理
│       └── tests/                          # 测验计时、AAC 音频解码与冻结契约测试
├── tests/training-assistant/               # 包干、间歇、宿主、配置与适配器异常测试
├── LICENSE                                 # GNU AGPL-3.0-only 协议全文
├── NOTICE.md                               # 版权、音频 CC BY-SA 3.0 与许可声明
├── TRADEMARK.md                            # 品牌名称与代码/样式资产权利边界
├── CONTRIBUTING.md                         # 社区贡献与版权/商业授权规则
├── SECURITY.md                             # 安全漏洞反馈与生产部署边界说明
├── SYNC_POLICY.md                          # 商业版与开源版同步维护指引
├── CHANGELOG.md                            # 版本变更记录
└── project.config.json                     # 微信开发者工具配置（默认 touristappid）
```

---

## 接入您自己的后端 | Custom Backend Integration

如果您希望将本模块集成到自己的俱乐部系统（微信云开发、REST API 或任意自建后端），**无需修改 `training-assistant/` 内部代码**，只需在 `miniprogram/app.js` 启动时注入自定义适配器即可：

```js
const cloud = require('./utils/cloud')

cloud.setBackendAdapter({
  async callGetUserContext(options) { /* 返回当前教练身份、俱乐部与队伍范围 */ },
  async callListTeams(params)       { /* 返回当前教练可见的活跃队伍列表 */ },
  async callListSwimmers(params)    { /* 按队伍/关键词分页返回运动员名单 */ },
  async callGetSwimmerDetail(params){ /* 核验运动员权限及历史 PB 列表 */ },
  async callSaveResult(submission)  { /* 按 requestId 幂等保存测验成绩（冲突载荷应明确拒绝） */ }
})
```

各接口的完整请求与返回数据结构请直接参考 [miniprogram/utils/cloud.js](./miniprogram/utils/cloud.js) 中的默认演示实现及 [miniprogram/training-assistant/adapters/club-roster.js](./miniprogram/training-assistant/adapters/club-roster.js)。

### 生产后端接入安全校验清单（必读）
本模块内的前端身份/权限核验仅用于客户端防串号与交互保护，**不能替代生产后端安全控制**。接入真实后端时，服务端必须独立实现：
1. **用户身份验证**：以服务端登录态（如微信登录会话/JWT）为准，绝不信任前端传入的 `userId` / `clubId`。
2. **教练与角色鉴权**：核验当前账号在目标俱乐部内具有有效教练/管理员权限且账号与成员状态均处于 `active`。
3. **俱乐部数据隔离**：严格限定查询与写入操作只能访问当前所属俱乐部的数据。
4. **队伍权限范围校验**：按当前教练被授权的 `teamIds` 校验目标队伍及运动员归属，防止跨队越权读取或写入。
5. **成绩参数合法性校验**：服务端校验泳姿、距离、池长、耗时范围及运动员存在性。
6. **幂等与防重复提交**：以 `requestId` 为唯一键实现成绩写入幂等（相同请求重试返回原记录 ID 与原 PB 判定；相同 `requestId` 携带不同成绩或归属时明确返回 `IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_PAYLOAD` 拒绝），避免弱网重试产生重复成绩记录。

---

## 开源协议、音频合规与品牌声明 | License & Notice

1. **源代码许可（`AGPL-3.0-only`）**
   - 本项目源代码由 **Leo.Li李逸** 开发并持有版权，采用 **[GNU Affero General Public License v3.0 only (AGPL-3.0-only)](./LICENSE)** 许可。
   - 允许在遵守该许可证条款的前提下进行学习、使用、修改、分发及商业使用。
   - 分发受本许可证约束的作品，或通过计算机网络向用户提供符合本许可证第 13 条适用条件的修改版本时，须按照许可证要求履行相应的对应源代码提供及许可义务。
   - 如需获得不受 `AGPL-3.0-only` 相关开源义务约束的商业双许可（Dual License）授权，请联系项目版权方 **Leo.Li李逸**。
2. **音频资源许可**
   - 普通话成绩播报词库 `miniprogram/training-assistant/audio/score-words.m4a` 改编自 `zh_syllabs`（© 2013 Chen Wang / 王琛、Hugo Lopez、Nicolas Vion），单独适用 **[CC BY-SA 3.0 Unported](https://creativecommons.org/licenses/by-sa/3.0/legalcode)**。
   - 自研数值合成信号音适用 `AGPL-3.0-only`，英文口令 `ready.m4a` 为 eSpeak 合成输出。完整校验信息详见 [NOTICE.md](./NOTICE.md) 与 [audio/NOTICE.md](./miniprogram/training-assistant/audio/NOTICE.md)。
3. **品牌名称与资产边界**
   - 代码（含 WXML/WXSS 样式与布局）按 `AGPL-3.0-only` 许可；**「逸泳君」/「YiYongJun」** 品牌名称、官方 Logo 及官方背书声明保留相应品牌权利，具体划分详见 [TRADEMARK.md](./TRADEMARK.md)。
4. **贡献与安全反馈**
   - 贡献规范与版权说明详见 [CONTRIBUTING.md](./CONTRIBUTING.md)；安全漏洞反馈详见 [SECURITY.md](./SECURITY.md)；商业版与开源版同步维护指引详见 [SYNC_POLICY.md](./SYNC_POLICY.md)。

---

## About (English Summary)

**YiYongJun Training Assistant** (by **Leo.Li李逸**) is the open-source core module extracted from the **逸泳君 (YiYongJun)** WeChat Mini Program. It provides poolside timing workflows built for swimming coaches and teams:

- **Swim Test Timer**: Voice/whistle starting sequence, offline Mandarin voice score announcement, multi-swimmer finish tracking, PB prediction, and CSV/text export.
- **Multi-Lane Send-Off Drill**: Staggered starts per lane, per-lane send-off period overrides, automatic net time & overtime classification, and matrix + chronological CSV reporting.
- **Interval Training**: Individual, per-lane sync, and all-lanes sync rest modes with crash-safe A/B slot local persistence.
- **Standalone Demo Out of the Box**: Zero cloud setup required; ships with a local demo adapter (`miniprogram/utils/cloud.js`), hygiene checks (`npm run check:hygiene`), and a built-in Node.js test suite (`npm test`, with FFmpeg for full AAC integration tests).

Licensed under **GNU AGPL-3.0-only**. Commercial use, modification, and distribution are permitted in compliance with AGPL-3.0-only (including Section 13 corresponding source obligations for modified network-interactive versions). For commercial dual-licensing inquiries, contact copyright holder **Leo.Li李逸**. See [LICENSE](./LICENSE), [NOTICE.md](./NOTICE.md), and [TRADEMARK.md](./TRADEMARK.md) for full details.
