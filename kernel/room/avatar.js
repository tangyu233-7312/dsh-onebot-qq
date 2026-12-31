// 模板是数据，不导入脚本、外部资源或用户指定路径。配色与零件分开，改颜色不必懂建模。
import { readFileSync } from 'node:fs'
import { sanitizeSensitive } from '../format.js'

const base = {
  hair: 0x39304f, braid: 0x28223f, ribbon: 0xff704d, face: 0xffcfaa, eyes: 0x2e2038,
  outfit: 'coat', trim: 'quilt', socks: 0xffefd8, blush: 0xf58477, pants: 0x47405f,
}
export function template() {
  return JSON.parse(readFileSync(new URL('../../examples/room-avatar.json', import.meta.url),'utf8'))
}

function check(ok, error) { if (!ok) throw new Error('住客模板 · ' + error) }
function fields(o, keys) {
  check(o && Object.getPrototypeOf(o) === Object.prototype && Object.keys(o).every(k=>keys.includes(k)), '存在未知字段或格式错误')
}
function vector(v, low, high) {
  check(Array.isArray(v) && v.length===3 && v.every(x=>Number.isFinite(x)&&x>=low&&x<=high), '坐标、尺寸或旋转超出范围')
  return v.map(x=>Math.round(x*1000)/1000)
}
function rgb(c) {
  check(typeof c==='string' && /^#[\da-f]{6}$/i.test(c),'颜色必须使用 #RRGGBB')
  return parseInt(c.slice(1),16)
}
export function avatarModel(source) {
  fields(source,['format','name','colors','parts'])
  const {format,name,colors,parts} = source
  check(format==='qq-room/1','请下载当前版本的模板')
  check(typeof name==='string' && /^[\p{L}\p{N} ·_-]{1,24}$/u.test(name) && name.trim() && !sanitizeSensitive(name).hits.length, '请填写不含隐私的名字')
  fields(colors,Object.keys(base))
  for(const color of Object.values(colors)) rgb(color)
  check(Array.isArray(parts) && parts.length>0 && parts.length<=140 && JSON.stringify(source).length<=42000,'请保留 1 到 140 个部件，模板请控制在 42,000 字符以内')
  return parts.map(part => {
    fields(part,['shape','joint','at','size','color','rotate'])
    const {shape,joint='body',at,size,color,rotate=[0,0,0]}=part
    check(typeof color==='string','请填写有效的颜色或配色名称')
    check(['box','soft','cushion','bead','round','ball','rod','pot','cap','cone'].includes(shape)
      || typeof shape==='string' && /^(?:curl|fringe|fin|tuft|lock)[LR]$/.test(shape),'不支持的几何体')
    check(['body','eyes','armL','armR','legL','legR','phone','book','mic','brush'].includes(joint),'不支持的动作关节')
    const [x,y,z]=vector(at,-1,2.45)
    check(Math.abs(x)<=.86 && Math.abs(z)<=.86 && y>=0,'零件超出角色边界')
    const [rx,ry,rz]=vector(rotate,-6.284,6.284)
    return [shape,x,y,z,...vector(size,.004,1.86),rgb(Object.hasOwn(colors,color)?colors[color]:color),rz,ry,rx,joint]
  })
}
