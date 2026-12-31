import assert from 'node:assert/strict'
import test from 'node:test'
import { crc32, inflateSync } from 'node:zlib'
import { initialLayout } from '../kernel/room/layout.js'
import { roomPhoto } from '../kernel/room/photo.js'

function validatePhoto(png) {
  assert.ok(Buffer.isBuffer(png))
  assert.equal(png.toString('hex', 0, 8), '89504e470d0a1a0a')
  const width = png.readUInt32BE(16), height = png.readUInt32BE(20)
  assert.ok(width >= 800 && height >= 720)
  const chunks = []
  for (let pos=8; pos<png.length;) {
    const end = pos + 8 + png.readUInt32BE(pos)
    assert.equal(crc32(png.subarray(pos+4,end)), png.readUInt32BE(end))
    const type = png.toString('ascii', pos+4, pos+8)
    assert.ok(['IHDR','IDAT','IEND'].includes(type), '只允许图像数据，不附加私有元数据')
    if (type === 'IDAT') chunks.push(png.subarray(pos+8,end))
    pos = end + 4
  }
  const raw = inflateSync(Buffer.concat(chunks))
  assert.equal(raw.length, (width*3+1)*height)
  assert.ok(new Set(raw.subarray(raw.length>>2, raw.length>>1)).size > 100, '房间内有明暗细节')
  return { width, height, raw }
}

// 用三条色带表示发顶、裙摆和鞋底。其他像素虽有纯红色值，透明度为零。
function sampleFrame() {
  const width=36, height=64
  const rgba=new Uint8Array(width*height*4)
  for (let y=0; y<height; y++) for (let x=0; x<width; x++) {
    rgba.set(y<12 ? [255,0,255,255] : y>=52 ? [0,255,0,255] : y>=40 && y<46 ? [0,255,255,255] : [255,0,0,0], (y*width+x)*4)
  }
  return { width, height, rgba }
}

function sampleColors(png) {
  const { width, height, raw } = validatePhoto(png)
  let head=0, feet=0, hem=0, transparent=0
  for (let y=0, offset=0; y<height; y++) {
    assert.equal(raw[offset++],1)
    let r=0,g=0,b=0
    for (let x=0; x<width; x++) {
      r=(r+raw[offset++])&255
      g=(g+raw[offset++])&255
      b=(b+raw[offset++])&255
      if (r>245 && g<10 && b>245) head++
      if (r<10 && g>245 && b<10) feet++
      if (r<10 && g>245 && b>245) hem++
      if (r>245 && g<10 && b<10) transparent++
    }
  }
  return { head, feet, hem, transparent }
}

test('小屋无需浏览器即可拍照，画面随时段和活动变化，无需读取私有留言', async () => {
  const state = initialLayout()
  Object.defineProperty(state.gifts[0], 'note', { enumerable: true, get() { throw new Error('不能读取留言') } })
  state.period = 'day'
  const day = await roomPhoto(state, 'chat')
  validatePhoto(day)
  state.period = 'night'
  state.light = false
  const night = await roomPhoto(state, 'rest')
  validatePhoto(night)
  assert.ok(!day.equals(night))
})

test('小屋拍照响应开始前和渲染中的取消，畸形布置不能进入渲染', async () => {
  const state = initialLayout()
  await assert.rejects(roomPhoto(state, 'walk', AbortSignal.abort()), { name: 'AbortError' })
  const controller = new AbortController()
  const running = roomPhoto(state, 'walk', controller.signal)
  controller.abort()
  await assert.rejects(running, { name: 'AbortError' })
  state.layout.bed.x = Infinity
  await assert.rejects(roomPhoto(state, 'walk'), /无效/)
})

test('明信片按透明原画描绘住客，出门露出全身，游泳时水面遮住下半身', async () => {
  const frame=sampleFrame()
  const state={ ...initialLayout(), period:'day', location:'park' }
  const park=sampleColors(await roomPhoto(state, '', undefined, frame))
  assert.ok(park.head>200 && park.feet>200 && park.hem>200)
  assert.equal(park.transparent,0)
  state.location='home'
  const swim=sampleColors(await roomPhoto(state, 'swim', undefined, frame))
  assert.ok(swim.head>200)
  assert.equal(swim.hem,0)
  assert.equal(swim.feet,0)
  assert.equal(swim.transparent,0)
})

test('明信片优先采用已保存的自定义模板，不读取独立原画', async () => {
  const state={ ...initialLayout(), period:'day', location:'cafe', avatar:{
    format:'qq-room/1', name:'测试住客', colors:{},
    parts:[{ shape:'box', at:[0,.6,0], size:[.48,1.2,.48], color:'#FF00FF' }],
  } }
  const frame={ get rgba() { throw new Error('自定义住客不应尝试读取独立素材') } }
  const custom=sampleColors(await roomPhoto(state, '', undefined, frame))
  assert.ok(custom.head>100)
  delete state.avatar
  const missing=sampleColors(await roomPhoto(state, ''))
  assert.equal(missing.head,0)
})
