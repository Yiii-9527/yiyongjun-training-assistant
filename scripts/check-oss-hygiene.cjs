#!/usr/bin/env node
/**
 * 开源仓库发布前、提交前与推送前卫生检查脚本 (Zero-dependency)
 * Author: Leo.Li李逸
 *
 * 运行模式：
 *   node scripts/check-oss-hygiene.cjs                     # 检查工作区与 Git 跟踪文件（CI / 手动自检）
 *   node scripts/check-oss-hygiene.cjs --staged            # 仅检查 Git 实际暂存区内容（.githooks/pre-commit）
 *   node scripts/check-oss-hygiene.cjs --rev <sha>         # 检查指定提交快照
 *   node scripts/check-oss-hygiene.cjs --revs <s1> <s2>... # 批量去重检查多提交推送中的全部新增历史（.githooks/pre-push）
 *
 * 强制安全原则：
 * - Git 命令执行失败一律判为检查失败，绝不静默通过。
 * - 使用 Git `-z` NUL 分隔符解析路径，完整支持中文与非 ASCII 文件名。
 * - 错误日志中绝不回显完整敏感 AppID、JSON 原始片段或私密凭据。
 * - 同时执行结构化 JSON 敏感字段检查、AGPL-3.0 原文 SHA-256 校验、audio/NOTICE.md 双向哈希核对与 Hook 100755 权限校验。
 */

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { execFileSync } = require('node:child_process')

const CANONICAL_AGPL3_LF_SHA256 = '8d56b405468aad11f87ab5763f901e276e08d9646ff5c8481b1762b6b789e9ed'

const EXPECTED_AUDIO_SHA256 = Object.freeze({
  'miniprogram/training-assistant/audio/long-whistle.m4a': '15338a362f1c6c1393cf7ec5504a573727498af93526fa9f02947c6e9d8a6f68',
  'miniprogram/training-assistant/audio/ready.m4a': '4d2653feede7fb6539614946aa16d6da90e7eb46d2cbdfd55ac76b18a6ed2db7',
  'miniprogram/training-assistant/audio/score-words.m4a': '691bb05d271a62617464e4006a5f6faa95be56140f3308ae0c721f3cddc65e41',
  'miniprogram/training-assistant/audio/short-whistles.m4a': '965055f23c8e2bef470895fd16efe1581080a8ed3d354ab5e2eb6469e852317a',
  'miniprogram/training-assistant/audio/start.wav': '426de1c16232bd7cb9a305997762947b4cb5eb1ff632b36007bca4ec07f909e1'
})

const REQUIRED_HOOK_FILES = [
  '.githooks/pre-commit',
  '.githooks/pre-push'
]

const REQUIRED_FILES = [
  'LICENSE',
  'NOTICE.md',
  'TRADEMARK.md',
  'README.md',
  'CONTRIBUTING.md',
  'SECURITY.md',
  'SYNC_POLICY.md',
  'CHANGELOG.md',
  'project.config.json',
  '.gitignore',
  '.githooks/pre-commit',
  '.githooks/pre-push',
  '.github/workflows/ci.yml',
  'scripts/check-oss-hygiene.cjs',
  'miniprogram/training-assistant/audio/NOTICE.md'
]

const FORBIDDEN_FILE_PATTERNS = [
  /(^|\/)project\.private\.config\.json$/i,
  /\.local\.json$/i,
  /(^|\/)\.env($|\.(?!example$))/i,
  /\.(pem|p12|keystore|jks)$/i,
  /(^|\/)cloudfunctions\//i,
  /(^|\/)miniprogram\/config\/cloud-env\.js$/i
]

const FORBIDDEN_JSON_KEYS = new Set([
  'envid',
  'cloudenv',
  'cloudenvid',
  'appsecret',
  'secretkey',
  'privatekey',
  'accesskeysecret',
  'apikey',
  'smtppassword',
  'dbpassword'
])

const BINARY_EXTS = new Set(['.m4a', '.wav', '.mp3', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.pdf', '.zip', '.rar'])

const ALLOWED_EMAIL_DOMAINS = new Set([
  'users.noreply.github.com',
  'example.com',
  'example.org',
  'example.net',
  'localhost'
])

const EMAIL_RE = /\b[a-z0-9._%+-]+@([a-z0-9.-]+\.[a-z]{2,})\b/gi

const SENSITIVE_LINE_RULES = [
  { name: 'WeChat AppID', regex: /\bwx[0-9a-f]{16}\b/i },
  { name: 'CloudBase envId pattern', regex: /\bcloud[0-9]+-[a-z0-9]{6,}\b/i },
  { name: 'Hardcoded envId property', regex: /["']?\b(?:envId|cloudEnv|cloudEnvId)\b["']?\s*[:=]\s*['"][^'"]{2,}['"]/i },
  { name: 'Hardcoded secret property', regex: /["']?\b(?:appSecret|secretKey|accessKeySecret|privateKey|apiKey)\b["']?\s*[:=]\s*['"][^'"]{4,}['"]/i },
  { name: 'Hardcoded wx.cloud.init env', regex: /wx\.cloud\.init\s*\([^)]*env\s*:\s*['"](?!your-env-id['"])[^'"]+['"]/i },
  { name: 'Windows user path', regex: /[A-Z]:\\Users\\[^\s"'`]+/i },
  { name: 'Private Projects path', regex: /[A-Z]:\\Projects\\[^\s"'`]+/i },
  { name: 'Private main-app roadmap ref', regex: /miniprogram\/roadmap\//i }
]

function maskValue(value) {
  const s = String(value || '')
  if (s.length <= 4) return '****'
  return s.slice(0, 2) + '****' + s.slice(-2)
}

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

function sha256NormalizedText(text) {
  return crypto.createHash('sha256').update(text.replace(/\r\n/g, '\n'), 'utf8').digest('hex')
}

function splitNul(buf) {
  if (!buf || buf.length === 0) return []
  return buf.toString('utf8').split('\0').filter(Boolean)
}

function parseCliArgs(argv) {
  let mode = 'workspace'
  const revs = []
  let cwd = process.cwd()
  let gitBin = process.env.OSS_HYGIENE_GIT_BIN || 'git'

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--staged') {
      mode = 'staged'
    } else if (arg === '--rev') {
      mode = 'rev'
      if (argv[i + 1]) {
        revs.push(argv[i + 1])
        i++
      }
    } else if (arg === '--revs') {
      mode = 'rev'
      while (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
        revs.push(argv[i + 1])
        i++
      }
    } else if (arg === '--cwd') {
      cwd = path.resolve(argv[i + 1] || process.cwd())
      i++
    } else if (arg === '--git-bin') {
      gitBin = argv[i + 1] || 'git'
      i++
    }
  }
  return { mode, revs, cwd, gitBin }
}

function runGit(gitBin, cwd, args, encoding = null) {
  return execFileSync(gitBin, args, {
    cwd,
    encoding,
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 32 * 1024 * 1024
  })
}

function parseAudioNoticeHashes(noticeText) {
  const found = {}
  const lines = noticeText.split(/\r?\n/)
  for (const line of lines) {
    const m = /^\|\s*([a-z0-9._-]+\.(?:m4a|wav))\s*\|\s*\d+\s*\|\s*`([0-9a-f]{64})`\s*\|/i.exec(line.trim())
    if (m) {
      found[`miniprogram/training-assistant/audio/${m[1]}`] = m[2].toLowerCase()
    }
  }
  return found
}

function inspectJsonObjectSecrets(value, rel, fail, keyPath = '', seen = new WeakSet()) {
  if (!value || typeof value !== 'object') return
  if (seen.has(value)) return
  seen.add(value)
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      inspectJsonObjectSecrets(value[i], rel, fail, `${keyPath}[${i}]`, seen)
    }
    return
  }
  for (const [key, val] of Object.entries(value)) {
    const lower = key.toLowerCase()
    const nextPath = keyPath ? `${keyPath}.${key}` : key
    if (FORBIDDEN_JSON_KEYS.has(lower)) {
      if (typeof val === 'string' && val.trim().length > 0 && !/^your[-_]/i.test(val.trim())) {
        fail(`检测到 JSON 敏感配置字段 [${nextPath}] -> ${rel}`)
      } else if (typeof val === 'number' || typeof val === 'boolean') {
        fail(`检测到 JSON 敏感配置字段 [${nextPath}] -> ${rel}`)
      }
    }
    inspectJsonObjectSecrets(val, rel, fail, nextPath, seen)
  }
}

function runSingleSnapshotCheck({ mode, rev, repoRoot, gitBin }) {
  const errors = []
  const prefix = rev ? `[rev ${rev.slice(0, 7)}] ` : ''
  const fail = msg => errors.push(prefix + msg)
  const hasGitDir = fs.existsSync(path.join(repoRoot, '.git'))

  if ((mode === 'staged' || mode === 'rev') && !hasGitDir) {
    fail(`模式 --${mode} 需要有效的 Git 仓库，但未找到 .git 目录`)
    return { ok: false, errors, checkedFiles: 0 }
  }

  let fileList = []
  let readBuffer = null
  const hookModes = new Map()

  try {
    if (mode === 'staged') {
      const entries = splitNul(runGit(gitBin, repoRoot, ['ls-files', '-z', '--stage']))
      const stagedPaths = new Set()
      for (const entry of entries) {
        const tabIdx = entry.indexOf('\t')
        if (tabIdx <= 0) continue
        const meta = entry.slice(0, tabIdx).split(/\s+/)
        const rel = entry.slice(tabIdx + 1).replace(/\\/g, '/')
        stagedPaths.add(rel)
        if (REQUIRED_HOOK_FILES.includes(rel)) {
          hookModes.set(rel, meta[0])
        }
      }
      fileList = Array.from(stagedPaths).sort()
      readBuffer = rel => runGit(gitBin, repoRoot, ['show', `:0:${rel}`], null)
    } else if (mode === 'rev') {
      const treeEntries = splitNul(runGit(gitBin, repoRoot, ['ls-tree', '-r', '-z', rev]))
      const paths = []
      for (const entry of treeEntries) {
        const tabIdx = entry.indexOf('\t')
        if (tabIdx <= 0) continue
        const meta = entry.slice(0, tabIdx).split(/\s+/)
        const rel = entry.slice(tabIdx + 1).replace(/\\/g, '/')
        paths.push(rel)
        if (REQUIRED_HOOK_FILES.includes(rel)) {
          hookModes.set(rel, meta[0])
        }
      }
      fileList = paths.sort()
      readBuffer = rel => runGit(gitBin, repoRoot, ['show', `${rev}:${rel}`], null)
    } else {
      if (!hasGitDir) {
        fail('未检测到 .git 目录，无法验证 Git 跟踪与忽略状态')
        return { ok: false, errors, checkedFiles: 0 }
      }
      const stageEntries = splitNul(runGit(gitBin, repoRoot, ['ls-files', '-z', '--stage']))
      const tracked = []
      for (const entry of stageEntries) {
        const tabIdx = entry.indexOf('\t')
        if (tabIdx <= 0) continue
        const meta = entry.slice(0, tabIdx).split(/\s+/)
        const rel = entry.slice(tabIdx + 1).replace(/\\/g, '/')
        tracked.push(rel)
        if (REQUIRED_HOOK_FILES.includes(rel)) {
          hookModes.set(rel, meta[0])
        }
      }
      const staged = splitNul(runGit(gitBin, repoRoot, ['diff', '--cached', '-z', '--name-only']))
      const untracked = splitNul(runGit(gitBin, repoRoot, ['ls-files', '-z', '--others', '--exclude-standard']))
      fileList = Array.from(new Set([...tracked, ...staged, ...untracked].map(p => p.replace(/\\/g, '/')))).sort()
      readBuffer = rel => fs.readFileSync(path.join(repoRoot, rel))
    }
  } catch (err) {
    const detail = (err && err.stderr ? String(err.stderr) : (err && err.message ? err.message : String(err))).trim()
    fail(`Git 命令执行失败，安全校验中止（拒绝静默通过）: ${detail.split(/\r?\n/)[0] || 'unknown git error'}`)
    return { ok: false, errors, checkedFiles: 0 }
  }

  const fileSet = new Set(fileList)

  const readFileTextSafe = rel => {
    if (!fileSet.has(rel)) return null
    try {
      return readBuffer(rel).toString('utf8')
    } catch (err) {
      fail(`无法读取文件 ${rel}`)
      return null
    }
  }

  // 1. Forbidden files check
  for (const rel of fileList) {
    for (const pattern of FORBIDDEN_FILE_PATTERNS) {
      if (pattern.test(rel)) {
        fail(`禁止包含私有或敏感文件: ${rel}`)
      }
    }
  }

  // 2. Required compliance & engineering files + exact AGPL-3.0 full SHA-256 verification
  for (const rel of REQUIRED_FILES) {
    if (!fileSet.has(rel)) {
      fail(`缺少必需合规/工程文件: ${rel}`)
    }
  }
  const licenseText = readFileTextSafe('LICENSE')
  if (licenseText !== null) {
    const actualLicenseSha = sha256NormalizedText(licenseText)
    if (actualLicenseSha !== CANONICAL_AGPL3_LF_SHA256) {
      fail(`LICENSE 全文 SHA-256 校验失败，请确认未被篡改（actual=${actualLicenseSha.slice(0, 12)}...）`)
    }
  }

  // 3. project.config.json AppID & cloudfunctionRoot validation (never echo raw AppID or raw JSON fragment)
  const cfgText = readFileTextSafe('project.config.json')
  if (cfgText !== null) {
    try {
      const cfg = JSON.parse(cfgText)
      if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
        fail('project.config.json 根节点必须是 JSON 对象')
      } else {
        if (cfg.appid !== 'touristappid') {
          fail(`project.config.json 中的 appid 不是 "touristappid"（检测到 ${maskValue(cfg.appid)}），提交前必须恢复为 "touristappid"！`)
        }
        if (Object.prototype.hasOwnProperty.call(cfg, 'cloudfunctionRoot')) {
          fail('project.config.json 不应包含 cloudfunctionRoot 配置')
        }
      }
    } catch (err) {
      // Never print raw JSON syntax error detail because V8 may quote sensitive tokens from the broken file.
      fail('project.config.json 不是合法 JSON（语法解析失败，已省略原始内容防泄密）')
    }
  }

  // 4. Structured JSON sensitive-key inspection + text sensitive content scan
  for (const rel of fileList) {
    if (rel === 'scripts/check-oss-hygiene.cjs') continue
    const ext = path.extname(rel).toLowerCase()
    if (BINARY_EXTS.has(ext)) continue
    const text = readFileTextSafe(rel)
    if (text === null) continue

    if (ext === '.json') {
      try {
        const parsed = JSON.parse(text)
        inspectJsonObjectSecrets(parsed, rel, fail)
      } catch (err) {
        if (rel !== 'project.config.json') {
          fail(`${rel} 不是合法 JSON（语法解析失败，已省略原始内容防泄密）`)
        }
      }
    }

    const lines = text.split(/\r?\n/)
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      for (const rule of SENSITIVE_LINE_RULES) {
        if (rule.regex.test(line)) {
          fail(`检测到疑似敏感信息 [${rule.name}] -> ${rel}:${i + 1}`)
        }
      }
      EMAIL_RE.lastIndex = 0
      let emailMatch
      while ((emailMatch = EMAIL_RE.exec(line)) !== null) {
        const domain = emailMatch[1].toLowerCase()
        if (!ALLOWED_EMAIL_DOMAINS.has(domain)) {
          fail(`检测到疑似私人/未授权邮箱域名 [@${domain}] -> ${rel}:${i + 1}`)
        }
      }
      if (/pages-next/i.test(line) && !/assert\.doesNotMatch|must not reference pages-next|Zero UX-2 forbidden/i.test(line)) {
        fail(`检测到私有主工程路径引用 [pages-next] -> ${rel}:${i + 1}`)
      }
    }
  }

  // 5. Audio files SHA-256 cross-check against BOTH audio/NOTICE.md and canonical inventory
  const audioNoticeText = readFileTextSafe('miniprogram/training-assistant/audio/NOTICE.md')
  const noticeHashes = audioNoticeText ? parseAudioNoticeHashes(audioNoticeText) : {}
  for (const [rel, canonicalSha] of Object.entries(EXPECTED_AUDIO_SHA256)) {
    const declaredSha = noticeHashes[rel]
    if (!declaredSha) {
      fail(`audio/NOTICE.md 缺少音频校验记录: ${rel}`)
    } else if (declaredSha !== canonicalSha) {
      fail(`audio/NOTICE.md 中的 SHA-256 与基准不一致: ${rel}`)
    }
    if (!fileSet.has(rel)) {
      fail(`缺少音频文件: ${rel}`)
      continue
    }
    try {
      const actualSha = sha256Buffer(readBuffer(rel))
      if (actualSha !== canonicalSha || (declaredSha && actualSha !== declaredSha)) {
        fail(`音频文件 SHA-256 校验不匹配: ${rel}`)
      }
    } catch (err) {
      fail(`无法读取音频文件 ${rel}`)
    }
  }

  // 6. Enforce BOTH required Git hooks exist AND have executable bit (100755)
  for (const hookPath of REQUIRED_HOOK_FILES) {
    const fileMode = hookModes.get(hookPath)
    if (!fileMode) {
      fail(`Git 索引/提交中缺少必需 Hook 文件: ${hookPath}`)
    } else if (fileMode !== '100755') {
      fail(`Git Hook 缺少可执行权限（期望 100755，实际 ${fileMode}）: ${hookPath}`)
    }
  }

  return { ok: errors.length === 0, errors, checkedFiles: fileList.length }
}

function runHygieneCheck({
  mode = 'workspace',
  rev = '',
  revs = [],
  cwd = path.resolve(__dirname, '..'),
  gitBin = process.env.OSS_HYGIENE_GIT_BIN || 'git'
} = {}) {
  const repoRoot = path.resolve(cwd)
  if (mode !== 'rev') {
    const single = runSingleSnapshotCheck({ mode, rev: '', repoRoot, gitBin })
    return { ...single, mode, checkedCommits: 0 }
  }

  const uniqueRevs = Array.from(new Set([...(rev ? [rev] : []), ...revs].map(r => String(r || '').trim()).filter(Boolean)))
  if (uniqueRevs.length === 0) {
    return {
      ok: false,
      errors: ['模式 --rev / --revs 必须至少指定一个有效的提交哈希或引用'],
      mode,
      checkedFiles: 0,
      checkedCommits: 0
    }
  }

  const allErrors = []
  let totalFiles = 0
  for (const targetRev of uniqueRevs) {
    const res = runSingleSnapshotCheck({ mode: 'rev', rev: targetRev, repoRoot, gitBin })
    totalFiles += res.checkedFiles
    if (!res.ok) {
      allErrors.push(...res.errors)
    }
  }
  return {
    ok: allErrors.length === 0,
    errors: allErrors,
    mode,
    checkedFiles: totalFiles,
    checkedCommits: uniqueRevs.length
  }
}

if (require.main === module) {
  const args = parseCliArgs(process.argv.slice(2))
  const res = runHygieneCheck(args)
  if (!res.ok) {
    console.error(`\n[OSS Hygiene Check FAILED] (mode=${args.mode})`)
    for (const err of res.errors) {
      console.error(`  - ${err}`)
    }
    console.error('\n请修复以上问题后再提交或推送。\n')
    process.exit(1)
  }
  const extra = args.mode === 'rev' ? `, commits=${res.checkedCommits}` : ''
  console.log(`[OSS Hygiene Check PASSED] (mode=${args.mode}${extra}, files=${res.checkedFiles}) AppID、敏感信息、LICENSE 全文、音频 SHA-256 与 Hook 权限全部通过校验。`)
}

module.exports = {
  CANONICAL_AGPL3_LF_SHA256,
  EXPECTED_AUDIO_SHA256,
  parseAudioNoticeHashes,
  runHygieneCheck
}
