// 透视镜头、窗光与分色参考 dsh-companion-room 的 main.js，MIT 许可见本目录 LICENSE。
// 只渲染控制台传入的房间快照。没有远端资源、全局状态、聊天轮询或独立存档。
import * as THREE from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import { RectAreaLightUniformsLib } from 'three/addons/lights/RectAreaLightUniformsLib.js'
import { Reflector } from 'three/addons/objects/Reflector.js'
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js'
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js'
import { GTAOPass } from 'three/addons/postprocessing/GTAOPass.js'
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js'
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js'
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js'
import { FXAAShader } from 'three/addons/shaders/FXAAShader.js'
import { Kit } from './kit.js'
import { buildRoom, buildCity, W, D, WH, LY } from './room.js'
import { TERRACE, POOL } from './terrace.js'
import { buildShafts } from './shafts.js'
import { envEquirect, skyTex } from './tex.js'
import { createActors } from './actor.js'
import { waterLevel } from './wake.js'

const { clamp, degToRad } = THREE.MathUtils
const sunDay = new THREE.Vector3(21, 11.6, -17)
const sunNight = new THREE.Vector3(-16, 11, -5)
const shots = {
  all: [[8.28, 1.7, 6.19], 26, 19, 31.5, 30],
  home: [[9.33, .92, 2.46], -14, 7, 3.42, 68],
  desk: [[3.42, 1.2, 1.63], 29, 16, 4.63, 47],
  kitchen: [[8.31, 1.12, 8.28], 25, 27, 6.93, 43],
  pool: [[13.74, .36, 8.18], 31, 34, 9.8, 44],
  garden: [[14.53, .58, 12.81], 5, 26, 5.6, 54],
}

// 温暖亮部、稍冷暗部。色调映射在此之前，由 Three 的 OutputPass 统一完成。
function gradePass() {
  return new ShaderPass({
    uniforms: { tDiffuse: { value: null }, night: { value: 0 } },
    vertexShader: 'varying vec2 v; void main(){v=uv;gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);}',
    fragmentShader: `
      varying vec2 v;
      uniform sampler2D tDiffuse;
      uniform float night;
      const vec3 y=vec3(.2126,.7152,.0722);
      void main(){
        vec3 c=texture2D(tDiffuse,v).rgb;
        float l=dot(c,y);
        c*=mix(vec3(1.),mix(vec3(.96,1.,1.07),vec3(.94,.99,1.1),night),.6*(1.-smoothstep(0.,.5,l)));
        c*=mix(vec3(1.),vec3(1.04,1.,.96-.02*night),.5*smoothstep(.4,1.,l));
        c+=(1.-l)*mix(vec3(.01,.014,.02),vec3(.004,.007,.012),night);
        c=(c-.5)*(1.05+.01*night)+.5;
        c=mix(vec3(dot(c,y)),c,.97-.03*night);
        c*=1.-dot(v-.5,v-.5)*(.48+.13*night);
        gl_FragColor=vec4(c,1.);
      }`,
  })
}

function floorReflection() {
  const floor = new Reflector(new THREE.PlaneGeometry(W - 6, 6), {
    textureWidth: 640, textureHeight: 400, clipBias: .003, multisample: 0,
    shader: {
      name: 'StoneFloor',
      uniforms: { color: { value: null }, tDiffuse: { value: null }, textureMatrix: { value: null }, strength: { value: .2 } },
      vertexShader: `
        uniform mat4 textureMatrix;
        varying vec4 uvR;
        varying vec3 pos;
        void main() {
          uvR=textureMatrix*vec4(position,1.);
          vec4 p=modelMatrix*vec4(position,1.);
          pos=p.xyz;
          gl_Position=projectionMatrix*viewMatrix*p;
        }`,
      fragmentShader: `
        uniform sampler2D tDiffuse;
        uniform float strength;
        varying vec4 uvR;
        varying vec3 pos;
        void main() {
          vec2 uv=uvR.xy/max(uvR.w,.00001);
          vec2 dx=vec2(.003,0.),dy=vec2(0.,.0048);
          vec3 c=texture2D(tDiffuse,uv).rgb*.36+
            (texture2D(tDiffuse,uv+dx).rgb+texture2D(tDiffuse,uv-dx).rgb+
             texture2D(tDiffuse,uv+dy).rgb+texture2D(tDiffuse,uv-dy).rgb)*.16;
          float r=1.-clamp(normalize(cameraPosition-pos).y,0.,1.);
          if(any(isnan(c))||any(isinf(c))) c=vec3(0.);
          gl_FragColor=vec4(min(c*strength*(.2+.8*pow(r,2.5)),vec3(4.)),1.);
        }`,
    },
  })
  floor.rotation.x = -Math.PI / 2
  floor.position.set((W + 6) / 2, .0007, 3)
  Object.assign(floor.material, { transparent: true, blending: THREE.AdditiveBlending, depthWrite: false })
  floor.renderOrder = -1
  floor.userData.noAO = true
  return floor
}

function pipeline(renderer, scene, camera, low, actors) {
  const composer = new EffectComposer(renderer)
  composer.addPass(new RenderPass(scene, camera))
  let floor
  if (!low) {
    floor = floorReflection()
    scene.add(floor)
    const ao = new GTAOPass(scene, camera, 1, 1)
    ao.updateGtaoMaterial({ radius: .55, distanceExponent: 1.4, thickness: 1.2, scale: 1.25, samples: 16, screenSpaceRadius: false })
    const saveVisibility = ao.overrideVisibility.bind(ao)
    ao.overrideVisibility = () => {
      saveVisibility()
      scene.traverse(o => { if (o.userData.noAO) o.visible = false })
    }
    const renderNormals = ao.renderOverride.bind(ao)
    ao.renderOverride = (...args) => {
      renderNormals(...args)
      actors.drawMask(renderer, camera)
    }
    composer.addPass(ao)
  }
  const bloom = new UnrealBloomPass(new THREE.Vector2(64, 64), .16, .6, 1.17)
  const fxaa = new ShaderPass(FXAAShader)
  fxaa.setSize = (w, h) => fxaa.uniforms.resolution.value.set(1 / w, 1 / h)
  const grade = gradePass()
  for (const pass of [bloom, new OutputPass(), fxaa, grade]) composer.addPass(pass)
  return {
    composer,
    tune(night) {
      grade.uniforms.night.value = night ? 1 : 0
      bloom.strength = night ? .25 : .16
      bloom.threshold = night ? 1.15 : 1.17
      if (floor) floor.material.uniforms.strength.value = night ? .45 : .2
    },
    dispose() {
      if (floor) {
        floor.removeFromParent()
        floor.geometry.dispose()
        floor.dispose()
      }
      for (const pass of composer.passes) pass.dispose()
      composer.dispose()
    },
  }
}

// r174 通常把每盏局部灯的 PBR 计算展开到每个材质。公寓的二十余盏灯复用
// 同一条着色器循环，保留逐灯照度。只处理无投影、无贴图的局部灯，太阳沿用原生阴影。
function shareLights(scene) {
  const begin = THREE.ShaderChunk.lights_fragment_begin.replace(
    /#pragma unroll_loop_start\s+for\s*\( int i = 0; i < (NUM_(?:RECT_AREA|POINT|SPOT)_LIGHTS); i \+\+ \) \{([\s\S]*?)#pragma unroll_loop_end/g,
    (_, count, body) => 'for(int i=0;i<min(loftLimit,' + count + ');++i){' + body.replaceAll('UNROLLED_LOOP_INDEX', '0'))
  const seen = new Set()
  scene.traverse(object => {
    for (const m of Array.isArray(object.material) ? object.material : [object.material]) {
      if (!m?.isMeshStandardMaterial || seen.has(m)) continue
      seen.add(m)
      const prepare = m.onBeforeCompile
      const cache = m.customProgramCacheKey()
      m.customProgramCacheKey = () => 'loft:' + cache
      m.onBeforeCompile = function (program, renderer) {
        prepare.call(this, program, renderer)
        program.uniforms.loftLimit = { value: 64 }
        program.fragmentShader = 'uniform int loftLimit;\n' + program.fragmentShader.replace('#include <lights_fragment_begin>', begin)
      }
    }
  })
}

function buildFlat(scene, kit, low) {
  const room = buildRoom(kit)
  const roomMeshes = scene.children.slice()
  const solids = [], signs = [], floors = []
  const sizeHint = new THREE.Vector3()
  for (const root of roomMeshes) root.traverse(m => {
    if (m.material?.blending === THREE.AdditiveBlending && m.material.opacity === 1) signs.push(m)
    if (!m.isMesh) return
    if (m.userData.walkLevel != null) return floors.push(m)
    if (m.userData.noNav || m.material.transparent || m.material.visible === false) return
    // 细饰条、杯子、装饰灯不会截走地板点击。家具主体和墙体继续遮挡。
    if (!m.geometry.boundingBox) m.geometry.computeBoundingBox()
    m.geometry.boundingBox.getSize(sizeHint).multiply(m.scale)
    if (Math.max(sizeHint.x, sizeHint.y, sizeHint.z) >= .32) solids.push(m)
  })
  const screens = kit.glows.filter(material => material.emissiveMap)
  const interiorLights = kit.glows.slice()
  const city = buildCity(kit, scene)
  // 可透视的屋顶只写阴影，阳光从真实的玻璃窗进入，露台上方留空。
  const roof = new THREE.MeshBasicMaterial({ colorWrite: false, depthWrite: false })
  for (const [x, z, w, d] of [[-.4, -.4, W + .8, TERRACE.z + .4], [-.4, TERRACE.z, TERRACE.x + .4, D - TERRACE.z]]) {
    const m = new THREE.Mesh(new THREE.BoxGeometry(w, .1, d), roof)
    m.position.set(x + w / 2, WH + .1, z + d / 2)
    m.castShadow = m.userData.noAO = true
    scene.add(m)
  }
  const hemi = new THREE.HemisphereLight()
  const sun = new THREE.DirectionalLight()
  sun.target.position.set(4, 0, 4)
  sun.castShadow = true
  const size = low ? 1024 : 2048
  sun.shadow.mapSize.set(size, size)
  Object.assign(sun.shadow.camera, { left: -16, right: 16, top: 16, bottom: -16, near: 1, far: 70 })
  sun.shadow.camera.updateProjectionMatrix()
  Object.assign(sun.shadow, { bias: -.0004, normalBias: .03, radius: 4 })
  const bounce = new THREE.RectAreaLight(0xffc996, 1.1, 9, 7)
  bounce.position.set(5, .15, 4.5)
  bounce.lookAt(5, 5, 4.5)
  scene.add(sun, sun.target, hemi, bounce)
  const direction = sun.target.position.clone().sub(sunDay)
  const shafts = buildShafts(scene, room.sunWindows.filter(w => w.inward.dot(direction) > 0), direction,
    new THREE.Box3(new THREE.Vector3(), new THREE.Vector3(W, WH, D)))
  shafts.mat.uniforms.uI.value = .069
  shafts.dustMat.uniforms.uI.value = .30
  return { room, roomMeshes, floors, solids, city, signs, screens, hemi, sun, bounce, shafts, interiorLights }
}

function visibleHit(hit) {
  const m = hit.object.material
  const face = Array.isArray(m) ? m[hit.face.materialIndex] : m
  if (!face?.visible || face.transparent) return false
  for (let o = hit.object; o; o = o.parent) if (!o.visible) return false
  return true
}

// 直接按地板模型的层标记拾取，不能把任意高度相近的桌面、楼梯边缘识别为落点。
// 以真正撞到的家具表面为准，地毯和空地仍然可以行走。
function furnitureAt({x,y,z}) {
  if(y<.09)return
  if(x>=9.02&&x<=12.49&&z>=4.09&&z<=5.34&&y<1.1)return 'sofa'
  if(x>=.15&&x<=2.46&&z>=2.47&&z<=5.85&&y<1.18)return 'bed'
  if(x>=2.78&&x<=5.23&&z>=.15&&z<=2.22&&y<1.86)return 'desk'
  if(x>=6.27&&x<=8.73&&z>=6.15&&z<=6.99&&y<1.31)return 'stove'
}
function pickSurface(cast, flat) {
  cast.far = Infinity
  const floor = cast.intersectObjects(flat.floors, false).find(visibleHit)
  const pool = cast.ray.intersectPlane(new THREE.Plane(new THREE.Vector3(0, 1, 0), -waterLevel), new THREE.Vector3())
  const water = pool && pool.x >= POOL.x && pool.x <= POOL.right && pool.z >= POOL.z && pool.z <= POOL.back
    ? cast.ray.origin.distanceTo(pool) : Infinity
  cast.far = Math.min(floor?.distance ?? Infinity, water)
  const solid = cast.intersectObjects(flat.solids, false).find(visibleHit)
  if (solid) {
    cast.far = solid.distance
    return { point: solid.point, fixture:furnitureAt(solid.point), message: '这里有遮挡，点一块空地试试。' }
  }
  if (water !== Infinity && water < (floor?.distance ?? Infinity)) {
    return { point: pool, fixture:'pool', message: '泳池里不能走，试试池边的木地板。' }
  }
  if (!floor) return null
  const { point } = floor
  const level = floor.object.userData.walkLevel
  if (![point.x, point.y, point.z].every(Number.isFinite) ||
      Math.abs(point.y - level * LY) > .07 || point.x < 0 || point.z < 0 ||
      point.x > TERRACE.right || point.z > TERRACE.back) return null
  return { point }
}

export function createLoft(canvas, art, hooks) {
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: false, powerPreference: 'high-performance' })
  const gl = renderer.getContext()
  const ext = gl.getExtension('WEBGL_debug_renderer_info')
  const software = !!ext && /swiftshader|llvmpipe|software|microsoft basic/i.test(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL))
  const hdr = !!gl.getExtension('EXT_color_buffer_float')
  const compact = software || !hdr
  renderer.shadowMap.enabled = true
  renderer.shadowMap.type = THREE.PCFSoftShadowMap
  renderer.shadowMap.autoUpdate = false
  renderer.toneMapping = THREE.NeutralToneMapping
  RectAreaLightUniformsLib.init()
  const scene = new THREE.Scene(), kit = new Kit(scene)
  const camera = new THREE.PerspectiveCamera(30, 1, .12, 400)
  const controls = new OrbitControls(camera, canvas)
  Object.assign(controls, { enableDamping: !software, dampingFactor: .15, screenSpacePanning: false,
    panSpeed: .86, minPolarAngle: .15, maxPolarAngle: 1.53, minDistance: .82, maxDistance: 95 })
  const envs = new Map()
  let flat, actors, post, view, frame = 0, idle = 0, lost = false, disposed = false
  let ready = false, visible = true, dirty = true, motion = true, low = compact, dragging = false
  let compiling = false, fence = null
  let finishWarm, warming, picked
  let pose = 'all', elapsed = 0, last = 0, shadowTime = -1, colourKey = '', choice=''
  const listeners = new AbortController()
  const listen = (target, name, fn) => target.addEventListener(name, fn, { signal: listeners.signal })
  const offset = new THREE.Vector3(), aim = new THREE.Vector3(), up = new THREE.Vector3(0, 1, 0)
  const cast = new THREE.Raycaster(), uv = new THREE.Vector2()
  function displayable() { return !disposed && !lost && !document.hidden && visible && canvas.clientWidth > 0 && canvas.clientHeight > 0 }
  function queue() {
    if (!frame && view && displayable()) frame = requestAnimationFrame(draw)
  }
  function redraw() { dirty = true; queue() }
  function dropPost() {
    post?.dispose()
    post = null
  }
  function visibility() {
    clearTimeout(idle)
    last = 0
    if (displayable()) redraw()
    else {
      finishWarm?.()
      cancelPick()
      cancelAnimationFrame(frame)
      frame = 0
      idle = setTimeout(dropPost, 20000)
    }
  }
  // 模型尚未挂到场景也能借用当前灯光编译。独立于动画时钟，暂停时同样可完成。
  async function warmModel(model, current) {
    while (warming && current()) await warming
    if (!current() || disposed || lost) return
    shareLights(model)
    if (!displayable()) return
    const previous = renderer.getRenderTarget()
    const before = new Set(renderer.info.programs)
    renderer.setRenderTarget(post?.composer.readBuffer ?? null)
    try { renderer.compile(model, camera, scene) } finally { renderer.setRenderTarget(previous) }
    const deadline = performance.now() + 8000
    const linked = new Promise(resolve => {
      let timer
      const finish = () => {
        clearTimeout(timer)
        finishWarm = null
        resolve()
      }
      finishWarm = finish
      const poll = () => {
        // 每轮只查看仍由当前渲染器持有的程序。切换模型、离开面板先取消轮询。
        if (!displayable() || performance.now() >= deadline ||
            !renderer.info.programs.some(p => p.program && !before.has(p) && !p.isReady())) return finish()
        timer = setTimeout(poll, 24)
      }
      poll()
    })
    warming = linked
    await linked
    if (warming === linked) warming = null
  }
  function resize() {
    const w = canvas.clientWidth, h = canvas.clientHeight
    const pixels = software ? 420000 : low ? 760000 : 1880000
    const scale = Math.min(Math.sqrt(pixels / (w * h)), low ? 1 : Math.min(2, devicePixelRatio || 1))
    const x = Math.max(8, Math.round(w * scale)), y = Math.max(8, Math.round(h * scale))
    if (canvas.width !== x || canvas.height !== y) renderer.setSize(x, y, false)
    if (camera.aspect !== w / h) {
      camera.aspect = w / h
      camera.updateProjectionMatrix()
      if (shots[pose]) frameShot(pose)
    }
    if (!post && hdr) post = pipeline(renderer, scene, camera, low, actors)
    if (post && (post.width !== x || post.height !== y)) {
      post.width = x
      post.height = y
      post.composer.setSize(x, y)
    }
  }
  function frameShot(key) {
    const [look, azimuth, elevation, distance, fov] = shots[key]
    const az = degToRad(azimuth), el = degToRad(elevation)
    const dist = key === 'all' ? distance * Math.max(1, 1.54 / camera.aspect) :
      key==='garden' ? distance*Math.max(1,1.04/camera.aspect) : distance
    controls.target.set(...look)
    camera.fov = camera.aspect < 1 && key !== 'all' ? Math.min(74, fov + 13) : fov
    camera.updateProjectionMatrix()
    camera.position.setFromSphericalCoords(dist, Math.PI / 2 - el, az).add(controls.target)
    camera.lookAt(controls.target)
  }
  function follow() {
    if (!actors) return
    const face = actors.face?.()
    const cat = pose === 'cat' && actors.catFocus?.()
    if (cat) {
      aim.copy(cat)
      aim.y += .13
      camera.position.copy(aim).add(offset.set(.73, .56, 1.39))
      controls.target.copy(aim)
    } else if (face) {
      aim.copy(face.point)
      const close = pose === 'face'
      if (!close) aim.lerp(actors.focus(), .68)
      offset.copy(face.direction).normalize()
      offset.y = Math.max(close ? .1 : .325, offset.y)
      offset.normalize().multiplyScalar(close ? 1.41 : 2.06)
      if (!actors.illustrated&&['desk', 'paint'].includes(actors.activity)) offset.set(1.69, .69, -.52)
      if (actors.illustrated&&['desk','rest','read'].includes(actors.activity)) {
        offset.set(actors.activity==='rest'?.51:-.55,.44,-1.88)
        if(close)offset.multiplyScalar(.74)
      }
      if (actors.activity === 'kitchen') {
        if(actors.illustrated)offset.set(.58,.74,2.03)
        else offset.set(-1.72, .92, -.24)
      }
      if (actors.activity === 'swim') {
        aim.y=Math.max(.12,aim.y)
        if(actors.illustrated)offset.set(-1.34,.76,.81)
        else {
          const a=Math.atan2(face.direction.x,face.direction.z)+.41
          offset.set(1.53*Math.sin(a),.9,Math.min(10.52-aim.z,1.53*Math.cos(a)))
        }
        if(close)offset.multiplyScalar(.82)
      }
      if(actors.activity==='garden') {
        if(close)offset.set(.27,.53,2.12)
        else offset.set(.28,1.18,3.15)
      }
      if (actors.activity === 'loft' || (actors.activity === 'walk' && aim.x > 13.5 && aim.z<6.5)) {
        offset.set(-1.97, .79, .36)
      }
      camera.position.copy(aim).add(offset)
      controls.target.copy(aim)
    } else {
      aim.copy(actors.focus())
      offset.copy(camera.position).sub(controls.target)
      if (offset.length() > 4.5) offset.setLength(4.5)
      controls.target.copy(aim)
      camera.position.copy(aim).add(offset)
    }
    camera.lookAt(controls.target)
  }
  function command(op) {
    if (disposed) return
    if (Object.hasOwn(shots, op)) {
      pose = op
      frameShot(op)
    } else if (op === 'portrait' || op === 'face' || op === 'cat') {
      pose = op
      camera.fov = op === 'face' ? 48 : 52
      camera.updateProjectionMatrix()
      follow()
    } else if (['left', 'right', 'in', 'out'].includes(op)) {
      offset.copy(camera.position).sub(controls.target)
      if (op === 'left' || op === 'right') offset.applyAxisAngle(up, op === 'left' ? -.38 : .38)
      else offset.multiplyScalar(op === 'in' ? .77 : 1.3)
      camera.position.copy(controls.target).add(offset)
      pose = ''
    }
    controls.update()
    redraw()
  }
  function light() {
    const { screens, hemi, sun, bounce, shafts, interiorLights } = flat
    const period = view.world.period, night = period === 'night', mode = night ? 'night' : 'day'
    const lamps = view.scene.light, screen = view.scene.screen
    const key = [period, lamps, screen, low].join('/')
    post?.tune(night)
    if (key === colourKey) return
    colourKey = key
    if (!envs.has(mode)) {
      const sky = skyTex(mode)
      let baked
      if (hdr) {
        const pm = new THREE.PMREMGenerator(renderer)
        const tex = envEquirect(mode)
        tex.mapping = THREE.EquirectangularReflectionMapping
        baked = pm.fromEquirectangular(tex)
        tex.dispose()
        pm.dispose()
      }
      envs.set(mode, { sky, baked })
    }
    scene.background = envs.get(mode).sky
    scene.environment = envs.get(mode).baked?.texture || null
    kit.setMode(mode)
    for (const sign of flat.signs) sign.visible = lamps
    for (const m of screens) if (!screen) m.emissiveIntensity = 0
    for (const lamp of kit.lights) {
      if (software) {
        if (lamp.isRectAreaLight) lamp.visible = lamp.userData.I.day > 0
        if (lamp.isPointLight) lamp.visible = lamp.userData.I.night >= 2
      }
      const monitor = lamp.isRectAreaLight && lamp.color.getHex() === 0x9fd0ff
      if (monitor ? !screen : !lamps) lamp.intensity = 0
    }
    if (!lamps) for (const m of interiorLights) if (!m.emissiveMap) m.emissiveIntensity = 0
    shafts.group.visible = !night
    bounce.intensity = night ? 0 : 1.1
    scene.environmentIntensity = night ? .34 : .55
    hemi.color.setHex(night ? 0x6186a6 : 0xb8d2ff)
    hemi.groundColor.setHex(night ? 0x302d2e : 0x7a6b5d)
    hemi.intensity = (night ? .87 : .78) + (hdr ? 0 : .8)
    sun.color.setHex(night ? 0x91c5f1 : period === 'sunset' ? 0xffac78 : period === 'dawn' ? 0xffcfaa : 0xffe6c7)
    sun.intensity = night ? 1.5 : period === 'sunset' ? 4.25 : 5.9
    sun.position.copy(night ? sunNight : sunDay)
    scene.fog = night ? new THREE.Fog(0x131b2d, 30, 115) : new THREE.Fog(0xa9c7ee, 22, 150)
    renderer.toneMappingExposure = night ? 1.12 : 1.05
    renderer.shadowMap.needsUpdate = true
  }
  function prepare() {
    if (!flat) {
      flat = buildFlat(scene, kit, low)
      flat.room.garden.update(view.sprouts,choice)
      actors = createActors(scene, art, { ...hooks, duvet: flat.room.duvetSleep, roomMeshes: flat.roomMeshes,
        warmModel, select(id) { picked = id },
        motionState(state) {
          if (state === 'error') cancelPick()
          hooks.motionState?.(state)
        },
        modelState(state) {
          if (state === 'error') cancelPick()
          hooks.modelState?.(state)
        },
        redraw() { renderer.shadowMap.needsUpdate = true; redraw() },
      })
      actors.update(view)
      shareLights(scene)
      frameShot(Object.hasOwn(shots, pose) ? pose : 'all')
    }
    if (dirty || !ready || (!post && hdr)) {
      dirty = false
      resize()
      light()
      flat.room.setSleep(actors.covered)
      flat.room.setCooking(actors.activity === 'kitchen')
    }
  }
  function render(dt) {
    prepare()
    if (motion) elapsed += dt
    kit.tick(motion ? dt : 0, elapsed)
    // 烛光会在 tick 重新计算亮度，关灯时也要熄灭。
    if (!view.scene.light) for (const lamp of kit.lights) if (lamp.isPointLight) lamp.intensity = 0
    flat.shafts.tick(elapsed)
    actors.tick(elapsed)
    if (pending) walkIfReady()
    if (pose === 'portrait' || pose === 'face' || pose === 'cat') follow()
    controls.update(dt)
    actors.align(camera)
    flat.room.updateCutaway(camera.position)
    flat.city.updateCutaway(camera.position)
    if (elapsed - shadowTime > (low ? .28 : .09)) {
      renderer.shadowMap.needsUpdate = true
      shadowTime = elapsed
    }
    if (post) post.composer.render(dt)
    else renderer.render(scene, camera)
    if (!ready) {
      ready = true
      hooks.ready?.()
    }
    actors.rendered()
  }
  function draw(now) {
    frame = 0
    if (!displayable() || !view) return
    const fps = software ? (dragging ? 12 : 6) : low ? 18 : 32
    if (now - last < 1000 / fps - 1 && last) return queue()
    try {
      // 软件 WebGL 的单帧可能很慢，不让动画在浏览器的 GPU 队列中不断堆积。
      if (fence) {
        if (gl.clientWaitSync(fence, 0, 0) === gl.TIMEOUT_EXPIRED) return queue()
        gl.deleteSync(fence)
        fence = null
      }
      if (!flat) {
        prepare()
        // 先提交编译，在下一帧再查询并行着色器进度。退出时取消帧，
        // 避免 compileAsync 的定时器访问已经释放的旧材质。
        renderer.setRenderTarget(post?.composer.readBuffer ?? null)
        try { renderer.compile(scene, camera) } finally { renderer.setRenderTarget(null) }
        compiling = true
        return queue()
      }
      if (compiling && renderer.info.programs.some(program => !program.isReady())) return queue()
      compiling = false
      render(last ? clamp((now - last) / 1000, 0, .25) : 0)
      if (software && !disposed) fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0)
      last = now
    } catch (error) {
      lost = true
      hooks.error('公寓绘制失败，请重新打开房间。')
      return
    }
    if (motion || dirty) queue()
  }
  controls.addEventListener('start', () => { dragging = true })
  controls.addEventListener('end', () => { dragging = false; redraw() })
  controls.addEventListener('change', () => {
    if (dragging) pose = ''
    const p = controls.target
    aim.set(clamp(p.x, -.5, TERRACE.right + .5), clamp(p.y, 0, WH), clamp(p.z, -.5, TERRACE.back + .5))
    camera.position.add(aim.sub(p))
    p.add(aim)
    if (!motion || dragging) redraw()
  })
  let origin, tapTimer, marker, markerTimer, pending
  function mark(point, color) {
    if (!marker) {
      marker = new THREE.Mesh(new THREE.RingGeometry(.64, 1, 40),
        new THREE.MeshBasicMaterial({ transparent: true, opacity: .93, depthWrite: false, side: THREE.DoubleSide }))
      marker.rotation.x = -Math.PI / 2
      marker.userData.noAO = true
      scene.add(marker)
    }
    marker.material.color.setHex(color)
    marker.position.copy(point)
    marker.position.y += .014
    marker.scale.setScalar(clamp(camera.position.distanceTo(point) * .014, .13, .35))
    marker.visible = true
    clearTimeout(markerTimer)
    markerTimer = setTimeout(() => { marker.visible = false; redraw() }, 1350)
    redraw()
  }
  function cancelPick() {
    origin = null
    clearTimeout(tapTimer)
    clearTimeout(markerTimer)
    clearTimeout(pending?.timeout)
    pending = null
    if (marker) marker.visible = false
  }
  function walkIfReady() {
    if (!pending || !displayable()) return
    const { point, mode, accepted } = pending
    const current = view.world.mode
    if (current !== mode && current !== 'walk') return cancelPick()
    if (!accepted || !motion || actors.activity !== current || (current !== 'walk' && current !== 'loft')) return
    clearTimeout(pending.timeout)
    pending = null
    if (!actors.walkTo(point)) {
      mark(point, 0xff714a)
      hooks.hint?.('走不到那里，试试离家具远一点的空地。')
      return
    }
    if (['portrait', 'face', 'cat'].includes(pose)) command('all')
    mark(point, 0x3df2cc)
    hooks.hint?.(point.y > 1 ? '正往楼上走。' : '正往标记处走。')
  }
  async function go(point) {
    if (pending) {
      pending.point = point
      mark(point, 0xffbd48)
      return
    }
    const mode = view.world.mode
    const accepted = motion && (mode === 'walk' || mode === 'loft')
    const request = pending = { point, mode, accepted }
    const fail = () => {
      if (pending !== request) return
      cancelPick()
      mark(request.point, 0xff714a)
      hooks.hint?.(actors.activity !== view.world.mode ? '动作还没载入，请稍后再点地面。' : '请切到散步并恢复播放后再点地面。')
    }
    request.timeout = setTimeout(fail, 9000)
    if (accepted && actors.activity === mode) return walkIfReady()
    mark(point, 0xffbd48)
    if (accepted) return hooks.hint?.('等动作载入就出发。')
    hooks.hint?.(['walk', 'loft'].includes(mode) ? '恢复播放后就出发。' : '正在切到散步，稍后走到标记处。')
    try { request.accepted = !!(await hooks.requestWalk?.()) } catch { return fail() }
    if (pending !== request) return
    if (!request.accepted) return fail()
    walkIfReady()
  }
  function moved(e) {
    return !origin || e.pointerId !== origin.id ||
      Math.hypot(e.clientX - origin.x, e.clientY - origin.y) > (e.pointerType === 'touch' ? 9 : 5)
  }
  listen(canvas, 'pointerdown', e => {
    clearTimeout(tapTimer)
    origin = ready && e.isPrimary && e.button === 0 && !e.ctrlKey && !e.metaKey && !e.shiftKey
      ? { x: e.clientX, y: e.clientY, id: e.pointerId } : null
  })
  listen(canvas, 'pointermove', e => { if (moved(e)) origin = null })
  listen(canvas, 'pointercancel', () => { origin = null })
  listen(canvas, 'pointerup', e => {
    const tap = !moved(e) && e.button === 0
    origin = null
    if (!tap || !displayable()) return
    const rect = canvas.getBoundingClientRect()
    uv.set((e.clientX - rect.left) * 2 / rect.width - 1, 1 - (e.clientY - rect.top) * 2 / rect.height)
    if (Math.abs(uv.x) > 1 || Math.abs(uv.y) > 1) return
    cast.setFromCamera(uv, camera)
    const hit = pickSurface(cast, flat)
    picked = null
    actors.pick(cast)
    const id = picked || flat.room.garden.pick(cast), mode = view.world.mode
    // 松开时锁定世界坐标。等双击窗口过去后再执行，移动中的住客和镜头不会改变落点。
    tapTimer = setTimeout(() => {
      if (!displayable() || mode !== view.world.mode) return
      if (id) return hooks.select?.(id)
      if (!hit) return hooks.hint?.('请点房间里的地板或地毯。')
      if(hit.fixture) return hooks.fixture?.(hit.fixture)
      if (hit.message) {
        mark(hit.point, 0xff714a)
        return hooks.hint?.(hit.message)
      }
      go(hit.point)
    }, 250)
  })
  listen(canvas, 'dblclick', e => {
    clearTimeout(tapTimer)
    if (ready && e.button === 0) command('face')
  })
  listen(canvas, 'webglcontextlost', () => { lost = true; visibility(); hooks.error('公寓画面已中断，请重新打开房间。') })
  listen(document, 'visibilitychange', visibility)
  const observer = new ResizeObserver(visibility)
  observer.observe(canvas)
  const inView = new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; visibility() })
  inView.observe(canvas)
  return {
    update(next) {
      if (disposed) return
      // 中途改选只废弃请求。等显卡链接完成后再释放，避免查询正在删除的程序。
      view = next
      flat?.room.garden.update(view.sprouts,choice)
      actors?.update(view)
      walkIfReady()
      renderer.shadowMap.needsUpdate = true
      redraw()
    },
    options(options = {}) {
      const reduce = compact || !!options.low
      if (low !== reduce) { low = reduce; dropPost() }
      motion = options.motion !== false
      if(choice!==(options.choice||'')){
        choice=options.choice||''
        if(view)flat?.room.garden.update(view.sprouts,choice)
      }
      controls.enableDamping = motion && !software
      walkIfReady()
      redraw()
    },
    command,
    photo() {
      if (!ready || !view || !displayable()) return ''
      const marked = marker?.visible
      if (marked) marker.visible = false
      try {
        render(0)
        return canvas.toDataURL('image/png')
      } finally {
        if (marked) { marker.visible = true; redraw() }
      }
    },
    destroy() {
      if (disposed) return
      disposed = true
      finishWarm?.()
      cancelPick()
      cancelAnimationFrame(frame)
      clearTimeout(idle)
      listeners.abort()
      observer.disconnect()
      inView.disconnect()
      controls.dispose()
      if (fence) gl.deleteSync(fence)
      dropPost()
      actors?.destroy()
      for (const { sky, baked } of envs.values()) { sky.dispose(); baked?.dispose() }
      envs.clear()
      const resources = new Set()
      scene.traverse(o => {
        if (o.isInstancedMesh) resources.add(o)
        if (o.shadow) resources.add(o.shadow)
        if (o.geometry) resources.add(o.geometry)
        for (const m of Array.isArray(o.material) ? o.material : [o.material]) if (m) {
          resources.add(m)
          for (const v of Object.values(m)) if (v?.isTexture) resources.add(v)
        }
      })
      for (const resource of resources) resource.dispose()
      scene.clear()
      renderer.dispose()
      // 同一画布再次打开时浏览器会复用上下文，先还原 Three 上传二维贴图用过的解包状态。
      if (!gl.isContextLost()) {
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false)
        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false)
      }
    },
  }
}
