// 露台菜园。使用真实尺度的种植架和两组三格箱，中央留出看护和取景通道。
// 单位米，箱壁参与寻路；叶片、标签和选择框不改变通行边界。
import * as THREE from 'three'
import { draw, mulberry } from './tex.js'

const soilY=.47, rowZ=13.27
const xs=[12.47,13.09,13.71,15.35,15.97,16.59]
const leaf=[0x527f30,0x63993b,0x8faf44,0x359058,0x3c704a]
const wood=0xaf7041, rim=0xdf9c62, dark=0x653c29, steel=0x254043
const pi=Math.PI

// 在建模或生长阶段变化时合批，保留索引，整排不按每片叶子发起绘制。
function batch() {
  const pos=[],normal=[],color=[],indices=[]
  const matrix=new THREE.Matrix4(),rotation=new THREE.Quaternion(),point=new THREE.Vector3()
  const v=new THREE.Vector3(),size=v.clone(),up=new THREE.Vector3(0,1,0)
  const rgb=new THREE.Color(),euler=new THREE.Euler()
  const cube=new THREE.BoxGeometry(),rod=new THREE.CylinderGeometry(1,1,1,6)
  const berry=new THREE.SphereGeometry(1,8,5),pebble=new THREE.IcosahedronGeometry(1)
  const blade=new THREE.BufferGeometry()
  blade.setAttribute('position',new THREE.Float32BufferAttribute([
    0,0,0, -.41,.34,.08, 0,.31,.2, .41,.34,.08, -.5,.67,.03, 0,.65,.15, .5,.67,.03, 0,1,-.12,
  ],3))
  blade.setIndex([0,2,1,0,3,2,1,2,4,2,5,4,2,3,5,3,6,5,4,5,7,5,6,7])
  blade.computeVertexNormals()
  function add(shape,c,x,y,z,w,h,d,q=rotation.identity()) {
    const start=pos.length/3, {position:p,normal:n}=shape.attributes
    matrix.compose(point.set(x,y,z),q,size.set(w,h,d))
    rgb.set(c)
    const r=Math.round(255*rgb.r),g=Math.round(255*rgb.g),b=Math.round(255*rgb.b)
    for(let i=0;i<p.count;i++){
      v.fromBufferAttribute(p,i).applyMatrix4(matrix)
      pos.push(v.x,v.y,v.z)
      v.fromBufferAttribute(n,i).divide(size).applyQuaternion(q).normalize()
      normal.push(v.x,v.y,v.z)
      color.push(r,g,b)
    }
    if(shape.index)for(const index of shape.index.array)indices.push(start+index)
    else for(let i=0;i<p.count;i++)indices.push(start+i)
  }
  return {
    box:(c,x,y,z,w,h,d)=>add(cube,c,x,y,z,w,h,d),
    orb:(c,x,y,z,w,h=w,d=w)=>add(berry,c,x,y,z,w,h,d),
    rock:(c,x,y,z,r)=>add(pebble,c,x,y,z,r,r*.65,r*.89),
    stem(c,x,y,z,a,b,d,r){
      v.set(a-x,b-y,d-z)
      const length=v.length()
      add(rod,c,(x+a)/2,(y+b)/2,(z+d)/2,r,length,r,rotation.setFromUnitVectors(up,v.normalize()))
    },
    leaf(c,x,y,z,w,h,yaw,tilt,roll=0) {
      add(blade,c,x,y,z,w,h,w,rotation.setFromEuler(euler.set(tilt,yaw,roll,'YXZ')))
    },
    finish(){
      const g=new THREE.BufferGeometry()
      g.setAttribute('position',new THREE.Float32BufferAttribute(pos,3))
      g.setAttribute('normal',new THREE.Float32BufferAttribute(normal,3))
      g.setAttribute('color',new THREE.Uint8BufferAttribute(color,3,true))
      g.setIndex(indices)
      return g
    },
  }
}

function bed(center) {
  const b=batch(),rnd=mulberry(189)
  b.box(0x47281d,center,.279,rowZ,1.87,.38,.65)
  for(const sign of [-1,1]) {
    for(let j=0;j<3;j++) {
      const y=.16+.128*j,tone=[0x94562e,wood,0xbb7b46][j]
      b.box(tone,center,y,rowZ+sign*.329,1.91,.121,.04)
      b.box(tone,center+sign*.934,y,rowZ,.043,.121,.632)
    }
    b.box(rim,center,.494,rowZ+sign*.336,1.94,.046,.07)
    b.box(rim,center+sign*.935,.494,rowZ,.07,.046,.61)
    b.box(wood,center+sign*.31,.487,rowZ,.035,.03,.61)
    for(const x of [center-.918,center+.918]) {
      b.box(steel,x,.241,rowZ+sign*.334,.079,.482,.079)
      for(const y of [.15,.41]) b.orb(0xd9ac67,x,y,rowZ+sign*.375,.017,.017,.008)
    }
  }
  for(let i=0;i<100;i++) b.rock([0x754b36,0x40221a,0x986744,0x4d2e23][i%4],
    center+(rnd()-.5)*1.78,soilY-.005,rowZ+(rnd()-.5)*.54,.012+.019*rnd())
  return b.finish()
}

function arbor(K,mat) {
  // 透空藤架挡住后方的水面，西边保留通往餐厅的整条通道。
  const b=batch(),light=batch(),rnd=mulberry(3872)
  for(const x of [13.52,15.16,16.8]) b.box(dark,x,1.055,10.99,.081,2.11,.081)
  for(let j=0;j<7;j++) b.box(wood,15.16,.49+.21*j,10.956,3.34,.041,.045)
  for(let i=0;i<13;i++) b.box(wood,13.624+i*.256,1.08,10.929,.032,1.87,.038)
  b.box(rim,15.16,2.11,11,3.51,.082,.13)
  b.box(0x465451,15.16,.196,11.08,3.362,.382,.435)
  b.box(0x4c2c1f,15.16,.383,11.08,3.31,.022,.393)
  b.box(0x8d9177,15.16,.376,11.08,3.404,.04,.487)
  for(let i=0;i<19;i++){
    const x=13.615+i*.17,z=11.1+.06*rnd()
    for(let j=0;j<9;j++)b.leaf(leaf[(i+j)%5],x,.389,z,.076+.084*rnd(),.19+.34*rnd(),j*2.4,.15+1.07*rnd())
    if(i%3===0){
      const h=.714+.152*rnd()
      b.stem(leaf[0],x,.39,z,x,h,z+.07,.009)
      for(let j=0;j<7;j++)b.leaf(i%2?0xffb334:0xff9368,x,h,z+.07,.047,.085,0,.05,j*2*pi/7)
      b.orb(dark,x,h,z+.077,.039,.039,.02)
    }
  }
  for(const x of [13.58,15.15,16.74])for(let j=0;j<3;j++){
    const left=x+j*.065-.06
    let u=left,v=2.15
    for(let k=0;k<8+j*4;k++){
      const a=left+.065*Math.sin(k+j),y=v-.073
      b.stem(leaf[4],u,v,11.084,a,y,11.084,.006)
      b.leaf(leaf[(j+k)%5],a,y,11.084,.108,.179,.22,.34,(k%2?1:-1)*2.25)
      u=a;v=y
    }
  }
  const cord=x=>2.056-.31*Math.sin(pi*x)
  for(let i=1;i<=32;i++){
    const x=13.52+3.28*i/32,y=cord(i/32)
    b.stem(steel,x-3.28/32,cord((i-1)/32),11.18,x,y,11.18,.008)
    if(i%4===2){
      b.stem(steel,x,y,11.18,x,y-.077,11.18,.012)
      light.orb(0xffffff,x,y-.099,11.18,.042,.052,.042)
    }
  }
  K.mesh(b.finish(),mat)
  K.mesh(light.finish(),K.glow(0xffc068,2.5,.26,0xffeece),0,0,0,{cast:false,noNav:true})
}

function crop(b,x,kind,stage) {
  const z=rowZ
  if(stage===0 || kind==='carrot'){
    for(let j=0;j<3;j++) {
      const u=x+(j-1)*.159,v=z+(j%2?.075:-.05),height=[.10,.19,.31][stage]
      if(stage===2)b.orb(0xff7830,u,.5,v,.061,.105,.061)
      for(let k=0;k<(stage===0?3:7);k++)
        b.leaf(leaf[(j+k)%5],u,.47+(stage===2?.1:0),v,.052,height,k*2.4+j,.13+.14*k)
    }
    return
  }
  const top=kind==='bloom'?.47+(stage===2?.79:.42):.47+(stage===2?.61:.36)
  b.stem(leaf[4],x,soilY,z,x,top,z,.016)
  for(let j=0;j<7;j++){
    const y=soilY+(top-soilY)*(.12+j*.101)
    b.leaf(leaf[j%5],x,y,z,.11,.228,j*2.4,1.05+j*.054)
  }
  if(kind==='bloom'){
    if(stage===1){ b.orb(0xb6c53f,x,top,z,.068);return }
    for(let j=0;j<17;j++)b.leaf(j%2?0xffb114:0xffda3e,x,top,z,.078,.194,.13,.09,j*2*pi/17)
    b.orb(0x6a3419,x,top,z+.01,.097,.097,.047)
    for(let i=0;i<17;i++) b.rock(0xb56824,x+.065*Math.sin(i*2*pi/17),top+.065*Math.cos(i*2*pi/17),z+.043,.011)
  } else {
    for(let i=0;i<(stage===2?6:2);i++){
      const a=2.39*i,u=x+.148*Math.sin(a),v=z+.148*Math.cos(a),y=top-.115-i*.062
      const r=stage===2?.074:.041
      b.stem(leaf[1],x,y+.071,z,u,y,v,.007)
      b.orb(stage===1?0xaacc42:i%3===1?0xff8022:0xe83119,u,y-r*.69,v,r,r*.92,r)
      for(let j=0;j<5;j++)b.leaf(leaf[0],u,y+r*.214,v,.022,.047,j*1.257,1.63)
    }
  }
}

function tags(K) {
  // 一个小图集给六个编号牌共用，窄屏也能认清地号。
  const map=draw(384,64,g=>{
    g.fillStyle='#293e3a';g.fillRect(0,0,384,64)
    g.fillStyle='#ffefbd';g.font='bold 46px sans-serif'
    g.textAlign='center';g.textBaseline='middle'
    for(let i=0;i<6;i++)g.fillText(String(i+1),32+i*64,35)
  })
  const pos=[],uv=[],indices=[]
  xs.forEach((x,i)=>{
    const base=i*4
    for(const v of [0,1])for(const u of [0,1]){
      pos.push(x+(u-.5)*.175,.246+.166*v,rowZ+.36-.008*v)
      uv.push((i+.03+u*.94)/6,v)
    }
    indices.push(base,base+1,base+2,base+1,base+3,base+2)
  })
  const g=new THREE.BufferGeometry()
  g.setAttribute('position',new THREE.Float32BufferAttribute(pos,3))
  g.setAttribute('uv',new THREE.Float32BufferAttribute(uv,2))
  g.setIndex(indices)
  g.computeVertexNormals()
  K.mesh(g,new THREE.MeshBasicMaterial({map}),0,0,0,{cast:false,noNav:true,noAO:true})
}

export function buildGarden(K) {
  const mat=new THREE.MeshStandardMaterial({vertexColors:true,roughness:.84,side:THREE.DoubleSide})
  // 由灯串提供暖色补光，不给整间屋子增加实时光源。
  K.onMode.push(mode=>mat.color.setScalar(mode==='night'?3.4:1.12))
  arbor(K,mat)
  for(const x of [xs[1],xs[4]])K.mesh(bed(x),mat)
  tags(K)
  const select=batch()
  for(const sign of [-1,1]) {
    select.box(0xffffff,0,0,.316*sign,.613,.013,.021)
    select.box(0xffffff,.296*sign,0,0,.021,.013,.637)
  }
  const ring=K.mesh(select.finish(),K.glow(0xffc248,1.86,1,0xd19247),0,.529,rowZ,{noNav:true,cast:false})
  ring.visible=false
  const crops=K.mesh(new THREE.BufferGeometry(),mat,0,0,0,{noNav:true})
  crops.visible=false
  // 外侧保留箱框和铆钉的厚度，中间分界不重叠。镜头绕到背面也能点中木箱。
  const targets=xs.map((x,i)=>new THREE.Box3(
    new THREE.Vector3(x-(i%3===0?.35:.31),0,rowZ-.384),
    new THREE.Vector3(x+(i%3===2?.35:.31),.521,rowZ+.384)))
  const hit=new THREE.Vector3()
  let previous=''
  return {
    update(sprouts=[],choice) {
      const id=typeof choice==='string' && /^plot[1-6]$/.test(choice)?Number(choice[4])-1:-1
      ring.visible=id>=0
      if(ring.visible) ring.position.x=xs[id]
      const key=sprouts.map(o=>o?o.kind+o.stage:'-').join('/')
      if(key===previous)return
      previous=key
      crops.visible=sprouts.some(Boolean)
      const b=crops.visible?batch():null
      xs.forEach((x,i)=>{
        const plant=sprouts[i]
        targets[i].max.y=plant?[.59,.96,plant.kind==='bloom'?1.46:plant.kind==='tomato'?1.11:.89][plant.stage]:.521
        if(plant)crop(b,x,plant.kind,plant.stage)
      })
      crops.geometry.dispose()
      crops.geometry=b?b.finish():new THREE.BufferGeometry()
    },
    pick(cast) {
      let dist=cast.far,selected=null
      for(let i=0;i<targets.length;i++) {
        if(!cast.ray.intersectBox(targets[i],hit))continue
        const d=hit.distanceTo(cast.ray.origin)
        if(d>=cast.near && d<=dist){selected='plot'+(i+1);dist=d}
      }
      return selected
    },
  }
}
