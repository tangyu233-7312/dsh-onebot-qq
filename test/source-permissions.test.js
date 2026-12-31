import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import files from '../plugins/file-transfer/index.js'
import reader from '../plugins/file-read/index.js'
import imagegen from '../plugins/imagegen/index.js'
import memory from '../plugins/long-memory/index.js'
import qzone from '../plugins/qzone/index.js'
import { tmpDir, bootKernel, ADMIN_QQ, GROUP_ID } from './helpers.mjs'

const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
const PNG = Buffer.from(PNG_B64, 'base64')
function harness(t, dir, cfg = {}) {
  let turn = null
  const tools = new Map(), commands = new Map(), hooks = new Map(), clean = [], sent = []
  let tmpSeq = 0
  const tmp = { root: path.join(dir, 'tmp'), file(bucket, ext) {
    const folder = path.join(dir, 'tmp', bucket)
    fs.mkdirSync(folder, { recursive: true })
    return path.join(folder, String(++tmpSeq) + ext)
  } }
  const bot = { cfg, shared: {}, selfId: 999999, core: { dataDir: dir, adminQq: 10001, tmp },
    log: { info() {}, warn() {}, error() {}, debug() {} }, currentTurn: () => turn,
    on(stage, fn) { if (!hooks.has(stage)) hooks.set(stage, []); hooks.get(stage).push(fn) },
    onDispose: fn => clean.push(fn), onOutbound() {}, state: { get: () => ({}) },
    registerTool: (n, def) => tools.set(n, def), registerCommand: (n, def) => commands.set(n, def),
    prompt: (key, vars) => JSON.stringify({ key, ...vars }),
    deliver: async (target, text) => { sent.push({ target, text }); return { messageId: sent.length } },
    sendMedia: async (target, body) => { sent.push({ target, body }); return { messageId: sent.length } },
  }
  t.after(() => { for (const fn of clean) fn() })
  return { bot, tools, commands, sent, setTurn: value => { turn = value },
    async run(stage, ev) { for (const fn of hooks.get(stage) || []) await fn(ev) } }
}
function fixtureDir(t) {
  const dir = tmpDir('source-access')
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}
function write(file, bytes) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, bytes); return file }
let fileEventSeq = 400
function quotedFileEvent(chatKey, file) {
  const messageId = ++fileEventSeq
  const isGroup = chatKey.startsWith('group:')
  return { chatKey, isGroup, messageId, replyToId: messageId - 100, mentionedSelf: isGroup,
    rawSegments: [{ type: 'reply', data: { id: String(messageId - 100) } },
      ...(isGroup ? [{ type: 'at', data: { qq: '999999' } }] : [])], sender: { qq: 10002 },
    wake: { kind: 'test' }, hint: [], files: [], _scratch: { replyFiles: [file] } }
}
// 来源拒绝用例也给当前文件有效grant，确保没有因缺少本轮许可而误过来源断言。
function turnWithFileGrant(chatKey, file, extra = {}) {
  const real = fs.realpathSync(file), st = fs.statSync(real)
  return { chatKey, ...extra, fileReadGrants: [{ chatKey, messageId: 700, replyToId: 699,
    files: [{ path: real, bytes: st.size, mtime: st.mtimeMs, ctime: st.ctimeMs }] }] }
}

test('公开收件和read_file需本轮原生引用@许可并按真实会话隔离，主人无豁免', async t => {
  const dir = fixtureDir(t), inbox = path.join(dir, 'qq_uploads')
  const receive = harness(t, dir, { keepDays: 0, uploadDir: inbox })
  files.setup(receive.bot)
  const paths = new Map(), receivedGrants = new Map()
  for (const chatKey of ['group:20001', 'group:20002', 'private:10002']) {
    const name = chatKey.replace(':', '-') + '.txt'
    const input = write(path.join(dir, 'input', name), '仅属于' + chatKey)
    const ev = quotedFileEvent(chatKey, { name, path: input })
    await receive.run('before-turn', ev)
    paths.set(chatKey, path.join(inbox, fs.readdirSync(inbox).find(n => n.endsWith(name))))
    receivedGrants.set(chatKey, ev._scratch.turnExtras.fileReadGrants)
  }
  const read = harness(t, dir, { uploadDir: inbox })
  reader.setup(read.bot)
  for (const [chatKey, own] of paths) {
    read.setTurn({ chatKey, isMaster: false, fileReadGrants: receivedGrants.get(chatKey) })
    assert.match((await read.tools.get('read_file').execute({ path: own })).content, /仅属于/)
    read.setTurn({ chatKey, isMaster: false })
    await assert.rejects(read.tools.get('read_file').execute({ path: own }), /本轮.*读取许可/)
    for (const [other, foreign] of paths) if (other !== chatKey) {
      read.setTurn(turnWithFileGrant(chatKey, foreign, { isMaster: false }))
      await assert.rejects(read.tools.get('read_file').execute({ path: foreign, target: other }), /来源权限/)
    }
  }
  read.setTurn(null)
  await assert.rejects(read.tools.get('read_file').execute({ path: paths.values().next().value }), /来源权限/)
  const zip = Buffer.alloc(22)
  zip.writeUInt32LE(0x06054b50)
  const zipInput = write(path.join(dir, 'input', 'sample.zip'), zip)
  const zipEvent = quotedFileEvent('group:20001', { name: 'sample.zip', path: zipInput })
  await receive.run('before-turn', zipEvent)
  const zipFile = path.join(inbox, fs.readdirSync(inbox).find(n => n.endsWith('sample.zip')))
  read.setTurn({ chatKey: 'group:20001', fileReadGrants: zipEvent._scratch.turnExtras.fileReadGrants })
  assert.equal((await read.tools.get('read_file').execute({ path: zipFile, zip: true })).kind, 'zip')
  read.setTurn(turnWithFileGrant('group:20002', zipFile))
  await assert.rejects(read.tools.get('read_file').execute({ path: zipFile, zip: true }), /来源权限/)
  const legacy = write(path.join(inbox, 'legacy.txt'), '无来源历史文件')
  read.setTurn(turnWithFileGrant('group:20001', legacy))
  await assert.rejects(read.tools.get('read_file').execute({ path: legacy }), /来源权限/)
  write(paths.get('group:20001'), '同路径被替换为另一个内容')
  read.setTurn(turnWithFileGrant('group:20001', paths.get('group:20001')))
  await assert.rejects(read.tools.get('read_file').execute({ path: paths.get('group:20001') }), /来源权限/)
  read.setTurn({ chatKey: 'group:20001', isMaster: true, fileReadGrants: receivedGrants.get('group:20001') })
  await assert.rejects(read.tools.get('read_file').execute({ path: paths.get('group:20001') }), /本轮.*读取许可/, '主人也不能沿用内容替换前的旧grant')
  read.setTurn({ chatKey: 'private:10001', isMaster: true })
  await assert.rejects(read.tools.get('read_file').execute({ path: legacy }), /本轮.*读取许可/)
  await assert.rejects(read.tools.get('read_file').execute({ path: paths.get('private:10002') }), /本轮.*读取许可/)
  read.setTurn(turnWithFileGrant('private:10001', paths.get('private:10002'), { isMaster: true }))
  assert.match((await read.tools.get('read_file').execute({ path: paths.get('private:10002') })).content, /private:10002/, '主人来源特权仍需本轮显式grant')
  await assert.rejects(read.tools.get('read_file').execute({ path: write(path.join(dir, 'outside.txt'), '不可读') }), /只能读收件箱/)
  fs.symlinkSync(path.join(dir, 'input'), path.join(inbox, 'outside-link'), process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(read.tools.get('read_file').execute({ path: path.join(inbox, 'outside-link', 'sample.zip') }), /只能读收件箱/)
})

test('图片枚举和图生图只允许共享参考及本会话真实来源，猜target不能借权，主人跨群仍可用', async t => {
  const dir = fixtureDir(t), refs = path.join(dir, 'refs'), workspace = path.join(dir, 'workspace'), avatars = path.join(dir, 'avatars')
  const shared = write(path.join(refs, 'shared.png'), PNG)
  const own = write(path.join(workspace, 'group-a.png'), PNG)
  const foreign = write(path.join(workspace, 'private-secret.png'), PNG)
  const legacy = write(path.join(workspace, 'legacy.png'), PNG)
  const one = harness(t, dir, { enabled: true, refDir: refs, avatarDir: avatars, optimizePrompt: false, cooldownMs: 0 })
  one.bot.credentials = { gptImage: { apiKey: 'fixture', baseUrl: 'https://image.invalid/v1', model: 'fixture', protocol: 'openai-images' } }
  let requests = 0
  t.mock.method(globalThis, 'fetch', async () => { requests += 1; return new Response(JSON.stringify({ data: [{ b64_json: PNG_B64 }] }), { status: 200 }) })
  imagegen.setup(one.bot)
  await one.run('before-turn', { chatKey: 'group:20001', imagePaths: [own] })
  await one.run('before-turn', { chatKey: 'private:10002', imagePaths: [foreign] })
  one.setTurn({ chatKey: 'group:20001', isMaster: false })
  const list = await one.tools.get('list_images').execute()
  assert.ok(list.items.some(x => x.path === shared))
  assert.ok(list.items.some(x => x.path === own))
  assert.ok(!JSON.stringify(list).includes('private-secret'))
  assert.ok(!JSON.stringify(list).includes('legacy.png'))
  for (const image of [foreign, path.relative(dir, foreign), legacy]) {
    await assert.rejects(one.tools.get('generate_image').execute({ prompt: '测试', image, target: 'private:10002' }), /来源权限|找不到图片/)
  }
  assert.equal(requests, 0, '越权应在第三方请求前拒绝')
  const made = await one.tools.get('generate_image').execute({ prompt: '测试', image: own })
  assert.equal(made.ok, true)
  const reloaded = harness(t, dir, { enabled: true, refDir: refs, avatarDir: avatars })
  imagegen.setup(reloaded.bot)
  reloaded.setTurn({ chatKey: 'group:20001' })
  const afterReload = await reloaded.tools.get('list_images').execute()
  assert.ok(afterReload.items.some(x => x.path === own), '重建插件后仍可使用本会话历史图片')
  assert.ok(!afterReload.items.some(x => x.path === foreign))
  one.setTurn({ chatKey: 'private:10002' })
  await assert.rejects(one.tools.get('generate_image').execute({ prompt: '测试', image: made.file }), /来源权限/)
  one.setTurn({ chatKey: 'private:10001', isMaster: true })
  assert.ok((await one.tools.get('list_images').execute()).items.some(x => x.path === foreign))
  assert.equal((await one.tools.get('generate_image').execute({ prompt: '主人合法跨群', image: foreign })).ok, true)
  one.setTurn(null)
  const noTurn = await one.tools.get('list_images').execute()
  assert.ok(noTurn.items.every(x => x.path === shared))
  await assert.rejects(one.tools.get('generate_image').execute({ prompt: '测试', image: own }), /来源权限/)
})

test('共享参考目录的软链不能把其它会话文件变成公共参考图', async t => {
  const dir = fixtureDir(t), refs = path.join(dir, 'refs')
  const privateDir = path.join(dir, 'workspace')
  write(path.join(privateDir, 'private.png'), PNG)
  fs.mkdirSync(refs, { recursive: true })
  fs.symlinkSync(privateDir, path.join(refs, 'leak'), process.platform === 'win32' ? 'junction' : 'dir')
  const h = harness(t, dir, { enabled: true, refDir: refs })
  imagegen.setup(h.bot)
  h.setTurn({ chatKey: 'group:20001' })
  assert.equal((await h.tools.get('list_images').execute()).count, 0)
  await assert.rejects(h.tools.get('generate_image').execute({ prompt: '测试', image: path.join(refs, 'leak', 'private.png') }), /来源权限/)
})

test('主人/memory只查状态，群内工具只读本群，旧命令不能读取或改写任何范围的条目', async t => {
  const dir = fixtureDir(t), h = harness(t, dir, { enabled: true, autoOrganize: false, groupsMode: 'all', privateAll: true })
  memory.setup(h.bot)
  const store = h.bot.shared.longMemory.store
  const scopes = ['group:20001', 'group:20002', 'private:10001', 'private:10002']
  const rows = scopes.map(scope => store.add({ scope, text: '正文-' + scope, importance: 0.8 }))
  store.recordOrganize({ error: 'private:10002 的合成私聊整理失败 PRIVATE-ERROR-DETAIL' })
  const cmd = h.commands.get('memory')
  const ev = { chatKey: 'group:20001', sender: { qq: 10001, isMaster: true } }
  await cmd.handler(ev, ['list', '50'])
  assert.match(h.sent.at(-1).text, /控制台/)
  assert.doesNotMatch(h.sent.at(-1).text, /正文-/)
  await cmd.handler(ev, ['status'])
  assert.match(h.sent.at(-1).text, /长期记忆：1 条/)
  assert.doesNotMatch(h.sent.at(-1).text, /private:10002|PRIVATE-ERROR-DETAIL/)
  h.setTurn({ chatKey: ev.chatKey, isMaster: true })
  assert.equal((await h.tools.get('memory_status').execute()).lastError, '')
  const read = await h.tools.get('recall_memory').execute({ query: '正文' })
  assert.deepEqual(read.items.map(item => item.text), ['正文-group:20001'])
  for (const sub of ['forget', 'restore']) {
    for (const row of [rows[0], rows[2]]) {
      if (sub === 'restore') store.forget(row.id)
      const before = store.get(row.id).forgottenAt
      await cmd.handler(ev, [sub, row.id])
      assert.match(h.sent.at(-1).text, /控制台/)
      assert.equal(store.get(row.id).forgottenAt, before)
    }
  }
  await cmd.handler(ev, ['organize'])
  assert.match(h.sent.at(-1).text, /主人私聊/)
  await cmd.handler({ ...ev, chatKey: 'private:10001' }, ['list', '50'])
  assert.doesNotMatch(h.sent.at(-1).text, /正文-/)
  await cmd.handler({ ...ev, chatKey: 'private:10001' }, ['status'])
  assert.match(h.sent.at(-1).text, /长期记忆：2 条（已忘 2 条）/)
  assert.deepEqual(h.bot.shared.longMemory.resolvedRows().map(row => row.text).sort(), scopes.map(scope => '正文-' + scope))
  assert.match(h.sent.at(-1).text, /PRIVATE-ERROR-DETAIL/)
  h.setTurn({ chatKey: 'private:10001', isMaster: true })
  assert.match((await h.tools.get('memory_status').execute()).lastError, /PRIVATE-ERROR-DETAIL/)
})

test('send_image和空间配图按真实来源授权，公开工作区只用共享图，主人手动保留白名单内跨群配图', async t => {
  const dir = fixtureDir(t), refs = path.join(dir, 'qq-refs'), workspace = path.join(dir, 'workspace')
  const own = write(path.join(workspace, 'own.png'), PNG), foreign = write(path.join(workspace, 'private.png'), PNG)
  const shared = write(path.join(refs, 'shared.png'), PNG), legacy = write(path.join(workspace, 'legacy.png'), PNG)
  const outside = write(path.join(path.dirname(dir), path.basename(dir) + '-outside.png'), PNG)
  t.after(() => fs.rmSync(outside, { force: true }))
  const h = harness(t, dir, { enabled: true, keepDays: 0, refDir: refs, dailyLimit: 20, maxImages: 1, nudgeHour: 0 })
  const posts = []
  h.bot.onebot = { sendQzoneMsg: async p => { posts.push(p); return { ok: true } } }
  files.setup(h.bot); imagegen.setup(h.bot); qzone.setup(h.bot)
  await h.run('before-turn', { chatKey: 'group:20001', imagePaths: [own] })
  await h.run('before-turn', { chatKey: 'private:10002', imagePaths: [foreign] })
  const send = h.tools.get('send_image'), post = h.tools.get('post_qzone')
  h.setTurn({ chatKey: 'group:20001', isMaster: false })
  assert.equal((await send.execute({ target: 'group:20001', file: own })).ok, true)
  for (const file of [foreign, legacy]) await assert.rejects(send.execute({ target: 'group:20001', file }), /来源权限/)
  await assert.rejects(send.execute({ target: 'private:10002', file: own }), /真实当前会话/)
  assert.equal((await send.execute({ target: 'group:20001', file: shared })).ok, true)
  assert.equal((await post.execute({ content: '本群配图', images: own })).ok, true)
  for (const file of [foreign, legacy]) assert.match((await post.execute({ target: 'private:10002', content: '不能借权', images: file })).reason, /来源权限/)
  h.setTurn(null)
  await assert.rejects(send.execute({ target: 'group:20001', file: shared }), /可信当前会话/)
  assert.match((await post.execute({ content: '无当前轮', images: foreign })).reason, /来源权限/)
  h.setTurn({ chatKey: 'desk:qzone-public-v2' })
  assert.match((await post.execute({ target: 'private:10002', content: '公开素材不能借私聊图', images: foreign })).reason, /来源权限/)
  assert.equal((await post.execute({ content: '共享配图', images: shared })).ok, true)
  fs.symlinkSync(workspace, path.join(refs, 'private-link'), process.platform === 'win32' ? 'junction' : 'dir')
  assert.match((await post.execute({ content: '软链不能变共享', images: path.join(refs, 'private-link', 'private.png') })).reason, /来源权限/)
  h.setTurn({ chatKey: 'private:10001', isMaster: true })
  assert.equal((await send.execute({ target: 'group:20002', file: foreign })).ok, true)
  assert.equal((await post.execute({ content: '主人明确手动配图', images: legacy })).ok, true)
  await assert.rejects(send.execute({ target: 'group:20002', file: outside }), /白名单/)
  assert.match((await post.execute({ content: '主人仍不能越界', images: outside })).reason, /白名单/)
  assert.match((await post.execute({ content: '不能把目录当图', images: workspace })).reason, /普通文件/)
  assert.equal(posts.length, 3, '越权配图不得触达协议端')
})

test('原创库副本专用，主人特权、共享参考目录及软硬链接都不能借普通发图、改图和空间绕开审核', async t => {
  const dir = fixtureDir(t), refs = path.join(dir, 'qq-refs')
  const library = path.join(dir, 'qq-original-stickers')
  const copy = write(path.join(library, 'A12345678.png'), PNG)
  const normal = write(path.join(refs, 'normal.png'), PNG)
  const linked = path.join(refs, 'via-link.png')
  fs.linkSync(copy, linked)
  fs.symlinkSync(library, path.join(refs, 'alias'), process.platform === 'win32' ? 'junction' : 'dir')
  const h = harness(t, dir, { enabled: true, refDir: refs, dailyLimit: 10, maxImages: 1, keepDays: 0 })
  files.setup(h.bot); imagegen.setup(h.bot); qzone.setup(h.bot)
  h.setTurn({ chatKey: 'private:10001', isMaster: true })
  const run = (name, args) => h.tools.get(name).execute(args)
  assert.deepEqual((await run('list_images', { where: 'refs' })).items.map(i => i.path), [normal])
  for (const file of [copy, linked, path.join(refs, 'alias', path.basename(copy))]) {
    await assert.rejects(run('send_image', { target: 'group:20001', file }), /来源权限/)
    await assert.rejects(run('generate_image', { prompt: '测试', image: file }), /来源权限/)
    assert.match((await run('post_qzone', { content: '测试', images: file })).reason, /来源权限/)
  }
  assert.equal(h.sent.length, 0)
})

test('空间全局跳过原因不进入群或公开工作区status与命令回执，主人私聊可管理', async t => {
  const h = harness(t, fixtureDir(t), { enabled: true, nudgeHour: 0 })
  qzone.setup(h.bot)
  const secret = 'YOUR_PRIVATE-SKIP-REASON-私聊合成原因'
  h.setTurn({ chatKey: 'private:10001', isMaster: true })
  await h.tools.get('skip_qzone').execute({ reason: secret })
  for (const turn of [null, { chatKey: 'group:20001', isMaster: true }, { chatKey: 'private:10002' }, { chatKey: 'desk:qzone-public-v2' }]) {
    h.setTurn(turn)
    const status = await h.tools.get('qzone_status').execute({ target: 'private:10001' })
    assert.equal(status.skippedToday, true)
    assert.equal(status.skipReason, '')
    assert.ok(!JSON.stringify(status).includes(secret))
  }
  const cmd = h.commands.get('空间')
  await cmd.handler({ chatKey: 'group:20001', sender: { isMaster: true } })
  assert.doesNotMatch(h.sent.at(-1).text, /PRIVATE-SKIP-REASON/)
  await cmd.handler({ chatKey: 'private:10001', sender: { isMaster: true } })
  assert.match(h.sent.at(-1).text, /PRIVATE-SKIP-REASON/)
  h.setTurn({ chatKey: 'private:10001', isMaster: true })
  assert.equal((await h.tools.get('qzone_status').execute()).skipReason, secret)
})

test('真实内核工具入口：未知或缺失session id不能用target借主人来源权限或状态正文', async t => {
  const h = await bootKernel({ config: { pluginConfig: { qzone: { enabled: true, dailyLimit: 20, nudgeHour: 0 } } } })
  t.after(() => h.dispose())
  const masterKey = `private:${ADMIN_QQ}`, groupKey = `group:${GROUP_ID}`
  const master = { chatKey: masterKey, isMaster: true }, group = { chatKey: groupKey, isMaster: false }
  h.kernel.activeTurns.set(masterKey, master)
  h.kernel.activeTurns.set(groupKey, group)
  h.kernel.turnBySession.set('known-source-master', master)
  h.kernel.turnBySession.set('known-source-group', group)
  const masterExec = { agent: { session: { id: 'known-source-master' } } }
  const groupExec = { agent: { session: { id: 'known-source-group' } } }
  const tool = name => h.ctx._registeredTools.get('mcp__qq__' + name)
  const image = write(path.join(h.dataDir, 'legacy-private.png'), PNG)
  const secret = 'YOUR_SYNTHETIC-MASTER-ONLY-SKIP'
  await tool('skip_qzone').execute({ target: masterKey, reason: secret }, masterExec)
  const posts = []
  h.kernel.onebot.sendQzoneMsg = async args => { posts.push(args); return { ok: true } }
  const before = h.sent.length
  for (const exec of [undefined, { agent: { session: { id: 'unknown-session-id' } } }]) {
    await assert.rejects(tool('send_image').execute({ target: masterKey, file: image }, exec), /可信当前会话|来源权限/)
    const status = await tool('qzone_status').execute({ target: masterKey }, exec)
    assert.equal(status.skipReason, '')
    assert.ok(!JSON.stringify(status).includes(secret))
    assert.match((await tool('post_qzone').execute({ target: masterKey, content: '未知调用不得借权', images: image }, exec)).reason, /来源权限/)
  }
  await assert.rejects(tool('send_image').execute({ target: masterKey, file: image }, groupExec), /来源权限/)
  assert.equal(h.sent.length, before, '借权被拒时不能触发QQ媒体出站')
  assert.equal(posts.length, 0, '借权配图不能触发空间协议')
  assert.equal((await tool('qzone_status').execute({}, masterExec)).skipReason, secret)
  assert.equal((await tool('send_image').execute({ target: groupKey, file: image }, masterExec)).ok, true)
  assert.equal((await tool('post_qzone').execute({ content: '主人明确手动配图仍可用', images: image }, masterExec)).ok, true)
})
