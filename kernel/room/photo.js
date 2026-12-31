/**
 * 小屋明信片。一次拍照启动一个短命 worker，在 CPU 上栅格化控制台使用的同一套网格。
 * 只传画面所需的布置与一帧透明住客原画。渲染端不读素材文件、留言、来源或标题。
 */
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads'
import { crc32, deflateSync } from 'node:zlib'
import { buildArt, materials } from './art.js'
import { avatarModel } from './avatar.js'
import { colors as tints, composition, furniture, keepsakes, modes, periods, places, presets } from './layout.js'
import { gardens, venues } from './life.js'

const width = 1040, height = 920, W = width * 2, H = height * 2
let scale = 201, center = 1.46, cy, sy
const cp = Math.cos(.51), sp = Math.sin(.51)
// 住宅比街区近景更宽。两次投影共用原点，降低每米阴影像素数，保留原来的深度图大小。
const shadowSide = 1088, pixelsPerMetre = 62, shadowOrigin = 7.2, lightX = -.64, lightZ = .39
const homeX = 2.3, homeZ = 1.75
const emptyDepth = -100
// 颜色高字节暂存材质种类，避免为每个采样点再开一张材质贴图。
const SKY = 1, GLOW = 2, SCREEN = 3, WOOD = 4, DECK = 5, WATER = 6, CITY = 7
const props = { phone: 'chat', book: 'read', mic: 'sing', brush: 'paint' }
const seats = new Set(['desk', 'read', 'paint'])
const clamp = x => Math.min(1, Math.max(0, x))
const known = (map, key) => typeof key === 'string' && Object.hasOwn(map, key)

function drawingState(state) {
  if (!known(periods, state?.period) || !known(modes, state.mode) || !known(presets, state.palette)
    || !known(venues, state.location) || !Array.isArray(state.plots) || state.plots.length !== 6
    || state.plots.some(row => row !== null && (!known(gardens, row?.kind) || !Number.isFinite(row.at)))
    || typeof state.cat?.visible !== 'boolean' || !Number.isSafeInteger(state.harvest) || state.harvest < 0
    || !Array.isArray(state.gifts) || state.gifts.length > 36 || !state.layout) throw new Error('小屋布置无效')
  const layout = {}
  for (const k of Object.keys(furniture)) {
    const { x, z, angle } = state.layout[k] || {}
    if (![x, z].every(Number.isFinite) || ![0,90,180,270].includes(angle) || Math.abs(x) > 3.5 || Math.abs(z) > 3.1) throw new Error('家具位置无效')
    layout[k] = { x, z, angle }
  }
  const used = new Set(), gifts = []
  for (const { kind, color, place } of state.gifts) {
    if (place === 'box') continue
    if (!known(keepsakes, kind) || !known(tints, color) || !known(places, place) || used.has(place)) throw new Error('摆件位置无效')
    used.add(place)
    gifts.push({ kind, color, place })
  }
  const { period, mode, light, palette, screen } = state
  const plots = state.plots.map(row => row && ({kind:row.kind,at:row.at}))
  return { layout, gifts, period, mode, light: !!light, palette, screen: !!screen,
    location:state.location, cat:{visible:!!state.cat.visible}, plots, harvest:state.harvest,
    resident: state.avatar ? avatarModel(state.avatar) : null }
}

// 只交给 worker 这一帧的数据，Buffer 可能是共享大块内存的一小段。
function residentFrame(frame) {
  if (!frame) return null
  const { width, height, rgba } = frame
  if (![width,height].every(n => Number.isInteger(n) && n > 0 && n <= 512)
    || !(rgba instanceof Uint8Array) || rgba.length !== width*height*4) return null
  for (let i=3; i<rgba.length; i+=4) {
    if (rgba[i]) return { width, height, rgba: new Uint8Array(rgba) }
  }
  return null
}

export async function roomPhoto(state, active, signal, frame) {
  signal?.throwIfAborted()
  const data = { roomPhoto: true, state: drawingState(state), active: active !== 'auto' && known(modes, active) ? active : '' }
  data.frame = data.state.resident ? null : residentFrame(frame)
  const worker = new Worker(new URL(import.meta.url), {
    workerData: data, transferList: data.frame ? [data.frame.rgba.buffer] : [], execArgv: [], env: {},
  })
  let timeout, stop
  try {
    return await new Promise((resolve, reject) => {
      stop = () => reject(signal.reason)
      timeout = setTimeout(() => reject(new Error('小屋拍照超时，请稍后再试')), 12000)
      signal?.addEventListener('abort', stop, { once: true })
      worker.once('message', bytes => resolve(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)))
      worker.once('error', () => reject(new Error('小屋拍照失败')))
      worker.once('exit', () => reject(new Error('小屋拍照已停止')))
    })
  } finally {
    clearTimeout(timeout)
    signal?.removeEventListener('abort', stop)
    await worker.terminate()
  }
}

// 局部旋转顺序与网页一致。每个零件只算一次基向量，再批量应用。
function rotate(z, x, y) {
  const a = Math.cos(z), b = Math.sin(z), c = Math.cos(x), d = Math.sin(x), e = Math.cos(y), f = Math.sin(y)
  return (i, j, k) => {
    const u = i*a - j*b, v = i*b + j*a, w = k*c + v*d
    return [u*e + w*f, v*c - k*d, w*e - u*f]
  }
}

function transform(part, obj, mode, now) {
  const [, x,y,z, ,h, , ,rz=0,ry=0,rx=0,tag=''] = part
  const [tx,ty,tz,yaw] = obj.pos
  const local = rotate(rz,rx,ry), world = rotate(0,0,yaw)
  let shiftY = 0, shiftZ = 0, pivotX = 0, pivotY = 0, joint
  const p = [x,y,z]
  if (tag === 'hour' || tag === 'minute') {
    const angle = tag === 'minute' ? now.getUTCMinutes()/60 : ((now.getUTCHours()+8)%12+now.getUTCMinutes()/60)/12
    joint = rotate(-angle*2*Math.PI, 0,0)
    pivotX = x
    pivotY = y
    p[1] += h*.41
  }
  if (obj.model === 'host') {
    if (mode === 'rest') {
      joint = rotate(0, -Math.PI/2, 0)
      shiftY = .41
      shiftZ = .91
    } else {
      if (seats.has(mode)) {
        shiftY = -.4
        if (tag.startsWith('leg')) { pivotY = .45; joint = rotate(0,-1.47,0) }
      }
      if (tag.startsWith('arm') && mode !== 'walk') {
        const side = tag === 'armL' ? -1 : 1
        pivotX = side*.31
        pivotY = .88
        const bend = mode === 'sing' ? (side === 1 ? -1.18 : -.37) : mode === 'chat' ? -1.12 : -.87
        joint = rotate(-side*(mode === 'chat' ? .68 : mode === 'read' ? .45 : .24), bend, 0)
      }
    }
  }
  const vector = (a,b,c) => {
    const r = local(a,b,c)
    return world(...(joint ? joint(...r) : r))
  }
  if (joint) {
    const r = joint(p[0] - pivotX, p[1] - pivotY, p[2])
    p[0] = r[0] + pivotX
    p[1] = r[1] + pivotY
    p[2] = r[2]
  }
  const origin = world(p[0], p[1]+shiftY, p[2]+shiftZ)
  return [[origin[0]+tx, origin[1]+ty, origin[2]+tz], vector(1,0,0), vector(0,1,0), vector(0,0,1)]
}

function tint(rgb, amount) {
  const r = rgb >> 16 & 255, g = rgb >> 8 & 255, b = rgb & 255
  const neutral = r*.24 + g*.68 + b*.08
  return (Math.round(r + (neutral-r)*amount) << 16) | (Math.round(g + (neutral-g)*amount) << 8)
    | Math.round(b + (neutral-b)*amount)
}

function geometry(state, scene, shadow, depth, colors, normals, frame) {
  const { shapes, models } = buildArt()
  if (state.resident) models.host = state.resident
  const palette = materials(state, scene.period, scene.mode)
  const now = new Date()
  // 每个零件变换一次，立即投到光源和相机两个视角。相同网格复用顶点区，不保留整套展开的三角形。
  const lights = [], strips = [], scratch = new Map()
  for (const obj of scene.objects) for (const part of models[obj.model]) {
    if (obj.id==='cat' && scene.mode==='cat' && frame && !state.resident) continue
    const [shape, x,y,z, w,sizeY,d, material, , , , tag=''] = part
    // 正面剖切至露台地台，保留两侧护栏。正前扶手在固定镜头下会挡住游泳住客。
    if (obj.model === 'wing' && z === 6.468 && y > .1) continue
    // 只留下西侧整面窗能看到的街区，排除相机前方和画幅外的楼，避免远景挡住公寓。
    const city = obj.model === 'skyline'
    if (city && (x > -6 || Math.abs(z-(x+3.43)*cy/sy) > 3.1+(d+w*cy/sy)/2)) continue
    if ((props[tag] && props[tag] !== scene.mode) || (tag === 'display' && !state.screen)) continue
    const closed = tag === 'eyes' && scene.mode === 'rest'
    if (closed && shape !== 'round') continue
    const h = closed ? sizeY*.13 : sizeY
    const color = material === 'tint' ? obj.tint : palette[material] ?? material
    const [p,a,b,c] = transform(part, obj, scene.mode, now)
    const lamp = material === 'lamp' && state.light, fairy = material === 'fairy' && state.light
    const sky = ['sky','sun','cloud','stars'].includes(material)
    const screen = state.screen && (material === 'screen' || tag === 'display')
    const kind = city ? CITY : material === 'water' ? WATER : sky ? SKY : lamp || fairy ? GLOW : screen ? SCREEN
      : material === 'wood' ? WOOD : material === 'deck' ? DECK : 0
    const muted = obj.model === 'host' || kind === GLOW || kind === SCREEN ? 0
      : state.location !== 'home' ? .055 : kind === WOOD || kind === DECK ? .06 : .14
    if (fairy && shape === 'box' && w > .65 && h < .1 && strips.length < 4)
      strips.push({ x:p[0], y:p[1], z:p[2], half:w*.5 })
    if (lamp || (fairy && shape === 'ball') || material === 'sun')
      lights.push({ pos: p, size: lamp ? 1.14 : fairy ? .31 : .63, lamp })
    const mesh = shapes[shape]
    if (!scratch.has(shape)) scratch.set(shape, new Float32Array(mesh.length))
    const vertices = scratch.get(shape)
    for (let i=0; i<mesh.length; i+=6) {
      const u=mesh[i]*w/200, v=mesh[i+1]*h/200, q=mesh[i+2]*d/200
      const nx=mesh[i+3]/w, ny=mesh[i+4]/h, nz=mesh[i+5]/d
      const s = 1 / Math.sqrt(nx*nx+ny*ny+nz*nz)
      for (let j=0; j<3; j++) {
        vertices[i+j] = p[j] + a[j]*u + b[j]*v + c[j]*q
        vertices[i+j+3] = (a[j]*nx + b[j]*ny + c[j]*nz)*s
      }
    }
    // 天空、楼群和水面不向室内投影。保留窗格和帘子在地板上的影子。
    if (!city && !sky && kind !== WATER) raster(vertices, 0, shadow)
    raster(vertices, (kind << 24) | (muted ? tint(color, muted) : color), depth, colors, normals)
  }
  return { lights, strips }
}

// 沿正交相机的视线求交，窗口和楼体共用场景里的世界坐标。
function inWindow(x,y) {
  const right=(x-W/2)/scale
  const front=(-3.43-homeX-right*cy)/sy
  const z=front*cy-right*sy+homeZ
  if (Math.abs(z)>3.018) return false
  const h=(center+(H/2-y)/scale+front*sp)/cp
  return h>.59 && h<3.41
}

// 光源视角生成深度图，相机视角记录可见面的深度、法线和材质。
const t = new Float64Array(9)
function raster(v, color, depth, colors, normals) {
  const shadow = !colors
  const stride = shadow ? shadowSide : W, rows = shadow ? shadowSide : H
  for (let offset=0; offset<v.length; offset+=18) {
    for (let i=0; i<9; i+=3) {
      const index=offset+2*i, x=v[index], y=v[index+1], z=v[index+2]
      if (shadow) {
        t[i] = (x-lightX*y+shadowOrigin)*pixelsPerMetre
        t[i+1] = (z-lightZ*y+shadowOrigin)*pixelsPerMetre
        t[i+2] = y
      } else {
        const front = x*sy+z*cy
        t[i] = W/2 + scale*(x*cy-z*sy)
        t[i+1] = H/2 + scale*(center - y*cp + sp*front)
        t[i+2] = front*cp+y*sp
      }
    }
    const dx1=t[3]-t[0], dy1=t[4]-t[1], dx2=t[6]-t[0], dy2=t[7]-t[1]
    const area=dx1*dy2-dx2*dy1
    if (Math.abs(area)<1e-6) continue
    const x0=Math.max(0,Math.ceil(Math.min(t[0],t[3],t[6]))), x1=Math.min(stride-1,Math.floor(Math.max(t[0],t[3],t[6])))
    const y0=Math.max(0,Math.ceil(Math.min(t[1],t[4],t[7]))), y1=Math.min(rows-1,Math.floor(Math.max(t[1],t[4],t[7])))
    if (x0>x1 || y0>y1) continue
    const du=dy2/area, dv=-dy1/area
    for (let y=y0; y<=y1; y++) {
      let u=(x0-t[0])*du-(y-t[1])*dx2/area, b=(x0-t[0])*dv+(y-t[1])*dx1/area
      for (let x=x0; x<=x1; x++,u+=du,b+=dv) {
        const a=1-u-b
        if (a < -1e-7 || u < -1e-7 || b < -1e-7) continue
        // 比较前对齐深度缓冲精度，相邻共面的饰板才不会交替露出细碎杂点。
        const i=y*stride+x, z=Math.fround(a*t[2]+u*t[5]+b*t[8])
        if (depth[i]>=z || (color>>>24)===CITY && !inWindow(x,y)) continue
        depth[i]=z
        if (shadow) continue
        colors[i]=color
        for (let j=0; j<3; j++) normals[i*3+j] = (a*v[offset+j+3]+u*v[offset+j+9]+b*v[offset+j+15])*127
      }
    }
  }
}

// 每个输出像素有四个子样本，轮用四组不同方向，减少接触阴影的条纹。
const samples = k => {
  const a = new Float32Array(12*4)
  for (let i=0;i<12;i++) {
    const angle = i*2.4 + k*1.57, span = .018 + i*i*.0026
    const dx=Math.round(Math.cos(angle)*span*scale), dy=Math.round(Math.sin(angle)*span*scale)
    const radius=Math.sqrt(i)*pixelsPerMetre*.026
    a.set([dx/scale, -dy/scale, dy*W+dx, Math.round(Math.cos(angle)*radius) +
      shadowSide*Math.round(Math.sin(angle)*radius)], i*4)
  }
  return a
}

// 保留白色靠垫、木地板和窗框受光面的细节。
const tone = c => c <= 208 ? c : Math.min(255, 208 + 61*(c-208)/(61+c-208))

// 沿木板长边走向，轻微起伏的细纹和色差只作用在木质表面，不额外分配纹理。
function grain(x, z, deck) {
  const t=deck ? (z-3.08)/.159+.5 : (z+3)*4.2
  const board=Math.floor(t), across=t-board
  const end=(x+board*.87)/1.93
  const gap=deck ? 0 : Math.max(0,1-Math.min(Math.abs(t-Math.round(t))*.238,Math.abs(end-Math.round(end))*1.93)*102)
  const wave=across*22 + 1.25*Math.sin(x*1.6+board*4.7) + Math.sin(across*6+x*.78)
  return .022*Math.sin(wave)+.014*Math.sin(wave*2.93)+.022*Math.sin(board*19.63)-.197*gap
}

// 玻璃外的城市按楼体法线排布窗户。色调随距离向天空靠拢，无需单独的背景贴图。
function facade(x,y,z,side,roof,color,sky,night,depth) {
  const u=(side ? z : x)*3.9, v=y*2.68
  const row=Math.floor(v), col=Math.floor(u)
  const window=!roof && u-col>.12 && u-col<.84 && v-row>.16 && v-row<.76
  const seed=Math.imul(col,193939) ^ Math.imul(row,82377)
  if (window && night && (seed>>>11&7)<3) color=0xf8cb8a
  else if (window) color=night ? 0x182440 : 0x4b6378
  const haze=clamp(-depth*.017+.05)
  const light=(night && color!==0xf8cb8a ? .48 : 1)*(roof ? 1.12 : side ? .81 : 1)*(1-haze)
    * (window ? .87+(seed>>>4&15)*.017 : 1)
  const channel = shift => Math.min(255, ((color>>shift)&255)*light+((sky>>shift)&255)*haze)
  return (channel(16)<<16) | (channel(8)<<8) | channel(0)
}

function shade(state, period, shadow, depth, colors, normals, strips) {
  const taps = [0,1,2,3].map(samples)
  const night = period === 'night', evening = period === 'sunset', early = period === 'dawn'
  const sun = night ? .15 : evening ? .46 : .39
  const ar = night ? .55 : evening ? .84 : .82, ag = night ? .6 : evening ? .704 : .806, ab = night ? .77 : evening ? .78 : .82
  const home = state.location === 'home'
  const sky = night ? 0x3b4d6f : evening ? 0xf2b69c : early ? 0xf8d8b9 : 0xb7d7e5
  const lampX = state.layout.light.x - homeX, lampZ = state.layout.light.z - homeZ
  for (let y=0; y<H; y++) {
    const up=center+(H/2-y)/scale
    for (let x=0;x<W;x++) {
      const i=y*W+x, z=depth[i]
      if (z===emptyDepth) {
        if (home && inWindow(x,y)) { colors[i]=sky; depth[i]=emptyDepth+1 }
        continue
      }
      const color=colors[i], kind=color>>>24
      if (kind===SKY || kind===GLOW) continue
      const right=(x-W/2)/scale, facing=z*cp-up*sp
      const px=right*cy+facing*sy, py=z*sp+up*cp, pz=-right*sy+facing*cy
      let nx=normals[i*3], ny=normals[i*3+1], nz=normals[i*3+2]
      if (kind===CITY) {
        colors[i]=facade(px,py,pz,Math.abs(nx)>Math.abs(nz),ny>70,color,sky,night,z)
        continue
      }
      const len=1/Math.sqrt(nx*nx+ny*ny+nz*nz || 1)
      nx*=len; ny*=len; nz*=len
      const front=nx*sy+nz*cy
      const fx=nx*cy-nz*sy, fy=ny*cp-sp*front, fz=front*cp+ny*sp
      const ray=ny+nx*lightX+nz*lightZ
      const map=Math.round((px-lightX*py+shadowOrigin)*pixelsPerMetre) + shadowSide*Math.round((pz-lightZ*py+shadowOrigin)*pixelsPerMetre)
      const sample=taps[(y&1)*2+(x&1)]
      let blocked=0, occlusion=0
      for (let j=0; j<sample.length; j+=4) {
        const dz=depth[i+sample[j+2]]-z
        if (Math.abs(dz)<.55) {
          const dx=sample[j], dy=sample[j+1], toward=dx*fx+dy*fy+dz*fz-.004
          if (toward>0) {
            const distance=Math.sqrt(dx*dx+dy*dy+dz*dz)
            occlusion+=toward*Math.max(0,1/distance-1.8)
          }
        }
        if (shadow[map+sample[j+3]]>py+.022+(1-clamp(ray))*.06) blocked++
      }
      const ao=1-Math.min(.5,occlusion*.126)
      const rim=1-clamp(fz), gloss=rim*rim*.091
      const top=ny*.105+nz*.042+nx*.022
      const direct=clamp(ray*.81)*(1-.86*blocked/12)*sun
      let glow=0
      if (home && state.light) {
        const a=lampX-px, b=1.982-py, c=lampZ-pz, dist=a*a+b*b+c*c+.47
        glow=(night ? 1.54 : .52)*(.43+Math.max(0,a*nx+b*ny+c*nz)/Math.sqrt(dist))/dist
        // 只计算靠墙处床头和橱柜灯带的近场漫射，光照范围随实际灯带长度变化。
        if (pz < -3) for (const strip of strips) {
          const reach=strip.half-Math.abs(px-strip.x)
          if (reach<0) continue
          const dy=strip.y-py, dz=strip.z-pz, falloff=dy*dy+dz*dz*3
          if (falloff<2) glow+=(night ? .21 : .074)*clamp(reach*5)*clamp((dy+.24)*3)*(1-falloff*.5)/(falloff+.36)
        }
      }
      const r=color>>16&255, g=color>>8&255, b=color&255
      const lit = (kind===SCREEN ? .79 : 0)
      let base=top+gloss
      if (kind===WOOD || kind===DECK) base+=grain(px+homeX,pz+homeZ,kind===DECK)
      if (kind===WATER) {
        const ripple=Math.sin(11*px+6*pz+Math.sin(14*pz))*Math.sin(17*pz-4*px)
        // 细水纹和高光只落在水面，泳池边线由实体砖块和栏杆遮挡。
        base+=.055*ripple+.19*Math.max(0,ripple-.72)
        glow+=Math.max(0,ripple-.83)*(night ? .28 : .65)
      }
      const red = r*(ar+base+direct+glow+lit*.44)+gloss*84+glow*22
      const green = g*(ag+base+direct*(evening?.74:early?.86:.96)+glow*.68+lit*.51)+gloss*68+glow*11
      const blue = b*(ab+base+direct*(night?1.3:evening?.58:early?.79:.88)+glow*.34+lit*.48)+gloss*73
      colors[i]=(tone(red*ao)<<16) | (tone(green*ao)<<8) | tone(blue*ao)
    }
  }
}

// 对齐复式的道具位置。直接在投影前景绘制，不引入画布、字体或第二张贴图。
function heldProp(mode, x, y) {
  if (mode==='read') {
    const side=Math.abs(x), down=y+.22*side
    if (side>50 || down< -10 || down>31) return
    if (down< -5) return 0xfff7e2
    if (side<1.5 || side>47 || down>29) return 0x112942
    if (Math.abs(down+1)<1.5 || Math.abs(down-25)<1.5 || Math.abs(side-24)+Math.abs(down-11)<6) return 0xefc877
    return 0x284e78
  }
  const u=x-.11*y, v=y+.11*x
  if (Math.abs(u)>14 || Math.abs(v)>24) return
  if (Math.abs(u)>12 || Math.abs(v)>22 || (u+6)**2+(v+16)**2<10) return 0x263454
  return Math.abs(u)+Math.abs(v-4)<5 ? 0xf9f6ef : 0x749dcf
}

// 在水面交线周围绘制窄圈涟漪。只处理住客附近的小范围，栏杆、池边等非水面物体不受影响。
function waterRings(cx, line, y, depth, colors, night) {
  const rx=.87*scale, rz=.54*scale*sp
  for (let j=Math.max(0,Math.ceil(line-rz));j<Math.min(H,line+rz);j++) {
    const up=center+(H/2-j)/scale, v=(j-line)/rz
    for (let i=Math.max(0,Math.ceil(cx-rx));i<Math.min(W,cx+rx);i++) {
      const k=j*W+i
      if (Math.abs(depth[k]*sp+up*cp-y)>.003) continue
      const u=(i-cx)/rx, r=u*u+v*v+.016*Math.sin(13*u+4*v)
      const foam=Math.max(0,1-Math.abs(r-.51)*19,.68-Math.abs(r-.9)*26)
      if (!foam) continue
      const f=foam*(.52+.21*Math.sin(9*u-11*v))*(night?.6:1), c=colors[k]
      colors[k]=(Math.round((c>>16&255)*(1-f)+205*f)<<16)
        | (Math.round((c>>8&255)*(1-f)+245*f)<<8) | Math.round((c&255)*(1-f)+255*f)
    }
  }
}

// 脚底对齐活动站位，按实际高度做深度测试，桌沿、水面和前景仍能遮住人物。
function drawResident(frame, scene, depth, colors) {
  const { width, height, rgba } = frame
  const { mode } = scene
  const [x,y,z] = scene.objects.find(obj => obj.id === 'host').pos
  const {height:stature,waterline}=scene.portrait
  const front=x*sy+z*cy, cx=W/2+scale*(x*cy-z*sy), foot=H/2+scale*(center-y*cp+sp*front)
  const unit = scale*Math.min(stature*cp/height, 2.05/width)
  const left = cx-width*unit/2, top = foot-height*unit
  const x0 = Math.max(0,Math.ceil(left)), x1 = Math.min(W,cx+width*unit/2)
  const night = scene.period==='night', evening = scene.period==='sunset'
  // 接地影只落在脚下同高度的桌椅或地面。
  if (mode!=='swim') {
    const radius=scale*(mode==='rest' ? .72 : .43)
    for (let j=Math.max(0,Math.ceil(foot-radius*sp)); j<Math.min(H,foot+radius*sp); j++) {
      const up=center+(H/2-j)/scale
      for (let i=Math.max(0,Math.ceil(cx-radius)); i<Math.min(W,cx+radius); i++) {
        const k=j*W+i
        if (Math.abs(depth[k]*sp+up*cp-y)>.085) continue
        const amount=1-((i-cx)/radius)**2-((j-foot)/(radius*sp))**2
        if (amount<=0) continue
        const f=1-.34*amount*amount, c=colors[k]
        colors[k]=((c>>16&255)*f<<16)|((c>>8&255)*f<<8)|(c&255)*f
      }
    }
  }
  const bottom=waterline==null ? foot : foot-(waterline-y)*scale*cp
  if (waterline!=null) waterRings(cx,bottom,waterline,depth,colors,night)
  for (let j=Math.max(0,Math.ceil(top)); j<Math.min(H,bottom); j++) {
    const d=front*cp+(y+(foot-j)/(scale*cp))*sp
    const v=Math.max(0,(j-top)/unit-.5), row=Math.floor(v), fy=v-row
    for (let i=x0;i<x1;i++) {
      const k=j*W+i
      if (depth[k]>=d) continue
      const u=Math.max(0,(i-left)/unit-.5), col=Math.floor(u), fx=u-col
      // 带透明度的双线性采样，避免透明边缘出现黑框。
      let a=0,r=0,g=0,b=0
      for (let n=0;n<4;n++) {
        const sx=Math.min(width-1,col+(n&1)), sy0=Math.min(height-1,row+(n>>1))
        const index=(sy0*width+sx)*4
        const weight=(n&1 ? fx : 1-fx)*(n>>1 ? fy : 1-fy)*rgba[index+3]/255
        a+=weight
        r+=rgba[index]*weight
        g+=rgba[index+1]*weight
        b+=rgba[index+2]*weight
      }
      if (!a) continue
      if (mode==='read' || mode==='chat') {
        const prop=heldProp(mode, u-width/2, v-height*.635)
        if (prop) { r=prop>>16; g=prop>>8&255; b=prop&255; a=1 }
      }
      const c=colors[k]
      r=r*(night ? .86 : 1)+(c>>16&255)*(1-a)
      g=g*(night||evening ? .91 : 1)+(c>>8&255)*(1-a)
      b=b*(evening ? .86 : 1)+(c&255)*(1-a)
      colors[k]=(Math.round(r)<<16)|(Math.round(g)<<8)|Math.round(b)
      depth[k]=d
    }
  }
}

function photo(state, active, frame) {
  const scene=composition(state,active,!!state.resident)
  const home=state.location === 'home'
  // 沙发上的原画从扶手一侧取景。自定义住客保留床与电脑桌的原视角。
  const onSofa=frame && ['read','rest','desk'].includes(scene.mode)
  let yaw=.68
  if (onSofa) yaw=[.44,1.11,1.38,.23][state.layout.sofa.angle/90]
  else if (!frame && seats.has(scene.mode)) yaw=1.12
  else if (!frame && scene.mode==='rest') yaw=.19
  cy=Math.cos(yaw)
  sy=Math.sin(yaw)
  if (home) {
    scale=130
    center=1.39
    for (const obj of scene.objects) {
      obj.pos[0]-=homeX
      obj.pos[2]-=homeZ
    }
  }
  const night=scene.period==='night', sunset=scene.period==='sunset'
  const shadow=new Float32Array(shadowSide*shadowSide), depth=new Float32Array(W*H)
  const colors=new Uint32Array(W*H), normals=new Int8Array(W*H*3)
  shadow.fill(-20)
  depth.fill(emptyDepth)
  const { lights, strips }=geometry(state,scene,shadow,depth,colors,normals,frame)
  shade(state, scene.period, shadow, depth, colors, normals, strips)
  if (frame) drawResident(frame,scene,depth,colors)
  const rgb=new Uint8ClampedArray(width*height*3)
  const base=night ? [28,36,55] : sunset ? [224,198,183] : state.palette==='lilac' ? [222,219,232] : [220,224,223]
  const halfX=home ? 5.78 : 3.45, halfZ=home ? 4.82 : 3.05
  for (let y=0; y<height; y++) for (let x=0; x<width; x++) {
    const i=(2*y)*W+2*x, k=(y*width+x)*3
    let r=0,g=0,b=0,empty=0
    for (let n=0;n<4;n++) {
      const j=i+(n&1)+(n>>1)*W, c=colors[j]
      if (depth[j]===emptyDepth) {empty++;continue}
      r+=c>>16&255; g+=c>>8&255; b+=c&255
    }
    if (empty) {
      const right=(2*x-W/2)/scale, along=((2*y-H/2)/scale-center-.52*cp)/sp
      const dx=Math.max(0,Math.abs(right*cy+along*sy-.09)-halfX), dz=Math.max(0,Math.abs(-right*sy+along*cy+.05)-halfZ)
      const dist=dx*dx+dz*dz
      const shade=(night ? .5 : 1)*(41*Math.exp(-3.1*dist)+24*Math.exp(-45*dist))
      const haze=(1-y/height)*17 + 9*Math.max(0,1-Math.abs(right)*.2)
      r+=empty*(base[0]+haze-shade); g+=empty*(base[1]+haze*.65-shade); b+=empty*(base[2]+haze*.68-shade*.83)
    }
    rgb[k]=r/4; rgb[k+1]=g/4; rgb[k+2]=b/4
  }
  // 小灯的暖色光晕。完全被家具挡住的光源不画在遮挡物前。
  for (const { pos: [x,y,z], size, lamp } of lights) {
    const front=x*sy+z*cy, cx=width/2+scale*.5*(x*cy-z*sy), cy0=height/2+scale*.5*(center-y*cp+front*sp)
    if (depth[Math.round(cy0*2)*W+Math.round(cx*2)]>front*cp+y*sp+size*.54) continue
    const radius=size*scale/2
    for (let j=Math.max(0,Math.floor(cy0-radius));j<Math.min(height,cy0+radius);j++)
      for(let i=Math.max(0,Math.floor(cx-radius));i<Math.min(width,cx+radius);i++) {
        const d=((i-cx)**2+(j-cy0)**2)/(radius*radius)
        const f=(night ? 1 : .64)*Math.exp(-d*(lamp ? 6 : 5)), k=(j*width+i)*3
        rgb[k]+=f*71; rgb[k+1]+=f*37; rgb[k+2]+=f*13
      }
  }
  return png(rgb)
}

function png(rgb) {
  const uint = n => { const b=Buffer.alloc(4); b.writeUInt32BE(n); return b }
  const chunk = (name, bytes) => {
    const data=Buffer.concat([Buffer.from(name),bytes])
    return Buffer.concat([uint(bytes.length),data,uint(crc32(data))])
  }
  const scan=Buffer.alloc((3*width+1)*height)
  for(let y=0, offset=0;y<height;y++) {
    scan[offset++]=1
    const start=3*y*width
    for(let i=start;i<start+3*width;i++) scan[offset++]=rgb[i]-(i-start>=3 ? rgb[i-3] : 0)
  }
  return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),
    chunk('IHDR',Buffer.concat([uint(width),uint(height),Buffer.from([8,2,0,0,0])])),
    chunk('IDAT',deflateSync(scan,{level:4})),chunk('IEND',Buffer.alloc(0))])
}

if (!isMainThread && workerData?.roomPhoto === true) {
  const bytes=photo(workerData.state, workerData.active, workerData.frame)
  parentPort.postMessage(bytes, [bytes.buffer])
}
