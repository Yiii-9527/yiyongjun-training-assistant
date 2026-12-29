# YiYongJun Swimming Training Assistant | 逸泳君 · 游泳训练助手

**[English](./README.en.md)** | [简体中文](./README.md)

> Open-source **Swimming Training Assistant & Poolside Timer** module for **WeChat Mini Program**, created by **Leo.Li李逸** and extracted from **逸泳君 (YiYongJun)** — unifying Swim Test Timing, Multi-Lane Send-Off Drills, and Interval Training with ~20 KB offline audio cues and zero-backend standalone demo mode.

**Author / 作者: Leo.Li李逸**

[![License: AGPL v3](https://img.shields.io/badge/License-AGPL_v3-blue.svg)](./LICENSE)
[![WeChat Mini Program](https://img.shields.io/badge/Platform-WeChat%20Mini%20Program-07C160.svg)](#quick-start)
[![CI](https://github.com/Yiii-9527/yiyongjun-training-assistant/actions/workflows/ci.yml/badge.svg)](https://github.com/Yiii-9527/yiyongjun-training-assistant/actions/workflows/ci.yml)

---

## Key Features

Built for real poolside workflows of swimming coaches, squads, and swimmers — prioritizing low-latency touch timing, multi-lane concurrency, ultra-compact offline audio (~20 KB total), and crash-safe local persistence:

### 1. Swim Test Timer (`pages/session/`)
- **Manual & Voice Start**: Start with a manual stopwatch button or an automated offline starting sequence (*short whistles → long whistle → "Take your marks." → start tone*).
- **Offline Mandarin Score Announcer**: Embedded 8 KB Mandarin syllable bank (`score-words.m4a`) announces finish times immediately on touch with zero network dependency.
- **Multi-Swimmer Finish Tracking & PB Prediction**: Rapid touch recording, accidental-touch undo/restore, roster matching, Personal Best (PB) prediction, and idempotent result archiving.
- **Spreadsheet-Safe Export**: One-tap plain-text summary copy or UTF-8 CSV export (with formula-injection neutralization) directly shareable in WeChat.

### 2. Multi-Lane Send-Off Drill (`pages/drill/`)
- **Staggered Multi-Lane Dispatch**: Configure multiple lanes, per-lane swimmer counts, independent stagger intervals, multi-set plans, and per-lane send-off period overrides.
- **Accurate Net Time & Status Classification**: Computes planned start, touch timestamp, personal net time, and overtime for every swimmer/round (`completed`, `late`, `missed`, `skipped`, `unrecorded`, `revoked`).
- **Structured CSV Matrix Report**: Exports a 3-section CSV (**A. Overview**, **B. Set × Lane Round Net-Time Matrix**, **C. Raw Millisecond Chronological Log**) plus a concise group-chat summary.

### 3. Interval Training (`interval/`)
- **Three Classic Rest Modes**: Supports **Individual Fixed Rest**, **Per-Lane Sync Rest**, and **All-Lanes Sync Rest** with real-time state projection and diffed updates.
- **Crash-Safe Local Persistence**: Dual A/B slot atomic writes and recovery guards protect active poolside sessions against screen locks, backgrounding, or storage faults.

### 4. Unified Mode Host (`adapters/mode-host.js`)
- Seamlessly hosts all three training modes on a single entry flow with auth relay (`mode-handoff.js`), keep-screen-on hardware management, and re-entrancy/teardown guards.

---

## Screenshots

| Swim Test Timer | Multi-Lane Send-Off Drill | Interval Training |
| :---: | :---: | :---: |
| <img src="./docs/screenshots/test-timer.jpg" alt="Swim Test Timer UI" width="260" /> | <img src="./docs/screenshots/send-off.jpg" alt="Send-Off Drill UI" width="260" /> | <img src="./docs/screenshots/interval.jpg" alt="Interval Training UI" width="260" /> |
| Voice/whistle start · Stroke & distance presets · Offline announcer | Multi-lane staggered send-offs · Set & period config · Matrix CSV | Individual / Lane / All-lanes rest modes · Live rest card |

---

## Quick Start

All private cloud functions and production credentials have been stripped. The repository ships with a **zero-backend standalone demo adapter** (`miniprogram/utils/cloud.js`) so you can run the full experience immediately:

### 1. Run in WeChat DevTools
1. Clone the repository:
   ```bash
   git clone https://github.com/Yiii-9527/yiyongjun-training-assistant.git
   ```
2. Open **WeChat DevTools** → **Import Project** and select the repository root (containing `project.config.json`).
3. Keep the default `appid: "touristappid"` (or temporarily use your own test AppID for real-device preview) — **no WeChat CloudBase setup required**.
4. Launch the Mini Program from the standalone demo home page to explore all three training modes (preloaded with 2 demo teams, 10 synthetic swimmers, and local demo archiving retaining the latest 200 records via FIFO).

> **Preventing accidental AppID commits**: WeChat DevTools may rewrite `appid` in `project.config.json` during real-device debugging. Run `npm run setup:hooks` once to enable both `.githooks/pre-commit` (inspects the actual staged Git index) and `.githooks/pre-push` (inspects every new commit in the push range).

### 2. Run Automated Tests & Hygiene Checks

Zero third-party `npm` dependencies required (Node.js >= 20):

```bash
# 1. Verify AppID sanitization, JSON secret guard, AGPL-3.0 SHA-256, audio SHA-256, and hook modes
npm run check:hygiene

# 2. Run the full built-in Node.js test suite (1,076 tests)
npm test
```

#### FFmpeg Note for Full AAC Audio Integration Tests
- **Node.js only (without FFmpeg)**: Runs all core logic, state-machine, projection, storage, adapter, and hygiene tests (1,073 tests), automatically skipping the 3 AAC decoding codec tests in `miniprogram/training-assistant/tests/test-timer.test.cjs`.
- **With FFmpeg installed (100% full suite, 1,076 passed / 0 skipped)**: Ensure `ffmpeg` is on your `PATH` or pass `FFMPEG_PATH`:
  ```bash
  # macOS / Linux
  FFMPEG_PATH=/usr/bin/ffmpeg npm test

  # Windows PowerShell
  $env:FFMPEG_PATH="C:\path\to\ffmpeg.exe"; npm test
  ```
- **GitHub Actions CI**: [.github/workflows/ci.yml](./.github/workflows/ci.yml) installs `ffmpeg`, runs `npm run check:hygiene`, executes all tests, and enforces `# fail 0` and `# skipped 0`.

---

## Project Structure

```text
yiyongjun-training-assistant/
├── .github/
│   ├── workflows/ci.yml                    # Automated hygiene check + Node + FFmpeg full test CI
│   ├── ISSUE_TEMPLATE/                     # Bug report & feature request templates
│   └── pull_request_template.md            # PR self-check template
├── .githooks/                              # Executable (100755) pre-commit (--staged) & pre-push (--revs) guards
├── docs/screenshots/                       # Sanitized real-device UI screenshots (excluded from MP package)
├── scripts/check-oss-hygiene.cjs           # Zero-dependency hygiene, JSON secret, LICENSE & audio SHA-256 verifier
├── miniprogram/
│   ├── app.js / app.json / app.wxss        # Standalone Mini Program entry (zero CloudBase dependency)
│   ├── pages/index/                        # Standalone demo home page
│   ├── styles/yyj-next.wxss                # Minimal shared card style (.yyj-next-card)
│   ├── utils/
│   │   ├── cloud.js                        # Local demo adapter + custom backend injection API
│   │   ├── constants.js / stroke.js / time.js / next-nav-metrics.js
│   └── training-assistant/                 # ★ Core Training Assistant subPackage
│       ├── adapters/                       # Roster verification, unified mode host & auth handoff
│       ├── audio/                          # Offline cue/announcer engines, 5 audio files & NOTICE.md
│       ├── core/                           # Pure engines (test-session, drill, send-off, monotonic clock)
│       ├── interval/                       # Interval training component, engine, store & view differ
│       ├── pages/session/                  # Swim test timer & unified host page
│       ├── pages/drill/                    # Multi-lane send-off drill page/component & matrix CSV export
│       ├── shared/                         # Unified V3 config layout styles & formula builders
│       ├── storage/                        # Crash-safe dual-slot local persistence
│       └── tests/                          # Session, AAC audio codec & frozen contract tests
├── tests/training-assistant/               # Drill, interval, host, config, demo-adapter & hygiene self-tests
├── LICENSE                                 # GNU AGPL-3.0-only full text
├── NOTICE.md                               # Copyright, CC BY-SA 3.0 audio notice & license summary
├── TRADEMARK.md                            # Clear boundary between code license and brand/trademark rights
├── CONTRIBUTING.md                         # Contribution workflow & copyright/CLA notes
├── SECURITY.md                             # Vulnerability reporting & backend security boundary
├── SYNC_POLICY.md                          # Upstream commercial-to-OSS sync allowlist & checklist
├── CHANGELOG.md                            # Version history
└── project.config.json                     # Sanitized WeChat DevTools config (default touristappid)
```

---

## Custom Backend Integration

To connect this module to your own backend (WeChat CloudBase, REST API, GraphQL, etc.) without modifying files inside `training-assistant/`, inject a custom adapter during `App.onLaunch()` in `miniprogram/app.js`:

```js
const cloud = require('./utils/cloud')

cloud.setBackendAdapter({
  async callGetUserContext(options) { /* Return authenticated coach identity, club & team scope */ },
  async callListTeams(params)       { /* Return active teams accessible to the coach */ },
  async callListSwimmers(params)    { /* Return paginated swimmers filtered by teamId & keyword */ },
  async callGetSwimmerDetail(params){ /* Verify athlete access & return historical personalBests */ },
  async callSaveResult(submission)  { /* Idempotently save result keyed by requestId */ }
})
```

Refer to [miniprogram/utils/cloud.js](./miniprogram/utils/cloud.js) and [miniprogram/training-assistant/adapters/club-roster.js](./miniprogram/training-assistant/adapters/club-roster.js) for exact payload contracts.

### Mandatory Server-Side Security Checklist for Production Backends
Client-side role checks in this module only protect local UI state and prevent cross-account cache mix-ups; **they never replace server-side authorization**. Production backends must independently enforce:
1. **Server-verified user identity** (never trust client-supplied `userId` or `clubId`).
2. **Active coach/admin role verification** within the target club.
3. **Strict club-level tenant isolation** on all reads and writes.
4. **Team-scope enforcement** restricting access to the coach's authorized `teamIds`.
5. **Strict result payload validation** (stroke, distance, pool type, valid timing bounds, active athlete).
6. **Idempotent writes keyed by `requestId`**: retries with an identical payload return the original record ID and PB flag; reusing a `requestId` with a modified payload must fail with `IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_PAYLOAD`.

---

## License, Audio Compliance & Trademarks

1. **Source Code (`AGPL-3.0-only`)**
   - Copyright © 2026 **Leo.Li李逸**. Licensed under **[GNU Affero General Public License v3.0 only (AGPL-3.0-only)](./LICENSE)**.
   - Learning, modification, distribution, and commercial use are permitted in compliance with `AGPL-3.0-only`, including Section 13 corresponding source obligations when offering modified versions over a network.
   - For commercial **Dual License** inquiries outside `AGPL-3.0-only`, please contact the copyright holder **Leo.Li李逸**.
2. **Audio Assets**
   - `miniprogram/training-assistant/audio/score-words.m4a` (Mandarin score announcer) is adapted from `zh_syllabs` (© 2013 Chen Wang, Hugo Lopez, Nicolas Vion) and licensed separately under **[CC BY-SA 3.0 Unported](https://creativecommons.org/licenses/by-sa/3.0/legalcode)**.
   - Synthesized signal tones (`short-whistles.m4a`, `long-whistle.m4a`, `start.wav`) are licensed under `AGPL-3.0-only`; `ready.m4a` is synthesized offline via eSpeak 1.45.04 (output freely usable per upstream author). Full hashes and attributions are documented in [NOTICE.md](./NOTICE.md) and [audio/NOTICE.md](./miniprogram/training-assistant/audio/NOTICE.md).
3. **Trademarks & Brand Rights**
   - All source code (including `.js`, `.wxml`, `.wxss`) is covered by `AGPL-3.0-only`. The names **"逸泳君"** / **"YiYongJun"**, official logos, and claims of official endorsement are reserved. See [TRADEMARK.md](./TRADEMARK.md).
4. **Governance & Security**
   - See [CONTRIBUTING.md](./CONTRIBUTING.md), [SECURITY.md](./SECURITY.md), [SYNC_POLICY.md](./SYNC_POLICY.md), and [CHANGELOG.md](./CHANGELOG.md).
