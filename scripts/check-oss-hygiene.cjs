#!/usr/bin/env node
/**
 * 开源仓库发布前与提交前卫生检查脚本 (Zero-dependency)
 * Author: Leo.Li李逸
 *
 * 检查项：
 * 1. project.config.json 必须保持 appid === "touristappid"，禁止提交真实或测试号 AppID，且不包含 cloudfunctionRoot。
 * 2. 禁止暂存或跟踪 project.private.config.json、.env、证书密钥等私有文件。
 * 3. 全仓库文本扫描：阻断真实 AppID、云开发环境 ID、个人邮箱、本机绝对路径与主工程私有目录泄露。
 * 4. 校验 5 个内置音频文件的 SHA-256 与 audio/NOTICE.md 记录完全一致。
 * 5. 校验 LICENSE (AGPL-3.0)、NOTICE.md、TRADEMARK.md、README.md 等核心合规文件存在。
 */

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { execFileSync } = require('node:child_process')

const REPO_ROOT = path.resolve(__dirname, '..')

const EXPECTED_AUDIO_SHA256 = {
  'miniprogram/training-assistant/audio/long-whistle.m4a': '15338a362f1c6c1393cf7ec5504a573727498af93526fa9f02947c6e9d8a6f68',
  'miniprogram/training-assistant/audio/ready.m4a': '4d2653feede7fb6539614946aa16d6da90e7eb46d2cbdfd55ac76b18a6ed2db7',
  'miniprogram/training-assistant/audio/score-words.m4a': '691bb05d271a62617464e4006a5f6faa95be56140f3308ae0c721f3cddc65e41',
  'miniprogram/training-assistant/audio/short-whistles.m4a': '965055f23c8e2bef470895fd16efe1581080a8ed3d354ab5e2eb6469e852317a',
  'miniprogram/training-assistant/audio/start.wav': '426de1c16232bd7cb9a305997762947b4cb5eb1ff632b36007bca4ec07f909e1'
}

const REQUIRED_FILES = [
  'LICENSE',
  'NOTICE.md',
  'TRADEMARK.md',
  'README.md',
  'CONTRIBUTING.md',
  'SECURITY.md',
  'CHANGELOG.md',
  'project.config.json',
  '.gitignore'
]

const FORBIDDEN_TRACKED_PATTERNS = [
  /(^|\/)project\.private\.config\.json$/i,
  /(^|\/)\.env($|\.(?!example$))/i,
  /\.(pem|p12|keystore|jks)$/i,
  /(^|\/)cloudfunctions\//i,
  /(^|\/)miniprogram\/config\/cloud-env\.js$/i
]

const SKIP_DIRS = new Set(['.git', 'node_modules', 'miniprogram_npm', '.cache'])
const BINARY_EXTS = new Set(['.m4a', '.wav', '.mp3', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.pdf', '.zip', '.rar'])

const SENSITIVE_LINE_RULES = [
  { name: 'WeChat AppID', regex: /\bwx[0-9a-f]{16}\b/i },
  { name: 'CloudBase envId', regex: /\bcloud[0-9]+-[a-z0-9]{6,}\b/i },
  { name: 'Windows user path', regex: /[A-Z]:\\Users\\[^\s"'`]+/i },
  { name: 'Private Projects path', regex: /[A-Z]:\\Projects\\[^\s"'`]+/i },
  { name: 'Personal Gmail/QQ email', regex: /[a-z0-9._%+-]+@(gmail|qq|163|126)\.com\b/i },
  { name: 'Private main-app roadmap ref', regex: /miniprogram\/roadmap\//i }
]

const errors = []

function fail(msg) {
  errors.push(msg)
}

function checkRequiredFiles() {
  for (const rel of REQUIRED_FILES) {
    const abs = path.join(REPO_ROOT, rel)
    if (!fs.existsSync(abs)) {
      fail(`缺少必需合规文件: ${rel}`)
    }
  }
  const licensePath = path.join(REPO_ROOT, 'LICENSE')
  if (fs.existsSync(licensePath)) {
    const body = fs.readFileSync(licensePath, 'utf8')
    if (!body.includes('GNU AFFERO GENERAL PUBLIC LICENSE') || !body.includes('Version 3, 19 November 2007')) {
      fail('LICENSE 文件内容不符合 GNU AGPL-3.0 标准原文')
    }
  }
}

function checkProjectConfig() {
  const cfgPath = path.join(REPO_ROOT, 'project.config.json')
  if (!fs.existsSync(cfgPath)) return
  let cfg
  try {
    cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'))
  } catch (err) {
    fail(`project.config.json 不是合法 JSON: ${err.message}`)
    return
  }
  if (cfg.appid !== 'touristappid') {
    fail(`project.config.json 中的 appid 当前为 "${cfg.appid}"，提交前必须恢复为 "touristappid"！`)
  }
  if (Object.prototype.hasOwnProperty.call(cfg, 'cloudfunctionRoot')) {
    fail('project.config.json 不应包含 cloudfunctionRoot 配置')
  }
}

function checkGitTrackedAndStaged() {
  const gitDir = path.join(REPO_ROOT, '.git')
  if (!fs.existsSync(gitDir)) return
  let files = []
  try {
    const tracked = execFileSync('git', ['ls-files'], { cwd: REPO_ROOT, encoding: 'utf8' })
      .split(/\r?\n/).filter(Boolean)
    const staged = execFileSync('git', ['diff', '--cached', '--name-only'], { cwd: REPO_ROOT, encoding: 'utf8' })
      .split(/\r?\n/).filter(Boolean)
    files = Array.from(new Set([...tracked, ...staged]))
  } catch (err) {
    return
  }
  for (const rel of files) {
    const norm = rel.replace(/\\/g, '/')
    for (const pattern of FORBIDDEN_TRACKED_PATTERNS) {
      if (pattern.test(norm)) {
        fail(`禁止将私有/敏感文件加入 Git 跟踪或暂存区: ${norm}`)
      }
    }
  }
}

function walkFiles(dir, out = []) {
  const entries = fs.readdirSync(dir, { withFileTypes: true })
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue
    const abs = path.join(dir, entry.name)
    const rel = path.relative(REPO_ROOT, abs).replace(/\\/g, '/')
    if (entry.isDirectory()) {
      walkFiles(abs, out)
    } else if (entry.isFile()) {
      if (rel === 'project.private.config.json' || rel.endsWith('.local.json')) continue
      out.push({ abs, rel })
    }
  }
  return out
}

function checkSensitiveContent() {
  const files = walkFiles(REPO_ROOT)
  for (const { abs, rel } of files) {
    if (rel === 'scripts/check-oss-hygiene.cjs') continue
    const ext = path.extname(rel).toLowerCase()
    if (BINARY_EXTS.has(ext)) continue
    const content = fs.readFileSync(abs, 'utf8')
    const lines = content.split(/\r?\n/)
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      for (const rule of SENSITIVE_LINE_RULES) {
        if (rule.regex.test(line)) {
          fail(`检测到疑似敏感信息 [${rule.name}] -> ${rel}:${i + 1}`)
        }
      }
      if (/pages-next/i.test(line) && !/assert\.doesNotMatch|must not reference pages-next|Zero UX-2 forbidden/i.test(line)) {
        fail(`检测到私有主工程路径引用 [pages-next] -> ${rel}:${i + 1}`)
      }
    }
  }
}

function checkAudioIntegrity() {
  for (const [rel, expectedSha] of Object.entries(EXPECTED_AUDIO_SHA256)) {
    const abs = path.join(REPO_ROOT, rel)
    if (!fs.existsSync(abs)) {
      fail(`缺少音频文件: ${rel}`)
      continue
    }
    const actualSha = crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex')
    if (actualSha !== expectedSha) {
      fail(`音频文件 SHA-256 校验不匹配: ${rel} (expected ${expectedSha}, got ${actualSha})`)
    }
  }
}

checkRequiredFiles()
checkProjectConfig()
checkGitTrackedAndStaged()
checkSensitiveContent()
checkAudioIntegrity()

if (errors.length > 0) {
  console.error('\n[OSS Hygiene Check FAILED]')
  for (const err of errors) {
    console.error(`  - ${err}`)
  }
  console.error('\n请修复以上问题后再提交或推送。\n')
  process.exit(1)
}

console.log('[OSS Hygiene Check PASSED] AppID、敏感信息、合规文件与音频 SHA-256 全部通过校验。')
