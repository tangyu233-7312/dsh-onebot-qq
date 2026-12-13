/**
 * plugins/long-memory/organize.js — 写入侧：读留档 → 调接口提炼 → 落库。
 *
 * 不放进 index.js 的原因：整理是“有状态的长流程”（水位、单飞锁、分批、失败隔离），
 * 和“每轮挂个钩子”的入口逻辑混在一起最难读。这里是纯流程，注入 store / fetch 好测。
 *
 * 四条纪律：
 *   ① **水位按“实际喂给模型的最新一条消息 ts”推进**，不是 Date.now()。
 *      否则整理期间新进来的消息会被当成“已消化”，永久丢失（旧插件踩过这个坑）。
 *   ② **一个作用域一次调用**：绝不把 A 群的话和 B 群的记忆混在一次请求里 —— 隔离靠结构，不靠提示词。
 *   ③ 模型给坏 JSON → 一个字都不写，只记 lastError（控制台可见），下次照常重试。
 *   ④ 单飞：上一轮没跑完，这一轮直接返回 busy（定时器每 30 分钟一次的常见情况）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { stripBom } from '../../platform/atomic.js'
import { chatComplete, parseMemoryJson } from './relay.js'
import { isMemoryControl } from './corrections.js'
import { beijingTime } from '../../platform/device-time.js'
import { dateOf, parseDeadline, referenceAt, validity } from './validity.js'

/** 默认整理提示词（控制台可整段改写；`{scopeLabel}` 之类占位符由 buildPrompt 替换）。 */
export const DEFAULT_ORGANIZE_PROMPT = [
  '你在帮一个 QQ 机器人整理「长期记忆」。下面是它和对方最近的一段聊天记录。',
  '请从中提炼值得长期记住的事。默认输出 JSON 对象，可同时包含 add 和 update；也兼容直接输出 JSON 数组。最多新增 {maxMemories} 条。',
  '',
  '默认不新增，条数是上限。只保留对方明确要求记住的内容、以后仍会影响交流的稳定事实/偏好/边界、关键转折和需要跟进的具体约定。',
  '跳过日常起居、吃喝洗漱、随口见闻、一时情绪、普通进度、寒暄、追问、公共知识和我自己的建议或猜测。一次行为不能当成习惯，别把玩笑当承诺。',
  '每条只写一件有依据的事。时间以每行北京时间为准，把今天、明天、周几换成明确的年月日。日期不确定就保留原意，不能猜。',
  '例如：对方说「我去洗漱了」不记录。「我习惯用文字，不喜欢语音」只记偏好。「明天下午前交材料」是限时计划。',
  '',
  '字段：',
  '- text：这句记忆（不超过 120 字，不许编造，聊天里没说的绝不写）',
  '- importance：0~1。承诺/关键转折 ≥0.85，稳定偏好/计划 ≥0.6，不要为了入库抬分',
  '- lifetime：durable（长期有效）| temporary（过后仅供回顾）| trivial（日常琐事，直接省略）',
  '- type：commitment | plan | preference | event | emotion | fact 之一',
  '- tags：2~4 个短标签（如「面试」「火锅」）',
  '- entities：提到的人，形如 [{"qq":"10086","name":"主人"}]；qq 用聊天记录里的号码，不知道就省掉这项',
  '- relatedIds：与哪条已有记忆确实是同一件事或后续进展；只填下方现有计划 ID，不能因同属一个人就关联',
  '- sourceMsgIds 填支持这条记忆的对方消息编号数组，仅采用时间后方括号内的编号。没有明确依据就不写这条记忆。',
  '- plan/commitment 可加 state：active | completed | cancelled | superseded。任何类型有明确有效期都填 dueAt（带时区的 ISO 时间，只有日期就填 YYYY-MM-DD）。反复发生的习惯不填。',
  '',
  '已有计划状态：{activePlans}',
  '若聊天明确显示某条已有计划已开始、完成、取消或被后续计划替代，放入 update 数组，每项含 id 和 state。只依据聊天明说的事实更新；没有证据就不更新。',
  '',
  '只输出 JSON 对象或数组本身，不要解释、不要 Markdown 代码块。没有值得记的就输出空 add 和 update。',
  '',
  '--- 聊天记录（{scopeLabel}）---',
  '{transcript}',
].join('\n')

/** 把留档 jsonl 读成行数组（按时间升序；坏行跳过）。 */
function readArchiveLines(file, { limit = 400, maxBytes = 4 * 1024 * 1024 } = {}) {
  let text = ''
  try {
    const st = fs.statSync(file)
    const size = Math.min(st.size, maxBytes)
    const fd = fs.openSync(file, 'r')
    try {
      const buf = Buffer.alloc(size)
      fs.readSync(fd, buf, 0, size, Math.max(0, st.size - size))
      text = stripBom(buf.toString('utf8'))
    } finally { fs.closeSync(fd) }
  } catch { return [] }
  const rows = []
  for (const line of text.split('\n')) {
    const t = line.trim()
    if (!t) continue
    try {
      const v = JSON.parse(t)
      if (v && typeof v === 'object') rows.push(v)
    } catch { /* 只跳坏行 */ }
  }
  rows.sort((a, b) => (Number(a.ts) || 0) - (Number(b.ts) || 0))
  return rows.slice(-Math.max(1, limit))
}

/** 留档文件路径：<archiveDir>/<kind>_<id>.jsonl（与内核 createChatArchive 的命名一致）。 */
export function archiveFileOf(archiveDir, scope) {
  const [kind, id] = String(scope || '').split(':')
  if (!kind || !id) return ''
  return path.join(String(archiveDir || ''), `${kind}_${id}.jsonl`)
}

/** 把消息转成模型能读的对话文本。机器人自己的话标成「我」。 */
function transcriptOf(rows, { maxChars = 6000 } = {}) {
  const entries = []
  let offset = 0
  for (const r of rows) {
    const text = String(r.text || '').replace(/\s+/g, ' ').trim()
    if (!text || isMemoryControl(text)) continue
    const who = r.dir === 'out'
      ? '我'
      : `对方${r.sender?.name ? `(${r.sender.name}${r.sender?.qq ? `,${r.sender.qq}` : ''})` : ''}`
    const ref = r.dir !== 'out' && /^-?\d+$/.test(String(r.messageId)) ? `[${r.messageId}] ` : ''
    const time = Number(r.ts) > 0 && Number.isFinite(new Date(Number(r.ts)).getTime()) ? `${beijingTime(Number(r.ts)).slice(0, 16)} ` : ''
    const line = `${time}${ref}${who.replace(/\s+/g, ' ')}: ${text}`
    entries.push({ row: r, line, end: offset + line.length })
    offset += line.length + 1
  }
  let out = entries.map((entry) => entry.line).join('\n')
  let start = 0
  if (out.length > maxChars) {
    // 超长从最早开始丢（保留最新的对话）
    let cut = out.length - maxChars
    const nl = out.indexOf('\n', cut)
    start = nl >= 0 ? nl + 1 : cut
    out = out.slice(start)
    out = `（更早的消息已省略）\n${out}`
  }
  return { text: out, rows: entries.filter((entry) => entry.end > start).map((entry) => entry.row) }
}

const toTranscript = (rows, opts) => transcriptOf(rows, opts).text

/** 挑出「水位之后、且来自人的」消息。 */
function pendingRows(rows, watermark) {
  const since = Number(watermark) || 0
  return rows.filter((r) => (Number(r.ts) || 0) > since && !isMemoryControl(String(r.text || '').trim()))
}

/**
 * 拼整理提示词。
 * @param {{scope:string, scopeLabel?:string, rows:object[], transcript?:string, promptTemplate?:string, maxMemories?:number, activePlans?:object[]}} o
 */
export function buildPrompt({ scope, scopeLabel = '', rows = [], transcript, promptTemplate = '', maxMemories = 5, activePlans = [], options = {} } = {}) {
  const tpl = String(promptTemplate || '').trim() || DEFAULT_ORGANIZE_PROMPT
  const dialogue = transcript === undefined ? toTranscript(rows) : String(transcript)
  const label = scopeLabel || String(scope || '').replace(/^group:/, '群 ').replace(/^private:/, '私聊 ')
  // 用函数替换：聊天正文里出现 `$&` / `$1` 之类不会被 String.replace 当成组引用改写
  const planText = (Array.isArray(activePlans) ? activePlans : []).slice(-20)
    .map((m) => {
      const dueAt = Number(m.dueAt)
      const overdue = Number.isFinite(dueAt) && dueAt > 0 && dueAt <= Date.now()
      const status = validity(m, options)
      const state = overdue ? 'stale，已过截止时间' : status.history ? `stale，${status.reason}` : String(m.state || 'active')
      return String(m.id || '') + ': [' + state + '] ' + dateOf(referenceAt(m)) + ' 记录：' + String(m.text || '').replace(/\s+/g, ' ').trim()
    })
    .join('\n') || '（无待更新计划）'
  return tpl
    .replace(/\{maxMemories\}/g, () => String(maxMemories))
    .replace(/\{scopeLabel\}/g, () => label)
    .replace(/\{activePlans\}/g, () => planText)
    .replace(/\{transcript\}/g, () => dialogue)
}

/** 校验并归一模型给出的单条记忆；不合格返回 null。 */
export function normalizeMemory(raw, { scope, key, sourceMsgIds = [], now = Date.now(), maxChars = 240 } = {}) {
  if (!raw || typeof raw !== 'object') return null
  const text = String(raw.text || raw.memory || '').replace(/\s+/g, ' ').trim()
  if (!text) return null
  if (text.length > maxChars * 2) return null // 太长多半是模型把整段聊天抄回来了
  const imp = Number(raw.importance ?? raw.score)
  const types = ['commitment', 'plan', 'preference', 'event', 'emotion', 'fact']
  const tags = (Array.isArray(raw.tags) ? raw.tags : [])
    .map((t) => String(t || '').trim()).filter((t) => t && t.length <= 16).slice(0, 6)
  const entities = (Array.isArray(raw.entities) ? raw.entities : [])
    .map((e) => (typeof e === 'object'
      ? { qq: String(e?.qq || '').trim(), name: String(e?.name || '').trim() }
      : { qq: '', name: String(e || '').trim() }))
    .filter((e) => e.qq || e.name)
    .slice(0, 8)
  const type = types.includes(String(raw.type || raw.memoryType || '')) ? String(raw.type || raw.memoryType) : 'fact'
  const states = ['active', 'completed', 'cancelled', 'superseded', 'expired', 'stale']
  const dueAt = parseDeadline(raw.dueAt)
  return {
    key: String(key || scope),
    scope: String(scope),
    kind: String(scope).startsWith('group:') ? 'group' : 'private',
    text: text.slice(0, maxChars),
    importance: Number.isFinite(imp) ? Math.max(0, Math.min(1, imp)) : 0.6,
    memoryType: type,
    ...(type === 'plan' || type === 'commitment' ? {
      state: states.includes(String(raw.state || '')) ? String(raw.state) : 'active',
    } : {}),
    ...(dueAt > 0 ? { dueAt } : {}),
    ...(['durable', 'temporary'].includes(raw.lifetime) ? { lifetime: raw.lifetime } : {}),
    tags,
    entities,
    relatedIds: (Array.isArray(raw.relatedIds) ? raw.relatedIds : []).map((id) => String(id || '').trim()).filter(Boolean).slice(0, 12),
    sourceMsgIds: sourceMsgIds.slice(0, 40),
    createdAt: now,
  }
}

const routineMessage = /^(?:我|那我)?(?:先|要|准备|得|去|该|赶紧|马上|现在)*(?:洗漱|洗澡|洗头|吃饭|睡觉|起床|上床|下班|收工|结束)(?:然后上床)?[了啦呀啊吧哦。！!~～\s]*$/
const explicitRequest = /(?:请|帮我|你要|你得|给我|^)(?:记住|记下|记得|别忘了)/

function acceptCandidate(m, item, evidence, minScore) {
  const requested = evidence.some(row => explicitRequest.test(String(row.text).trim()))
  if (requested) {
    if (!m.lifetime && !['plan', 'commitment'].includes(m.memoryType) && !/今天|今晚|明天|后天|临时|待会/.test(m.text)) m.lifetime = 'durable'
    return true
  }
  if (item.lifetime === 'trivial' || m.importance < minScore) return false
  if (evidence.length && evidence.every(row => routineMessage.test(String(row.text).trim()))) return false
  if (!m.dueAt && ['event', 'emotion'].includes(m.memoryType)) return m.importance >= Math.min(1, minScore + 0.15)
  return true
}

/**
 * 建一个整理器。
 * @param {object} o
 * @param {ReturnType<import('./store.js').createStore>} o.store
 * @param {() => object} o.cfgOf               现取插件配置（热改下一轮生效）
 * @param {() => string} o.archiveDirOf
 * @param {(msg:string)=>void} [o.log]
 * @param {(m:object)=>boolean} [o.inScope]    作用域是否允许（存储范围）
 * @param {Function} [o.fetchImpl]             测试注入
 */
export function createOrganizer({
  store, cfgOf, archiveDirOf, flushArchive, log = () => {}, inScope = () => true, fetchImpl = null,
  llmOf = () => null, sessionIdOf = () => '',
}) {
  let running = null
  let lastRun = null
  const scopeRuns = new Map()

  const num = (v, d, min, max) => {
    const n = Number(v)
    const base = Number.isFinite(n) ? n : d
    return Math.max(min, Math.min(max, base))
  }

  /** 当前允许记忆的作用域列表（由 index.js 的 scope 配置决定）。 */
  function scopesOf(cfg = cfgOf() || {}) {
    const out = new Set()
    const qqs = Array.isArray(cfg.privateInclude) ? cfg.privateInclude.map(String).filter(Boolean) : []
    if (cfg.privateAll !== false && !qqs.length) out.add('__all_private__')
    for (const q of qqs) out.add(`private:${q}`)
    const groupsMode = String(cfg.groupsMode || 'none')
    const gids = Array.isArray(cfg.groupsInclude) ? cfg.groupsInclude.map(String).filter(Boolean) : []
    if (groupsMode === 'all') out.add('__all_groups__')
    if (groupsMode === 'list') for (const g of gids) out.add(`group:${g}`)
    return [...out]
  }

  /** 把通配作用域展开成真实作用域（留档目录里出现了哪些私聊/群）。 */
  function expandScope(tag) {
    if (tag === '__all_private__' || tag === '__all_groups__') {
      const kind = tag === '__all_private__' ? 'private' : 'group'
      let names = []
      try { names = fs.readdirSync(String(archiveDirOf() || '')) } catch { return [] }
      return names
        .filter((n) => n.startsWith(`${kind}_`) && n.endsWith('.jsonl'))
        .map((n) => `${kind}:${n.slice(kind.length + 1, -'.jsonl'.length)}`)
    }
    return [tag]
  }

  function scopeAllowed(scope) {
    if (!inScope(scope)) return false
    const cfg = cfgOf() || {}
    const tags = scopesOf(cfg)
    if (tags.includes(scope)) return true
    if (scope.startsWith('private:') && tags.includes('__all_private__')) return true
    if (scope.startsWith('group:') && tags.includes('__all_groups__')) return true
    return false
  }

  /** 这一轮该整理哪些作用域（有足够新消息的）。 */
  function dueScopes({ force = false } = {}) {
    const cfg = cfgOf() || {}
    const minNew = num(cfg.minNewMessages, 8, 0, 500)
    const maxMsgs = num(cfg.maxMessagesPerRound, 120, 10, 2000)
    const maxChars = num(cfg.maxCharsPerRound, 6000, 500, 60000)
    const due = []
    const seen = new Set()
    // 已付出模型调用的结果优先恢复，不受本轮新消息门槛或原留档是否仍在窗口里影响。
    for (const scope of store.pendingOrganizeScopes()) {
      if (!scopeAllowed(scope)) continue
      seen.add(scope)
      due.push({ scope, rows: [], chars: 0, pending: true })
    }
    for (const tag of scopesOf(cfg)) {
      for (const scope of expandScope(tag)) {
        if (seen.has(scope)) continue
        if (!inScope(scope)) continue
        const file = archiveFileOf(archiveDirOf(), scope)
        if (!file) continue
        const wm = store.watermarkOf(scope)
        const rows = readArchiveLines(file, { limit: maxMsgs + 50 })
        const fresh = pendingRows(rows, wm)
        const human = fresh.filter((r) => r.dir !== 'out' && String(r.text || '').trim())
        const chars = toTranscript(fresh, { maxChars }).length
        if (!force && human.length < minNew) continue
        if (!fresh.length) continue
        due.push({ scope, rows: fresh.slice(-maxMsgs), chars })
      }
    }
    return due
  }

  /** 只跑一个作用域（控制台“预览/手动整理指定会话”用）。 */
  async function organizeOneImpl({ scope, rows = null, dryRun = false, promptOverride = '', ignoreWatermark = false } = {}) {
    if (!Array.isArray(rows) && flushArchive) await flushArchive()
    const cfg = cfgOf() || {}
    const excluded = { ok: false, scope, code: 'out_of_scope', reason: '该会话未开放记忆整理，请核对存储范围和分群设置' }
    if (!scopeAllowed(scope)) return excluded
    const commitPrepared = (batch, recovered = false) => {
      if (dryRun) return { ok: true, scope, dryRun: true, recovered, wouldAdd: batch.memories.length, updates: batch.updates, items: batch.memories.map((m) => ({ text: m.text, importance: m.importance, tags: m.tags, type: m.memoryType })), ms: batch.ms, ...(batch.input || {}) }
      try {
        store.prepareOrganizeBatch(batch)
        return { ...store.commitOrganizeBatch(scope), ...(recovered ? { recovered: true } : {}) }
      } catch (e) {
        log(`[long-memory] 整理结果待提交 ${scope}: ${String(e?.message || e).slice(0, 160)}`)
        return { ok: false, scope, code: 'commit_pending', reason: '整理结果已保留，尚未可靠提交；下次先恢复此批，不重复请求模型', batchId: batch.batchId, ms: batch.ms }
      }
    }
    try {
      const pending = store.pendingOrganizeBatch(scope)
      if (pending) return commitPrepared(pending, true)
    } catch (e) {
      return { ok: false, scope, code: 'pending_unreadable', reason: `待提交批次无法读取，未重复请求模型：${String(e?.message || e).slice(0, 120)}` }
    }
    const file = archiveFileOf(archiveDirOf(), scope)
    const wm = ignoreWatermark ? 0 : store.watermarkOf(scope)
    const maxMsgs = num(cfg.maxMessagesPerRound, 120, 10, 2000)
    const maxChars = num(cfg.maxCharsPerRound, 6000, 500, 60000)
    const all = Array.isArray(rows) ? rows : readArchiveLines(file, { limit: maxMsgs + 50 })
    const waiting = pendingRows(all, wm)
    const fresh = waiting.slice(-maxMsgs)
    if (!fresh.length) return { ok: true, scope, added: 0, reason: '没有新消息' }
    const input = transcriptOf(fresh, { maxChars })
    const transcript = input.text
    if (!transcript.trim()) return { ok: true, scope, added: 0, reason: '新消息里没有可读文本' }
    // 水位候选：本轮**实际喂给模型**的最新一条消息（不是现在的时间 —— 整理期间新来的消息必须留到下一轮）
    const newestTs = input.rows.reduce((a, r2) => Math.max(a, Number(r2.ts) || 0), 0)
    const inputInfo = { inputMessages: input.rows.length, omittedMessages: waiting.length - input.rows.length, inputChars: transcript.length }
    const activePlans = store.all().filter((m) => !m.forgottenAt && !m.alarmId && String(m.scope || '') === String(scope)
      && ['plan', 'commitment'].includes(String(m.memoryType || ''))
      && !['completed', 'cancelled', 'superseded', 'expired'].includes(String(m.state || '')))
    const prompt = buildPrompt({
      scope,
      rows: fresh,
      transcript,
      promptTemplate: promptOverride || cfg.organizePrompt,
      maxMemories: num(cfg.maxMemoriesPerRound, 5, 1, 20),
      activePlans,
      options: cfg,
    })
    // 开关开启时只按记忆作用域取对应会话模型；失败后交给通用独立整理 API。
    // 不读取 DSH 默认路由，避免调用用户未为机器人选择的模型。
    const llm = llmOf()
    const candidates = []
    if (cfg.useSessionModel !== false && llm && typeof llm.route === 'function') {
      try {
        const sessionId = String(sessionIdOf(scope) || '').trim()
        const route = sessionId ? await llm.route({ sessionId, sessionOnly: true }) : null
        const provider = String(route?.provider || '').trim()
        const model = String(route?.model || '').trim()
        const reasoningEffort = String(route?.reasoningEffort || '').trim()
        if (provider && model) candidates.push({ kind: 'host', provider, model, label: '会话模型',
          ...(reasoningEffort ? { reasoningEffort } : {}) })
      } catch (e) {
        log(`[long-memory] 读取会话模型失败 ${scope}: ${String(e?.message || e).slice(0, 120)}`)
      }
    }
    candidates.push({ kind: 'standalone', label: '独立整理 API' })

    let r = null
    let parsed = null
    const failures = []
    for (const candidate of candidates) {
      if (!scopeAllowed(scope)) return excluded
      try {
        if (candidate.kind === 'host') {
          if (typeof llm?.complete !== 'function') {
            failures.push({ label: candidate.label, code: 'unavailable', reason: '宿主文本模型服务不可用' })
            continue
          }
          log(`[long-memory] ${scope}: 使用会话模型 ${candidate.provider}/${candidate.model}`)
          r = await llm.complete({
            provider: candidate.provider,
            model: candidate.model,
            ...(candidate.reasoningEffort ? { reasoningEffort: candidate.reasoningEffort } : {}),
            prompt,
            ...(cfg.llmTimeoutMs ? { timeoutMs: Number(cfg.llmTimeoutMs) } : {}),
          })
        } else {
          // 独立接口配置仍是全局通用的，不按 QQ/群拆分。
          const causes = { unavailable: '服务不可用', call_failed: '调用失败', bad_output: '输出格式不正确', exception: '调用异常' }
          const fallback = failures.map((f) => `${f.label}${causes[f.code] || '不可用'}`).join('；')
          log(`[long-memory] ${scope}: 使用独立整理 API（${cfg.useSessionModel === false
            ? '优先会话模型已关闭' : fallback || '未读到对应会话的模型选择'}）`)
          r = await chatComplete({
            protocol: cfg.llmProtocol || 'openai-chat',
            baseUrl: cfg.llmBaseUrl || '',
            apiKey: cfg.llmApiKey || '',
            model: cfg.llmModel || '',
            reasoningEffort: cfg.llmReasoningEffort || '',
            ...(cfg.llmTimeoutMs ? { timeoutMs: Number(cfg.llmTimeoutMs) } : {}),
            fetchImpl,
          }, { prompt })
        }
        if (!r?.ok) {
          failures.push({ label: candidate.label, code: r?.code || 'call_failed', reason: String(r?.reason || '调用失败').slice(0, 160) })
          continue
        }
        parsed = parseMemoryJson(r.text)
        if (!parsed.ok) {
          failures.push({ label: candidate.label, code: 'bad_output', reason: parsed.reason })
          continue
        }
        break
      } catch (e) {
        failures.push({ label: candidate.label, code: 'exception', reason: String(e?.message || e).slice(0, 160) })
      }
    }
    // 等待模型时可能热改群权限。拦截迟到结果，保留原水位。
    if (!scopeAllowed(scope)) return excluded
    if (!parsed?.ok) {
      const reason = failures.map((x) => `${x.label}：${x.reason}`).join('；') || '没有可用的整理模型'
      return { ok: false, scope, code: candidates.length === 1 ? (failures[0]?.code || 'all_routes_failed') : 'all_routes_failed', reason, ms: r?.ms }
    }
    const maxPer = num(cfg.maxMemoriesPerRound, 5, 1, 20)
    const maxCharsMem = num(cfg.maxCharsPerMemory, 240, 40, 800)
    const human = input.rows.filter(x => x.dir !== 'out')
    const sources = new Map(human.filter(x => /^-?\d+$/.test(String(x.messageId)) && Number.isSafeInteger(Number(x.messageId)))
      .map(x => [Number(x.messageId), x]))
    const minScore = num(cfg.minAutoImportance, 0.6, 0, 1)
    const picked = []
    const activePlanById = new Map(activePlans.slice(-20).map((m) => [String(m.id), m]))
    const planUpdates = []
    const updateCandidates = [...parsed.updates]
    for (const item of parsed.list) {
      if (item && String(item.op || '') === 'update_plan') updateCandidates.push(item)
    }
    for (const item of updateCandidates) {
      const id = String(item?.id || '').trim()
      const state = String(item?.state || '').trim()
      if (activePlanById.has(id) && ['active', 'completed', 'cancelled', 'superseded', 'stale'].includes(state)) {
        planUpdates.push({ id, state })
      }
    }
    const uniqueUpdates = [...new Map(planUpdates.map((item) => [item.id, item])).values()]
    for (const item of parsed.list.slice(0, maxPer * 4 + 40)) {
      if (item && String(item.op || '') === 'update_plan') continue
      if (picked.length >= maxPer) continue
      const cited = Array.isArray(item?.sourceMsgIds) ? [...new Set(item.sourceMsgIds
        .filter(id => ['string', 'number'].includes(typeof id) && /^-?\d+$/.test(String(id)))
        .map(Number).filter(id => sources.has(id)))] : []
      const m = normalizeMemory(item, { scope, sourceMsgIds: cited.length ? cited : [...sources.keys()], maxChars: maxCharsMem })
      if (!m || !human.length) continue
      const evidence = cited.map(id => sources.get(id))
      const support = !evidence.length && human.length === 1 ? human : evidence
      if (!acceptCandidate(m, item, support, minScore)) continue
      // 只有同一自然日的批次才可作为缺少精确引用时的日期依据。
      const basis = evidence.length ? evidence : human
      const times = basis.map(row => Number(row.ts)).filter(at => at > 0 && at <= m.createdAt)
      if (times.length) {
        const sameDay = dateOf(Math.min(...times)) === dateOf(Math.max(...times))
        if (evidence.length || sameDay) m.sourceAt = Math.max(...times)
        else if (!m.dueAt && /今天|今晚|明天|后天|昨天|昨晚|刚才|待会/.test(m.text)) continue
      }
      m.sourceKind = cited.length ? 'cited' : 'batch'
      m.relatedIds = m.relatedIds.filter((id) => activePlanById.has(id))
      picked.push(m)
    }
    if (dryRun) {
      return { ok: true, scope, dryRun: true, wouldAdd: picked.length, updates: uniqueUpdates, items: picked.map((m) => ({ text: m.text, importance: m.importance, tags: m.tags, type: m.memoryType })), ms: r.ms, ...inputInfo }
    }
    // 先保存已提取结果，再以单条日志事件提交记忆变更和水位；空成功结果同样可靠确认。
    const batch = { scope, watermark: newestTs, memories: picked, updates: uniqueUpdates, ms: r.ms, input: inputInfo }
    batch.batchId = createHash('sha256').update(JSON.stringify(batch)).digest('hex')
    return commitPrepared(batch)
  }

  async function organizeOne(args = {}) {
    const scope = String(args.scope || '')
    if (scopeRuns.has(scope)) return { ok: false, scope, code: 'busy', reason: '这个会话的上一批整理仍在进行' }
    const work = organizeOneImpl({ ...args, scope })
    scopeRuns.set(scope, work)
    try { return await work } finally { if (scopeRuns.get(scope) === work) scopeRuns.delete(scope) }
  }

  /** 跑一轮（定时器/手动）。force=true 忽略「新消息门槛」。 */
  async function run({ force = false, reason = 'auto' } = {}) {
    if (running) return { ok: false, code: 'busy', reason: '上一轮还在跑' }
    const t0 = Date.now()
    running = (async () => {
      if (flushArchive) await flushArchive()
      const due = dueScopes({ force })
      const result = { at: t0, reason, scopes: due.length, added: 0, failed: [], skipped: [] }
      for (const d of due) {
        try {
          const r = await organizeOne({ scope: d.scope })
          if (r.ok) result.added += Number(r.added) || 0
          else result.failed.push({ scope: d.scope, code: r.code, reason: r.reason })
        } catch (e) {
          result.failed.push({ scope: d.scope, code: 'exception', reason: String(e?.message || e) })
        }
      }
      result.ms = Date.now() - t0
      if (due.length) {
        store.recordOrganize({
          at: t0, result: { scopes: result.scopes, added: result.added, failed: result.failed.slice(0, 5), ms: result.ms },
          error: result.failed.length ? `${result.failed[0].scope}: ${result.failed[0].reason}` : '',
        })
      }
      lastRun = result
      if (due.length) log(`[long-memory] 整理一轮：${result.scopes} 个会话，新增 ${result.added} 条，失败 ${result.failed.length}`)
      return result
    })().finally(() => { running = null })
    return running
  }

  return {
    run,
    organizeOne,
    scopesOf,
    scopeAllowed,
    dueScopes,
    isRunning: () => Boolean(running),
    lastRun: () => lastRun,
  }
}
