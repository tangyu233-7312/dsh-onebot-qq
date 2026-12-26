/**
 * plugins/long-memory/index.js — 长期记忆（id: 'long-memory'，order: 46）
 *
 * 一句话：**它记得住人**，不靠压缩、不靠 dcp、不靠任何外部插件。
 *
 * 和「短期记忆」的分界（命名就来自这条）：
 *   · 短期 = DSH 自带的会话窗口（同一个 QQ 会话里最近几十条）。会话一换 / 被压缩，它就没了；
 *   · 长期 = 这个插件。**存盘**的事件库 + 按相关/新鲜/重要打分后每轮现查现注入，
 *     换会话、重启、隔一个月回来，该想起的还能想起来。
 *
 * 四条纪律（改之前先读）：
 *   ① **每轮现算**：`before-turn` 里重新检索；持续模式只省略当前代次已经展示的同版内容。
 *      旧实现把“提示过没”记在会话状态里，换个会话就全丢 —— 那是它在别人机器上“等于没有”的主因。
 *   ② **注入必须带保护前缀**：记忆正文进 `ev.hint`，模型只会当成“系统信息、非用户发言”。
 *      不加前缀，模型会把记忆当成群友说的话（旧插件 2026-10-30 踩过）。
 *   ③ **隐私按作用域硬隔离**：群聊只查本群、私聊只查本人。跨作用域检索**不可能**发生（先过滤再打分）。
 *   ④ **任何失败都不许影响聊天**：检索/整理/记账全部 try/catch，失败只写一行日志。
 *
 * 读取与存储不依赖 dcp、向量库或旧 group-memory；整理按配置使用宿主会话模型或独立 API。
 */
import path from 'node:path'
import { resolveDataPath } from '../../platform/paths.js'
import { createStore } from './store.js'
import { createCorrections } from './corrections.js'
import { pendingConflicts } from './conflicts.js'
import { memoryDeadline, resolveDeadlines } from './deadlines.js'
import { createOrganizer, DEFAULT_ORGANIZE_PROMPT } from './organize.js'
import { DECAY_DEFAULTS, rankMemories, buildInjection, userMentionsMemory, effectiveImportance, isForgettable, scoreMemory, agoText, hasTopic } from './decay.js'
import { validity, dateOf, referenceAt } from './validity.js'
import { chatComplete, normalizeLlmConfig } from './relay.js'

/** 记忆库默认目录（相对数据目录，与其它状态文件同处一地）。 */
const DEFAULT_DIR = 'long-memory'
/** 占位模板（控制台「恢复默认」用；真值在 configSchema.default）。 */
export { DEFAULT_ORGANIZE_PROMPT }

const num = (v, d, min, max) => {
  const n = Number(v)
  const base = Number.isFinite(n) ? n : d
  return Math.max(min, Math.min(max, base))
}

/**
 * 整理接口的配置从哪取（**唯一入口**，别处不要再自己拼）。
 *
 * 历史坑（2026-11-10）：同一个插件的接口字段曾经两处各读各的 ——
 * `status()` 读拍平的 `cfg.llmBaseUrl`（对），`testLlm()` / `/memory status` 读嵌套的 `cfg.llm`（错，永远是空），
 * 结果状态灯说「未配置」、而用户明明填了。现在统一走这里：**扁平键优先**，老配置里的嵌套 `llm` 兜底。
 */
function llmConfigOf(cfg = {}) {
  const nested = (cfg && typeof cfg.llm === 'object' && cfg.llm) || {}
  const pick = (k) => {
    const flat = cfg ? cfg[k] : undefined
    return String(flat !== undefined && flat !== null && flat !== '' ? flat : (nested[k] || ''))
  }
  return {
    protocol: pick('llmProtocol') || 'openai-chat',
    baseUrl: pick('llmBaseUrl'),
    model: pick('llmModel'),
    apiKey: pick('llmApiKey'),
    reasoningEffort: pick('llmReasoningEffort'),
  }
}

// 控制台状态灯也会调这里（测试与「记忆」页顶部都要用），所以导出。
export { llmConfigOf }

export default {
  id: 'long-memory',
  provides: ['longMemory'],
  optional: { alarms: '闹钟服务不可用，普通记忆仍可用，已关联的约定只供历史查询' },
  title: '长期记忆',
  order: 46,
  description: '存盘的长期记忆：自动提炼要点、按相关/新鲜/重要打分、每轮注入；不依赖压缩插件。',

  configSchema: {
    // ── ① 状态（纯说明块：现算，不落盘）───────────────────────────────
    statusInfo: {
      type: 'info', group: '记忆', label: '现状', text: (kernel) => {
        const fn = kernel?.shared?.longMemory?.status
        if (typeof fn !== 'function') return '长期记忆插件没加载（看「子插件」页有没有加载失败）。'
        try {
          const s = fn()
          const n = s.llm || {}
          // 状态灯不再只看一个布尔：把「地址 / 模型 / Key」三项**各自读到的值**说清楚，
          // 这样「填了但没读到」和「根本没填」一眼能分开（2026-11-10 就是栽在分不清这两者）。
          const filled = n.filled || {}
          const lamp = (ok) => (ok ? '✅' : '❌')
          const detail = `地址 ${lamp(filled.baseUrl)} 模型 ${lamp(filled.model)} Key ${lamp(filled.apiKey)}`
          const org = s.organize || {}
          const orgText = org.at
            ? `${new Date(org.at).toLocaleString()}${org.ok === false ? '（失败）' : ''}`
            : '还没跑过'
          return [
            `已记 ${s.entries} 条（已遗忘 ${s.forgotten} 条，可找回）｜范围：${s.scopeSummary || '—'}`,
            n.configured
              ? `整理接口：✅ 已配置（${n.model || '未填模型'}）｜${detail}`
            : `独立整理接口：❌ 未配置（${detail}${(n.missing || []).length ? `，缺 ${n.missing.join(' / ')}` : ''}）`
              + (cfg.useSessionModel !== false
                ? ' —— 会话模型仍会尝试；独立接口未配置时，会话模型失败后没有备用'
                : ' —— 优先使用会话模型已关闭，自动整理需要配置独立接口'),
            `上次整理：${orgText}` + (org.error ? `｜原因：${String(org.error).slice(0, 90)}` : ''),
            `目录：${s.dir}`,
          ].join('\n')
        } catch (e) {
          return `读取状态失败：${e?.message || e}`
        }
      },
    },

    // ── ② 存储范围 ────────────────────────────────────────────────────
    privateAll: {
      type: 'bool', default: true, group: '记忆', section: '存储范围',
      label: '记所有私聊',
      hint: '下面「只记这些 QQ」非空时始终只记名单内的人；名单为空时，开：记所有私聊，关：不记私聊。记忆按 QQ 分开存，互相看不到。',
    },
    privateInclude: {
      type: 'group', default: [], group: '记忆', section: '存储范围',
      label: '只记这些 QQ',
      hint: '一行一个 QQ 号。非空名单始终优先，只记名单内私聊；留空时由「记所有私聊」开关决定。',
    },
    groupsMode: {
      type: 'enum', default: 'none', group: '记忆', section: '存储范围',
      label: '群聊记忆',
      options: [
        { value: 'none', label: '不记任何群（默认）' },
        { value: 'list', label: '只记下面列出的群' },
        { value: 'all', label: '记所有群' },
      ],
      hint: '群聊里人多消息杂，默认不记。要记就选「只记下面列出的群」填群号——填群号后在它的群记忆里能查到。',
    },
    groupsInclude: {
      type: 'group', default: [], group: '记忆', section: '存储范围',
      label: '要记的群号',
      hint: '「群聊记忆 = 只记下面列出的群」时生效。一行一个群号。',
    },

    // ── ③ 整理模型（照生图那套：接口 + 模型 + Key，可测）──────────────
    // ⚠️ 这五项必须显式写 `configPath`（2026-11-10 踩过）：
    //    控制台存子插件字段的默认路径是 `pluginConfig.<插件id>.<字段>`，而**读**的时候插件这里是
    //    `bot.cfg.llmBaseUrl`（内核 buildPluginCfg 拍平的）。不写 configPath 就会出现
    //    「控制台显示填了、插件里全是空」——状态灯一路报「未配置」，实际是存了个插件读不到的位置。
    llmProtocol: {
      type: 'enum', default: 'openai-chat', group: '记忆', section: '整理模型',
      configPath: ['pluginConfig', 'long-memory', 'llmProtocol'],
      label: '接口协议',
      options: [
        { value: 'openai-chat', label: 'OpenAI 兼容（chat/completions）' },
        { value: 'openai-completions', label: 'OpenAI 兼容（completions 别名）' },
      ],
      hint: '绝大多数中转站/官方都选第一个。',
    },
    useSessionModel: {
      type: 'bool', default: true, group: '记忆', section: '整理模型',
      configPath: ['pluginConfig', 'long-memory', 'useSessionModel'],
      label: '优先使用会话模型',
      hint: '开：先用该 QQ/群对应会话当前选择的模型；调用失败或输出格式不对时，再用下方通用独立整理接口。不会尝试 DSH 其他默认模型。关：只用下方独立整理接口。',
    },
    llmBaseUrl: {
      type: 'str', default: '', group: '记忆', section: '整理模型',
      configPath: ['pluginConfig', 'long-memory', 'llmBaseUrl'],
      label: 'API 地址（填到 /v1）',
      hint: '例：https://api.example.com/v1 。和生图用的是同一套填写口径。',
    },
    llmModel: {
      type: 'str', default: '', group: '记忆', section: '整理模型',
      configPath: ['pluginConfig', 'long-memory', 'llmModel'],
      label: '模型',
      hint: '独立整理接口在会话模型调用失败或输出格式不对时作为备用；接口配置对所有 QQ/群通用。',
    },
    llmApiKey: {
      type: 'str', default: '', secret: true, group: '记忆', section: '整理模型',
      configPath: ['pluginConfig', 'long-memory', 'llmApiKey'],
      label: 'API Key',
      hint: '只存在实例配置里，控制台只回显掩码。启用「优先使用会话模型」时可留空；会话模型失败后，独立整理 API 才会作为备用。',
    },
    llmReasoningEffort: {
      type: 'enum', default: '', group: '记忆', section: '整理模型',
      configPath: ['pluginConfig', 'long-memory', 'llmReasoningEffort'],
      label: '思考强度',
      options: [
        { value: '', label: '不指定（跟随接口默认）' },
        { value: 'low', label: 'low（省）' },
        { value: 'medium', label: 'medium' },
        { value: 'high', label: 'high（贵）' },
      ],
      hint: '多数整理模型不需要开思考；不填最省。',
    },
    organizePrompt: {
      type: 'text', default: DEFAULT_ORGANIZE_PROMPT, group: '记忆', section: '整理模型',
      label: '整理提示词',
      hint: '决定「记什么、怎么写、怎么打分」。占位符：{transcript}（聊天正文）、{maxMemories}、{scopeLabel}。改完下一轮生效。',
    },

    // ── ④ 高级参数（默认折叠）─────────────────────────────────────────
    enabled: {
      type: 'bool', default: true, group: '记忆', section: '开关',
      label: '长期记忆',
      hint: '总开关。关：不注入、不自动整理（已有记忆原样保留，可以随时再打开）。',
    },
    injectEnabled: {
      type: 'bool', default: true, group: '记忆', section: '开关',
      label: '每轮注入相关记忆',
      hint: '关：不再往对话里塞记忆（省 token、也不想它主动提旧事时关）。',
    },
    autoOrganize: {
      type: 'bool', default: true, group: '记忆', section: '开关',
      label: '定时自动整理',
      hint: '开：每隔一段时间自动把新聊天提炼成记忆。关：只在你点「立刻整理」或它自己调 remember 时写入。',
    },
    dir: {
      type: 'str', default: DEFAULT_DIR, group: '记忆', section: '存储',
      label: '记忆目录',
      hint: '相对路径按数据目录解析。改目录不会自动搬家（旧库留在原处）。',
    },
    organizeIntervalMin: {
      type: 'int', default: 30, min: 5, max: 1440, step: 5, unit: '分钟', group: '记忆', section: '节奏',
      label: '整理间隔',
      hint: '多久检查一次「有没有值得记的新消息」。检查本身不花 token，只有真有新消息才调模型。',
    },
    minNewMessages: {
      type: 'int', default: 8, min: 1, max: 200, step: 1, unit: '条', group: '记忆', section: '节奏',
      label: '至少攒够几条才整理',
      hint: '某个会话自上次整理后，对方说的话少于这个数就跳过（省 token）。',
    },
    maxMessagesPerRound: {
      type: 'int', default: 120, min: 10, max: 2000, step: 10, unit: '条', group: '记忆', section: '节奏',
      label: '单次最多喂几条',
      hint: '一次整理最多选择最近多少条新聊天；超出消息数或正文预算的更早内容可能省略，不承诺后续逐批补齐。实际纳入范围和省略数量见整理结果。',
    },
    maxCharsPerRound: {
      type: 'int', default: 6000, min: 500, max: 60000, step: 500, unit: '字', group: '记忆', section: '节奏',
      label: '单次正文上限',
      hint: '喂给模型的聊天正文最多多少字（超出从最早的开始丢）。',
    },
    minAutoImportance: {
      type: 'float', default: 0.6, min: 0, max: 1, step: 0.05, group: '记忆', section: '整理',
      label: '自动整理最低重要性',
      hint: '低于此分不新增。无明确期限的经历和情绪额外提高 0.15，最高为 1。引用对方明确要求记住的消息和手动记忆不受此限。',
    },
    maxMemoriesPerRound: {
      type: 'int', default: 5, min: 1, max: 20, step: 1, unit: '条', group: '记忆', section: '整理',
      label: '单次最多产出几条记忆',
      hint: '群聊一天几十条有价值的信息，别只记一条；但也别让模型记成流水账。',
    },
    maxCharsPerMemory: {
      type: 'int', default: 240, min: 40, max: 800, step: 20, unit: '字', group: '记忆', section: '整理',
      label: '单条记忆长度上限',
      hint: '超过就截断（多半说明模型把整段聊天抄回来了）。',
    },
    topK: {
      type: 'int', default: 5, min: 1, max: 20, step: 1, unit: '条', group: '记忆', section: '检索',
      label: '每轮最多注入几条',
      hint: '打分后取前 N 条拼进提示词（照公示的 5 条）。',
    },
    injectMaxChars: {
      type: 'int', default: 600, min: 80, max: 4000, step: 50, unit: '字', group: '记忆', section: '检索',
      label: '注入总字数上限',
      hint: '整个记忆块的硬上限，超了从低分的开始丢。',
    },
    recallContextLines: {
      type: 'int', default: 3, min: 0, max: 20, step: 1, unit: '行', group: '记忆', section: '检索',
      label: '检索时额外参考几行上文',
      hint: '除了本轮这句话，再从群聊上文里取几行一起当查询词（0 = 只看本轮这句）。',
    },
    episodeDays: {
      type: 'int', default: 3, min: 1, max: 30, step: 1, unit: '天', group: '记忆', section: '遗忘',
      label: '短期记录自动引用天数',
      hint: '自动整理的短期记录、普通经历、情绪和低分琐事，超过此时间只供回顾。明确的日期和期限优先。',
    },
    planReviewDays: {
      type: 'int', default: 14, min: 1, max: 365, step: 1, unit: '天', group: '记忆', section: '遗忘',
      label: '无期限计划确认间隔',
      hint: '自动整理的计划和约定一直没有后续确认，超过此时间后转入历史，不再当作待办。',
    },
    graceDays: {
      type: 'int', default: DECAY_DEFAULTS.graceDays, min: 0, max: 90, step: 1, unit: '天', group: '记忆', section: '遗忘',
      label: '宽限天数',
      hint: '刚记下的头几天不掉清晰度。对方在当前消息里重提这件事并被识别时重新计时。',
    },
    halfLifeDays: {
      type: 'int', default: DECAY_DEFAULTS.halfLifeDays, min: 2, max: 365, step: 1, unit: '天', group: '记忆', section: '遗忘',
      label: '半衰期',
      hint: '宽限期过后，清晰度每过这么多天减半（重要的事自动慢一些）。',
    },
    forgetThreshold: {
      type: 'float', default: 0.2, min: 0, max: 0.9, step: 0.05, group: '记忆', section: '遗忘',
      label: '遗忘阈值',
      hint: '清晰度低于这个值就「忘掉」（软删除，可在记忆库找回）。0 = 永不遗忘。',
    },
    weightRelevance: {
      type: 'float', default: DECAY_DEFAULTS.weightRelevance, min: 0, max: 1, step: 0.05, group: '记忆', section: '打分',
      label: '相关性权重',
      hint: '综合分 = 相关 × 它 + 新鲜 × 下一条 + 重要 × 再下一条。默认 0.60 / 0.20 / 0.15。',
    },
    weightFresh: {
      type: 'float', default: 0.2, min: 0, max: 1, step: 0.05, group: '记忆', section: '打分',
      label: '新鲜度权重',
      hint: '越新记的/越近被想起的分越高。它和下面「重要性权重」一起调：调大 = 更爱提最近的事。',
    },
    weightImportance: {
      type: 'float', default: 0.15, min: 0, max: 1, step: 0.05, group: '记忆', section: '打分',
      label: '重要性权重',
      hint: '模型打分高的（承诺、关键转折）分越高。调大 = 更爱提它觉得重要的事，哪怕和当下话题关系不大。',
    },
    toolRemember: {
      type: 'bool', default: true, group: '记忆', section: '工具', restartRequired: true,
      label: '允许它自己记（remember 工具）',
      hint: '开：对方说「记住这件事」时它能直接写一条。关：只靠定时整理。',
    },
    toolRecall: {
      type: 'bool', default: true, group: '记忆', section: '工具', restartRequired: true,
      label: '允许它自己翻记忆（recall_memory 工具）',
      hint: '开：它想不起来细节时可以主动查。关：只吃每轮自动注入的那几条。',
    },
  },

  setup(bot) {
    const log = bot.log || console
    const cfgOf = () => (bot.cfg && typeof bot.cfg === 'object' ? bot.cfg : {})
    const dataDirOf = () => String(bot.core?.dataDir || '.')
    const on = () => cfgOf().enabled !== false

    const store = createStore({ dir: resolveDataPath(String(cfgOf().dir || DEFAULT_DIR), dataDirOf()), log })
    const archiveDirOf = () => String(bot.core?.archive?.dir || '').trim() || path.join(dataDirOf(), 'logs', 'qq_chat')
    const adminQq = () => String(bot.core?.adminQq || '')

    // ── 作用域 / 隔离 ───────────────────────────────────────────────────
    const groupMode = key => key?.startsWith('group:') ? bot.groupBehavior?.(key.slice(6))?.memory : undefined
    const autoAllowed = key => on() && scopeAllowed(key) && groupMode(key) !== 'manual'

    /** 群覆盖只能收紧存储范围，不向群开放全局未允许的记忆。 */
    function scopeAllowed(chatKey) {
      const key = String(chatKey || '')
      if (!/^(group|private):\d{4,12}$/.test(key)) return false
      const cfg = cfgOf()
      if (key.startsWith('private:')) {
        const listed = (Array.isArray(cfg.privateInclude) ? cfg.privateInclude : []).map(String).filter(Boolean)
        if (listed.length) return listed.includes(key.slice('private:'.length))
        return cfg.privateAll !== false
      }
      if (groupMode(key) === 'off') return false
      const mode = String(cfg.groupsMode || 'none')
      if (mode === 'all') return true
      if (mode === 'list') return (Array.isArray(cfg.groupsInclude) ? cfg.groupsInclude : []).map(String).includes(key.slice('group:'.length))
      return false
    }

    const decayOpts = (now = Date.now()) => {
      const cfg = cfgOf()
      return {
        now,
        episodeDays: num(cfg.episodeDays, 3, 1, 30),
        planReviewDays: num(cfg.planReviewDays, 14, 1, 365),
        graceDays: num(cfg.graceDays, DECAY_DEFAULTS.graceDays, 0, 90),
        halfLifeDays: num(cfg.halfLifeDays, DECAY_DEFAULTS.halfLifeDays, 2, 365),
        forgetThreshold: num(cfg.forgetThreshold, 0.2, 0, 0.9),
        weightRelevance: num(cfg.weightRelevance, DECAY_DEFAULTS.weightRelevance, 0, 1),
        weightFresh: num(cfg.weightFresh, 0.2, 0, 1),
        weightImportance: num(cfg.weightImportance, 0.15, 0, 1),
      }
    }

    /** 把到了遗忘阈值的条目标成“已遗忘”（软删，可恢复）。返回本次忘掉的 id。 */
    function sweepForgotten(now = Date.now()) {
      const o = decayOpts(now)
      if (o.forgetThreshold <= 0) return []
      const gone = []
      for (const m of store.all()) {
        if (Number(m.forgottenAt) > 0) continue
        // 计划本身是历史事件：过时后停止作为待办召回，但仍可在相关话题中查询。
        if (['plan', 'commitment'].includes(String(m.memoryType || '')) || m.dueAt > now) continue
        if (isForgettable(m, o)) {
          try { if (store.forget(m.id, '清晰度低于遗忘阈值')) gone.push(m.id) } catch { /* ignore */ }
        }
      }
      return gone
    }

    /**
     * 检索：只在本作用域里找（先过滤再打分 —— 隔离靠结构，不靠提示词）。
     * @returns {{hits:Array, block:string}}
     */
    function recall(chatKey, { text = '', qqList = [], topK = null, shown, currentOnly = false } = {}) {
      const cfg = cfgOf()
      if (!scopeAllowed(chatKey)) return { hits: [], block: '', included: [] }
      const now = Date.now()
      sweepForgotten(now)
      const o = { ...decayOpts(now), scope: chatKey, text, qqList, currentOnly, topK: topK || num(cfg.topK, 5, 1, 20) }
      const rows = resolveDeadlines(store.all().filter(m => m.scope === chatKey), bot.shared.alarms)
      const conflicts = pendingConflicts(rows.filter(m => !validity(m, o).history))
      const hits = rankMemories(currentOnly ? rows.filter(m => !conflicts.has(m.id)) : rows, o)
      for (const hit of hits) if (conflicts.has(hit.memory.id)) hit.needsConfirmation = true
      const picked = hits.map((h) => h.memory).filter(memory => !(shown instanceof Map) || shown.get(memory.id) !== memoryVersion(memory))
      return { hits, ...buildInjection(picked, { ...o, maxChars: num(cfg.injectMaxChars, 600, 80, 4000),
        // 记忆块抬头（控制台「提示词 → 长期记忆」可改）：传空串 = 不要抬头，别偷偷补默认值
        header: bot.prompt('memory.header') }) }
    }

    // Recall timestamps and counters are bookkeeping, not a new version of the memory content.
    function memoryVersion(memory) {
      return JSON.stringify([memory.text, memory.memoryType, memory.state, memory.dueAt,
        memory.tags, memory.entities, memory.relatedIds, memory.updatedAt, memory.forgottenAt])
    }

    const recentRecalls = []
    function recordRecall(memories, userTurn, via = 'context') {
      if (memories.length) {
        recentRecalls.unshift({ at: Date.now(), scope: memories[0].scope, ids: memories.map(m => m.id), via })
        if (recentRecalls.length > 30) recentRecalls.pop()
      }
      const shown = []
      const options = decayOpts()
      const reinforce = []
      for (const m of memories) {
        if (userTurn?.text && !userTurn.reinforced.has(m.id) && !validity(m, options).history && userMentionsMemory(m, userTurn.text)) reinforce.push(m.id)
        else shown.push(m.id)
      }
      try {
        for (const id of store.reinforce(reinforce)) userTurn.reinforced.add(id)
        store.markRecalled(shown)
      } catch (e) { log.warn?.(`[long-memory] 记账失败: ${e.message}`) }
    }

    function recordAwakeSeed(target, memories, userTurn) {
      const shown = new Map(target.awakeRecallShown || [])
      const state = target.awakeInputState
      for (const memory of memories) {
        const version = memoryVersion(memory)
        shown.set(memory.id, version)
        if (state?.shown instanceof Map) state.shown.set(memory.id, version)
      }
      target.awakeRecallShown = [...shown]
      target.awakeRecallReinforced = [...(userTurn?.reinforced || [])]
      if (state?.reinforced instanceof Set) for (const id of target.awakeRecallReinforced) state.reinforced.add(id)
    }

    // ── 整理器 ──────────────────────────────────────────────────────────
    const organizer = createOrganizer({
      store,
      cfgOf,
      archiveDirOf,
      flushArchive: bot.flushArchive,
      llmOf: () => bot.llm,
      sessionIdOf: (scope) => bot.dsh?.sessionOf?.(scope) || '',
      log: (m) => log.info?.(m),
      inScope: autoAllowed,
    })

    let timer = null
    const armTimer = () => {
      if (timer) { clearInterval(timer); timer = null }
      const cfg = cfgOf()
      if (cfg.autoOrganize === false || !on()) return
      const every = num(cfg.organizeIntervalMin, 30, 5, 1440) * 60000
      timer = setInterval(() => {
        if (!on() || cfgOf().autoOrganize === false) return
        if (organizer.isRunning()) return
        organizer.run({ force: false, reason: 'timer' }).catch((e) => log.warn?.(`[long-memory] 定时整理异常: ${e.message}`))
      }, every)
      timer.unref?.()
      log.info?.(`[long-memory] 定时整理已启动：每 ${Math.round(every / 60000)} 分钟检查一次`)
    }
    // 首启别立刻抢模型：先等一个间隔（重启频繁时尤其重要）
    armTimer()

    // ── 每轮注入（核心）─────────────────────────────────────────────────
    bot.on('before-turn', (ev) => {
      try {
        if (!on()) return
        if (!ev || !ev.wake) return
        if (ev.wake.kind === 'welcome') return
        const chatKey = String(ev.chatKey || '')
        if (!autoAllowed(chatKey)) return
        if (ev._scratch && ev._scratch['long-memory:injected']) return
        const cfg = cfgOf()
        const extras = (ev._scratch.turnExtras ??= {})
        const delta = ev._scratch.awakeDelta ? ev._scratch.awakeMemoryState : null
        const userTurn = (extras.memoryRecallTurn ??= {
          text: ev.wake.kind === 'proactive' ? '' : String(ev.rawText ?? ev.text ?? '').trim(),
          reinforced: delta?.reinforced instanceof Set ? delta.reinforced : new Set(),
        })
        if (cfg.injectEnabled === false || ev.wake.kind === 'alarm') return
        // 私聊主动轮没有新消息。空查询按新鲜度取前几条，会反复把同一段旧事塞进会话。
        if (ev.wake.kind === 'proactive' && (!ev.isGroup || ev.wake.reason === 'silence')) return
        if (ev.wake.kind !== 'proactive' && !hasTopic(ev.text)) return
        const lines = num(cfg.recallContextLines, 3, 0, 20)
        const hist = String(ev.historyBlock || '')
        const tail = lines > 0 ? hist.split('\n').slice(-lines - 1).join('\n') : ''
        const qqList = [String(ev.sender?.qq || ''), adminQq()].filter(Boolean)
        const shown = delta?.shown ?? ev._scratch.contextBatch?.recallShown
        const { hits, block, included } = recall(chatKey, { text: `${ev.text || ''}\n${tail}`, qqList, shown, currentOnly: true })
        if (!block) return
        ev.hint.push(block)
        ev._scratch.memoryCount = included.length
        if (shown instanceof Map) for (const memory of included) shown.set(memory.id, memoryVersion(memory))
        if (typeof delta?.defer === 'function') {
          delta.defer(() => {
            recordRecall(included, userTurn)
            recordAwakeSeed(extras, included, userTurn)
          })
        } else {
          // 普通轮只在宿主实际消费时记账。入队后被取消、跳过、改掉的旧版本都不续期。
          const versions = included.map(m => [m.id, memoryVersion(m)])
          ;(ev._scratch.onConsumed ||= []).push(() => {
            if (!autoAllowed(chatKey)) return
            const rows = resolveDeadlines(versions.map(([id]) => store.get(id)).filter(Boolean), bot.shared.alarms)
            const expected = new Map(versions)
            const valid = rows.filter(m => m.scope === chatKey && !m.forgottenAt && memoryVersion(m) === expected.get(m.id))
            recordRecall(valid, userTurn)
            recordAwakeSeed(extras, valid, userTurn)
          })
        }
        if (ev._scratch) ev._scratch['long-memory:injected'] = true
        log.debug?.(`[long-memory] 注入 ${chatKey}：${hits.length} 条候选，${block.length} 字`)
      } catch (e) {
        log.warn?.(`[long-memory] 注入失败（不影响本轮）: ${e.message}`)
      }
    }, { order: 300 })

    // ── 工具 ────────────────────────────────────────────────────────────
    // 工具名不带前缀：内核会统一加 `mcp__qq__`（见 contracts.js toolPrefix）。
    if (cfgOf().toolRemember !== false) {
      bot.registerTool('remember', {
        description: '只记对方明确要求记住的事、稳定偏好和重要约定。跳过日常琐事、临时进度和自己的推测。'
          + '只记当前聊天的事。短期事项给出期限。未来提醒先成功 set_alarm，再用 alarmId 关联。记忆本身不会发提醒。',
        parameters: {
          text: { type: 'string', required: true, description: '一句话记忆，以「我」的口吻写（≤200 字）' },
          importance: { type: 'number', description: '重要性 0~1：承诺/关键转折 0.85+，稳定喜好/计划 0.6+' },
          type: { type: 'string', description: 'commitment | plan | preference | event | emotion | fact（可省）' },
          ttlMinutes: { type: 'number', description: '临时事项的有效分钟数，正整数，到期后只作历史查询' },
          dueAt: { type: 'string', description: '计划的截止时间，带时区 ISO 格式，与 ttlMinutes、alarmId 三选一' },
          alarmId: { type: 'string', description: '当前聊天已有的待提醒闹钟 ID，跟随改时和取消' },
          recipientQq: { type: 'string', description: '多人合批时关联闹钟的实际请求者' },
          tags: { type: 'string', description: '2~4 个短标签，用逗号或空格分开（可省）' },
        },
        async execute(args) {
          const a = args || {}
          if (!on()) return { ok: false, reason: '长期记忆总开关是关的' }
          const turn = bot.currentTurn?.()
          const scope = String(turn?.chatKey || '')
          if (!scope) return { ok: false, reason: '拿不到当前会话（请重试一次）' }
          if (!scopeAllowed(scope)) return { ok: false, reason: '这个会话不在「存储范围」里，没记' }
          const text = String(a.text || '').replace(/\s+/g, ' ').trim().slice(0, 240)
          if (!text) return { ok: false, reason: 'text 不能为空' }
          const tags = String(a.tags || '').split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean).slice(0, 6)
          const types = ['commitment', 'plan', 'preference', 'event', 'emotion', 'fact']
          let deadline
          try { deadline = memoryDeadline(a, turn, bot.shared.alarms) }
          catch (error) { return { ok: false, reason: error.message } }
          const type = deadline.dueAt ? (a.type === 'commitment' ? 'commitment' : 'plan')
            : types.includes(String(a.type || '')) ? String(a.type) : 'fact'
          const r = store.add({
            key: scope, scope, text, ...deadline,
            importance: Number.isFinite(Number(a.importance)) ? Number(a.importance) : 0.6,
            memoryType: type, tags, origin: 'manual', createdAt: Date.now(),
            sourceKind: 'trigger', sourceMsgIds: turn.triggerMsgId == null ? [] : [turn.triggerMsgId],
          })
          if (!r.ok) return r
          return { ok: true, id: r.id, ...deadline, merged: Boolean(r.merged), hint: r.merged ? '这条之前记过，已合并' : '记住了' }
        },
      })
    }
    // 默认开：只有显式关掉（false）才不注册。热改开关要重启插件才生效 —— 控制台提示里写明。
    if (cfgOf().toolRecall !== false) {
      bot.registerTool('recall_memory', {
        description: '只查询当前聊天。带关键词查询可能返回历史，history 为 true 的记录不可当作近况或待办。',
        parameters: {
          query: { type: 'string', description: '想找什么（可省，省了就按最近被想起的排）' },
          limit: { type: 'number', description: '最多几条（默认 5）' },
        },
        async execute(args) {
          const a = args || {}
          if (!on()) return { ok: false, reason: '长期记忆总开关是关的' }
          const turn = bot.currentTurn?.()
          const scope = String(turn?.chatKey || '')
          if (!scope) return { ok: false, reason: '拿不到当前会话（请重试一次）' }
          if (!scopeAllowed(scope)) return { ok: false, count: 0, items: [], reason: '这个会话不在「存储范围」里' }
          const limit = num(a.limit, 5, 1, 20)
          const query = String(a.query || '').trim()
          if (!query && turn.wakeKind === 'proactive') return { ok: true, count: 0, items: [], note: '主动开口时请提供具体话题' }
          const { hits } = recall(scope, { text: query, qqList: [String(a.qq || adminQq())], topK: limit })
          const options = decayOpts()
          recordRecall(hits.map((hit) => hit.memory), turn.memoryRecallTurn, 'tool')
          recordAwakeSeed(turn, hits.map(hit => hit.memory), turn.memoryRecallTurn)
          return {
            ok: true,
            count: hits.length,
            items: hits.map(({ memory, needsConfirmation, score }) => {
              const status = validity(memory, options)
              const at = referenceAt(memory)
              return {
                text: memory.text, ...status,
                ...(memory.alarmStatus ? { alarmStatus: memory.alarmStatus } : {}),
                ...(needsConfirmation ? { needsConfirmation, note: '同一会话有相反的偏好，请先确认' } : {}),
                ...(memory.state ? { state: status.history && memory.state === 'active' ? 'stale' : memory.state } : {}),
                ...(memory.dueAt ? { dueAt: memory.dueAt, pastDue: memory.dueAt <= options.now } : {}),
                when: `${dateOf(at)}（${agoText(at, options.now)}）`,
                importance: Math.round(Number(memory.importance) * 100) / 100,
                score: Math.round(score * 100) / 100,
              }
            }),
            note: hits.length ? '' : '这里还没有相关记忆',
          }
        },
      })
    }
    bot.registerTool('memory_status', {
      description: '看当前会话的长期记忆概况（记了多少条、最早最晚是什么时候）。不跨群或私聊查询。不需要参数。',
      parameters: {},
      async execute() {
        const turn = bot.currentTurn?.()
        const scope = String(turn?.chatKey || '')
        if (!scope) return { ok: false, reason: '拿不到当前会话（请重试一次）' }
        if (!scopeAllowed(scope)) return { ok: false, total: 0, here: 0, reason: '这个会话不在「存储范围」里' }
        const scoped = store.all().filter((m) => Number(m.forgottenAt) === 0 && m.scope === scope)
        const times = scoped.map((m) => Number(m.createdAt) || 0).filter(Boolean)
        const st = store.statsOrganize()
        return {
          ok: true,
          total: scoped.length,
          here: scoped.length,
          oldest: times.length ? agoText(Math.min(...times)) : '',
          newest: times.length ? agoText(Math.max(...times)) : '',
          lastOrganize: st.lastOrganizeAt ? agoText(st.lastOrganizeAt) : '还没整理过',
          lastError: turn?.isMaster === true && scope === `private:${adminQq()}` ? (st.lastError || '') : '',
        }
      },
    })

    // ── 主人命令 ────────────────────────────────────────────────────────
    const correct = createCorrections({ bot, store, allowed: key => on() && scopeAllowed(key) })
    bot.registerCommand('memory', {
      permission: 'master',
      description: '长期记忆：/memory status | list [N] | forget <id> | restore <id> | organize（群内只管理本群；全局管理请主人私聊）',
      async handler(ev, argv = []) {
        ev.stopped = true
        ev.stopReason = 'long-memory:command'
        const sub = String(argv[0] || 'status').toLowerCase()
        const send = (t) => bot.deliver(ev.chatKey, t)
        if (ev.sender?.isMaster !== true || String(ev.sender.qq) !== adminQq()) return send('这个命令只有主人能用')
        if (groupMode(ev.chatKey) === 'off') return send('本群已关闭长期记忆')
        if (['correct', 'confirm', 'cancel'].includes(sub)) return correct(ev, sub, argv.slice(1))
        const globalAdmin = ev.sender?.isMaster === true && /^\d+$/.test(adminQq()) && ev.chatKey === `private:${adminQq()}`
        const visibleRows = () => store.all().filter(m => globalAdmin || m.scope === ev.chatKey)
        try {
          if (sub === 'status') {
            const all = visibleRows()
            const alive = all.filter((m) => !Number(m.forgottenAt)).length
            const st = store.statsOrganize()
            const n = normalizeLlmConfig(llmConfigOf(cfgOf())) // 与状态灯同一个取值入口，别再各读各的
            const llm = n.missing.length ? `未配（缺 ${n.missing.join('/')}）` : `${n.cfg.model}`
            await send(`长期记忆：${alive} 条（已忘 ${all.length - alive} 条）｜整理接口 ${llm}｜上次整理 ${
              st.lastOrganizeAt ? agoText(st.lastOrganizeAt) : '还没跑过'}${globalAdmin && st.lastError ? `｜上次失败：${st.lastError.slice(0, 60)}` : ''}`)
            return
          }
          if (sub === 'list') {
            const n = num(argv[1], 10, 1, 50)
            const rows = visibleRows().filter((m) => !Number(m.forgottenAt)).sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0)).slice(0, n)
            if (!rows.length) { await send('还没有记忆。'); return }
            await send(rows.map((m) => `${m.id} [${agoText(m.createdAt)}｜${Number(m.importance || 0).toFixed(2)}] ${m.text}`).join('\n'))
            return
          }
          if (sub === 'forget' || sub === 'restore') {
            const id = String(argv[1] || '').trim()
            if (!id) { await send(`用法：/memory ${sub} <id>（id 用 /memory list 看）`); return }
            const row = store.get(id)
            if (!globalAdmin && row?.scope !== ev.chatKey) { await send('当前会话没有这条记忆的管理权限；跨会话管理请在主人私聊操作。'); return }
            const ok = sub === 'forget' ? store.forget(id, '主人手动') : store.restore(id)
            await send(ok ? `已${sub === 'forget' ? '忘掉' : '恢复'} ${id}` : `没找到 ${id}`)
            return
          }
          if (sub === 'organize') {
            if (!globalAdmin) { await send('全局记忆整理请在主人私聊执行。'); return }
            await send('开始整理…（跑完我再说一句）')
            const r = await organizer.run({ force: true, reason: 'manual' })
            await send(`整理完成：${r.scopes} 个会话，新增 ${r.added} 条${r.failed.length ? `，失败 ${r.failed.length}` : ''}`)
            return
          }
          await send('用法：/memory status | list [N] | correct <id> 新正文 | confirm <确认码> | cancel <确认码> | forget <id> | restore <id> | organize')
        } catch (e) {
          await send(`记忆命令出错：${e.message}`)
        }
      },
    })

    // ── 给控制台用的能力（`bot.shared.longMemory`；与旧插件的 shared 槽完全无关）──
    bot.shared.longMemory = {
      running: organizer.isRunning,
      // 空间仅使用当前群允许自动召回的内容，不让旧事件日志绕开权限、修订或期限。
      publicGroupRows() {
        const now = Date.now()
        const options = decayOpts(now)
        const byScope = new Map()
        if (!on() || cfgOf().injectEnabled === false) return byScope
        const allowed = new Map()
        const groups = store.all().filter(row => {
          if (typeof row?.scope !== 'string' || !row.scope.startsWith('group:') || row.forgottenAt) return false
          if (!allowed.has(row.scope)) allowed.set(row.scope, autoAllowed(row.scope))
          return allowed.get(row.scope)
        })
        for (const row of resolveDeadlines(groups, bot.shared.alarms)) {
          if (validity(row, options).history || (!row.dueAt && !row.state && isForgettable(row, options))) continue
          if (!byScope.has(row.scope)) byScope.set(row.scope, [])
          byScope.get(row.scope).push(row)
        }
        for (const [scope, rows] of byScope) {
          const conflicts = pendingConflicts(rows)
          byScope.set(scope, rows.filter(row => !conflicts.has(row.id)).map(({ text, createdAt, lastRecalledAt }) => ({ text, createdAt, lastRecalledAt })))
        }
        return byScope
      },
      resolvedRows: () => resolveDeadlines(store.all(), bot.shared.alarms),
      store,
      recall,
      scopeAllowed,
      decayOpts,
      status() {
        const cfg = cfgOf()
        const all = store.all()
        const alive = all.filter((m) => !Number(m.forgottenAt))
        const byScope = new Map()
        for (const m of alive) byScope.set(m.scope, (byScope.get(m.scope) || 0) + 1)
        const times = alive.map((m) => Number(m.createdAt) || 0).filter(Boolean)
        const st = store.statsOrganize()
        const n = llmConfigOf(cfg)
        const now = Date.now()
        return {
          dir: store.dir,
          recentRecalls: recentRecalls.map(row => ({ ...row, ids: row.ids.filter(id => store.get(id)?.scope === row.scope) })).filter(row => row.ids.length),
          entries: alive.length,
          forgotten: all.length - alive.length,
          scopes: [...byScope].map(([scope, count]) => ({ scope, count })).sort((a, b) => b.count - a.count),
          oldest: times.length ? Math.min(...times) : 0,
          newest: times.length ? Math.max(...times) : 0,
          // llm 的三项：configured / missing 由 normalizeLlmConfig 现算（与 testLlm 同一套口径）；
          // model / baseUrl 回显**插件实际读到**的值（不吃控制台表单），filled 只回布尔、不回明文。
          llm: (() => {
            const norm = normalizeLlmConfig(n)
            return {
              configured: norm.missing.length === 0,
              missing: norm.missing,
              protocol: norm.cfg.protocol,
              model: norm.cfg.model,
              baseUrl: norm.cfg.baseUrl,
              filled: {
                baseUrl: Boolean(String(norm.cfg.baseUrl || '').trim()),
                model: Boolean(String(norm.cfg.model || '').trim()),
                apiKey: Boolean(String(norm.cfg.apiKey || '').trim()),
              },
            }
          })(),
          organize: {
            at: st.lastOrganizeAt,
            ok: st.lastError ? false : undefined,
            result: st.lastResult,
            error: st.lastError,
          },
          running: organizer.isRunning(),
          autoOrganize: cfg.autoOrganize !== false,
          useSessionModel: cfg.useSessionModel !== false,
          injectEnabled: cfg.injectEnabled !== false,
          archiveDir: archiveDirOf(),
          scopeSummary: describeScopes(cfg),
        }
      },
      /** 控制台「预览」：不落库地抽一次，看模型会记成什么。 */
      async preview({ scope = '' } = {}) {
        const target = String(scope || '').trim()
        if (!target) throw new Error('预览需要指定会话（scope，如 private:123456）')
        // 预览不看旧水位：那批消息可能早就整理过了，但用户就是想看“现在会记成什么”
        const r = await organizer.organizeOne({ scope: target, dryRun: true, ignoreWatermark: true })
        return r
      },
      /** 控制台「立刻整理」：可指定单个会话。 */
      async organize({ scope = '', force = true } = {}) {
        const target = String(scope || '').trim()
        if (target) return organizer.organizeOne({ scope: target })
        const r = await organizer.run({ force })
        store.save()
        return r
      },
      /** 接口连通性测试：一条最小请求。 */
      async testLlm() {
        const cfg = cfgOf()
        const r = await chatComplete({
          protocol: cfg.llmProtocol || 'openai-chat',
          baseUrl: cfg.llmBaseUrl || '',
          apiKey: cfg.llmApiKey || '',
          model: cfg.llmModel || '',
          reasoningEffort: cfg.llmReasoningEffort || '',
        }, { prompt: '只回答两个字：能通' })
        // 明确把「缺哪几项」带回控制台：报“接口不通”而不说缺什么，用户只能干瞪眼
        return {
          ok: r.ok, code: r.code || '', reason: r.reason || '', ms: r.ms || 0,
          model: String(cfg.llmModel || ''), text: r.ok ? String(r.text || '').slice(0, 40) : '',
        }
      },
      stats(m) {
        const o = decayOpts()
        return { ...scoreMemory(m, { text: '', qqList: [] }, o), effective: effectiveImportance(m, o) }
      },
    }

    function describeScopes(cfg) {
      const parts = []
      const qqs = (Array.isArray(cfg.privateInclude) ? cfg.privateInclude : []).map(String).filter(Boolean)
      if (qqs.length) parts.push(`私聊只记 ${qqs.length} 个`)
      else if (cfg.privateAll !== false) parts.push('私聊全记')
      else parts.push('私聊不记')
      const mode = String(cfg.groupsMode || 'none')
      if (mode === 'all') parts.push('群聊全记')
      else if (mode === 'list') parts.push(`群聊记 ${(Array.isArray(cfg.groupsInclude) ? cfg.groupsInclude : []).length} 个群`)
      else parts.push('群聊不记')
      return parts.join('｜')
    }

    try { bot.onDispose?.(() => { if (timer) clearInterval(timer) }) } catch { /* 老内核没有 onDispose */ }
    log.info?.(`[long-memory] 已就绪：${store.dir}（${store.size()} 条记忆）`)
  },
}
