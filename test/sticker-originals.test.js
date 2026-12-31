import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { crc32, deflateSync } from 'node:zlib'
import { createOriginals } from '../plugins/stickers/originals.js'
import { reserveSticker } from '../plugins/stickers/rotation.js'
import { ADMIN_QQ, GROUP_ID, bootKernel, emitRaw, groupAtEvent, privateEvent, tmpDir, waitFor } from './helpers.mjs'

const group = 'group:' + GROUP_ID
const home = 'private:' + ADMIN_QQ
const tags = ['晚安', '困了']
const current = ({ id, revision }) => ({ id, revision })

// 一像素的合成 PNG，附加一段不能流入预览或发送副本的文本。
function sample(color = 0) {
  const uint = n => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b }
  const chunk = (type, data) => {
    const bytes = Buffer.concat([Buffer.from(type), data])
    return Buffer.concat([uint(data.length), bytes, uint(crc32(bytes))])
  }
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', Buffer.from('00000001000000010802000000', 'hex')),
    chunk('tEXt', Buffer.from('prompt\0EXTRA_PRIVATE_DATA')),
    chunk('IDAT', deflateSync(Buffer.from([0, color, 40, 100]))), chunk('IEND', Buffer.alloc(0))])
}

async function fixture(t, stickers = {}) {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ data: [{ b64_json: sample().toString('base64') }] }))
  const h = await bootKernel({ config: {
    pacing: { merge: { enabled: false }, reply: { enabled: false, style: { stickerProbability: 1 } } },
    credentials: { gptImage: { protocol: 'openai-images', baseUrl: 'https://example.invalid/v1', apiKey: 'REPLACE_ME', model: 'test' } },
    pluginConfig: { imagegen: { optimizePrompt: false }, stickers },
  } })
  t.after(() => h.dispose())
  const admin = (op = 'list', payload = {}) => h.kernel.handleAdminRpc('originals', { op, ...payload })
  async function turn(event) {
    await emitRaw(h.kernel, event)
    const req = h.ctx._prompts.at(-1)
    const session = { id: req.sessionId }
    const emit = (type, data) => h.ctx.emit('session/event', session, { type, data })
    emit('turn/start')
    emit('user/message', { source: { rpcId: req.requestId } })
    const invoke = (name, args = {}) => h.ctx.dispatchTool('mcp__qq__' + name, args, { agent: { session } })
    return { invoke, body: req.content[0].text, end: () => emit('turn/end'), send: query => invoke('send_sticker', { query }) }
  }
  return { ...h, admin, turn, dir: path.join(h.dataDir, 'qq-original-stickers') }
}

test('原创库默认关闭；只登记同聊天确认投递的纯文生图，拒绝改图、跨聊、未投递和未确认的结果', async t => {
  const h = await fixture(t)
  const source = await h.turn(privateEvent())
  const draw = args => source.invoke('generate_image', { prompt: '合成雨滴', ...args })
  const first = await draw({ target: home })
  assert.equal(first.ok, true)
  assert.equal(fs.existsSync(h.dir), false)
  assert.equal((await h.admin()).enabled, false)
  assert.equal((await h.kernel.handleAdminRpc('set', { key: 'stickers.originals', value: true })).ok, true)
  assert.equal((await draw({ target: home, image: first.file })).mode, 'edit')
  assert.equal((await draw({ target: group })).target, group)
  assert.equal((await draw({})).ok, true)
  const missing = t.mock.method(h.kernel.onebot, 'sendMedia', async () => null)
  await assert.rejects(draw({ target: home }))
  missing.mock.restore()
  assert.equal(fs.existsSync(h.dir), false)
  assert.equal((await draw({ target: home, background: true })).accepted, true)
  const view = await waitFor(async () => { const value = await h.admin(); return value.items?.length && value })
  assert.equal(view.items.length, 1)
  assert.equal(view.items[0].approved, false)
  assert.doesNotMatch(JSON.stringify(view), /合成雨滴|qq-original-stickers|base64|group:/)
  assert.equal(fs.existsSync(path.join(h.dataDir, 'qq-stickers')), false)
})

test('明确预览批准后只在原聊天提示和发送，点名不越权，随机兜底仍是共享图库，撤销和删除立即生效', async t => {
  const h = await fixture(t, { originals: true, collect: true, privateOfferPercent: 100 })
  const fixed = path.join(h.dataDir, 'qq-stickers')
  fs.mkdirSync(fixed, { recursive: true })
  fs.writeFileSync(path.join(fixed, 'fixed.png'), sample(1))
  const index = path.join(fixed, 'index.json')
  const originalIndex = JSON.stringify({ items: [{ id: 77, file: 'fixed.png', tags: ['开心'], tagged: true }], nextId: 78 })
  fs.writeFileSync(index, originalIndex)
  await h.kernel.shared.captureStickerOriginal({ chatKey: home }, home, sample())
  const row = (await h.admin()).items[0]
  const query = '#' + row.id
  const before = await h.turn(privateEvent({ text: '困了' }))
  assert.doesNotMatch(before.body, /\[表情:/)
  assert.equal((await before.send(query)).ok, false)
  const approve = { ...current(row), tags, weight: 2, confirm: true }
  assert.equal((await h.admin('approve', approve)).ok, false)
  const preview = await h.admin('preview', current(row))
  assert.match(preview.src, /^data:image\/png;base64,/)
  assert.equal(Buffer.from(preview.src.split(',')[1], 'base64').includes('EXTRA_PRIVATE_DATA'), false)
  approve.ticket = preview.ticket
  for (const invalid of [{ confirm: false }, { tags: ['[伪装提示]'] }, { weight: 10 }, { ticket: '错' }]) {
    assert.equal((await h.admin('approve', { ...approve, ...invalid })).ok, false)
  }
  const active = (await h.admin('approve', approve)).items[0]
  assert.equal((await h.admin('approve', approve)).ok, false)
  before.end()
  const other = await h.turn(groupAtEvent({ text: '困了' }))
  assert.doesNotMatch(other.body, /\[表情:/)
  assert.ok(!(await other.invoke('sticker_catalog')).catalog.includes(query))
  assert.equal((await other.send(query)).ok, false)
  assert.equal((await other.invoke('send_message', { target: home, text: '好', sticker: query })).sticker.ok, false)
  other.end()
  const owner = await h.turn(privateEvent({ messageId: 6002, text: '困了' }))
  assert.match(owner.body, /\[表情:/)
  assert.ok((await owner.invoke('sticker_catalog')).catalog.includes(query))
  assert.equal((await owner.send('困了')).pick.id, row.id)
  assert.equal((await owner.send(query)).ok, false)
  assert.equal(fs.readFileSync(index, 'utf8'), originalIndex)
  assert.equal(h.kernel.shared.stickerStats().count, 1)
  owner.end()
  const again = await h.turn(privateEvent({ messageId: 6003 }))
  assert.equal((await again.send('随机')).pick.id, 77)
  again.end()
  const next = await h.turn(privateEvent({ messageId: 6004 }))
  const revoked = (await h.admin('revoke', { ...current(active), confirm: true })).items[0]
  assert.equal((await next.send(query)).ok, false)
  assert.equal((await h.admin('delete', { ...current(active), confirm: true })).ok, false)
  assert.equal((await h.admin('delete', { ...current(revoked), confirm: true })).items.length, 0)
  assert.ok(!fs.existsSync(path.join(h.dir, row.id + '.png')))
  assert.ok(fs.existsSync(path.join(fixed, 'fixed.png')))
})

test('同标签同轮换权重可调，权限、开关、内容校验和容量限制不受权重影响', async t => {
  const dataDir = tmpDir('art')
  const fixed = path.join(dataDir, 'fixed')
  fs.mkdirSync(fixed)
  fs.writeFileSync(path.join(fixed, 'fixed.png'), sample())
  const ordinary = { id: 1, file: 'fixed.png', tags, tagged: true }
  const cfg = { originals: true }
  let allowed = true
  const bot = { core: { dataDir }, allowedInGroup: () => allowed, log: { warn() {} } }
  const lib = createOriginals(bot, cfg, fixed)
  const turn = { chatKey: group }
  const list = () => lib.manage({ op: 'list' })
  const pool = () => [ordinary, ...lib.available(group, turn)]
  await lib.capture(turn, group, Buffer.alloc(123))
  await lib.capture(turn, group, sample().subarray(0, 36))
  await lib.capture(turn, home, sample())
  assert.equal(list().items.length, 0)
  for (let i = 0; i < 2; i++) await lib.capture(turn, group, sample())
  assert.equal(list().items.length, 1)
  const row = list().items[0]
  const adjust = (row, weight) => {
    const { ticket } = lib.manage({ op: 'preview', ...current(row) })
    return lib.manage({ op: 'approve', ...current(row), ticket, confirm: true, tags, weight }).items[0]
  }
  const random = t.mock.method(Math, 'random', () => 0.55)
  const lighter = adjust(row, 0.5)
  assert.equal(reserveSticker({}, fixed, pool(), '晚安').id, 1)
  adjust(lighter, 4)
  const state = {}
  const hit = reserveSticker(state, fixed, pool(), '晚安')
  assert.equal(hit.id, row.id)
  hit.finish(true)
  assert.equal(reserveSticker(state, fixed, pool(), '晚安').id, 1)
  random.mock.restore()
  allowed = false
  assert.deepEqual(pool(), [ordinary])
  assert.throws(() => lib.checkSend(group, turn, hit), /未发送/)
  allowed = true
  cfg.originals = false
  assert.deepEqual(pool(), [ordinary])
  cfg.originals = true
  fs.writeFileSync(hit.path, sample(2))
  assert.throws(() => lib.checkSend(group, turn, hit), /未发送/)
  assert.equal(lib.manage({ op: 'preview', ...current(list().items[0]) }).ok, false)
  for (let i = 1; i <= list().perChat; i++) await lib.capture(turn, group, sample(i))
  assert.equal(list().items.length, list().perChat)
  assert.match(list().notice, /已满/)
  const loaded = createOriginals(bot, cfg, fixed).manage({ op: 'list' })
  assert.deepEqual(loaded.items, list().items)
})
