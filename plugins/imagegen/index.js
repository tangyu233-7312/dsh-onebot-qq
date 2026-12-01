/**
 * imagegen.js — 生图 / 图生图 / 头像子插件（id: imagegen，order: 60）
 *
 * 生图协议（`credentials.gptImage.protocol`；环境变量 `QQ_IMAGEGEN_PROTOCOL` 优先）：
 *   · `openai-images`（默认）：`POST {base}/images/generations`（JSON 文生图）+
 *     `POST {base}/images/edits`（multipart 图生图；重复 `image` 字段 = 多张参考，顺序即传入顺序）。
 *   · `openai-chat`：`POST {base}/chat/completions`（JSON，messages 里放文本 + 参考图 data URL）。
 *     适合只提供 chat 出图能力的中转站；响应尽量宽容地解析 URL / base64 / markdown 图 / data URI。
 *
 * 凭据纪律：**代码里不写死任何 apiKey / baseUrl** —— 实例配置 `credentials.gptImage`
 * （`bot.credentials` / `setup(bot, opts)` 的 `opts.credentials`）注入，或环境变量：
 *   QQ_IMAGEGEN_API_KEY / QQ_IMAGEGEN_BASE_URL / QQ_IMAGEGEN_MODEL。
 * 没配置时工具报"未配置生图凭据"的友好错误，不抛底层 401。
 *
 * 平台边界：生图快照写 `resolveTmpDir('imagegen')`（系统临时目录下专用子目录，Windows 可用）；
 * 参考图白名单用 `isInsidePath()`（Windows 反斜杠/大小写正确）；发送媒体用 `cqImage()`。
 *
 * 四条实测纪律（都对应踩过的坑，改代码前先读）：
 *   ① **冷却被挡 = 不生成、不排队**：冷却内再调直接返回 `{blocked:true,retryAfterMs,suggestedText}`，
 *      本插件**不代答**，由模型自己回一句后结束本轮。
 *   ② **失败 = 到此为止**：工具侧**不重试、不改写提示词再调一次**；失败时本插件自己发一句
 *      `imageFail` 句池话术（零 token），并在抛回模型的错误里写明"已代答、别补话、别重试"
 *      —— 一次失败只对应一条消息（旧实现里模型自发改写重试导致用户先看到"画不过来"）。
 *   ③ **冷却计的是触发次数（含失败）**：从触发那一刻起算，防上游抖动时反复打、反复花钱。
 *   ④ **「在画了」只在真调工具时发（execute 里）**：绝不按用户文本关键词提前应声。
 */

import fs from 'node:fs'
import path from 'node:path'
import { detectImageMediaType, extractText, imagePixelSize, pickImageSizeByRatio } from '../../kernel/format.js'
import { isInsidePath } from '../../platform/paths.js'
import { cqImage } from '../../platform/cq-file.js'
import { atomicWriteFileSync } from '../../platform/atomic.js'
import { DEFAULT_OPTIMIZE_PROMPT, refinePrompt } from './prompt-refine.js'
import { nativeGenerate, probeNative, listNativeModels } from './native.js'
import { saveBuf, fetchWithTimeout, fetchJsonOrThrow, LOCAL_SIZE_MAP } from './local-runtime.js'

// 句池取不到时的兜底话（不带角色口吻，换人设也不会穿帮）
const FALLBACK_ACK = '在画了，稍等'
const FALLBACK_BUSY = '画不过来，等会儿再叫'
const FALLBACK_FAIL = '画失败了…等会儿再试'
/** 失败回执里给用户看的错误摘要长度上限（码点）。原始错误仍进日志。 */
const FAIL_DETAIL_LIMIT = 100

/**
 * 失败回执：`画失败了…｜原因`。
 * 过滤凭据（API Key 可能出现在上游报错里）、压成一行、截断到 100 字 —— 2026-12-01 从上游同款做法移植。
 * @param {string} line 句池那句（拿不到就是兜底句）
 * @param {string} reason 归类后的短原因
 * @param {string[]} secrets 需要抹掉的敏感串（例如当前 API Key）
 */
function failReplyText(line, reason, secrets = []) {
  let safe = String(reason || '').replace(/[\r\n]+/g, ' ').trim()
  for (const s of secrets) {
    const v = String(s || '').trim()
    if (v.length >= 6) safe = safe.split(v).join('[已隐去]')
  }
  const short = Array.from(safe).slice(0, FAIL_DETAIL_LIMIT).join('')
  const base = String(line || FALLBACK_FAIL).trim() || FALLBACK_FAIL
  return short ? `${base}｜${short}` : base
}

const IMG_EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' }

/** 支持的生图协议（与 kernel/config-store.js 的校验口径一致） */
const PROTOCOLS = ['openai-images', 'openai-chat']

/** 生图错误统一带「当前协议」前缀：控制台/模型都能看出挂在哪条线上 */
function protocolError(protocol, message) {
  return new Error(`生图(${protocol}协议)失败：${message}`)
}

/**
 * 控制台的「额外请求字段」→ 对象。
 * 空/未填 = {}（完全不加字段，行为与旧版一致）；非法 JSON 直接报错（宁可不发，也不静默失效）。
 */
function parseExtraBody(raw) {
  const text = String(raw == null ? '' : raw).trim()
  if (!text || text === '{}') return {}
  let parsed
  try { parsed = JSON.parse(text) } catch (e) {
    throw new Error(`「额外请求字段」不是合法 JSON（${e.message}）：${text.slice(0, 120)}`)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('「额外请求字段」必须是 JSON 对象，例如 {"watermark": false}')
  }
  const out = {}
  for (const [k, v] of Object.entries(parsed)) {
    if (v === undefined) continue
    out[k] = v
  }
  return out
}

/** multipart 追加：对象/数组按 JSON 串，布尔用 'true'/'false'（与 OpenAI 兼容接口的习惯一致）。 */
function appendFormFields(form, extras) {
  for (const [k, v] of Object.entries(extras || {})) {
    if (v === undefined || v === null) continue
    const vals = Array.isArray(v) ? v : [v]
    for (const one of vals) {
      if (one === undefined || one === null) continue
      form.append(k, typeof one === 'object' ? JSON.stringify(one) : String(one))
    }
  }
}


/** 上游失败时把可读原因挖出来（别把整页 HTML 甩给模型） */
async function throwImagegenError(res) {
  const raw = await res.text().catch(() => '')
  let emsg = ''
  try { emsg = JSON.parse(raw).error?.message || raw } catch { emsg = `HTTP ${res.status}` }
  const err = new Error(String(emsg || `HTTP ${res.status}`).slice(0, 200))
  // 带上状态码：多级降级要靠它判断「换站也没用」的 4xx
  err.status = res.status
  throw err
}

/** 统一解析响应：`data[0].{url|b64_json}` → 本地图片路径（两条线共用） */
async function imagegenResult(res, what, timeoutMs, tmp) {
  if (!res.ok) await throwImagegenError(res)
  const data = await res.json()
  const item = (data.data || [])[0]
  if (!item) throw new Error(`${what}响应无 data`)
  if (item.url) {
    const rf = await fetchWithTimeout(item.url, { method: 'GET' }, timeoutMs, '生图图片下载')
    if (!rf.ok) throw new Error(`图片下载 HTTP ${rf.status}`)
    return saveBuf(Buffer.from(await rf.arrayBuffer()), tmp)
  }
  if (item.b64_json) return saveBuf(Buffer.from(item.b64_json, 'base64'), tmp)
  throw new Error('无法取得图片内容')
}

/**
 * 从一个值里尽量宽容地挖出图片引用：data URI / markdown 图 / 裸 URL / 纯 base64。
 * 返回 `{kind:'b64', mediaType?, data}` 或 `{kind:'url', url}`；挖不到返回 null。
 */
function extractImageRef(value) {
  if (value == null) return null
  if (typeof value === 'object') {
    // 常见形态：{ url } / { image_url: { url } } / { b64_json } / { data } / { image } / { text }
    for (const key of ['url', 'b64_json', 'data', 'image', 'image_url', 'content', 'text']) {
      if (!(key in value)) continue
      const found = extractImageRef(value[key])
      if (found) return found
    }
    return null
  }
  const text = String(value || '').trim()
  if (!text) return null
  // ① data URI（有些网关直接把图 base64 嵌进 content，甚至整条消息就是 data URI）
  const dataUri = /data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)/i.exec(text)
  if (dataUri) return { kind: 'b64', mediaType: dataUri[1].toLowerCase(), data: dataUri[2].replace(/\s+/g, '') }
  // ② markdown 图 `![alt](url)`
  const md = /!\[[^\]]*\]\(\s*([^)\s]+)\s*\)/i.exec(text)
  if (md) return extractImageRef(md[1])
  // ③ 裸 http(s) URL（chat 出图最常见的返回形态）
  const url = /https?:\/\/[^\s"'<>()]+/i.exec(text)
  if (url) return { kind: 'url', url: url[0] }
  // ④ 纯 base64 大块（没有 data URI 前缀的网关）
  if (/^[A-Za-z0-9+/=\r\n]{256,}$/.test(text)) return { kind: 'b64', data: text.replace(/\s+/g, '') }
  return null
}

/** 解析 chat/completions 响应里的图片：按宽容优先级逐个字段试 */
function extractChatImage(data) {
  if (!data || typeof data !== 'object') return null
  const choice = (Array.isArray(data.choices) ? data.choices[0] : null) || {}
  const message = choice.message && typeof choice.message === 'object' ? choice.message : {}
  // ① message.images[]（部分兼容层这么返回）
  for (const item of Array.isArray(message.images) ? message.images : []) {
    const found = extractImageRef(item)
    if (found) return found
  }
  // ② message.content：字符串（含 markdown/URL/data URI）或数组（image_url / image 项与文本片段）
  const content = message.content
  if (Array.isArray(content)) {
    for (const part of content) {
      const found = extractImageRef(part)
      if (found) return found
    }
  } else if (content != null) {
    const found = extractImageRef(content)
    if (found) return found
  }
  // ③ 有些网关直接回 data[0].{url,b64_json}（与 /images 同形）
  const fromData = extractImageRef(Array.isArray(data.data) ? data.data[0] : null)
  if (fromData) return fromData
  // ④ 兜底扫整个响应（极少见；已按上面优先级排除常见形态）
  return extractImageRef(data)
}

/** 把解析出来的图片引用落成本地快照（下载 URL / 解码 base64） */
async function materializeChatImage(found, timeoutMs, tmp, protocol) {
  if (found?.kind === 'b64') {
    const buf = Buffer.from(found.data, 'base64')
    if (!buf.length) throw protocolError(protocol, '响应里的 base64 图片为空')
    return saveBuf(buf, tmp)
  }
  if (!found?.url) throw protocolError(protocol, '响应里没有可下载的图片地址')
  const res = await fetchWithTimeout(found.url, { method: 'GET' }, timeoutMs, '生图(chat协议)图片下载')
  if (!res.ok) throw protocolError(protocol, `图片下载 HTTP ${res.status}`)
  const buf = Buffer.from(await res.arrayBuffer())
  const head = buf.subarray(0, 64).toString('utf8').trimStart().toLowerCase()
  if (!buf.length || head.startsWith('<')) throw protocolError(protocol, '下载到的内容不是图片（可能是 HTML/错误页）')
  return saveBuf(buf, tmp)
}

/**
 * openai-chat 协议：`POST {base}/chat/completions`，参考图以 data URL 放进 user 消息。
 * 为什么需要：部分中转站只暴露 chat/completions 出图（models 里给的是 image 模型但走 chat 接口）。
 * 失败一律抛 `生图(openai-chat协议)失败：…`（调用方统一代答 + 禁止重试）。
 */
async function chatGenerate({ prompt, refs, extras = {}, timeoutMs, downloadTimeoutMs, creds, tmp }) {
  const protocol = 'openai-chat'
  const base = String(creds.baseUrl || '').replace(/\/+$/, '')
  if (!base) throw new Error('未配置生图凭据：请设置环境变量 QQ_IMAGEGEN_BASE_URL / QQ_IMAGEGEN_API_KEY，或在实例配置 credentials.gptImage 里填')
  const content = [{ type: 'text', text: prompt }]
  for (const real of refs) {
    const buf = fs.readFileSync(real)
    const mediaType = detectImageMediaType(buf)
    content.push({ type: 'image_url', image_url: { url: `data:${mediaType};base64,${buf.toString('base64')}` } })
  }
  const body = { model: creds.model, stream: false, messages: [{ role: 'user', content }], ...extras }
  const what = refs.length ? `图生图(${refs.length}张参考)` : '生图'
  let res
  try {
    res = await fetchWithTimeout(`${base}/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${creds.apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }, timeoutMs, `${what}(chat协议)`)
  } catch (e) {
    throw protocolError(protocol, e.message)
  }
  if (!res.ok) {
    let detail = `HTTP ${res.status}`
    try {
      const raw = await res.text()
      try { detail = JSON.parse(raw).error?.message || raw || detail } catch { detail = raw || detail }
    } catch { /* 读不到 body 就用状态码 */ }
    throw protocolError(protocol, `${what}请求失败：${String(detail).slice(0, 200)}`)
  }
  let data
  try { data = await res.json() } catch { throw protocolError(protocol, `${what}响应不是 JSON（该中转站可能不支持 chat 出图）`) }
  const found = extractChatImage(data)
  if (!found) {
    throw protocolError(protocol, `${what}响应里没找到图片（支持 content 里的 URL/markdown/data URI、message.images[]、data[0].{url,b64_json}）`)
  }
  // 下载/落盘用独立的下载超时（不算进生成超时；图已出就不再换站）
  try {
    return await materializeChatImage(found, Math.max(5000, Number(downloadTimeoutMs) || 180000), tmp, protocol)
  } catch (e) {
    if (/下载/.test(String(e.message))) e.noFallback = true
    throw e
  }
}

/**
 * 参考图 / 头像白名单：只允许真实文件，且落在这些根目录下（realpath 解析，软链穿不出去）。
 * 为什么必须有：图生图会把文件内容发给第三方中转，不能让人拿任意本地文件（配置/凭据）外流。
 * 根目录 = 配置的参考图/头像目录 + 数据目录 + 平台临时根（内核注入），不写死任何机器路径。
 */
function resolveAllowedImage(file, cfg, bot) {
  const raw = String(file ?? '').trim()
  const dataDir = bot?.core?.dataDir ? String(bot.core.dataDir) : ''
  // 相对路径依次试：参考图目录（最常用）→ 数据目录（list_images 给的相对路径/工作区/上传目录）→ 头像目录
  const candidates = path.isAbsolute(raw)
    ? [raw]
    : [
      path.join(cfg.refDir, raw),
      ...(dataDir ? [path.join(dataDir, raw)] : []),
      ...(cfg.avatarDir ? [path.join(cfg.avatarDir, raw)] : []),
    ]
  const p = candidates.find((c) => { try { return fs.existsSync(c) } catch { return false } })
  if (!p) throw new Error(`图片文件不存在: ${raw}`)
  const real = fs.realpathSync(p)
  const roots = [...new Set([
    cfg.refDir,
    cfg.avatarDir,
    bot?.core?.dataDir,
    bot?.core?.tmp?.root,
  ].filter(Boolean).map((r) => path.resolve(String(r))))]
  if (!roots.some((root) => isInsidePath(root, real))) {
    throw new Error(`图片路径必须在白名单目录下（当前白名单：${roots.join(' / ')}）: ${file}`)
  }
  if (!fs.statSync(real).isFile()) throw new Error(`不是文件: ${file}`)
  return real
}

/** 按协议分派；未知协议给可读错误（带上当前值，便于控制台自检） */
async function gptGenerate(opts) {
  const protocol = String(opts?.creds?.protocol || 'openai-images')
  if (!PROTOCOLS.includes(protocol)) {
    throw new Error(`未知生图协议：${protocol}（可用 ${PROTOCOLS.join(' / ')}；改 credentials.gptImage.protocol 或环境变量 QQ_IMAGEGEN_PROTOCOL）`)
  }
  if (protocol === 'openai-chat') return chatGenerate(opts)
  return imagesGenerate(opts)
}

/** 这一张图是哪个站出的：`主站 · api.example.com` / `备用1 · relay.xx` / `本机 ComfyUI`。
 *  只进工具回执（控制台/轨迹里能看），不会发到 QQ。2026-11-29 用户要求：别再一个个站翻账单。 */
function siteOf(creds, tier, source) {
  if (source === 'local') return '本机 ComfyUI'
  let host = ''
  try { host = new URL(String(creds?.baseUrl || '')).host } catch {
    host = String(creds?.baseUrl || '').replace(/^https?:\/\//i, '').split('/')[0]
  }
  const label = Number(tier) <= 1 ? '主站' : `备用${Number(tier) - 1}`
  return host ? `${label} · ${host}` : label
}

/**
 * 秒 → 毫秒，夹在 10s~10min（每级超时用；配置里存的是秒）。
 * 2026-11-29：每一级各自配超时，所以换算放在模块层，collectFallbacks 也能用。
 */
function secToMs(value, defaultSec = 90) {
  const n = Number(value)
  const sec = Number.isFinite(n) && n > 0 ? n : defaultSec
  return Math.max(10000, Math.min(600000, Math.round(sec * 1000)))
}

/**
 * 从控制台字段收集备用接口（第 3/4 级）。
 * 每级：baseUrl 非空才算配了；protocol/model 留空跟随主站；
 * Key 优先环境变量 QQ_IMAGEGEN_KEY_3 / _4，其次控制台输入框（secret，磁盘明文但面板脱敏）。
 * 地址写错要**立刻**报错（不占冷却、不先说「在画了」），不能静默跳过一个用户以为配好的级。
 */
function collectFallbacks(cfg) {
  const out = []
  for (const n of [1, 2]) {
    const at = '备用接口 ' + n
    const baseUrl = String(cfg['fallback' + n + 'BaseUrl'] || '').trim()
    if (!baseUrl) continue
    try {
      const u = new URL(baseUrl)
      if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('proto')
    } catch { throw new Error(at + ' 的 API 地址不是合法 http(s) 地址：' + baseUrl) }
    const protocol = String(cfg['fallback' + n + 'Protocol'] || '').trim()
    if (protocol && !PROTOCOLS.includes(protocol)) {
      throw new Error(at + ' 的生图协议不支持：' + protocol + '（可用 ' + PROTOCOLS.join(' / ') + '；留空 = 跟随主站）')
    }
    const envKey = String(process.env['QQ_IMAGEGEN_KEY_' + (n + 2)] || '')
    out.push({
      baseUrl,
      protocol,
      model: String(cfg['fallback' + n + 'Model'] || '').trim(),
      apiKey: envKey || String(cfg['fallback' + n + 'ApiKey'] || ''),
      apiKeyEnv: envKey ? 'QQ_IMAGEGEN_KEY_' + (n + 2) : '',
      // 这一级自己的超时（配置里是秒）→ 毫秒；没配就用 90 秒
      timeoutMs: secToMs(cfg['fallback' + n + 'TimeoutMs'], 90),
      label: '备用' + n,
    })
  }
  return out
}


/**
 * 主站 + 备用 → 有序候选链；Key 只从环境变量名或内联取，缺 Key 的级直接跳过并留日志。
 *
 * 级别编号（2026-11-29 修）：**按实际尝试顺序**从 1 数。以前写死「主站=第2级」，
 * 是假设本机永远占第 1 级；可本机没开/没探通时整条链根本不碰本地，于是用户看到
 * 「只配了三个接口，主站却叫第2级、备用2叫第4级」——编号全错位。
 */
export function buildRemoteTiers(primary, fallbacks, log, primaryTimeoutMs = 90000) {
  const tiers = []
  if (primary.baseUrl && primary.apiKey) tiers.push({ label: '主站（第1级）', timeoutMs: Number(primaryTimeoutMs) || 90000, creds: primary })
  else if (primary.baseUrl && !primary.apiKey) log?.warn?.('[生图] 主站有地址但没 API Key，跳过（备用接口仍可尝试）')
  fallbacks.forEach((one, i) => {
    // Key 已在 collectFallbacks 里解析好（环境变量优先）；空 Key 也照打，交给服务端判断
    tiers.push({
      // 名字用控制台那一栏的名字（备用1 / 备用2），级别按实际尝试顺序数
      label: (one.label || '备用' + (i + 1)) + '（第' + (i + 2) + '级）',
      timeoutMs: Number(one.timeoutMs) || 90000,
      creds: {
        protocol: one.protocol || primary.protocol,
        baseUrl: one.baseUrl,
        model: one.model || primary.model,
        apiKey: one.apiKey,
      },
    })
  })
  return tiers
}

/**
 * 每一级能用多少时间（2026-11-29 第二次改：**每级固定 1 分半**）。
 *
 * 历史：① 先按级**平均分**（250s/3≈83s）→ 主站 83 秒刚出图就被 abort；
 *      ② 改成**主站优先**（留 25s 保底）→ 用户指出"前面 200 秒太长、后面 25 秒根本画不完"。
 * 现在：**每一级在控制台各自的栏位里配超时**（主站超时 / 备用接口1 超时 / 备用接口2 超时，默认都是 90 秒）；
 *       超时就换下一级。总预算 = 各级超时之和，所以前面卡住不会吃掉后面几级的时间。
 *
 * @param {number} remainingMs 整条链还剩多少
 * @param {number} tiersLeft 含当前级还有几级
 * @param {number} [perTierMs=90000] 当前这一级的上限
 * @returns {number}
 */
export function allocateTierBudget(remainingMs, tiersLeft, perTierMs = 90000) {
  const remaining = Math.max(0, Number(remainingMs) || 0)
  const per = Math.max(5000, Number(perTierMs) || 90000)
  if (!remaining) return per
  return Math.max(5000, Math.min(per, remaining))
}

/**
 * 这个错误值得换下一级吗：请求本身不合法（400/422）换站也一样，别多打一次。
 *
 * 2026-11-29 补一个例外：中转站**忙/限流**也常用 400 回「We're so sorry, try again later」，
 * 这种换一级是有用的；而内容审核那种 400 换站也一样被拦，仍然不换（也避免重复计费）。
 */
export function shouldFallbackTier(err) {
  const status = Number(err && err.status)
  const msg = String(err && err.message ? err.message : err)
  if (status === 400 || status === 422) {
    // 只有"明确的临时性 400"才换级；内容审核 / 参数错误的 400 不换
    if (status === 400 && /sorry|try again|later|busy|overload|temporar|rate.?limit|稍后|繁忙|重试/i.test(msg)
      && !/内容审核|审核未通过|moderation|content[_\s-]?policy|violat/i.test(msg)) return true
    return false
  }
  if (/未配置生图凭据|未知生图协议/.test(msg)) return false
  return true
}

/**
 * 把一条接口报错翻成**给人看的短标签**（2026-11-29）。
 *
 * 为什么要有它：以前失败时只对模型说"全部生图接口都失败：<原始英文>"，用户听到的却是句池里那句
 * "画失败了…等会儿再试"，完全不知道是超时、模型不支持还是被内容审核拦了。控制台能看到原始错误，
 * 群里看不到 —— 这里把原始错误归类成一句中文短语，**代答那句和工具错误里都用它**。
 *
 * 只做归类，不吞原始信息：日志和工具错误里仍保留 `reason` 原文。
 * @param {string} msg
 * @returns {string} 例如「超时」「账号不支持这个模型」「内容审核没过」
 */
export function classifyTierFailure(msg) {
  const s = String(msg || '')
  // 图已经出来了、只是下载失败 —— 与"没出图"要分开说（2026-11-29 线上：Prime 55s 出图、下载又吃 90s）
  if (/生图图片下载|图片下载|下载失败/.test(s)) return '图已生成但下载失败'
  if (/aborted due to timeout|timed?\s*out\b|TimeoutError|超时/i.test(s)) return '超时'
  if (/not supported by any configured account|model[^]{0,40}not supported|unsupported (model|parameter)/i.test(s)) return '账号不支持这个模型'
  if (/内容审核|审核未通过|moderation|content[_\s-]?policy|safety[_\s-]?system|敏感|违规/i.test(s)) return '内容审核没过'
  // 图生图的专用通道（2026-12-01）：有的站只认 /images/generations，edits 直接 404/400。
  // 要单独说，否则用户会以为是自己提示词写坏了。
  if (/images\/edits|edits[^]{0,24}(not supported|unsupported|unknown)|multipart[^]{0,20}(not supported|invalid)/i.test(s)) return '该站不支持图生图'
  if (/HTTP\s*401|unauthorized|invalid[^]{0,14}(api[_\s-]?)?key|密钥无效|鉴权失败/i.test(s)) return '密钥无效'
  if (/HTTP\s*429|rate[_\s-]?limit|quota|insufficient|余额不足|额度|积分/i.test(s)) return '额度或限流'
  if (/HTTP\s*5\d\d|bad gateway|service unavailable|server error|网关/i.test(s)) return '对方服务出错'
  if (/HTTP\s*400|HTTP\s*422|invalid request|参数|不支持该尺寸|size/i.test(s)) return '请求被对方拒绝'
  return '失败'
}

/**
 * 把「哪条线 + 什么原因」拼成一句话，给用户看（也进工具错误）。
 * @param {Array<{label:string, reason?:string, kind?:string}>} fails
 * @returns {string} 例如「主站（第1级）：超时；备用1（第2级）：账号不支持这个模型」
 */
export function summarizeTierFailures(fails) {
  return (Array.isArray(fails) ? fails : [])
    .map((f) => `${String(f.label || '接口')}：${f.kind || classifyTierFailure(f.reason)}`)
    .join('；')
}

/**
 * 顺序降级调用：主站 → 备用1 → 备用2 …
 * 每一级只管**生成**：该级超时就换下一级；站点已经出图、只是我们要下载时，用独立的下载超时，
 * **不换站、不重复计费**（`noFallback`）。
 * 注意：**生成超时也会降级** —— 对方可能其实已经出图了（甚至已计费），极端情况下会多计一次费。
 */
async function remoteGenerateChain({ tiers, prompt, refs, size, extras, perTierMs, downloadMs, tmp, log }) {
  const fallbackPer = Math.max(5000, Number(perTierMs) || 90000)
  // 总预算 = 每一级各自超时之和（每一级都能轮到自己那份，前面卡住也不会吃光后面）
  const total = tiers.reduce((sum, t) => sum + (Number(t.timeoutMs) || fallbackPer), 0)
  const started = Date.now()
  const fails = []
  for (let i = 0; i < tiers.length; i += 1) {
    const left = tiers.length - i
    const remaining = total - (Date.now() - started)
    const budget = allocateTierBudget(remaining, left, Number(tiers[i].timeoutMs) || fallbackPer)
    const t0 = Date.now()
    try {
      const file = await gptGenerate({
        prompt, refs, size, extras, timeoutMs: budget, downloadTimeoutMs: downloadMs, creds: tiers[i].creds, tmp, log,
      })
      if (i > 0 && log) log.info('[生图] ' + tiers[i].label + '出图成功（前面 ' + fails.length + ' 级失败）')
      return { file, creds: tiers[i].creds, tier: i + 1 }
    } catch (e) {
      const raw = String(e && e.message ? e.message : e).slice(0, 200)
      fails.push({ label: tiers[i].label, reason: raw, kind: classifyTierFailure(raw), noFallback: Boolean(e?.noFallback) })
      if (log) log.warn('[生图] ' + tiers[i].label + '失败（用时 ' + (Date.now() - t0) + 'ms / 本级预算 ' + budget + 'ms）：' + raw)
      // 图已经在那边生成好了，只是没下回来：换站只会再花一次钱，停在这里如实报
      if (e?.noFallback) {
        if (log) log.warn('[生图] 图已生成但下载失败，不再换下一级（避免重复计费）')
        break
      }
      if (!shouldFallbackTier(e)) break
    }
  }
  // ① 给用户/模型看的短原因（中文），② 原始信息留给日志和排查
  const summary = summarizeTierFailures(fails)
  const rawAll = fails.map((x) => x.label + '：' + x.reason).join('；')
  const noFallback = fails.some((f) => f.noFallback)
  const err = new Error((noFallback ? '生图没完成（图已生成但没下载回来）：' : '全部生图接口都失败：')
    + summary + '｜原始信息：' + rawAll.slice(0, 400))
  err.genSummary = summary
  err.genFails = fails
  err.genNoFallback = noFallback
  throw err
}


/** openai-images 协议：文生图 JSON，图生图 multipart（重复 `image` 字段 = 多张参考，顺序即传入顺序） */
async function imagesGenerate({ prompt, refs, size, extras = {}, timeoutMs, downloadTimeoutMs, creds, tmp, log }) {
  const dlMs = Math.max(5000, Number(downloadTimeoutMs) || 180000)
  const base = String(creds.baseUrl || '').replace(/\/+$/, '')
  if (!base) throw new Error('未配置生图凭据：请设置环境变量 QQ_IMAGEGEN_BASE_URL / QQ_IMAGEGEN_API_KEY，或在实例配置 credentials.gptImage 里填')
  const headers = { authorization: `Bearer ${creds.apiKey}` }
  if (!refs.length) {
    // 额外字段最后并进去：用户显式写的优先（比如关水印 {"watermark": false}）
    const body = { model: creds.model, prompt, n: 1, ...(size ? { size } : {}), ...extras }
    const t0 = Date.now()
    const res = await fetchWithTimeout(`${base}/images/generations`, {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body),
    }, timeoutMs, '生图')
    // 2026-11-29 阶段日志：分清「站点慢」和「取图慢」（这次 Prime 22 秒出图、我们却等了 173 秒）
    if (log) log.info(`[生图] 生成请求已返回 ${Date.now() - t0}ms（开始取图，下载预算 ${Math.round(dlMs / 1000)}s）`)
    // 2026-11-29：**生成超时只管生成**；站点已经出图、只是我们要下载，就用独立的下载超时，
    // 不占用下一级的额度，也不因为下载慢就换站重复计费。
    try {
      const got = await imagegenResult(res, '生图', dlMs, tmp)
      if (log) log.info(`[生图] 取图完成 ${Date.now() - t0}ms → ${got}`)
      return got
    } catch (e) {
      if (log) log.warn(`[生图] 取图失败 ${Date.now() - t0}ms：${e.message}`)
      if (/图片下载/.test(String(e.message))) e.noFallback = true
      throw e
    }
  }
  const form = new FormData()
  form.append('model', creds.model)
  form.append('prompt', prompt)
  form.append('n', '1')
  if (size) form.append('size', size)
  appendFormFields(form, extras)
  refs.forEach((real, i) => {
    const buf = fs.readFileSync(real)
    const mediaType = detectImageMediaType(buf)
    form.append('image', new Blob([buf], { type: mediaType }), `ref${i + 1}.${IMG_EXT[mediaType] || 'png'}`)
  })
  const what = refs.length > 1 ? `图生图(${refs.length}张参考)` : '图生图'
  // ⚠️ edits 只吃 multipart，不要给它加 content-type（浏览器/Node 会自己带 boundary）
  const res = await fetchWithTimeout(`${base}/images/edits`, { method: 'POST', headers, body: form }, timeoutMs, what)
  try {
    return await imagegenResult(res, what, dlMs, tmp)
  } catch (e) {
    if (/图片下载/.test(String(e.message))) e.noFallback = true
    throw e
  }
}

/** 控制台「提示词优化提示词」框没填时的默认提示词（同时用于生成时兜底）。 */
function defaultOptimizePromptText() {
  return DEFAULT_OPTIMIZE_PROMPT
}

/**
 * 控制台「试优化一条提示词」：用**当前（或面板上正在编辑的）**提示词跑一次优化，只返回结果、不画图。
 * payload: { text: 需求原话, system?: 面板上正在编辑的优化提示词 }
 */
async function previewOptimizeText({ bot, cfg, log, payload }) {
  const demand = String(payload?.text ?? '').trim()
  if (!demand) return { ok: false, error: '先写一条需求（比如「画只胖鱼在吃拉面」）再试' }
  if (!bot.llm || (typeof bot.llm.available === 'function' && !bot.llm.available())) {
    return {
      ok: false,
      error: '宿主没有可用的模型服务（llm）—— 该 DSH 版本或 profile 未加载 dsh-llm，这条功能只在机器人自己身上可用',
    }
  }
  const system = String(payload?.system ?? '').trim() || String(cfg.promptOptimizeText || '').trim() || DEFAULT_OPTIMIZE_PROMPT
  const t0 = Date.now()
  const r = await refinePrompt({
    llm: bot.llm,
    prompt: demand,
    system,
    timeoutMs: Math.max(5000, Number(cfg.promptOptimizeTimeoutMs) || 30000),
    maxTokens: 400,
    log,
  })
  const route = r.route || ''
  if (!r.used) {
    return {
      ok: false,
      error: `优化没成功：${r.reason || '未知原因'}（聊天里生图会按原文照画，不会失败）`,
      original: demand,
      prompt: r.prompt || demand,
      route,
      ms: Date.now() - t0,
    }
  }
  return {
    ok: true,
    original: demand,
    prompt: r.prompt,
    route,
    ms: Date.now() - t0,
    message: `✅ 优化完成（${route ? `${route}，` : ''}${r.prompt.length} 字）`,
  }
}

/**
 * 提示词优化器：一次生图**最多**调一次（不重试、不二次改写），失败退回原文。
 * 返回 { prompt, used, reason, route, ms }；used=false 时 prompt === 原文。
 */
async function optimizePromptMaybe({ bot, cfg, log, prompt, genTarget }) {
  if (!cfg.optimizePrompt) return { prompt, used: false, reason: '未开启优化' }
  const system = String(cfg.promptOptimizeText || '').trim() || DEFAULT_OPTIMIZE_PROMPT
  const r = await refinePrompt({
    llm: bot.llm,
    prompt,
    system,
    context: promptContextOf(bot, genTarget),
    timeoutMs: Math.max(5000, Number(cfg.promptOptimizeTimeoutMs) || 30000),
    maxTokens: 400,
    log,
  })
  if (!r.used) {
    log.info(`[生图] 提示词优化跳过（${r.reason}）：按原文生图`)
  }
  return { prompt: r.prompt, used: r.used, reason: r.reason, route: r.route || '', ms: r.ms || 0 }
}

/**
 * 给优化器看的会话语境（最近两句，纯文本、截断）。
 * 为什么给：用户说"画成他那样""再来一张刚才那个"时必须知道"他/刚才"指谁；
 * 但语气/玩笑不能原样进生图提示词，所以只在优化提示词里当**参考**，抄不抄由模型判断。
 */
function promptContextOf(bot, target) {
  try {
    const st = bot?.state?.get?.(target)
    const turns = Array.isArray(st?.turns) ? st.turns : []
    const last = turns.slice(-2).map((t) => String(t?.text || '').trim()).filter(Boolean)
    return last.join(' / ').slice(0, 240)
  } catch {
    return ''
  }
}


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
async function probeLocalComfy(baseUrl, timeoutMs = 2000) {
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
async function listLocalModels(baseUrl, timeoutMs = 5000) {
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
async function comfyGenerate({ prompt, refs, size, timeoutMs, local, tmp, log }) {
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

/** 凭据解析：实例配置注入优先，其次环境变量；代码里永远没有明文 key / 默认 baseUrl */
function resolveCreds(injected) {
  const env = process.env
  const pick = (...names) => names.map((n) => env[n]).find((v) => v && String(v).trim())
  const gpt = injected?.gptImage || injected?.['gpt-image'] || injected?.gpt || {}
  return {
    // 协议：实例配置 > 环境变量 > 默认 openai-images（config-store 已做配置校验/环境变量覆盖，这里兜底）
    protocol: String(gpt.protocol || pick('QQ_IMAGEGEN_PROTOCOL') || 'openai-images').trim(),
    baseUrl: String(gpt.baseUrl || pick('QQ_IMAGEGEN_BASE_URL', 'OPENAI_BASE_URL') || ''),
    apiKey: String(gpt.apiKey || pick('QQ_IMAGEGEN_API_KEY', 'OPENAI_API_KEY') || ''),
    model: gpt.model || pick('QQ_IMAGEGEN_MODEL') || 'gpt-image-2',
  }
}

export default {
  id: 'imagegen',
  title: '生图 / 头像',
  order: 60,

  configSchema: {
    info: {
      type: 'info', group: '生图',
      text: '生图是可选能力：填好地址 / 模型 / API Key 后，模型就能在聊天里生成或修改图片。\n'
        + '· 协议怎么选：中转站兼容 /images/generations 与 /images/edits → 选「OpenAI 兼容 /images/*」（默认）；\n'
        + '  只提供 chat/completions 出图的（部分中转站）→ 选「OpenAI 兼容 chat/completions」。\n'
        + '· 地址填到 /v1 为止（例：https://relay.example/v1）；模型名以你的中转站为准。\n'
        + '· API Key 的优先级：环境变量 QQ_IMAGEGEN_API_KEY > 下面这个输入框。\n'
        + '· 没配置时生图工具会明确提示"未配置生图凭据"，不影响聊天；填完（离开输入框即保存）点「运维」页的「🖼 检查生图配置」验证。',
    },
    // 凭据归属「生图」页（属于 imagegen 插件）；存储路径仍是 credentials.gptImage.* → 旧配置 / 环境变量零迁移。
    protocol: {
      type: 'enum', group: '生图', label: '生图协议', default: 'openai-images',
      key: 'credentials.gptImage.protocol', configPath: ['credentials', 'gptImage', 'protocol'],
      options: [
        { value: 'openai-images', label: 'OpenAI 兼容 /images/*' },
        { value: 'openai-chat', label: 'OpenAI 兼容 chat/completions' },
      ],
      hint: '默认 openai-images；中转站只支持 chat 出图时选 openai-chat。环境变量 QQ_IMAGEGEN_PROTOCOL 优先于这里。',
    },
    baseUrl: {
      type: 'str', group: '生图', label: 'API 地址（填到 /v1）', default: '',
      key: 'credentials.gptImage.baseUrl', configPath: ['credentials', 'gptImage', 'baseUrl'],
      hint: '例：https://relay.example/v1 。环境变量 QQ_IMAGEGEN_BASE_URL 优先于这里。',
    },
    model: {
      type: 'str', group: '生图', label: '模型', default: 'gpt-image-2',
      key: 'credentials.gptImage.model', configPath: ['credentials', 'gptImage', 'model'],
      suggestions: ['gpt-image-2', 'gpt-image-1', 'dall-e-3', 'flux-1.1-pro', 'gemini-2.5-flash-image-preview'],
      hint: '模型名以你的中转站为准；环境变量 QQ_IMAGEGEN_MODEL 优先于这里。',
    },
    apiKey: {
      type: 'str', group: '生图', label: 'API Key', default: '', secret: true,
      key: 'credentials.gptImage.apiKey', configPath: ['credentials', 'gptImage', 'apiKey'],
      hint: '保存后只回显占位符；环境变量 QQ_IMAGEGEN_API_KEY 优先于这个输入框。',
    },
    primaryTimeoutMs: {
      type: 'int', unit: '秒', scale: 1000, default: 90, group: '生图', label: '主站超时',
      hint: '主站**生成**最多等多久（秒），超时就换下一级；下载图片另算（见「图片下载超时」）。',
    },
    downloadTimeoutMs: {
      type: 'int', unit: '秒', scale: 1000, default: 180, group: '生图', label: '图片下载超时',
      hint: '站点已经出图、只是我们下载图片的最长等待（秒）。**不算进每一级的生成超时**：下载再慢也不会去消耗下一级的额度。'
        + '下载失败会直说「图已生成但下载失败」，不换站、不重复计费。',
    },
    fallback1BaseUrl: {
      type: 'str', group: '生图', section: '备用接口 1', label: 'API 地址（填到 /v1）', default: '',
      hint: '顺序降级：主站失败才用它；留空 = 这一级不用。',
    },
    fallback1Protocol: {
      type: 'enum', group: '生图', section: '备用接口 1', label: '生图协议', default: '',
      options: [
        { value: '', label: '跟随主站' },
        { value: 'openai-images', label: 'OpenAI 兼容 /images/*' },
        { value: 'openai-chat', label: 'OpenAI 兼容 chat/completions' },
      ],
      hint: '留空 = 和主站同一个协议；只有这个站确实不一样时才单独选。',
    },
    fallback1Model: {
      type: 'str', group: '生图', section: '备用接口 1', label: '模型', default: '',
      hint: '留空 = 跟随主站的模型名。',
    },
    fallback1ApiKey: {
      type: 'str', group: '生图', section: '备用接口 1', label: 'API Key', default: '', secret: true,
      hint: '保存后只回显占位符，留空 = 不修改。也可改用环境变量 QQ_IMAGEGEN_KEY_3（配了就优先于这里）。',
    },
    fallback1TimeoutMs: {
      type: 'int', unit: '秒', scale: 1000, default: 90, group: '生图', section: '备用接口 1', label: '超时',
      hint: '这一级最多等多久（秒），超时就换下一级。默认 90 秒。',
    },
    fallback2BaseUrl: {
      type: 'str', group: '生图', section: '备用接口 2', label: 'API 地址（填到 /v1）', default: '',
      hint: '顺序降级：前两级都失败才用它；留空 = 这一级不用。',
    },
    fallback2Protocol: {
      type: 'enum', group: '生图', section: '备用接口 2', label: '生图协议', default: '',
      options: [
        { value: '', label: '跟随主站' },
        { value: 'openai-images', label: 'OpenAI 兼容 /images/*' },
        { value: 'openai-chat', label: 'OpenAI 兼容 chat/completions' },
      ],
      hint: '留空 = 和主站同一个协议；只有这个站确实不一样时才单独选。',
    },
    fallback2Model: {
      type: 'str', group: '生图', section: '备用接口 2', label: '模型', default: '',
      hint: '留空 = 跟随主站的模型名。',
    },
    fallback2ApiKey: {
      type: 'str', group: '生图', section: '备用接口 2', label: 'API Key', default: '', secret: true,
      hint: '保存后只回显占位符，留空 = 不修改。也可改用环境变量 QQ_IMAGEGEN_KEY_4（配了就优先于这里）。',
    },
    fallback2TimeoutMs: {
      type: 'int', unit: '秒', scale: 1000, default: 90, group: '生图', section: '备用接口 2', label: '超时',
      hint: '这一级最多等多久（秒），超时就判定失败。默认 90 秒。',
    },
    enabled: { type: 'bool', default: true, group: '生图', label: '生图', hint: '开：群里叫它画图时调用生图模型出图并发出来；关：完全不出图。' },
    drawEntryInfo: {
      type: 'info', group: '生图',
      text: '**`/draw` 命令（不经过聊天模型）的开关在「命令 /draw」折叠块里**（本页下方，默认收起）：'
        + '命令开关、群聊必须 @、谁能用、主人免冷却、附图/引用图生图、记住自己发过的图、提示词上限、默认尺寸、追加提示词。',
    },
    localFirst: {
      type: 'bool', default: false, group: '生图', label: '优先用本机画图服务',
      hint: '开：每次生图先探一下下面填的本机画图服务，**活着就用它出图**（免费、不出外网）；'
        + '没起来就**自动回落**到下面的中转站，行为与关掉时一致。\n'
        + '关（默认）：完全按中转站走，跟以前一样。\n'
        + '· 只探一次、最多等 2.5 秒；探不通只记一行日志，不打扰用户、不占冷却。\n'
        + '· 本机服务不会自动拉起，需要你自己双击启动脚本（这是故意的：静默加载 6GB 权重太粗暴）。\n'
        + '· 中转站也没配时，报错与以前一致（提示去填地址/Key）。',
    },
    localAdapter: {
      type: 'enum', default: 'native', group: '生图', label: '本机服务类型',
      options: [{ value: 'native', label: '官方 ComfyUI（推荐）' }, { value: 'simple-api', label: '简易 HTTP 接口（兼容旧配置）' }],
      hint: '官方 ComfyUI：直接填它的地址（默认通常 8188），再贴一份 API Format 工作流。简易 HTTP：兼容带 /api/generate 的自建包装服务。',
    },
    localWorkflow: {
      type: 'text', default: '', group: '生图', label: '本机工作流模板（官方 ComfyUI）',
      hint: '在 ComfyUI 里搭好工作流，菜单选 Save (API Format) 导出，把 JSON 整段贴这里。把要由机器人填的值改成 {{prompt}}、{{negative}}、{{width}}、{{height}}、{{seed}}；图生图额外用 {{image}}、{{denoise}}。模型/LoRA/采样器/步数都留在工作流里，插件不猜也不替换。',
    },
    localUrl: {
      type: 'str', default: '', group: '生图', label: '本机画图服务地址',
      hint: '填**你自己的**本地服务地址，插件不预设端口。官方 ComfyUI 通常是 http://127.0.0.1:8188；简易 HTTP 接口按你那套服务的地址填。\n'
        + '官方 ComfyUI 用 /system_stats 探活、/prompt 提交、/history 查结果、/view 取图；简易 HTTP 用 /api/status、/api/generate、/api/progress、/image。',
    },
    localModel: {
      type: 'str', default: '', group: '生图', label: '本机模型名',
      hint: '**只用于简易 HTTP 接口**；官方 ComfyUI 的模型直接留在工作流模板里，此项不生效。\n'
        + '填你这套简易服务里真实的模型标识，插件不预设任何模型。\n'
        + '· 留空 = 不传这个参数，用服务端自己的默认模型；\n'
        + '· 不知道填什么：点本页底部「🔍 读取本机可用模型」，它会把服务里现有的模型列出来；\n'
        + '· 换模型后如果提示词风格不对（比如只认英文的模型），记得同时在「提示词优化提示词」里改约束。',
    },
    localDenoise: {
      type: 'float', default: 0.65, group: '生图', label: '本机图生图降噪', min: 0.2, max: 1, step: 0.05,
      hint: '只有图生图（带参考图）时才用：0.2~0.3 轻微改、0.4~0.6 中等改、0.7~0.8 大幅改、0.9+ 几乎重画。\n'
        + '通用区间 0.5~0.65 较稳；具体以你那个模型的手感为准。',
    },
    cooldownMs: { type: 'int', unit: '秒', scale: 1000, default: 60, group: '生图', label: '全局冷却', hint: '两次生图之间至少隔多久（所有群共用），防止连刷烧额度。' },
    ackCooldownMs: { type: 'int', unit: '秒', scale: 1000, default: 30, group: '生图', label: '「在画了」冷却', hint: '同一会话几秒内只说一次「在画了」，避免每张图都刷这句。' },
    timeoutMs: { type: 'int', unit: '秒', scale: 1000, default: 240, group: '生图', label: '本机生图超时', hint: '只用于本机 ComfyUI；中转站的每一级在各自栏位里单独配超时。' },
    optimizePrompt: {
      type: 'bool', default: true, group: '生图', label: '先让大模型优化提示词',
      hint: '开：每次生成/改图前，先让**你的聊天模型**把需求改写成"画面要素齐全"的生图提示词（主体/外观/动作/场景/光线/构图/画风），再交给生图模型 —— '
        + '这是画质差别最大的一步（直接把用户原话丢给生图模型，出来的东西往往又糊又没重点）。\n'
        + '关：原文直出（旧行为）。\n'
        + '优化单独占一次很短的模型调用（超时/失败都**自动退回原文**，不会让这次生图失败、也不会多花钱重试）。',
    },
    promptOptimizeText: {
      // default 故意留空：让控制台第一次就显示**完整可编辑的默认提示词**（helper 函数形态），
      // 而配置里不落一份千年不变的副本 —— 代码改了默认值，没改过的人自动跟上。
      type: 'text', group: '生图', label: '提示词优化提示词（给大模型）', default: '',
      helper: defaultOptimizePromptText,
      // hint 写成函数：提示词规则要跟着"现在在用哪份"走，用户改过就说一声，别让他以为默认还生效
      hint: (kernel) => {
        // "有没有改过"以**已加载插件的生效 cfg** 为准（配置层可能又落了默认文案，raw 里不一定能看出差别）
        const loaded = (Array.isArray(kernel?.plugins) ? kernel.plugins : []).find((p) => String(p?.id) === 'imagegen')
        const cur = String(loaded?.cfg?.promptOptimizeText || '').trim()
        return '上面那步"优化"用的提示词，**可以随便改**——它决定大模型把你的需求翻译成什么样。\n'
          + '末尾保留了「用户需求：」这一行：你的原话会接在它后面；想加约束（画风偏好、比例习惯、写实 or 二次元）就写在这里。\n'
          + `当前状态：${cur ? '用你改过的版本（清空并保存 = 回到内置默认）' : '内置默认（没改过，默认提示词升级会自动跟上）'}。改完下一张图就生效。\n`
          + '想先看效果再去聊天里试：点本页底部「🧪 试优化一条提示词」。'
      },
    },
    promptOptimizeTimeoutMs: {
      type: 'int', unit: '秒', scale: 1000, default: 30, group: '生图', label: '优化超时',
      hint: '优化最多等多久；超时就按原文生图（不会因此让整次生图失败）。',
    },
    extraBody: {
      type: 'text', group: '生图', label: '额外请求字段（JSON）', default: '',
      hint: '不同平台/中转站的请求字段不一样，这里可以自己补。写一个 JSON 对象，留空 = 不加任何额外字段。\n'
        + '· 文生图：并进 JSON 请求体（可覆盖 model/prompt/size/n 等）；\n'
        + '· 图生图：逐项追加为 multipart 字段（布尔/数字会转成字符串，数组 = 重复同名字段）；\n'
        + '· openai-chat 协议：并进 /chat/completions 的 JSON 顶层。\n'
        + '示例：关掉服务端水印（sensenova／商汤默认开）→ {"watermark": false}；\n'
        + '　　　别的平台要画质/风格 → {"quality": "hd", "style": "vivid"}。\n'
        + '注释这种写法不支持（不是合法 JSON 会直接报错、不发请求）。',
    },
    // ── /draw 命令（2026-12-01）────────────────────────────────────────────
    // 为什么单开一组：命令是"绕过聊天模型"的入口，行为（谁能用、要不要 @、图生图开关）
    // 各实例判断不同，全部放控制台，不写死在代码里。
    drawCommand: {
      type: 'bool', default: true, group: '生图', section: '命令 /draw', label: '/draw 命令',
      hint: '开：发 `/draw 提示词` 直接生图，**不经过聊天模型**，提示词原样发给生图接口。\n'
        + '关：命令静默失效（不进模型、也不回复），其它生图方式完全不受影响。',
    },
    drawRequireAt: {
      type: 'bool', default: true, group: '生图', section: '命令 /draw', label: '群聊必须 @ 本机',
      hint: '开（推荐）：群里只有「@本机 /draw 提示词」才触发；没 @ 的 `/draw` 会被**静默**拦掉 —— '
        + '不进模型、不当聊天、也不画图，避免消息被误当画图请求。\n私聊不用 @，不受这项影响。',
    },
    drawPermission: {
      type: 'enum', default: 'any', group: '生图', section: '命令 /draw', label: '谁能用',
      options: [{ value: 'any', label: '任何人（群聊仍需 @）' }, { value: 'master', label: '仅主人' }],
      hint: '生图要花钱：只想自己用时选「仅主人」。',
    },
    drawMasterNoCooldown: {
      type: 'bool', default: true, group: '生图', section: '命令 /draw', label: '主人不受冷却',
      hint: '开：主人发起的生图不查冷却、也**不刷新**全局冷却（不占用群友的冷却窗口）。\n'
        + '「同时只跑一张」的忙碌锁对所有人仍然生效（并发保护，不是额度）。',
    },
    drawImageRefs: {
      type: 'bool', default: true, group: '生图', section: '命令 /draw', label: '引用/附图走图生图',
      hint: '开：`/draw` 同时附图、或引用一张图 → 那张图当参考图（图生图）。\n'
        + '关：一律只按文字画（引用和附图都被忽略）。只有参考图、没有文字时不会生成。',
    },
    drawRefTtlMin: {
      type: 'int', default: 60, unit: '分钟', group: '生图', section: '命令 /draw', label: '记住自己发过的图',
      hint: '机器人自己生成的图在内存里记多久，供「引用它再改」时直接拿本地文件（免下载）。'
        + '重启后失效，会改从 QQ 重新取。',
    },
    drawMaxPromptChars: {
      type: 'int', default: 1200, group: '生图', section: '命令 /draw', label: '提示词上限（字）',
      hint: '超过就截断 —— 多数中转站对超长提示词直接 400。填 0 或留空按 1200。',
    },
    drawSize: {
      type: 'str', default: '1024x1024', group: '生图', section: '命令 /draw', label: '文生图默认尺寸',
      hint: '只用于**没有参考图**的 `/draw`（有参考图时按参考图比例自动算）。格式 `宽x高`，例如 `1024x1536`。留空 = 方图。',
    },
    drawPromptSuffix: {
      type: 'str', default: '', group: '生图', section: '命令 /draw', label: '追加提示词',
      hint: '每条 `/draw` 都自动追加在用户提示词后面（画质词/画风），例如 `masterpiece, best quality, anime style`。'
        + '留空不追加。**不经过模型优化**，所以想补画质词就写在这里。',
    },
    refDir: { type: 'str', default: 'qq-refs', group: '生图', label: '角色参考图目录', hint: '角色参考图放这个目录（图生图用）；留空 = <数据目录>/qq-refs。' },
    avatarDir: {
      type: 'str', default: 'qq_avatars', group: '头像', label: '头像缓存目录',
      hint: '取群成员头像后的本地缓存目录（相对路径按数据目录解析；留空 = <数据目录>/qq_avatars）。缓存文件按 QQ 号命名，可随时手动删；磁盘紧张就换目录。',
    },
    avatarCacheHours: {
      type: 'int', unit: '小时', default: 24, group: '头像', label: '头像缓存时长',
      hint: '同一 QQ 的头像缓存多少小时后重新下载：调大 = 更省请求但头像更新慢；调小 = 更勤快但请求多。0 或负数按 24 处理。',
    },
  },

  setup(bot, opts = {}) {
    const cfg = bot.cfg
    const log = bot.log
    // 凭据每次调用现取：控制台「生图」页改完协议/地址/Key 后热生效，不用重启。
    // 优先级：bot.credentials（实例配置 live getter，热重载后指向新值）→ setup 第二参注入（兼容旧装配）→ 环境变量。
    const credsNow = () => resolveCreds(bot.credentials || opts.credentials || null)
    /** 本机 ComfyUI 配置（每次现取，控制台改完下一张就生效） */
    const localNow = () => ({
      enabled: cfg.localFirst === true,
      baseUrl: String(cfg.localUrl || '').trim(),
      adapter: String(cfg.localAdapter || 'native').trim() === 'simple-api' ? 'simple-api' : 'native',
      workflow: String(cfg.localWorkflow || ''),
      model: String(cfg.localModel || '').trim(),
      denoise: Number(cfg.localDenoise) > 0 ? Number(cfg.localDenoise) : 0.65,
    })
    const refDirNow = () => String(cfg.refDir || '').trim() || path.join(String(bot.core?.dataDir || '.'), 'qq-refs')
    const avatarDirNow = () => String(cfg.avatarDir || '').trim() || path.join(String(bot.core?.dataDir || '.'), 'qq_avatars')

    // 全局冷却：跨群 / 跨私聊 / 网页本地共用一个池子（旧 imageGenAt 的 'global' 键）
    let lastGenAt = 0
    // 「在画了」按 target 冷却：同一会话 ackCooldownMs 内只应一声（旧 imageAckAt）
    const ackAt = new Map()
    // 忙碌锁（2026-12-01）：同一时间只跑一张。两个请求并发会抢同一份临时目录与状态，
    // 而且两张都在花钱 —— 主人也不放宽（这是并发保护，不是额度）。
    let generating = false
    // 机器人自己发过的图（chatKey → [{file, messageId, at}]，最多留 3 张）：
    // 群里「引用它那张再改」时直接拿本地文件当参考图，免一次下载。重启即失效。
    const lastGen = new Map()

    // 面板单位是「秒」（如 60 / 120 / 240），若传入 <1000 则 ×1000 转为 ms；若已是 ms（≥1000）则原样用
    const toMs = (v, defMs) => {
      const n = Number(v)
      if (!Number.isFinite(n) || n <= 0) return defMs
      return n >= 1000 ? Math.round(n) : Math.round(n * 1000)
    }
    const cdMs = () => toMs(cfg.cooldownMs, 60000)
    const ackCdMs = () => toMs(cfg.ackCooldownMs, 30000)
    const timeoutMs = () => toMs(cfg.timeoutMs, 240000)
    // 额外请求字段：每次现读（控制台改完下一张就生效）；非法 JSON 由 parseExtraBody 抛清晰错误
    const extrasNow = () => parseExtraBody(cfg.extraBody)
    const inCooldown = () => lastGenAt > 0 && Date.now() - lastGenAt < cdMs()

    // 句池取不到时按兜底句发 —— 不能因为句池文件坏了就沉默
    const pick = (...sections) => {
      for (const s of sections) {
        try {
          const v = bot.linesPool?.pick?.(s)
          if (v) return String(v)
        } catch { /* 句池异常不影响生图 */ }
      }
      return ''
    }

    /**
     * 发一句「在画了」（零 token、零步，免得模型为了说一声多占一步上下文）。
     * ⚠️ 只在 execute() 真调生图时调用：**不看用户文本** ——
     *    否则群里聊到「改图/生图」就被误应一声（线上事故，见文件头④）。
     */
    async function maybeAck(target, { force = false } = {}) {
      if (!/^(group|private):\d{1,12}$/.test(String(target || ''))) return
      const last = ackAt.get(target) || 0
      // force：/draw 命令每次都提示（用户明确发起了动作，等 30 秒不出声像坏了）
      if (!force && Date.now() - last < ackCdMs()) return
      ackAt.set(target, Date.now())
      const line = pick('imagegenAck', 'imageAck') || FALLBACK_ACK
      try {
        await bot.deliver(target, line)
      } catch (e) {
        log.warn(`生图应答发送失败 (${target}): ${e.message}`)
      }
    }

    /**
     * 尺寸：显式 size > 按**第一张参考图**比例自动选 1K 档 > 方图 1024x1024。
     * 为什么不交给上游 auto：实测不传 size / 传 auto 会给 2048 级（超出"一般不大于 1K"的约定）。
     */
    function chooseSize(explicit, refs) {
      const s = String(explicit || '').trim()
      if (s) {
        if (!/^\d{2,4}x\d{2,4}$/.test(s)) throw new Error(`size 需形如 1024x1024，收到: "${s}"`)
        return s
      }
      if (refs.length) {
        try { return pickImageSizeByRatio(fs.readFileSync(refs[0])) } catch (e) {
          log.warn(`按参考图选尺寸失败(退回 1024x1024): ${e.message}`)
        }
      }
      return '1024x1024'
    }

    // ── 入口 ⓪：图片清单工具 list_images ────────────────────────────────────
    // 为什么不再每轮往 prompt 里塞图库清单（2026-10-26 主人要求）：
    //   `ev.hint` 会拼进**用户消息正文**，每轮都出现（库大时 300+ token），看着烦也白烧。
    //   改成按需查询：模型要画图/找图时自己调一次，平时 0 成本、0 噪音。
    const REF_EXT_RE = /\.(png|jpe?g|webp|gif)$/i
    const dataDirNow = () => String(bot.core?.dataDir || '.')
    const IMG_SCOPES = {
      refs: { label: '角色参考图', dir: () => refDirNow() },
      avatars: { label: '头像缓存', dir: () => avatarDirNow() },
      uploads: { label: 'QQ 发来的文件', dir: () => path.join(dataDirNow(), 'qq_uploads') },
      workspace: { label: 'QQ 工作区', dir: () => path.join(dataDirNow(), 'workspace') },
    }
    const DEFAULT_SCOPES = ['refs', 'workspace', 'uploads', 'avatars']

    /** 递归列某个根下的图片（深度 ≤3，跳过隐藏目录/node_modules；最多扫 800 个文件）。 */
    const scanImages = (root, { limit, scanned = { n: 0 } }) => {
      const out = []
      const walk = (dir, depth) => {
        if (out.length >= limit || scanned.n >= 800) return
        let entries
        try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
        for (const ent of entries) {
          if (out.length >= limit || scanned.n >= 800) return
          const name = ent.name
          if (name.startsWith('.') || name === 'node_modules') continue
          const full = path.join(dir, name)
          let st
          try { st = fs.lstatSync(full) } catch { continue }
          if (st.isSymbolicLink()) continue
          if (st.isDirectory()) { if (depth < 3) walk(full, depth + 1); continue }
          if (!st.isFile() || !REF_EXT_RE.test(name)) continue
          scanned.n += 1
          out.push({ path: full, name, bytes: st.size })
        }
      }
      walk(root, 1)
      return out
    }

    /** 参考图目录里的图片名（给 generate_image 的报错文案用；只列文件名，不递归）。 */
    const refNamesNow = () => {
      try {
        return fs.readdirSync(refDirNow())
          .filter((n) => REF_EXT_RE.test(n))
          .filter((n) => { try { return fs.statSync(path.join(refDirNow(), n)).isFile() } catch { return false } })
          .sort((a, b) => a.localeCompare(b, 'zh'))
          .slice(0, 20)
      } catch { return [] }
    }

    bot.registerTool('list_images', {
      description:
        '列出本机白名单目录里的图片文件（角色参考图、QQ 工作区、QQ 发来的文件、头像缓存）。'
        + 'QQ 线**没有文件工具**，看不到本机目录 —— 想知道有哪些图可用、或用户提到某张图但你不知道文件名时，先调这个工具查。'
        + '返回的 `path` 可以直接当 generate_image 的 image 参数（也支持只传文件名）。',
      parameters: {
        where: {
          type: 'string',
          description: '在哪个范围找：refs(角色参考图) / workspace(QQ 工作区) / uploads(QQ 发来的文件) / avatars(头像缓存) / all(全部，默认)',
        },
        dir: { type: 'string', description: '可选：子目录（相对所选范围，如 `stroke_anim`），留空 = 该范围根目录' },
        limit: { type: 'number', description: '最多返回几张（默认 30，最多 100）' },
      },
      execute: async (args = {}) => {
        const where = String(args.where || '').trim().toLowerCase()
        const limit = Math.max(1, Math.min(100, Math.floor(Number(args.limit) || 30)))
        const scopes = where && where !== 'all'
          ? (IMG_SCOPES[where] ? [where] : null)
          : DEFAULT_SCOPES
        if (!scopes) throw new Error(`where 只能是 ${['all', ...Object.keys(IMG_SCOPES)].join(' / ')}`)
        const roots = scopes.map((k) => {
          const base = IMG_SCOPES[k].dir()
          const sub = String(args.dir || '').trim()
          const target = sub ? path.resolve(base, sub) : path.resolve(base)
          if (!isInsidePath(path.resolve(base), fs.existsSync(target) ? (() => { try { return fs.realpathSync(target) } catch { return target } })() : target)) {
            throw new Error(`dir 不能跳出「${IMG_SCOPES[k].label}」目录: ${sub}`)
          }
          return { key: k, label: IMG_SCOPES[k].label, dir: target }
        })
        const scanned = { n: 0 }
        const items = []
        for (const r of roots) {
          if (items.length >= limit) break
          for (const it of scanImages(r.dir, { limit: limit - items.length, scanned })) {
            let px = null
            try {
              if (it.bytes <= 8 * 1024 * 1024) {
                const buf = fs.readFileSync(it.path)
                const p = imagePixelSize(buf)
                if (p) px = `${p.w}x${p.h}`
              }
            } catch { /* 读不到就不给尺寸，不影响列清单 */ }
            items.push({ ...it, where: r.key, label: r.label, size: px })
          }
        }
        const truncated = items.length >= limit
        log.info(`[图片] list_images ${where || 'all'}${args.dir ? `/${args.dir}` : ''} → ${items.length} 张${truncated ? '（已截断）' : ''}`)
        return {
          ok: true,
          count: items.length,
          truncated,
          items,
          note: truncated ? `只列了前 ${limit} 张，要更多就传更大的 limit 或指定 where/dir` : undefined,
        }
      },
    })

    const imageTool = {
      description:
        '按提示词生成或修改图片。不传 image = 文生图；传了 image = 图生图/改图，以那张图为参考，'
        + 'image 可给多张（数组，按顺序 = 图1、图2）。传了 target 就生成后直接发到该 QQ 会话。'
        + '收到明确、内容允许且权限与能力范围内的生图请求，信息齐备时调用本工具；普通群友也能使用已开放的生图功能。'
        + '冷却、额度或失败原因以实际工具结果和配置为准，不根据聊天次数或角色心情猜测。'
        + '⚠️ 画图有全局冷却：冷却中被挡会返回 {blocked:true,retryAfterMs,suggestedText} —— 此时**必须自己**用 '
        + 'mcp__qq__send_message 回一句（口吻照 suggestedText），然后结束本轮，**不要再调、不要重试**。'
        + '生成失败时本插件已代答，**不要重试、不要改写提示词再调一次**。',
      parameters: {
        prompt: {
          type: 'string', required: true,
          description: '画面描述（提示词），越具体越好。'
            + '保留用户明确指定的真人 cos / 二次元风格、服装、姿势、场景和参考图要求，不因角色害羞自行改成别的画面。'
            + '**原样写用户想要什么就行**：开了「先让大模型优化提示词」时插件会先把它改写成规范的生图提示词再画'
            + '（自动补主体外观/动作/场景/光线/构图/画风），不需要你自己堆砌画质词，也**别**把语气、梗、聊天背景写进去。'
            + '想先看看会变成什么，可以调 refine_image_prompt。',
        },
        image: {
          description: '图生图的参考图：本地图片绝对路径，或**文件名**（如 `大肥鱼_三视图.jpg`；插件会到参考图目录/数据目录里找）。'
            + '不知道有哪些图可用时**先调 `list_images`** 查（QQ 线没有文件工具，看不到目录）。'
            + '多张传字符串数组（按顺序 = 图1、图2）；不传就是文生图',
          oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
        },
        target: { type: 'string', description: '会话目标 group:123456 或 private:123456；传了就生成后直接发过去，不传只返回本地文件路径' },
        text: { type: 'string', description: '随图发送的一句说明文字，可选' },
        size: { type: 'string', description: '一般不用传：不传时按图1比例自动选 1K 档（竖 1024x1536 / 横 1536x1024 / 方 1024x1024）；只有要特定比例才传' },
      },

      execute(args = {}) {
        return runGenerate(args)
      },
    }
    bot.registerTool('generate_image', imageTool)

    /**
     * /draw 命令与聊天工具共用的入口（2026-12-01）。
     * 忙碌锁放最外层：并发时第二张直接返回 blocked（不排队、不花钱）。
     */
    async function runGenerate(args = {}, opts = {}) {
      if (generating) {
        const suggestedText = pick('imagegenBusy', 'imageBusy') || FALLBACK_BUSY
        log.info(`[生图] 上一张仍在生成: 本次不生成不入队 (${String(args?.target || '无 target')})`)
        return {
          ok: true, blocked: true, busy: true, replied: false, suggestedText,
          note: '上一张图仍在生成：本次**没生成、没入队**。稍后再试，不要重试同一条。',
        }
      }
      generating = true
      try {
        return await runGenerateInner(args, opts)
      } finally {
        generating = false
      }
    }

    /**
     * 执行器主体（原 generate_image.execute，2026-12-01 抽出来给 /draw 复用）。
     * @param {object} args 工具参数（prompt/image/target/text/size）
     * @param {{fromCommand?:boolean, masterBypass?:boolean, skipOptimize?:boolean}} opts
     *   fromCommand   来自 /draw：失败由本函数代答后返回 {ok:false}（命令不再补话），「在画了」强制发
     *   masterBypass  主人：不查冷却、也不刷新全局冷却（不占群友窗口）
     *   skipOptimize  /draw 一律原文直出，不走模型优化
     */
    async function runGenerateInner(args = {}, { fromCommand = false, masterBypass = false, skipOptimize = false } = {}) {
        if (!cfg.enabled) throw new Error('生图功能未启用 (imagegen.enabled=false)')
        const prompt = String(args.prompt ?? '').trim()
        if (!prompt) throw new Error('prompt 不能为空')
        const genTarget = String(args.target || '')
        const canReply = /^(group|private):\d{1,12}$/.test(genTarget)

        // image 可字符串（含逗号分隔多张）或数组；逐个过白名单（发往第三方中转，不能任意本地文件外流）
        const asRefList = (v) => {
          if (Array.isArray(v)) return v
          const raw = String(v ?? '').trim()
          if (!raw) return []
          // Windows 路径本身可能含逗号：整串能落到真实文件时按单张处理，别拆坏
          try { if (fs.existsSync(raw)) return [raw] } catch { /* ignore */ }
          return raw.split(/[\r\n,]+/)
        }
        const rawImgs = asRefList(args.image)
        const refRoots = { ...cfg, refDir: refDirNow(), avatarDir: avatarDirNow() }
        const refLib = refNamesNow()
        const refs = []
        for (const item of rawImgs.map((x) => String(x || '').trim()).filter(Boolean)) {
          try {
            refs.push(resolveAllowedImage(item, refRoots, bot))
          } catch (e) {
            // 不做代码侧匹配：把清单交回模型，让它自己挑（选错不占冷却：这一步在冷却之前）
            if (path.isAbsolute(item)) throw e
            const known = refLib.length ? `参考图目录里有：${refLib.join('、')}` : '参考图目录是空的'
            throw new Error(`找不到图片「${item}」（${known}）`
              + '；先调 list_images 看有哪些图，再挑文件名传给 image')
          }
        }
        // 同一张被重复列到时只上一次
        refs.splice(0, refs.length, ...new Set(refs))

        const creds = credsNow()
        const local = localNow()
        // 本机优先：只在开了开关时才探（探一次最多 2.5 秒，探不通静默回落，不打扰用户）
        let localReady = false
        let localWhy = ''
        if (local.enabled) {
          const probe = local.adapter === 'native' ? await probeNative(local.baseUrl, 2500) : await probeLocalComfy(local.baseUrl, 2500)
          localReady = probe.ok
          localWhy = probe.reason
          if (probe.ok) {
            log.info(`[生图] 本机 ComfyUI 可用（${probe.gpu || '?'}，显存余 ${probe.vramFreeMB || '?'}MB），走本地出图`)
          } else {
            log.info(`[生图] 本机 ComfyUI 不可用（${probe.reason}），回落中转站`)
          }
        }
        const size = chooseSize(args.size, refs)
        // 额外请求字段 / 备用接口先校验：写错要**立刻**报错（不占冷却、也不先说「在画了」）
        const extras = extrasNow()
        const fallbacks = collectFallbacks(cfg)
        // 中转站候选链：主站（第1级）+ 备用（第2/3级…）；本地能出图时整条链都不用
        const remoteTiers = localReady ? [] : buildRemoteTiers(creds, fallbacks, log, secToMs(cfg.primaryTimeoutMs, 90))
        if (!localReady && !remoteTiers.length) {
          throw new Error('未配置生图凭据：请设置环境变量 QQ_IMAGEGEN_BASE_URL / QQ_IMAGEGEN_API_KEY，或在实例配置 credentials.gptImage 里填'
            + (fallbacks.length ? '（已填的备用接口也缺主站级凭据：检查地址 / Key）' : '')
            + (local.enabled ? `（本机 ComfyUI 也没起来：${localWhy}）` : ''))
        }

        // ① 全局冷却：被挡的**不生成、不排队、不代答**，只把「被挡 + 还剩多久 + 一句参考话」交回模型
        // 主人（turnCtx.isMaster / 命令里的 ev.sender.isMaster）完全不受冷却：不查、也不刷新。
        const turn = bot.currentTurn?.()
        const bypass = masterBypass === true || turn?.isMaster === true
        if (!bypass && inCooldown()) {
          const left = Math.max(0, cdMs() - (Date.now() - lastGenAt))
          log.info(`[生图] 冷却中(还剩 ${Math.ceil(left / 1000)}s): 本次不生成不入队, 交模型自己回 (${genTarget || '无 target'})`)
          return {
            ok: true,
            blocked: true,
            replied: false,
            cooldownMs: cdMs(),
            retryAfterMs: left,
            suggestedText: pick('imagegenBusy', 'imageBusy') || FALLBACK_BUSY,
            note: `画图冷却中（还剩约 ${Math.ceil(left / 1000)} 秒）：本次**没生成、没入队**，本插件**没有**替你回话。`
              + '请**自己**用 mcp__qq__send_message 回一句（口吻参考 suggestedText，一两句、别解释机制），然后结束本轮；'
              + '**不要**再调 generate_image，也不要重试。',
          }
        }
        // 先让大模型把需求改写成"能画出来的描述"（可关；失败/超时一律退回原文，绝不打断这次生图）。
        // 放在冷却计数**之前**：这一步失败不该吃掉一次配额 —— 它不花钱画图，只是没拿到更好的提示词。
        // /draw 命令一律跳过（2026-12-01）：用户要的就是"原话直出"，优化那一步正是他要绕开的。
        const opt = skipOptimize
          ? { prompt, used: false, reason: '命令直出（不优化）' }
          : await optimizePromptMaybe({ bot, cfg, log, prompt, genTarget })
        const finalPrompt = opt.prompt

        // ② 冷却从**触发那一刻**起算、含失败 —— 防上游抖动时反复打、反复花钱
        //    主人不写：他的生图不该占用/刷新群友的冷却窗口（2026-12-01 用户要求）。
        if (!bypass) lastGenAt = Date.now()
        if (turn) turn.imagegenUsed += 1
        if (canReply) await maybeAck(genTarget, { force: fromCommand })

        const t0 = Date.now()
        const source = localReady ? 'local' : 'remote'
        let file
        let usedCreds = creds
        let usedTier = 1
        try {
          if (localReady) {
            file = await (local.adapter === 'native' ? nativeGenerate : comfyGenerate)({
              prompt: finalPrompt, refs, size, timeoutMs: timeoutMs(), local, tmp: bot.core?.tmp, log,
            })
          } else {
            const chain = await remoteGenerateChain({
              tiers: remoteTiers, prompt: finalPrompt, refs, size, extras,
              timeoutMs: timeoutMs(), perTierMs: secToMs(cfg.primaryTimeoutMs, 90),
              downloadMs: secToMs(cfg.downloadTimeoutMs, 180), tmp: bot.core?.tmp, log,
            })
            file = chain.file
            usedCreds = chain.creds
            usedTier = chain.tier
          }
        } catch (e) {
          log.error(`[生图] ${refs.length ? '图生图' : '生图'}失败(${source === 'local' ? '本地' : usedCreds.protocol}) (${Date.now() - t0}ms, prompt=${finalPrompt.slice(0, 60)}): ${e.message}`)
          // ③ **失败就到此为止**：本插件自己如实说一句（零 token），并在错误里写明"已代答、别补话、别重试"。
          //    ⚠️ 这里**没有、也不要加**任何重试逻辑 —— 重试是模型自发行为，靠错误文案三处一起掐。
          //    2026-11-29：用户反馈"只听得到画失败了，不知道为什么"——原来只把原始英文/控制台错误发给模型。
          //    现在把**归类后的中文原因**（超时 / 模型不支持 / 内容审核没过…）直接拼进代答那句，
          //    用户不用去控制台也知道是哪条线、因为什么失败；原始信息仍留在日志和工具错误里。
          const summary = String(e?.genSummary || classifyTierFailure(e?.message))
          if (canReply) {
            const failLine = pick('imagegenFail', 'imageFail') || FALLBACK_FAIL
            const told = summary && summary !== '失败'
              ? failReplyText(failLine, summary, [creds.apiKey, usedCreds.apiKey])
              : failLine
            await bot.deliver(genTarget, told).catch((err) => log.warn(`生图失败应答发送失败 (${genTarget}): ${err.message}`))
            // /draw：本函数已代答，命令层必须收手 —— 否则一次失败回两句
            if (fromCommand) {
              log.info(`[生图] /draw 已代答失败 (${genTarget})：${summary}`)
              return { ok: false, reason: summary }
            }
          }
          const rawReason = String(e.message || '')
          // 错误信息里带上「走的是哪条线」（chat 协议自己已带前缀，别重复拼）
          const reason = /生图\([^)]*协议\)|全部生图接口都失败/.test(rawReason) || source === 'local'
            ? rawReason.slice(0, 360)
            : `生图(${usedCreds.protocol}协议)失败：${rawReason.slice(0, 360)}`
          // 这句"别再发/别重试"的指令现在也能在控制台「提示词」页改（2026-11-29 用户反馈写死）
          const noteId = canReply ? 'imagegen.failNote' : 'imagegen.failNoteSilent'
          let note = ''
          try { note = typeof bot.prompt === 'function' ? String(bot.prompt(noteId) ?? '') : '' } catch { note = '' }
          throw new Error(`${reason}｜给用户的原因：${summary}${note}`)
        }

        const buf = fs.readFileSync(file)
        const px = imagePixelSize(buf)
        const out = {
          ok: true,
          file,
          bytes: buf.length,
          ms: Date.now() - t0,
          mode: refs.length ? 'edit' : 'generate',
          // 走的哪条线：local = 本机 ComfyUI；remote = 中转站
          source,
          protocol: source === 'local' ? 'comfyui' : usedCreds.protocol,
          // 哪个站出的图（2026-11-29）：只在回执里给你看，不会发到 QQ
          site: siteOf(usedCreds, usedTier, source),
          // 实际生效的级：1=主站，2+=备用接口
          tier: usedTier,
          ...(usedTier > 1 ? { fallbackUsed: true } : {}),
          actualSize: px ? `${px.w}x${px.h}` : null,
          // 实际发给生图模型的提示词全文（用户要求保留：群里看着不对时能直接对照）
          prompt: finalPrompt,
          // 只留一个 bool；提示词原文/优化失败原因都不再回传（模型自己知道，没必要占上下文）
          promptOptimized: Boolean(opt.used),
        }
        log.info(`[生图] (${out.protocol}${source === 'local' ? '/本地' : `/第${out.tier}级`}) ${out.mode === 'edit' ? '图生图' : '生图'}完成 (${out.ms}ms, ${out.bytes}B, `
          + `请求尺寸=${size}, 实际=${out.actualSize || '?'}${refs.length ? `, ref=${refs.join(' + ')}` : ''}, `
          + `${Object.keys(extras).length ? `额外字段=${Object.keys(extras).join(',')}, ` : ''}prompt=${finalPrompt.slice(0, 60)}`
          + `${opt.used ? `, 优化=${opt.route || '?'}/${opt.ms}ms` : ''}) → ${file}`)
        if (!canReply) return out

        const r = await bot.sendMedia(genTarget, cqImage(file), args.text ? String(args.text) : '')
        const messageId = r?.messageId ?? r?.id ?? null
        log.info(`[生图] 已发送 ${genTarget}${messageId ? `（消息 ${messageId}）` : ''}`)
        // 记住这张：群里「引用它再改」时直接拿本地文件当参考图，省一次下载
        rememberGen(genTarget, file, messageId)
        return { ...out, target: genTarget, message_id: messageId }
    }

    // ── /draw 命令（2026-12-01）────────────────────────────────────────────
    // 为什么不走模型：聊天模型会先"审查 + 改写"，用户要的是把话原样交给生图接口。
    // 四条硬规则（改之前先读）：
    //   ① 群聊必须 @ 本机（drawRequireAt）—— 否则任何人发 /draw 都能静默烧额度；
    //      没 @ 的 /draw **静默吞掉**：不回复、不进模型、不画图（用户 2026-12-01 明确要求）。
    //   ② 一律跳过提示词优化（skipOptimize）—— 那一步正是用户要绕开的东西。
    //   ③ 失败只在执行器里代答一次；命令层不再补话。
    //   ④ 群聊人数多 → 冷却/权限都放控制台（drawPermission / drawMasterNoCooldown）。
    const genTtlMs = () => Math.max(1, Number(cfg.drawRefTtlMin) || 60) * 60 * 1000
    const REF_MAX_BYTES = 10 * 1024 * 1024

    /** 记下自己刚发的那张（chatKey → 最近 3 张），供"引用它再改"免下载 */
    function rememberGen(chatKey, file, messageId) {
      if (!/^(group|private):\d{1,12}$/.test(String(chatKey || '')) || !file) return
      const now = Date.now()
      const list = (lastGen.get(chatKey) || []).filter((r) => now - r.at < genTtlMs())
      if (messageId != null && String(messageId)) {
        list.push({ file: String(file), messageId: String(messageId), at: now })
      }
      lastGen.set(chatKey, list.slice(-3))
    }

    /** 引用的这条是不是本机器人刚发的那张？返回本地文件路径或 '' */
    function findGen(chatKey, messageId) {
      const id = String(messageId || '')
      if (!id) return ''
      const hit = (lastGen.get(chatKey) || []).find((r) => r.messageId === id && Date.now() - r.at < genTtlMs())
      try {
        return hit && fs.statSync(hit.file).isFile() ? hit.file : ''
      } catch {
        return ''
      }
    }

    /** 把一条 OneBot 图片段读成字节：本地路径优先，其次 URL 下载（10MB 上限、必须是真的图片） */
    async function downloadRefBytes(im = {}) {
      for (const p of [im.path, im.file]) {
        const s = String(p || '').trim()
        if (!s || !path.isAbsolute(s)) continue
        try {
          if (fs.statSync(s).isFile()) return fs.readFileSync(s)
        } catch { /* 不是本地文件就继续 */ }
      }
      const url = String(im.url || '').trim()
      if (!/^https?:\/\//i.test(url)) throw new Error('这张图没有可下载的地址（可能已过期）')
      const res = await fetchWithTimeout(url, {}, 15000, '参考图下载')
      if (!res.ok) throw new Error(`参考图下载失败：HTTP ${res.status}`)
      const buf = Buffer.from(await res.arrayBuffer())
      if (!buf.length) throw new Error('参考图下载失败：内容为空')
      if (buf.length > REF_MAX_BYTES) throw new Error('参考图超过 10MB，换一张小点的')
      if (!detectImageMediaType(buf)) throw new Error('参考图下载回来不是有效图片')
      return buf
    }

    /**
     * /draw 的参考图：本消息附图 > 引用机器人自己发的那张 > 引用里的图。
     * 返回 [] = 文生图；抛错 = 用户明确引用了图但拿不到（**不降级成文生图**，否则画错人还花钱）。
     */
    async function resolveDrawRefs(ev) {
      if (cfg.drawImageRefs === false) return []
      const attached = (Array.isArray(ev.images) ? ev.images : []).filter((im) => im && !im.isSticker)
      if (attached.length) {
        const bytes = await downloadRefBytes(attached[0])
        return [saveBuf(bytes, bot.core?.tmp)]
      }
      const quoteId = String(ev.replyToId || '')
      if (!quoteId) return []
      const own = findGen(ev.chatKey, quoteId)
      if (own) {
        log.info(`[生图] /draw 用机器人上一张图当参考: ${own}`)
        return [own]
      }
      const msg = await bot.onebot?.msgById?.(quoteId).catch(() => null)
      if (!msg) throw new Error('取不到被引用的图（可能太旧或已过期）')
      const got = extractText(msg.message ?? msg.raw_message ?? '', bot.onebot?.selfId)
      const imgs = (got.images || []).filter((im) => !im.isSticker)
      if (!imgs.length) throw new Error('引用的消息里没有可用的图')
      const bytes = await downloadRefBytes(imgs[0])
      return [saveBuf(bytes, bot.core?.tmp)]
    }

    /**
     * /draw 的正则：允许 [图片]/[表情] 标记出现在命令前后（附图时 OneBot 段序可能把图放前面或后面），
     * 但 `/drawxxx` 这种连写不算命令（交给模型）。
     */
    const DRAW_RE = /^(?:\[图片\]|\[表情[^\]]*\]|\s)*\/draw(?=\s|$|\[)([\s\S]*)$/i

    /**
     * /draw 的实际处理，两条入口共用：
     *   · 内核命令分发（正文以 `/draw` 开头）
     *   · 本插件 intercept 钩子（正文以 `[图片]` 等标记开头，内核不认）
     */
    async function handleDraw(ev, rawPrompt = '') {
        // 群聊没 @ = 静默吞掉：不回复、不进模型、不画图（别把消息留给模型当聊天或当画图请求）
        if (ev.isGroup && cfg.drawRequireAt !== false && !ev.mentionedSelf) {
          ev.stopped = true
          ev.stopReason = 'imagegen:draw-requires-mention'
          log.info(`[生图] /draw 未 @ 本机，静默忽略 (${ev.chatKey})`)
          return
        }
        // 先生效：后面无论成败都不许漏进模型
        ev.stopped = true
        ev.stopReason = 'imagegen:draw'

        if (cfg.drawCommand === false) {
          log.info(`[生图] /draw 已关闭（drawCommand=false），丢弃 (${ev.chatKey})`)
          return
        }
        if (cfg.enabled === false) {
          await bot.deliver(ev.chatKey, '生图功能当前未启用')
          return
        }
        if (String(cfg.drawPermission || 'any') === 'master' && ev.sender?.isMaster !== true) {
          await bot.deliver(ev.chatKey, '🙅 这个命令只有主人能用')
          return
        }

        let prompt = String(rawPrompt || '')
          .replace(/\[图片\]/g, '')
          .replace(/\[表情[^\]]*\]/g, '')
          .replace(/\s+/g, ' ')
          .trim()
        const maxChars = Math.max(20, Number(cfg.drawMaxPromptChars) || 1200)
        if (prompt.length > maxChars) {
          log.warn(`[生图] /draw 提示词过长(${prompt.length}字)，截到 ${maxChars}`)
          prompt = prompt.slice(0, maxChars)
        }

        // 先判"有没有话"：只有图没字时不该先下载一遍参考图再告诉他要写字
        const hasRef = cfg.drawImageRefs !== false && (
          (Array.isArray(ev.images) && ev.images.some((im) => im && !im.isSticker)) || Boolean(ev.replyToId)
        )
        if (!prompt) {
          await bot.deliver(ev.chatKey, hasRef
            ? '要在 /draw 后面写上想改成什么样'
            : '用法：/draw 提示词（可附图，或引用一张图做图生图）')
          return
        }

        let refs = []
        try {
          refs = await resolveDrawRefs(ev)
        } catch (e) {
          await bot.deliver(ev.chatKey, `⚠️ ${String(e?.message || e).slice(0, 80)}`)
          return
        }

        const suffix = String(cfg.drawPromptSuffix || '').trim()
        const finalPrompt = suffix ? `${prompt} ${suffix}` : prompt
        const size = refs.length ? undefined : (String(cfg.drawSize || '').trim() || undefined)
        const masterBypass = cfg.drawMasterNoCooldown !== false && ev.sender?.isMaster === true
        log.info(`[生图] /draw ${refs.length ? '图生图' : '文生图'} (${ev.chatKey}${masterBypass ? ', 主人免冷却' : ''}) prompt=${finalPrompt.slice(0, 60)}`)
        try {
          const r = await runGenerate(
            { prompt: finalPrompt, target: ev.chatKey, image: refs.length ? refs : undefined, size },
            { fromCommand: true, masterBypass, skipOptimize: true },
          )
          if (r?.blocked) await bot.deliver(ev.chatKey, r.suggestedText || FALLBACK_BUSY)
        } catch (e) {
          // 执行器已在失败时代答；能走到这里的是"还没开画就错了"（参数/凭据/参考图）
          log.warn(`/draw 失败 (${ev.chatKey}): ${e.message}`)
          await bot.deliver(ev.chatKey, failReplyText('⚠️ 生图暂时不可用', e?.message || '未知错误', [credsNow().apiKey]))
        }
    }

    bot.registerCommand('draw', {
      permission: 'any',
      description: '直接生成图片（不经过聊天模型）；群聊需 @ 本机，可附图或引用一张图做图生图',
      async handler(ev) {
        const m = String(ev.text || '').trim().match(DRAW_RE)
        await handleDraw(ev, m?.[1] || '')
      },
    })

    // 附图时正文会是「[图片]/draw …」——内核按 `startsWith('/')` 分发，这类消息到不了命令表。
    // order 6：紧跟内核命令分发(5)、在 gate-wake(10) 之前；已被命令分发 stop 的事件直接跳过。
    bot.on('intercept', async (ev) => {
      if (ev.stopped) return
      const t = String(ev.text || '').trim()
      if (!t.includes('/draw')) return
      const m = t.match(DRAW_RE)
      if (!m) return
      await handleDraw(ev, m[1] || '')
    }, { order: 6 })

    // 控制台「🧪 试优化一条提示词」的后端（admin/endpoints 经 kernel.previewImagePrompt 调它）。
    // 注意 coreOf() **每次调用都新建对象** —— 往 bot.core 上挂东西等于扔掉，白写一场。
    // 所以内核启动时显式装配：kernel.shared.imagegen.previewOptimize。
    if (bot.shared && typeof bot.shared === 'object') {
      bot.shared.imagegen = {
        ...(bot.shared.imagegen && typeof bot.shared.imagegen === 'object' ? bot.shared.imagegen : {}),
        previewOptimize: (payload) => previewOptimizeText({ bot, cfg, log, payload }),
      // 控制台「读取本机可用模型」：模型标识由服务自己报，插件不预设
      listModels: (payload) => {
        const current = localNow()
        const url = String(payload?.url ?? '').trim() || current.baseUrl
        return current.adapter === 'native' ? listNativeModels(url) : listLocalModels(url)
      },
      }
    }

    bot.registerTool('refine_image_prompt', {
      description:
        '把一句需求（或用户原话）改写成可以直接交给生图模型的提示词，**只返回文字、不画图、不占冷却**。'
        + '用途：拿不准该怎么写提示词时先看一眼；或者想把结果给用户过目再决定画不画。'
        + '注意：generate_image 在「先让大模型优化提示词」开着时会**自动**做这一步，正常情况下不需要先调它。',
      parameters: {
        prompt: { type: 'string', required: true, description: '用户的需求原话（照抄即可，不用自己加工）' },
        template: { type: 'string', description: '可选：临时换一份优化提示词（不传就用控制台「生图」页里那份）' },
      },
      async execute(args = {}) {
        const demand = String(args.prompt ?? '').trim()
        if (!demand) throw new Error('prompt 不能为空')
        const llm = bot.llm
        if (!llm || (typeof llm.available === 'function' && !llm.available())) {
          throw new Error('没有可用的模型服务（llm），只能自己写提示词再用 generate_image')
        }
        const r = await refinePrompt({
          llm,
          prompt: demand,
          system: String(args.template ?? '').trim() || String(cfg.promptOptimizeText || '').trim() || DEFAULT_OPTIMIZE_PROMPT,
          timeoutMs: Math.max(5000, Number(cfg.promptOptimizeTimeoutMs) || 30000),
          maxTokens: 400,
          log,
        })
        if (!r.used) return { ok: false, reason: r.reason, original: demand, prompt: demand }
        log.info(`[生图] refine_image_prompt ${demand.slice(0, 40)} → ${r.prompt.slice(0, 60)}`)
        return { ok: true, original: demand, prompt: r.prompt, route: r.route || '', ms: r.ms || 0 }
      },
    })

    bot.registerTool('avatar', {
      description:
        '取某个群成员（或自己）的 QQ 头像，存到工作区并返回本地路径。'
        + '拿到的 path 可以直接当 generate_image 的 image 参数做图生图。'
        + 'user **优先给 QQ 号**；群会话里也可给群名片/昵称（按当前群成员表反查，昵称会变，号码更稳）。',
      parameters: {
        target: { type: 'string', required: true, description: '哪个会话：group:<群号> 或 private:<QQ号>（通常填本轮会话，见开头 [QQ会话 …]）' },
        user: { type: 'string', required: true, description: '看谁：**优先 QQ 号**；群会话里也可给群名片/昵称' },
      },

      async execute(args = {}) {
        const target = String(args.target || '')
        const m = /^(group|private):(\d{1,12})$/.exec(target)
        if (!m) throw new Error(`target 格式错误: "${target}"，应为 group:<群号> 或 private:<QQ号>`)
        const kind = m[1]
        const gid = m[2]
        const raw = String(args.user || '').trim().replace(/^@/, '')
        if (!raw) throw new Error('user 不能为空（QQ 号，或群会话里的群名片/昵称）')

        if (!/^\d{5,12}$/.test(raw)) {
          // 昵称 → QQ 号要读群成员表；这个能力在适配器里（契约：bot.onebot.fetchAvatar），不在这重复实现
          if (kind !== 'group') throw new Error('私聊里只能按 QQ 号取头像')
          if (typeof bot.onebot?.fetchAvatar !== 'function') throw new Error(`群里没找到「${raw}」—— 换成 QQ 号再试`)
          return await bot.onebot.fetchAvatar(target, raw)
        }

        // QQ 头像是公开 CDN（协议端没有可用头像接口，实测 `get_qq_avatar` 回"不支持的Api"）
        const qq = raw
        const dir = avatarDirNow()
        fs.mkdirSync(dir, { recursive: true })
        const file = path.join(dir, `${qq}.jpg`)
        const cacheMs = (Number(cfg.avatarCacheHours) > 0 ? Number(cfg.avatarCacheHours) : 24) * 3600 * 1000
        let cached = false
        try {
          const st = fs.statSync(file)
          if (st.isFile() && st.size > 100 && Date.now() - st.mtimeMs < cacheMs) cached = true
        } catch { /* 没有或过期 → 重新下载 */ }
        const url = `https://q1.qlogo.cn/g?b=qq&nk=${qq}&s=640`
        if (!cached) {
          const res = await fetch(url, { signal: AbortSignal.timeout(20000) })
          if (!res.ok) throw new Error(`头像下载失败: HTTP ${res.status}`)
          const buf = Buffer.from(await res.arrayBuffer())
          if (buf.length < 100) throw new Error('头像下载失败: 内容过小（可能不是图片）')
          atomicWriteFileSync(file, buf) // 原子替换（Windows 上 rename 被占用会退避重试）
        }
        const real = fs.realpathSync(file)
        const bytes = fs.statSync(real).size
        log.info(`[头像] ${qq} → ${real}（${cached ? '用缓存' : '刚下载'} ${bytes} 字节）`)
        // path 在 workspace 下 → 天然过 generate_image 的参考图白名单，不需要加特例
        return { ok: true, user_id: qq, name: raw, path: real, url, cached, bytes }
      },
    })
  },
}
