/**
 * index.js — `dsh-onebot-qq` 的宿主入口（**整条链路唯一的装配处**）。
 *
 * 结构：
 *   协议端 WS 帧 → normalizeEvent → Pipeline(5 阶段) → 决定是否进模型
 *                                          └→ DshDriver.prompt → agent 一轮
 *   agent 调原生工具 → deliver()（唯一出站口：抽 [AT:] → 脱敏 → 插件 decorate → 发 + 留档）
 *
 * 三条架构纪律（改本文件前先读）：
 *   1. **出站只有 deliver() / deliver.media()**。插件拿到的 `bot` 上没有任何裸 send —— 这是结构性的，不是纪律性的。
 *   2. **插件不自带状态**。所有跨轮状态进 ChatState / TurnContext，禁止插件自己开全局 Map。
 *   3. **工具 execute 跑在受限 ctx 上**：必须在 `ctx.inject(...)` 里显式声明依赖并用闭包
 *      捕获服务（直接在 apply 的 ctx 上取服务会报 `cannot get property "xxx" without inject`）。
 *
 * 配置唯一真源是 `kernel/config-store.js` 的实例配置；本文件只放 bundle 引导项（dataDir / configPath /
 * autoConnect / compat*），业务配置全部从 `<dataDir>/config.json` 读。
 * 子插件按 `plugins/<id>/index.js` **目录自动发现**（不再有 PLUGIN_IDS 硬编码）。
 */
import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { Service } from '@deepseek-ai/cordis'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import crypto from 'node:crypto'
import { createConversationWindow } from './kernel/conversation-window.js'
import { createQQWebLookupPolicy, webLookupHint } from './kernel/web-lookup-policy.js'
import { compactQQSystemPrompt } from './kernel/system-prompt-policy.js'
import { admitVideoToolImages, renderVideoToolOutput } from './kernel/video-tool-output.js'
import { createAwakeRuntime } from './kernel/awake-runtime.js'
import { createFreeTimeBudget } from './kernel/free-time-budget.js'

import { CONTRACT_VERSION, STAGES, withDefaults, createEvent, createTurnContext, isMasterPrivate } from './contracts.js'
import {
  normalizeEvent, parseKeywordLines,
} from './kernel/format.js'
import { appendQuotedMessage } from './kernel/quoted-message.js'
import { buildBatchPrompt, collectBatchImages } from './kernel/turn-batch.js'
import { createReplyTrace } from './kernel/reply-trace.js'
import { groupBehaviorOf, groupAllows } from './kernel/group-behavior.js'
import { appendForwardContext } from './kernel/forward-context.js'
import { loadIncomingImages, readIncomingImage } from './kernel/incoming-images.js'
import { createMediaCache } from './kernel/media-cache.js'
import { shrinkImageForModel } from './kernel/image-resize.js'
import { appendHistoryImages } from './kernel/history-images.js'

import { OneBotAdapter } from './kernel/onebot-adapter.js'
import { ChatState, Pipeline, createDeliver, turnStore } from './kernel/state-pipeline.js'
import { createPacing } from './kernel/pacing.js'
import { createSelfLog } from './kernel/self-log.js'
import { createProactiveContext } from './kernel/proactive-context.js'
import { createChatPreferences } from './kernel/chat-preferences.js'
import { createChatArchive } from './kernel/chat-archive.js'
import { createDshDriver } from './kernel/dsh-driver.js'
import { createTextCompletion } from './kernel/llm-text.js'
import { startCompatServer } from './kernel/compat-server.js'
import { loadConfig, validateConfig, resolveRuntimePaths, saveConfig } from './kernel/config-store.js'
import { renderText, promptTextValue } from './kernel/prompt-texts.js'
import { ensureDir, resolveTmpDir, normForCompare } from './platform/paths.js'
import { DEFAULT_PERSONA_NAME, ensureDefaultPersona } from './platform/persona-seed.js'
import { newestVersionOf } from './platform/persona-ref.js'
import { visibleSelfRows } from './platform/self-visibility.js'

const require = createRequire(import.meta.url)

/** 包根目录（插件目录 = <包根>/plugins）。 */
const PACKAGE_ROOT = path.dirname(fileURLToPath(import.meta.url))
const PLUGINS_DIR = path.join(PACKAGE_ROOT, 'plugins')

/** 包版本（控制台/status 显示用；打包形态读不到也不影响运行）。 */
let PACKAGE_VERSION = ''
try { PACKAGE_VERSION = String(require('./package.json')?.version || '') } catch { /* ignore */ }

/** 会话被**彻底清理**（会话目录被删、DSH 里没有这条会话）时，`session/prompt` 报 not-found。 */
function isSessionGone(e) {
  const text = [e?.code, e?.message, e?.details?.reason].filter(Boolean).join(' ')
  return /session\/not-found|session[^\n]{0,20}not[-\s]?found|未知会话|会话不存在/i.test(text)
}

function logFor(prefix) {
  const tag = `[onebot-qq:${prefix}]`
  return {
    debug: (m) => { if (process.env.QQ_BOT_DEBUG) console.error(`${tag} ${m}`) },
    info: (m) => console.error(`${tag} ${m}`),
    warn: (m) => console.error(`${tag} WARN ${m}`),
    error: (m) => console.error(`${tag} ERROR ${m}`),
  }
}

/** 能力服务：外部插件（独立包）可 `inject: ['qqBot']` 拿到受控出站能力。 */
class QqBotService extends Service {
  constructor(ctx, kernel) {
    super(ctx, 'qqBot')
    this.kernel = kernel
  }
  deliver(target, text, opts) { return this.kernel.deliver(target, text, opts) }
  sendMedia(target, cqBody, caption, opts) { return this.kernel.sendMedia(target, cqBody, caption, opts) }
  status() { return this.kernel.status() }
}

export const name = 'dsh-onebot-qq'

/** 没有 tools 就没法注册原生工具；没有 sessionController 就没法在进程内驱动会话。 */
export const inject = ['tools', 'sessionController']

/** bundle 引导配置：只放跨升级保留的少量项，业务配置全在实例 config.json。 */
export const Config = z.object({
  dataDir: z.string().default(''),          // '' = $DSH_HOME/dsh-onebot-qq
  configPath: z.string().default(''),       // '' = <dataDir>/config.json
  autoConnect: z.boolean().default(true),
  compatServer: z.boolean().default(false),
  compatPort: z.number().default(3971),
})

/**
 * 目录自动发现：`readdir(plugins/)` → `import(plugins/<id>/index.js)` → 校验 id/契约 → 按 order 排序。
 * 单个插件 import 失败只记日志（不影响其他插件）；`plugins[id]===false` 的不加载但保留定义。
 * @returns {Promise<Array<{id:string, plugin:object, cfg:object, disabled:boolean}>>}
 */
async function discoverPlugins({ runtime, dataDir, log }) {
  let ids = []
  try {
    ids = fs.readdirSync(PLUGINS_DIR, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .filter((id) => fs.existsSync(path.join(PLUGINS_DIR, id, 'index.js')))
      .sort()
  } catch (e) {
    log.error(`子插件目录读取失败: ${e.message}`)
    return []
  }
  const found = []
  for (const id of ids) {
    const file = path.join(PLUGINS_DIR, id, 'index.js')
    try {
      const mod = await import(pathToFileURL(file).href)
      const plugin = mod.default
      if (!plugin || typeof plugin !== 'object') throw new Error('没有默认导出的插件对象')
      if (String(plugin.id) !== id) throw new Error(`插件 id=${plugin.id} 与目录名 ${id} 不一致`)
      if (typeof plugin.setup !== 'function') throw new Error('缺少 setup(bot)')
      const cfg = buildPluginCfg(plugin, runtime, dataDir)
      found.push({ id, plugin, cfg, disabled: runtime.plugins?.[id] === false, lastError: null })
    } catch (e) {
      log.error(`插件 ${id} 导入失败（跳过，内核继续运行）: ${e.stack || e.message}`)
    }
  }
  found.sort((a, b) => (Number(a.plugin.order) || 100) - (Number(b.plugin.order) || 100) || a.id.localeCompare(b.id))
  return found
}

/**
 * 单个插件的生效配置：schema 默认值 → 实例配置覆盖 → 相对 dataDir 的路径解析成绝对路径。
 * 内核负责的跨插件约定也在这里落地（gate-wake.adminQq、file-transfer 白名单默认值、
 * pacing.reply.style → 拆条/表情概率同步）。
 */
function buildPluginCfg(plugin, runtime, dataDir) {
  const id = String(plugin.id)
  // 老配置键迁移（2026-11-25）：插件可以导出 migrateConfig(raw) => raw，
  // 在套 schema 默认值**之前**把改过名的键折过来。不接这一步，
  // 老实例里被改名的键会静默退回默认值（用户看到的是「我设的值自己变了」）。
  // 只在内存里迁，不回写 config.json —— 用户下次在控制台保存时才落成新键。
  let stored = runtime.pluginConfig?.[id]
  if (typeof plugin.migrateConfig === 'function') {
    try {
      const next = plugin.migrateConfig(stored)
      if (next !== undefined) stored = next
    } catch (e) {
      // buildPluginCfg 是模块级函数，没有外层 log —— 这里自己取一个同款 logger
      logFor(id).warn(`老配置迁移失败，按原配置继续：${e?.message || e}`)
    }
  }
  const merged = withDefaults(plugin.configSchema, stored)
  const cfg = resolveRuntimePaths(merged, dataDir)
  // gate-wake 的 adminQq：实例配置里只有一个权威值（runtime.adminQq）
  if (id === 'gate-wake' && !(Number(cfg.adminQq) > 0)) cfg.adminQq = Number(runtime.adminQq) || 0
  // file-transfer 图片白名单：缺省 = [dataDir, 系统临时目录]（内核注入，插件里不写死任何机器路径）
  if (id === 'file-transfer' && !(Array.isArray(cfg.imageWhitelist) && cfg.imageWhitelist.length)) {
    cfg.imageWhitelist = [dataDir, os.tmpdir()]
  }
  // file-transfer 的入站文件目录与 file-read 的**唯一可读目录**必须是同一个绝对路径：
  // 在核心里解析一次、两边各自读配置字符串，免得一边相对一边绝对导致白名单对不上。
  if (id === 'file-transfer') {
    const raw = String(cfg.uploadDir || '').trim()
    cfg.uploadDir = raw ? path.resolve(dataDir, raw) : path.join(dataDir, 'qq_uploads')
  }
  if (id === 'file-read') {
    // 单一真相源：读 file-transfer 的入站目录。file-read 自己不再接受任意目录配置。
    const ft = runtime.pluginConfig?.['file-transfer'] || {}
    const raw = String(ft.uploadDir || '').trim()
    cfg.uploadDir = raw ? path.resolve(dataDir, raw) : path.join(dataDir, 'qq_uploads')
  }
  // 回复节奏的「风格」以顶层 pacing.reply.style 为权威（控制台「主动接话」页）；插件字段作 fallback。
  const style = runtime.pacing?.reply?.style
  if (style && typeof style === 'object') {
    if (id === 'persona-voice') {
      if (typeof style.splitEnabled === 'boolean') cfg.splitReplyEnabled = style.splitEnabled
      if (Number(style.splitProbability) >= 0) cfg.splitReplyProbability = Math.round(Number(style.splitProbability) * 100)
      if (Number(style.splitMinLen) > 0) cfg.splitReplyMinLen = Number(style.splitMinLen)
      if (Number(style.splitDelayMs) >= 0) cfg.splitReplyDelayMs = Math.round(Number(style.splitDelayMs) / 1000)
      if (Number(style.splitMaxParts) >= 2) cfg.splitReplyMaxParts = Math.min(4, Math.round(Number(style.splitMaxParts)))
    } else if (id === 'stickers') {
      if (Number(style.stickerProbability) >= 0) cfg.offerPercent = Math.round(Number(style.stickerProbability) * 100)
      // 权威开关在顶层 pacing.reply.style.stickerEnabled：关掉 = 不再提醒模型发表情
      if (style.stickerEnabled === false) cfg.offerPercent = 0
    }
  }
  return cfg
}

/** 原地更新配置对象（保持对象身份：插件 setup 时捕获的 `bot.cfg` 引用继续有效 → 热改立即生效）。 */
function replaceInPlace(target, next) {
  for (const k of Object.keys(target)) {
    if (!(k in next)) delete target[k]
  }
  Object.assign(target, next)
  return target
}

export async function apply(ctx, bundleConfig = {}) {
  // 幂等：同一 fiber 重复 apply 只装一次（单例保护 —— 每条退出路径都要复位，别留半装状态）。
  // ⚠️ 不能直接读写 `ctx.qqBotKernel`：真 Cordis 的 Context 是 Proxy，未在 inject 声明的属性
  //    读/写会抛 `cannot get property "..." without inject`。服务用 ctx.get('qqBot') 查。
  const existing = typeof ctx.get === 'function' ? ctx.get('qqBot') : ctx.qqBotKernel
  // 幂等早退：**不要返回内核对象**（Cordis 会把 apply 的返回值当 effect，非函数即 Invalid effect）
  if (existing) return
  const log = logFor('kernel')

  // ── 1. 实例配置（唯一真源）──────────────────────────────────
  const loaded = loadConfig({
    dataDir: bundleConfig.dataDir,
    configPath: bundleConfig.configPath,
  })
  const { dataDir, configPath } = loaded
  let raw = loaded.raw
  let runtime = loaded.runtime
  const prefix = String(runtime.toolPrefix || 'mcp__qq__')
  /**
   * 提示词渲染器（2026-11-29）：**所有**注入给模型的文案都从这里取。
   *   · 每次调用现读 `runtime` —— 控制台「提示词」页保存后热重载，下一步就生效，不用重启；
   *   · 语义见 kernel/prompt-texts.js 文件头：没配 → 出厂文案；配成空串 → 这段不注入。
   * @param {string} id  PROMPT_TEXT_DEFS 里的 id
   * @param {Record<string, unknown>} [vars] 模板占位符
   */
  const promptText = (id, vars = {}) => renderText(promptTextValue(runtime, id), vars)
  // 「待配置模式」：全新安装只有 adminQq 未填（其余都有通用默认值）→ 不拖垮整行激活，
  // 控制台/工具照常可用，等用户在「QQ 控制台 → 新手向导」里填完再自动连接。
  // 其它任何必填项错误仍然直接抛（真正跑不起来的配置不能静默半启动）。
  let configReady = true
  const errors = validateConfig(runtime)
  if (errors.length) {
    const onlyAdminQqMissing = errors.length === 1 && /adminQq/.test(String(errors[0]))
    if (onlyAdminQqMissing) {
      configReady = false
      log.warn('实例配置未完成（缺 adminQq）：已进入**待配置模式** —— 控制台与工具可用、暂不连接 OneBot；'
        + '请在 设置 → QQ 控制台 → 新手向导 里填写「主人 QQ」和 OneBot 协议端地址并保存，配置就绪后会自动连接。'
        + `（配置文件：${configPath}）`)
    } else {
      throw new Error(`QQ 机器人配置未就绪：${errors.join('；')}（配置文件：${configPath}）`)
    }
  }
  if (loaded.created) log.info(`已创建默认实例配置：${configPath}（请到控制台填写 adminQq / OneBot 地址）`)
  if (loaded.migrated) log.warn('检测到旧版配置格式：已按 v2 在内存中迁移；建议用 CLI 的 import-legacy 落盘')

  // ── 2. 子插件发现（import + 配置解析；单个插件坏不拖垮内核）──────
  const discovered = await discoverPlugins({ runtime, dataDir, log })

  // 控制台/CLI 常用的绝对路径（人设目录取已解析的 persona-voice cfg；默认人设模板随包）
  // 相对路径一律相对 dataDir（见 resolveUnderData）。
  const resolveUnderData = (p, fallback) => {
    const raw = String(p || '').trim() || fallback
    return path.resolve(path.isAbsolute(raw) ? raw : path.join(dataDir, raw))
  }
  const kernelPaths = {
    dataDir: path.resolve(dataDir),
    workspaceDir: resolveUnderData(runtime.dsh?.qqWorkspacePath, dataDir),
    personaDir: path.resolve(String(discovered.find((d) => d.id === 'persona-voice')?.cfg?.personaDir || '').trim()
      || path.join(dataDir, 'personas')),
    packageRoot: PACKAGE_ROOT,
    defaultPersonaDir: path.join(PACKAGE_ROOT, 'examples', 'personas'),
  }

  // 工作区/session 文件目录必须存在：DSH 每轮 assemble 会 workingDirectory.ensure()，
  // 目录不存在会直接抛 working-directory: directory does not exist（QQ 里只看到「⚠️ 出错了」）。
  try { ensureDir(kernelPaths.workspaceDir) } catch (e) { log.warn(`工作区目录创建失败（${kernelPaths.workspaceDir}）：${e.message}`) }
  try { ensureDir(path.dirname(path.resolve(String(runtime.dsh?.sessionsFile || path.join(dataDir, 'state', 'sessions.json'))))) } catch (e) {
    log.warn(`session 文件目录创建失败：${e.message}`)
  }
  // ── 安装即用：首次启动自动投递内置默认人设（已有投递/已配人设就跳过，不覆盖用户文件）──
  try {
    const pvCfg = runtime.pluginConfig && typeof runtime.pluginConfig === 'object'
      ? runtime.pluginConfig['persona-voice'] : null
    const configuredPersona = pvCfg && typeof pvCfg === 'object' ? String(pvCfg.activePersona || '') : ''
    const seeded = ensureDefaultPersona({
      dataDir: kernelPaths.dataDir,
      personaDir: kernelPaths.personaDir,
      workspaceDir: kernelPaths.workspaceDir,
      examplesDir: kernelPaths.defaultPersonaDir,
      configured: configuredPersona,
    })
    if (seeded.ok) {
      log.info(`已自动投递内置默认人设「${seeded.name}」（${seeded.mode === 'symlink' ? '软链' : '复制'}模式；想换人设见安装说明）`)
      if (!configuredPersona) {
        runtime.pluginConfig = runtime.pluginConfig && typeof runtime.pluginConfig === 'object' ? runtime.pluginConfig : {}
        runtime.pluginConfig['persona-voice'] = { ...(runtime.pluginConfig['persona-voice'] || {}), activePersona: DEFAULT_PERSONA_NAME }
        if (raw && typeof raw === 'object') {
          raw.pluginConfig = raw.pluginConfig && typeof raw.pluginConfig === 'object' ? raw.pluginConfig : {}
          raw.pluginConfig['persona-voice'] = { ...(raw.pluginConfig['persona-voice'] || {}), activePersona: DEFAULT_PERSONA_NAME }
          try { saveConfig(configPath, raw) } catch (e) { log.warn(`默认人设 activePersona 写回失败（下次启动会自动重试）：${e.message}`) }
        }
      }
    } else if (seeded.error) {
      log.warn(`默认人设投递失败：${seeded.error}`)
    }
  } catch (e) {
    log.warn(`默认人设投递失败：${e.message}`)
  }
  // ── 内置 preset「qq-chat」：随包声明（cordis.patch.yml 的 preset-qq-chat 行）──
  // 安装插件即声明；配置里没手动填 preset 时自动启用它（纯聊天 + 联网，已裁掉 shell / 文件工具）。
  // 宿主还没有 agentPresets 服务（启动早期 / 测试夹具）时只把 exists 置 null，不阻断激活。
  const presetStatus = { id: 'qq-chat', exists: null }
  const listPresetIds = async () => {
    const svc = (() => {
      try { return typeof ctx?.get === 'function' ? ctx.get('agentPresets') : null } catch { return null }
    })()
    if (!svc || typeof svc.list !== 'function') return null
    const list = await svc.list()
    return (Array.isArray(list) ? list : [])
      .map((p) => String(p?.id ?? p ?? '')).filter(Boolean)
  }
  async function syncPresetDefault() {
    try {
      const ids = await listPresetIds()
      if (ids === null) { presetStatus.exists = null; return }
      presetStatus.exists = ids.includes(presetStatus.id)
      if (presetStatus.exists && !String(runtime?.dsh?.agentPreset || '').trim()) {
        runtime.dsh.agentPreset = presetStatus.id
        if (raw?.dsh) raw.dsh.agentPreset = presetStatus.id
        log.info(`QQ 线启用内置 preset「${presetStatus.id}」（纯聊天 + 联网；已裁掉 shell / 文件工具）`)
        // 落盘（带 .bak-console 备份）：否则控制台面板读磁盘会显示为空，用户以为没生效
        try { saveConfig(configPath, raw) } catch (e) { log.warn(`写回内置 preset 失败（下次启动会自动重试）: ${e.message}`) }
      }
    } catch (e) {
      presetStatus.exists = null
      log.debug(`preset 探测失败: ${e.message}`)
    }
  }
  await syncPresetDefault()
  // 安全提示：既没配 preset、内置 qq-chat 又不可用 → 会继承 profile 默认工具面（可能含 bash/文件写入）
  if (configReady && !String(runtime.dsh?.agentPreset || '').trim()) {
    log.warn('未配置 dsh.agentPreset 且内置「qq-chat」不可用：QQ 线将使用 DSH profile 的默认 preset'
      + '（工具面可能包含 bash/文件写入等）。请在控制台「DSH 连接」页填一个已存在的 preset。')
  }

  // ── 3. 临时目录（入站图 / 生图快照；用后 best-effort 清理）────────
  const tmpRoot = resolveTmpDir()
  const tmpFiles = new Set()
  const tmp = {
    root: tmpRoot,
    dir: (kind) => resolveTmpDir(String(kind || 'misc')),
    /** 分配一个本次进程专属的临时文件路径（自动登记清理清单）。 */
    file(kind, ext = '') {
      const dir = resolveTmpDir(String(kind || 'misc'))
      const file = path.join(dir, `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}${ext}`)
      tmpFiles.add(file)
      return file
    },
    track(file) {
      if (file) tmpFiles.add(String(file))
      return file
    },
    cleanup() {
      for (const file of tmpFiles) { try { fs.unlinkSync(file) } catch { /* 可能已被清理 */ } }
      tmpFiles.clear()
    },
  }
  // 启动时顺手清掉上次运行留下的老临时图（只清自己目录下、超过 24h 的）
  pruneTmpDirs(['incoming', 'imagegen'], log)

  // ── 4. 适配器 + 状态 + 管线 + 节奏 + 出站 + DSH 驱动 ─────────────
  const imagegenCfg = discovered.find((d) => d.id === 'imagegen')?.cfg
  const avatarDir = String(imagegenCfg?.avatarDir || '').trim() || path.join(dataDir, 'avatars')
  const onebot = new OneBotAdapter({
    ...runtime.onebot,
    log: logFor('onebot'),
    avatarDir,
    avatarCacheHours: Number(imagegenCfg?.avatarCacheHours) > 0 ? Number(imagegenCfg.avatarCacheHours) : 24,
  })
  const state = new ChatState({ log })
  const pipeline = new Pipeline({ log })
  // dataDir 传给 pacing 是为了把私聊接话的配额（privateRings）落盘 ——
  // 内存态时 DSH 一重启「每天最多 N 次」就清零，等于每天额度乘以重启次数（2026-10-30 修）。
  const groupBehavior = gid => groupBehaviorOf(runtime.groupBehavior, gid)
  const allowedInGroup = (target, field) => groupAllows(runtime.groupBehavior, target, field)
  const groupBlocked = gid => {
    const ignored = runtime.pluginConfig?.['gate-wake']?.ignoreGroups
    const ids = Array.isArray(ignored) ? ignored : String(ignored ?? '').split(/[,，\s]+/)
    return ids.some(id => Number(id) === Number(gid))
      || state.runtimeIgnore?.has?.(String(gid)) === true || state.runtimeIgnore?.has?.(Number(gid)) === true
  }
  const pacing = createPacing({ log: logFor('pacing'), state, dataDir, groupBehavior, groupBlocked })
  const replyTrace = createReplyTrace(path.join(dataDir, 'state', 'reply-daily.json'), log)
  pacing.apply(runtime.pacing)
  const archiveCfg = { ...runtime.archive }
  const archive = createChatArchive(archiveCfg, log)
  const greetedSessions = new Set() // sessionId 集合：首轮带 [QQ会话 chatKey｜...]，后续轮只带 [本条消息ID ...]

  const kernel = {
    log, onebot, state, pipeline, pacing, tmp,
    adminQq: Number(runtime.adminQq) || 0,
    configReady,
    version: PACKAGE_VERSION,
    paths: kernelPaths,
    greetedSessions,
    commands: new Map(),
    toolDefs: new Map(),
    outboundHooks: [],
    /** 插件之间共享的能力槽（`bot.linesPool` / `bot.readWakeWords` 走这里）。 */
    shared: Object.create(null),
    plugins: [],
    pluginDefs: [],
    pluginErrors: new Map(),
    activeTurns: new Map(), // chatKey → TurnContext（**正在跑**的那一轮：turn/start → turn/end）
    turnBySession: new Map(), // sessionId → TurnContext（同上；工具执行时按 DSH 会话认线）
    pendingTurns: new Map(), // sessionId → TurnContext[]（等待 user/message 确认实际读取）
    maintSessionIds: new Set(), // 后台任务会话（runIsolatedTask 起的）：工具入口不放行任何 QQ 工具
    // 受限会话表：sessionId → { label, tools: Set<toolName> }。
    // 「只做一件事」的系统会话（空间工作区 / 看视频的地方…）都登记在这里，
    // 各有各的一套工具白名单，加新插件不用改内核。
    // （2026-10-29 合并掉原先单独的 deskSessionIds —— 两套做同一件事的机制，
    //   而且 qzone 曾经调过不存在的 core.desk 却没报错，白名单静默失效。）
    scopedSessions: new Map(),
    dataDir,
    configPath,
    archive,
    replyTrace,
    discovered,
  }
  let awake
  const freeTimeConfig = () => discovered.find(entry => entry.id === 'free-time')?.cfg || {}
  const freeTimeEnabled = chatKey => runtime.plugins?.['free-time'] !== false && freeTimeConfig().enabled !== false
    && allowedInGroup(chatKey, 'freeTime')
  kernel.shared.freeTime = createFreeTimeBudget({ file: path.join(dataDir, 'state', 'free-time-budget.json'),
    config: freeTimeConfig, active: turn => awake?.current(turn) === true })
  kernel.shared.awake = {
    start: (...args) => awake.start(...args), wait: (...args) => awake.wait(...args),
    isActive: key => awake?.isActive(key) === true,
    status: chatKey => awake.snapshot(chatKey),
    stop: (chatKey, epoch) => awake.stopActivity(chatKey, epoch),
  }
  const mediaCfg = discovered.find((entry) => entry.id === 'media-context')?.cfg || {}
  const mediaConfig = () => ({ ...mediaCfg, enabled: runtime.plugins?.['media-context'] !== false && mediaCfg.enabled !== false })
  const mediaCache = createMediaCache({ dir: path.join(dataDir, 'media-cache'), config: mediaConfig, log: logFor('media-cache') })
  kernel.shared.mediaCache = mediaCache
  const appendHistory = async (ev) => {
    if (ev.isGroup && !allowedInGroup(ev.chatKey, 'historyImages')) return
    const result = await appendHistoryImages(ev, { config: mediaConfig(), cache: mediaCache, onebot, tmp, shrink: shrinkImageForModel, log,
      messages: ev._scratch['media:historyMessages'],
      count: Number(runtime.outbound?.groupContextCount ?? runtime.groupContextCount ?? 5), readGif: kernel.shared.readIncomingGif,
      promptText })
    if (result) kernel.shared.historyImageStatus = result
  }
  const wakePlugin = discovered.find(entry => entry.id === 'gate-wake')
  const conversation = createConversationWindow({
    config: () => runtime.plugins?.['gate-wake'] === false ? { enabled: false } : wakePlugin?.cfg, log,
  })
  kernel.conversation = conversation
  kernel.tools = kernel.toolDefs // 兼容旧测试面：工具注册表

  // ── 我自己的流水账（跨会话的自我记录，2026-10-30）───────────────
  // 为什么放内核而不是某个插件：所有插件 + 内核自己都要写它，且要能热改配置（保留天数）。
  // 「谁干活谁 append」，读取方是每轮 before-turn 的那一行「我今天的经历」。
  /**
   * 当前生效的人设版本名（2026-10-30 人设版本化）。
   * 唯一真相是 workspace/.persona.json 的 name / 配置里的 activePersona ——
   * 这里只是把它读出来，并**尽量解析成最新一版**（角色 + 日期 + 序号）。
   * 目的：每轮头顶那行「我：角色·版本」让它在任何时候都知道自己是哪一版，
   * 也顺便解决「改了人设没生效」这种查起来最费劲的问题。
   */
  kernel.personaLabel = () => {
    try {
      const directed = path.join(kernelPaths.workspaceDir || runtime.dsh?.qqWorkspacePath || '', '.persona.json')
      let name = ''
      try {
        const p = JSON.parse(fs.readFileSync(directed, 'utf8'))
        name = String(p?.name || '')
      } catch { /* 没有指针文件就往下走 */ }
      if (!name) {
        const pv = runtime.pluginConfig?.['persona-voice']
        name = String(pv?.activePersona || '')
      }
      if (!name) return ''
      // 有同角色的多个日期版本时，取最新那版（控制台存的是角色名而不是带日期的版本名）
      try {
        const dir = path.resolve(String(kernelPaths.personaDir || '') || path.join(dataDir, 'personas'))
        const all = fs.readdirSync(dir).filter((n) => n.toLowerCase().endsWith('.md')).map((n) => n.slice(0, -3))
        const newest = newestVersionOf(all, name)
        if (newest) name = newest
      } catch { /* 目录读不到就按文件里的名字 */ }
      return name
    } catch {
      return ''
    }
  }
  const proactiveContext = createProactiveContext(promptText)
  const preferences = createChatPreferences(path.join(dataDir, 'state', 'chat-preferences.json'), log)
  kernel.shared.chatPreferences = preferences
  kernel.shared.recordPublicVideo = proactiveContext.recordVideo
  kernel.selfLog = createSelfLog({
    dataDir,
    log: logFor('self-log'),
    // 默认 7 天：看视频的感想原文也存在这里，留久了既占上下文又过时（2026-10-31）
    keepDays: Number(runtime.selfLog?.keepDays) || 7,
  });

  // ── QQ 工作区自举：安装/启动时自动在 DSH 侧栏建一个「QQ 聊天」工作区 ──
  // 路径 = dsh.qqWorkspacePath（默认 <dataDir>/workspace），名称 = dsh.workspaceTitle。
  // 已注册则复用（幂等）；宿主没有 workspaceRegistry 时跳过，会话仍按 cwd 建（不影响收发）。
  // 目标：QQ 会话不再散在侧栏「未分组」，而是固定归到一个专属工作区。
  async function ensureQqWorkspace({ quiet = false } = {}) {
    try {
      // 相对路径一律相对 **dataDir** 解析（配置默认值 `workspace` 就是这么用的）。
      // ⚠️ 别直接 path.resolve()：那会相对 process.cwd()，跑测试时会在仓库根目录里
      //    长出一个 workspace/ 目录（2026-11-25 清理时逮到的）。
      const dir = resolveUnderData(runtime.dsh?.qqWorkspacePath, dataDir)
      ensureDir(dir)
      const title = String(runtime.dsh?.workspaceTitle || '').trim() || 'QQ 聊天'
      const registry = (() => {
        try { return typeof ctx?.get === 'function' ? ctx.get('workspaceRegistry') : null } catch { return null }
      })()
      if (!registry || typeof registry.list !== 'function') {
        if (!quiet) log.warn('宿主未提供 workspaceRegistry：跳过 QQ 工作区创建（会话以 cwd 创建，侧栏不分组）')
        return null
      }
      const want = normForCompare(dir)
      let ws = null
      if (typeof registry.resolveByPath === 'function') {
        try { ws = await registry.resolveByPath(dir) } catch { /* 目录不存在/规范化失败：退回 list 比对 */ }
      }
      if (!ws) ws = [...registry.list()].find((w) => normForCompare(path.resolve(String(w?.path || ''))) === want) || null
      let created = false
      if (!ws) {
        if (typeof registry.create !== 'function') {
          if (!quiet) log.warn('workspaceRegistry 没有 create()：无法创建 QQ 工作区，会话将以 cwd 创建')
          return null
        }
        ws = await registry.create(dir, title)
        created = true
      }
      const info = {
        id: String(ws?.id || ''),
        path: String(ws?.path || dir),
        title: String(ws?.title || title),
        created,
      }
      kernel.qqWorkspace = info
      if (!quiet) log.info(`QQ 工作区${created ? '已创建' : '已就绪'}：「${info.title}」（${info.path}）id=${info.id}`)
      return info
    } catch (e) {
      log.warn(`QQ 工作区准备失败（${e.message}）：QQ 会话仍会以 cwd 创建，不影响收发`)
      return null
    }
  }
  kernel.ensureQqWorkspace = ensureQqWorkspace
  kernel.presetStatus = presetStatus
  await ensureQqWorkspace()

  // ── 出站：唯一实现（deliver + deliver.media） ──────────────────
  const outboundHooks = kernel.outboundHooks
  async function validateDeferredDelivery(turnCtx, target) {
    const chatKey = String(turnCtx?.chatKey || '')
    const sid = String(turnCtx?.sessionId || '')
    const to = String(target || '')
    const job = turnCtx?._mediaJob
    const video = job?.kind === 'watch'
    if (!chatKey || (video ? to !== job.target || !/^private:\d+$/.test(to) : to !== chatKey)) return { ok: false, reason: '任务投递目标已变化' }
    const bound = () => (!sid ? job?.command === true : true) && (dsh.sessions.get(chatKey) || '') === sid
    if (!bound()) return { ok: false, reason: '原 DSH 会话已重置或解绑' }
    if (turnCtx.awakeEpoch && !awake.current(turnCtx)) return { ok: false, reason: '自由时间已结束' }
    const match = /^(group|private):(\d{1,12})$/.exec(chatKey)
    const requesterQq = Number(turnCtx.senderQq) || 0
    if (!match || requesterQq <= 0) return { ok: false, reason: '原聊天或请求者身份无效' }
    const voice = discovered.find(entry => entry.id === 'voice')
    if (job) {
      const id = video ? 'video-wander' : 'imagegen'
      const plugin = discovered.find(entry => entry.id === id)
      if (!plugin || plugin.disabled || plugin.cfg?.enabled === false || runtime.plugins?.[id] === false || job.signal.aborted
        || (!video && !allowedInGroup(to, 'image'))) return { ok: false, reason: '媒体任务已关闭' }
    } else if (runtime.plugins?.voice === false || voice?.cfg?.singEnabled !== true || !allowedInGroup(to, 'sing')) {
      return { ok: false, reason: '唱歌功能已关闭' }
    }
    const isGroup = match[1] === 'group'
    const ev = createEvent({
      chatKey, isGroup, groupId: isGroup ? Number(match[2]) : null, messageId: null,
      sender: { qq: requesterQq, name: '', card: null, isMaster: requesterQq === Number(runtime.adminQq) },
      text: '', time: Date.now(), subType: isGroup ? 'normal' : String(turnCtx.subType || 'friend'),
    })
    for (const guard of pipeline.stages.get('pre-gate') || []) {
      try { await guard.fn(ev) } catch (error) {
        return { ok: false, reason: `现行消息门禁校验失败（${guard.pluginId}）` }
      }
      if (ev.stopped) return { ok: false, reason: ev.stopReason || '当前消息门禁已拦截' }
    }
    if (!bound() || job?.signal.aborted) return { ok: false, reason: '原会话或任务已失效' }
    return { ok: true }
  }
  const deliver = createDeliver({
    onebot, log, adminQq: kernel.adminQq,
    longForward: {
      threshold: runtime.outbound?.longForwardThreshold ?? 400,
      chunkSize: runtime.outbound?.longForwardChunkSize ?? 800,
      nodeName: runtime.outbound?.nodeName ?? '',
    },
    replyMaxLength: runtime.outbound?.replyMaxLength ?? 3000,
    outboundHooks,
    onBeforeSend: async rec => {
      if (rec.deferredTask) {
        const result = await validateDeferredDelivery(rec.turnCtx, rec.target)
        if (!result.ok) throw new Error(`后台任务结果未发送：${result.reason}`)
      }
      if (rec.groupCapability && !allowedInGroup(rec.target, rec.groupCapability)) throw new Error('本群已关闭这项媒体能力')
      const turn = rec.turnCtx
      if (['proactive', 'watch-report'].includes(turn?.wakeKind)
        && (pacing.pause.paused(turn.chatKey) || pacing.pause.paused(rec.target))) throw new Error('本聊天已临时安静，停止主动发送')
      if (turn?.awakeEpoch && !awake.current(turn)) throw new Error('自由时间已结束，停止这次发送')
      if (turn?._alarmConflict) throw new Error('闹钟与其他输入意外混合，已停止本轮发送')
      if (turn?.alarmId && !kernel.shared.alarms?.beginDelivery(turn.alarmId, turn.alarmVersion, rec.target)) {
        throw new Error('闹钟已取消、修改、关闭、过期或已有投递，停止本次提醒')
      }
    },
    onSendFailed: (rec, error) => {
      const turn = rec.turnCtx
      if (turn?.chatKey === rec.target && !turn._submissionFailed) replyTrace.mark(turn._traceIds, 'sendFailed', 'send_unconfirmed')
      if (turn?.alarmId) kernel.shared.alarms?.deliveryFailed(turn.alarmId, turn.alarmVersion, error)
    },
    onAfterSend: (rec) => {
      const turn = rec.turnCtx
      if (turn?.chatKey === rec.target && !turn._submissionFailed) replyTrace.mark(turn._traceIds, 'sent', 'sent')
      // 协议确认先入闹钟账本；其它留档钩子异常不能抹掉已确认的提醒。
      if (rec.turnCtx?.alarmId) kernel.shared.alarms?.delivered(rec.turnCtx.alarmId, rec.turnCtx.alarmVersion, rec.messageId)
      state.markSent(rec.target)
      pacing.noteOutbound(rec.target)
      // 主动接话的统计只认"这一轮真的发了"（普通回话不参合）
      if (rec.turnCtx?.wakeKind === 'proactive') pacing.markProactiveSent(rec.target)
      conversation.noteReply(rec)
      archive(rec.target, { dir: 'out', ts: Date.now(), messageId: rec.messageId ?? null, text: rec.text, mode: rec.mode })
      kernel.shared.personaRefresh?.onDelivered(rec)
    },
  })
  kernel.deliver = deliver
  // 媒体发送同样走 deliver.media（强制 caption 脱敏 + toWellFormedText + 留档）
  kernel.sendMedia = (target, cqBody, caption = '', opts = {}) => deliver.media(target, cqBody, caption, opts)
  deliver.onDecorate(out => {
    if (out.turnCtx?._alarmConflict) {
      out.blocked = true
      out.blockReason = '闹钟与其他输入意外混合，已停止本轮发送'
    }
  })

  // ── 内置出站钩子①：主动接话轮的硬约束（代码强制，不靠提示词）──
  //   · 不 @、不引用：主动接话不指人、不挂"我在回你"的语义
  //   · 不套长文卡片：群友随口接一句不该甩一张卡片（deliver 认 noForward 字段）
  //   · 一轮发几条：拆条数目在控制台动态修改（`pacing.reply.style.splitMaxParts`），内核不再按固定条数拦
  deliver.onDecorate((out) => {
    const turnCtx = out.turnCtx ?? kernel.activeTurns.get(out.target) ?? null
    const kind = turnCtx?.wakeKind
    if (!turnCtx || kind !== 'proactive') return
    const forceQuote = null
    if (out.ats?.length || (out.replyTo != null && out.replyTo !== forceQuote)) {
      log.info(`[主动接话] 丢掉 @/引用（${out.target}）：主动接话不指人、不挂引用`)
    }
    out.ats = []
    out.replyTo = forceQuote
    out.noForward = true
    const maxChars = Number(pacing.config?.reply?.maxChars) || 120
    if (out.text.length > maxChars) {
      log.warn(`[主动接话] 超字数 ${out.text.length}/${maxChars} 字（照发；提示里已要求精简）`)
    }
  })

  // ── 内置出站钩子②：按实际读取输入自动引用，turn/end 后失效 ──
  deliver.onDecorate((out) => {
    // 只有模型经 send_message 发的回复才自动挂引用。命令 / 答应声 / 冷却 / 生图失败
    // 这些出站没有自己的回合上下文，以前回退 activeTurns 会把引用挂到上一个人身上。
    if (!out.autoQuote) return
    const turnCtx = out.turnCtx ?? null
    // 主动接话不挂引用（上一道钩子已清掉显式值，这里也不再补）
    if (!turnCtx || turnCtx.wakeKind === 'proactive') return
    // 跨会话（主人私聊串门）：triggerMsgId 属于原会话，挂到另一个群/私聊上必然引错，直接不挂
    if (String(turnCtx.chatKey || '') !== String(out.target || '')) return
    if (out.noReply || out.replyTo != null || out.ats?.length) return
    const need = Number(runtime.outbound?.quoteAfterMsgs ?? 3)
    if (need <= 0) return
    // 读取插话后引用最新输入；普通回复遵守本条消息的插话数量门槛。
    const q = turnCtx._steered
      ? { allow: true, triggerId: turnCtx.triggerMsgId }
      : { allow: Number(turnCtx.arrivedDuringTurn) >= need, triggerId: turnCtx.triggerMsgId }
    if (q.allow && q.triggerId != null) out.replyTo = q.triggerId
  })

  // ── 受限会话 API ───────────────────────────────────────────────
  // 两个地方都要用：dsh driver（起会话时）和 bot.core（插件登记 / 查询）。
  // 2026-10-29 之前只传给了 driver，**没暴露到 bot.core** ——
  // 结果 qzone 调 core.desk.mark（另一个专用槽）能work，而 video-wander 调的
  // core.scopeOf 一直是 undefined，防递归判断静默失效（永远以为"不在观看会话里"）。
  const scopeApi = {
    /**
     * 通用受限会话：插件给「系统自己用的会话」登记一套工具白名单。
     * 登记后除白名单之外的一切工具都会被拒（连 send_message 都调不到）——
     * 这是「让它在后台干活，但别顺手往群里发东西」的硬约束。
     * @param {string} sessionId DSH 会话 id
     * @param {string} label 排错用的人类可读名（出现在报错里）
     * @param {Iterable<string>} tools 允许的工具名（带不带 mcp 前缀都认）
     */
    markScope: (sessionId, label, tools, options = {}) => {
      const id = String(sessionId || '')
      if (!id) return
      // 允许传带前缀的名字（mcp__qq__report_watched），统一剥成裸名再存
      const set = new Set([...(tools || [])].map((t) => String(t).replace(/^.*__/, '')).filter(Boolean))
      kernel.scopedSessions.set(id, { label: String(label || id), tools: set,
        ...(options.externalTools ? { external: {
          names: new Set(options.externalTools.names || []), maxCalls: options.externalTools.maxCalls,
          used: 0, calls: new Set(), inFlight: new Set(),
        }, closed: Boolean(options.closed) } : {}) })
    },
    clearScope: (sessionId) => kernel.scopedSessions.delete(String(sessionId || '')),
    scopeOf: (sessionId) => kernel.scopedSessions.get(String(sessionId || '')) || null,
  }

  // ── DSH 会话驱动（只保留 in-process） ──────────────────────────
  const dsh = createDshDriver({
    ctx,
    log: logFor('dsh'),
    sessionsFile: runtime.dsh.sessionsFile,
    workspacePath: runtime.dsh.qqWorkspacePath,
    workspaceId: kernel.qqWorkspace?.id || '',
    agentPreset: runtime.dsh.agentPreset,
    state,
    onebot,
    maintSessionIds: kernel.maintSessionIds,
    // 丢图降级、群上文抬头这些文案也从「提示词」页取（见 kernel/prompt-texts.js）
    promptText,
    ...scopeApi,
  })
  kernel.dsh = dsh

  // ── 一次性文本补全（辅助任务用：生图提示词优化等）──────────────
  // 不进 QQ 线、不建会话、不给工具面：只借宿主的 llm 服务问一句、拿一段文字。
  // 拿不到 llm 服务时 available()=false，调用方自行降级（绝不因此打断主流程）。
  kernel.textCompletion = createTextCompletion({ ctx, log: logFor('llm') })

  // ── 历史会话归位：升级 / 换数据目录后，旧 session 的 header cwd 可能是旧路径 ──
  // 旧数据目录名（dsh-qq-bot）现在是指向新目录的兼容软链时，attachSession 会按 header cwd 的
  // realpath 校验并允许挂到新工作区；不挂的话这些映射里的旧会话会一直停在侧栏「未分组」。
  async function attachMappedSessionsToQqWorkspace() {
    try {
      const info = kernel.qqWorkspace
      if (!info?.id) return
      const registry = (() => {
        try { return typeof ctx?.get === 'function' ? ctx.get('workspaceRegistry') : null } catch { return null }
      })()
      const ws = registry?.get?.(info.id)
      if (!ws || typeof ws.attachSession !== 'function') return
      let attached = 0
      for (const [chatKey, sid] of (dsh.sessions || [])) {
        try {
          const before = Array.isArray(ws.sessionIds) ? ws.sessionIds.includes(sid) : true
          await ws.attachSession(sid)
          if (!before) attached += 1
        } catch (e) {
          log.debug(`历史会话挂到 QQ 工作区失败（${chatKey} / ${sid}）：${e.message}`)
        }
      }
      if (attached > 0) log.info(`已把 ${attached} 条历史 QQ 会话挂到「${info.title}」工作区`)
    } catch (e) {
      log.debug(`历史会话归位失败：${e.message}`)
    }
  }
  await attachMappedSessionsToQqWorkspace()

  // ── 取可信 TurnContext（宿主会话 id 或已绑定的 ALS）──────────
  // target 只是模型给的投递参数，绝不能用它查活跃线、借用身份或来源权限。
  // 拿不到就返回 null，让需要当前会话的工具明确拒绝。
  const turnOfSession = (sessionId) => {
    if (!sessionId) return null
    const turn = kernel.turnBySession.get(String(sessionId))
    return turn && !turn._finished ? turn : null
  }
  const resolveCurrentTurn = () => {
    const fromStore = turnStore.getStore()
    if (fromStore && !fromStore._finished) return fromStore
    return null
  }
  /** 工具入口只认宿主给出的 session id；缺失或未知时不继承其它调用的上下文。 */
  const resolveToolTurn = (exec) => turnOfSession(exec?.agent?.session?.id)
  const qqWebLookup = createQQWebLookupPolicy({ resolveTurn: resolveToolTurn })

  // ── 内核自带的 2 个核心工具：send_message 与 recall ───────────
  kernel.toolDefs.set('send_message', {
    pluginId: 'kernel',
    description:
      '把一条文本消息发到 QQ（群或私聊）。这是给 QQ 用户回话的唯一正确方式：不要在正文里写要发的内容，直接调用本工具。'
      + 'target 用会话开头提示里的 [QQ会话 <target>] 原样传入（**只有主人的私聊**例外：可以填别的群 group:<群号> 去串门）；'
      + '引用默认不用你管（内核按回复期间群里插话数自动决定）；'
      + '只在想引用更早的另一条时才传 reply_to（传 0 = 明确不要挂）；内容会被网关强制脱敏并限长。'
      + '提示里出现 `[表情:…]` 时，给本工具加 sticker 参数就能顺手带一张表情包（比单独调 send_sticker 省一步）。',
    parameters: {
      target: { type: 'string', required: true, description: '会话目标，形如 group:123456 或 private:123456' },
      text: { type: 'string', required: true, description: '要发送的纯文本内容' },
      reply_to: { type: 'integer', description: '要引用回复的消息 ID（可选，传 0 明确不挂）' },
      sticker: { type: 'string', description: '顺手带一张表情包：心情/关键词（「无语」「夸人」）或 `#12` 点名；只有提示里出现 [表情:…] 时才传，不传 = 不发' },
    },
    async execute(args = {}) {
      const turnCtx = resolveCurrentTurn()
      if (!turnCtx?.chatKey) throw new Error('拿不到可信当前会话，不能发送消息；请从当前 QQ 消息重试。')
      // 串门（主人私聊发到别的群）：本轮消息 ID 属于原会话，跨会话拿来挂引用只会引错/无效
      const crossChat = Boolean(turnCtx?.chatKey && String(args.target) !== String(turnCtx.chatKey))
      const r = await deliver(args.target, args.text, {
        replyTo: args.reply_to ?? (turnCtx.awakeEpoch && !crossChat ? turnCtx.awakeReplyTo : undefined),
        turnCtx,
        // 只有模型显式调 send_message 的回复才由内核自动挂引用（锚已绑定当前 DSH 回合）
        autoQuote: !crossChat && !turnCtx.awakeEpoch,
        fromTool: true, // 标记"这是模型写给群里的话"：拆条等加工只认它
      })
      const out = { ok: true, target: r.target, message_id: r.messageId, mode: r.mode, redacted: r.hits }
      // 表情包：正文发完后顺手带一张（插件通过 bot.shared.stickerSend 注册；没装/没开就如实说）
      const wantSticker = String(args.sticker ?? '').trim()
      if (wantSticker) {
        const sendSticker = kernel.shared?.stickerSend
        if (typeof sendSticker !== 'function') out.sticker = { ok: false, reason: '表情包插件未启用（sticker 参数被忽略）' }
        else {
          try { out.sticker = await sendSticker({ target: r.target, query: wantSticker, turnCtx }) }
          catch (e) { out.sticker = { ok: false, reason: e.message } }
        }
      } else if (allowedInGroup(r.target, 'sticker') && turnCtx?.stickerOffer && turnCtx.stickerOffer.remind !== false && !(Number(turnCtx.stickersSent) > 0) && !(Number(turnCtx.stickerNudged) >= 2)) {
        // 本轮掷骰命中过「可以发一张」但还没发 → 在工具返回里轻推一次（模型一定会读到工具结果）
        turnCtx.stickerNudged = (Number(turnCtx.stickerNudged) || 0) + 1
        const tag = String(turnCtx.stickerOffer.tag || '').trim()
        out.stickerNote = tag
          ? `本轮本来提醒过表情包还没发：下一条 send_message 加 sticker:"${tag}" 就能带一张（不发也行）`
          : '本轮本来提醒过表情包还没发：下一条 send_message 加 sticker:"随便挑" 就能带一张（不发也行）'
      }
      return out
    },
  })

  kernel.toolDefs.set('recall', {
    pluginId: 'kernel',
    description: '撤回一条消息（只支持单条，且只能撤本账号权限内、约 2 分钟内的消息）。',
    parameters: {
      message_id: { type: 'integer', required: true, description: '要撤回的消息 ID' },
    },
    async execute(args = {}) {
      const r = await onebot.recall(args.message_id)
      if (!r?.ok) throw new Error(r?.msg || '撤回失败')
      return { ok: true, message_id: Number(args.message_id) }
    },
  })

  // ── bot 能力对象（每个插件一份，能力由 contracts.js 定义） ────
  const coreOf = () => ({
    contractVersion: CONTRACT_VERSION,
    adminQq: Number(runtime.adminQq) || 0,
    dataDir,
    configPath,
    toolPrefix: String(runtime.toolPrefix || 'mcp__qq__'),
    outbound: runtime.outbound,
    archive: runtime.archive,
    pacing: runtime.pacing,
    credentials: runtime.credentials,
    dsh: runtime.dsh,
    onebot: runtime.onebot,
    compat: runtime.compat,
    keywordTable: kernel.shared.keywordsTable || {},
    tmp,
    // 人设版本化（2026-10-30）：插件要靠它找到人设库、读「现在生效的是哪一版」、切版本
    paths: kernelPaths,
    personaLabel: () => kernel.personaLabel(),
    switchPersona: (name) => {
      const target = String(name || '').trim()
      if (!target) throw new Error('人设名不能为空')
      // 和 bin / 控制台切人设走同一套投递（软链 → 复制降级），权威指针是 workspace/.persona.json
      const r = switchPersona({
        workspaceDir: kernelPaths.workspaceDir,
        personaDir: kernelPaths.personaDir,
        name: target,
        mode: 'auto',
      })
      // 配置里如果**钉死**了 activePersona，它会盖过指针 —— 这种情况不去改配置文件（那是控制台的活），
      // 只回一条 warn，免得用户以为"切了没生效"却查不出原因。
      const pinned = String(runtime.pluginConfig?.['persona-voice']?.activePersona || '').trim()
      if (pinned && pinned !== target) {
        log.warn(`[人设版本] 配置里钉死了 activePersona=${pinned}，可能盖过指针 ${target}；` +
          '要长期生效请到控制台「人设」页切换（它会同步改配置）')
      } else if (!pinned) {
        // 没钉死时顺手把配置也记成目标（和安装时写默认人设同口径），下次重启仍然指向它
        try {
          runtime.pluginConfig['persona-voice'] = {
            ...(runtime.pluginConfig['persona-voice'] || {}),
            activePersona: target,
          }
        } catch (e) {
          log.warn('人设切换后同步内存配置失败：' + e.message)
        }
      }
      return r
    },
    // 插件能登记 / 查询「受限会话」（空间工作区、看视频的地方各自登记自己的工具集）
    ...scopeApi,
  })
  const pluginDisposers = [] // 插件注册的卸载回调（定时器/监听器等），fiber 卸载时逆序执行
  const botProto = {
    get contractVersion() { return CONTRACT_VERSION },
    /** 注册卸载回调（插件启动的定时器/订阅必须走这里，否则重载会叠实例）。 */
    onDispose(fn) {
      if (typeof fn === 'function') pluginDisposers.push(fn)
      return () => {
        const i = pluginDisposers.indexOf(fn)
        if (i >= 0) pluginDisposers.splice(i, 1)
      }
    },
    get selfId() { return onebot.selfId },
    get commands() { return kernel.commands },
    get core() { return coreOf() },
    get credentials() { return runtime.credentials },
    get onebot() {
      // 只读 + 受控动作视图：插件拿不到任何裸 sendMessage/sendForward/sendMedia，只能调受控查询与 poke/recall。
      return {
        get selfId() { return onebot.selfId },
        get selfNickname() { return onebot.selfNickname },
        groupHistory: (...a) => onebot.groupHistory(...a),
        groupList: (...a) => onebot.groupList(...a),
        friendList: (...a) => onebot.friendList(...a),
        memberInfo: (...a) => onebot.memberInfo(...a),
        msgById: (...a) => onebot.msgById(...a),
        getFile: (...a) => onebot.getFile(...a),
        getFileUrl: (...a) => onebot.getFileUrl(...a),
        getForwardMsg: (...a) => onebot.getForwardMsg(...a),
        poke: (...a) => onebot.poke(...a),
        recall: (...a) => onebot.recall(...a),
        fetchAvatar: (...a) => onebot.fetchAvatar(...a),
        // QQ 空间说说：不是聊天消息，不经过 deliver（脱敏/留档只针对聊天出站），
        // 但它仍属于受控动作 —— 由内核封装、失败降级，插件拿不到裸 send。
        sendQzoneMsg: (...a) => onebot.sendQzoneMsg(...a),
        callApi: (...a) => onebot.callApi(...a),
        health: () => onebot.health(),
      }
    },
    get dsh() { return dsh },
    /** 一次性文本补全（`complete({prompt,maxTokens,timeoutMs})` → `{ok,text,reason}`）；宿主没 llm 服务时 ok=false，别当异常 */
    get llm() { return kernel.textCompletion },
    /** 我自己的流水账（跨会话）：插件用它记「我今天干了什么」，内核用它拼每轮的一行提示。 */
    get selfLog() { return kernel.selfLog },
    flushArchive: archive.flush,
    allowedInGroup,
    /** 当前生效的人设版本名（人设版本化）：工具回执与每轮头顶那行都用它。 */
    get personaLabel() { return kernel.personaLabel() },
    /** 跨插件共享能力槽（只读视图）：插件把自己的能力挂上来供内核/控制台调用（如 longMemory）。 */
    get shared() { return kernel.shared },
    /** 回复节奏能力（合批窗口 / 主动接话调度 + 状态）：插件可读 `config`、`stats()` 做控制台/自检 */
    get pacing() { return kernel.pacing },
    get conversation() { return conversation },
    get state() { return state },
    on(stage, fn, opts = {}) {
      if (!STAGES.includes(stage)) throw new Error(`未知入站阶段: ${stage}`)
      pipeline.use(stage, fn, { order: opts.order ?? this.__order, pluginId: this.id })
    },
    onOutbound(fn) { return deliver.onDecorate(fn) },
    registerCommand(cmdName, def) { kernel.commands.set(String(cmdName).toLowerCase(), { ...def, pluginId: this.id }) },
    registerTool(toolName, def) { kernel.toolDefs.set(toolName, { ...def, pluginId: this.id }) },
    /**
     * 渲染一条注入提示词（2026-11-29）：**插件注入的文案一律走这里**，别再往代码里写字面量。
     * 文案在控制台「提示词」页改（默认值与占位符说明见 kernel/prompt-texts.js）；
     * 返回空串 = 用户把这段删了，调用方应当**不注入**（不是补默认值）。
     * @param {string} id   PROMPT_TEXT_DEFS 里的 id
     * @param {Record<string, unknown>} [vars]
     */
    prompt: (id, vars = {}) => promptText(id, vars),
    deliver: (target, text, opts = {}) => deliver(target, text, { turnCtx: resolveCurrentTurn(), ...opts }),
    sendMedia: (target, cqBody, caption = '', opts = {}) => {
      const turn = opts.turnCtx ?? resolveCurrentTurn()
      if (turn?._alarmConflict) throw new Error('闹钟与其他输入意外混合，已停止本轮媒体发送')
      if (turn?.alarmId && !kernel.shared.alarms?.valid(turn.alarmId, turn.alarmVersion, target)) throw new Error('闹钟已失效，不能继续发送媒体')
      if (turn?.alarmId && kernel.shared.alarms.settings().mention && target.startsWith('group:') && Number(turn.alarmOwnerQq) > 0) {
        cqBody = '[CQ:at,qq=' + Number(turn.alarmOwnerQq) + '] ' + cqBody
      }
      return deliver.media(target, cqBody, caption, { ...opts, turnCtx: turn })
    },
    currentTurn: () => resolveCurrentTurn(),
    /** 仅调度插件调用；版本/会话由闹钟账本核对，不接受模型任意target。 */
    wakeAlarm: alarm => runAlarmTurn(alarm),
  }

  // `bot.linesPool` / `bot.readWakeWords` / `bot.linesSource` / `bot.wakeSource` 是插件之间共享的能力，落到 kernel.shared 上
  for (const prop of ['linesPool', 'readWakeWords', 'linesSource', 'wakeSource']) {
    Object.defineProperty(botProto, prop, {
      get() { return kernel.shared[prop] },
      set(v) { kernel.shared[prop] = v },
      configurable: true,
    })
  }

  // ── 加载子插件（逐个 try/catch：一个插件坏了不许拖垮内核） ─────
  for (const entry of discovered) {
    const id = entry.id
    if (entry.disabled) {
      log.info(`插件 ${id}: 已禁用（配置 plugins.${id} = false）`)
      continue
    }
    try {
      const rawCfg = entry.cfg
      const bot = Object.create(botProto)
      bot.id = id
      bot.cfg = rawCfg
      bot.log = logFor(id)
      bot.__order = Number(entry.plugin.order) || 100
      entry.plugin.setup(bot, { credentials: runtime.credentials })
      kernel.plugins.push({ id, plugin: entry.plugin, cfg: rawCfg })
      log.info(`插件 ${id}: 已加载 (enabled=${rawCfg.enabled !== false})`)
    } catch (e) {
      entry.lastError = e
      kernel.pluginErrors.set(id, e)
      log.error(`插件 ${id} 加载失败（内核继续运行）: ${e.stack || e.message}`)
    }
  }
  // 唤醒词表：权威存储是 pluginConfig['gate-wake'].keywords（文本行格式），内核解析后共享给
  // persona-voice（唤醒词来源）与 gate-wake（匹配兜底）。
  const refreshKeywordTable = () => {
    const gw = discovered.find((d) => d.id === 'gate-wake')
    const table = parseKeywordLines(gw?.cfg?.keywords ?? '')
    kernel.shared.keywordsTable = table
    return table
  }
  refreshKeywordTable()

  const refreshPluginDefs = () => {
    const loadedIds = new Set(kernel.plugins.map((p) => p.id))
    kernel.pluginDefs = discovered.map((entry) => ({
      id: entry.id,
      title: String(entry.plugin.title || entry.id),
      order: Number(entry.plugin.order) || 100,
      configSchema: entry.plugin.configSchema || {},
      migrateConfig: entry.plugin.migrateConfig,
      cfg: entry.cfg,
      disabled: entry.disabled,
      enabled: !entry.disabled && entry.cfg?.enabled !== false,
      loaded: loadedIds.has(entry.id),
      error: entry.lastError ? String(entry.lastError.message || entry.lastError) : null,
    }))
  }
  refreshPluginDefs()

  // ── 内置管线钩子 0：入站留档（passive-tap 阶段，跑在 pre-gate 黑名单之后！） ──
  pipeline.use('passive-tap', (ev) => {
    if (Number(ev.sender?.qq) > 0 && String(ev.sender.qq) !== String(onebot.selfId)) pacing.noteGroupActivity(ev)
    archive(ev.chatKey, { dir: 'in', ts: ev.time, sender: ev.sender, messageId: ev.messageId, text: ev.text })
  }, { order: 0, pluginId: 'kernel:archive' })
  pipeline.use('passive-tap', (ev) => {
    mediaCache.enqueue(ev, (image) => readIncomingImage(image, { onebot, ev, validOnly: true }))
  }, { order: 1, pluginId: 'kernel:media-cache' })

  // ── 内置管线钩子 1：斜杠命令分发（intercept 阶段，order 5 最先跑） ──
  pipeline.use('intercept', async (ev) => {
    if (ev.stopped) return
    const t = String(ev.text || '').trim()
    if (!t.startsWith('/')) return
    const [head, ...rest] = t.slice(1).trim().split(/\s+/)
    const def = kernel.commands.get(String(head || '').toLowerCase())
    if (def) await def.handler(ev, rest)
  }, { order: 5, pluginId: 'kernel:commands' })

  // ── 内置管线钩子 1.5：before-turn 注入「我今天的经历」一行（2026-10-30）──────
  // 这是「跨会话的自我」：DSH 的会话是一条 QQ 线一个，它在家（私聊）不知道自己在群里/看视频的地方
  // 干过什么 —— 于是会出现「唉？已经看了吗？」。这里把它自己的流水账压成一行，每轮都带上。
  //
  // 只给**有唤醒**（真要进模型）的轮加，且只在一轮开头顶一次（ev._scratch 兜底防重复）。
  // 群里只给极简一句（防止它在群里莫名其妙自曝"我早上看了个视频"），私聊给完整一行。
  pipeline.use('before-turn', async (ev) => {
    if (ev.stopped || !ev.wake) return
    if (ev._scratch.selfLogInjected) return
    ev._scratch.selfLogInjected = true
    try {
      // 主动轮不把跨聊天经历当作新话题。公开视频在提交时单独提供，感想已另行发送。
      const proactive = ev.wake.kind === 'proactive'
      const all = proactive && !isMasterPrivate(ev.chatKey, kernel.adminQq) ? [] : (kernel.selfLog?.readDay?.() || [])
      const visible = proactive ? all.filter(row => row.kind !== 'watch' && row.chatKey === ev.chatKey)
        : visibleSelfRows(all, { chatKey: ev.chatKey, adminQq: kernel.adminQq })
      const tl = kernel.selfLog?.todayLine?.({ rows: visible })
        || (!proactive && all.length ? '今天有自己的活动，细节未向本会话公开' : '')
      const me0 = kernel.personaLabel?.() || ''
      // 文案在控制台「提示词 → 我自己的事」：人设标记 / 群里极简一句 / 私聊完整一行
      const who = me0 ? promptText('selfLog.personaTag', { persona: me0 }) + ' ' : ''
      if (!tl) {
        // 没有经历也要报"我现在是哪一版"：人设版本化之后，这一行是它认识自己的唯一依据
        if (who) ev.hint.push(who.trim())
        return
      }
      if (ev.isGroup) {
        ev.hint.push(who + promptText('selfLog.group', { log: tl }))
      } else {
        // `[详细需调用工具查看]`：这一行只是摘要（todayLine 只取最近 6 条、只挑 4 类 kind），
        // 不加这句它会以为这就是全部，追问细节时凭印象编。详情走 self_log 工具。
        ev.hint.push(who + promptText('selfLog.private', { log: tl }))
      }
    } catch (e) {
      log.warn(`注入今日经历失败（不影响本轮）: ${e.message}`)
    }
  }, { order: 90, pluginId: 'kernel:self-log' })

  // ── 内置管线钩子 1.6：主人私聊的「串门」口径（2026-11-25）─────────────
  // 工具入口只在**主人私聊**里放行跨会话发送（见下面 tools 注册处的 target 纠正逻辑），
  // 但 send_message 的说明写的是「target 原样用本轮会话」—— 不说清楚，它只会对着主人说话。
  // 只在主人私聊里加这一句，别处一个字不多花。
  pipeline.use('before-turn', (ev) => {
    if (ev.stopped || !ev.wake) return
    if (!isMasterPrivate(ev.chatKey, kernel.adminQq)) return
    const otherPrivate = runtime.outbound?.visitPrivateAllowed === true
      ? promptText('visit.otherPrivateOn')
      : promptText('visit.otherPrivateOff')
    const selfKey = `private:${Number(kernel.adminQq) || '<主人QQ>'}`
    ev.hint.push(promptText('visit.masterPrivate', { otherPrivate, selfKey }))
  }, { order: 95, pluginId: 'kernel:owner-visit' })

  // ── 内置管线钩子 2：before-turn 补齐群聊增量上文、引用消息与多模态识图缩放 ──────────
  pipeline.use('before-turn', async (ev) => {
    if (ev.stopped || !ev.wake) return
    // 1. 增量群上文（/history 命令已经填过 historyBlock 时不再覆盖）
    const ctxCount = Number(runtime.outbound?.groupContextCount ?? runtime.groupContextCount ?? 5)
    if (!ev._scratch.awakeDelta && ev.isGroup && !ev.historyBlock && ctxCount > 0 && typeof dsh.fetchGroupContext === 'function') {
      try {
        const batch = ev._scratch.contextBatch
        if (batch && !batch.history) {
          batch.history = dsh.fetchGroupContext(batch.snapshot, ctxCount, batch.events)
        }
        const block = await (batch?.history || dsh.fetchGroupContext(ev, ctxCount))
        if (block) ev.historyBlock = block.replace(/^\n+/, '')
      } catch (e) { log.warn(`拉取群上文失败: ${e.message}`) }
    }
    // 2. 引用消息正文与被引图反查（供 buildPromptText 的 quoteText 与识图使用）
    await appendQuotedMessage(ev, { onebot, promptText, cache: ev._scratch.contextBatch?.quotes })
    // 2.5 内联优先展开转发，同时保留条目/图片归属；短期追问只关联同群同人。
    await appendForwardContext(ev, { onebot, state, promptText })
    // 3. 普通图、被引图、转发图复用溯源下载及缩图流程，加载后报告实际状态。
    await loadIncomingImages(ev, { onebot, tmp, shrink: shrinkImageForModel, log, cache: mediaCache,
      readGif: kernel.shared.readIncomingGif, promptText })
    if (!ev._scratch.awakeDelta && !ev._scratch.contextBatch) await appendHistory(ev)
  }, { order: 50, pluginId: 'kernel:context' })

  pipeline.use('before-turn', ev => {
    if (ev.stopped || !ev.wake) return
    if (ev.wake.kind !== 'proactive' || !ev.isGroup || allowedInGroup(ev.chatKey, 'experience')) preferences.apply(ev, promptText)
    const hint = webLookupHint(ev.rawText || ev.text || '')
    if (hint) ev.hint.push(hint)
  }, { order: 25, pluginId: 'kernel:web-lookup' })

  // ── 原生工具注册：必须 inject 后再注册（受限 ctx 的坑，见文件头纪律 3） ──
  // runIsolatedTask 创建的一次性维护会话只产出文字，所有 QQ 工具在入口统一拒绝。
  ctx.inject(['tools', 'attachments'], (child) => {
    const tools = child.tools
    child.on('tools/execute', (exec, next) => qqWebLookup.execute(exec, next))
    child.on('tools/post-execute', (exec, result, next) => awake.postExecute(exec, result, next))
    // 仅显式登记补查预算的观看会话限制外部工具，普通聊天不受影响。
    tools.guard((exec) => {
      const scope = kernel.scopedSessions.get(String(exec.agent?.session?.id || ''))
      if (!scope?.external) return
      if (scope.closed) return '本次观看已结束，不能继续调用工具'
      const name = String(exec.name || '').replace(/^.*__/, '')
      if (String(exec.name || '').startsWith(prefix) && scope.tools.has(name)) return
      const budget = scope.external
      if (!budget.names.has(name)) return budget.deniedReason || '观看会话仅允许报告、跳过、查看状态及 web_search / web_fetch 补查'
      const token = exec.token || exec.callId
      if (budget.calls.has(token)) return
      if (budget.used >= budget.maxCalls) return '本视频补查次数已用完；保留不确定处，提交感想或跳过'
      budget.calls.add(token)
      budget.inFlight.add(token)
      budget.used += 1
    })
    child.on('tools/result', (exec) => {
      const scope = kernel.scopedSessions.get(String(exec.agent?.session?.id || ''))
      scope?.external?.inFlight.delete(exec.token || exec.callId)
    })
    for (const [toolName, def] of kernel.toolDefs) {
      try {
        const videoImages = def.pluginId === 'video-wander' && ['watch_now', 'watch_read', 'watch_video'].includes(toolName)
        tools.register(defineTool({
          name: `${prefix}${toolName}`,
          description: def.description,
          parameters: { ...(def.parameters ?? {}), request_id: { type: 'string',
            description: '自由时间可选：实际请求的消息ID' } },
          output: {
            // DSH JSON Schema 子集要求 object 根必须显式声明 additionalProperties: true/false
            schema: { type: 'object', additionalProperties: true },
            render: (_args, value) => videoImages ? renderVideoToolOutput(value)
              : [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }],
          },
          async execute(args, exec) {
            // 一次性维护任务不允许调用 QQ 工具；观看、空间会话另外按各自白名单限制。
            const sid = String(exec?.agent?.session?.id || '')
            const isMaint = kernel.maintSessionIds.has(sid)
            // 受限会话（见 coreOf().markScope）：白名单之外一律拒。
            // 空间工作区、看视频的地方都走这一条，各自登记自己的工具集。
            const scope = kernel.scopedSessions.get(sid)
            if (scope?.closed) throw new Error('这个受限任务已结束，不能继续调用工具')
            if (scope && !scope.tools.has(toolName)) {
              throw new Error('「' + scope.label + '」只允许调用 ' + [...scope.tools].join(' / ') + '（这里不能调用 ' + toolName + '）')
            }
            if (isMaint) {
              throw new Error(`后台任务不能调用 QQ 工具（${toolName}）`)
            }
            const turnCtx = awake?.toolTurn(resolveToolTurn(exec), args, exec) ?? resolveToolTurn(exec)
            if (toolName !== 'read_persona' && kernel.shared.personaRefresh?.required(turnCtx?.sessionId)) {
              if (!kernel.toolDefs.has('read_persona')) throw new Error('当前会话需要重读人设，但read_persona未启用；请检查人设版本插件')
              throw new Error('请先调用 read_persona 读取当前人设正文，再使用其他工具')
            }
            if (turnCtx?._alarmConflict && !['read_persona', 'list_alarms', 'cancel_alarm'].includes(toolName)) {
              throw new Error('闹钟与其他输入意外混入同一模型轮，已阻止本轮副作用；请等待下一轮用户消息')
            }
            if (turnCtx?.alarmId && !['list_alarms', 'cancel_alarm'].includes(toolName)
              && !kernel.shared.alarms?.valid(turnCtx.alarmId, turnCtx.alarmVersion, turnCtx.chatKey)) {
              throw new Error('闹钟已取消、修改、关闭、过期或已提醒，停止本次闹钟轮操作')
            }
            // 会话认出来了就以"本轮会话"为准：模型把 target 写错（或从旧上文抄来）时别发错群。
            // **唯一例外：主人的私聊**（2026-11-25「串门」）：那里可以指定别的会话当目标。
            //   · 发到别的**群**：默认就允许（群消息公开、有留档）；
            //   · 发到别的**私聊**：默认关，要控制台打开 `outbound.visitPrivateAllowed`
            //     —— 机器人私信陌生人比发错群更难收回。
            let callArgs = args
            const wanted = args && typeof args === 'object' && typeof args.target === 'string' ? args.target : ''
            if (turnCtx?.chatKey && wanted && wanted !== turnCtx.chatKey) {
              const ownMaster = turnCtx.wakeKind !== 'alarm' && isMasterPrivate(turnCtx.chatKey, kernel.adminQq)
              const visitGroup = /^group:\d{1,12}$/.test(wanted)
              const visitPrivate = /^private:\d{1,12}$/.test(wanted) && runtime.outbound?.visitPrivateAllowed === true
              if (ownMaster && (visitGroup || visitPrivate)) {
                log.info(`[工具] 串门：${turnCtx.chatKey} → ${wanted}（主人私聊特权，${toolName}）`)
              } else {
                const why = ownMaster && /^private:\d{1,12}$/.test(wanted)
                  ? '（串门到别的私聊没开：控制台「群聊」页 →「串门也允许发到别的私聊」）'
                  : ''
                log.warn(`[工具] ${toolName} 的 target=${wanted} 与本次会话 ${turnCtx.chatKey} 不一致 → 按会话纠正${why}`)
                callArgs = { ...args, target: turnCtx.chatKey }
              }
            }
            const execute = () => turnStore.run(turnCtx, () => def.execute(callArgs, exec))
            const value = toolName === 'wait_for_events' ? await execute() : await replyTrace.runTool(turnCtx?._traceIds,
              () => turnCtx?.awakeEpoch ? awake.trackTool(turnCtx, toolName, execute) : execute())
            return videoImages ? admitVideoToolImages(value, child.get('attachments'), log) : value
          },
        }))
      } catch (e) {
        log.error(`注册工具 ${toolName} 失败: ${e.message}`)
      }
    }
    log.info(`已注册 ${kernel.toolDefs.size} 个原生工具（前缀 ${prefix}）`)
  })
  ctx.inject(['agentPresets'], (child) => {
    const presets = child.get('agentPresets')
    child.on('system-prompt/assemble', async (_assembly, context, next) => {
      const assembly = await next()
      const agent = context?.agent
      if (!agent?.ctx || presets?.composedPreset?.(agent.ctx) !== 'qq-chat') return assembly
      // 借用本轮已解析的集合；宿主负责 resolve/dispose，waterfall 此时尚无 assembly.tools。
      const tools = [...(context.toolSet?.view(context.scope ?? agent)?.values() ?? [])]
      const sessionId = String(agent.session?.id || '')
      return compactQQSystemPrompt(assembly, {
        toolPrefix: prefix, tools,
        taskScope: kernel.scopedSessions.get(sessionId),
        maintenance: kernel.maintSessionIds.has(sessionId),
        personaRevisionEnabled: kernel.plugins.find(plugin => plugin.id === 'persona-version')?.cfg.enabled !== false,
        awakeActive: awake?.isActive(sessionId) === true,
      })
    }, { prepend: true })
  })

  // ── 轮次上下文：绑定到 DSH 的 turn/start → turn/end ─────────
  // ⚠️ `sessionController.prompt()` 只是 **admission**（内部选择 followup 或 steer），模型真正
  //    开始跑是之后的事。所以：
  //    · prompt 提交后先放 pendingTurns（等 turn/start 或 user/message 实际读取）；
  //    · user/message 实际读取后挂到 turnBySession / activeTurns（工具执行时按它认轮）；
  //    · turn/end 才清上下文 + 消费引用锚（旧桥接 consumeTrigger 的语义）。
  //    以前在 runTurn.finally（admission 时）就 pop 锚/清映射，回复发出时只能猜"最后一轮"，
  //    这正是引用引错人的根因。
  const ACTIVE_TURN_TTL_MS = 5 * 60000
  const activeTurnTimers = new Map()
  // 会话 id → TurnContext：工具 execute 拿到的 exec.agent.session.id 就是它。
  const turnSessionTimers = new Map()
  const holdTurnSession = (sessionId, turnCtx) => {
    if (!sessionId) return
    const key = String(sessionId)
    kernel.turnBySession.set(key, turnCtx)
    const old = turnSessionTimers.get(key)
    if (old) clearTimeout(old)
    if (awake?.isActive(key)) { turnSessionTimers.delete(key); return }
    const timer = setTimeout(() => {
      if (kernel.turnBySession.get(key) === turnCtx) kernel.turnBySession.delete(key)
      turnSessionTimers.delete(key)
    }, ACTIVE_TURN_TTL_MS)
    timer.unref?.()
    turnSessionTimers.set(key, timer)
  }
  const holdActiveTurn = (chatKey, turnCtx) => {
    if (turnCtx.alarmId && dsh.sessions.get(chatKey) !== turnCtx.sessionId) return
    kernel.activeTurns.set(chatKey, turnCtx)
    const old = activeTurnTimers.get(chatKey)
    if (old) clearTimeout(old)
    if (awake?.isActive(chatKey)) { activeTurnTimers.delete(chatKey); return }
    const timer = setTimeout(() => {
      if (kernel.activeTurns.get(chatKey) === turnCtx) kernel.activeTurns.delete(chatKey)
      activeTurnTimers.delete(chatKey)
    }, ACTIVE_TURN_TTL_MS)
    timer.unref?.()
    activeTurnTimers.set(chatKey, timer)
  }

  // ── DSH 回合与引用锚的绑定 ──────────────────────────────────
  const boundTurnHooks = new Set()
  const runningSessions = new Set()
  const pushPendingTurn = (sessionId, turnCtx) => {
    const key = String(sessionId || '')
    if (!key) return
    const q = kernel.pendingTurns.get(key) || []
    q.push(turnCtx)
    kernel.pendingTurns.set(key, q)
  }
  const removePendingTurn = (sessionId, turnCtx) => {
    const key = String(sessionId || '')
    const q = kernel.pendingTurns.get(key)
    if (!q) return
    const i = q.indexOf(turnCtx)
    if (i >= 0) q.splice(i, 1)
    if (!q.length) kernel.pendingTurns.delete(key)
  }
  /**
   * 这条线上有没有"已提交、还没开始"的回合。
   *
   * ⚠️ 必须带超时（2026-10-30 线上教训）：
   *   prompt 提交成功 ≠ turn/start 会来。模型那轮要是被取消/超时，turn/start 永远不到，
   *   这个 turnCtx 就**永久**留在 pendingTurns 里 —— 而 hasPendingTurn 是「主动接话」的
   *   busy 判据，一旦卡住，那条线**再也不会主动开口**（线上表现：私聊 15:17 说过一次，
   *   之后三个多小时一声不响，群里照常接话）。
   *   activeTurns 早就有 5 分钟 TTL，pendingTurns 之前没有，这是漏的一边。
   */
  const hasPendingTurn = (chatKey) => {
    const now = Date.now()
    let found = false
    for (const [sid, q] of kernel.pendingTurns) {
      const alive = []
      for (const t of q) {
        const born = Number(t?.startedAt || 0)
        if (born && now - born > ACTIVE_TURN_TTL_MS && !awake?.current(t)) {
          t._finished = true
          replyTrace.mark(t._traceIds, 'pendingExpired', 'consumption_unknown')
          if (t._hasAnchor) state.consumeTurnAnchor(t.chatKey, t.triggerMsgId)
          continue
        }
        alive.push(t)
      }
      if (alive.length !== q.length) {
        if (alive.length) kernel.pendingTurns.set(sid, alive)
        else kernel.pendingTurns.delete(sid)
        log.warn(`[回合] 清理 ${q.length - alive.length} 个超时未开始的 pending 回合（${sid}）`
          + '—— 不清理的话这条线会永远被判 busy，主动接话再也不触发')
      }
      for (const t of alive) if (String(t.chatKey) === String(chatKey)) found = true
    }
    return found
  }
  function bindTurnHooks(sessionId) {
    const key = String(sessionId || '')
    if (!key || boundTurnHooks.has(key)) return
    boundTurnHooks.add(key)
    dsh.onTurnStart(key, () => startPendingTurn(key))
    dsh.onTurnEnd(key, () => finishRunningTurn(key))
    dsh.onInput(key, (requestId) => consumeInput(key, requestId))
  }
  function startPendingTurn(sessionId) {
    const key = String(sessionId || '')
    // The first claimed batch can contain steers before a queued input.
    // Bind attribution only when the durable user/message event names its request.
    runningSessions.add(key)
  }

  function finishRunningTurn(sessionId) {
    const key = String(sessionId || '')
    runningSessions.delete(key)
    const turnCtx = kernel.turnBySession.get(key) || null
    if (turnCtx) {
      if (kernel.turnBySession.get(key) === turnCtx) kernel.turnBySession.delete(key)
      if (kernel.activeTurns.get(turnCtx.chatKey) === turnCtx) kernel.activeTurns.delete(turnCtx.chatKey)
      // 一轮真正结束才消费锚：一轮发多条也只消费一次
      for (const input of turnCtx._inputs || [turnCtx]) {
        input._finished = true
        replyTrace.mark(input._traceIds, 'ended', 'ended_without_confirmed_send')
        if (input._hasAnchor) state.consumeTurnAnchor(input.chatKey, input.triggerMsgId)
      }
      turnCtx._finished = true
      log.debug(`turn/end 清理 ${key} → ${turnCtx.chatKey}#${turnCtx.triggerMsgId ?? '-'}`)
    }
    const st = turnSessionTimers.get(key)
    if (st) { clearTimeout(st); turnSessionTimers.delete(key) }
    if (turnCtx) {
      const at = activeTurnTimers.get(turnCtx.chatKey)
      if (at) { clearTimeout(at); activeTurnTimers.delete(turnCtx.chatKey) }
    }
  }
  // Attribution snapshots differ per input; effects belong to the whole DSH turn.
  // Accessors also retain late updates from an async tool using an earlier snapshot.
  function bindTurnEffects(turn, previous) {
    const effects = previous?._effects || {
      stickersSent: turn.stickersSent || 0,
      imagegenUsed: turn.imagegenUsed || 0,
      stickerNudged: turn.stickerNudged || 0,
      voiceSpoke: turn.voiceSpoke || 0,
      voiceSang: turn.voiceSang || 0,
    }
    turn._effects = effects
    for (const key of Object.keys(effects)) Object.defineProperty(turn, key, {
      enumerable: true, configurable: true,
      get: () => effects[key], set: (value) => { effects[key] = value },
    })
  }
  function consumeInput(sessionId, requestId) {
    if (!requestId) return
    const input = kernel.pendingTurns.get(sessionId)?.find((t) => t.requestId === requestId)
    if (!input) return
    removePendingTurn(sessionId, input)
    input._turnStarted = true
    replyTrace.mark(input._traceIds, 'consumed', 'consumed')
    awake?.onConsumed(input)
    const previous = kernel.turnBySession.get(sessionId)
    if (!previous) {
      bindTurnEffects(input)
      holdTurnSession(sessionId, input)
      holdActiveTurn(input.chatKey, input)
      return
    }
    const inputs = input.awakeEpoch
      ? [...(previous?._inputs || [previous]).filter(item => item._hasAnchor), input]
      : [...(previous?._inputs || (previous ? [previous] : [])), input]
    // 正式准入把闹钟与其它输入分轮；若宿主/人工控制台仍强行合并，宁可停止副作用，
    // 也不能丢掉alarmId后把已取消提醒冒充普通回复发出去。
    const alarmInputs = inputs.filter(t => t.alarmId)
    const alarmConflict = alarmInputs.length > 0 && inputs.some(t =>
      !t.alarmId || t.alarmId !== alarmInputs[0].alarmId || t.alarmVersion !== alarmInputs[0].alarmVersion)
    if (alarmConflict || previous._alarmConflict) {
      previous._alarmConflict = true
      for (const t of inputs) t._alarmConflict = true
    }
    // A consumed steer is part of the current turn, not another pending turn.
    // Use a fresh snapshot so an already executing send keeps its original attribution.
    const combined = { ...input, _inputs: inputs, _steered: true,
      _alarmConflict: previous._alarmConflict || alarmConflict,
      // Renew only the newest consumed input, not everybody in this turn.
      participants: input.participants,
      _triggeredBy: inputs.every((t) => t._triggeredBy === 'master') ? 'master' : 'other',
    }
    bindTurnEffects(combined, previous)
    if (combined._alarmConflict) log.error('[闹钟] 宿主混合消费了独立提醒与其它输入，已拦截本轮副作用')
    if (inputs.some((t) => ['at', 'quote', 'keyword', 'private'].includes(t.wakeKind))) {
      combined.wakeKind = inputs.findLast((t) => t.wakeKind !== 'followup')?.wakeKind || input.wakeKind
    }
    holdTurnSession(sessionId, combined)
    holdActiveTurn(combined.chatKey, combined)
    log.debug(`插话已读取 ${combined.chatKey}#${input.triggerMsgId}`)
  }

  // ── 入站：一条消息走完全部阶段，末端交给 agent ───────────────
  const sourceSnapshots = events => events.map(event => ({ messageId: event.messageId, sender: { ...event.sender },
    text: event.text, rawText: event.rawText, wake: event._scratch?.awakeNormalWake ?? event.wake,
    _scratch: { awakeNormalWake: event._scratch?.awakeNormalWake,
      turnExtras: { fileReadGrants: [...(event._scratch?.turnExtras?.fileReadGrants || [])],
        awakeRecallShown: event._scratch?.turnExtras?.awakeRecallShown,
        awakeRecallReinforced: event._scratch?.turnExtras?.awakeRecallReinforced } } }))
  const runTurn = async (ev) => {
    if (!ev.wake) return
    for (const item of ev._scratch.batchEvents || [ev]) kernel.shared.appendTimeHint?.(item)
    // 第二道防线：chatKey 必须是 group:<数字> / private:<数字>。异常事件（如无身份的 notice）
    // 曾造出 `private:undefined` 会话；到这里一律丢弃并留一行错误日志，绝不建会话。
    if (!/^(group|private):\d{1,12}$/.test(String(ev.chatKey || ''))) {
      const notice = ev._scratch?.notice
      log.error(`丢弃非法 chatKey 的入站：chatKey=${JSON.stringify(ev.chatKey)}`
        + `${notice ? ` notice=${notice.type}/${notice.subType}` : ''}（不建会话、不进模型）`)
      return
    }
    // 合批材料准备完成后已创建 ev.turnCtx；工具入口才绑定 turnStore。
    const turnCtx = ev.turnCtx
    turnCtx._traceIds = (ev._scratch.batchEvents || [ev]).map(item => item._scratch.traceId).filter(Boolean)
    turnCtx.senderQq = Number(ev.sender?.qq) || 0
    turnCtx._awakeSourceEvents = ev._scratch.awakeSourceEvents || sourceSnapshots(ev._scratch.batchEvents || [ev])
    turnCtx.quoteAfterMsgs = Number(runtime.outbound?.quoteAfterMsgs ?? 3)
    // 引用锚：入站事件自带 message_id，记下来；活到这一轮的 DSH turn/end
    turnCtx._hasAnchor = !['proactive', 'welcome', 'alarm'].includes(ev.wake.kind)
    turnCtx.isGroup = ev.isGroup
    turnCtx.groupId = ev.isGroup ? Number(ev.groupId) || null : null
    turnCtx.subType = String(ev.subType || '')
    // 本轮参与者（谁说的话进了这一轮）。顺序有意义：**被它回复/被引用的那个人排最前**。
    // 2026-11-25：原来只按合批顺序去重，于是"合批里混进别人"时，conversation-window 可能先给别人开窗。
    // 字段来源与 gate-wake 的 quotedSenderOf 保持一致（同一个事实别读两遍、更别自己发明字段）。
    {
      const batch = ev._scratch.batchEvents || [ev]
      const all = [...new Set(batch.map((e) => String(e.sender?.qq || '')).filter(Boolean))]
      const quoted = ev.quotedSenderQq ?? ev.quotedSenderId ?? ev._scratch?.quote?.senderId
      const focus = quoted != null && String(quoted) ? String(quoted) : String(ev.sender?.qq || '')
      turnCtx.participants = focus && all.includes(focus)
        ? [focus, ...all.filter((q) => q !== focus)]
        : all
    }
    // 2026-10-30：给"这一轮是谁起的"一个**机器可读**的标记，别让工具去猜。
    //   _wakeKind：主动接话合成轮的标记；
    //   _triggeredBy：'master' = 主人发的消息触发的；'other' = 群友/系统触发的。
    // 踩过的坑：只认 _wakeKind 时，主人正常说话触发的轮它是空的，
    // 工具就把"主人叫它看"当成"它自己起念"，吃了自己的冷却。
    turnCtx._triggeredBy = ev.sender?.isMaster === true ? 'master' : 'other'
    turnCtx._turnStarted = false
    if (turnCtx._hasAnchor) state.markTurnAnchor(ev.chatKey, ev.messageId)

    let sessionId = ''
    try {
      sessionId = ev._scratch.sessionOverride || await dsh.ensureSession(ev.chatKey, ev.sender?.name || '')
      const items = ev._scratch.batchEvents || [ev]
      const submit = async (sid) => {
        if (ev.wake.kind === 'proactive' && (pacing.pause.paused(ev.chatKey)
          || (!ev.isGroup && ev._scratch.ownerPrivate !== isMasterPrivate(ev.chatKey, kernel.adminQq))
          || (ev.isGroup && !pacing.groupProactiveAllowed(ev.groupId, ev.wake.reason)))) {
          replyTrace.mark(turnCtx._traceIds, 'suppressed', 'proactive_suppressed')
          return false
        }
        turnCtx.sessionId = sid
        kernel.shared.personaRefresh?.prepareSession(sid, ev)
        bindTurnHooks(sid)
        turnCtx.requestId = ev._scratch.replayRequestId || crypto.randomUUID()
        // 到点提醒排队，不向正在处理用户输入的模型强行插话。
        const alarmBoundary = kernel.turnBySession.get(String(sid))?.alarmId
          || kernel.turnBySession.get(String(sid))?._alarmConflict
          || kernel.pendingTurns.get(String(sid))?.some(t => t.alarmId)
        turnCtx.deliveryMode = runningSessions.has(String(sid)) && !alarmBoundary
          && awake?.snapshot(sid)?.active !== false
          && !['proactive', 'alarm'].includes(ev.wake.kind) ? 'steer' : 'queue'
        if (turnCtx.alarmId && !kernel.shared.alarms?.valid(turnCtx.alarmId, turnCtx.alarmVersion, ev.chatKey)) {
          throw Object.assign(new Error('闹钟已取消或修改，未提交本次唤醒'), { code: 'alarm_cancelled' })
        }
        const finishOffer = ev.isGroup && preferences.video(ev.chatKey) !== 'off' && allowedInGroup(ev.chatKey, 'experience') ? proactiveContext.offer(ev) : null
        try {
          turnCtx.promptText = buildBatchPrompt(items, { greeted: greetedSessions.has(sid), promptText })
          pushPendingTurn(sid, turnCtx)
          await dsh.prompt(sid, turnCtx.promptText, ev.imageParts, { requestId: turnCtx.requestId, mode: turnCtx.deliveryMode })
        } catch (error) {
          finishOffer?.(false)
          throw error
        }
        finishOffer?.(true)
        replyTrace.mark(turnCtx._traceIds, 'admitted', turnCtx._turnStarted ? undefined : 'awaiting_consumption')
      }
      try {
        if (await submit(sessionId) === false) return
      } catch (e) {
        // 会话被彻底清理（删了会话目录）→ 映射已失效：删映射、建新会话、重试一次
        if (ev._scratch.sessionOverride || !isSessionGone(e) || typeof dsh.forgetSession !== 'function') throw e
        log.warn(`会话 ${sessionId} 已不存在（可能被彻底清理），删映射重建后重试 (${ev.chatKey})`)
        removePendingTurn(sessionId, turnCtx)
        dsh.forgetSession(ev.chatKey)
        sessionId = await dsh.ensureSession(ev.chatKey, ev.sender?.name || '')
        if (await submit(sessionId) === false) return
      }
      ev._scratch.commitGroupContext?.()
      greetedSessions.add(sessionId)
      dsh.syncSessionTitles?.().catch(() => {})
      log.debug(`turn 已提交 ${ev.chatKey} → ${sessionId}`)
    } catch (e) {
      // prompt 没提交成功：这一轮不会发生，清掉 pending + 锚（还没到 turn/start）
      turnCtx._submissionFailed = true
      replyTrace.mark(turnCtx._traceIds, 'submissionFailed', 'submission_failed')
      if (!turnCtx._turnStarted) {
        removePendingTurn(sessionId, turnCtx)
        if (turnCtx._hasAnchor) state.consumeTurnAnchor(ev.chatKey, ev.messageId)
      }
      log.error(`提交 agent 失败 (${ev.chatKey}): ${e.message}`)
      if (ev._scratch.awakeReplay) throw e
      // 兜底也必须走 deliver（强制脱敏 + 留档）—— 根治旧实现错误裸发漏脱敏的 bug！
      // 主动接话轮是"自己找话"，出错时**静默**（群里没人在等它，别突然冒一句「出错了」）。
      if (ev._scratch?.silentFailure) log.warn(`[主动接话] 本轮失败（已静默）: ${e.message}`)
      else await deliver(ev.chatKey, `⚠️ 出错了: ${e.message}`, { turnCtx }).catch(() => {})
    }
    // ⚠️ 不能在 finally 里 pop 锚/清上下文：prompt admission 时模型还没跑，
    //    真正的清理在 turn/end 回调（finishRunningTurn）。
  }

  // Prepare after collection. Each message keeps its own reference, media and identity.
  const submitBatch = (events) => state.serialize(events[0].chatKey, async () => {
    if (awake?.isActive(events[0].chatKey)) {
      for (const event of events) if (!event.stopped) {
        replyTrace.mark([event._scratch.traceId], 'awakeBuffered', 'awake_buffered')
        awake.capture(event)
      }
      return
    }
    replyTrace.mark(events.map(event => event._scratch.traceId), 'preparing', 'preparing')
    const current = item => item.wake.kind !== 'followup' || conversation.current(item)
    const candidates = events.filter(current)
    const skip = item => replyTrace.mark([item._scratch.traceId], 'skipped', 'skipped')
    const prepared = []
    const contextBatch = candidates.length > 1
      ? { events: candidates, quotes: new Map(), recallShown: new Map(), snapshot: { ...candidates[0], _scratch: {} } } : null
    for (const item of candidates) {
      if (!current(item)) continue
      if (contextBatch) item._scratch.contextBatch = contextBatch
      try { await pipeline.prepare(item) } finally { delete item._scratch.contextBatch }
      if (!item.stopped && current(item)) prepared.push(item)
    }
    for (const item of events) if (!prepared.includes(item)) skip(item)
    if (!prepared.length) return
    // Reset/reload may occur while preparing a later item.
    if (prepared.some(item => !current(item))) { prepared.forEach(skip); return }
    const base = prepared.at(-1)
    const images = collectBatchImages(prepared)
    if (contextBatch) {
      const scratch = contextBatch.snapshot._scratch
      const stillIncluded = prepared.length === candidates.length
      if (stillIncluded) base._scratch.commitGroupContext = scratch.commitGroupContext
      const media = { ...base, imageParts: [...images], imagePaths: [], hint: [], _scratch: {
        'media:historyMessages': scratch['media:historyMessages'],
        'media:excludedMessages': new Set(candidates.map(item => String(item.messageId))),
        'media:currentHashes': new Set(prepared.flatMap(item => [...(item._scratch['media:currentHashes'] || [])])),
      } }
      await appendHistory(media)
      if (prepared.some(item => !current(item))) { prepared.forEach(skip); return }
      base.hint.push(...media.hint)
      base.imagePaths.push(...media.imagePaths)
      images.push(...media.imageParts.slice(images.length))
    }
    base._scratch.batchEvents = prepared
    base._scratch.awakeSourceEvents = sourceSnapshots(prepared)
    base.imageParts = images
    // ⚠️ 顺序：先按合批结果归一 sender.isMaster，再建 turnCtx —— createTurnContext 会把它
    //    写进 turnCtx.isMaster（2026-12-01，供 imagegen 判定主人免冷却）。反过来就会拿到
    //    "唤醒者一个人是主人"的错误身份，混合批次会被误当成主人轮。
    base.sender = { ...base.sender, isMaster: prepared.every((e) => e.sender?.isMaster === true) }
    // 只合并各条已由文件插件校验的显式授权，不让合批中的普通接续替别人借权。
    const fileReadGrants = prepared.flatMap(e => e._scratch?.turnExtras?.fileReadGrants || [])
    if (fileReadGrants.length) {
      const extras = base._scratch.turnExtras || (base._scratch.turnExtras = {})
      extras.fileReadGrants = fileReadGrants
    }
    base.turnCtx = createTurnContext(base)
    replyTrace.mark(prepared.map(item => item._scratch.traceId), 'prepared', 'prepared')
    await runTurn(base)
  })

  awake = createAwakeRuntime({ ctx, kernel, state, pipeline, config: freeTimeConfig, enabled: freeTimeEnabled, log,
    retain: sid => {
      const turn = kernel.turnBySession.get(sid)
      if (turn) { holdTurnSession(sid, turn); holdActiveTurn(turn.chatKey, turn) }
    },
    releasePending: (sid, id) => {
      const input = kernel.pendingTurns.get(sid)?.find(item => item.requestId === id)
      if (input) { input._finished = true; removePendingTurn(sid, input) }
    },
    admit: async (events, meta, text) => {
      const base = events.at(-1)
      const input = createTurnContext(base)
      const traceIds = events.map(event => event._scratch?.traceId)
        .filter(traceId => Number.isSafeInteger(traceId) && traceId > 0)
      Object.assign(input, { sessionId: meta.sessionId, requestId: meta.requestId, promptText: text,
        awakeEpoch: meta.epoch, awakeBatchId: meta.batchId, wakeKind: 'free-time', isMaster: false,
        senderQq: 0, participants: [], _hasAnchor: false, _triggeredBy: 'self', _turnStarted: false,
        _traceIds: traceIds })
      input._awakeSourceEvents = sourceSnapshots(events)
      pushPendingTurn(meta.sessionId, input)
      try {
        await dsh.prompt(meta.sessionId, text, events.flatMap(event => event.imageParts || []),
          { requestId: meta.requestId, mode: 'steer' })
        replyTrace.mark(traceIds, 'admitted', input._turnStarted ? undefined : 'awaiting_consumption')
      } catch (error) { removePendingTurn(meta.sessionId, input); throw error }
    },
    replay: async (events, meta) => {
      for (const event of events) {
        event._scratch.awakeReplay = true
        event._scratch.replayRequestId = meta.requestId + ':' + event.messageId
        // Recheck admission without repeating passive collection or commands already handled.
        for (const guard of pipeline.stages.get('pre-gate') || []) await guard.fn(event)
        if (!event.stopped) await submitBatch([event])
      }
      return { ok: true }
    },
  })
  kernel.awake = awake
  pipeline.use('wake', event => {
    if (!event.stopped && !event._scratch?.notice && awake.isActive(event.chatKey) && !event.wake) {
      event._scratch.awakeNormalWake = null
      event.wake = { kind: 'awake' }
    }
  }, { order: 10000, pluginId: 'kernel:awake' })
  const originalCancel = dsh.cancel
  dsh.cancel = async (sid, reason) => {
    const cleanup = awake.cancel(sid, reason)
    const [, cancelled] = await Promise.all([cleanup, originalCancel(sid)])
    return cancelled
  }
  const originalArchive = dsh.archive
  dsh.archive = async (sid, opts) => {
    if (!opts?.stopActivity) return originalArchive(sid, opts)
    const cleanup = awake.cancel(sid, 'reset')
    const [, archived] = await Promise.all([cleanup, originalArchive(sid, opts)])
    return archived
  }
  ctx.on('agent/turn-stopping', payload => awake.stopping(payload))
  ctx.on('agent/assistant-stream', payload => awake.stream(payload))
  ctx.on('session/event', (session, event) => awake.sessionEvent(session, event))
  ctx.on('agent/pre-step', async (payload, next) => {
    const sid = String(payload.agent?.session?.id || '')
    if (awake.isActive(sid) && !freeTimeEnabled(awake.snapshot(sid).chatKey)) await dsh.cancel(sid, 'disabled')
    return next()
  })

  const detachedAlarms = new Map()
  async function runDetachedAlarm(ev, alarm) {
    const created = await ctx.sessionController.create({ cwd: kernelPaths.workspaceDir,
      agentPreset: runtime.dsh.agentPreset || 'qq-chat' })
    const sid = String(created.sessionId)
    kernel.scopedSessions.set(sid, { label: '自由时间到期提醒',
      tools: new Set(['read_persona', 'send_message', 'speak']),
      external: { names: new Set(), calls: new Set(), inFlight: new Set(), used: 0, maxCalls: 0,
        deniedReason: '提醒会话只允许读取人设及向原会话发送提醒' } })
    ev._scratch.sessionOverride = sid
    let timer
    const off = dsh.onTurnEnd(sid, () => {
      clearTimeout(timer); off(); detachedAlarms.delete(sid)
      const scope = kernel.scopedSessions.get(sid)
      if (scope) scope.closed = true
      const parent = dsh.sessions.get(alarm.chatKey)
      if (parent && awake.isActive(parent)) {
        const note = createEvent({ chatKey: alarm.chatKey, isGroup: ev.isGroup, groupId: ev.groupId,
          sender: { qq: 0, name: '内部闹钟状态', isMaster: false },
          text: '内部状态：闹钟 ' + alarm.id + ' 的独立提醒处理已结束；实际是否发出以闹钟账本为准。' })
        note._scratch.awakeNormalWake = null
        awake.capture(note)
      }
      void dsh.archive(sid).catch(error => log.warn('提醒任务归档失败：' + error.message))
    })
    timer = setTimeout(() => { void dsh.cancel(sid).finally(() => { off(); detachedAlarms.delete(sid)
      const scope = kernel.scopedSessions.get(sid); if (scope) scope.closed = true
      void dsh.archive(sid, { stopActivity: true }).catch(() => {})
    }) }, Math.max(30000, Number(kernel.shared.alarms?.settings().waitMs) || 180000))
    timer.unref?.()
    detachedAlarms.set(sid, { timer, off })
    await runTurn(ev)
  }

  // ── 闹钟：内部事件而非伪造人类入站，不运行旁路采集或命令解析。 ──
  const runAlarmTurn = async (alarm) => state.serialize(alarm.chatKey, async () => {
    const valid = () => kernel.shared.alarms?.valid(alarm.id, alarm.version, alarm.chatKey)
    if (!valid()) return { ok: false, blocked: true, reason: '闹钟已取消、修改或暂停' }
    const sid = dsh.sessions.get(alarm.chatKey)
    const detached = sid && awake.isActive(sid)
    if (!detached && sid && (runningSessions.has(String(sid)) || hasPendingTurn(alarm.chatKey))) {
      return { ok: false, deferred: true, reason: '当前会话正在处理或等待用户消息，稍后再唤醒' }
    }
    const group = alarm.chatKey.startsWith('group:')
    const ev = createEvent({ chatKey: alarm.chatKey, isGroup: group,
      groupId: group ? Number(alarm.chatKey.slice(6)) : null, messageId: null,
      sender: { qq: group ? Number(alarm.ownerQq) : Number(alarm.chatKey.slice(8)), name: '', card: null, isMaster: false },
      text: '', time: Date.now(), subType: group ? 'normal' : 'friend' })
    ev.wake = { kind: 'alarm', reason: '持久闹钟到点' }
    ev._scratch.silentFailure = true
    ev._scratch.turnExtras = { alarmId: alarm.id, alarmVersion: alarm.version,
      alarmOwnerQq: alarm.ownerQq, alarmDepth: Number(alarm.depth || 0) + 1 }
    for (const guard of pipeline.stages.get('pre-gate') || []) {
      try { await guard.fn(ev) } catch (e) { log.warn('[闹钟] 门禁失败：' + e.message); return { ok: false, blocked: true, reason: '门禁校验失败' } }
      if (ev.stopped) return { ok: false, blocked: true, reason: ev.stopReason || '当前门禁拦截' }
    }
    ev.sender.isMaster = false
    const hint = promptText('alarm.wake', { id: alarm.id, due: new Date(alarm.dueAt).toISOString(),
      now: new Date().toISOString(), note: JSON.stringify(alarm.note), owner: alarm.ownerQq })
    if (!hint) return { ok: false, blocked: true, reason: '闹钟唤醒提示词为空' }
    ev.hint.push(hint)
    await pipeline.prepare(ev)
    if (ev.stopped || !valid()) return { ok: false, blocked: true, reason: '准备期间闹钟已失效或门禁拦截' }
    ev.turnCtx = createTurnContext(ev)
    if (detached) await runDetachedAlarm(ev, alarm)
    else await runTurn(ev)
    return { ok: !ev.turnCtx._submissionFailed, requestId: ev.turnCtx.requestId,
      reason: ev.turnCtx._submissionFailed ? '模型提交未确认，不自动重复唤醒' : '' }
  })

  // ── 主动接话：没入站也能起一轮候选（走正规管线语义，出站不 @ 不引用由 decorate 钩子硬挡） ──
  const runProactiveTurn = async ({ chatKey, groupId, reason, humanMsgs, isGroup }) => {
    // 群聊 / 私聊都走这里：isGroup 由 pacing 传下来，
    // 缺省时按 chatKey 前缀推断（老的调用点只传 chatKey/groupId）
    const groupChat = isGroup != null ? !!isGroup : String(chatKey).startsWith('group:')
    const isPrivateChat = !groupChat
    const ev = createEvent({
      chatKey,
      isGroup: groupChat,
      groupId: groupChat ? groupId : null,
      messageId: null,
      // 主动轮的触发不是「某个人发的消息」，两种场景都不挂说话人前缀；
      // 私聊仍带上对方 QQ，让门禁 / 人设插件能认出「这是谁」，而不是一个匿名 0
      sender: { qq: isPrivateChat ? (Number(String(chatKey).slice(8)) || 0) : 0, name: '', card: null, isMaster: false },
      text: '', time: Date.now(),
    })
    ev.wake = { kind: 'proactive', reason }
    if (isPrivateChat) ev.wake.chatType = 'private'
    const traceId = replyTrace.begin(ev, ev.time)
    ev._scratch.traceId = traceId
    if (conversation.hasOpen(chatKey) || awake.isActive(chatKey) || pacing.pause.paused(chatKey)
      || (groupChat && !pacing.groupProactiveAllowed(groupId, reason))) {
      replyTrace.mark([traceId], 'suppressed', 'proactive_suppressed')
      return
    }
    replyTrace.mark([traceId], 'preparing', 'preparing')
    ev._scratch.silentFailure = true
    proactiveContext.prepare(ev, kernel.adminQq, humanMsgs)
    // 私聊没有「群上文」可拉（协议端也没有私聊历史接口）：上下文来自 DSH 会话本身，
    // 所以这里只对群拉上文，私聊直接跳过，别去调一个必然失败的接口。
    const ctxCount = Number(runtime.outbound?.groupContextCount ?? runtime.groupContextCount ?? 5)
    if (groupChat && ctxCount > 0 && typeof dsh.fetchGroupContext === 'function') {
      try {
        const block = await dsh.fetchGroupContext(ev, ctxCount)
        if (block) ev.historyBlock = block.replace(/^\n+/, '')
      } catch (e) { log.warn(`[主动接话] 拉取群上文失败: ${e.message}`) }
    }
    try { await pipeline.prepare(ev) } catch (error) {
      replyTrace.mark([traceId], 'prepareFailed', 'preparation_failed')
      throw error
    }
    if (ev.stopped) {
      replyTrace.mark([traceId], 'skipped', 'skipped')
      return
    }
    replyTrace.mark([traceId], 'prepared', 'prepared')
    ev.turnCtx = createTurnContext(ev)
    // 2026-10-30：给工具留一个"这一轮是谁起的"的标记。
    // watch_video 靠它区分「它自己起的念头（占额度）」和「主人叫的（不占额度）——
    // 不给这个标记，工具只能一律当"对话里自己看"，就会出现
    // 「自己看了 2 个、主人叫了 1 个，可额度显示 3/7」的矛盾。
    ev.turnCtx._wakeKind = ev.wake?.kind || 'proactive'
    log.info('[主动接话] 候选入站 → 交模型判断接不接')
    return state.serialize(ev.chatKey, () => {
      if (pacing.pause.paused(chatKey) || (groupChat && !pacing.groupProactiveAllowed(groupId, reason))) {
        replyTrace.mark([traceId], 'suppressed', 'proactive_suppressed')
        return
      }
      return runTurn(ev)
    })
  }
  pacing.start({
    onProactiveTurn: runProactiveTurn,
    isBusy: (chatKey) => awake.isActive(chatKey) || kernel.activeTurns.has(String(chatKey)) || hasPendingTurn(String(chatKey)) || conversation.hasOpen(chatKey),
    // 私聊主动接话的「只对好友开口」：好友名单走白名单视图
    friendList: () => onebot.friendList(),
  })

  // 冷场判据的"起点"：开机时把每个允许主动接话的群的**最后一条消息时间**播种进 ChatState。
  // 否则重启后必须等群里有人说话才会进入冷场判定 —— 而"一直没人说话"恰恰是冷场要找话的情况。
  const seedProactiveBaseline = async () => {
    const groups = pacing.allowedGroupIds?.() ?? []
    for (const gid of groups) {
      try {
        const msgs = await onebot.groupHistory(gid, 1)
        const last = Array.isArray(msgs) ? msgs[msgs.length - 1] : null
        if (!last) continue
        const ts = Number(last.time) * 1000 || Date.now()
        state.get(`group:${gid}`).lastInboundAt = ts
        log.info(`[主动接话] 播种 ${gid}：最后一条消息 ${Math.round((Date.now() - ts) / 60000)} 分钟前`)
      } catch (e) {
        log.debug(`[主动接话] 播种失败 ${gid}: ${e.message}`)
      }
    }

    // ── 私聊播种（2026-10-30）──────────────────────────────
    // 之前只播种了群：重启后 private 会话的 ChatState 是空的（lastInboundAt=0），
    // tickPrivateSilence 的判据 `now - lastTouch >= coldMs` 直接 continue ——
    // 表现就是「重启后它永远不主动私聊我，直到我先发一条消息」。
    // 私聊没有历史接口，基线从留档推；连留档都没有就按开机时间起算（别一开机就冒出来）。
    const privateQqs = pacing.allowedPrivateQqs?.() ?? []
    if (privateQqs.length) {
      await archive.flush()
      const archRaw = String(runtime.archive?.dir || 'logs/qq_chat')
      const archDir = path.isAbsolute(archRaw) ? archRaw : path.join(dataDir, archRaw)
      // 匹配 private_<QQ>.jsonl 或 private_<QQ>.jsonl.<分片号>
      const fileRe = (qq) => new RegExp('^private_' + qq + '[.]jsonl([.]\\d+)?$')
      for (const qq of privateQqs) {
        try {
          let ts = 0
          let from = ''
          let names = []
          try { names = fs.readdirSync(archDir).filter((n) => fileRe(qq).test(n)) } catch { /* 没有留档目录 */ }
          for (const n of names) {
            const rows = fs.readFileSync(path.join(archDir, n), 'utf8').split('\n')
            for (let i = rows.length - 1; i >= 0; i -= 1) {
              const s = rows[i].trim()
              if (!s) continue
              try {
                const r = JSON.parse(s)
                const t0 = Number(r && r.ts) || 0
                if (t0 > ts) ts = t0
              } catch { /* 坏行跳过 */ }
              break
            }
          }
          if (ts) from = '留档'
          if (!ts) { ts = Date.now(); from = '无历史，按开机起算' }
          const st = state.get('private:' + qq)
          // 诊断：把「打算种的值」和「实际生效的值」都打出来 ——
          // 线上出现过「日志说 106 分钟前，紧接着 tick 却说安静 0 分钟」，
          // 因为旧日志打的是局部变量 ts，不是 st 里真正生效的值。
          const hadInbound = Number(st.lastInboundAt) || 0
          const hadSend = Number(st.lastSendAt) || 0
          if (!hadInbound) st.lastInboundAt = ts
          const nowInbound = Number(st.lastInboundAt) || 0
          log.info('[主动接话] 播种 private:' + qq + '：' + from
            + '｜计划 ' + Math.round((Date.now() - ts) / 60000) + ' 分钟前'
            + '｜旧 inbound ' + (hadInbound ? Math.round((Date.now() - hadInbound) / 60000) + ' 分钟前' : '空')
            + '｜生效 inbound ' + (nowInbound ? Math.round((Date.now() - nowInbound) / 60000) + ' 分钟前' : '空')
            + '｜lastSendAt ' + (hadSend ? Math.round((Date.now() - hadSend) / 60000) + ' 分钟前' : '空'))
        } catch (e) {
          log.debug('[主动接话] 播种私聊失败 ' + qq + ': ' + e.message)
        }
      }
    }
  }
  seedProactiveBaseline().catch(() => {})
  kernel.seedProactiveBaseline = seedProactiveBaseline

  onebot.onEvent(async (raw) => {
    const t0 = Date.now()
    let ev
    try {
      ev = normalizeEvent(raw, onebot.selfId, kernel.adminQq)
    } catch (e) {
      log.warn(`事件归一失败: ${e.message}`)
      return
    }
    if (!ev) return
    ev._scratch.traceId = replyTrace.begin(ev, t0)

    // 同群"本轮期间又插了几条"——出站要靠它决定要不要自动挂引用。
    // ⚠️ 只对真正的消息算：notice（入群/戳一戳…）没有 messageId，算进去会把未答复锚 +1、
    //    让下一轮误挂引用，也会刷新"群活跃"时间干扰主动接话。
    const isNoticeEvent = Boolean(ev._scratch?.notice)
    if (!isNoticeEvent) {
      pacing.noteInbound(ev)
      state.countArrival(ev.chatKey, ev.messageId)
      const active = kernel.activeTurns.get(ev.chatKey)
      if (active && ev.messageId !== active.triggerMsgId) active.arrivedDuringTurn += 1
      // 已 admission、还没 turn/start 的回合也要计数（它们还没被提升到 activeTurns）
      for (const q of kernel.pendingTurns.values()) {
        for (const t of q) {
          if (String(t.chatKey) === String(ev.chatKey) && ev.messageId !== t.triggerMsgId) t.arrivedDuringTurn += 1
        }
      }
    }

    try {
      await pipeline.run(ev, (wokenEv) => {
        if (awake.isActive(wokenEv.chatKey)) {
          replyTrace.mark([wokenEv._scratch.traceId], 'awakeBuffered', 'awake_buffered')
          awake.capture(wokenEv); return
        }
        replyTrace.mark([wokenEv._scratch.traceId], 'waiting', 'waiting_for_batch')
        if (wokenEv.wake.kind === 'followup') return conversation.submit(wokenEv, submitBatch)
        // Explicit calls are never downgraded to optional followups.
        return pacing.submit(wokenEv, (e) => submitBatch(e._scratch.batchEvents || [e]))
      }, { prepare: false })
      // 没唤醒的群消息 → 交给主动接话：到点了就按语境挑时机（有 wake 的不进来，避免被叫时同时抢话）
      if (!ev.wake && !ev.stopped && !conversation.hasOpen(ev.chatKey) && !awake.isActive(ev.chatKey)) pacing.consider(ev)
    } catch (e) {
      replyTrace.mark([ev._scratch.traceId], 'ingressFailed', 'ingress_failed')
      log.error(`入站处理异常 (${ev.chatKey}): ${e.stack || e.message}`)
    } finally {
      replyTrace.finishInbound(ev)
      log.debug(`入站 ${ev.chatKey} 用时 ${Date.now() - t0}ms wake=${ev.wake?.kind ?? 'none'} stopped=${ev.stopped}`)
    }
  })

  // ── 健康快照 ─────────────────────────────────────────────────
  kernel.status = () => ({
    contractVersion: CONTRACT_VERSION,
    onebot: onebot.health(),
    dsh: dsh.health(),
    plugins: kernel.pluginDefs.map((p) => ({
      id: p.id, title: p.title, order: p.order, enabled: p.enabled, loaded: p.loaded, lastError: p.error,
    })),
    tools: [...kernel.toolDefs.keys()].map((k) => `${prefix}${k}`),
    commands: [...kernel.commands.keys()],
    proactive: pacing.stats(),
    freeTime: awake.snapshot(),
    config: { dataDir, configPath, toolPrefix: prefix, adminQq: kernel.adminQq, configReady, version: PACKAGE_VERSION },
  })

  // ── 控制面（控制台加载失败时保留聊天内核，接口返回明确错误） ──
  let adminHost = null
  const ADMIN_UNAVAILABLE = '控制台接口不可用'
  try {
    const mod = await import('./admin/host.js')
    if (typeof mod.createAdminHost === 'function') {
      const host = await mod.createAdminHost({ ctx, kernel, configPath, dataDir, log: logFor('admin') })
      if (typeof host === 'function') adminHost = { dispose: host }
      else if (host && typeof host === 'object') adminHost = host
      if (adminHost) log.info('控制面已挂载（/qq-console RPC）')
    } else {
      log.warn(`admin/host.js 没有导出 createAdminHost（${ADMIN_UNAVAILABLE}）`)
    }
  } catch (e) {
    const isMissing = e?.code === 'ERR_MODULE_NOT_FOUND' && /admin[\\/]host\.js/.test(String(e.message))
    if (isMissing) log.warn(`[控制面] admin/host.js 缺失，控制台暂不可用`)
    else log.error(`[控制面] admin/host.js 加载失败: ${e.message}`)
  }
  // 与控制面契约一致：业务失败返回 {ok:false,error}，不 throw（compat-server / 测试直调都吃这个形状）
  const adminHandle = async (endpoint, payload) => {
    if (!adminHost?.handle) return { ok: false, error: ADMIN_UNAVAILABLE }
    try { return await adminHost.handle(endpoint, payload) } catch (e) { return { ok: false, error: String(e?.message || e) } }
  }
  // 同步取控制台 schema：控制面就绪时复用它的实现
  kernel.adminSchema = () => (
    adminHost?.api?.schema ? adminHost.api.schema() : { ok: false, error: ADMIN_UNAVAILABLE }
  )
  kernel.handleAdminRpc = adminHandle
  /**
   * 控制台「生图 → 🧪 试优化一条提示词」的后端入口。
   * 插件能力挂在 core.imagegen.previewOptimize（插件没启用就没有）；这里只做转发，不重复实现在 admin 层。
   * 只调一次文本模型：不画图、不占生图冷却、不改配置。
   */
  kernel.previewImagePrompt = async ({ text, system } = {}) => {
    // 能力每次现取（热重载后指向新实例）；插件没启用 / 旧版本没有这个能力 → 说清楚，别静默
    const fn = kernel.shared?.imagegen?.previewOptimize
    if (typeof fn !== 'function') {
      return { ok: false, error: '生图插件未启用（或该版本还没有这个能力），先到「生图」页把「生图」开关打开' }
    }
    return fn({ text, system })
  }

  // ── 配置热重载（控制台写盘后调用；插件每轮回读 bot.cfg，所以原地同步即可） ──
  /**
   * 应用一份新配置。
   * 两种情形：
   *   · 配置完整 → 正常热应用，configReady=true；若此前是待配置模式则自动连接一次。
   *   · **只缺 adminQq**（新手先填协议端地址、后填主人 QQ 的中间态）→ 进入/保持待配置模式：
   *     其余配置（协议端地址/token、生图凭据、节奏…）**照常热应用**（否则「测试 OneBot 连接」会用旧地址），
   *     但 configReady=false、不自动连接；返回 `{ok:true,pending:true,...}` 而不是抛错。
   *     其它必填错误仍然抛。
   */
  const applyRuntimeConfigValue = async (next, nextRaw, { allowPending = true } = {}) => {
    const errs = validateConfig(next)
    const pending = errs.length > 0 && allowPending && errs.length === 1 && /adminQq/.test(String(errs[0]))
    if (errs.length && !pending) throw new Error('QQ 机器人配置校验失败：' + errs.join('；'))
    const wasReady = configReady
    configReady = !pending
    kernel.configReady = configReady
    if (pending) {
      log.warn('配置仍缺 adminQq：已先热应用其余配置（待配置模式），暂不连接 OneBot 协议端；'
        + '填好主人 QQ 后保存会自动连接。')
    }
    runtime = next
    if (nextRaw !== undefined) raw = nextRaw
    // 配置里没写 preset（或被清空）时，若内置 qq-chat 可用就自动补上（幂等）
    await syncPresetDefault()
    kernel.adminQq = Number(runtime.adminQq) || 0
    // 子插件配置原地同步（保持对象身份 → 插件 setup 时捕获的 bot.cfg 引用继续有效）
    for (const entry of discovered) {
      const nextCfg = buildPluginCfg(entry.plugin, runtime, dataDir)
      replaceInPlace(entry.cfg, nextCfg)
    }
    mediaCache.scheduleCleanup()
    refreshKeywordTable()
    refreshPluginDefs()
    await Promise.all(awake.snapshot().filter(row => row.active && !freeTimeEnabled(row.chatKey))
      .map(row => dsh.cancel(row.sessionId, 'disabled')))
    pacing.apply(runtime.pacing)
    conversation.clear()
    deliver.configure({
      adminQq: kernel.adminQq,
      longForward: {
        threshold: runtime.outbound?.longForwardThreshold ?? 400,
        chunkSize: runtime.outbound?.longForwardChunkSize ?? 800,
        nodeName: runtime.outbound?.nodeName ?? '',
      },
      replyMaxLength: runtime.outbound?.replyMaxLength ?? 3000,
    })
    replaceInPlace(archiveCfg, runtime.archive || {})
    onebot.applyConfig?.(runtime.onebot)
    // 工作区路径/名称可能被改过：按新值创建或复用（幂等），再让驱动绑到它
    const wsInfo = await ensureQqWorkspace({ quiet: true })
    await dsh.applyConfig?.({
      sessionsFile: runtime.dsh.sessionsFile,
      workspacePath: runtime.dsh.qqWorkspacePath,
      workspaceId: wsInfo?.id || kernel.qqWorkspace?.id || '',
      agentPreset: runtime.dsh.agentPreset,
    })
    // 路径快照同步（人设目录可能被控制台改过；其余项随 dataDir/配置派生）
    kernel.paths = {
      ...kernel.paths,
      workspaceDir: resolveUnderData(runtime.dsh?.qqWorkspacePath, dataDir),
      personaDir: path.resolve(String(discovered.find((d) => d.id === 'persona-voice')?.cfg?.personaDir || '').trim()
        || path.join(dataDir, 'personas')),
    }
    // 首次配置完成（待配置模式 → 已就绪）：按 bundle 引导项自动连接一次；失败只警告，控制台可手动重连
    if (!pending && !wasReady && bundleConfig.autoConnect !== false) {
      onebot.connect().catch((e) => log.warn(`配置就绪后自动连接协议端失败（可在控制台点「重新连接 OneBot」）: ${e.message}`))
    }
    return {
      ok: true,
      configReady,
      pending,
      ...(pending ? { pendingErrors: errs } : {}),
      adminQq: kernel.adminQq,
      plugins: kernel.pluginDefs.map((p) => ({ id: p.id, enabled: p.enabled, loaded: p.loaded })),
    }
  }
  /**
   * 控制台写盘后热应用：传 runtime 对象则直接用它（raw 快照按 runtime 近似）；
   * 不传/传的就是当前 runtime → 重新读盘（拿最新 raw + runtime）。
   */
  kernel.applyRuntimeConfig = async (nextRuntime) => {
    const useGiven = nextRuntime && nextRuntime !== runtime && nextRuntime.onebot && nextRuntime.adminQq !== undefined
    if (useGiven) return applyRuntimeConfigValue(nextRuntime, deepClone(nextRuntime))
    const reloaded = loadConfig({ dataDir: bundleConfig.dataDir, configPath: bundleConfig.configPath, createIfMissing: false })
    return applyRuntimeConfigValue(reloaded.runtime, reloaded.raw)
  }
  kernel.reloadConfig = async () => {
    const result = await kernel.applyRuntimeConfig()
    return { ok: true, configPath, dataDir, ...result }
  }
  Object.defineProperties(kernel, {
    runtime: { get: () => runtime, configurable: true },
    raw: { get: () => raw, configurable: true },
    archiveConfig: { get: () => archiveCfg, configurable: true },
  })

  // ── 控制台 action 端点会用的辅助能力 ─────────────────────────
  kernel.clearAllLines = async () => {
    const keys = [...dsh.sessions.keys()]
    let archived = 0
    for (const key of keys) {
      const sid = dsh.forgetSession(key)
      if (!sid) continue
      try { await dsh.archive(sid, { stopActivity: true }); archived += 1 } catch (e) { log.warn(`归档会话失败 (${sid}): ${e.message}`) }
    }
    return { cleared: keys.length, archived }
  }
  /** 控制台「测试入群欢迎」：把合成通知喂给所有入站订阅者（走真实管线，出站仍走 deliver）。 */
  kernel.simulateNotice = async (rawEvent) => {
    const handlers = [...(onebot.handlers || [])]
    return Promise.all(handlers.map((h) => h(rawEvent)))
  }
  kernel.reconnectNapcat = async () => {
    try { onebot.close() } catch { /* 已断开 */ }
    await onebot.connect()
    return onebot.health()
  }
  /**
   * 控制台「测试 OneBot 连接」：未连接直接给出原因；已连接用 `get_login_info` 实测一次（5s 超时），
   * 顺便刷新 selfId / 昵称。**不 throw**（端点契约要求业务失败返回 {ok:false,error}）。
   * @returns {Promise<{ok:boolean, linked:boolean, stale:boolean, lastFrameAgoMs:number|null,
   *   selfId:number|null, nickname:string|null, latencyMs?:number, error?:string}>}
   */
  kernel.checkOneBot = async () => {
    const t0 = Date.now()
    // 先主动查一次登录状态：协议端 WS 连着但 QQ 掉线时，只有 get_login_info 能发现
    const login = await onebot.checkLogin?.({ force: true }).catch((e) => ({ ok: null, error: e?.message || String(e) }))
    const health = onebot.health?.() || {}
    const base = {
      ok: false,
      linked: !!health.linked,
      stale: !!health.stale,
      lastFrameAgoMs: health.lastFrameAgoMs ?? null,
      selfId: onebot.selfId ?? null,
      nickname: onebot.selfNickname ?? null,
      qqLoggedIn: health.qqLoggedIn ?? null,
      qqLoginCheckedAt: health.qqLoginCheckedAt ?? null,
      qqLoginError: health.qqLoginError || '',
    }
    if (!base.linked) return { ...base, error: 'OneBot 未连接' }
    if (health.qqLoggedIn === false) {
      return {
        ...base,
        ok: false,
        error: `QQ 未登录或已掉线：${health.qqLoginError || login?.error || '协议端未返回登录账号'}`,
        latencyMs: Date.now() - t0,
      }
    }
    if (health.qqLoggedIn !== true) {
      return { ...base, ok: false, error: `无法确认 QQ 登录状态：${login?.error || health.qqLoginError || 'get_login_info 未返回账号'}`, latencyMs: Date.now() - t0 }
    }
    return { ...base, ok: true, linked: true, latencyMs: Date.now() - t0 }
  }

  /**
   * 检查配置的 agent preset 在宿主里是否存在（运维诊断/DSH 侧自检用）。
   * 读 `runtime.dsh.agentPreset`（每次现取，控制台改完热重载后自动生效）；
   * 宿主没有 agentPresets 服务时返回 exists:null 的提示，**不 throw**。
   * @returns {Promise<{ok:boolean, mode:'default'|'explicit', name:string,
   *   exists:boolean|null, presets:string[], detail:string}>}
   */
  kernel.checkAgentPreset = async () => {
    const name = String(runtime?.dsh?.agentPreset || '').trim()
    if (!name) {
      return { ok: true, mode: 'default', name: '', exists: true, presets: [], detail: '未指定 preset，使用 DSH 默认' }
    }
    const ids = await listPresetIds().catch(() => null)
    if (ids === null) {
      return { ok: true, mode: 'explicit', name, exists: null, presets: [], detail: '宿主未提供 agentPresets 服务，无法校验存在性' }
    }
    const exists = ids.includes(name)
    return {
      ok: exists,
      mode: 'explicit',
      name,
      exists,
      presets: ids.slice(0, 20),
      detail: exists
        ? `preset "${name}" 存在`
        : `preset "${name}" 不存在（可用：${ids.slice(0, 10).join(', ') || '无'}）`,
    }
  }

  /**
   * 宿主运行环境自检（「安装即用」用）：一次列出装好以后到底缺什么，每项带人话修复建议。
   * 控制台「运维 → 🧪 检查运行环境」、CLI doctor、给 DSH 的安装说明都读这个结果。
   * **永不 throw**：拿不到的项按 `ok:null`/`ok:false` 记，不打断插件。
   * @returns {Promise<{ok:boolean, items:Array<{id:string,ok:boolean|null,required:boolean,
   *   detail:string,hint:string}>, env:{node:string,dataDir:string,configPath:string}}>}
   */
  kernel.checkHostDeps = async () => {
    const getSvc = (name) => {
      try { return typeof ctx?.get === 'function' ? ctx.get(name) : undefined } catch { return undefined }
    }
    const items = []
    const add = (id, ok, required, detail, hint) => items.push({ id, ok, required, detail, hint })
    /** 宿主服务项：detail 只给「已就绪 / 宿主未提供」，怎么做进 hint。 */
    const need = (id, required, hint) => {
      const ok = Boolean(getSvc(id))
      add(id, ok, required, ok ? '已就绪' : '宿主未提供', hint)
    }

    // ① 必需：会话驱动与工具面（dsh-base 提供）
    need('sessionController', true, 'DSH 核心服务；缺少 = DSH 版本过低或 profile 没加载 dsh-base（升级 DSH ≥ 0.2.1-rc.2）')
    // tools 是 ctx 上的属性服务（不走 ctx.get），单独判
    add('tools', Boolean(ctx?.tools), true, ctx?.tools ? '已就绪' : '宿主未提供',
      '原生 qq 工具注册面；缺少则模型看不到 mcp__qq__*（profile 加载 dsh-base 后重启 DSH）')
    // ② 可选：工作区 / preset 注册表（决定「单开工作区」「纯聊天 preset」是否生效）
    need('workspaceRegistry', false, '缺少只影响会话归组，收发不受影响（profile 加 @deepseek-ai/dsh-workspace）')
    need('agentPresets', false, '缺少 = 内置纯聊天 preset 不生效（profile 加 @deepseek-ai/dsh-agent-preset-registry）')

    // ③ 插件自己的自举结果
    const presetIds = await listPresetIds().catch(() => null)
    const builtinOk = presetIds ? presetIds.includes(presetStatus.id) : null
    add('preset:qq-chat', builtinOk, false,
      builtinOk === null ? '无法校验（宿主无 agentPresets）' : builtinOk ? '已注册' : '未注册',
      builtinOk === false
        ? '确认插件按 bundle 安装（cordis.patch.yml 被应用），否则手动合并 examples/presets/qq-chat.patch.yml 后重启'
        : '内置纯聊天 preset（纯聊天 + 联网，裁掉 shell / 文件工具）')
    add('qqWorkspace', Boolean(kernel.qqWorkspace?.id), false,
      kernel.qqWorkspace ? `${kernel.qqWorkspace.title}（${kernel.qqWorkspace.path}）` : '未创建',
      kernel.qqWorkspace ? 'QQ 聊天工作区，QQ 会话都归这里' : '点控制台「运维 → 📁 检查 / 创建 QQ 工作区」；仍失败看日志')

    // ④ 数据目录可写（装好即用最容易踩的权限/杀软坑）
    try {
      const probe = path.join(dataDir, `.probe-${process.pid}-${Date.now()}`)
      fs.writeFileSync(probe, 'ok')
      fs.unlinkSync(probe)
      add('dataDirWritable', true, true, dataDir, '配置/留档/人设都写在这里')
    } catch (e) {
      add('dataDirWritable', false, true, `不可写：${e.message}`, '换一个可写目录（bundle config.dataDir）或用管理员权限运行')
    }

    return {
      ok: !items.some((it) => it.required && it.ok !== true),
      items,
      env: { node: process.version, dataDir, configPath, packageVersion: PACKAGE_VERSION || '' },
    }
  }

  // ── 可选兼容网关 / 连接 ──────────────────────────────────────
  const compat = bundleConfig.compatServer === true
    ? startCompatServer({
        port: Number(bundleConfig.compatPort) > 0 ? Number(bundleConfig.compatPort) : 3971,
        kernel,
        log: logFor('compat'),
        imageRoots: [...(runtime.compat?.imageRoots || []), resolveTmpDir('incoming'), resolveTmpDir('imagegen')],
      })
    : null
  if (configReady && bundleConfig.autoConnect !== false) {
    onebot.connect().catch((e) => log.error(`OneBot 连接失败: ${e.message}`))
  } else if (!configReady) {
    log.warn('待配置模式：已跳过协议端自动连接（填完 adminQq / 协议端地址后自动连接，或在控制台手动重连）')
  }

  // ── 能力服务（可选；外部插件 inject: ['qqBot'] 用） ─────────
  try {
    ctx.plugin(QqBotService, kernel)
  } catch (e) {
    log.warn(`qqBot 服务注册跳过: ${e.message}`)
  }

  // fiber 卸载时按逆序回收（单例保护的铁律：每条退出路径都要复位）。
  ctx.effect(() => () => {
    const stopping = new Set([...awake.snapshot().filter(row => row.active).map(row => row.sessionId), ...detachedAlarms.keys()])
    for (const sid of stopping) void originalCancel(sid)
    for (const fn of pluginDisposers.splice(0).reverse()) {
      try { fn() } catch (e) { log.warn(`插件卸载回调异常: ${e.message}`) }
    }
    try { adminHost?.dispose?.() } catch { /* ignore */ }
    try { compat?.close() } catch { /* ignore */ }
    try { conversation.stop() } catch { /* ignore */ }
    try { pacing.stop() } catch { /* ignore */ }
    try { onebot.close() } catch { /* ignore */ }
    try { dsh.close?.() } catch { /* ignore */ }
    void awake.close().catch(error => log.warn('自由时间卸载清理失败：' + error.message))
    for (const task of detachedAlarms.values()) { clearTimeout(task.timer); task.off() }
    detachedAlarms.clear()
    const saving = Promise.all([mediaCache.close(), archive.close(), replyTrace.flush()])
    tmp.cleanup()
    kernel.activeTurns.clear()
    kernel.turnBySession.clear()
    kernel.pendingTurns.clear()
    boundTurnHooks.clear()
    return saving.then(() => log.info('已卸载'))
  })

  log.info(`内核就绪（契约 v${CONTRACT_VERSION}，插件 ${kernel.plugins.length}/${discovered.length}，工具 ${kernel.toolDefs.size}，`
    + `命令 ${kernel.commands.size}，版本 ${PACKAGE_VERSION || '?'}，配置${configReady ? '已就绪' : '待配置'}）`)
  // ⚠️ 不返回任何值：Cordis 会把 apply 的返回值当 effect 处理，返回普通对象会抛 `Invalid effect`。
  //    内核对象已通过 `ctx.plugin(QqBotService, kernel)` 服务 + 闭包暴露给控制面。
}

/** 深拷贝（只用于只读快照 raw；配置里不会有函数/循环引用）。 */
function deepClone(value) {
  try { return JSON.parse(JSON.stringify(value)) } catch { return value }
}

/** 清理本包自己的临时目录里超过 maxAgeMs 的残留文件（best-effort，只删文件）。 */
function pruneTmpDirs(kinds, log, maxAgeMs = 24 * 3600 * 1000) {
  for (const kind of kinds) {
    let dir
    try { dir = resolveTmpDir(kind) } catch { continue }
    let names = []
    try { names = fs.readdirSync(dir) } catch { continue }
    for (const name of names) {
      const file = path.join(dir, name)
      try {
        const st = fs.statSync(file)
        if (st.isFile() && Date.now() - st.mtimeMs > maxAgeMs) fs.unlinkSync(file)
      } catch { /* 别的进程正在用/已删 */ }
    }
    log.debug(`临时目录已清理: ${dir}`)
  }
}
