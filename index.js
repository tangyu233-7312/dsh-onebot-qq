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
import { Service } from '@deepseek-ai/cordis'
import fs from 'node:fs'
import { discoverPlugins, buildPluginCfg, replaceInPlace, capabilityStatus } from './kernel/plugin-loader.js'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import crypto from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { createConversationWindow } from './kernel/conversation-window.js'
import { webLookupHint } from './kernel/web-lookup-policy.js'
import { registerNativeTools } from './kernel/native-tools.js'
import { createTurnLifecycle } from './kernel/turn-lifecycle.js'
import { createAlarmTurns } from './kernel/alarm-turn.js'
import { createProactiveTurn } from './kernel/proactive-turn.js'
import { createAwakeRuntime } from './kernel/awake-runtime.js'
import { createFreeTimeBudget } from './kernel/free-time-budget.js'

import { CONTRACT_VERSION, STAGES, createEvent, createTurnContext, isMasterPrivate } from './contracts.js'
import {
  normalizeEvent, parseKeywordLines,
} from './kernel/format.js'
import { appendQuotedMessage, createQuoteLookup, loadQuotedMessage } from './kernel/quoted-message.js'
import { buildBatchPrompt } from './kernel/turn-batch.js'
import { beginPrivateInput, createBatchSubmitter, finishPrivateInput, sourceSnapshots } from './kernel/inbound-batch.js'
import { privateObservationEnabled } from './kernel/private-observation.js'
import { createReplyTrace } from './kernel/reply-trace.js'
import { groupBehaviorOf, groupAllows } from './kernel/group-behavior.js'
import { createGroupReactions } from './kernel/group-reactions.js'
import { appendForwardContext } from './kernel/forward-context.js'
import { loadIncomingImages, readIncomingImage } from './kernel/incoming-images.js'
import { createMediaCache } from './kernel/media-cache.js'
import { shrinkImageForModel } from './kernel/image-resize.js'
import { appendHistoryImages } from './kernel/history-images.js'
import { mediaValue } from './kernel/media-settings.js'

import { OneBotAdapter, isConfirmedMessageId } from './kernel/onebot-adapter.js'
import { ChatState, Pipeline, createDeliver, turnStore } from './kernel/state-pipeline.js'
import { createPacing } from './kernel/pacing.js'
import { createSelfLog } from './kernel/self-log.js'
import { createProactiveContext } from './kernel/proactive-context.js'
import { seedGroups, seedPrivate } from './kernel/proactive-baseline.js'
import { createChatPreferences } from './kernel/chat-preferences.js'
import { createChatArchive } from './kernel/chat-archive.js'
import { registerChatTasks } from './kernel/media-jobs.js'
import { installRoom } from './kernel/room/index.js'
import { recordDelivery } from './kernel/tool-receipt.js'
import { createDshDriver } from './kernel/dsh-driver.js'
import { createTextCompletion } from './kernel/llm-text.js'
import { startCompatServer } from './kernel/compat-server.js'
import { loadConfig, validateConfig, saveConfig, SUBMISSION_FAILURE_TEXT } from './kernel/config-store.js'
import { renderText, promptTextValue } from './kernel/prompt-texts.js'
import { ensureDir, resolveTmpDir } from './platform/paths.js'
import { findWorkspace, workspaceDirectory } from './kernel/dsh-workspace.js'
import { DEFAULT_PERSONA_NAME, ensureDefaultPersona } from './platform/persona-seed.js'
import { newestVersionOf } from './platform/persona-ref.js'
import { visibleSelfRows } from './platform/self-visibility.js'

const require = createRequire(import.meta.url)

/** 包根目录（插件目录 = <包根>/plugins）。 */
const PACKAGE_ROOT = path.dirname(fileURLToPath(import.meta.url))


/** 控制台显示的包版本。 */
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
  // 待配置时保留控制台和工具入口。
  // 其它任何必填项错误仍然直接抛（真正跑不起来的配置不能静默半启动）。
  let configReady = true
  const errors = validateConfig(runtime)
  if (errors.length) {
    const onlyAdminQqMissing = errors.length === 1 && /adminQq/.test(String(errors[0]))
    if (onlyAdminQqMissing) {
      configReady = false
      log.warn('实例配置未完成（缺 adminQq）：已进入**待配置模式** —— 控制台与工具可用、暂不连接 OneBot；'
        + '请从「设置 → QQ 控制台 → 总览 → 初始配置」进入对应设置，填写主人 QQ 和 OneBot 地址。配置就绪后会自动连接。'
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
  const replyTrace = createReplyTrace(path.join(dataDir, 'state', 'reply-daily.json'), log, () => runtime)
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
  }
  let awake
  const freeTimeConfig = () => discovered.find(entry => entry.id === 'free-time')?.cfg || {}
  const freeTimeEnabled = chatKey => runtime.plugins?.['free-time'] !== false && freeTimeConfig().enabled !== false
    && allowedInGroup(chatKey, 'freeTime')
  kernel.shared.freeTime = createFreeTimeBudget({ file: path.join(dataDir, 'state', 'free-time-budget.json'),
    config: freeTimeConfig, active: turn => awake?.current(turn) === true })
  kernel.shared.awake = {
    start: (...args) => awake.start(...args), wait: (...args) => awake.wait(...args),
    end: (...args) => awake.end(...args),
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
    if (result?.failed) ev._scratch.historyUncertain = true
    if (result) kernel.shared.historyImageStatus = result
  }
  const wakePlugin = discovered.find(entry => entry.id === 'gate-wake')
  const conversation = createConversationWindow({
    config: () => runtime.plugins?.['gate-wake'] === false ? { enabled: false } : wakePlugin?.cfg, log,
  })
  kernel.conversation = conversation

  // ── 我自己的流水账（跨会话的自我记录，2026-10-30）───────────────
  // 为什么放内核而不是某个插件：所有插件 + 内核自己都要写它，且要能热改配置（保留天数）。
  // 「谁干活谁 append」，读取方是每轮 before-turn 的那一行「今日经历摘要」。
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
    // 改目录后查找失败也不能沿用旧目录的绑定。
    kernel.qqWorkspace = undefined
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
      if (!registry) {
        if (!quiet) log.warn('宿主未提供 workspaceRegistry：跳过 QQ 工作区创建（会话以 cwd 创建，侧栏不分组）')
        return null
      }
      let ws = await findWorkspace(registry, dir)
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
        path: workspaceDirectory(registry, ws) || dir,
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
    if (job?.reviewUntil && (Date.now() >= job.reviewUntil || pacing.pause.paused(to)
      || runtime.pluginConfig?.imagegen?.reviewEnabled === false || !allowedInGroup(to, 'image') || !promptText('imagegen.review').trim())) {
      return { ok: false, reason: '成品点评已过期、暂停或关闭' }
    }
    return { ok: true }
  }
  // 首次装配和热更新都从最新的实例配置取值。
  const deliveryOptions = () => ({
    adminQq: kernel.adminQq,
    longForward: {
      threshold: runtime.outbound?.longForwardThreshold ?? 400,
      chunkSize: runtime.outbound?.longForwardChunkSize ?? 800,
      nodeName: runtime.outbound?.nodeName ?? '',
    },
    replyMaxLength: runtime.outbound?.replyMaxLength ?? 3000,
  })
  const stickerCfg = discovered.find(entry => entry.id === 'stickers')?.cfg
  const reactions = createGroupReactions({
    onebot, promptText, settings: () => stickerCfg,
    allowed: chat => stickerCfg?.enabled === true && runtime.plugins?.stickers !== false
      && !groupBlocked(chat.slice(6)) && allowedInGroup(chat, 'sticker') && !!kernel.shared.canSendFace,
    canInteract: (gid, qq) => kernel.shared.canReactWith?.(gid, qq),
    preparePoke: (chat, qq) => {
      if (runtime.plugins?.['gate-wake'] === false) return
      if (chat.startsWith('group:')) {
        if (groupBlocked(chat.slice(6)) || !allowedInGroup(chat, 'sticker')) return
      } else if (chat !== 'private:' + qq || !kernel.shared.confirmedFriend?.(qq)) return
      return kernel.shared.activePoke?.(chat, qq)
    },
    allowProactive: (gid, reason) => pacing.groupProactiveAllowed(gid, reason) && !pacing.inQuietHours(),
    claimFreeTime: turn => kernel.shared.freeTime.claim(turn, 'sticker'),
  })
  function forgetMessage(chat, id) {
    reactions.forget(chat, id)
    if (id != null) kernel.shared.alarms?.forgetQuote(chat, id)
    kernel.shared.fileTransfer?.forget(chat, id)
    kernel.shared.forgetVoiceLines?.(chat, id)
  }
  onebot.onRecalled = id => forgetMessage(null, id)
  const deliver = createDeliver({
    onebot, log, ...deliveryOptions(),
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
      if (turn?.alarmId && rec.mode === 'media' && kernel.shared.alarms?.needsText(turn)) {
        throw new Error('本次闹钟需要原生提及或引用，改用 send_message 发一条完整文字提醒')
      }
      if (turn?.alarmId && !kernel.shared.alarms?.beginDelivery(turn.alarmId, turn.alarmVersion, rec.target)) {
        throw new Error('闹钟已取消、修改、关闭、过期或已有投递，停止本次提醒')
      }
      if (turn?.chatKey === rec.target && !turn._submissionFailed) replyTrace.mark(turn._traceIds, 'sending')
    },
    onSendFailed: (rec, error) => {
      recordDelivery(rec, error)
      const turn = rec.turnCtx
      if (turn?.chatKey === rec.target && !turn._submissionFailed) replyTrace.mark(turn._traceIds, 'sendFailed', 'send_unconfirmed')
      if (turn?.alarmId) kernel.shared.alarms?.deliveryFailed(turn.alarmId, turn.alarmVersion, error)
    },
    onAfterSend: (rec) => {
      recordDelivery(rec)
      reactions.sent(rec)
      try { preferences.noteSent(rec) } catch { log.warn('视频分享来源未记录，本次投递不受影响') }
      proactiveContext.invalidate(rec.target)
      const turn = rec.turnCtx
      if (turn?.chatKey === rec.target && !turn._submissionFailed) replyTrace.mark(turn._traceIds, 'sent', 'sent')
      // 协议确认先入闹钟账本；其它留档钩子异常不能抹掉已确认的提醒。
      if (rec.turnCtx?.alarmId) kernel.shared.alarms?.delivered(rec.turnCtx.alarmId, rec.turnCtx.alarmVersion, rec.messageId)
      state.markSent(rec.target)
      pacing.noteOutbound(rec.target)
      // 主动接话的统计只认"这一轮真的发了"（普通回话不参合）
      if (rec.turnCtx?.wakeKind === 'proactive') pacing.markProactiveSent(rec.target)
      conversation.noteReply(rec)
      kernel.shared.noteReplyTime?.(rec)
      archive(rec.target, { dir: 'out', chatKey: rec.target, ts: Date.now(), messageId: rec.messageId ?? null, text: rec.text, mode: rec.mode,
        ...(isConfirmedMessageId(rec.replyTo) ? { replyToId: rec.replyTo } : {}) })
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
    historyConfig: () => discovered.find(entry => entry.id === 'commands')?.cfg,
    ctx,
    log: logFor('dsh'),
    sessionsFile: runtime.dsh.sessionsFile,
    workspacePath: runtime.dsh.qqWorkspacePath,
    workspaceId: kernel.qqWorkspace?.id || '',
    agentPreset: runtime.dsh.agentPreset,
    state,
    onebot,
    // 丢图降级、群上文抬头这些文案也从「提示词」页取（见 kernel/prompt-texts.js）
    promptText,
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

  // ── 当前聊天的任务、发信和撤回工具 ──
  registerChatTasks(kernel, resolveCurrentTurn)
  installRoom(kernel, { dataDir, currentTurn: resolveCurrentTurn, groupBlocked, allowed: allowedInGroup,
    sendPhoto: (turn, png, check) => deliver.media(turn.chatKey, '[CQ:image,file=base64://' + png.toString('base64') + ']', '',
      { turnCtx: turn, groupCapability: 'image', onSending: check }) })
  kernel.toolDefs.set('send_message', {
    pluginId: 'kernel',
    description:
      '向 QQ 群或私聊发送文字，内部正文不会送达。可以先接话，需查证的结论等结果再发。'
      + 'target 用会话开头提示里的 [QQ会话 <target>] 原样传入（**只有主人的私聊**例外：可以填别的群 group:<群号> 去串门）；'
      + '文字默认按插话数自动引用，内容会脱敏限长。'
      + '贴回应与戳一戳按语境二选一，单独调用，text 留空，reply_to 填本轮已读原消息号（主动仅新增，自由时间仅最新批）。'
      + '原生小表情用 face。配一张表情包用 sticker，只回表情包用 send_sticker。均按语境自选。',
    parameters: {
      target: { type: 'string', required: true, description: '会话目标，形如 group:123456 或 private:123456' },
      text: { type: 'string', required: true, description: '要发送的纯文本内容' },
      reply_to: { type: 'integer', description: '贴回应或戳人的原消息 ID。文字仅引用更早消息时指定，0 表示不挂引用。' },
      final: { type: 'boolean', description: '普通私聊每次都填。分条发时，末条之前都填 false。最后一条且无需再行动才填 true。戳一戳及其他场景省略。' },
      sticker: { type: 'string', description: '可附一张表情包，给心情、关键词或 #编号' },
      face: { type: 'string', description: 'QQ 小表情名，如白眼、捂脸、偷笑、鼓掌。默认句末，文中用 {face} 定位，单发表情填 text=""。' },
      reaction: { type: 'string', description: '可自行在群消息贴赞、笑哭、鼓掌、爱心、捂脸、抱拳、玫瑰。' },
      poke: { type: 'boolean', description: '打招呼或开玩笑时可偶尔用 true 主动戳原消息的群友或私聊好友。' },
    },
    async execute(args = {}, exec) {
      const turnCtx = resolveCurrentTurn()
      if (!turnCtx?.chatKey) throw new Error('拿不到可信当前会话，不能发送消息；请从当前 QQ 消息重试。')
      if (args.reaction != null || args.poke === true) {
        const result = await reactions.react(turnCtx, args, exec?.signal)
        if (result.ok) {
          replyTrace.mark(turnCtx._traceIds, result.mode, 'sent')
          if (!turnCtx.awakeEpoch && turnCtx.wakeKind === 'proactive') {
            pacing.noteOutbound(turnCtx.chatKey)
            pacing.markProactiveSent(turnCtx.chatKey)
          }
        }
        else if (result.unknown) replyTrace.mark(turnCtx._traceIds, 'sendFailed', 'send_unconfirmed')
        return result
      }
      // 串门（主人私聊发到别的群）：本轮消息 ID 属于原会话，跨会话拿来挂引用只会引错/无效
      const crossChat = Boolean(turnCtx?.chatKey && String(args.target) !== String(turnCtx.chatKey))
      const r = await deliver(args.target, args.text, {
        face: args.face,
        allowFace: target => !turnCtx.alarmId && !turnCtx._finished && !turnCtx._effects?.closed
          && kernel.shared.canSendFace?.(target) === true,
        onFaceSending: turnCtx.awakeEpoch ? () => {
          const budget = kernel.shared.freeTime.claim(turnCtx, 'sticker')
          if (!budget.ok) throw new Error(budget.reason + '，原生表情消息未发送')
        } : undefined,
        replyTo: crossChat ? undefined : args.reply_to ?? (turnCtx.awakeEpoch ? turnCtx.awakeReplyTo : undefined),
        turnCtx,
        // 只有模型显式调 send_message 的回复才由内核自动挂引用（锚已绑定当前 DSH 回合）
        autoQuote: !crossChat && !turnCtx.awakeEpoch,
        signal: exec?.signal,
        fromTool: true, // 标记"这是模型写给群里的话"：拆条等加工只认它
      })
      const out = { ok: true, target: r.target, message_id: r.messageId, mode: r.mode, redacted: r.hits }
      // 表情包：正文发完后顺手带一张（插件通过 bot.shared.stickerSend 注册；没装/没开就如实说）
      const wantSticker = String(args.sticker ?? '').trim()
      if (wantSticker) {
        const sendSticker = kernel.shared?.stickerSend
        if (typeof sendSticker !== 'function') out.sticker = { ok: false, reason: '表情包插件未启用（sticker 参数被忽略）' }
        else {
          try { out.sticker = await sendSticker({ target: r.target, query: wantSticker, turnCtx, signal: exec?.signal }) }
          catch (e) { out.sticker = { ok: false, reason: e.message } }
        }
      } else if (r.mode !== 'face' && allowedInGroup(r.target, 'sticker') && turnCtx?.stickerOffer && turnCtx.stickerOffer.remind !== false && !(Number(turnCtx.stickersSent) > 0) && !(Number(turnCtx.stickerNudged) >= 2)) {
        // 本轮掷骰命中过「可以发一张」但还没发 → 在工具返回里轻推一次（模型一定会读到工具结果）
        turnCtx.stickerNudged = (Number(turnCtx.stickerNudged) || 0) + 1
        const tag = String(turnCtx.stickerOffer.tag || '').trim()
        out.stickerNote = tag
          ? `本轮本来提醒过表情包还没发：下一条 send_message 加 sticker:"${tag}" 就能带一张（不发也行）`
          : '本轮本来提醒过表情包还没发：下一条 send_message 加 sticker:"随便挑" 就能带一张（不发也行）'
      }
      if (!crossChat && turnCtx.wakeKind === 'private' && r.deliveryOutcome === 'acknowledged') {
        const blocked = wantSticker || out.stickerNote ? 'sticker' : r.messageIds || r.mode !== 'plain' ? 'format' : null
        turns.concludePrivateReply(turnCtx, exec, args.final, blocked, r)
      }
      return out
    },
  })

  kernel.toolDefs.set('recall', {
    pluginId: 'kernel',
    description: '撤回当前聊天的一条消息，仅在明确要求撤回时使用。否定、询问、讨论撤回时不要执行。须在账号权限及时限内。',
    parameters: {
      message_id: { type: 'integer', required: true, description: '要撤回的消息 ID' },
    },
    async execute(args = {}) {
      const turn = resolveCurrentTurn()
      if (!turn?.chatKey) throw new Error('没有当前聊天，不能撤回')
      const [kind, peer] = turn.chatKey.split(':')
      const origin = await loadQuotedMessage({ isGroup: kind === 'group', groupId: peer,
        sender: { qq: peer }, replyToId: args.message_id }, onebot).catch(() => null)
      if (!origin) throw new Error('无法核实消息属于当前聊天，未撤回')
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
    groupBehavior,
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
      // 需要原生提及或引用的提醒统一在 onBeforeSend 拒绝媒体，保留文字投递资格。
      return deliver.media(target, cqBody, caption, { ...opts, turnCtx: turn })
    },
    currentTurn: () => resolveCurrentTurn(),
    validateDeferredDelivery,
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
      capabilities: capabilityStatus(entry.plugin, kernel.shared),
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
    archive(ev.chatKey, { dir: 'in', chatKey: ev.chatKey, ts: ev.time, receivedAt: ev._scratch.receivedAt,
      sender: ev.sender, messageId: ev.messageId, text: ev.text,
      ...(isConfirmedMessageId(ev.replyToId) ? { replyToId: ev.replyToId } : {}) })
  }, { order: 0, pluginId: 'kernel:archive' })
  pipeline.use('passive-tap', (ev) => {
    mediaCache.enqueue(ev, (image) => readIncomingImage(image, { onebot, ev, validOnly: true, prefetch: true,
      timeoutMs: mediaValue(mediaConfig(), 'imageDownloadSec') * 1000 }))
  }, { order: 1, pluginId: 'kernel:media-cache' })

  // ── 内置管线钩子 1：斜杠命令分发（intercept 阶段，order 5 最先跑） ──
  const retiredCommands = new Set(['status', 'quota', 'cancel_draw', 'watch_jobs', 'cancel_watch'])
  pipeline.use('intercept', async (ev) => {
    if (ev.stopped) return
    const t = String(ev.text || '').trim()
    if (!t.startsWith('/')) return
    const [head, ...rest] = t.slice(1).trim().split(/\s+/)
    const name = String(head || '').toLowerCase()
    const def = kernel.commands.get(name)
    // 已撤掉的快捷命令不能落入普通聊天，被模型当作新的操作请求。
    if (!def) {
      if (retiredCommands.has(name)) {
        ev.stopped = true
        ev.stopReason = 'commands:retired'
      }
      return
    }
    if (def.pluginId === 'commands' && runtime.pluginConfig?.commands?.enabled === false) {
      ev.stopped = true
      ev.stopReason = 'commands:disabled'
      return
    }
    if (def.permission !== 'any' && ev.sender?.isMaster !== true) {
      ev.stopped = true
      ev.stopReason = 'commands:denied'
      await deliver(ev.chatKey, '🙅 这个命令只有主人能用', { noForward: true })
      return
    }
    try {
      await def.handler(ev, rest)
    } catch (error) {
      ev.stopped = true
      ev.stopReason = 'commands:failed'
      throw error
    }
  }, { order: 5, pluginId: 'kernel:commands' })

  // ── 内置管线钩子 1.5：before-turn 注入「今日经历摘要」一行（2026-10-30）──────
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
        // 今日经历只给摘要（todayLine 只取最近 6 条、只挑 4 类 kind），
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

  // 在视频插件（44）检查引用之前启动群历史，同批共享。到装配正文时再等两者。
  pipeline.use('before-turn', ev => {
    if (ev.stopped || !ev.isGroup || !ev.wake || ev.wake.kind === 'proactive'
      || ev._scratch.awakeDelta || ev.historyBlock) return
    const count = Number(runtime.outbound?.groupContextCount ?? runtime.groupContextCount ?? 5)
    if (!(count > 0)) return
    const batch = ev._scratch.contextBatch
    const owner = batch ?? ev._scratch
    owner.groupContext ??= dsh.fetchGroupContext(batch?.snapshot ?? ev, count, batch?.events)
      .catch(error => { log.warn('拉取群上文失败: ' + error.message); return '' })
  }, { order: 43, pluginId: 'kernel:history' })

  pipeline.use('before-turn', async ev => {
    if (ev.stopped || !ev.wake) return
    const [block] = await Promise.all([
      (ev._scratch.contextBatch ?? ev._scratch).groupContext,
      appendQuotedMessage(ev, { onebot, promptText, parentQuoteChars: runtime.pluginConfig?.['gate-wake']?.parentQuoteChars })
        .catch(error => log.warn('引用消息展开失败: ' + error.message)),
    ])
    if (block && !ev.historyBlock) ev.historyBlock = block.replace(/^\n+/, '')
    if (!ev.stopped) reactions.feedback(ev)
    // 内联优先展开转发，同时保留条目/图片归属；短期追问只关联同群同人。
    if (ev.stopped) return
    await appendForwardContext(ev, { onebot, state, promptText, config: mediaConfig() })
    // 普通图、被引图、转发图复用溯源下载及缩图流程，加载后报告实际状态。
    if (ev.stopped) return
    await loadIncomingImages(ev, { onebot, tmp, shrink: shrinkImageForModel, log, cache: mediaCache, config: mediaConfig(),
      readGif: kernel.shared.readIncomingGif, promptText })
    if (!ev._scratch.awakeDelta && !ev._scratch.contextBatch) await appendHistory(ev)
  }, { order: 50, pluginId: 'kernel:context' })

  pipeline.use('before-turn', ev => {
    if (ev.stopped || !ev.wake) return
    if (ev.wake.kind !== 'proactive' || !ev.isGroup || allowedInGroup(ev.chatKey, 'experience')) {
      preferences.apply(ev, promptText, runtime.plugins?.commands !== false && runtime.pluginConfig?.commands?.enabled !== false)
    }
    const hint = webLookupHint(ev.rawText || ev.text || '')
    if (hint) ev.hint.push(hint)
  }, { order: 25, pluginId: 'kernel:web-lookup' })

  registerNativeTools({ ctx, kernel, prefix, turnOfSession, getRuntime: () => runtime })

  const turns = createTurnLifecycle(kernel, prefix, () => runtime)
  const { holdTurnSession, holdActiveTurn, bindTurnHooks, pushPendingTurn, removePendingTurn, hasPendingTurn, runningSessions } = turns
  // 重启前读真实活动。入站、批次和主动准备可能嵌套，处理阶段只报告有无。
  let handling = 0
  const trackWork = fn => async (...args) => {
    handling++
    try { return await fn(...args) } finally { handling-- }
  }
  kernel.workCounts = () => ({
    ...turns.workCounts(), processing: Number(handling > 0 || Boolean(kernel.shared.watchRunning?.()
      || kernel.shared.chatTasks?.draw?.reviewing?.()
      || kernel.shared.qzoneDesk?.running?.() || kernel.shared.longMemory?.running?.())),
    batches: pacing.pendingBatches() + conversation.pendingBatches(),
  })

  // ── 入站：一条消息走完全部阶段，末端交给 agent ───────────────
  const runTurn = async (ev, { onSubmitting, cancelled = () => false } = {}) => {
    if (!ev.wake) return
    const items = ev._scratch.batchEvents || [ev]
    for (const item of items) {
      const start = item.hint.length
      kernel.shared.appendTimeHint?.(item, item === items[0])
      if (item.wake?.kind === 'proactive' && item.hint.length > start) item._scratch.proactiveClockIndex = start
    }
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
    if (ev._scratch.privateInput) turnCtx._privateInput = ev._scratch.privateInput
    turnCtx._traceIds = items.map(item => item._scratch.traceId).filter(Boolean)
    turnCtx._inputFrames = ev.imageParts?.length ?? 0
    if (items.some(item => item._scratch.voiceQuote)) {
      turnCtx.voiceQuotes = items.map(item => item._scratch.voiceQuote).filter(Boolean)
    }
    if (turnCtx._inputFrames) turnCtx.imageDetails = items.flatMap(item => item._scratch.imageDetails || [])
    turnCtx.senderQq = Number(ev.sender?.qq) || 0
    turnCtx._awakeSourceEvents = ev._scratch.awakeSourceEvents || sourceSnapshots(items)
    turnCtx._receivedAt = items.reduce((at, item) => Math.min(at, item._scratch.receivedAt ?? at), Date.now())
    turnCtx._onConsumed = items.flatMap((item, index) => {
      const seed = turnCtx._awakeSourceEvents?.[index]?._scratch?.turnExtras
      const extras = item._scratch.turnExtras
      return (item._scratch.onConsumed || []).map(effect => () => {
        effect(turnCtx.sessionId)
        if (seed && extras) {
          seed.awakeRecallShown = extras.awakeRecallShown
          seed.awakeRecallReinforced = extras.awakeRecallReinforced
        }
      })
    })
    turnCtx.quoteAfterMsgs = Number(runtime.outbound?.quoteAfterMsgs ?? 3)
    // 引用锚：入站事件自带 message_id，记下来；活到这一轮的 DSH turn/end
    turnCtx._hasAnchor = !['proactive', 'welcome', 'alarm'].includes(ev.wake.kind)
    turnCtx.isGroup = ev.isGroup
    turnCtx.groupId = ev.isGroup ? Number(ev.groupId) || null : null
    if (ev.isGroup && ev.wake.kind === 'proactive' && ev.historyBlock && ev.historyBlock === ev._scratch.proactiveLines?.block) {
      turnCtx._reactionBatch = reactions.batch(ev.chatKey, ev._scratch.proactiveLines.primary, ev.wake.reason)
    } else if (turnCtx._hasAnchor && wakePlugin?.cfg.activePoke !== false) {
      turnCtx._reactionBatch = reactions.batch(ev.chatKey, items)
    }
    turnCtx.subType = String(ev.subType || '')
    // 本轮参与者（谁说的话进了这一轮）。顺序有意义：**被它回复/被引用的那个人排最前**。
    // 2026-11-25：原来只按合批顺序去重，于是"合批里混进别人"时，conversation-window 可能先给别人开窗。
    // 字段来源与 gate-wake 的 quotedSenderOf 保持一致（同一个事实别读两遍、更别自己发明字段）。
    {
      const all = [...new Set(items.map((e) => String(e.sender?.qq || '')).filter(Boolean))]
      if (turnCtx._hasAnchor && ev.isGroup) {
        turnCtx._replyAuthors = new Map(items.filter(e => e.messageId != null && e.sender?.qq)
          .map(e => [String(e.messageId), String(e.sender.qq)]))
      }
      const quoted = ev.quotedSenderQq ?? ev.quotedSenderId ?? ev._scratch?.quote?.senderId
      const focus = quoted != null && String(quoted) ? String(quoted) : String(ev.sender?.qq || '')
      turnCtx.participants = focus && all.includes(focus)
        ? [focus, ...all.filter((q) => q !== focus)]
        : all
    }
    turnCtx._turnStarted = false
    if (turnCtx._hasAnchor) state.markTurnAnchor(ev.chatKey, ev.messageId)

    let sessionId = ''
    try {
      sessionId = ev._scratch.sessionOverride || await dsh.ensureSession(ev.chatKey, ev.sender?.name || '')
      const submit = async (sid) => {
        if (cancelled()) throw new Error('等待回复已取消')
        if (ev.wake.kind === 'proactive' && (pacing.pause.paused(ev.chatKey)
          || (!ev.isGroup && ev._scratch.ownerPrivate !== isMasterPrivate(ev.chatKey, kernel.adminQq))
          || (ev.isGroup && !pacing.groupProactiveAllowed(ev.groupId, ev.wake.reason)))) {
          replyTrace.mark(turnCtx._traceIds, 'suppressed', 'proactive_suppressed')
          return false
        }
        turnCtx.sessionId = sid
        kernel.shared.personaRefresh?.prepareSession(sid, ev)
        turnCtx._personaHinted = Boolean(ev._scratch.personaRefreshHint)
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
        const finishOffer = ev.isGroup && preferences.video(ev.chatKey) !== 'off' && allowedInGroup(ev.chatKey, 'experience') ? proactiveContext.offer(ev, preferences) : null
        try {
          if (proactiveContext.duplicate(ev, turnCtx)) {
            finishOffer?.(false)
            replyTrace.mark(turnCtx._traceIds, 'suppressed', 'proactive_suppressed')
            log.info('[主动接话] 同群上轮已正常结束，材料完全一致，跳过本次模型请求')
            return false
          }
          turnCtx.promptText = buildBatchPrompt(items, { greeted: greetedSessions.has(sid), promptText, toolPolicy: runtime.toolPolicy })
          replyTrace.context(turnCtx._traceIds, items, ev.imageParts)
          if (ev.wake.kind === 'proactive') log.info('[主动接话] 候选入站 → 交模型判断接不接')
          onSubmitting?.()
          pushPendingTurn(sid, turnCtx)
          // 先挂到 pending 再交接，宿主可能在 prompt 返回前就消费输入。
          for (const item of items) finishPrivateInput(item)
          await dsh.prompt(sid, turnCtx.promptText, ev.imageParts, {
            requestId: turnCtx.requestId, mode: turnCtx.deliveryMode, cancelled,
            // 宿主降级到纯文本后，图片还没真正交给模型，下一次要允许再看。
            onImageFallback: () => { delete turnCtx._proactiveSample },
            onTextOnly: () => { delete turnCtx.imageDetails },
          })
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
        if (cancelled() || ev._scratch.sessionOverride || !isSessionGone(e) || typeof dsh.forgetSession !== 'function') throw e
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
      if (!turnCtx._turnStarted) {
        removePendingTurn(sessionId, turnCtx)
        if (turnCtx._hasAnchor) state.consumeTurnAnchor(ev.chatKey, ev.messageId)
      }
      if (cancelled()) {
        replyTrace.mark(turnCtx._traceIds, 'skipped', 'skipped')
        return
      }
      replyTrace.mark(turnCtx._traceIds, 'submissionFailed', 'submission_failed')
      log.error(`[对话] ${sessionId ? '提交输入' : '准备会话'}失败 (${ev.chatKey})，请按时间核对宿主日志`)
      if (ev._scratch.awakeReplay) throw e
      // 上游异常可能带私有请求内容或原生提及标记，不能拼进 QQ 消息。
      const text = String(runtime.outbound?.submissionFailureText ?? SUBMISSION_FAILURE_TEXT).trim()
      if (!ev._scratch.silentFailure && text) await deliver(ev.chatKey, text, { turnCtx }).catch(() => {
        log.warn('[对话] 提交失败提示未确认送达')
      })
    }
    // ⚠️ 不能在 finally 里 pop 锚/清上下文：prompt admission 时模型还没跑，
    //    真正的清理在 turn/end 回调（finishRunningTurn）。
  }

  const batches = createBatchSubmitter({ state, getAwake: () => awake, replyTrace, conversation, pacing, pipeline, appendHistory, runTurn })
  const submitBatch = trackWork(batches.submit)
  kernel.shared.cancelPendingReplies = (chat, { reset = false } = {}) => {
    if (reset) {
      forgetMessage(chat)
      kernel.shared.alarms?.forgetQuote(chat)
      kernel.shared.chatTasks?.draw?.cancelReviews?.(chat)
      kernel.shared.longMemory?.clearContext(chat)
      for (const key of chat == null ? state.keys() : [chat]) {
        const scratch = state.get(key)._scratch
        if (!scratch) continue
        delete scratch['media-context:recent']
        delete scratch['video-read:lastSeg']
        delete scratch['kernel:recent-forwards']
        delete scratch['device-time:last']
      }
    }
    return batches.cancelPending(chat)
  }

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
      const base = events.at(-1) ?? { chatKey: meta.chatKey }
      const input = createTurnContext(base)
      const traceIds = events.map(event => event._scratch?.traceId)
        .filter(traceId => Number.isSafeInteger(traceId) && traceId > 0)
      Object.assign(input, { sessionId: meta.sessionId, requestId: meta.requestId, promptText: text,
        awakeEpoch: meta.epoch, awakeBatchId: meta.batchId, wakeKind: 'free-time', isMaster: false,
        senderQq: 0, participants: [], _hasAnchor: false, _turnStarted: false,
        _traceIds: traceIds })
      input._awakeSourceEvents = sourceSnapshots(events)
      input._reactionBatch = reactions.batch(meta.chatKey, events)
      pushPendingTurn(meta.sessionId, input)
      try {
        const images = events.flatMap(event => event.imageParts || [])
        replyTrace.context(traceIds, events, images)
        await dsh.prompt(meta.sessionId, text, images,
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
  ctx.on('agent/assistant-stream', payload => {
    if (payload.frame?.type === 'start') {
      const turn = turnOfSession(payload.agent?.session?.id)
      replyTrace.mark(turn?._traceIds, 'modelStart')
    }
    awake.stream(payload)
  })
  ctx.on('session/event', (session, event) => {
    if (event.type === 'compaction/end' && !event.data?.error) kernel.shared.longMemory?.onCompacted(session?.id)
    turns.noteEvent(session?.id, event, session)
    awake.sessionEvent(session, event)
  })
  ctx.on('agent/pre-step', async (payload, next) => {
    const sid = String(payload.agent?.session?.id || '')
    // 部分宿主没有工具收工接口，阻止收工后多跑一次空推理，保留刚到的真实输入。
    const turn = turnOfSession(sid)
    if (turn?.awakeEpoch && payload.messages?.length === 0) {
      const row = awake.snapshot(sid)
      if (row?.epoch === turn.awakeEpoch && row.reason === 'final') return { kind: 'reject' }
    }
    if (awake.isActive(sid) && !freeTimeEnabled(awake.snapshot(sid).chatKey)) await dsh.cancel(sid, 'disabled')
    return next()
  })

  const { detachedAlarms, runAlarmTurn } = createAlarmTurns({ ctx, kernel, turns, runTurn, promptText, getRuntime: () => runtime })
  const runProactiveTurn = trackWork(createProactiveTurn({ kernel, conversation, proactiveContext, runTurn, getRuntime: () => runtime }))
  const seedPrivateChats = () => seedPrivate({ pacing, state, archive, log,
    archiveDir: path.resolve(dataDir, runtime.archive?.dir || 'logs/qq_chat') })
  const seedGroupChats = () => seedGroups({ pacing, state, onebot, log })
  kernel.seedProactiveBaseline = () => Promise.all([seedPrivateChats(), seedGroupChats()])
  // 首次冷场判断需要本地私聊基线。群历史依赖协议端，单独在后台读取。
  await seedPrivateChats().catch(e => log.warn(`私聊冷场起点读取失败：${e.code || '未知原因'}`))
  pacing.start({
    onProactiveTurn: runProactiveTurn,
    isBusy: (chatKey, sender, merging) => awake.isActive(chatKey) || kernel.activeTurns.has(String(chatKey))
      || hasPendingTurn(String(chatKey)) || (!merging && conversation.hasOpen(chatKey, sender)),
    // 私聊主动接话的「只对好友开口」：好友名单走白名单视图
    friendList: () => onebot.friendList(),
  })

  const lookupQuote = createQuoteLookup()
  onebot.onEvent(trackWork(async (raw) => {
    const t0 = Date.now()
    if (raw?.post_type === 'notice' && (!raw.self_id || Number(raw.self_id) === Number(onebot.selfId))) {
      if (raw.notice_type === 'group_msg_emoji_like') return reactions.notice(raw)
      if (['group_recall', 'friend_recall'].includes(raw.notice_type) && isConfirmedMessageId(raw.message_id)) {
        const chat = raw.group_id ? 'group:' + raw.group_id
          : Number(raw.user_id) === Number(onebot.selfId) ? null : 'private:' + raw.user_id
        forgetMessage(chat, raw.message_id)
      }
    }
    let ev
    try {
      ev = normalizeEvent(raw, onebot.selfId, kernel.adminQq)
    } catch (e) {
      log.warn(`事件归一失败: ${e.message}`)
      return
    }
    if (!ev) return
    // QQ 时间通常只到秒。留档查询另按本地到达时间隔离同秒晚到的插话。
    ev._scratch.receivedAt = t0
    if (!ev.isGroup) replyTrace.trackInbound(ev, t0)
    if (ev.replyToId) {
      ev._scratch.lookupQuote = lookupQuote
      ev._scratch.quotedMessage = awake.state(ev.chatKey)?.pendingQuotes?.get(String(ev.replyToId))
        ?? pacing.pendingQuote(ev.chatKey, ev.replyToId)
    }

    // 同群"本轮期间又插了几条"——出站要靠它决定要不要自动挂引用。
    // ⚠️ 只对真正的消息算：notice（入群/戳一戳…）没有 messageId，算进去会把未答复锚 +1、
    //    让下一轮误挂引用，也会刷新"群活跃"时间干扰主动接话。
    const isNoticeEvent = Boolean(ev._scratch?.notice)
    if (!isNoticeEvent) {
      if (ev.isGroup) proactiveContext.invalidate(ev.chatKey)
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

    const line = isNoticeEvent ? null : state.get(ev.chatKey)
    const epoch = line?.replyEpoch
    if (line && !ev.isGroup && privateObservationEnabled(runtime.toolPolicy)) {
      beginPrivateInput(ev, line)
      const sid = kernel.activeTurns.get(ev.chatKey)?.sessionId
      if (sid != null) replyTrace.toolTrace.arrived(String(sid))
    }
    try {
      await pipeline.run(ev, (wokenEv) => {
        // 同步登记合批和接话资格后，下一条消息即可继续。这里不等模型消费。
        wokenEv._scratch.finishWake?.()
        const traceId = replyTrace.trackInbound(wokenEv, t0)
        if (line?.replyEpoch !== epoch) {
          replyTrace.mark([traceId], 'skipped', 'skipped')
          return
        }
        if (awake.isActive(wokenEv.chatKey)) {
          replyTrace.mark([traceId], 'awakeBuffered', 'awake_buffered')
          awake.capture(wokenEv); return
        }
        replyTrace.mark([traceId], 'waiting', 'waiting_for_batch')
        const { chatKey, sender } = wokenEv
        if (wokenEv.wake.kind === 'followup') return conversation.submit(wokenEv, events => {
          // 首次唤醒尚在合批时，先让原问题进入同一会话的串行队列。
          pacing.flush(chatKey, sender.qq)
          return submitBatch(events)
        })
        // 同一个人先补充再明确叫我时，补充不能被后来的呼叫抢先。
        const earlier = wokenEv.isGroup && conversation.pendingBatches() ? conversation.flush(chatKey, sender.qq) : null
        const sent = pacing.submit(wokenEv, e => submitBatch(e._scratch.batchEvents || [e]))
        // 定时合批会在当前回调返回之后提交，由批次负责释放。
        if (wokenEv._scratch.privateInput) wokenEv._scratch.privateInput.batched = true
        // 先按原有窗口算本条合批时间，再立即开窗。无需等候模型回复。
        conversation.noteWake(wokenEv)
        return earlier ? Promise.all([earlier, sent]) : sent
      }, { prepare: false })
      // 主动接话在 consider 内统一检查开关、自由时间、接话窗口和运行中的回合。
      if (!ev.wake && !ev.stopped) pacing.consider(ev)
    } catch (e) {
      replyTrace.mark([replyTrace.trackInbound(ev, t0)], 'ingressFailed', 'ingress_failed')
      log.error(`入站处理异常 (${ev.chatKey}): ${e.stack || e.message}`)
    } finally {
      if (!ev._scratch.privateInput?.batched) finishPrivateInput(ev)
      ev._scratch.finishWake?.()
      replyTrace.finishInbound(ev, t0, runtime.pluginConfig?.['gate-wake']?.countUnwokenGroups === true)
      if (ev._scratch.traceId) log.debug(`入站 ${ev.chatKey} 用时 ${Date.now() - t0}ms wake=${ev.wake?.kind ?? 'none'} stopped=${ev.stopped}`)
    }
  }))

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
    if (privateObservationEnabled(runtime.toolPolicy) && !privateObservationEnabled(next.toolPolicy)) {
      replyTrace.toolTrace.pauseObservation()
    }
    // 策略和本轮文案由装配点现读。仅调整这些值时不清窗口、已排队的补充或记忆去重。
    const liveEdit = wasReady && !pending
      && (!isDeepStrictEqual(runtime.toolPolicy, next.toolPolicy) || !isDeepStrictEqual(runtime.promptTexts, next.promptTexts))
      && isDeepStrictEqual({ ...runtime, toolPolicy: next.toolPolicy, promptTexts: next.promptTexts }, next)
    if (liveEdit) {
      runtime.toolPolicy = next.toolPolicy
      runtime.promptTexts = next.promptTexts
      if (nextRaw !== undefined) raw = nextRaw
      return reloadResult()
    }
    configReady = !pending
    kernel.configReady = configReady
    if (pending) {
      log.warn('配置仍缺 adminQq：已先热应用其余配置（待配置模式），暂不连接 OneBot 协议端；'
        + '填好主人 QQ 后保存会自动连接。')
    }
    // 只在账号、授权范围或对应缓存策略变化时失效，改音色仍可重演刚才的台词。
    const accountChanged = pending || next.adminQq !== runtime.adminQq || !isDeepStrictEqual(next.onebot, runtime.onebot)
    if (accountChanged) kernel.shared.alarms?.forgetQuote()
    if (accountChanged || !isDeepStrictEqual(next.groupBehavior, runtime.groupBehavior)) forgetMessage()
    else {
      const voice = next.pluginConfig?.voice
      if (next.plugins?.voice === false || voice?.ttsEnabled !== true
        || voice.ttsQuoteMinutes !== runtime.pluginConfig?.voice?.ttsQuoteMinutes) kernel.shared.forgetVoiceLines?.()
      const stickers = next.pluginConfig?.stickers
      if (next.plugins?.stickers === false || stickers?.enabled === false || stickers?.groupReactions === false
        || !isDeepStrictEqual(next.pluginConfig?.['gate-wake'], runtime.pluginConfig?.['gate-wake'])) reactions.forget()
    }
    runtime = next
    if (nextRaw !== undefined) raw = nextRaw
    // 配置里没写 preset（或被清空）时，若内置 qq-chat 可用就自动补上（幂等）
    await syncPresetDefault()
    kernel.adminQq = Number(runtime.adminQq) || 0
    // 子插件配置原地同步（保持对象身份 → 插件 setup 时捕获的 bot.cfg 引用继续有效）
    for (const entry of discovered) {
      const nextCfg = buildPluginCfg(entry.plugin, runtime, dataDir, log)
      replaceInPlace(entry.cfg, nextCfg)
    }
    mediaCache.scheduleCleanup()
    if (runtime.plugins?.imagegen === false || runtime.pluginConfig?.imagegen?.enabled === false
      || runtime.pluginConfig?.imagegen?.reviewEnabled === false || !promptText('imagegen.review').trim()) {
      kernel.shared.chatTasks?.draw?.cancelReviews?.()
    }
    kernel.shared.videoWanderReload?.()
    refreshKeywordTable()
    refreshPluginDefs()
    await Promise.all(awake.snapshot().filter(row => row.active && !freeTimeEnabled(row.chatKey))
      .map(row => dsh.cancel(row.sessionId, 'disabled')))
    pacing.apply(runtime.pacing)
    proactiveContext.invalidate()
    conversation.clear()
    kernel.shared.longMemory?.clearContext()
    deliver.configure(deliveryOptions())
    replaceInPlace(archiveCfg, runtime.archive || {})
    onebot.applyConfig?.(runtime.onebot)
    // 工作区路径/名称可能被改过：按新值创建或复用（幂等），再让驱动绑到它
    const wsInfo = await ensureQqWorkspace({ quiet: true })
    await dsh.applyConfig?.({
      sessionsFile: runtime.dsh.sessionsFile,
      workspacePath: runtime.dsh.qqWorkspacePath,
      workspaceId: wsInfo?.id || '',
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
    return reloadResult(pending, errs)
  }
  function reloadResult(pending = false, errs = []) {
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
    onebot.connect().then(seedGroupChats, e => log.error(`OneBot 连接失败: ${e.message}`))
      .catch(e => log.warn(`群冷场起点读取失败：${e.code || '未知原因'}`))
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
    turns.close()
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
