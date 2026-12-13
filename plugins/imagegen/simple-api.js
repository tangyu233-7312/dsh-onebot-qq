import fs from 'node:fs'
import { detectImageMediaType } from '../../kernel/format.js'
import { saveBuf, fetchWithTimeout, fetchJsonOrThrow, LOCAL_SIZE_MAP } from './local-runtime.js'
import { IMG_EXT } from './local-runtime.js'
// ─────────────────────────────────────────────────────────────────────────────
// 本机 ComfyUI（PC 独有）
//
// 为什么单开一层而不是加第三种"协议"：本地和远端是**两条并存的线**，
// 不是二选一 —— 本地活就用本地（免费、约 11 秒），本地没起来就回落中转站。
// 所以它挂在"来源"上，不改 `credentials.gptImage.protocol`（那个仍然描述中转站怎么说话）。
//
// 两种适配器（localAdapter）：native = 官方 ComfyUI 本体（8188 原生 API，见 native.js，**默认**）；
// simple-api = 带 /api/generate 的自建包装 HTTP 接口（本文件 comfyGenerate，旧配置兼容）。
// ─────────────────────────────────────────────────────────────────────────────

/** 本地尺寸映射：插件按比例给的是 1536 档，8GB 显存上比 1280² 还险，降一档。 */
const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, Number(ms) || 0)))

/**
 * 本地 ComfyUI 是否**真的能出图**。
 * 判据是 `/api/status` 里的 `comfy.alive`：8899 活着但 8188 没起来时它是 false，
 * 那种情况提交任务会 500，不如现在就判掉、直接回落。
 * **不抛错**：探不通只是"没有本地"，由调用方决定回落还是报错。
 * @returns {Promise<{ok:boolean, reason:string, gpu?:string, vramFreeMB?:number}>}
 */
export async function probeLocalComfy(baseUrl, timeoutMs = 2000) {
  const base = String(baseUrl || '').replace(/\/+$/, '')
  if (!base) return { ok: false, reason: '没配本地地址' }
  try {
    const res = await fetchWithTimeout(base + '/api/status', { method: 'GET' }, timeoutMs, '本地生图探测')
    if (!res.ok) return { ok: false, reason: '本地服务返回 HTTP ' + res.status }
    const j = await res.json()
    const comfy = j && j.comfy ? j.comfy : {}
    if (!comfy.alive) return { ok: false, reason: 'ComfyUI 主程序没起来（' + (comfy.error || '8188 不通') + '）' }
    const vramFreeMB = Number(comfy.vram_free) > 0 ? Math.round(Number(comfy.vram_free) / 1048576) : 0
    return { ok: true, reason: '', gpu: String(comfy.gpu || ''), vramFreeMB }
  } catch (e) {
    return { ok: false, reason: String(e && e.message ? e.message : e).slice(0, 120) }
  }
}

/**
 * 列本机服务里**实际可用**的模型名。
 * 为什么要有：模型标识是每套服务自己的事（有人叫 zimage、有人叫 sdxl、有人叫 flux1-dev），
 * 插件里写死任何一个都是错的 —— 所以让服务自己报，用户照着填。
 * 兼容两种常见形状：`{ models: { key: {label} } }` 和 `{ models: [key,...] }`。
 * @returns {Promise<{ok:boolean, items:Array<{id:string,label:string}>, reason:string}>}
 */
export async function listLocalModels(baseUrl, timeoutMs = 5000) {
  const base = String(baseUrl || '').replace(/\/+$/, '')
  if (!base) return { ok: false, items: [], reason: '没配本地服务地址' }
  let j
  try {
    j = await fetchJsonOrThrow(base + '/api/status', { method: 'GET' }, timeoutMs, '读取本机模型')
  } catch (e) {
    return { ok: false, items: [], reason: String(e && e.message ? e.message : e).slice(0, 120) }
  }
  const raw = j && j.models
  const items = []
  if (Array.isArray(raw)) {
    for (const one of raw) {
      if (typeof one === 'string') items.push({ id: one, label: '' })
      else if (one && (one.id || one.name || one.model)) items.push({ id: String(one.id || one.name || one.model), label: String(one.label || '') })
    }
  } else if (raw && typeof raw === 'object') {
    for (const [id, v] of Object.entries(raw)) {
      const label = v && typeof v === 'object' ? String(v.label || '') : (typeof v === 'string' ? v : '')
      items.push({ id, label })
    }
  }
  if (!items.length) return { ok: false, items: [], reason: '服务没报出模型清单（可能不是 /api/status 这套接口）' }
  return { ok: true, items, reason: '' }
}

/**
 * 本地 ComfyUI 出图：提交 → 轮询 → 取图。
 *
 * 状态机（server.py 的 /api/progress 只有这几种）：
 *   running / pending / waiting → 继续等（waiting 是"还不在队列里"的瞬时态，**不是失败**）
 *   done + images[]             → 成功，取第一张
 *   done + 空 images            → ComfyUI 执行出错（它把错误吞在 status 里）
 *   unknown                     → 8188 主程序挂了
 * 超时用调用方给的总预算，不无限等。
 */
export async function comfyGenerate({ prompt, refs, size, timeoutMs, local, tmp, log }) {
  const base = String(local.baseUrl || '').replace(/\/+$/, '')
  // 模型名**由用户自己填**（每个服务/每台机器都可能不同）；留空就不传，
  // 让服务端用它自己的默认 —— 插件里不假定任何具体模型。
  const model = String(local.model || '').trim()
  const sizeStr = String(size || '1024x1024')
  const mapped = LOCAL_SIZE_MAP[sizeStr]
  const [wRaw, hRaw] = sizeStr.split('x')
  const dim = mapped || { w: Number(wRaw) || 1024, h: Number(hRaw) || 1024 }
  const totalMs = Math.max(10000, Number(timeoutMs) || 240000)

  // 图生图：底图必须先传到 ComfyUI 的 input 目录（它自己的 LoadImage 只认那里）
  let initImage = ''
  if (refs && refs.length) {
    const buf = fs.readFileSync(refs[0])
    const mediaType = detectImageMediaType(buf)
    const ext = IMG_EXT[mediaType] || 'png'
    const name = 'qqbot_' + Date.now() + '.' + ext
    const up = await fetchJsonOrThrow(base + '/api/upload', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name, data: 'data:' + mediaType + ';base64,' + buf.toString('base64') }),
    }, Math.min(totalMs, 60000), '本地生图(上传底图)')
    if (!up.ok) throw new Error('上传底图失败：' + (up.error || '未知原因'))
    initImage = String(up.name || name)
  }

  const body = { prompt, width: dim.w, height: dim.h, seed: 0, batch: 1 }
  if (model) body.model = model
  if (initImage) {
    body.init_image = initImage
    body.denoise = Number(local.denoise) > 0 ? Number(local.denoise) : 0.65
  }
  const sub = await fetchJsonOrThrow(base + '/api/generate', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }, Math.min(totalMs, 60000), '本地生图(提交)')
  if (!sub.ok) {
    const detail = sub.error || JSON.stringify(sub.node_errors || '').slice(0, 160) || '未知原因'
    throw new Error('提交失败：' + detail)
  }
  const pid = String(sub.prompt_id || '')
  if (!pid) throw new Error('提交成功但没拿到 prompt_id')

  const tSubmit = Date.now()
  const deadline = tSubmit + totalMs
  let lastState = ''
  while (Date.now() < deadline) {
    await sleep(1500)
    let st = null
    try {
      st = await fetchJsonOrThrow(base + '/api/progress/' + encodeURIComponent(pid), { method: 'GET' }, 15000, '本地生图(进度)')
    } catch (e) {
      lastState = String(e && e.message ? e.message : e)
      continue
    }
    const state = String((st && st.state) || '')
    if (state === 'done') {
      const name = (st.images || [])[0]
      if (!name) throw new Error('任务结束但没出图（ComfyUI 执行出错，去看它自己的窗口）')
      const img = await fetchWithTimeout(base + '/image/' + encodeURIComponent(name), { method: 'GET' }, totalMs, '本地生图(取图)')
      if (!img.ok) throw new Error('取图 HTTP ' + img.status)
      const buf = Buffer.from(await img.arrayBuffer())
      if (!buf.length) throw new Error('取到的图是空的')
      if (log) {
        const used = Math.max(0, Date.now() - tSubmit)
        log.info('[生图] 本地出图完成（' + (model || '服务端默认模型') + ' ' + dim.w + 'x' + dim.h + '，' + (used / 1000).toFixed(1) + 's）')
      }
      return saveBuf(buf, tmp)
    }
    if (state === 'unknown') {
      throw new Error('ComfyUI 主程序没响应了（' + ((st && st.error) || '8188 不通') + '）')
    }
    lastState = state || lastState
  }
  throw new Error('本地生图超时（' + Math.round(totalMs / 1000) + 's，最后状态 ' + (lastState || '?') + '）')
}
