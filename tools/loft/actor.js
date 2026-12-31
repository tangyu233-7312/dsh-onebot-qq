// 公寓住客只读取本实例随视图交付的图元和配色。模型按关节合批，动画不逐帧重建几何。
import * as THREE from 'three'
import { Nav } from './nav.js'
import { makeMotion } from './sprites.js'
import { makeBluebell } from './bluebell.js'
import { POOL, TERRACE } from './terrace.js'
import { makeWake } from './wake.js'

const pi = Math.PI
const v3 = (...p) => new THREE.Vector3(...p)
const propMode = { phone: 'chat', book: 'read', mic: 'sing', brush: 'paint' }
// 坐标为家具实际支撑面（沙发和床包含软垫），朝向以 +Z 为正面。
const spots = {
  walk: [8.28, .015, 3.43, .46], sing: [8.24, .015, 3.15, .46],
  chat: [9.25, .015, 2.285, .46], cat: [8.14, .015, 3.644, -.404],
  read: [10.72, .489, 4.45, pi-.23], rest: [1.3, .721, 4.072, 0],
  desk: [3.98, .522, 1.429, pi], paint: [3.98, .522, 1.429, pi],
  kitchen: [6.908, .014, 7.388, pi+.415], garden: [14.53, 0, 12.23, .43],
  swim: [15.20, -.64, 9.01, .235],
}
// 原画自带笔记本、画具和锅。选宽敞的支撑面，不再把随身道具叠到桌面设备上。
const illustrated = {
  desk:[10.54,.493,4.44,pi+.32], rest:[10.02,.497,4.52,pi-.4],
  read:[10.79,.493,4.44,pi-.23], paint:[3.73,.022,3.61,.56],
  kitchen:[7.33,.014,7.58,.21], garden:[14.53,0,12.23,.65],
}
const surfaces = {
  bed: [1.934, .661, 5.239, .301, .71],
  desk: [4.813, .81, .937, -.228, .535],
  shelf: [7.634, 1.365, 6.003, 0, .526],
  sofa: [11.737, .486, 4.435, pi-.323, .73],
  table: [10.869, .351, 3.079, .274, .566],
  stool: [7.861, 2.951, 6.003, pi-.21, .664],
  window: [10.312, .356, .939, .231, .607],
}

// 导航只在第一次点击地面时建立。上下层通过楼梯平台连通，泳池不是可步行地面。
const lower=[14.66,.93,0], upper=[14.66,5.167,1]
const smooth = t => t*t*(3-2*t)
const turnTo = (a,b,t) => a+Math.atan2(Math.sin(b-a),Math.cos(b-a))*smooth(t)
function floor(x,z,up) {
  if(up) return 2.6
  if (x>=7.68 && x<=13.47 && z>=1.44 && z<=5.23) return .015
  if (x>=6.48 && x<=8.51 && z>=7.049 && z<=7.634) return .014
  if (Math.hypot(x-3.9,z-3.6)<1.25) return .022
  return 0
}
function navigation(scene,root,objects) {
  const room = { updateMatrixWorld: () => scene.updateMatrixWorld(true), traverse(visit) {
    for (const obj of objects || scene.children) if (obj!==root) obj.traverse(visit)
  } }
  return new Nav(room, { W:TERRACE.right, D:TERRACE.back, radius:.36,
    levels:[{x0:0,x1:TERRACE.right,z0:0,z1:TERRACE.back,y0:.076,y1:1.395},
      {x0:6,x1:15.52,z0:4.58,z1:6.72,y0:2.65,y1:4.0}],
    blocked:[[
      {x0:POOL.x,x1:POOL.right,z0:POOL.z,z1:POOL.back}, {x0:0,x1:TERRACE.x,z0:10,z1:TERRACE.back},
      {x0:15.6,x1:17.22,z0:0,z1:6.19}, {x0:14.14,x1:15.18,z0:1.47,z1:4.58},
      {x0:7.647,x1:8.028,z0:4.155,z1:4.548},
    ],[{x0:6,x1:15.6,z0:4.47,z1:4.583}]] })
}

// 预计算每段转向、步数和时长，楼梯按真实踏面高度交替抬脚。
function course(points, facing, loop=false) {
  const frames=[]
  let duration=0, yaw=facing
  for(let i=0;i<points.length;i++) {
    const [x,z,level=0,pause=0,height]=points[i], next=points[i+1]
    const [bx,bz,up=0]=next || points[i]
    const length=Math.hypot(bx-x,bz-z)
    const angle=length>.001 ? Math.atan2(bx-x,bz-z) : loop ? facing : yaw
    const turn=Math.abs(Math.atan2(Math.sin(angle-yaw),Math.cos(angle-yaw)))*.228
    const stairs=up!==level
    const seconds=length/(stairs ? .465 : .655)
    const start=duration+pause, move=start+turn
    duration=move+seconds
    frames.push({x,z,level,height,bx,bz,angle,yaw,stairs,start,move,end:duration,steps:Math.max(2,Math.round(length/.25))})
    yaw=angle
  }
  return elapsed => {
    const t=loop ? elapsed%duration : elapsed
    const f=frames.find(frame=>t<frame.end) || frames.at(-1)
    if(t<f.move || f.move===f.end) {
      const ratio=t<=f.start || f.start===f.move ? 0 : (t-f.start)/(f.move-f.start)
      return [f.x,f.height ?? floor(f.x,f.z,f.level),f.z,turnTo(f.yaw,f.angle,ratio)]
    }
    const progress=(t-f.move)/(f.end-f.move)
    const x=f.x+(f.bx-f.x)*progress, z=f.z+(f.bz-f.z)*progress
    if (f.stairs) {
      const k=Math.min(14,Math.max(0,(z-1.47)*14/(4.58-1.47)+.5))
      const rise=Math.floor(k)+smooth(k%1)
      const blend=smooth(Math.min(1,Math.min(k,14-k)*2))
      return [x,2.6*rise/14,z,f.angle,Math.sin(k*pi)*blend,f.level ? -1 : 1,k*pi,blend]
    }
    const phase=progress*f.steps*pi,blend=smooth(Math.min(1,2*f.steps*Math.min(progress,1-progress)))
    return [x,floor(x,z,f.level),z,f.angle,Math.sin(phase)*blend,0,phase,blend]
  }
}

const stroll=course([[8.28,3.43,0,3.4],[7.461,2.903],[5.186,2.903],[3.625,3.276,0,3.4],
  [5.186,2.903],[7.461,2.903],[8.805,1.909],[9.12,2.188],[8.28,3.43]],spots.walk[3],true)
const upstairs=course([[...lower,1.4],upper,[14.574,5.801,1],[13.437,5.864,1,2.5],
  [14.574,5.801,1],upper,lower],0,true)

function plan(nav, from, point) {
  if (![point?.x,point?.y,point?.z].every(Number.isFinite)) return
  const {x,y,z}=point
  const level=y>1.3 ? 1 : 0
  if(Math.abs(y-level*2.6)>.082 || !nav.free(level,x,z)) return
  const steps=[[from.x,from.z,from.y>=2.5?1:0]]
  function connect([bx,bz,lvl]) {
    const [ax,az]=steps.at(-1)
    const path=nav.find(lvl,ax,az,bx,bz)
    if(!path) return false
    for(const [u,v] of path) steps.push([u,v,lvl])
    return true
  }
  if(from.y>.095 && from.y<2.5) {
    // 在楼梯中央改目的地时，先沿当前踏步去目标层的平台，不从楼梯侧面跳出。
    steps[0]=[from.x,from.z,1-level,0,from.y]
    steps.push(level?upper:lower)
  } else if(level!==steps[0][2]) {
    if(!connect(level?lower:upper)) return
    steps.push(level?upper:lower)
  }
  if(connect([x,z,level])) return steps
}

function group(parent, name, x=0, y=0, z=0) {
  const node = new THREE.Group()
  node.name = name
  node.position.set(x,y,z)
  parent.add(node)
  return node
}

// 图元使用百分制顶点，尺寸为整长。旋转按本地 Z、X、Y，法线用逆转置。
// 镜像零件和两侧箱面有不同顶点绕序，按外法线统一前面，防止单面材质出现缺口。
function combine(shapes, pieces, paint, tint, pivot) {
  const size=pieces.reduce((sum,p)=>sum+shapes[p[0]].length/2,0)
  const xyz=new Float32Array(size), normals=new Float32Array(size), rgb=new Float32Array(size)
  let cursor=0
  const rot=new THREE.Quaternion(), point=v3(), a=v3(), b=v3(), c=v3(), n=v3()
  const color=new THREE.Color()
  for (const [shape,x,y,z,w,h,d,surface,rz=0,ry=0,rx=0] of pieces) {
    const raw=shapes[shape]
    color.setHex(surface==='tint' ? tint : paint[surface] ?? surface)
    rot.setFromEuler(new THREE.Euler(rx,ry,rz,'YXZ'))
    for(let i=0;i<raw.length;i+=18) {
      const start=cursor
      for(let j=i;j<i+18;j+=6) {
        point.set(raw[j]*w/200,raw[j+1]*h/200,raw[j+2]*d/200).applyQuaternion(rot)
        point.x+=x; point.y+=y; point.z+=z
        point.sub(pivot).toArray(xyz,cursor)
        point.set(raw[j+3]/w,raw[j+4]/h,raw[j+5]/d).normalize().applyQuaternion(rot).toArray(normals,cursor)
        color.toArray(rgb,cursor)
        cursor+=3
      }
      a.fromArray(xyz,start); b.fromArray(xyz,start+3); c.fromArray(xyz,start+6)
      n.fromArray(normals,start)
      const cross=b.sub(a).cross(c.sub(a))
      if (cross.lengthSq()<1e-20) { cursor=start; continue }
      if (cross.dot(n)<0) {
        for (const arr of [xyz,normals]) for(let k=start;k<start+3;k++) {
          const temp=arr[k+3]; arr[k+3]=arr[k+6]; arr[k+6]=temp
        }
      }
    }
  }
  const geo=new THREE.BufferGeometry()
  for(const [key,array] of [['position',xyz],['normal',normals],['color',rgb]])
    geo.setAttribute(key,new THREE.BufferAttribute(array.subarray(0,cursor),3))
  geo.computeBoundingBox()
  geo.computeBoundingSphere()
  return geo
}

// 眼皮以实际眼睛的中心和最前端为基准。用户自制的简单模型也能闭眼。
function lids(eyes) {
  const parts=[]
  for(const s of [-1,1]) {
    const half=eyes.filter(p=>Math.sign(p[1])===s)
    if(!half.length) continue
    const [,x,y,,w,,, , ,ry=0]=half.reduce((a,b)=>a[4]*a[5]>b[4]*b[5]?a:b)
    const z=Math.max(...half.map(p=>p[3]+p[6]*.366))
    for(let i=-2;i<=2;i++) {
      const offset=w*i*.177
      parts.push(['ball',x+offset,y-.006+offset*offset*.92,z-offset*Math.sin(ry),
        w*.273,.018,.021,0x252343,1.65*offset,ry])
    }
  }
  return parts
}

function release(node) {
  node.removeFromParent()
  node.traverse(child=>child.geometry?.dispose())
  node.clear()
}

function buildActor(root, art, parts, id, paint, tint, mat) {
  const host=id==='host', cat=id==='cat'
  const base=group(root,id), rig=group(base,'rig')
  const head=group(rig,'head',0,.91,0)
  const joints={ body:rig, head }
  const buckets=new Map()
  for(const part of parts) {
    let key=part[11] || 'body'
    if(host) {
      if (key==='hair' || key==='body' && part[2]>.924) key='head'
    } else key=cat && key==='tail' ? 'tail' : 'body'
    if(!buckets.has(key)) buckets.set(key,[])
    buckets.get(key).push(part)
  }
  const eyes=buckets.get('eyes') || []
  if(eyes.length) buckets.set('closed',lids(eyes))
  const eyeCenter=eyes.length ? v3(0,eyes.reduce((s,p)=>s+p[2],0)/eyes.length-.91,
    Math.max(...eyes.map(p=>p[3]))) : v3(0,.29,.45)
  const origins={ armL:[-.266,.86,0],armR:[.266,.86,0],legL:[-.133,.446,0],legR:[.133,.446,0],tail:[.17,.2,-.22] }
  const bounds=new THREE.Box3()
  let hem=.42
  for(const [key,pieces] of buckets) {
    if (!pieces.length) continue
    const eye=key==='eyes' || key==='closed'
    const node=joints[key] ??= group(eye ? head : rig,key,...(origins[key] || []))
    const pivot=eye ? head.position : node.position
    const geometry=combine(art.shapes,pieces,paint,tint,pivot)
    const object=new THREE.Mesh(geometry,mat)
    object.castShadow=true
    object.receiveShadow=true
    object.userData.selectId=id
    node.add(object)
    if(!(key in propMode)) bounds.union(geometry.boundingBox.clone().translate(pivot))
    if(key==='body') hem=Math.max(.18,Math.min(.427,geometry.boundingBox.min.y))
  }
  if(bounds.isEmpty()) bounds.set(v3(0,0,0),v3(0,2.1,0))
  const scale=host ? Math.min(1,1.4/Math.max(.25,bounds.max.y-bounds.min.y)) : cat ? .69 : 1
  base.scale.setScalar(scale)
  rig.position.y=-bounds.min.y
  return { base,rig,joints,eyeCenter,hem,feet:bounds.min.y }
}

// 大裙摆需要更宽的被面，保留外沿垂坠。只在切换住客和睡姿时改网格。
function fitCover(duvet) {
  const p=duvet?.geometry?.attributes?.position
  if(!p) return () => {}
  const old=p.array.slice()
  function changed() {
    p.needsUpdate=true
    duvet.geometry.computeVertexNormals()
    duvet.geometry.computeBoundingSphere()
  }
  let last
  return detailed => {
    if(detailed===last) return
    last=detailed
    p.array.set(old)
    if(detailed!==undefined)for(let i=0;i<p.count;i++) {
      if(p.getY(i)<.5) continue
      const x=p.getX(i)-1.3, z=p.getZ(i)-3.58
      const cover=detailed ? .671*Math.exp(-((x/.622)**4+((z-.346)/.62)**4))
        : .502*Math.exp(-((x/.552)**2+(z/.839)**2))
      p.setY(i,Math.max(p.getY(i),.61+cover+.013*Math.cos(18*x)))
      if(detailed) p.setZ(i,p.getZ(i)+.116*Math.exp(-((z/.4)**2+(x/.7)**2)))
    }
    changed()
  }
}

function pose(actor,mode,t,position,isArt) {
  const {base,rig,joints:j,hem,feet}=actor
  const asleep=mode==='rest', pool=mode==='swim', reading=mode==='read'
  const typing=mode==='desk'||mode==='paint', seated=typing||reading
  const [x,y,z,yaw,stride=0,climb=0]=position || (isArt&&illustrated[mode]) || spots[mode] || spots.chat
  const breath=Math.sin(t*2.03), stroke=Math.sin(t*1.18)
  const step=stride*.465
  base.position.set(x,y,z)
  base.rotation.y=yaw
  rig.position.set(0,seated ? -hem : -feet,0)
  rig.rotation.x=asleep ? -pi/2 : 0
  if(pool) {
    // 避开左侧台阶，沿椭圆切线转身。水位和泳池边界统一取自露台。
    const lap=t*.58
    base.position.x+=.52*Math.sin(lap)
    base.position.z+=.39*Math.cos(lap)
    base.position.y+=.021*Math.sin(t*2.36)
    base.rotation.y=Math.atan2(.52*Math.cos(lap),-.39*Math.sin(lap))
    rig.rotation.x=.205
  }
  base.position.y+=(climb ? .04 : .019)*Math.abs(stride)
  if(!actor.custom)return
  const blink=asleep || t%4.91>4.767 || (t+2.2)%9.82>9.722
  if(j.eyes) j.eyes.visible=!blink
  if(j.closed) j.closed.visible=blink
  const glance=mode==='chat'||reading||mode==='kitchen'||mode==='garden'||mode==='cat'
  j.head.position.set(0,.91+.008*breath,asleep ? .315 : 0)
  j.head.rotation.set(asleep ? .364 : pool ? -.238 : (glance ? .168 : 0)+.022*breath,
    asleep ? -.108 : .096*Math.sin(t*.71),mode==='sing' ? .065*Math.sin(t*3) : 0,'YXZ')
  for (const [key,action] of Object.entries(propMode)) if(j[key]) j[key].visible=mode===action
  for(const side of [-1,1]) {
    const arm=side===1 ? j.armR : j.armL, leg=side===1 ? j.legR : j.legL
    if(leg) {
      leg.rotation.x=seated ? -1.169 : pool ? .358*side*stroke : -side*step
      leg.position.y=.446+climb*side*stride*.148
    }
    if(!arm) continue
    let rx=side*step, rz=0
    if(mode==='chat') { rx=-1.146; rz=-side*.65 }
    if(reading) { rx=-.961; rz=-side*.453 }
    if(typing) { rx=-1.156+.069*Math.sin(t*7+side); rz=-side*.228 }
    if(mode==='sing') { rx=side===1 ? -1.197 : -.23-.216*Math.cos(t*2); rz=side===1 ? -.644 : -.191 }
    if(mode==='kitchen') { rx=-1.052+.193*Math.sin(t*3+side); rz=-side*.12 }
    if(mode==='garden'||mode==='cat') { rx=side===1 ? -.614+.178*Math.sin(2*t) : -.158; rz=-side*.112 }
    if(pool) { rx=-.92+.448*Math.cos(t*2.36); rz=side*(.697+.43*Math.sin(t*2.36)) }
    arm.rotation.set(rx,0,rz,'YXZ')
  }
}

export function createActors(scene,art,hooks={}) {
  const root=group(scene,'apartment-residents')
  let sprite=null, model=null, liveKey='',wanted='',epoch=0,firstFrame=null
  let expression='auto',desiredMode='',faceCamera=false,wake
  const restore=()=>{ sprite?.dispose(); model?.dispose(); sprite=model=null }
  function activate(next) {
    if(mode!==next){mode=next;origin=now;journey=null}
  }
  // 展示的角色、动作、站位和被褥一起交接。加载或失败时不提前移除上一位。
  async function change(view) {
    const target=view.bluebell?'model':view.motion?'art':view.model?'custom':'empty'
    const key=target==='art'?target+'/'+view.motion+'/'+view.world.mode:target
    const next=view.world.mode,request=key+'/'+(view.retry||0)
    expression=view.expression||'auto'
    faceCamera=!!view.settings?.faceCamera
    desiredMode=next
    if(request===wanted&&key!==liveKey)return
    if(request===wanted&&key===liveKey){activate(next);return}
    wanted=request
    const version=++epoch,current=()=>!done&&version===epoch
    firstFrame=null
    hooks.motionState?.(target==='art'?'loading':'off')
    hooks.modelState?.(target==='model'?'loading':'off')
    const signal=target==='art'?hooks.motionState:target==='model'?hooks.modelState:null
    if(key===liveKey){activate(next);firstFrame=signal;return}
    let incoming
    try {
      if(target==='art')incoming=await makeMotion(root,hooks,view.motion,()=>current()||(!done&&!!incoming&&sprite===incoming))
      if(target==='model')incoming=await makeBluebell(root,hooks,view.bluebell,current)
      if(!current()){incoming?.dispose();return}
      if(signal&&!incoming)throw new Error('住客加载失败')
      restore()
      if(target==='art')sprite=incoming
      if(target==='model')model=incoming
      liveKey=key
      activate(desiredMode)
      firstFrame=signal
      hooks.redraw?.()
    } catch {
      if(!current())return
      signal?.('error')
      hooks.hint?.('素材未能载入，已保留原画面。请在住客页重试。')
      hooks.redraw?.()
    }
  }
  const mat=new THREE.MeshStandardMaterial({ vertexColors:true,roughness:.72,metalness:0 })
  const fitBlanket=fitCover(hooks.duvet)
  const gifts=new Map()
  let nav, journey, departed
  let host, cat, signature='', mode='', origin=0, now=0, pets=0, petTime=-10, done=false
  function update(view) {
    if(done) return
    const { scene:state, paint={}, world }=view
    change(view)
    const key=JSON.stringify([view.model,paint.coat,paint.quilt])
    if(!host || signature!==key && (view.model || liveKey!=='custom')) {
      if(host) release(host.base)
      host=buildActor(root,art,view.model || [],'host',paint,null,mat)
      host.custom=!!view.model
      signature=key
    }
    if(state.cat?.visible) {
      if(!cat) cat=buildActor(root,art,art.models.cat,'cat',paint,null,mat)
      else if(state.cat.pets>pets) petTime=now
      pets=state.cat.pets
    } else if(cat) { release(cat.base); cat=null }
    const seen=new Set()
    for(const gift of state.gifts || []) {
      const at=surfaces[gift.place], parts=art.models[gift.kind]
      if(!at || !parts || gift.place==='box') continue
      seen.add(gift.id)
      const color=world.objects.find(obj=>obj.id===gift.id)?.tint ?? 0xffefd8
      const prev=gifts.get(gift.id)
      let item=prev?.item
      if(!item || prev.color!==color || prev.kind!==gift.kind) {
        if(item) release(item.base)
        item=buildActor(root,art,parts,gift.id,paint,color,mat)
        gifts.set(gift.id,{item,color,kind:gift.kind})
      }
      item.base.position.set(at[0],at[1],at[2])
      item.base.rotation.y=at[3]
      item.base.scale.setScalar(at[4])
    }
    for (const [id,row] of gifts) if(!seen.has(id)) { release(row.item.base); gifts.delete(id) }
    tick(now)
  }
  function tick(t) {
    if(done||!host) return
    now=t
    const move=journey || (mode==='walk'?stroll:mode==='loft'?upstairs:null)
    const position=move?.(t-(journey?departed:origin))
    pose(host,mode,t-origin,position,!!sprite)
    host.base.visible=liveKey==='custom'
    model?.tick(host.base,mode,t-origin,position?.[4],position?.[5],expression,position?.[6]||0,position?.[7]||0)
    if(mode==='rest') fitBlanket(!!model)
    sprite?.tick(t,host.base.position,mode,host.base.rotation.y)
    if(mode==='swim'&&(model||sprite||host.base.visible)) {
      wake??=makeWake(root)
      wake.update(host.base.position,t-origin)
    } else if(wake) wake.hide()
    if(cat) {
      cat.base.visible=!(sprite&&mode==='cat')
      const pet=Math.max(0,1-(t-petTime)/1.55)
      cat.base.position.set(7.834,.015+.074*pet*Math.abs(Math.sin((t-petTime)*6)),4.341)
      cat.base.rotation.y=mode==='cat' ? 2.732 : .476+.162*Math.sin(.8*t)
      cat.rig.scale.y=1+.018*Math.sin(2.2*t)
      cat.rig.rotation.z=pet*.156*Math.sin(t*5)
      if(cat.joints.tail) cat.joints.tail.rotation.y=.55*Math.sin(t*(3+pet))
    }
    root.updateMatrixWorld(true)
  }
  function focus() {
    if(model) return model.focus()
    if(sprite) return sprite.point(.46)
    return host ? host.rig.localToWorld(v3(0,.847,0)) : v3(8.28,.58,3.43)
  }
  function catFocus() {
    if((sprite&&mode==='cat')) return sprite.point(.44)
    return cat?.rig.localToWorld(v3(0,.342,.07)) ?? null
  }
  function walkTo(point) {
    if(done || !host || !['walk','loft'].includes(mode)) return false
    nav ??= navigation(scene,root,hooks.roomMeshes)
    const steps=plan(nav,host.base.position,point)
    if(!steps) return false
    journey=course(steps,host.base.rotation.y)
    departed=now
    return true
  }
  function face() {
    if(model) return model.face()
    if(!host) return null
    if(sprite) {
      const direction=['read','rest','desk'].includes(mode) ? v3(-.39,.29,-1) : v3(.35,.18,1)
      return {point:sprite.point(.68),direction}
    }
    const head=host.joints.head
    return { point:head.localToWorld(host.eyeCenter.clone()), direction:head.getWorldDirection(v3()) }
  }
  function pick(raycaster) {
    if(done) return false
    const visible=[]
    root.traverseVisible(o=>{ if(o.isMesh) visible.push(o) })
    const hit=raycaster.intersectObjects(visible,false)[0]
    if(!hit) return false
    hooks.select?.(hit.object.userData.selectId)
    return true
  }
  function destroy() {
    if(done) return
    done=true
    wake?.dispose()
    restore()
    release(root)
    mat.dispose()
    fitBlanket()
    host=cat=nav=journey=null
    gifts.clear()
  }
  return { update,tick,destroy,focus,face,pick,catFocus,walkTo,
    get illustrated(){return !!sprite},
    align(camera) { sprite?.align(camera,faceCamera) },
    drawMask(renderer,camera) { sprite?.drawMask(renderer,camera) },
    get covered(){return mode==='rest'&&!!(model||host?.base.visible)},
    get activity(){return mode},
    rendered(){if(firstFrame){const notify=firstFrame;firstFrame=null;notify('ready')}},
  }
}
