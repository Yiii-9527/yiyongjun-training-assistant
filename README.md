# 逸泳君 · 训练助手 | YiYongJun Training Assistant

> 面向游泳教练、泳队与游泳爱好者的微信小程序「训练助手」开源核心模块（三模式合一：测验计时 / 包干模式 / 间歇模式）。
>
> **Open-source Swimming Training Assistant module for WeChat Mini Program**, extracted from **逸泳君 (YiYongJun)** — featuring Swim Test Timing, Multi-Lane Send-Off Drills, and Interval Training with offline audio cues and zero-backend standalone demo mode.

[![License: AGPL v3](https://img.shields.io/badge/License-AGPL_v3-blue.svg)](./LICENSE)
[![WeChat Mini Program](https://img.shields.io/badge/Platform-WeChat%20Mini%20Program-07C160.svg)](#快速上手--quick-start)
[![Node Tests](https://img.shields.io/badge/Tests-Node%20Built--in%20Runner-339933.svg)](#运行单元测试--running-tests)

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

## 快速上手 | Quick Start

本开源版已完全剥离私有云函数与生产配置，内置**零云开发依赖的本地单机演示适配器**（`miniprogram/utils/cloud.js`），开箱即用：

### 方式一：微信开发者工具运行
1. 克隆或下载本仓库：
   ```bash
   git clone https://github.com/Yiii-9527/yiyongjun-training-assistant.git
   ```
2. 打开**微信开发者工具** → 选择「导入项目」。
3. 项目目录选择本仓库根目录（包含 `project.config.json`）。
4. AppID 可保持默认的测试号 `touristappid`（或替换为您自己的小程序测试 AppID），**无需开通微信云开发**。
5. 编译后即可从演示首页进入「训练助手」，直接体验测验计时、包干模式与间歇模式（内置 2 支示例队伍、10 名虚拟泳者与本地入档演示）。

### 方式二：运行单元测试 | Running Tests

模块内置完整的 Node.js 原生单元测试套件（无需安装任何第三方 `npm` 依赖，要求 Node.js >= 20）：

```bash
npm test
```

---

## 目录结构 | Project Structure

```text
yiyongjun-training-assistant/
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
│       └── tests/                          # 测验计时与冻结契约测试
├── tests/training-assistant/               # 包干、间歇、宿主、配置与适配器测试
├── LICENSE                                 # GNU AGPL-3.0 协议全文
├── NOTICE.md                               # 音频 CC BY-SA 3.0 与品牌商标保留声明
└── project.config.json                     # 微信开发者工具配置（已脱敏）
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
  async callSaveResult(submission)  { /* 按 clientRequestId 幂等保存测验成绩 */ }
})
```

各接口的完整请求与返回数据结构请直接参考 [miniprogram/utils/cloud.js](./miniprogram/utils/cloud.js) 中的默认演示实现及 [miniprogram/training-assistant/adapters/club-roster.js](./miniprogram/training-assistant/adapters/club-roster.js)。

---

## 开源协议、音频合规与品牌声明 | License & Notice

1. **源代码许可（AGPL-3.0）**
   - 本项目源代码遵循 **[GNU Affero General Public License v3.0 (AGPL-3.0)](./LICENSE)**。
   - **严禁闭源套壳与闭源商用**：任何基于本项目修改、集成并分发或作为网络服务/小程序对外提供的衍生项目，均须在 AGPL-3.0 协议下公开其完整源代码。
   - 商业闭源集成或定制授权需求，请联系原作者获取双许可（Dual License）商业授权。
2. **第三方音频署名（CC BY-SA 3.0）**
   - 普通话成绩播报词库 `miniprogram/training-assistant/audio/score-words.m4a` 改编自 `zh_syllabs`（Chen Wang / 王琛、Hugo Lopez、Nicolas Vion），遵循 **CC BY-SA 3.0** 许可。详情见 [NOTICE.md](./NOTICE.md) 与 [audio/NOTICE.md](./miniprogram/training-assistant/audio/NOTICE.md)。
3. **品牌资产保留**
   - **「逸泳君」** / **「YiYongJun」** 名称及相关商标与品牌视觉资产保留所有权利，不随代码一并开源。
4. **贡献说明**
   - 欢迎通过 Issue 反馈 Bug 与交流游泳训练计时场景。为保持版权清晰，本仓库以核心作者单向维护发布为主；提交 PR 前建议先开 Issue 沟通。

---

## About (English Summary)

**YiYongJun Training Assistant** is the open-source core module extracted from the **逸泳君 (YiYongJun)** WeChat Mini Program. It provides poolside timing workflows built specifically for swimming coaches and teams:

- **Swim Test Timer**: Voice/whistle starting sequence, offline Mandarin voice score announcement, multi-swimmer finish tracking, PB prediction, and CSV/text export.
- **Multi-Lane Send-Off Drill**: Staggered starts per lane, per-lane send-off period overrides, automatic net time & overtime classification, and matrix + chronological CSV reporting.
- **Interval Training**: Individual, per-lane sync, and all-lanes sync rest modes with crash-safe A/B slot local persistence.
- **Standalone Demo Out of the Box**: Zero cloud setup required; comes with a built-in mock adapter (`miniprogram/utils/cloud.js`) and full Node.js built-in test suite (`npm test`).

Licensed under **GNU AGPL-3.0** (closed-source commercial repackaging is prohibited). See [LICENSE](./LICENSE) and [NOTICE.md](./NOTICE.md) for details, including CC BY-SA 3.0 audio attribution and trademark reservations.
