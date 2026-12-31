import test from 'node:test'
import assert from 'node:assert/strict'
import { ADMIN_QQ, GROUP_ID, MEMBER_QQ, bootKernel, emitRaw, groupAtEvent, privateEvent } from './helpers.mjs'

// 通过控制台 RPC 和宿主实际注册的工具操作，重载时只传回测试实例目录。
async function fixture(t) {
  const config = { pacing: { merge: { enabled: false }, reply: { enabled: false } },
    pluginConfig: { 'private-friend-gate': { enabled: false } } }
  let h = await bootKernel({ config })
  t.after(() => h.dispose())
  let next = 100
  const rpc = (op = 'read', args = {}) => h.kernel.handleAdminRpc('room', { op, ...args })
  async function chat(userId = ADMIN_QQ, group) {
    const messageId = ++next
    const args = { userId, messageId, text: '看看屋里的摆件 ' + messageId }
    const event = group ? { ...groupAtEvent(args), group_id: group } : privateEvent(args)
    const before = h.ctx._prompts.length
    await emitRaw(h.kernel, event)
    assert.equal(h.ctx._prompts.length, before + 1)
    const p = h.ctx._prompts.at(-1)
    const session = { id: p.sessionId }
    const emit = (type, data) => h.ctx.emit('session/event', session, { type, data })
    if (p.mode !== 'steer') emit('turn/start')
    emit('user/message', { source: { rpcId: p.requestId } })
    const call = (op, args = {}, signal) => h.ctx.dispatchTool('mcp__qq__room', { op, ...args },
      { agent: { session }, ...(signal ? { signal } : {}) })
    return { call, end: () => emit('turn/end', { reason: { kind: 'completed' } }) }
  }
  return { rpc, chat, async reopen() {
    await h.dispose()
    h = await bootKernel({ config, dataDir: h.dataDir })
  } }
}

test('默认原画，未安装的素材和已下线的显示方式不可选，活动与动作不可分开保存', async t => {
  const {rpc,reopen}=await fixture(t)
  const {settings,revision}=await rpc()
  assert.equal(settings.resident,'art')
  assert.equal(settings.faceCamera,false)
  assert.equal((await rpc('art')).bluebell,null)
  for(const index of [-1,0,'../other']) assert.equal((await rpc('model',{index})).ok,false)
  for(const to of ['model','unknown','lite']) assert.equal((await rpc('settings',{item:'resident',to,revision})).ok,false)
  assert.equal((await rpc('settings',{item:'faceCamera',to:'true',revision})).ok,false)
  const facing=await rpc('settings',{item:'faceCamera',to:true,revision})
  assert.equal(facing.settings.faceCamera,true)
  let rev=facing.revision
  for(const [to,track] of [['loft','step'],['kitchen','kitchen'],['read','idle'],['paint','paint']]) {
    const next=await rpc('activity',{to,revision:rev})
    assert.equal(next.track,track)
    assert.equal(next.world.mode,to)
    rev=next.revision
  }
  await reopen()
  assert.equal((await rpc()).track,'paint')
  assert.equal((await rpc()).settings.faceCamera,true)
})

test('控制台拖摆改变家具与摆件的位置，重叠、越界和非法角度不改存档，重开后仍可恢复', async t => {
  const { rpc, reopen } = await fixture(t)
  const start = await rpc()
  assert.equal(start.settings.enabled, true)
  assert.deepEqual(await rpc('read',{stamp:start.stamp}),{ok:true,unchanged:true})
  const art = await rpc('art')
  assert.ok(art.ok)
  assert.equal(art.motions, false)
  assert.equal((await rpc('motion',{item:'../manifest'})).ok,false)
  assert.equal((await rpc('motion',{item:'idle'})).ok,false)
  for (const { model } of start.world.objects) {
    if(model==='host') assert.deepEqual(art.art.models.host,[])
    else assert.ok(art.art.models[model]?.length, model)
  }
  const atTable = start.scene.gifts.find(g => g.place === 'table').id
  const point = view => view.world.objects.find(o => o.id === atTable).pos
  const move = { item: 'table', x: .66, z: .39, angle: 90, revision: start.revision }
  for (const invalid of [start.scene.layout.bed, { x: 99 }, { z: NaN }, { angle: 46 }]) {
    assert.equal((await rpc('arrange', { ...move, ...invalid })).ok, false)
  }
  const placed = await rpc('arrange', move)
  assert.ok(placed.ok, placed.error)
  assert.deepEqual((await rpc('read',{stamp:start.stamp})).scene,placed.scene)
  assert.notDeepEqual(point(placed), point(start))
  assert.equal(placed.history.length, 1)
  assert.equal((await rpc('arrange', move)).ok, false)
  await reopen()
  const saved = await rpc()
  assert.deepEqual(saved.scene, placed.scene)
  const recovered = await rpc('restore', { at: saved.history[0].at, revision: saved.revision })
  assert.deepEqual(recovered.scene, start.scene)
  assert.ok(recovered.revision > saved.revision)
  assert.equal((await rpc('restore', { at: -1, revision: recovered.revision })).ok, false)
})

test('控制台同版并发只成功一次，关闭后隐藏布置且拒绝修改，重新启用保留胜出的布置', async t => {
  const { rpc, chat } = await fixture(t)
  const { revision } = await rpc()
  const writes = await Promise.all(['灯塔', '夜航'].map(name => rpc('title', { name, revision })))
  assert.equal(writes.filter(r => r.ok).length, 1)
  const saved = writes.find(r => r.ok)
  const off = await rpc('settings', { item: 'enabled', to: false, revision: saved.revision })
  assert.ok(off.ok)
  for (const field of ['scene', 'world', 'history']) assert.equal((await rpc())[field], undefined)
  assert.equal((await rpc('title', { name: '不应保存', revision: off.revision })).ok, false)
  const owner = await chat()
  assert.equal((await owner.call('look')).ok, false)
  owner.end()
  const back = await rpc('settings', { item: 'enabled', to: true, revision: off.revision })
  assert.deepEqual(back.scene, saved.scene)
})

test('主人私聊工具按需读取后才能写，取消、旧视图和并发都不会覆盖另一笔布置', async t => {
  const { rpc, chat } = await fixture(t)
  const { call } = await chat()
  const gift = { item: 'whale', to: 'desk', name: '蓝海' }
  assert.equal((await call('add', gift)).ok, false)
  const seen = await call('look')
  assert.ok(seen.ok && seen.types.whale && seen.places.desk)
  const initial = await rpc()
  assert.ok((await rpc('title', { name: '新房名', revision: initial.revision })).ok)
  assert.equal((await call('add', gift)).ok, false)
  assert.equal((await call('look')).title, '新房名')
  assert.equal((await call('add', gift, AbortSignal.abort())).ok, false)
  assert.equal((await call('add', { ...gift, note: 'https://example.invalid/gift' })).ok, false)
  const changes = await Promise.all([call('add', gift), call('add', { ...gift, name: '白鲸', to: 'stool' })])
  assert.equal(changes.filter(r => r.ok).length, 1)
  const added = changes.find(r => r.ok)
  assert.ok((await call('move', { item: added.id, to: 'box' })).ok)
  assert.ok((await call('switch', { item: 'light', to: 'off' })).ok)
  assert.ok((await call('activity', { to: 'read' })).ok)
  const continued = await chat()
  assert.ok((await continued.call('look')).ok)
  assert.equal((await continued.call('switch', { item: 'light', to: 'on' })).ok, false, '插话不能刷新单轮布置次数')
  continued.end()
  const saved = await rpc()
  assert.equal(saved.scene.gifts.length, initial.scene.gifts.length + 1)
  assert.equal(saved.scene.gifts.find(g => g.id === added.id).place, 'box')
  assert.equal(saved.world.objects.some(o => o.id === added.id), false)
  assert.equal(saved.scene.light, false)
  assert.equal(saved.world.mode, 'read')
  const visitor = await chat(MEMBER_QQ)
  assert.equal((await visitor.call('look')).ok, false)
  visitor.end()
})

test('群小屋与共建分开开启，群友只动自己的摆件，不能借参数读取私聊或另一个群', async t => {
  const { rpc, chat } = await fixture(t)
  const group = GROUP_ID
  const privateStart = await rpc()
  const privateRoom = await rpc('add', { item: 'globe', name: '仅供私聊', revision: privateStart.revision })
  assert.ok(privateRoom.ok)
  const disabled = await rpc('read', { group })
  assert.equal(disabled.settings.enabled, false)
  assert.equal(disabled.scene, undefined)
  const member = await chat(MEMBER_QQ, group)
  assert.equal((await member.call('look')).ok, false)
  const enabled = await rpc('settings', { group, item: 'enabled', to: true, revision: disabled.revision })
  assert.equal(enabled.settings.members, false)
  assert.equal((await member.call('look')).ok, false)
  const shared = await rpc('settings', { group, item: 'members', to: true, revision: enabled.revision })
  assert.ok(shared.ok)
  const view = await member.call('look', { group: '', target: 'private:' + ADMIN_QQ })
  assert.ok(view.ok)
  assert.doesNotMatch(JSON.stringify(view), /仅供私聊/)
  const gift = await member.call('add', { item: 'bear', to: 'desk', name: '群里的小熊' })
  assert.ok(gift.ok)
  assert.equal((await member.call('move', { item: gift.id, to: 'bed' })).ok, false)
  assert.ok((await member.call('move', { item: gift.id, to: 'stool' })).ok)
  assert.equal((await member.call('switch', { item: 'screen', to: 'off' })).ok, false)
  member.end()
  const peer = await chat(MEMBER_QQ + 1, group)
  assert.ok((await peer.call('look')).ok)
  assert.equal((await peer.call('move', { item: gift.id, to: 'box' })).ok, false)
  peer.end()
  const other = await chat(MEMBER_QQ, group + 1)
  assert.equal((await other.call('look', { group })).ok, false)
  other.end()
  const same = await rpc('read', { group })
  assert.equal(same.scene.gifts.find(g => g.id === gift.id).place, 'stool')
  assert.ok(same.scene.gifts.every(g => !Object.hasOwn(g, 'author')))
  assert.deepEqual((await rpc()).scene, privateRoom.scene)
  const owner = await chat(ADMIN_QQ, group)
  assert.ok((await owner.call('look')).ok)
  assert.ok((await owner.call('move', { item: gift.id, to: 'box' })).ok)
  const mixed = await chat(MEMBER_QQ, group)
  assert.equal((await mixed.call('look')).ok, false, '群友插话后不能借用上一个人的房间权限')
  mixed.end()
})

test('自定义住客试穿不改存档，控制台可保存、重开、还原默认和恢复历史，聊天无换装权限', async t => {
  const { rpc, chat, reopen } = await fixture(t)
  const initial = await rpc()
  const template = await rpc('template')
  assert.ok(template.ok, template.error)
  const avatar = JSON.parse(JSON.stringify(template.avatar))
  assert.equal(avatar.format, 'qq-room/1')
  assert.ok(avatar.parts.length > 0 && avatar.parts.length <= 140)
  avatar.name = '星河旅人'
  avatar.colors.hair = '#5167B0'
  const preview = await rpc('try', { avatar })
  assert.ok(preview.ok, preview.error)
  assert.equal(preview.avatar.name, avatar.name)
  assert.ok(Array.isArray(preview.model) && preview.model.length && preview.model.every(Array.isArray))
  assert.equal(preview.model.length, avatar.parts.length)
  assert.ok(preview.model.some(part => part[7] === 0x5167b0))

  for (const [label, invalidate] of [
    ['格式', a => { a.format = 'qq-room/99' }],
    ['配色', a => { a.colors.hair = '#GG6677' }],
    ['未知脚本字段', a => { a.script = '不应执行' }],
    ['外部资源', a => { a.parts[0].url = 'https://example.invalid/model' }],
    ['零件上限', a => { a.parts = Array(141).fill(a.parts[0]) }],
    ['非有限坐标', a => { a.parts[0].at[0] = Infinity }],
    ['非法关节', a => { a.parts[0].joint = 'unknown' }],
  ]) {
    const invalid = structuredClone(avatar)
    invalidate(invalid)
    for (const op of ['try', 'avatar']) {
      const denied = await rpc(op, { avatar: invalid, revision: initial.revision })
      assert.equal(denied.ok, false, op + ' 应拒绝' + label)
    }
  }

  const owner = await chat()
  assert.ok((await owner.call('look')).ok)
  assert.equal((await owner.call('avatar', { avatar, revision: initial.revision })).ok, false)
  owner.end()
  const untouched = await rpc()
  assert.equal(untouched.revision, initial.revision)
  assert.deepEqual(untouched.scene, initial.scene)
  const saved = await rpc('avatar', { avatar, revision: initial.revision })
  assert.ok(saved.ok, saved.error)
  assert.deepEqual(saved.scene.avatar, preview.avatar)
  await reopen()
  const loaded = await rpc()
  assert.deepEqual(loaded.scene.avatar, saved.scene.avatar)
  assert.deepEqual(loaded.model, preview.model)
  assert.equal((await rpc('avatar', { avatar: null, revision: initial.revision })).ok, false)
  const cleared = await rpc('avatar', { avatar: null, revision: loaded.revision })
  assert.ok(cleared.ok, cleared.error)
  assert.equal(cleared.scene.avatar ?? null, null)
  const restored = await rpc('restore', { revision: cleared.revision, at: cleared.history[0].at })
  assert.deepEqual(restored.scene.avatar, saved.scene.avatar)
})
