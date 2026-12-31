import { gardens, venues, startLife, sprouts } from './life.js'

// 坐标以米为单位。中心为原点，开口朝 +x、+z。家具占地由权威目录决定。
export const furniture = {
  bed: ['云朵床', 1.82, 2.65, -2.18, -1.24],
  desk: ['落日工作台', 2.26, 1.56, -2.38, 1.548],
  shelf: ['藏书柜', 1.32, .56, 2.5, -2.51],
  sofa: ['莓果沙发', 2.16, 1.05, .048, 1.952],
  table: ['橡木茶几', 1.15, .75, -.22, .39],
  palm: ['龟背竹', .74, .74, 2.75, -1.39],
  light: ['月光落地灯', .5, .5, -1.291, 2.565],
  stool: ['针织坐墩', .87, .87, 1.98, 1.56],
}
export const places = {
  bed: ['床头', -.42, .81, -.47],
  desk: ['书桌', .73, .96, -.3],
  shelf: ['书架顶', .19, 2.29, 0],
  sofa: ['沙发', -.57, .54, .07],
  table: ['茶几', .23, .46, 0],
  stool: ['坐墩', 0, .46, 0],
  window: ['窗台', -3.13, .634, -.454],
  box: ['储物箱'],
}
export const keepsakes = {
  kitten: '猫咪抱枕', rabbit: '兔子玩偶', pot: '多肉盆栽', robot: '小机器人',
  letter: '一封信', bear: '小熊', mug: '热饮', globe: '星球仪', parcel: '礼物盒', whale: '小鲸鱼',
}
export const colors = { lake: 0x51c7c9, honey: 0xffbf45, berry: 0xf67b83, iris: 0xad91f7, snow: 0xffeed6, leaf: 0x8dcb6b }
export const modes = { auto: '跟随活动', idle:'待机', walk:'散步', loft:'上下楼', rest:'小憩', chat:'看手机', talk:'碎碎念', desk:'用电脑', paint:'画画', sing:'唱歌', read:'看书', garden:'逛菜园', kitchen:'做饭', swim:'游泳', cat:'陪猫' }
// 活动唯一决定站位、道具及原画。读书/手机在原画前景配对应道具。
const tracks={walk:'step',loft:'step',read:'idle',talk:'chat'}
export const motionFor=mode=>tracks[mode]||mode
export const periods = { auto: '北京时间', dawn: '清晨', day: '白昼', sunset: '黄昏', night: '夜晚' }
export const presets = { cove: '原木灰', apricot: '蜜桃橙', lilac: '暮光紫' }
export const catalogue = { furniture, places, keepsakes, colors, modes, periods, presets, gardens, venues }
export const roomHour = () => (new Date().getUTCHours() + 8) % 24
export const naturalLight = hour => hour < 5 || hour >= 19 ? 'night' : hour < 8 ? 'dawn' : hour < 17 ? 'day' : 'sunset'

export function initialLayout(group = false) {
  const layout = Object.fromEntries(Object.entries(furniture).map(([k, [, , , x, z]]) => [k, { x, z, angle: k==='sofa' ? 180 : k==='desk'?90:0 }]))
  const gift = (id, kind, color, place, note) => ({ id, kind, color, place, name: keepsakes[kind], note, at: 0, from: '初始布置' })
  return { ...startLife(), title: group ? '我们的会客厅' : '星屿小屋', layout, gifts: [
    gift('a', 'kitten', 'honey', 'sofa', '喜欢在这里等人回家。'),
    gift('b', 'rabbit', 'snow', 'bed', '晚安时的好伙伴。'),
    gift('c', 'pot', 'lake', 'window', '这里的阳光刚刚好。'),
    gift('d', 'mug', 'berry', 'table', '捧在手里的暖意。'),
  ], light: true, screen: true, period: 'auto', mode: 'auto', palette: group ? 'lilac' : 'cove' }
}

function footprint(id, pose) {
  const [, w, d] = furniture[id]
  return pose.angle % 180 ? [d / 2, w / 2] : [w / 2, d / 2]
}
export function position(layout, id, pose) {
  if (!Object.hasOwn(furniture, id) || !Number.isFinite(pose.x) || !Number.isFinite(pose.z)
      || ![0, 90, 180, 270].includes(pose.angle)) throw new Error('请选择家具、坐标和直角方向')
  const next = { x: Math.round(pose.x * 100) / 100, z: Math.round(pose.z * 100) / 100, angle: pose.angle }
  const [a, b] = footprint(id, next)
  if (Math.abs(next.x) + a > 3.36 || Math.abs(next.z) + b > 2.96) throw new Error('家具不能超出地板')
  if (Math.abs(next.x-.28) < a+1.23 && next.z-b < -2.407 || next.x-a < -1.066 && next.x+a > -1.185 && next.z-b < -.78
    || next.x-a < -1.126 && Math.abs(next.z-.11) < b+.047) throw new Error('请给固定墙面和电视柜留出空间')
  for (const [key, other] of Object.entries(layout)) {
    if (id === key) continue
    const [c, d] = footprint(key, other)
    if (Math.abs(next.x - other.x) < a + c - .001 && Math.abs(next.z - other.z) < b + d - .001)
      throw new Error('这个位置和' + furniture[key][0] + '重叠了')
  }
  return next
}

// 小人和物品跟随家具的局部坐标。拍照和控制台共用同一份布置。
export function anchored(pose, x, y, z, angle = 0) {
  const a = (pose?.angle || 0) * Math.PI / 180
  return [(pose?.x || 0) + Math.cos(a) * x + Math.sin(a) * z, y,
    (pose?.z || 0) - Math.sin(a) * x + Math.cos(a) * z, a + angle]
}

// 花园及明信片使用原画单帧。尺寸、落点和水线由两端共享，换装模板另按关节坐卧。
const portraitHeight = {
  rest:1.21, desk:1.27, read:1.29, paint:1.61, swim:1.93, garden:1.49,
}
const waterline = -.04 // wing.js 的水面盒顶
function artProfile(mode) {
  const height=portraitHeight[mode] ?? 1.75
  return mode==='swim' ? {height,waterline} : {height}
}

function artSpot(mode,layout) {
  // 左侧坐垫放摆件；原画已带笔记本，和读书、小憩共用另一侧坐垫的前半部。
  if (mode==='rest'||mode==='read'||mode==='desk')
    return anchored(layout.sofa,.27,.561,.20)
  if (mode==='swim') return [5.24,waterline-.40*portraitHeight.swim,4.86,.51]
  if (mode==='paint') {
    // 优先选露台门口。家具移动后检查画板两侧的净空，实在拥挤时退到固定的开放餐厨过道。
    for(const [x,y,z] of [[2.8,.02,2.66],[1.4,.02,2.66],[2.6,0,1.76],[1.94,0,.74]]) {
      const clear=Object.entries(layout).every(([id,p])=>{
        const [w,d]=footprint(id,p)
        return Math.hypot(Math.max(0,Math.abs(p.x-x)-w),Math.max(0,Math.abs(p.z-z)-d))>.72
      })
      if(clear && Math.hypot(x-.36,z-2.77)>.97) return [x,y,z,.34]
    }
    return [4.48,0,-.35,.34]
  }
}

export function composition(state, active, custom=!!state.avatar) {
  const hour = roomHour()
  const period = state.period === 'auto' ? naturalLight(hour) : state.period
  if (state.location === 'park' || state.location === 'cafe') {
    const path = [[-.64,0,.24,.6],[.05,0,.24,.6],[.78,0,.24,.6],[1.3,0,.24,.6],[1.3,0,.85,.6],[1.3,0,1.43,.6]]
    return {period,mode:'walk',path,portrait:custom?null:artProfile('walk'),objects:[{id:state.location,model:state.location,pos:[0,0,0,0]},
      {id:'host',model:'host',pos:path[0]}]}
  }
  const objects = [{id:'skyline',model:'skyline',pos:[0,0,0,0]}, { id: 'shell', model: 'shell', pos: [0, 0, 0, 0] }]
  objects.push({id:'wing',model:'wing',pos:[0,0,0,0]})
  for(const [i,plant] of sprouts(state).entries()) {
    const pos=[-2.45+1.6*(i%3),.249,3.95+1.68*Math.floor(i/3),0]
    const id='plot'+(i+1)
    objects.push({id,model:'plot',pos:[pos[0],0,pos[2],0]})
    if(plant) objects.push({id,model:['sprout','leaf',plant.kind][plant.stage],pos})
  }
  if (state.cat.visible) objects.push({id:'cat',model:'cat',pos:[.36,.01,2.77,.7]})
  if (state.harvest) objects.push({id:'basket',model:'basket',pos:[1.87,0,5.74,.32]})
  for (const [id, pose] of Object.entries(state.layout)) objects.push({ id, model: id, pos: anchored(pose, 0, 0, 0) })
  for (const item of state.gifts) {
    if (item.place === 'box') continue
    const [, x, y, z] = places[item.place]
    objects.push({ id: item.id, model: item.kind, tint: colors[item.color],
      pos: anchored(state.layout[item.place], x, y, z, item.place === 'window' ? 1.12 : .21) })
  }
  const mode = state.mode === 'auto' ? (active || (hour < 7 ? 'rest' : hour >= 21 ? 'read' : 'walk')) : state.mode
  const seats = {
    rest: ['bed', .24, .78, .04, .18], read: ['sofa', .27, .54, .11, .38],
    desk: ['desk', 0, .46, .49, 2.81], paint: ['desk', 0, .46, .49, 2.81],
    kitchen:['fixed',5.34,0,-.94,.7], garden:['fixed',1.78,0,4.25,.7],
    swim:['fixed',5.24,-.93,4.86,.51], cat:['fixed',1.04,0,2.47,-.68],
  }
  const [anchor, x, y, z, angle] = seats[mode] || [null, 1.38, 0, .06, .55]
  const portrait = custom ? null : artProfile(mode)
  const path = anchor ? [] : walkPoints(state.layout)
  const standing = anchor ? anchored(state.layout[anchor], x, y, z, angle) : path[0] || [x, y, z, angle]
  const artPose = portrait && artSpot(mode,state.layout)
  // 试穿尚未改写存档。需要不同家具/姿势的活动，让模板预览和保存后的站位保持一致。
  if (artPose) portrait.templatePos = standing
  const start = artPose || standing
  objects.push({ id: 'host', model: 'host', pos: start })
  return { objects, mode, period, portrait, path: mode === 'walk' ? path : [] }
}

// 只在空地上走，自起点找一条连通路线。原路返回避免穿越家具。
function walkPoints(layout) {
  const obstacles = Object.entries(layout).map(([k, p]) => [p, ...footprint(k, p)])
  const points = []
  for (let z = -2.5; z <= 2.5; z += .5) for (let x = -2.75; x <= 2.75; x += .5) {
    if (obstacles.every(([p, a, b]) => Math.abs(x - p.x) >= a + .33 || Math.abs(z - p.z) >= b + .33))
      points.push([x, 0, z, .55])
  }
  const dist = p => Math.hypot(p[0] - 1.38, p[2] - .06)
  points.sort((a, b) => dist(a) - dist(b))
  if (!points.length) return []
  const queue = [[points.shift()]]
  for (const row of queue) {
    if (row.length >= 7) return row
    const prev = row.at(-1)
    for (let i = points.length - 1; i >= 0; i--) {
      const p = points[i]
      if (Math.abs(p[0] - prev[0]) + Math.abs(p[2] - prev[2]) === .5) queue.push([...row, ...points.splice(i, 1)])
    }
  }
  return queue.at(-1)
}
