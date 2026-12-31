// 道具尺寸和握点均为 Bluebell 骨架的本地单位。每件刚体合成一次绘制，不用外部贴图。
import * as THREE from 'three'
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js'
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js'

const gold=0xf2c16c, ink=0x1f2745, paper=0xfff3d9, teal=0x257780, rose=0xc95152
const vec=(...v)=>new THREE.Vector3(...v)

function parts() {
  const list=[]
  const add=(shape,color,x,y,z,rz=0)=>{
    const g=shape.index?shape.toNonIndexed():shape
    const rgb=new THREE.Color(color), n=g.attributes.position.count
    const colors=new THREE.BufferAttribute(new Float32Array(n*3),3)
    for(let i=0;i<n;i++) colors.setXYZ(i,rgb.r,rgb.g,rgb.b)
    g.setAttribute('color',colors)
    g.rotateZ(rz).translate(x,y,z)
    list.push(g)
    return g
  }
  const box=(color,x,y,z,w,h,d,r=0,rz=0)=>add(r?new RoundedBoxGeometry(w,h,d,1,r):new THREE.BoxGeometry(w,h,d),color,x,y,z,rz)
  const cyl=(color,x,y,z,top,bottom,h)=>add(new THREE.CylinderGeometry(top,bottom,h,20),color,x,y,z)
  const oval=(color,x,y,z,w,h,d)=>add(new THREE.SphereGeometry(1,16,10).scale(w,h,d),color,x,y,z)
  const merge=()=>mergeGeometries(list,false)
  return {box,cyl,oval,add,join:g=>list.push(g),merge}
}

function book(attach) {
  const spine=parts()
  for(const s of [-1,1]) {
    const p=parts()
    // 书脊朝外，两边书页向读者收拢。书口和书签从正面也能看到。
    p.box(0x205464,s*.068,0,.009,.136,.173,.009,.003)
    p.box(0xf4d6a6,s*.067,0,-.003,.128,.163,.015,.002)
    p.box(paper,s*.066,.001,-.012,.13,.164,.003)
    for(let i=0;i<7;i++) p.box(0x9b7b65,s*.067,.046-.015*i,-.014,i===6?.06:.095,.002,.001)
    for(const edge of [-1,1]) {
      p.box(gold,s*.068,edge*.073,.014,.11,.002,.001)
      p.box(gold,s*(.068+edge*.055),0,.014,.002,.147,.001)
    }
    if(s===1) {
      p.box(gold,.068,.021,.014,.033,.033,.002,0,Math.PI/4)
      p.box(teal,.068,.021,.015,.024,.024,.002,0,Math.PI/4)
      p.box(gold,.068,-.019,.014,.065,.004,.001)
      p.box(gold,.068,-.030,.014,.04,.002,.001)
    } else p.box(rose,-.035,-.092,-.008,.016,.04,.003)
    spine.join(p.merge().rotateY(s*.37))
  }
  spine.box(0x143b51,0,0,.008,.019,.175,.019,.006)
  for(const h of [-.067,-.057,.057,.067]) spine.box(gold,0,h,.015,.019,.003,.006)
  const mesh=attach(spine)
  return (l,r,t)=>{
    mesh.position.lerpVectors(l,r,.5)
    mesh.position.y-=.021
    mesh.position.z+=.046
    mesh.rotation.set(.76+.025*Math.sin(t*1.6),0,.027*Math.sin(t*.95))
  }
}

function phone(attach) {
  const p=parts()
  p.box(0x5083ad,0,0,0,.092,.155,.015,.007)
  p.box(ink,0,0,-.006,.088,.151,.005,.002)
  p.box(0xc4eeff,0,0,-.009,.079,.14,.002,.001)
  p.box(0x7d9fc3,.022,.049,.009,.032,.043,.007,.003)
  for(const h of [.039,.059]) {
    p.oval(ink,.022,h,.013,.009,.009,.002)
    p.oval(0xbbe9fe,.025,h+.003,.015,.002,.002,.001)
  }
  p.box(paper,0,-.009,.008,.019,.019,.002,0,Math.PI/4)
  const mesh=attach(p)
  return (l,r)=>{
    mesh.position.lerpVectors(l,r,.5)
    mesh.position.y+=.005
    mesh.position.z+=.01
    mesh.rotation.x=.66
  }
}

function microphone(attach) {
  const p=parts()
  p.cyl(ink,0,.009,0,.016,.012,.13)
  p.cyl(gold,0,.064,0,.017,.017,.008)
  p.cyl(0x7296b8,0,-.05,0,.013,.013,.006)
  p.oval(0x455678,0,.102,0,.036,.04,.036)
  p.cyl(ink,0,.1,0,.037,.037,.007)
  p.cyl(gold,0,.096,0,.037,.037,.002)
  const mesh=attach(p)
  return (l,r,t)=>{
    mesh.position.copy(l)
    mesh.rotation.set(.56,0,.32+.055*Math.sin(t*3))
  }
}

// 画笔和搅拌勺均以握点为原点，沿局部 +Y 伸向画纸、碗心。
function tool(mesh) {
  const up=vec(0,1,0), direction=vec()
  return (grip,tip)=>{
    direction.subVectors(tip,grip).normalize()
    mesh.position.copy(tip).addScaledVector(direction,-.10)
    mesh.quaternion.setFromUnitVectors(up,direction)
  }
}

function sketch(attach) {
  const p=parts(), b=parts()
  p.box(0xa76d45,0,0,0,.295,.214,.012,.005)
  p.box(paper,0,0,-.007,.275,.194,.003)
  p.box(ink,0,.099,-.01,.068,.017,.008,.003)
  // 简单的海上落日，画面朝向住客。
  p.box(0x92c7de,0,.035,-.009,.237,.09,.002)
  p.oval(0xffb045,.048,.027,-.011,.032,.032,.001)
  p.box(0x438dba,0,-.04,-.012,.237,.063,.002)
  for(let i=0;i<4;i++) p.box(0xffd895,.048,-.015-.012*i,-.014,.045-i*.008,.004,.001)
  p.box(teal,-.063,-.024,-.014,.083,.055,.002,0,-.29)
  const board=attach(p)
  b.cyl(rose,0,.004,0,.006,.007,.148)
  b.cyl(gold,0,.076,0,.007,.007,.017)
  b.cyl(teal,0,.092,0,.001,.007,.016)
  b.cyl(gold,0,-.061,0,.008,.008,.006)
  const brush=tool(attach(b)), tip=vec()
  return (l,r,t)=>{
    board.position.copy(l)
    board.position.x-=.135
    board.position.y+=.055
    board.position.z+=.085
    board.rotation.x=.72
    tip.set(-.061+.031*Math.sin(3*t),-.02+.013*Math.cos(5*t),-.015)
    brush(r,tip.applyQuaternion(board.quaternion).add(board.position))
  }
}

function kitchen(attach) {
  const p=parts(), b=parts()
  p.cyl(teal,0,-.037,0,.096,.053,.075)
  p.cyl(paper,0,-.001,0,.099,.099,.009)
  p.cyl(0xf1ad59,0,.004,0,.087,.087,.003)
  p.cyl(gold,0,-.015,0,.091,.089,.005)
  p.cyl(ink,0,-.076,0,.053,.051,.007)
  for(const [x,z] of [[-.058,.026],[.052,-.018],[.005,.065]]) p.oval(rose,x,.005,z,.013,.008,.011)
  const bowl=attach(p)
  b.cyl(0xaa6139,0,0,0,.007,.009,.143)
  b.cyl(0xfac48b,0,-.059,0,.009,.009,.006)
  b.oval(0xd48b53,0,.085,0,.017,.024,.008)
  const spoon=tool(attach(b)), tip=vec()
  return (l,r,t)=>{
    bowl.position.copy(r)
    bowl.position.x+=.096
    bowl.position.z+=.058
    bowl.position.y-=.007
    tip.set(.018+.032*Math.cos(t*3),.005,.032*Math.sin(t*3))
    spoon(l,tip.add(bowl.position))
  }
}

function basket(attach) {
  const p=parts()
  for(let i=0;i<5;i++) {
    const radius=.104-.006*i
    p.cyl(i===0?0x8d502c:i%2?0xe7ae62:0xc07e39,0,-.016*i,0,radius,radius-.003,.017)
  }
  p.add(new THREE.TorusGeometry(.099,.007,6,24,Math.PI).scale(1,.83,1),0xc8854b,0,0,0)
  p.add(new THREE.TorusGeometry(.099,.008,6,24).rotateX(Math.PI/2),gold,0,.008,0)
  for(const x of [-.047,.01,.054]) {
    const z=x===.01?.035:-.016
    p.oval(x>0?0xf68824:0xd74038,x,.008,z,.032,.029,.032)
    p.oval(0x588b44,x+.008,.036,z,.018,.008,.009)
  }
  const mesh=attach(p)
  return (l,r,t)=>{
    mesh.position.lerpVectors(l,r,.5)
    mesh.position.z+=.059
    mesh.rotation.z=.032*Math.cos(2*t)
  }
}

function wand(attach) {
  const p=parts(), f=parts()
  p.cyl(rose,0,-.006,0,.01,.012,.103)
  p.cyl(gold,0,.142,0,.004,.005,.196)
  p.oval(gold,0,.239,0,.009,.009,.009)
  f.cyl(0x674236,0,-.052,0,.002,.002,.104)
  f.oval(0xe56970,0,-.104,0,.024,.024,.024)
  f.oval(gold,.008,-.129,0,.012,.024,.006)
  const stick=attach(p), toy=attach(f)
  return (l,r,t)=>{
    stick.position.copy(l)
    stick.rotation.set(1.34+.12*Math.sin(t*3),-.34+.45*Math.sin(t*2),0,'YXZ')
    toy.position.set(0,.239,0).applyQuaternion(stick.quaternion).add(l)
    toy.rotation.z=.46*Math.sin(t*2-1)
  }
}

const modes={read:book,paint:sketch,chat:phone,sing:microphone,kitchen,garden:basket,cat:wand}

export function heldProps(mode) {
  if(!Object.hasOwn(modes,mode)) return
  const group=new THREE.Group()
  const mat=new THREE.MeshStandardMaterial({vertexColors:true,roughness:.64})
  const tick=modes[mode](pieces=>{
    const mesh=new THREE.Mesh(pieces.merge(),mat)
    mesh.userData.selectId='host'
    mesh.castShadow=true
    group.add(mesh)
    return mesh
  })
  return {group,tick}
}
