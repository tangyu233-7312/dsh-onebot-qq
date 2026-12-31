// 只允许实例管理员离线安装的固定素材。控制台传动作名，不接收文件路径或网址。
import { createHash } from 'node:crypto'
import { lstat, open, readFile, realpath } from 'node:fs/promises'
import path from 'node:path'

import { inflateSync } from 'node:zlib'

const pack = 'dsh-v2'
const sha256 = data => createHash('sha256').update(data).digest('hex')
async function checkedFile(dataDir, folder, name, limit) {
  const root = await realpath(dataDir)
  const file = path.join(root,'room-assets',folder,name)
  const meta = await lstat(file)
  if (!meta.isFile() || meta.size > limit || await realpath(file) !== file) throw new Error('素材路径异常')
  return file
}
async function asset(dir, folder, name, limit, hash) {
  const bytes = await readFile(await checkedFile(dir,folder,name,limit))
  if (sha256(bytes) !== hash) throw new Error('素材版本不匹配')
  return bytes
}

// 清单锁定非商用原画出处、各页内容摘要、帧数及离线缩略帧。
async function manifest(dir) {
  const data = await asset(dir,pack,'manifest.json',8192,'553c7d7d649005b7c5beb8bbe4b937b973ea671ab91723c6733c7e7470baf267')
  return JSON.parse(data).entries
}
export async function hasMotions(dir) {
  try { return !!await manifest(dir) } catch { return false }
}

// 此包的网格、骨骼和表情来自作者的 LOD2。仅传用户选中的固定 GLB，
// 清单内分块逐个校验，避免一次分配完整文件、Base64、JSON 三份副本。
async function modelManifest(dir) {
  const data=await asset(dir,'feiyu-v1','manifest.json',4096,'faa465273ef762c4358c1d2bdb758846ff554f1a172b3777f81651647d310096')
  return JSON.parse(data)
}
export async function modelInfo(dir) {
  try {
    const {bytes,step,parts}=await modelManifest(dir)
    await checkedFile(dir,'feiyu-v1','bluebell.glb',bytes)
    return {bytes,step,count:parts.length}
  } catch { return null }
}
export async function modelPart(dir,index) {
  try {
    const {bytes,step,parts}=await modelManifest(dir)
    if(!Number.isSafeInteger(index)||index<0||index>=parts.length) throw new Error()
    const file=await checkedFile(dir,'feiyu-v1','bluebell.glb',bytes)
    const offset=index*step
    const data=Buffer.alloc(Math.min(step,bytes-offset))
    const handle=await open(file,'r')
    try {
      const {bytesRead}=await handle.read(data,0,data.length,offset)
      if(bytesRead!==data.length||sha256(data)!==parts[index]) throw new Error()
    } finally { await handle.close() }
    return {ok:true,part:data.toString('base64')}
  } catch { return {ok:false,error:'模型包不可用'} }
}
export async function motion(dir, id, index=0) {
  try {
    const entries = await manifest(dir)
    if(typeof id==='string' && Object.hasOwn(entries,id) && Number.isSafeInteger(index) && index>=0) {
      const {w,h,frames,tiles}=entries[id]
      const {size,hash}=tiles[index]
      const raw=await asset(dir,pack,id+'-'+index+'.webp',size,hash)
      return {ok:true,webp:raw.toString('base64'),w,h,frames}
    }
  } catch {}
  return {ok:false,error:'原画资源不可用，请检查素材包'}
}

// 花园和明信片只读单帧，不解码整套动作，像素压缩包同样按清单验证。
export async function still(dir,id) {
  try {
    const entries=await manifest(dir)
    if(typeof id!=='string'||!Object.hasOwn(entries,id)) return
    const {w:width,h:height,still:{size,hash}}=entries[id]
    const data=JSON.parse(await asset(dir,pack,id+'.json',size,hash))
    const rgba=inflateSync(Buffer.from(data.rgba,'base64'),{maxOutputLength:width*height*4})
    if(rgba.length===width*height*4) return {width,height,rgba}
  } catch {}
}
