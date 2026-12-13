import fs from 'node:fs'
import { detectImageMediaType } from '../../kernel/format.js'
import { saveBuf, fetchWithTimeout, IMG_EXT } from './local-runtime.js'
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
export function parseExtraBody(raw) {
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
    throw Object.assign(protocolError(protocol, `${what}请求失败：${String(detail).slice(0, 200)}`), { status: res.status })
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
export function siteOf(creds, tier, source) {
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
export function secToMs(value, defaultSec = 90) {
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
export function collectFallbacks(cfg) {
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
export async function remoteGenerateChain({ tiers, prompt, refs, size, extras, perTierMs, downloadMs, tmp, log, job }) {
  const fallbackPer = Math.max(5000, Number(perTierMs) || 90000)
  // 总预算 = 每一级各自超时之和（每一级都能轮到自己那份，前面卡住也不会吃光后面）
  const total = tiers.reduce((sum, t) => sum + (Number(t.timeoutMs) || fallbackPer), 0)
  const started = Date.now()
  const fails = []
  for (let i = 0; i < tiers.length; i += 1) {
    job?.signal.throwIfAborted()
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
      if (job && !Number(e?.status || e?.statusCode)) break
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
