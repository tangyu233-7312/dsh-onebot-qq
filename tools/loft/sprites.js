// 只接收面板按需交付的单个透明 WebP。静态图集不直接进入显卡。
import * as THREE from 'three'
import { waterLevel } from './wake.js'

const width=640,height=360,columns=6,rows=5,per=columns*rows,fps=12

function surface(w,h) {
  const canvas=document.createElement('canvas')
  canvas.width=w;canvas.height=h
  const ctx=canvas.getContext('2d',{willReadFrequently:true})
  if(!ctx) throw new Error('无法绘制原画')
  return ctx
}

// 保持两张小图页。下一页准备期间停在最后一帧，禁止回到第一帧或露出其他角色。
async function pages(id,read,current) {
  let closed=false,loading=false,front,next,offset=0,failedAt=-Infinity
  async function load(index) {
    const data=await read(id,index)
    if(closed||!current())return
    const {w,h,frames,webp}=data||{}
    if(!data?.ok||typeof webp!=='string'||webp.length>1000000||![w,h,frames].every(Number.isInteger)||
      w<1||w>width||h<1||h>height||frames<per||frames>360||frames%per) throw new Error('原画分块无效')
    const bytes=Uint8Array.fromBase64?Uint8Array.fromBase64(webp):Uint8Array.from(atob(webp),c=>c.charCodeAt(0))
    const image=await createImageBitmap(new Blob([bytes],{type:'image/webp'}))
    if(closed||!current()){image.close();return}
    if(image.width!==w*columns||image.height!==h*rows){image.close();throw new Error('原画尺寸错误')}
    return {image,w,h,frames,index}
  }
  front=await load(0)
  if(!front)return
  const {w,h,frames}=front
  function preload(t) {
    if(loading||next||closed||t-failedAt<2)return
    loading=true
    load((front.index+1)%(frames/per)).then(page=>{if(closed)page?.image.close();else next=page})
      .catch(()=>{failedAt=t}).finally(()=>{loading=false})
  }
  return {
    w,h,
    draw(ctx,t) {
      let i=Math.floor((t-offset)*fps)
      if(i>=per){
        if(next){
          front.image.close();front=next;next=null
          offset=Math.max(offset+per/fps,t-1/fps)
          i=Math.floor((t-offset)*fps)
        } else i=per-1
      }
      if(i>=4)preload(t)
      ctx.clearRect(0,0,w,h)
      ctx.drawImage(front.image,i%columns*w,Math.floor(i/columns)*h,w,h,0,0,w,h)
    },
    close(){closed=true;front?.image.close();next?.image.close();front=next=null},
  }
}

// 读书与看手机在人物平面上绘制道具，跟随视角，不会被手臂或玻璃穿过。
function prop(ctx,w,h,mode,t) {
  if(mode!=='read'&&mode!=='chat')return
  ctx.save()
  ctx.translate(w*.5,h*.635+Math.sin(t*2)*1.4)
  ctx.lineJoin='round';ctx.lineWidth=2
  if(mode==='read') {
    for(const side of [1,-1]){
      ctx.save();ctx.scale(side,1)
      ctx.beginPath();ctx.moveTo(0,-7);ctx.lineTo(50,-19);ctx.lineTo(47,22);ctx.lineTo(0,31);ctx.closePath()
      ctx.fillStyle='#284e78';ctx.fill();ctx.strokeStyle='#112942';ctx.stroke()
      ctx.beginPath();ctx.moveTo(0,-9);ctx.quadraticCurveTo(23,-21,48,-20);ctx.lineTo(48,-16);ctx.lineTo(0,-5);ctx.fillStyle='#fff7e2';ctx.fill()
      ctx.strokeStyle='#d9b779';ctx.beginPath();ctx.moveTo(4,-3);ctx.lineTo(46,-12);ctx.moveTo(4,26);ctx.lineTo(43,18);ctx.stroke()
      ctx.fillStyle='#efc877';ctx.font='16px serif';ctx.fillText('✦',18,13)
      ctx.restore()
    }
  }else{
    ctx.rotate(-.11);ctx.fillStyle='#2a3053';ctx.beginPath();ctx.roundRect(-14,-24,28,47,5);ctx.fill()
    ctx.fillStyle='#749dcf';ctx.beginPath();ctx.roundRect(-12,-22,24,43,4);ctx.fill()
    ctx.fillStyle='#263454';ctx.beginPath();ctx.arc(-6,-16,3,0,Math.PI*2);ctx.fill()
    ctx.fillStyle='#f9f6ef';ctx.font='13px serif';ctx.fillText('♥',-6,8)
  }
  ctx.restore()
}

function makeSprite(root, sheet, swim) {
  const {w,h}=sheet
  const frame = surface(w, h)
  const texture = new THREE.CanvasTexture(frame.canvas)
  texture.colorSpace = THREE.SRGBColorSpace
  texture.generateMipmaps = false
  texture.minFilter = THREE.LinearFilter
  // 用带阈值的实体深度遮挡窗玻璃和水面，避免透明队列顺序把窗框画到人物脸上。
  const material = new THREE.MeshBasicMaterial({ map: texture, alphaTest: .28, side: THREE.DoubleSide })
  const plane = new THREE.Mesh(new THREE.PlaneGeometry(1, 1, swim ? 24 : 1).translate(0, .5, 0), material)
  plane.userData.selectId = 'host'
  plane.userData.noAO = true
  plane.castShadow = true
  // GTAO 默认用统一法线材质，透明区域也会投下方形暗斑。按真实轮廓补写朝向镜头的法线。
  const mask = new THREE.Mesh(plane.geometry, new THREE.ShaderMaterial({
    uniforms: { frame: { value: texture } },
    vertexShader: 'varying vec2 v; void main(){v=uv;gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);}',
    fragmentShader: 'varying vec2 v; uniform sampler2D frame; void main(){if(texture2D(frame,v).a<.28) discard;gl_FragColor=vec4(.5,.5,1.,1.);}',
  }))
  mask.matrixAutoUpdate = false
  // 太阳投影随光向变化，脚下另保留一小块接触阴影。上楼时贴着每级踏步。
  const shade = surface(64, 64)
  const gradient = shade.createRadialGradient(32, 32, 1, 32, 32, 32)
  gradient.addColorStop(0, 'rgba(17,12,25,.46)')
  gradient.addColorStop(1, 'rgba(17,12,25,0)')
  shade.fillStyle = gradient
  shade.fillRect(0, 0, 64, 64)
  const shadow = new THREE.Mesh(new THREE.PlaneGeometry(.85, .48),
    new THREE.MeshBasicMaterial({ map: new THREE.CanvasTexture(shade.canvas), transparent: true, depthWrite: false }))
  shadow.rotation.x = -Math.PI / 2
  shadow.userData.noAO = true
  shadow.raycast = () => {}
  // 点击透出的背景时，仍能选中地面或后方的小猫。
  const uv = new THREE.Vector2()
  plane.raycast = function (ray, hits) {
    const start = hits.length
    THREE.Mesh.prototype.raycast.call(this, ray, hits)
    for (let i = hits.length - 1; i >= start; i--) {
      uv.copy(hits[i].uv)
      const px = Math.min(w - 1, Math.floor(uv.x * w)), py = Math.min(h - 1, Math.floor((1 - uv.y) * h))
      if (frame.getImageData(px, py, 1, 1).data[3] < 72) hits.splice(i, 1)
    }
  }
  root.add(plane, shadow)
  let origin, last=-1, heading=0, afloat=false, lean=0
  function tick(t,position,mode,yaw) {
    afloat=mode==='swim'
    // 单视角原画在房间里竖直摆放。行走按左右步向摆动，楼梯朝过道，泳池朝岸边。
    // 不直接沿泳道转整圈，否则同一跟拍角度下会周期性只看见纸边。
    heading=afloat ? -.72 : mode==='loft' ? -1.12 : mode==='walk' ? .56*Math.sin(yaw) : yaw
    origin ??= t
    const i = Math.floor((t - origin) * fps)
    if (i !== last) {
      sheet.draw(frame,t-origin)
      prop(frame,w,h,mode,t)
      texture.needsUpdate = true
      last = i
    }
    const seated=mode==='desk'||mode==='rest'||mode==='read'
    const size=(seated?1.09:mode==='kitchen'?1.18:1.39)/272
    lean=mode==='rest' ? .08+.022*Math.sin(t*1.3) : afloat ? .018*Math.sin(t*2.36) : 0
    plane.scale.set(w * size, h * size, 1)
    plane.position.copy(position)
    if(afloat){
      // 平面贴图不能像实体那样直接透过池水看到鞋底。裁到实际水面，UV 和脚点同步变化。
      const height=h*size,level=waterLevel-.035
      const below=THREE.MathUtils.clamp(level-position.y-.048,0,height*.65)
      plane.position.y=level
      plane.scale.y=height-below
      // 只更新水面附近一行顶点，纹理仍按原尺寸取样。深度、阴影和点击共用这条轮廓。
      const {uv,position:vertices}=plane.geometry.attributes
      for(let j=vertices.count/2;j<vertices.count;j++){
        const x=vertices.getX(j)
        const ripple=.032*Math.sin(17*x+2.5*t)+.013*Math.cos(32*x-3.1*t)
        vertices.setY(j,ripple/plane.scale.y)
        uv.setY(j,(below+ripple)/height)
      }
      vertices.needsUpdate=uv.needsUpdate=true
    }
    shadow.visible=!afloat
    shadow.position.copy(plane.position)
    shadow.position.y += seated?.012:.006
    shadow.scale.setScalar(seated ? .7 : 1)
  }
  return {
    tick,
    align(camera,faceCamera) {
      if(!faceCamera){
        plane.rotation.set(0,heading,lean,'YXZ')
      }else if(afloat){
        // 绕水面法线转，仰俯时保持水线贴池面。
        const az=Math.atan2(camera.position.x-plane.position.x,camera.position.z-plane.position.z)
        plane.rotation.set(0,az,lean,'YXZ')
      }else plane.quaternion.copy(camera.quaternion)
    },
    drawMask(renderer, camera) {
      const clear = renderer.autoClear
      mask.matrix.copy(plane.matrixWorld)
      mask.matrixWorldNeedsUpdate = true
      renderer.autoClear = false
      try { renderer.render(mask, camera) } finally { renderer.autoClear = clear }
    },
    point(ratio) { return plane.position.clone().addScaledVector(THREE.Object3D.DEFAULT_UP,plane.scale.y*ratio) },
    dispose() {
      plane.removeFromParent()
      shadow.removeFromParent()
      shadow.geometry.dispose()
      shadow.material.map.dispose()
      shadow.material.dispose()
      plane.geometry.dispose()
      mask.material.dispose()
      material.dispose()
      texture.dispose()
      sheet.close()
      frame.canvas.width=0
    },
  }
}

export async function makeMotion(root,hooks,id,current) {
  const sheet=await pages(id,hooks.loadMotion,current)
  if(!sheet)return
  if(!current()){sheet.close();return}
  try { return makeSprite(root,sheet,id==='swim') }
  catch(error){ sheet.close();throw error }
}
