const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync, spawnSync } = require('node:child_process')

const REPO_ROOT = path.resolve(__dirname, '../..')
const HYGIENE_SCRIPT = path.join(REPO_ROOT, 'scripts/check-oss-hygiene.cjs')

function runGit(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

function createFixtureRepo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yyj-hygiene-'))
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  const copyFiles = [
    'LICENSE',
    'NOTICE.md',
    'TRADEMARK.md',
    'README.md',
    'CONTRIBUTING.md',
    'SECURITY.md',
    'SYNC_POLICY.md',
    'CHANGELOG.md',
    '.gitignore',
    'project.config.json',
    'scripts/check-oss-hygiene.cjs',
    '.githooks/pre-commit',
    '.githooks/pre-push',
    '.github/workflows/ci.yml',
    'miniprogram/training-assistant/audio/NOTICE.md',
    'miniprogram/training-assistant/audio/long-whistle.m4a',
    'miniprogram/training-assistant/audio/ready.m4a',
    'miniprogram/training-assistant/audio/score-words.m4a',
    'miniprogram/training-assistant/audio/short-whistles.m4a',
    'miniprogram/training-assistant/audio/start.wav'
  ]

  for (const rel of copyFiles) {
    const dst = path.join(dir, rel)
    fs.mkdirSync(path.dirname(dst), { recursive: true })
    fs.copyFileSync(path.join(REPO_ROOT, rel), dst)
  }

  runGit(dir, ['init', '-b', 'main'])
  runGit(dir, ['config', 'user.name', 'Test Bot'])
  runGit(dir, ['config', 'user.email', '12345+test@users.noreply.github.com'])
  runGit(dir, ['add', '-A'])
  runGit(dir, ['update-index', '--chmod=+x', '.githooks/pre-commit', '.githooks/pre-push'])
  runGit(dir, ['commit', '-m', 'init fixture'])
  return dir
}

function invokeHygiene(cwd, extraArgs = [], env = {}) {
  return spawnSync(process.execPath, [HYGIENE_SCRIPT, '--cwd', cwd, ...extraArgs], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, ...env },
    windowsHide: true
  })
}

test('hygiene check passes on clean fixture across workspace, --staged, and --rev HEAD modes', t => {
  const dir = createFixtureRepo(t)
  for (const args of [[], ['--staged'], ['--rev', 'HEAD']]) {
    const res = invokeHygiene(dir, args)
    assert.equal(res.status, 0, `expected pass for ${args.join(' ')}: ${res.stderr}`)
    assert.match(res.stdout, /OSS Hygiene Check PASSED/)
  }
})

test('--staged catches staged test AppID even when working tree is restored to touristappid, and never echoes raw AppID', t => {
  const dir = createFixtureRepo(t)
  const cfgPath = path.join(dir, 'project.config.json')
  const original = fs.readFileSync(cfgPath, 'utf8')
  const fakeAppId = 'wx' + '1122334455667788'

  fs.writeFileSync(cfgPath, original.replace('"touristappid"', `"${fakeAppId}"`), 'utf8')
  runGit(dir, ['add', 'project.config.json'])
  fs.writeFileSync(cfgPath, original, 'utf8')

  const staged = invokeHygiene(dir, ['--staged'])
  assert.notEqual(staged.status, 0, '--staged must reject staged test AppID even when working tree is clean')
  assert.match(staged.stderr, /touristappid/)
  assert.ok(!staged.stderr.includes(fakeAppId), 'error message must never echo the full raw AppID')
})

test('--staged allows clean staged index when working tree temporarily holds a local test AppID', t => {
  const dir = createFixtureRepo(t)
  const cfgPath = path.join(dir, 'project.config.json')
  const original = fs.readFileSync(cfgPath, 'utf8')
  const fakeAppId = 'wx' + 'aabbccddeeff0011'

  fs.writeFileSync(cfgPath, original.replace('"touristappid"', `"${fakeAppId}"`), 'utf8')

  const staged = invokeHygiene(dir, ['--staged'])
  assert.equal(staged.status, 0, `--staged should not false-block local unstaged debug AppID: ${staged.stderr}`)

  const workspace = invokeHygiene(dir, [])
  assert.notEqual(workspace.status, 0)
  assert.ok(!workspace.stderr.includes(fakeAppId), 'workspace failure must also mask raw AppID')
})

test('git execution failure fails closed and never reports PASSED', t => {
  const dir = createFixtureRepo(t)
  const res = invokeHygiene(dir, ['--staged', '--git-bin', 'nonexistent-git-binary-xyz'])
  assert.notEqual(res.status, 0, 'git failure must return non-zero exit code')
  assert.match(res.stderr, /Git 命令执行失败/)
  assert.doesNotMatch(res.stdout, /PASSED/)
})

test('catches JSON quoted envId and never leaks raw secret snippets on broken JSON syntax errors', t => {
  const dir = createFixtureRepo(t)

  // 1. Standard JSON quoted "envId" inside a JSON config file must be blocked.
  const cloudJson = path.join(dir, 'deploy-config.json')
  const fakeEnv = 'prod-swim-env-9988'
  fs.writeFileSync(cloudJson, JSON.stringify({ envId: fakeEnv }, null, 2), 'utf8')
  runGit(dir, ['add', 'deploy-config.json'])
  let res = invokeHygiene(dir, ['--staged'])
  assert.notEqual(res.status, 0, 'JSON quoted "envId" must be rejected')
  assert.match(res.stderr, /envId/)
  assert.ok(!res.stderr.includes(fakeEnv), 'error output must not echo raw envId value')
  runGit(dir, ['reset', 'HEAD', 'deploy-config.json'])
  fs.unlinkSync(cloudJson)

  // 2. Broken JSON containing a fake AppID must fail without echoing the raw AppID in syntax error details.
  const cfgPath = path.join(dir, 'project.config.json')
  const origCfg = fs.readFileSync(cfgPath, 'utf8')
  const fakeAppId = 'wx' + 'deadbeef00112233'
  fs.writeFileSync(cfgPath, `{"appid": "${fakeAppId}", BROKEN`, 'utf8')
  runGit(dir, ['add', 'project.config.json'])
  res = invokeHygiene(dir, ['--staged'])
  assert.notEqual(res.status, 0)
  assert.match(res.stderr, /不是合法 JSON/)
  assert.ok(!res.stderr.includes(fakeAppId), 'broken JSON error must never echo raw AppID snippet')
  fs.writeFileSync(cfgPath, origCfg, 'utf8')
  runGit(dir, ['add', 'project.config.json'])
})

test('supports Chinese filenames across workspace, --staged, and --rev modes via git -z', t => {
  const dir = createFixtureRepo(t)
  const cnFile = path.join(dir, '使用说明.md')
  fs.writeFileSync(cnFile, '# 使用说明\n\n这是一个不含敏感信息的中文文档。\n', 'utf8')
  runGit(dir, ['add', '使用说明.md'])

  for (const args of [[], ['--staged']]) {
    const res = invokeHygiene(dir, args)
    assert.equal(res.status, 0, `Chinese filename should pass in ${args.join(' ') || 'workspace'}: ${res.stderr}`)
  }
  runGit(dir, ['commit', '-m', 'add chinese doc'])
  const revRes = invokeHygiene(dir, ['--rev', 'HEAD'])
  assert.equal(revRes.status, 0, `Chinese filename should pass in --rev HEAD: ${revRes.stderr}`)
})

test('removing .githooks/pre-push fails required-file and hook-permission checks', t => {
  const dir = createFixtureRepo(t)
  runGit(dir, ['rm', '.githooks/pre-push'])
  const res = invokeHygiene(dir, ['--staged'])
  assert.notEqual(res.status, 0, 'removing pre-push hook must fail hygiene check')
  assert.match(res.stderr, /pre-push/)
})

test('rejects staged *.local.json, personal email domains, tampered LICENSE, and tampered audio NOTICE hash', t => {
  const dir = createFixtureRepo(t)

  const localFile = path.join(dir, 'debug.local.json')
  fs.writeFileSync(localFile, '{"debug":true}\n', 'utf8')
  runGit(dir, ['add', '-f', 'debug.local.json'])
  let res = invokeHygiene(dir, ['--staged'])
  assert.notEqual(res.status, 0)
  assert.match(res.stderr, /debug\.local\.json/)
  runGit(dir, ['reset', 'HEAD', 'debug.local.json'])
  fs.unlinkSync(localFile)

  const noteFile = path.join(dir, 'sample-note.txt')
  fs.writeFileSync(noteFile, 'contact: ' + 'developer' + '@' + 'my-private-mail.net\n', 'utf8')
  runGit(dir, ['add', 'sample-note.txt'])
  res = invokeHygiene(dir, ['--staged'])
  assert.notEqual(res.status, 0)
  assert.match(res.stderr, /未授权邮箱域名/)
  runGit(dir, ['reset', 'HEAD', 'sample-note.txt'])
  fs.unlinkSync(noteFile)

  const licensePath = path.join(dir, 'LICENSE')
  const origLicense = fs.readFileSync(licensePath, 'utf8')
  fs.writeFileSync(licensePath, origLicense + '\nExtra unauthorized clause.\n', 'utf8')
  runGit(dir, ['add', 'LICENSE'])
  res = invokeHygiene(dir, ['--staged'])
  assert.notEqual(res.status, 0)
  assert.match(res.stderr, /LICENSE 全文 SHA-256/)
  fs.writeFileSync(licensePath, origLicense, 'utf8')
  runGit(dir, ['add', 'LICENSE'])

  const audioNoticePath = path.join(dir, 'miniprogram/training-assistant/audio/NOTICE.md')
  const origAudioNotice = fs.readFileSync(audioNoticePath, 'utf8')
  fs.writeFileSync(audioNoticePath, origAudioNotice.replace('426de1c16232bd7cb9a305997762947b4cb5eb1ff632b36007bca4ec07f909e1', '0'.repeat(64)), 'utf8')
  runGit(dir, ['add', 'miniprogram/training-assistant/audio/NOTICE.md'])
  res = invokeHygiene(dir, ['--staged'])
  assert.notEqual(res.status, 0)
  assert.match(res.stderr, /audio\/NOTICE\.md/)
})

test('pre-push multi-commit regression: catches sensitive intermediate commit even when tip commit restores touristappid', t => {
  const dir = createFixtureRepo(t)
  const commitA = runGit(dir, ['rev-parse', 'HEAD']).trim()

  const cfgPath = path.join(dir, 'project.config.json')
  const original = fs.readFileSync(cfgPath, 'utf8')
  const fakeAppId = 'wx' + '9988776655443322'

  // Commit B introduces simulated test AppID.
  fs.writeFileSync(cfgPath, original.replace('"touristappid"', `"${fakeAppId}"`), 'utf8')
  runGit(dir, ['add', 'project.config.json'])
  runGit(dir, ['commit', '--no-verify', '-m', 'commit B with simulated appid'])
  const commitB = runGit(dir, ['rev-parse', 'HEAD']).trim()

  // Commit C restores touristappid.
  fs.writeFileSync(cfgPath, original, 'utf8')
  runGit(dir, ['add', 'project.config.json'])
  runGit(dir, ['commit', '--no-verify', '-m', 'commit C restores touristappid'])
  const commitC = runGit(dir, ['rev-parse', 'HEAD']).trim()

  // Checking commit C alone passes, while checking the multi-commit range via --revs fails on commit B.
  assert.equal(invokeHygiene(dir, ['--rev', commitC]).status, 0)
  const multiRes = invokeHygiene(dir, ['--revs', commitC, commitB])
  assert.notEqual(multiRes.status, 0, '--revs must catch bad intermediate commit B')
  assert.ok(!multiRes.stderr.includes(fakeAppId))

  // Also invoke the actual .githooks/pre-push script directly via Git's bundled sh.
  let shBin = 'sh'
  if (process.platform === 'win32') {
    const gitExecPath = runGit(dir, ['--exec-path']).trim()
    const bundledSh = path.resolve(gitExecPath, '../../../bin/sh.exe')
    if (fs.existsSync(bundledSh)) shBin = bundledSh
  }
  const hookRun = spawnSync(shBin, [path.join(dir, '.githooks/pre-push'), 'origin', 'https://example.com/repo.git'], {
    cwd: dir,
    input: `refs/heads/main ${commitC} refs/heads/main ${commitA}\n`,
    encoding: 'utf8',
    windowsHide: true
  })
  assert.notEqual(hookRun.status, 0, 'actual .githooks/pre-push must reject multi-commit push containing bad commit B')
  assert.ok(!hookRun.stderr.includes(fakeAppId))
})
