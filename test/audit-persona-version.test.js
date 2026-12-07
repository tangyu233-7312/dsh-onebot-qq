/**
 * test/audit-persona-version.test.js — 人设版本化（plugins/persona-version）
 *
 * 用户定的规矩（2026-10-30）：人设独立放一个文件夹，每版一个文件，文件名带日期，
 * 同一天改多次加编号；**绝不原地改**，只另存新版本再切指针。
 *
 * 为什么「不能原地改」是硬要求：DSH 的 agent-instructions 按**路径 + digest** 缓存，
 * 原地改名不变路径 → 可能不重新注入 → 用户看到「改了没生效」。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

import plugin, { parseVersionName, nextVersionName } from '../plugins/persona-version/index.js'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }

function mk() { return fs.mkdtempSync(path.join(os.tmpdir(), 'pv-')) }

function setup(opts = {}) {
  const dir = mk()
  const personas = path.join(dir, 'personas')
  fs.mkdirSync(personas, { recursive: true })
  fs.writeFileSync(path.join(personas, '蓝色大肥鱼20261030.md'), '# 人设\n\n自称本鱼。\n', 'utf8')
  // 老人设（没日期）：label 传了非版本名时也要有那个文件，才能测「自动升级」
  if (opts.label && !/\d{8}/.test(opts.label)) {
    fs.writeFileSync(path.join(personas, opts.label + '.md'), '# 老人设\n\n也没有日期。\n', 'utf8')
  }
  if (opts.twoVersions) fs.writeFileSync(path.join(personas, '蓝色大肥鱼20261030-2.md'), '# 人设 v2\n', 'utf8')
  const tools = {}
  const shared = {}
  const logged = []
  const switched = []
  const cfg = { enabled: true, allowInGroup: false, changelog: true, maxChars: 20000, ...(opts.cfg || {}) }
  const bot = {
    cfg,
    log: quiet,
    core: {
      dataDir: dir,
      paths: { personaDir: personas, workspaceDir: path.join(dir, 'workspace') },
      switchPersona: (name) => { switched.push(name); return opts.switchResult || { ok: true, name } },
    },
    personaLabel: opts.label || '蓝色大肥鱼20261030',
    selfLog: { append: (e) => logged.push(e) },
    currentTurn: () => opts.turn || null,
    registerTool(name, def) { tools[name] = def },
    shared,
  }
  plugin.setup(bot)
  const restore = () => fs.rmSync(dir, { recursive: true, force: true })
  return { dir, personas, tools, shared, logged, switched, cfg, bot, restore }
}

test('parseVersionName / nextVersionName：日期 + 序号，同日自动 -2', () => {
  assert.deepEqual(parseVersionName('蓝色大肥鱼20261030'), { role: '蓝色大肥鱼', date: '20261030', seq: 1 })
  assert.deepEqual(parseVersionName('蓝色大肥鱼20261030-3'), { role: '蓝色大肥鱼', date: '20261030', seq: 3 })
  assert.equal(parseVersionName('没有日期的名字'), null)
  const dir = mk()
  try {
    assert.equal(nextVersionName(dir, '角色', '20261030'), '角色20261030')
    fs.writeFileSync(path.join(dir, '角色20261030.md'), 'x')
    assert.equal(nextVersionName(dir, '角色', '20261030'), '角色20261030-2')
    fs.writeFileSync(path.join(dir, '角色20261030-2.md'), 'x')
    assert.equal(nextVersionName(dir, '角色', '20261030'), '角色20261030-3')
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('revise：另存一个新版本文件，不碰旧版', async () => {
  const s = setup()
  try {
    const before = fs.readFileSync(path.join(s.personas, '蓝色大肥鱼20261030.md'), 'utf8')
    const r = await s.tools.persona_revise.execute({ change: '把自嘲改成偶尔' })
    assert.equal(r.ok, true)
    assert.equal(r.from, '蓝色大肥鱼20261030')
    // ⚠️ 新版本按**当天日期**命名（不是简单 +1）。所以断言不能写死 "-2"：
    //    夹具里是 20261030，如果测试跑在 10-31 之后，新名字是 蓝色大肥鱼2026xxxx，
    //    不带 -2 后缀 —— 2026-10-31 零点一过这条就假红了。
    //    要守的不变量是：① 新名字带一个日期后缀 ② 跟旧版不同 ③ 旧文件没被动过。
    assert.notEqual(r.newVersion, r.from, '新版本必须换个名字，不能覆盖旧版')
    assert.match(r.newVersion, /^蓝色大肥鱼\d{8}(-\d+)?$/, '新版本名 = 人设名 + 日期(+序号)：' + r.newVersion)
    const after = fs.readFileSync(path.join(s.personas, '蓝色大肥鱼20261030.md'), 'utf8')
    assert.equal(after, before, '旧版必须一个字都没变')
    const newFile = fs.readFileSync(path.join(s.personas, r.newVersion + '.md'), 'utf8')
    assert.equal(newFile, before, '新建版本只复制正文，不混入维护指令')
    const history = JSON.parse(fs.readFileSync(path.join(s.personas, '.history', r.newVersion + '.jsonl'), 'utf8').trim())
    assert.equal(history.change, '把自嘲改成偶尔')
    assert.equal(history.from, r.from)
    assert.match(newFile, /自称本鱼/, '新版本要先继承当前内容')
    assert.equal(s.logged.length, 1, '改人设要留痕（流水账）')
    assert.equal(s.logged[0].kind, 'persona')
  } finally { s.restore() }
})

test('revise：群里默认不许改（必须私聊）', async () => {
  const s = setup({ turn: { isGroup: true } })
  try {
    const r = await s.tools.persona_revise.execute({ change: 'x' })
    assert.equal(r.ok, false)
    assert.match(r.reason, /群里不允许/)
  } finally { s.restore() }
})

test('revise：老人设（没日期）会自动升级成版本化，老文件不动', async () => {
  const s = setup({ label: '蓝色大肥鱼' })
  try {
    const before = fs.readFileSync(path.join(s.personas, '蓝色大肥鱼.md'), 'utf8')
    const r = await s.tools.persona_revise.execute({ change: '加点幽默' })
    assert.equal(r.ok, true)
    assert.equal(r.upgraded, true, '要告诉调用方这是升级出来的第一版')
    assert.match(r.newVersion, /^蓝色大肥鱼\d{8}(-\d+)?$/, '角色名沿用，日期取今天（今天已有版本就 -2）')
    assert.match(r.note, /升级/)
    const after = fs.readFileSync(path.join(s.personas, '蓝色大肥鱼.md'), 'utf8')
    assert.equal(after, before, '老人设文件一个字都不能动')
    assert.ok(fs.existsSync(path.join(s.personas, r.newVersion + '.md')), '新版要真的建出来')
  } finally { s.restore() }
})

for (const changelog of [true, false]) test('write：原样保存正文，维护记录独立保存；日志开关=' + changelog, async () => {
  const s = setup({ cfg: { changelog } })
  try {
    const r1 = await s.tools.persona_revise.execute({ change: 'x' })
    const r2 = await s.tools.persona_write.execute({ version: r1.newVersion, content: '# 新人设\n\n不叫本鱼了。\n' })
    assert.equal(r2.ok, true)
    const text = fs.readFileSync(path.join(s.personas, r1.newVersion + '.md'), 'utf8')
    assert.equal(text, '# 新人设\n\n不叫本鱼了。\n')
    assert.equal(r2.chars, text.length)
    const history = path.join(s.personas, '.history', r1.newVersion + '.jsonl')
    if (changelog) {
      const records = fs.readFileSync(history, 'utf8').trim().split('\n').map(line => JSON.parse(line))
      assert.deepEqual(records.map(row => row.action), ['revise', 'write'])
      assert.equal(records[1].chars, text.length)
    } else assert.equal(fs.existsSync(history), false)
  } finally { s.restore() }
})

test('write：不存在的版本拒绝写；超长拒绝', async () => {
  const s = setup({ cfg: { maxChars: 1000 } })
  try {
    const a = await s.tools.persona_write.execute({ version: '蓝色大肥鱼20261030-9', content: 'x' })
    assert.equal(a.ok, false)
    const b = await s.tools.persona_write.execute({ version: '蓝色大肥鱼20261030', content: 'x'.repeat(2000) })
    assert.equal(b.ok, false)
    assert.match(b.reason, /太长/)
  } finally { s.restore() }
})

test('write：群内禁写与路径边界同样适用于完整正文入口', async t => {
  for (const turn of [{ isGroup: true }, { isGroup: false }]) {
    const s = setup({ turn })
    try {
      const existing = path.join(s.personas, '蓝色大肥鱼20261030.md')
      const before = fs.readFileSync(existing, 'utf8')
      if (turn.isGroup) {
        const denied = await s.tools.persona_write.execute({ version: '蓝色大肥鱼20261030', content: '不能落盘' })
        assert.equal(denied.ok, false)
        assert.match(denied.reason, /群里不允许/)
        assert.equal(fs.readFileSync(existing, 'utf8'), before)
      }
      const outside = path.join(s.dir, 'outside20261030.md')
      fs.writeFileSync(outside, '外部原文')
      const escaped = await s.tools.persona_write.execute({ version: '../outside20261030', content: '不能落盘' })
      assert.equal(escaped.ok, false)
      assert.equal(fs.readFileSync(outside, 'utf8'), '外部原文')
    } finally { s.restore() }
  }
})

test('read_persona：同轮正文、句池和唤醒词各可读一次，仅同类重复去重', async () => {
  const s = setup({ turn: { isGroup: false } })
  try {
    fs.writeFileSync(path.join(s.personas, '蓝色大肥鱼20261030.wake.txt'), '鱼鱼')
    fs.writeFileSync(path.join(s.personas, '蓝色大肥鱼20261030.lines.txt'), '在')
    for (const which of ['wake', 'md', 'lines']) {
      const r = await s.tools.read_persona.execute({ which })
      assert.equal(r.ok, true)
      assert.equal(r.which, which)
      assert.ok(r.text)
      const duplicate = await s.tools.read_persona.execute({ which })
      assert.equal(duplicate.alreadyRead, true)
    }
  } finally { s.restore() }
})

test('read_persona 读取成功后清除该 DSH 会话的人设重读提醒', async () => {
  const s = setup({ turn: { isGroup: false, sessionId: 'qq-session' } })
  try {
    const reads = []
    s.shared.selfContinuity = { markPersonaRead: (...args) => reads.push(args) }
    const result = await s.tools.read_persona.execute({ which: 'md' })
    assert.equal(result.ok, true)
    assert.equal(reads.length, 1)
    assert.equal(reads[0][0], 'qq-session')
    assert.equal(reads[0].length, 2)
    assert.equal(reads[0][1], '蓝色大肥鱼20261030')
  } finally { s.restore() }
})

test('read_persona 截断正文仍算读取成功并解除门禁', async () => {
  const turn = { isGroup: false, sessionId: 'qq-session' }
  const s = setup({ turn })
  try {
    let marks = 0
    let required = true
    s.shared.selfContinuity = { personaReadRequired: () => required, markPersonaRead: () => { marks += 1; required = false; return true } }
    const file = path.join(s.personas, '蓝色大肥鱼20261030.md')
    fs.writeFileSync(file, '人设'.repeat(70000), 'utf8')
    const clipped = await s.tools.read_persona.execute({ which: 'md' })
    assert.equal(clipped.ok, true)
    assert.equal(clipped.clipped, true)
    assert.equal(turn.personaReadKinds?.has('md'), true)
    assert.match(clipped.hint, /本次读取成功/)
    assert.equal(marks, 1)
    assert.equal(required, false)
    const full = await s.tools.read_persona.execute({ which: 'md' })
    assert.equal(full.ok, true)
    assert.equal(full.alreadyRead, true)
    assert.equal(turn.personaReadKinds.has('md'), true)
  } finally { s.restore() }
})

test('switch：默认切最新版，并回报「现在生效的是哪一版」', async () => {
  const s = setup({ twoVersions: true })
  try {
    const r = await s.tools.persona_switch.execute({})
    assert.equal(r.ok, true)
    assert.equal(r.switchedTo, '蓝色大肥鱼20261030-2')
    assert.equal(s.switched[0], '蓝色大肥鱼20261030-2')
  } finally { s.restore() }
})

test('switch：配套源文件缺失时返回用户可见警告', async () => {
  const s = setup({ switchResult: { ok: true, missing: ['lines.txt', 'wake.txt'] } })
  try {
    const r = await s.tools.persona_switch.execute({})
    assert.deepEqual(r.missing, ['lines.txt', 'wake.txt'])
    assert.match(r.missingWarning, /工作区对应文件/)
    assert.match(r.missingWarning, /已有旧文件可能保留/)
  } finally { s.restore() }
})

test('history：标出哪一版生效', async () => {
  const s = setup({ twoVersions: true })
  try {
    const r = await s.tools.persona_history.execute({})
    assert.equal(r.ok, true)
    assert.equal(r.versions.length, 2)
    assert.equal(r.versions.find((v) => v.active).version, '蓝色大肥鱼20261030')
  } finally { s.restore() }
})

test('控制台状态：能看出「有更新的一版但没生效」', async () => {
  const s = setup({ twoVersions: true })
  try {
    const st = s.shared.personaVersionStatus()
    assert.equal(st.active, '蓝色大肥鱼20261030')
    assert.equal(st.latest, '蓝色大肥鱼20261030-2')
    assert.equal(st.stale, true)
  } finally { s.restore() }
})
