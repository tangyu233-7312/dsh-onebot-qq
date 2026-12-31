import test from 'node:test'
import assert from 'node:assert/strict'
import { ADMIN_QQ, GROUP_ID, MEMBER_QQ, bootKernel, emitRaw, groupAtEvent, privateEvent } from './helpers.mjs'

async function fixture(t) {
  const h = await bootKernel({ config: {
    pacing: { merge: { enabled: false }, reply: { enabled: false } },
    pluginConfig: { 'private-friend-gate': { enabled: false } },
  } })
  t.after(() => h.dispose())
  let seq = 8100
  const room = (group = '') => {
    const rpc = (op, args) => h.kernel.handleAdminRpc('room', { group, op, ...args })
    const read = () => rpc('read')
    async function write(op, args = {}) {
      const { revision } = await read()
      const result = await rpc(op, { ...args, revision })
      assert.equal(result.ok, true, op + '：' + result.error)
      return result
    }
    async function reject(op, args) {
      const { revision } = await read()
      assert.equal((await rpc(op, { ...args, revision })).ok, false, op + ' 不应成功')
      assert.equal((await read()).revision, revision)
    }
    return { read, write, reject, rpc }
  }
  async function chat(userId, group) {
    const args = { userId, messageId: ++seq, text: '带猫出去转转 ' + seq }
    const event = group ? { ...groupAtEvent(args), group_id: group } : privateEvent(args)
    const n = h.ctx._prompts.length
    await emitRaw(h.kernel, event)
    assert.equal(h.ctx._prompts.length, n + 1)
    const request = h.ctx._prompts.at(-1)
    const session = { id: request.sessionId }
    const emit = (type, data) => h.ctx.emit('session/event', session, { type, data })
    emit('turn/start')
    emit('user/message', { source: { rpcId: request.requestId } })
    const call = (op, args) => h.ctx.dispatchTool('mcp__qq__room', { op, ...args }, { agent: { session } })
    return { call, end: () => emit('turn/end', { reason: { kind: 'completed' } }) }
  }
  return { room, chat, sent: h.sent }
}

test('去公园、咖啡店再回家，家具和纪念品位置保留，在外不能操作家里的猫和菜地', async t => {
  const { room } = await fixture(t)
  const home = room()
  const { art } = await home.rpc('art')
  await home.write('arrange', { item: 'table', x: .66, z: .39, angle: 90 })
  const before = await home.write('add', { item: 'bear', name: '门口小熊', to: 'desk' })
  for (const to of ['nowhere', ['park']]) await home.reject('visit', { to })
  for (const to of ['park', 'cafe']) {
    const visit = await home.write('visit', { to })
    assert.equal(visit.scene.location, to)
    assert.ok(visit.world.objects.some(o => o.model === to))
    assert.ok(art.models[to]?.length, '出门后要有可展示、可拍照的场景')
    assert.ok(!visit.world.objects.some(o => o.model === 'table'))
    assert.equal((await home.read()).scene.location, to)
    await home.reject('activity', { to: 'garden' })
    await home.reject('cat', { item: 'pet' })
    await home.reject('sow', { item: '1', to: 'tomato' })
  }
  const back = await home.write('visit', { to: 'home' })
  assert.equal(back.scene.location, 'home')
  assert.deepEqual(back.scene.layout, before.scene.layout)
  assert.deepEqual(back.scene.gifts, before.scene.gifts)
  assert.deepEqual(back.scene.cat, before.scene.cat)
  assert.deepEqual(back.scene.plots, before.scene.plots)
  for (const to of ['kitchen', 'garden', 'swim']) {
    const active = await home.write('activity', { to })
    assert.equal(active.world.mode, to)
    assert.ok(active.world.objects.find(o => o.model === 'host').pos.every(Number.isFinite))
  }
})

test('原画的笔记本、小憩随沙发移动，画画避开家具，模板保留三维书桌和床', async t => {
  const home=(await fixture(t)).room()
  const host=r=>r.world.objects.find(o=>o.id==='host').pos
  const act=to=>home.write('activity',{to})
  for (const to of ['desk','rest','read']) {
    const r=await act(to)
    const [x,y,z]=host(r), {sofa}=r.scene.layout
    const gift=r.world.objects.find(o=>o.id==='a').pos
    assert.ok(Math.abs(x-sofa.x)<.8 && Math.abs(z-sofa.z)<.5 && y>.5)
    assert.ok(Math.hypot(x-gift[0],z-gift[2])>.75)
  }
  const seated=await act('desk')
  const moved=await home.write('arrange',{item:'sofa',x:.25,z:1.75,angle:180})
  const [x,y,z]=host(moved)
  assert.ok(Math.abs(x-host(seated)[0]-(.25-seated.scene.layout.sofa.x))<.001)
  assert.equal(y,host(seated)[1])
  assert.ok(Math.abs(z-host(seated)[2]-(1.75-seated.scene.layout.sofa.z))<.001)

  const paint=await act('paint')
  const [px,,pz]=host(paint)
  assert.ok(pz>2 && px>1)
  const occupied=await home.write('arrange',{item:'stool',x:2.82,z:2.45,angle:0})
  assert.ok(Math.hypot(host(occupied)[0]-px,host(occupied)[2]-pz)>.8)
  const preview=new Map()
  for(const to of ['rest','read','desk','paint','swim']) {
    const r=await act(to)
    preview.set(to,r.world.portrait.templatePos)
  }
  const {avatar}=await home.rpc('template')
  await home.write('avatar',{avatar})
  for(const [to,item] of [['desk','desk'],['paint','desk'],['rest','bed'],['read','sofa'],['swim',null]]) {
    const r=await act(to)
    assert.equal(r.world.portrait,null)
    assert.deepEqual(host(r),preview.get(to))
    if(!item)continue
    const [ax,,az]=host(r), p=r.scene.layout[item]
    assert.ok(Math.hypot(ax-p.x,az-p.z)<.7)
  }
})

test('六块地按各自播种时间成熟，提前、重复和并发收获都不会多计', async t => {
  const { room } = await fixture(t)
  const home = room()
  const start = Date.now()
  let now = start
  t.mock.method(Date, 'now', () => now)
  const crops = ['carrot', 'tomato', 'bloom', 'carrot', 'tomato', 'bloom']
  for (const item of ['0', '7', ['1']]) await home.reject('sow', { item, to: 'carrot' })
  for (const to of ['unknown', ['tomato']]) await home.reject('sow', { item: '3', to })
  for (const [index, to] of crops.entries()) {
    if (index === 3) now += 60000
    await home.write('sow', { item: String(index + 1), to })
  }
  await home.reject('sow', { item: '1', to: 'tomato' })
  const planted = await home.read()
  assert.deepEqual(planted.scene.plots.map(p => p.kind), crops)
  assert.equal(planted.world.objects.filter(o => o.model === 'sprout').length, 6)
  assert.deepEqual(planted.sprouts.map(p => p.minutes), [24, 44, 89, 25, 45, 90])
  await home.write('visit', { to: 'park' })
  now = start + 25 * 60000 - 1
  await home.write('visit', { to: 'home' })
  await home.reject('harvest', { item: '1' })
  now++
  const ripe = await home.read()
  assert.equal(ripe.sprouts[0].stage, 2)
  assert.equal(ripe.world.objects.filter(o => o.model === 'carrot').length, 1)
  assert.equal(ripe.sprouts[3].minutes, 1)
  const both = await Promise.all([1, 2].map(() => home.rpc('harvest', { item: '1', revision: ripe.revision })))
  assert.equal(both.filter(r => r.ok).length, 1)
  await home.reject('harvest', { item: '1' })
  const picked = await home.read()
  assert.equal(picked.scene.harvest, 1)
  assert.ok(picked.world.objects.some(o => o.model === 'basket'))
  assert.equal(picked.scene.plots[0], null)
  assert.equal(picked.sprouts[0], null)
  now = start + 45 * 60000
  await home.write('harvest', { item: '2' })
  await home.reject('harvest', { item: '3' })
  now = start + 91 * 60000
  for (const item of ['3', '4', '5', '6']) await home.write('harvest', { item })
  const done = await home.read()
  assert.equal(done.scene.harvest, 6)
  assert.deepEqual(done.scene.plots, Array(6).fill(null))
})

test('可以给小猫改名和摸猫，拒绝危险名字，隐藏期间不累计互动', async t => {
  const { room } = await fixture(t)
  const home = room()
  const before = await home.read()
  const renamed = await home.write('cat', { item: 'name', name: '云朵' })
  assert.equal(renamed.scene.cat.name, '云朵')
  await home.reject('cat', { item: 'name', name: '<script>' })
  await home.reject('cat', { item: 'name', name: '猫'.repeat(13) })
  await home.write('cat', { item: 'pet' })
  const hidden = await home.write('cat', { item: 'visible', to: false })
  assert.ok(!hidden.world.objects.some(o => o.model === 'cat'))
  await home.reject('cat', { item: 'pet' })
  await home.write('cat', { item: 'visible', to: true })
  const after = await home.read()
  assert.ok(after.world.objects.some(o => o.model === 'cat'))
  assert.equal(after.scene.cat.name, '云朵')
  assert.equal(after.scene.cat.pets, before.scene.cat.pets + 1)
})

test('同一主人在 QQ 私聊和群里分别出门、照顾小猫和播种，群友共建不获得管理权限', async t => {
  const { room, chat } = await fixture(t)
  const home = room(), group = room(GROUP_ID), other = room(GROUP_ID + 1)
  for (const r of [group, other]) await r.write('settings', { item: 'enabled', to: true })
  const shared = await group.write('settings', { item: 'members', to: true })
  const untouched = await other.read()
  const { avatar } = await home.rpc('template')
  await home.write('avatar', { avatar: { ...avatar, name: '仅供私人小屋的住客' } })
  await home.write('cat', { item: 'name', name: '家里小猫' })
  const privateChat = await chat(ADMIN_QQ)
  const privateView = await privateChat.call('look')
  assert.equal(privateView.cat, '家里小猫')
  assert.ok(privateView.venues.cafe && privateView.seeds.tomato)
  assert.equal((await privateChat.call('cat', { item: 'name', name: '不应改名' })).ok, false)
  assert.ok((await privateChat.call('visit', { to: 'cafe', group: GROUP_ID, target: 'group:' + GROUP_ID })).ok)
  privateChat.end()
  assert.equal((await home.read()).scene.location, 'cafe')
  assert.deepEqual((await group.read()).scene, shared.scene)
  const owner = await chat(ADMIN_QQ, GROUP_ID)
  const view = await owner.call('look', { group: '', target: 'private:' + ADMIN_QQ })
  assert.ok(view.ok)
  assert.equal(view.location, 'home')
  assert.doesNotMatch(JSON.stringify(view), /家里小猫|仅供私人小屋的住客/)
  assert.ok((await owner.call('cat', { item: 'pet' })).ok)
  assert.ok((await owner.call('sow', { item: '6', to: 'tomato' })).ok)
  owner.end()
  const before = await group.read()
  assert.equal(before.scene.cat.pets, shared.scene.cat.pets + 1)
  assert.equal(before.scene.plots[5].kind, 'tomato')
  const member = await chat(MEMBER_QQ, GROUP_ID)
  assert.ok((await member.call('look')).ok)
  for (const [op, args] of [['visit', { to: 'park' }], ['cat', { item: 'pet' }], ['sow', { item: '1', to: 'carrot' }]]) {
    assert.equal((await member.call(op, args)).ok, false, op)
  }
  member.end()
  assert.deepEqual((await group.read()).scene, before.scene)
  assert.deepEqual((await other.read()).scene, untouched.scene)
  const privateRoom = await home.read()
  assert.equal(privateRoom.scene.plots[5], null)
  assert.equal(privateRoom.scene.avatar.name, '仅供私人小屋的住客')
})

test('控制台拍照只返回当前版本的 PNG，不夹带布置和留言，也不投递 QQ', async t => {
  const { room, sent } = await fixture(t)
  const home = room()
  await home.write('add', { item: 'letter', name: '旅途纪念', note: '存档里的文字不附在照片上' })
  const state = await home.write('visit', { to: 'cafe' })
  const stale = await home.rpc('postcard', { revision: state.revision - 1 })
  assert.equal(stale.ok, false)
  assert.equal(stale.image, undefined)
  const result = await home.rpc('postcard', { revision: state.revision })
  assert.equal(result.ok, true, result.error)
  assert.deepEqual(Object.keys(result).sort(), ['image', 'ok'])
  assert.match(result.image, /^data:image\/png;base64,iVBOR/)
  const bytes = Buffer.from(result.image.split(',')[1], 'base64')
  assert.equal(bytes.includes(Buffer.from('存档里的文字')), false)
  assert.equal((await home.read()).revision, state.revision)
  assert.equal(sent.length, 0)
})
