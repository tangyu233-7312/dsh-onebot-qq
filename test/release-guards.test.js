import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync, spawnSync } from 'node:child_process'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function fixture(t, script) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-release-guard-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.mkdirSync(path.join(root, 'scripts'))
  fs.copyFileSync(path.join(ROOT, 'scripts', script), path.join(root, 'scripts', script))
  if (script === 'check-no-secrets.mjs') {
    fs.copyFileSync(path.join(ROOT, 'scripts', 'instance-files.mjs'), path.join(root, 'scripts', 'instance-files.mjs'))
  }
  return root
}

function run(root, script, args = []) {
  const result = spawnSync(process.execPath, [path.join(root, 'scripts', script), ...args], {
    cwd: os.tmpdir(), encoding: 'utf8',
  })
  if (result.error) throw result.error
  return { status: result.status, output: result.stdout + result.stderr }
}

test('tracked guard covers Python and unusual extensions without printing credentials', (t) => {
  const script = 'check-no-secrets.mjs'
  const root = fixture(t, script)
  execFileSync('git', ['init', '--quiet'], { cwd: root })
  const sentinel = ['local', 'guard', 'sentinel', '1234'].join('-')
  fs.writeFileSync(path.join(root, 'helper.py'), 'password = ' + JSON.stringify(sentinel))
  fs.writeFileSync(path.join(root, 'snapshot.unusual'), 'token = ' + JSON.stringify(sentinel))
  const userPath = ['C:', 'Users', sentinel, 'fixture.json'].join('\\')
  fs.writeFileSync(path.join(root, 'paths.txt'), [userPath, JSON.stringify(userPath), '/home/' + sentinel + '/fixture.json'].join('\n'))
  execFileSync('git', ['add', '--', 'helper.py', 'snapshot.unusual', 'paths.txt'], { cwd: root })
  const result = run(root, script, ['--tracked'])
  assert.equal(result.status, 1)
  assert.match(result.output, /helper\.py/)
  assert.match(result.output, /snapshot\.unusual/)
  assert.equal(result.output.match(/private-path:/g)?.length, 3)
  assert.ok(!result.output.includes(sentinel))
})

test('只允许复式分块中的已知位运算，同行的其他号码和其他文件照常检查', t => {
  const script = 'check-no-secrets.mjs'
  const root = fixture(t, script)
  execFileSync('git', ['init', '--quiet'], { cwd: root })
  const math = 'mask[32]=' + (2 ** 31) + ';'
  const file = path.join(root, 'client.loft.js')
  fs.writeFileSync(file, math)
  execFileSync('git', ['add', '--', 'client.loft.js'], { cwd: root })
  assert.equal(run(root, script, ['--tracked']).status, 0)
  const number = String(2 ** 31 + 97)
  fs.writeFileSync(file, math + 'let other=' + number)
  fs.writeFileSync(path.join(root, 'other.js'), math)
  execFileSync('git', ['add', '--', 'client.loft.js', 'other.js'], { cwd: root })
  const result = run(root, script, ['--tracked'])
  assert.equal(result.status, 1)
  assert.equal(result.output.match(/qq:bare-10-11/g)?.length, 2)
  assert.ok(!result.output.includes(number))
})

test('tracked guard accepts documented placeholders and npm check:secrets script names', (t) => {
  const script = 'check-no-secrets.mjs'
  const root = fixture(t, script)
  execFileSync('git', ['init', '--quiet'], { cwd: root })
  fs.writeFileSync(path.join(root, 'helper.py'), 'password = "YOUR_PRIVATE_PASSWORD"')
  fs.writeFileSync(path.join(root, 'sidecar.example'), JSON.stringify({ biliCookies: 'YOUR_BILI_COOKIE' }))
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ scripts: {
    'check:secrets': 'node scripts/check-no-secrets.mjs',
  } }))
  execFileSync('git', ['add', '--', 'helper.py', 'sidecar.example', 'package.json'], { cwd: root })
  assert.equal(run(root, script, ['--tracked']).status, 0)
})

test('package guard rejects Bilibili credentials and Cookie files without exposing their contents', (t) => {
  const script = 'check-no-secrets.mjs'
  const root = fixture(t, script)
  fs.mkdirSync(path.join(root, 'sidecar'))
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ files: ['sidecar'] }))
  const sentinel = ['cookie', 'guard', 'sentinel', '1234'].join('-')
  for (const key of ['biliCookie', 'biliCookies', 'SESSDATA', 'bili_jct']) {
    fs.writeFileSync(path.join(root, 'sidecar', 'sidecar.config.json'), JSON.stringify({ [key]: sentinel }))
    const result = run(root, script)
    assert.equal(result.status, 1, key)
    assert.match(result.output, /credential:bili-cookie/)
    assert.ok(!result.output.includes(sentinel))
  }
  fs.writeFileSync(path.join(root, 'sidecar', 'sidecar.config.json'), '{}')
  fs.writeFileSync(path.join(root, 'sidecar', 'cookies.console.txt'), sentinel)
  const result = run(root, script)
  assert.equal(result.status, 1)
  assert.match(result.output, /credential:cookie-file/)
  assert.ok(!result.output.includes(sentinel))
})

test('隐私检查在打包和 Git 跟踪范围内拒绝实例记忆，报错不泄露文件名或内容', t => {
  const script = 'check-no-secrets.mjs'
  const root = fixture(t, script)
  const git = (...args) => execFileSync('git', args, { cwd: root })
  git('init', '--quiet')
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ files: ['docs'] }))
  const marker = 'local-fixture-only'
  const samples = {
    'memories.jsonl': '',
    'config-profiles.json.bak-local': '',
    '.revisions/book.json': '',
    '.organize-pending/task.json': '',
    'qq_chat/private_10001.jsonl': marker,
    'renamed.json': JSON.stringify([{ scope: 'private:10001', text: marker, sourceMsgIds: [1] }]),
    'renamed.md': '# 长期记忆导出\n\n共 1 条\n\n' + marker,
  }
  for (const [name, data] of Object.entries(samples)) {
    const file = path.join(root, 'docs', name)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, data)
  }
  git('add', '--', 'docs')
  for (const flags of [[], ['--tracked']]) {
    const result = run(root, script, flags)
    assert.equal(result.status, 1)
    assert.equal(result.output.match(/private:memory-file/g)?.length, 4)
    assert.match(result.output, /private:config-profiles/)
    assert.equal(result.output.match(/private:memory-export/g)?.length, 2)
    assert.doesNotMatch(result.output, /local-fixture-only|private_10001|renamed/)
  }
})

test('doc link check ignores examples and URLs, resolves encoded filenames, fails real missing targets', (t) => {
  const script = 'check-doc-links.mjs'
  const root = fixture(t, script)
  fs.mkdirSync(path.join(root, 'docs'))
  fs.writeFileSync(path.join(root, 'docs', '有 空格.md'), '# 目标\n')
  const source = [
    '[目标](有%20空格.md#锚点)', '[网络](https://example.invalid/missing)',
    '~~~js', '[示例](missing-in-code.md)', '~~~~',
    String.fromCharCode(96) + '[内联](missing-inline.md)' + String.fromCharCode(96),
  ].join('\n')
  const file = path.join(root, 'docs', 'README.md')
  fs.writeFileSync(file, source)
  assert.equal(run(root, script, ['docs']).status, 0)
  fs.appendFileSync(file, '\n[真的坏链](missing.md)\n')
  assert.equal(run(root, script, ['docs']).status, 1)
})

test('doc link check fails when asked to inspect an empty directory', (t) => {
  const script = 'check-doc-links.mjs'
  const root = fixture(t, script)
  fs.mkdirSync(path.join(root, 'empty'))
  assert.equal(run(root, script, ['empty']).status, 1)
})

test('history guard finds removed intermediate secrets and commit messages without exposing values', (t) => {
  const script = 'check-no-secrets.mjs'
  const root = fixture(t, script)
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
  git('init', '--quiet')
  git('config', 'user.name', 'Fixture')
  git('config', 'user.email', 'fixture@example.invalid')
  const commit = (message) => {
    git('add', '-A')
    git('-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', message)
    return git('rev-parse', 'HEAD')
  }
  const file = path.join(root, 'nested', 'helper.py')
  fs.mkdirSync(path.dirname(file))
  fs.writeFileSync(file, 'password = "YOUR_PRIVATE_PASSWORD"')
  const base = commit('baseline')
  const sentinel = ['history', 'guard', 'sentinel', '1234'].join('-')
  fs.writeFileSync(file, 'password = ' + JSON.stringify(sentinel))
  commit('intermediate')
  fs.writeFileSync(file, 'password = "YOUR_PRIVATE_PASSWORD"')
  commit('cleaned')
  const result = run(root, script, ['--range', base + '..HEAD'])
  assert.equal(result.status, 1)
  assert.match(result.output, /helper\.py/)
  assert.ok(!result.output.includes(sentinel))
  const clean = git('rev-parse', 'HEAD')
  assert.equal(run(root, script, ['--range', clean + '..HEAD']).status, 0, 'empty range')
  fs.writeFileSync(file, 'password = "YOUR_NEW_PASSWORD"')
  commit('placeholder')
  assert.equal(run(root, script, ['--range', clean + '..HEAD']).status, 0, 'clean tree')
  const beforeMessage = git('rev-parse', 'HEAD')
  git('-c', 'commit.gpgsign=false', 'commit', '--quiet', '--allow-empty', '-m', 'token = ' + JSON.stringify(sentinel))
  const message = run(root, script, ['--range', beforeMessage + '..HEAD'])
  assert.equal(message.status, 1)
  assert.match(message.output, /提交说明/)
  assert.ok(!message.output.includes(sentinel))
  const beforeCookie = git('rev-parse', 'HEAD')
  fs.mkdirSync(path.join(root, 'sidecar'))
  fs.writeFileSync(path.join(root, 'sidecar', 'cookies.console.txt'), '')
  fs.writeFileSync(path.join(root, 'empty.txt'), '')
  fs.writeFileSync(path.join(root, 'nested', 'config-profiles.json'), '')
  fs.writeFileSync(path.join(root, 'memories.jsonl'), '')
  git('add', '--', 'sidecar/cookies.console.txt', 'empty.txt')
  commit('empty cookie path')
  const paths = run(root, script, ['--range', beforeCookie + '..HEAD'])
  assert.equal(paths.status, 1, 'path bans survive identical-blob deduplication')
  assert.match(paths.output, /private:memory-file/)
  assert.match(paths.output, /private:config-profiles/)
  assert.match(paths.output, /credential:cookie-file/)
  for (const range of ['missing-ref..HEAD', 'HEAD...HEAD', '--all', '']) {
    assert.equal(run(root, script, ['--range', range]).status, 1, 'invalid range must fail')
  }
})
