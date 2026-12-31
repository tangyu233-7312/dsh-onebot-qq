// 可选的本地 Bluebell 模型。只解析已逐段核验、贴图内嵌的作者 LOD2。
import * as THREE from 'three'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { heldProps } from './props.js'

function release(scene) {
  scene.removeFromParent()
  const resources=new Set(), images=new Set()
  scene.traverse(node=>{
    if(node.geometry) resources.add(node.geometry)
    if(node.skeleton) resources.add(node.skeleton)
    for(const mat of Array.isArray(node.material)?node.material:[node.material]) if(mat) {
      resources.add(mat)
      for(const v of Object.values(mat)) if(v?.isTexture) {
        resources.add(v)
        if(v.image?.close) images.add(v.image)
      }
    }
  })
  for(const resource of resources) resource.dispose()
  for(const image of images) image.close()
  scene.clear()
}

async function decode(meta,read,current) {
  const {bytes,step,count}=meta
  if(!Number.isSafeInteger(bytes)||bytes<=0||bytes>8*1024*1024||
    step!==524288||count!==Math.ceil(bytes/step)) throw new Error('模型版本不兼容')
  const buffer=new Uint8Array(bytes)
  let next=0
  async function take() {
   while(current()&&next<count) {
    const n=next++
    const data=await read(n)
    if(!current()) return
    if(!data?.ok || typeof data.part!=='string' || data.part.length>700000) throw new Error('模型分块不可用')
    const chunk=Uint8Array.fromBase64?Uint8Array.fromBase64(data.part):Uint8Array.from(atob(data.part),c=>c.charCodeAt(0))
    if(chunk.length!==Math.min(step,bytes-n*step)) throw new Error('模型分块不完整')
    buffer.set(chunk,n*step)
   }
  }
  await Promise.all([take(),take(),take()])
  if(!current())return
  const manager=new THREE.LoadingManager()
  manager.setURLModifier(url=>{
    if(!url.startsWith('blob:')) throw new Error('模型不支持外链')
    return url
  })
  const gltf=await new GLTFLoader(manager).parseAsync(buffer.buffer,'')
  if(!current()) { release(gltf.scene); return }
  return gltf.scene
}

function resident(scene) {
  const joints=new Map(),faces=[],hair=[]
  const delta=new THREE.Quaternion(), angles=new THREE.Euler()
  scene.updateMatrixWorld(true)
  scene.traverse(node=>{
    if(node.isBone) {
      const parent=node.parent.getWorldQuaternion(new THREE.Quaternion())
      joints.set(node.userData.name||node.name,{node,parent,inverse:parent.clone().invert(),rest:node.quaternion.clone()})
    }
    if(node.isMesh) {
      node.userData.selectId='host'
      if(/^(03|04) Hair/.test(node.userData.name||node.name)) hair.push(node.geometry.attributes.position)
      node.castShadow=true
      node.receiveShadow=false
      // 活动范围很小。避免每次切换姿态都遍历蒙皮顶点计算包围盒。
      node.frustumCulled=false
      if(node.morphTargetDictionary?.Blink!=null) faces.push(node)
    }
  })
  const head=joints.get('Head')?.node
  if(!head||!faces.length) throw new Error('住客缺少头部或表情')
  if(!['Middle1.L','Middle1.R','Thumb2.L','Thumb2.R'].every(key=>joints.has(key))) throw new Error('住客缺少手部骨骼')
  const scale=1.40
  scene.scale.setScalar(scale)
  const leftGrip=new THREE.Vector3(),rightGrip=new THREE.Vector3(),thumb=new THREE.Vector3()
  const atFace=new THREE.Vector3(), direction=new THREE.Vector3(), center=new THREE.Vector3()
  const sides=[-1,1].map(side=>{
    const key=side===1?'.L':'.R'
    const joint=name=>joints.get(name+key)
    return {side,thigh:joint('Thigh'),shin:joint('Shin'),foot:joint('Foot'),
      upper:joint('UpperArm'),lower:joint('Forearm'),middle:joint('Middle1'),thumb:joint('Thumb2'),
      fingers:['Index2','Index3','Middle2','Middle3','Ring2','Ring3','Little2','Little3'].map(joint),
      hair:['Curl','Wave0','Wave1','Wave2','Wave3'].map(name=>joints.get(name+key+'1'))}
  })
  const flukes=['Fluke1','Fluke2','Fluke3','Fluke4'].map(name=>joints.get(name))
  const crown=joints.get('Head'),chest=joints.get('Chest')
  let activity, props,restHair
  // 长发只在卧姿切换时压到床面，醒来逐点复原原始深度。只缓存两组头发的 Z 轴。
  function fitHair(sleep) {
    if(!sleep&&!restHair)return
    if(sleep)restHair=hair.map(p=>new Float32Array(p.count))
    for(let m=0;m<hair.length;m++){
      const p=hair[m],z=restHair[m]
      for(let i=0;i<p.count;i++){
        if(!sleep){p.setZ(i,z[i]);continue}
        z[i]=p.getZ(i)
        if(z[i]<-.10) {
          const depth=.079+.04*THREE.MathUtils.smoothstep(Math.abs(p.getX(i)),.25,.38)
          p.setZ(i,-.10+depth*Math.tanh((z[i]+.10)/depth))
        }
      }
      p.needsUpdate=true
    }
    if(!sleep)restHair=null
  }
  // 道具直接沿指骨父链变换到模型空间，不重复更新整条世界矩阵、再求逆。
  function anchor(joint,point) {
    point.set(0,0,0)
    for(let node=joint.node;node!==scene;node=node.parent){
      point.multiply(node.scale).applyQuaternion(node.quaternion).add(node.position)
    }
    return point
  }
  function grip(side,point) {
    anchor(side.middle,point).lerp(anchor(side.thumb,thumb),.44)
  }
  function rotate(joint,x,y=0,z=0) {
    if(!joint) return
    // 轴来自模型空间，各关节都有自己的初始朝向。
    delta.setFromEuler(angles.set(x,y,z,'YXZ'))
    joint.node.quaternion.copy(joint.inverse).multiply(delta).multiply(joint.parent).multiply(joint.rest)
  }
  // Bluebell 的大腿、小腿静止长度分别为 .0827、.0869，踝关节高 .0454。
  // 按脚掌落点解析两节腿的角度，支撑脚保持平放，摆动脚先收膝再落下。
  function walkLeg(limb,stride,phase,envelope,climb,bob) {
    const side=limb.side
    const wave=side*stride*(climb||1), swing=Math.max(0,wave)
    const z=-side*.069*Math.cos(phase)*envelope
    const y=.1688+bob/scale-(climb?.066:.033)*swing*swing*envelope
    const d2=y*y+z*z
    const bend=Math.acos(THREE.MathUtils.clamp((d2-.0827**2-.0869**2)/(2*.0827*.0869),-1,1))
    const upper=.103-Math.atan2(z,y)-Math.atan2(.0869*Math.sin(bend),.0827+.0869*Math.cos(bend))
    const lower=bend-.201
    rotate(limb.thigh,upper)
    rotate(limb.shin,lower)
    rotate(limb.foot,-upper-lower)
  }
  function tick(base,mode,t,stride=0,climb=0,expression,phase=0,envelope=0) {
    const sleep=mode==='rest',swim=mode==='swim',desk=mode==='desk'||mode==='paint'
    const read=mode==='read',chat=mode==='chat',paint=mode==='paint',cook=mode==='kitchen'
    const seated=desk||read,song=mode==='sing',cat=mode==='cat',garden=mode==='garden'
    const breath=Math.sin(t*2.02),look=Math.sin(t*.84)
    const moving=!!envelope, gait=stride*envelope
    if(activity!==mode) {
      fitHair(sleep)
      // 卧姿下把尾鳍收在腰侧。四个关节角按床垫和被面实测离线求得，
      // 只在进入睡姿时写入，运行中不做逐顶点碰撞检测。
      if(sleep) {
        rotate(flukes[0],-.323,.008,-.339)
        rotate(flukes[1],.011,-.841,.003)
        rotate(flukes[2],.325,0,.305)
        rotate(flukes[3],.065,.584,.136)
      }
      activity=mode
      if(props) release(props.group)
      props=heldProps(mode)
      if(props) scene.add(props.group)
      for(const panel of ['00','01','09']) rotate(joints.get('Skirt'+panel+'_1'),read?-.13:desk?.13:0)
      for(const limb of sides) {
        const bend=props&&(!(song||cat)||limb.side===1)?-.42*limb.side:0
        for(const finger of limb.fingers)rotate(finger,0,bend)
      }
    }
    const stroke=Math.sin(t*2.55),sweep=Math.cos(t*2.55)
    const bob=-.022*envelope*(1-stride*stride)
    scene.position.copy(base.position)
    scene.rotation.set(sleep?-Math.PI/2:swim?.57+.045*sweep:0,base.rotation.y,swim?.066*stroke:0,'YXZ')
    if(seated) scene.position.y-=desk?.091:.082
    if(read) scene.position.z-=.132
    if(desk) scene.position.z-=.021
    if(cook) scene.position.z+=.074
    if(sleep){scene.position.y+=.20;scene.position.z+=.137}
    if(swim) scene.position.y+=.094
    if(moving) scene.position.y+=bob-(climb?.04:.019)*Math.abs(stride)
    const nod=read||chat||cook||cat?.159:garden?.21+.073*Math.sin(t*1.46):paint?.127:desk?.059:0
    rotate(crown,sleep?.082:swim?-.564-.046*sweep:nod+.017*breath,
      sleep?.018*look:read?.082*Math.sin(t*1.55):.049*look-.023*gait,song?.068*Math.sin(t*3):swim?-.044*stroke:.015*Math.sin(t))
    rotate(chest,desk?.032+.012*breath:garden?.051+.033*Math.sin(t*1.46):.009*breath,
      swim?.107*stroke:.036*gait,swim?.032*sweep:.012*gait)
    if(!sleep) for(let i=0;i<4;i++) {
      const wag=Math.sin(t*(swim?3.24:1.9)-.52*i)
      const tilt=swim?.13*wag+.044:seated?(i===0?.34:.018*wag):i===0?.071+.014*wag:.022*wag
      rotate(flukes[i],tilt,(i===0?(seated?-.505:swim?-.14:-.18):0)+(swim?.087:.024)*Math.cos(t*2.15-.41*i))
    }
    for(let s=0;s<2;s++) {
      const limb=sides[s],side=limb.side,step=side*gait
      if(moving) walkLeg(limb,stride,phase,envelope,climb,bob)
      else {
        rotate(limb.thigh,seated?-1.16:swim?.16*side*stroke:0)
        rotate(limb.shin,seated?.845:swim?.28+.20*side*sweep:0)
        rotate(limb.foot,seated?.124:swim?.41:0)
      }
      let reach=.28*step,turn=0,elbow=0,inward=0
      const left=side===1
      if(read) { reach=-.22+.019*breath; elbow=-.18 }
      else if(chat) { reach=-.28+.014*Math.sin(t*5+side); turn=.20; elbow=-.14; inward=.32 }
      else if(paint) {
        reach=left?-.39:-.42-.043*Math.cos(5*t)
        elbow=left?-.21:-.22
        if(!left){turn=.11+.087*Math.sin(t*3);inward=.25}
      } else if(desk) {
        const tap=Math.sin(8*t+side*1.59)
        reach=-.384+.043*tap
        turn=.037*Math.cos(t*3.6+side)
        rotate(limb.fingers[0],.20*Math.max(0,tap))
        rotate(limb.fingers[2],.12*Math.max(0,-tap))
      }
      else if(cook) {
        reach=left?-.39+.03*Math.sin(t*3):-.13
        turn=left?.12-.071*Math.cos(t*3):.08
        elbow=left?-.16:-.09
        inward=left?.2:.09
      } else if(song&&left) { reach=-.35+.037*breath; turn=.16; elbow=-.16; inward=.15 }
      else if(cat&&left) { reach=-.29+.082*Math.sin(t*3); turn=.09-.13*Math.sin(t*2); elbow=-.12; inward=.16 }
      else if(garden) { reach=-.25+.054*Math.sin(t*1.46); elbow=-.13; turn=.061; inward=.073 }
      else if(swim) { reach=-.65-.57*side*stroke; turn=-.35-.22*sweep*side; elbow=-.26+.17*side*sweep }
      rotate(limb.upper,reach,-side*turn,side*(swim?.53+.38*side*sweep:song&&!left?.10+.07*breath:.02*breath))
      rotate(limb.lower,elbow,-side*inward)
      for(let i=0;i<limb.hair.length;i++) {
        const wave=Math.sin(t*2.32-i*.32+side)
        rotate(limb.hair[i],sleep?0:swim?.067*wave:.029*step+.013*wave,.025*wave+.02*step)
      }
    }
    if(props) {
      grip(sides[1],leftGrip)
      grip(sides[0],rightGrip)
      props.tick(leftGrip,rightGrip,t)
    }
    const automatic=!expression||expression==='auto'
    const face=automatic?(sleep?'EyesClosed':song||cat?'Smile':''):expression
    const blink=automatic&&!sleep?Math.max(0,1-Math.min(Math.abs(t%4.82-4.69),Math.abs(t%11.21-11.08))/.115):0
    for(const mesh of faces) {
      const index=mesh.morphTargetDictionary,weights=mesh.morphTargetInfluences
      weights.fill(0)
      if(Object.hasOwn(index,face)) weights[index[face]]=1
      if(blink) weights[index.Blink]=blink
      if(automatic&&song&&index.A!=null) weights[index.A]=.24+.17*Math.sin(t*9)
      if(automatic&&mode==='talk'&&index.A!=null) weights[index.A]=.29*Math.max(0,Math.sin(t*1.9)+.58)*Math.abs(Math.sin(t*8))
    }
  }
  return {
    tick,focus:()=>scene.localToWorld(center.set(0,.397,0)),
    face:()=>({point:head.localToWorld(atFace.set(0,.1093,.1622)),direction:head.getWorldDirection(direction)}),
    dispose:()=>release(scene),
  }
}

export async function makeBluebell(root,hooks,meta,current) {
  const scene=await decode(meta,hooks.loadPart,current)
  if(!scene)return
  try {
    if(!current()){release(scene);return}
    const model=resident(scene)
    await hooks.warmModel?.(scene,current)
    if(!current()){model.dispose();return}
    root.add(scene)
    return model
  } catch(error) { release(scene);throw error }
}
