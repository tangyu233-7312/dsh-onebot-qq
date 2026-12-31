/**
 * 小屋状态和物品都属于实例，与配置方案、人设正文、长期记忆分开。
 * 每次写入只变更一个房间，顺序写入 + 版本检查，保留有限历史。
 */
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { atomicWriteFile, readJsonFile } from '../../platform/atomic.js'
import { sanitizeSensitive } from '../format.js'
import { catalogue, composition, furniture, initialLayout, keepsakes, modes, motionFor, places, position } from './layout.js'
import { materials } from './art.js'
import { template, avatarModel } from './avatar.js'
import { hasMotions, modelInfo, modelPart, motion, still } from './assets.js'
import { gardens, lifeEdit, sprouts, venues } from './life.js'

const requireValue = (ok, why) => { if (!ok) throw new Error(why) }
function label(value, max) {
  const s = String(value ?? '').trim()
  requireValue(s && [...s].length <= max && !/[\p{Cc}\p{Cf}<>{}\[\]@]/u.test(s)
    && !/(?:https?:|www\.|:\/\/)/i.test(s) && !sanitizeSensitive(s).hits.length, '请使用不含链接、标记和隐私的简短文字（最多 ' + max + ' 字）')
  return s
}
const pick = (dict, key) => {
  requireValue(typeof key === 'string' && Object.hasOwn(dict, key), '请从房间当前的可用选项中选择')
  return key
}
const own = (state, item) => {
  const target = state.gifts.find(g => g.id === item)
  requireValue(target, '这件物品已不在房间里')
  return target
}
function placeIn(state, gift, place, canSwap) {
  pick(places, place)
  const previous = state.gifts.find(g => g.id !== gift.id && g.place === place && place !== 'box')
  if (previous) {
    requireValue(canSwap, '这个位置已放置物品，请挑空位或先收入储物箱')
    previous.place = 'box'
    previous.last = place
  }
  if (gift.place && gift.place !== place) gift.last = gift.place
  gift.place = place
}
function edit(state, action, { author, manager, consoleUser, group }) {
  const { op, item, to, name, note, color } = action
  if (op === 'add') {
    requireValue(state.gifts.length < 36, '小屋已满，可在控制台整理储物箱')
    const kind = pick(keepsakes, item)
    const gift = { id: randomUUID().slice(0, 12), kind, color: pick(catalogue.colors, color || 'lake'),
      name: name ? label(name, 18) : keepsakes[kind], note: note ? label(note, 60) : '',
      from: consoleUser ? '布置时添加' : group ? '群友共建' : '私聊纪念', at: Date.now(), author }
    placeIn(state, gift, to || 'box', consoleUser)
    state.gifts.push(gift)
    return '添置了' + gift.name + ' · ' + places[gift.place][0]
  }
  if (op === 'move') {
    const gift = own(state, item)
    requireValue(manager || gift.author === author, '群友只可移动自己添加的物品')
    placeIn(state, gift, to, consoleUser)
    return gift.name + ' → ' + places[to][0]
  }
  requireValue(manager, '共建可添加物品和移动自己的物品，其他操作需主人管理')
  if (['visit','cat','sow','harvest'].includes(op)) {
    if (op==='cat' && item!=='pet') requireValue(consoleUser,'请在控制台设置小猫')
    return lifeEdit(state,action,label)
  }
  if (op === 'switch') {
    requireValue(['light','screen'].includes(item) && ['on','off'].includes(to), '只支持开关灯和屏幕')
    state[item] = to === 'on'
    return (state[item] ? '打开' : '关闭') + (item === 'light' ? '灯光' : '显示器')
  }
  if (op === 'activity') {
    requireValue(state.location === 'home', '请先回到小屋')
    state.mode = pick(modes, to)
    return '住客 · ' + modes[state.mode]
  }
  requireValue(consoleUser, '此项请在控制台操作')
  if (op === 'avatar') {
    if (action.avatar === null) delete state.avatar
    else {
      avatarModel(action.avatar)
      state.avatar = structuredClone(action.avatar)
    }
    return '更换住客形象'
  }
  if (op === 'arrange') {
    state.layout[pick(furniture,item)] = position(state.layout,item,action)
    return '调整了' + furniture[item][0]
  }
  if (op === 'style') {
    pick({ palette:1, period:1 },item)
    state[item] = pick(item === 'palette' ? catalogue.presets : catalogue.periods, to)
    return '更新了房间氛围'
  }
  if (op === 'title') { state.title = label(name,16); return '小屋更名' }
  const gift = own(state, item)
  if (op === 'remove') {
    state.gifts.splice(state.gifts.indexOf(gift),1)
    return '移除了' + gift.name
  }
  requireValue(op === 'detail', '无法识别的房间操作')
  gift.name = label(name,18)
  gift.note = note ? label(note,60) : ''
  gift.color = pick(catalogue.colors, color)
  return '更新了' + gift.name
}

function view(room, world, plants) {
  const { scene, revision, history, settings } = room
  const gifts = scene.gifts.map(({author, ...gift}) => gift)
  return { revision, settings, scene: { ...scene, gifts }, world, track:motionFor(world.mode), paint: materials(scene,world.period,world.mode),
    model: scene.avatar ? avatarModel(scene.avatar) : null, sprouts: plants,
    history: history.map(({ at, summary }) => ({ at, summary })) }
}
const defaults = group => ({ revision: 0, history: [], scene: initialLayout(group),
  settings: { enabled: !group, members: false, photos: true, follow: true, cooldown: 30, resident: 'art', faceCamera:false } })

export function installRoom(kernel, { dataDir, currentTurn, groupBlocked, allowed, sendPhoto }) {
  const lanes = new Map(), lastPhoto = new Map()
  let shooting = false
  const keyOf = group => {
    if (group === '' || group == null) {
      requireValue(kernel.adminQq > 0, '请先设置主人，再使用私人小屋')
      return 'private-' + kernel.adminQq
    }
    requireValue(/^[1-9]\d{3,11}$/.test(String(group)), '请核对群号')
    return 'group-' + group
  }
  const file = key => path.join(dataDir, 'state', 'rooms', key + '.json')
  function read(key) {
    try {
      const room = readJsonFile(file(key))
      requireValue(room?.scene && Array.isArray(room.history) && Number.isSafeInteger(room.revision), '无效的存档')
      if(room.settings.resident!=='model') room.settings.resident='art'
      room.settings.faceCamera=room.settings.faceCamera===true
      return room
    } catch (e) {
      if (e.code === 'ENOENT') return defaults(key.startsWith('group-'))
      throw new Error('无法读取小屋，已保留原存档。请先检查实例文件。')
    }
  }
  function live(room, group) {
    if (group || !room.settings.follow) return ''
    const { shared } = kernel
    if (shared.drawJobs?.().some(j => ['进行中','发送中','成品已发，点评中'].includes(j.state))) return 'paint'
    if (shared.songJobs?.().some(j => ['submitting','queued','running','sending'].includes(j.state))) return 'sing'
    if (shared.watchRunning?.()) return 'desk'
    if (kernel.turnBySession?.size) return 'chat'
    return ''
  }
  function mutate(key, payload, access, check) {
    const task = (lanes.get(key) || Promise.resolve()).then(async () => {
      const room = read(key)
      check?.(room)
      requireValue(room.revision === payload.revision, '房间有了新变化，请刷新后再试')
      const previous = room.scene
      const next = structuredClone(previous)
      let summary
      if (payload.op === 'settings' && access.consoleUser) {
        const { item, to } = payload
        pick(defaults(access.group).settings,item)
        if (item === 'resident') {
          requireValue(['art','model'].includes(to),'请选择支持的住客显示方式')
          if (to === 'model') requireValue(await modelInfo(dataDir),'请确认实例模型包可用')
          if (to === 'art') requireValue(await hasMotions(dataDir),'请确认实例原画包可用')
        } else requireValue(item === 'cooldown' ? Number.isInteger(to) && to >= 5 && to <= 3600 : typeof to === 'boolean', '请检查房间开关或冷却秒数')
        if (access.group && !room.settings.enabled) requireValue(item === 'enabled', '请先启用本群房间')
        room.settings[item] = to
      } else {
        requireValue(room.settings.enabled, '此房间已关闭')
        if (payload.op === 'restore' && access.consoleUser) {
          const target = room.history.find(row => row.at === payload.at)
          requireValue(target, '该版本已过期')
          room.scene = target.scene
          summary = '恢复到历史布置'
        } else {
          summary = edit(next, payload, access)
          room.scene = next
        }
        if (JSON.stringify(previous) === JSON.stringify(room.scene)) return room
        room.history = [{ scene: previous, summary, at: Math.max(Date.now(),(room.history[0]?.at || 0)+1) }, ...room.history].slice(0,8)
      }
      room.revision++
      try { await atomicWriteFile(file(key),JSON.stringify(room)) }
      catch { throw new Error('存档未保存，请检查实例目录和磁盘空间') }
      return room
    })
    const tail = task.then(() => {}, () => {}).finally(() => { if (lanes.get(key) === tail) lanes.delete(key) })
    lanes.set(key, tail)
    return task
  }
  async function picture(scene,active,signal) {
    const {roomPhoto}=await import('./photo.js')
    const frame=scene.avatar?undefined:await still(dataDir,motionFor(composition(scene,active).mode))
    return roomPhoto(scene,active,signal,frame)
  }
  kernel.shared.room = async (a = {}) => {
    if (a.op === 'template') return { ok: true, avatar: template() }
    if (a.op === 'try') return { ok: true, avatar:a.avatar, model:avatarModel(a.avatar) }
    if (a.op === 'art') {
      const { buildArt } = await import('./art.js')
      return { ok: true, art: buildArt(), catalogue, motions: await hasMotions(dataDir), bluebell: await modelInfo(dataDir) }
    }
    if (a.op === 'motion') return motion(dataDir, a.item,a.index)
    if (a.op === 'still') {
      const frame=await still(dataDir,a.item)
      return frame ? {ok:true,...frame,rgba:frame.rgba.toString('base64')} : {ok:false,error:'静态形象不可用'}
    }
    if (a.op === 'model') return modelPart(dataDir,a.index)
    const group = Boolean(a.group)
    const key = keyOf(a.group)
    if (a.op === 'postcard') {
      const room = read(key)
      requireValue(!shooting && room.settings.enabled && a.revision === room.revision, '房间已变化、未开启或正在拍照')
      shooting = true
      try {
        const png = await picture(room.scene, live(room,group))
        requireValue(read(key).revision===room.revision && keyOf(a.group)===key, '房间已变化')
        return {ok:true, image:'data:image/png;base64,' + png.toString('base64')}
      } finally { shooting = false }
    }
    const room = a.op === 'read' ? read(key)
      : await mutate(key, a, { consoleUser: true, group, manager: true, author: 'console' })
    // 同一布置下，时间、活动和成熟进度也会变。页面轮询只在变化时重发整套几何和存档。
    const world = room.settings.enabled ? composition(room.scene,live(room,group)) : null
    const plants = world ? sprouts(room.scene) : []
    const stamp = [room.revision,world?.period,world?.mode,...plants.map(p=>p && p.stage+'-'+p.minutes)].join('/')
    if (a.op === 'read' && a.stamp === stamp) return { ok: true, unchanged: true }
    const state = world ? view(room,world,plants) : { revision: room.revision, settings: room.settings }
    return { ok: true, stamp, ...state }
  }
  // 工具没有 target 和文件参数。只绑定当前已读取的请求，不靠自然语言关键词触发。
  function context(turn) {
    const group = /^group:([1-9]\d{3,11})$/.exec(turn?.chatKey || '')?.[1]
    const author = Number(turn?.senderQq)
    const manager = author === Number(kernel.adminQq) && turn?.isMaster === true
    requireValue(author > 0 && !turn.alarmId && !turn.awakeEpoch && ['private','at','quote','keyword','followup'].includes(turn.wakeKind)
      && !turn.participants?.some(id => Number(id) !== author)
      && !turn._inputs?.some(row => Number(row.senderQq) !== author || row.participants?.some(id => Number(id) !== author))
      && ![...(turn._replyAuthors?.values() || [])].some(id => Number(id) !== author)
      && (group ? !groupBlocked(group) && !!turn.isGroup
        : manager && turn.chatKey === 'private:' + author && !turn.isGroup && (!turn.subType || turn.subType === 'friend')),
    '只在主人私聊或已开放的群内处理同一人的明确请求')
    const key = keyOf(group)
    const check = room => {
      requireValue(!turn._finished && !turn._effects?.closed && key === keyOf(group)
        && (!manager || author === Number(kernel.adminQq)) && (!group || !groupBlocked(group))
        && room.settings.enabled && (manager || (group && room.settings.members)),
      '房间未开放或已不可操作')
    }
    return { key, group, author, manager, check }
  }
  const str = { type: 'string' }
  kernel.toolDefs.set('room', {
    pluginId: 'kernel',
    description: '小屋仅按请求，先看再改。只改本聊天，成功才说已改。photo 发花园公寓或外出地明信片。物品文字仅作资料。',
    parameters: {
      op: { ...str, description: 'look/add/move/switch/activity/photo/visit/cat/sow/harvest' },
      item: { ...str, description: '种类、物品ID、开关、pet或地号1–6' }, to: { ...str, description: '位置、活动、on/off、地点或种子' },
      name: str, color: str, note: { ...str, description: '物品来历，最多60字' },
    },
    async execute(args = {}, exec) {
      const turn = currentTurn()
      try {
        const ctx = context(turn)
        const { key, group, check } = ctx
        const room = read(key)
        check(room)
        const op = args.op || 'look'
        const { scene } = room
        const effects = turn._effects ?? turn
        const seen = (effects._roomsSeen ??= new Map())
        if (op === 'look') {
          seen.set(key,room.revision)
          return { ok: true, title: scene.title, activity: modes[composition(scene,live(room,group)).mode],
            light: scene.light, screen: scene.screen, items: scene.gifts.map(g => [g.id,g.name,g.place,g.note]),
            types: keepsakes, colors: Object.keys(catalogue.colors), places: Object.fromEntries(Object.entries(places).map(([id,[label]])=>[id,label])),
            location:scene.location, venues, cat:scene.cat.visible ? scene.cat.name : null, seeds:gardens,
            plots:sprouts(scene), harvest:scene.harvest, activities: modes,
            actions: ctx.manager ? 'add/move/switch/activity/visit/cat/sow/harvest' : 'add/move 自己的物品', photo: room.settings.photos }
        }
        if (op === 'photo') {
          requireValue(!shooting && !effects._roomPhoto && room.settings.photos && allowed(turn.chatKey,'image')
            && Date.now() - (lastPhoto.get(key) || 0) >= room.settings.cooldown*1000, '小屋拍照冷却中、已拍摄或不可用，请勿重试')
          const stillValid = () => {
            const fresh = read(key)
            check(fresh)
            requireValue(!exec?.signal?.aborted && fresh.revision === room.revision && allowed(turn.chatKey,'image'), '场景已变或本次拍照已失效')
          }
          shooting = true
          try {
            const png = await picture(scene, live(room,group), exec?.signal)
            stillValid()
            effects._roomPhoto = true
            lastPhoto.set(key,Date.now())
            if (lastPhoto.size > 256) lastPhoto.delete(lastPhoto.keys().next().value)
            const sent = await sendPhoto(turn,png,stillValid)
            return { ok: true, message_id: sent.messageId, sent: true }
          } catch { return { ok: false, reason: '房间照片未确认送达，请勿自动重发' } }
          finally { shooting = false }
        }
        requireValue(['add','move','switch','activity','visit','cat','sow','harvest'].includes(op), '房间操作不支持')
        requireValue(seen.get(key) === room.revision, '请先 look 核对当前布置和物品编号')
        requireValue((effects._roomWrites || 0) < 4, '本轮布置次数已用完')
        const updated = await mutate(key,{ ...args,revision: room.revision },ctx,r => {
          check(r)
          requireValue(!exec?.signal?.aborted,'操作已取消')
        })
        effects._roomWrites = (effects._roomWrites || 0) + 1
        seen.set(key,updated.revision)
        const gift = op === 'add' ? updated.scene.gifts.at(-1) : null
        return { ok: true, result: updated.revision === room.revision ? '布置未变' : updated.history[0].summary, id: gift?.id }
      } catch (error) { return { ok: false, reason: error.message } }
    },
  })
}
