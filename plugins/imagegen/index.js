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
 *      本插件**不代答**；自由时间可等待冷却或改做其他事情。
 *   ② **失败 = 到此为止**：工具侧**不重试、不改写提示词再调一次**；失败时本插件自己发一句
 *      `imageFail` 句池话术。只有取得协议回执才告知模型已经代答，未确认也不盲目补发。
 *   ③ **冷却计的是触发次数（含失败）**：从触发那一刻起算，防上游抖动时反复打、反复花钱。
 *   ④ **「在画了」只在真调工具时发（execute 里）**：绝不按用户文本关键词提前应声。
 */

import fs from 'node:fs'
import path from 'node:path'
import { imagePixelSize, pickImageSizeByRatio } from '../../kernel/format.js'
import { isInsidePath } from '../../platform/paths.js'
import { createSourceAccess, reservedOriginal } from '../file-transfer/sources.js'
import { cqImage } from '../../platform/cq-file.js'
import { atomicWriteFileSync } from '../../platform/atomic.js'
import { DEFAULT_OPTIMIZE_PROMPT, refinePrompt } from './prompt-refine.js'
import { registerDrawCommand } from './draw-command.js'
import { createMediaJobs } from '../../kernel/media-jobs.js'
import { reviewLimits, reviewSchema, reviewText, withPreview } from './review.js'
import { DeliveryError, isConfirmedMessageId } from '../../kernel/onebot-adapter.js'
import { migrateSecondFields, timeoutField, timeoutMs as fromSeconds } from '../../kernel/plugin-timeout.js'
import { nativeGenerate, probeNative, listNativeModels } from './native.js'
import { comfyGenerate, probeLocalComfy, listLocalModels } from './simple-api.js'
import { parseExtraBody, siteOf, secToMs, collectFallbacks, remoteGenerateChain, buildRemoteTiers, classifyTierFailure } from './remote.js'
export { buildRemoteTiers, allocateTierBudget, shouldFallbackTier, classifyTierFailure, summarizeTierFailures } from './remote.js'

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


/**
 * 参考图 / 头像白名单：只允许真实文件，且落在这些根目录下（realpath 解析，软链穿不出去）。
 * 为什么必须有：图生图会把文件内容发给第三方中转，不能让人拿任意本地文件（配置/凭据）外流。
 * 根目录 = 配置的参考图/头像目录 + 数据目录 + 平台临时根（内核注入），不写死任何机器路径。
 */
function resolveAllowedImage(file, cfg, bot, sources, turn) {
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
  if (!sources.allows(real, turn, isSharedReference(real, cfg.refDir))) {
    throw new Error('当前会话没有这张图片的来源权限；请在本会话发图，或使用共享角色参考图。')
  }
  return real
}

function isSharedReference(file, refDir) {
  try { return isInsidePath(fs.realpathSync(refDir), fs.realpathSync(file)) } catch { return false }
}



/** 提示词优化超时配置以秒存储，调用模型接口时换算为毫秒。 */
function promptTimeoutMsFromSeconds(value) {
  const n = Number(value)
  const seconds = Number.isFinite(n) && n > 0 ? n : 30
  return Math.max(5000, Math.round(seconds * 1000))
}


/** 控制台「提示词优化提示词」框没填时的默认提示词（同时用于生成时兜底）。 */
function defaultOptimizePromptText() {
  return DEFAULT_OPTIMIZE_PROMPT
}

/**
 * 试优化接口用指定或当前的提示词运行一次文本优化，只返回结果。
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
    timeoutMs: promptTimeoutMsFromSeconds(cfg.promptOptimizeTimeoutMs),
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
    timeoutMs: promptTimeoutMsFromSeconds(cfg.promptOptimizeTimeoutMs),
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
  migrateConfig: raw => migrateSecondFields(raw, ['cooldownMs', 'ackCooldownMs', 'timeoutMs']),
  id: 'imagegen',
  provides: ['drawJobs'],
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
    cooldownMs: { ...timeoutField, unitKey: 'cooldownUnit', default: 60, group: '生图', label: '全局冷却', hint: '两次生图之间至少隔多久（所有群共用），防止连刷烧额度。' },
    ackCooldownMs: { ...timeoutField, unitKey: 'ackCooldownUnit', default: 30, group: '生图', label: '「在画了」冷却', hint: '同一会话几秒内只说一次「在画了」，避免每张图都刷这句。' },
    timeoutMs: { ...timeoutField, default: 240, group: '生图', label: '本机生图超时', hint: '只用于本机 ComfyUI；中转站的每一级在各自栏位里单独配超时。' },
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
          + `当前状态：${cur ? '用你改过的版本（清空并保存 = 回到内置默认）' : '内置默认（没改过，默认提示词升级会自动跟上）'}。改完下一张图就生效。`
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
    ...reviewSchema,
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
    const sources = createSourceAccess(bot.core?.dataDir)
    const rememberSource = (file, chatKey) => {
      if (!file || !/^(group|private):\d{1,12}$/.test(String(chatKey || ''))) return
      sources.remember(file, chatKey)
    }
    // 内核 order=50 已完成当前/引用/历史图加载；只信其实际落地路径，不从提示文本猜来源。
    bot.on('before-turn', (ev) => {
      for (const file of ev.imagePaths || []) {
        try { rememberSource(file, ev.chatKey) } catch (e) { log.warn(`[图片] 来源登记失败：${e.message}`) }
      }
    }, { order: 90 })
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

    const cdMs = () => fromSeconds(cfg.cooldownMs, 60)
    const ackCdMs = () => fromSeconds(cfg.ackCooldownMs, 30)
    const timeoutMs = () => fromSeconds(cfg.timeoutMs, 240)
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
    const scanImages = (root, { limit, scanned = { n: 0 }, allowed = () => true }) => {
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
          if (!allowed(full)) continue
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
          .filter((n) => {
            const file = path.join(refDirNow(), n)
            try { return fs.lstatSync(file).isFile() && !reservedOriginal(file, dataDirNow()) } catch { return false }
          })
          .sort((a, b) => a.localeCompare(b, 'zh'))
          .slice(0, 20)
      } catch { return [] }
    }

    bot.registerTool('list_images', {
      description:
        '查共享参考图和本聊天获准图片。主人可查白名单内跨聊天图片。返回的 path 可传给 generate_image。',
      parameters: {
        where: {
          type: 'string',
          description: 'refs 参考图、workspace 工作区、uploads 上传、avatars 头像，默认 all',
        },
        dir: { type: 'string', description: '所选范围内的相对子目录' },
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
        const turn = bot.currentTurn?.()
        const allowed = file => sources.allows(file, turn, isSharedReference(file, refDirNow()))
        for (const r of roots) {
          if (items.length >= limit) break
          for (const it of scanImages(r.dir, { limit: limit - items.length, scanned, allowed })) {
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
        '请求明确、材料齐全且获准时生成或改图，含已开放的普通群友。自由时间可自主创作和分享。'
        + '冷却、额度、失败及代答看回执。blocked 表示未生成未排队，遵守 retryAfterMs。失败不盲重试或换词重画。有人在等可简短说明。',
      parameters: {
        prompt: {
          type: 'string', required: true,
          description: '写具体画面，保留指定的真人 cos、二次元风格、服装、姿势、场景和参考图要求。不因害羞擅改，不夹聊天背景或语气。开启优化后自动润色。',
        },
        image: {
          description: '改图传参考图绝对路径或文件名，多张按序传数组。未知先查 list_images。省略为文生图。',
          oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
        },
        target: { type: 'string', description: '填 QQ 会话目标即直接发图。省略仅生成。' },
        background: { type: 'boolean', description: '普通聊天建议 true，后台完成后发回原聊天。串门、自由时间或要在本轮看图时省略。' },
        review: { type: 'string', description: '仅对方明确要求看成品再评价时填简短关注点。同步回执附图，后台另行点评，勿重复。' },
        text: { type: 'string', description: '随图说明，有 review 时省略' },
        size: { type: 'string', description: '指定尺寸，如 1024x1536。默认按图1比例选 1K，无图方形' },
      },

      execute(args = {}, exec) {
        return runGenerate(args, { signal: exec?.signal })
      },
    }
    bot.registerTool('generate_image', imageTool)
    const jobs = createMediaJobs(bot, 'draw')

    /**
     * /draw 命令与聊天工具共用的入口（2026-12-01）。
     * 忙碌锁放最外层：并发时第二张直接返回 blocked（不排队、不花钱）。
     */
    async function runGenerate(args = {}, opts = {}) {
      const target = args.target || opts.sourceTurn?.chatKey || bot.currentTurn?.()?.chatKey
      if (bot.allowedInGroup?.(target, 'image') === false) {
        const reason = '本群已关闭生图'
        return { ok: false, blocked: true, reason, suggestedText: reason }
      }
      if (generating) {
        const suggestedText = pick('imagegenBusy', 'imageBusy') || FALLBACK_BUSY
        log.info(`[生图] 上一张仍在生成: 本次不生成不入队 (${String(args?.target || '无 target')})`)
        return {
          ok: true, blocked: true, busy: true, replied: false, suggestedText,
          note: '上一张图仍在生成：本次**没生成、没入队**。稍后再试，不要重试同一条。',
        }
      }
      generating = true
      let detached = false
      try {
        return await runGenerateInner(args, { ...opts, detach() { detached = true } })
      } finally {
        if (!detached) generating = false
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
    async function runGenerateInner(args = {}, { fromCommand = false, masterBypass = false, skipOptimize = false, sourceTurn = null, signal, detach } = {}) {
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
        const caller = sourceTurn || bot.currentTurn?.()
        const background = !fromCommand && args.background === true
        const requestedReview = !fromCommand && typeof args.review === 'string' ? args.review.trim() : ''
        const review = !!requestedReview && cfg.reviewEnabled !== false && (!background || !!bot.prompt('imagegen.review').trim())
        if (review && (!caller?.sessionId || !Number(caller.senderQq) || caller.participants?.length > 1 || !isConfirmedMessageId(caller.triggerMsgId)
          || (genTarget && genTarget !== caller.chatKey) || bot.dsh.sessionOf(caller.chatKey) !== caller.sessionId
          || !['at', 'private', 'keyword', 'quote', 'followup'].includes(caller.wakeKind))) {
          return { ok: false, blocked: true, reason: '请在发起请求的原聊天中指定本次看图请求者，本次未生成。' }
        }
        if (background && (!canReply || genTarget !== caller?.chatKey || !caller.sessionId || !Number(caller.senderQq)
          || caller.alarmId || caller.awakeEpoch || caller.wakeKind === 'proactive' || caller.participants?.length > 1)) {
          return { ok: false, blocked: true, reason: '后台生图仅支持单人请求的当前普通会话，本次未生成。需要成品或串门时请使用同步模式。' }
        }
        let job
        const free = !fromCommand && bot.shared?.freeTime?.active(caller) === true
        const cancelled = () => (job ? job.signal.aborted : signal?.aborted || caller?._finished)
          || (review && bot.dsh.sessionOf(caller.chatKey) !== caller.sessionId)
          || bot.allowedInGroup?.(genTarget || caller?.chatKey, 'image') === false
          || (!fromCommand && caller?.awakeEpoch && bot.shared?.freeTime?.active(caller) !== true)
        if (cancelled()) return { ok: false, cancelled: true, reason: '本次生图已取消' }
        // /draw 的参考图由消息/引用解析器取得，身份来自真实事件，不以 args.target 授权。
        if (sourceTurn) for (const file of sourceTurn.imagePaths || []) rememberSource(file, sourceTurn.chatKey)
        const refRoots = { ...cfg, refDir: refDirNow(), avatarDir: avatarDirNow() }
        const refLib = refNamesNow()
        const refs = []
        for (const item of rawImgs.map((x) => String(x || '').trim()).filter(Boolean)) {
          try {
            refs.push(resolveAllowedImage(item, refRoots, bot, sources, caller))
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
        const turn = caller
        const bypass = masterBypass === true || (!free && turn?.isMaster === true)
        if (!free && !bypass && inCooldown()) {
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
              + '有人等结果时可自己用 mcp__qq__send_message 回一句；冷却结束前不要再调 generate_image，可以等待或做别的事。',
          }
        }
        if (cancelled()) return { ok: false, cancelled: true, reason: '本次生图已取消，未开始生成' }
        if (free) {
          const budget = bot.shared.freeTime.claim(turn, 'image')
          if (!budget.ok) return budget
        }
        if (background || (fromCommand && caller?.senderQq)) job = jobs.begin(caller, genTarget, fromCommand)
        if (background) {
          detach()
          generate().then(job.finish, job.fail).finally(() => { generating = false })
          return { ok: true, accepted: true, taskId: job.id, note: review
            ? '已受理，发图后将尝试单独看图点评，不用等待或重复提交。'
            : requestedReview ? '已受理，当前只发图，不点评。不要重复提交。'
              : '已在后台处理，结果会回到当前聊天。不要重复提交。' }
        }
        if (!job) return generate()
        try {
          const result = await generate()
          job.finish(result)
          return result
        } catch (error) {
          job.fail(error)
          if (fromCommand) {
            log.warn('[生图] 命令未取得投递确认，不补发')
            return { ok: false, replied: false }
          }
          throw error
        }

        async function generate() {
          // 先让大模型把需求改写成"能画出来的描述"（可关；失败/超时一律退回原文，绝不打断这次生图）。
          // 放在冷却计数**之前**：这一步失败不该吃掉一次配额 —— 它不花钱画图，只是没拿到更好的提示词。
          // /draw 命令一律跳过（2026-12-01）：用户要的就是"原话直出"，优化那一步正是他要绕开的。
          const opt = skipOptimize
            ? { prompt, used: false, reason: '命令直出（不优化）' }
            : await optimizePromptMaybe({ bot, cfg, log, prompt, genTarget })
          const finalPrompt = opt.prompt
          if (cancelled()) return { ok: false, cancelled: true, reason: '本次生图已取消，未开始生成' }

          // ② 冷却从**触发那一刻**起算、含失败 —— 防上游抖动时反复打、反复花钱
          //    主人不写：他的生图不该占用/刷新群友的冷却窗口（2026-12-01 用户要求）。
          if (!free && !bypass) lastGenAt = Date.now()
          if (turn) turn.imagegenUsed = (Number(turn.imagegenUsed) || 0) + 1
          if (canReply && !free && !background) await maybeAck(genTarget, { force: fromCommand })
          if (cancelled()) return { ok: false, cancelled: true, reason: '本次生图已取消，未开始生成' }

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
                tiers: remoteTiers, prompt: finalPrompt, refs, size, extras, job,
                perTierMs: secToMs(cfg.primaryTimeoutMs, 90),
                downloadMs: secToMs(cfg.downloadTimeoutMs, 180), tmp: bot.core?.tmp, log,
              })
              file = chain.file
              usedCreds = chain.creds
              usedTier = chain.tier
            }
          } catch (e) {
            log.error(`[生图] ${refs.length ? '图生图' : '生图'}失败(${source === 'local' ? '本地' : usedCreds.protocol}) (${Date.now() - t0}ms, prompt=${finalPrompt.slice(0, 60)}): ${e.message}`)
            // 生成失败与错误通知的投递是两件事。通知只尝试一次，回执必须对应这条通知。
            const summary = String(e?.genSummary || classifyTierFailure(e?.message))
            if (cancelled()) return { ok: false, cancelled: true, replied: false, reason: '本次生图已取消' }
            if (free) return { ok: false, reason: summary, replied: false, retryable: false,
              note: '这次创作失败，没有自动发 QQ 消息。不要盲目重试；可以改做其他事情。' }
            let noteId = 'imagegen.failNoteSilent', receipt = '未发送'
            if (canReply) {
              const failLine = pick('imagegenFail', 'imageFail') || FALLBACK_FAIL
              // 聊天只说对方需要知道的结果，具体站点、协议和诊断留给控制台。
              const told = fromCommand ? (summary && summary !== '失败'
                ? failReplyText(failLine, summary, [creds.apiKey, usedCreds.apiKey]) : failLine)
                : summary.includes('已生成但下载失败') ? '这张画好了，可我没能把图取回来。先别重复画。'
                  : summary.includes('审核') ? '这次没画出来，内容没通过审核。换个描述试试？'
                    : summary.includes('超时') ? '这次等了好久还没拿到图，先别重复画。' : failLine
              job?.sending()
              try {
                const sent = await bot.deliver(genTarget, told, job?.delivery)
                if (!isConfirmedMessageId(sent?.messageId)) throw new DeliveryError('缺少生图失败提示回执')
                if (background || fromCommand) return { ok: false, reason: summary, replied: true }
                receipt = '已发送'
                noteId = 'imagegen.failNote'
              } catch (err) {
                const rejected = err?.code === 'delivery_rejected' && err.deliveryOutcome === 'rejected'
                receipt = rejected ? '投递被拒绝' : '投递未确认'
                noteId = rejected ? 'imagegen.failNoteRejected' : 'imagegen.failNoteUnconfirmed'
                log.warn(`[生图] 失败提示${receipt}，不补发`)
                if (job) throw new DeliveryError(`生图失败提示${receipt}`, { outcome: rejected ? 'rejected' : 'unknown' })
                if (fromCommand) return { ok: false, replied: false, reason: summary }
              }
            }
            const rawReason = String(e.message || '')
            // 错误信息里带上「走的是哪条线」（chat 协议自己已带前缀，别重复拼）
            const reason = /生图\([^)]*协议\)|全部生图接口都失败/.test(rawReason) || source === 'local'
              ? rawReason.slice(0, 360)
              : `生图(${usedCreds.protocol}协议)失败：${rawReason.slice(0, 360)}`
            // 这句"别再发/别重试"的指令现在也能在控制台「提示词」页改（2026-11-29 用户反馈写死）
            let note = ''
            try { note = typeof bot.prompt === 'function' ? String(bot.prompt(noteId) ?? '') : '' } catch { note = '' }
            throw new Error(`${reason}｜失败原因：${summary}｜失败提示：${receipt}${note}`)
          }

          const buf = fs.readFileSync(file)
          try { rememberSource(file, caller?.chatKey) } catch (e) { log.warn(`[图片] 成品来源未登记：${e.message}；不会为此重新生成`) }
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
            promptOptimized: Boolean(opt.used),
          }
          if (cancelled()) return { ...out, ok: false, cancelled: true, reason: '本次生图已取消，成品未发送' }
          log.info(`[生图] (${out.protocol}${source === 'local' ? '/本地' : `/第${out.tier}级`}) ${out.mode === 'edit' ? '图生图' : '生图'}完成 (${out.ms}ms, ${out.bytes}B, `
            + `请求尺寸=${size}, 实际=${out.actualSize || '?'}${refs.length ? `, ref=${refs.join(' + ')}` : ''}, `
            + `${Object.keys(extras).length ? `额外字段=${Object.keys(extras).join(',')}, ` : ''}prompt=${finalPrompt.slice(0, 60)}`
            + `${opt.used ? `, 优化=${opt.route || '?'}/${opt.ms}ms` : ''}) → ${file}`)
          if (requestedReview && !review) {
            out.visualStatus = 'disabled'
            out.note = '未启用成品点评。不能猜测画面，不要重画或补发。'
          }
          if (!canReply) return review ? withPreview(bot, caller, buf, out, signal) : out

          job?.sending()
          // 随图配文在出图前写好。看成品的请求留到真正看见画面后再评价。
          const r = await bot.sendMedia(genTarget, cqImage(file), !requestedReview && args.text ? String(args.text) : '', { groupCapability: 'image', ...job?.delivery })
          const messageId = r?.messageId ?? r?.id ?? null
          log.info(`[生图] 已发送 ${genTarget}${messageId ? `（消息 ${messageId}）` : ''}`)
          // 记住这张：群里「引用它再改」时直接拿本地文件当参考图，省一次下载
          rememberGen(genTarget, file, messageId)
          try { bot.shared?.rememberGeneratedImage?.(caller, genTarget, messageId) }
          catch { log.warn('[生图] 成品已发，未能登记追问来源') }
          // 只将本次确认投递的纯文生图交给独立候选库，跨聊、改图和可能改写输入的扩展字段一律跳过。
          if (genTarget === caller?.chatKey && !refs.length && !caller.imagePaths?.length && isConfirmedMessageId(messageId)
            && (source === 'local' || Object.keys(extras).every(k => ['quality', 'style', 'watermark', 'background', 'output_format', 'output_compression', 'response_format'].includes(k)))) {
            void bot.shared?.captureStickerOriginal?.(caller, genTarget, buf)
          }
          const result = { ...out, target: genTarget, message_id: messageId }
          if (review && !background) return withPreview(bot, caller, buf, result, signal)
          if (review && cfg.reviewEnabled !== false && isConfirmedMessageId(messageId)) {
            // 不占用下一张图的生成锁，出图成功和点评结果分别记录。
            const limits = reviewLimits(cfg)
            void job.review(messageId, limits.timeoutMs, () => reviewText(bot, job, buf, requestedReview, limits))
          }
          return result
        }
    }

    const rememberGen = registerDrawCommand({ bot, cfg, log, runGenerate, credsNow, failReplyText, busyText: FALLBACK_BUSY })

    // 供 admin/endpoints 的 imagegen-optimize-preview 调用。
    // 注意 coreOf() **每次调用都新建对象** —— 往 bot.core 上挂东西等于扔掉，白写一场。
    // 所以内核启动时显式装配：kernel.shared.imagegen.previewOptimize。
    if (bot.shared && typeof bot.shared === 'object') {
      bot.shared.imagegen = {
        ...(bot.shared.imagegen && typeof bot.shared.imagegen === 'object' ? bot.shared.imagegen : {}),
        isSharedReference: file => isSharedReference(file, refDirNow()),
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
          timeoutMs: promptTimeoutMsFromSeconds(cfg.promptOptimizeTimeoutMs),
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
        const caller = bot.currentTurn?.()
        if (caller?.isMaster !== true && caller?.chatKey !== target) throw new Error('只能读取当前会话的成员头像；跨会话查询请由主人操作。')
        const m = /^(group|private):(\d{1,12})$/.exec(target)
        if (!m) throw new Error(`target 格式错误: "${target}"，应为 group:<群号> 或 private:<QQ号>`)
        const kind = m[1]
        const raw = String(args.user || '').trim().replace(/^@/, '')
        if (!raw) throw new Error('user 不能为空（QQ 号，或群会话里的群名片/昵称）')

        if (!/^\d{5,12}$/.test(raw)) {
          // 昵称 → QQ 号要读群成员表；这个能力在适配器里（契约：bot.onebot.fetchAvatar），不在这重复实现
          if (kind !== 'group') throw new Error('私聊里只能按 QQ 号取头像')
          if (typeof bot.onebot?.fetchAvatar !== 'function') throw new Error(`群里没找到「${raw}」—— 换成 QQ 号再试`)
          const got = await bot.onebot.fetchAvatar(target, raw)
          if (got?.path) rememberSource(got.path, caller?.chatKey)
          return got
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
        rememberSource(real, caller?.chatKey)
        log.info(`[头像] ${qq} → ${real}（${cached ? '用缓存' : '刚下载'} ${bytes} 字节）`)
        // path 在 workspace 下 → 天然过 generate_image 的参考图白名单，不需要加特例
        return { ok: true, user_id: qq, name: raw, path: real, url, cached, bytes }
      },
    })
  },
}
