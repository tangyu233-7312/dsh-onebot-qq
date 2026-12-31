/**
 * plugins/long-memory/decay.js — 长期记忆的**纯函数层**（无 IO、无状态、最好测）。
 *
 * 这一层只回答三个问题，别把业务塞进来：
 *   ① 一条记忆现在有多“清晰”（宽限 → 半衰期衰减）；
 *   ② 它跟这一轮的话有多“相关”（标签 / 中文字符二元组，人物只负责作用域）；
 *   ③ 综合三项打分该排第几（0.60 相关 + 0.20 新鲜 + 0.15 重要），必要时沿标签/人物关联扩展。
 *
 * 口径来自《妹居物语》长期记忆那套公示：宽限期内不衰减、重要的事衰减慢、真正想起一次就重置宽限、
 * 低于阈值就忘掉。数字全部可配（index.js 的 configSchema），这里是兜底默认值。
 */

import { dayOf, dateOf, referenceAt, validity } from './validity.js'
import { beijingTime } from '../../platform/device-time.js'

export const DECAY_DEFAULTS = Object.freeze({ graceDays: 5, halfLifeDays: 9, weightRelevance: 0.6 })
const DAY = 86400 * 1000

/** 整理、召回和评分共用的数值边界，非有限值回退到默认值。 */
export function boundedNumber(value, fallback, min, max) {
  const n = Number(value)
  return Math.max(min, Math.min(max, Number.isFinite(n) ? n : fallback))
}

export function clamp01(n) {
  return boundedNumber(n, 0, 0, 1)
}

/** 时钟注入：测试里传固定 now，生产传 Date.now。 */
const nowOf = (o) => (Number.isFinite(Number(o?.now)) ? Number(o.now) : Date.now())

/**
 * 衰减后的有效重要性。
 *   age = now - max(referenceAt, lastReinforcedAt, restoredAt)
 *   age' = max(0, age - grace)                  ← 宽限期内不衰减
 *   effective = importance * 0.5 ** (age' / halfLife)
 *
 * 半衰期按重要性拉长（重要的忘得慢）：halfLife × (0.5 + importance)。
 * 这样 0.9 的重要事半衰期是日常（0.5）的 1.4/1.0 = 1.4 倍，和公示里“重要的事掉得更慢”一致。
 *
 * @param {{importance:number, createdAt:number, lastReinforcedAt?:number}} m
 * @param {{now?:number, graceDays?:number, halfLifeDays?:number}} o
 * @returns {number} [0,1]
 */
export function effectiveImportance(m, o = {}) {
  const imp = clamp01(m?.importance)
  // lastRecalledAt 只记录“被送进提示词”的次数，不能让自动注入形成自我续期。
  const base = Math.max(referenceAt(m || {}), Number(m?.lastReinforcedAt) || 0, Number(m?.restoredAt) || 0)
  if (!base) return imp // 没有时间锚（老数据）→ 不衰减，别凭空把它忘掉
  const graceMs = Math.max(0, Number(o.graceDays ?? DECAY_DEFAULTS.graceDays)) * DAY
  const age = Math.max(0, nowOf(o) - base)
  const over = Math.max(0, age - graceMs)
  const half = Math.max(1, Number(o.halfLifeDays ?? DECAY_DEFAULTS.halfLifeDays)) * DAY * (0.5 + imp)
  const factor = Math.pow(0.5, over / half)
  return clamp01(imp * factor)
}

/** 新鲜度：相对它自己的初始重要性还剩多少（刚记下 = 1，很久没被想起 → 0）。 */
export function freshness(m, o = {}) {
  const imp = clamp01(m?.importance)
  if (imp <= 0) return 0
  return clamp01(effectiveImportance(m, o) / imp)
}

/** 是否该忘：有效重要性低于阈值。调用方负责写 forgottenAt（本函数不产生副作用）。 */
export function isForgettable(m, o = {}) {
  const threshold = o.forgetThreshold == null ? 0.2 : Number(o.forgetThreshold)
  if (!Number.isFinite(threshold)) return false
  return effectiveImportance(m, o) < threshold
}

// ── 相关性 ────────────────────────────────────────────────────────────────

const GENERIC_LINKS = new Set(['主人', '我', '本鱼', '机器人', '自己', '日常', '事情', '东西', '生活', '聊天', '记录',
  '表情', '图片', '语音', '视频', '游戏', '喜欢'])

// 去掉协议层的媒体标记，保留同一消息的文字说明。留档和手动检索仍使用原文。
export function memoryText(text) {
  return String(text ?? '').replace(/\[(?:(?:QQ)?表情(?::[^\]\r\n]*)?|图片|语音|视频)\]/gu, ' ').trim()
}

/**
 * 切成“可比较的片段”：中文按二元组，拉丁/数字按整词（≥2 字）。
 * 中文没有空格，切词需要词典 —— 二元组是零依赖方案里性价比最高的近似。
 * @param {string} s
 * @returns {Set<string>}
 */
export function grams(s) {
  const text = String(s ?? '').toLowerCase()
  const out = new Set()
  for (const [word] of text.matchAll(/[\u3400-\u9fff]+|[a-z0-9]{2,}/g)) {
    if (word.length <= 2 || /^[a-z0-9]/.test(word)) out.add(word)
    else for (let i = 0; i + 1 < word.length; i++) out.add(word.slice(i, i + 2))
  }
  return out
}

function sharedCount(a, b) {
  if (a.size > b.size) return sharedCount(b, a)
  let count = 0
  for (const token of a) if (b.has(token)) count++
  return count
}

/** Dice 系数：2|A∩B| / (|A|+|B|)，空集返回 0。 */
export function diceCoefficient(a, b) {
  const A = a instanceof Set ? a : grams(a)
  const B = b instanceof Set ? b : grams(b)
  if (!A.size || !B.size) return 0
  return (2 * sharedCount(A, B)) / (A.size + B.size)
}

/**
 * 相关度 [0,1]：
 *   · 人物实体不单独把这段关系下的所有记忆变成相关
 *   · 标签命中：每个 +0.2，封顶 0.5
 *   · 二元组重叠：综合整体 Dice 相似度和查询词覆盖率，避免短关键词被长记忆稀释
 *
 * @param {object} m 记忆
 * @param {{text?:string}} ctx 本轮查询
 * @returns {{relevance:number, why:string[]}}
 */
export function relevanceOf(m, ctx = {}) {
  const text = String(ctx.text || '')
  return compare(m, text, grams(text), grams(m?.text || ''))
}

function compare(m, text, gramsQ, body) {
  const why = []
  let score = 0

  let tagHit = 0
  for (const raw of Array.isArray(m?.tags) ? m.tags : []) {
    const t = String(raw || '').trim()
    if (t && (text.includes(t) || diceCoefficient(t, gramsQ) >= 0.5)) tagHit += 1
  }
  if (tagHit) { score += Math.min(0.5, tagHit * 0.2); why.push(`标签命中 ${tagHit}`) }

  const matched = sharedCount(gramsQ, body)
  if (matched) {
    const dice = (2 * matched) / (body.size + gramsQ.size)
    const coverage = matched / gramsQ.size
    score += 0.25 * dice + 0.35 * coverage
    why.push(`措辞相近 ${Math.round(coverage * 100)}%`)
  }
  const query = text.trim()
  const memoryText = String(m?.text || '')
  if (query.length >= 2 && memoryText.includes(query)) {
    score += 0.35
    why.push('短语直命中')
  }

  return { relevance: clamp01(score), why }
}

/**
 * 综合打分。权重可配，默认 0.60 / 0.20 / 0.15。
 * @returns {{score:number, relevance:number, fresh:number, importance:number, why:string[]}}
 */
export function scoreMemory(m, ctx = {}, o = {}) {
  return scoreHit(m, relevanceOf(m, ctx), o)
}

function scoreHit(m, { relevance, why }, o) {
  const fresh = freshness(m, o)
  const importance = clamp01(m?.importance)
  const w = {
    relevance: Number(o.weightRelevance ?? DECAY_DEFAULTS.weightRelevance),
    fresh: Number(o.weightFresh ?? 0.2),
    importance: Number(o.weightImportance ?? 0.15),
  }
  const score = relevance * w.relevance + fresh * w.fresh + importance * w.importance
  return { score, relevance, fresh, importance, why }
}

/**
 * 关联图：记忆条目共享具体标签或同一实体时相互可达。
 * 这不是把整库按人物串起来；只有先被当前话题命中的种子，才允许向外扩展。
 */
function relationTokens(memory) {
  const tags = (Array.isArray(memory?.tags) ? memory.tags : []).map((x) => String(x || '').trim())
  const names = (Array.isArray(memory?.entities) ? memory.entities : []).map((e) => String(e?.name || '').trim())
  return new Set([...tags, ...names].filter((x) => x.length >= 2 && !GENERIC_LINKS.has(x)))
}

// ── 展示 ──────────────────────────────────────────────────────────────────

/** 中文的“X 天前”：当天 0 天前 → 今天，1 → 昨天，其余 N 天前。 */
export function agoText(at, now = Date.now()) {
  if (!(Number(at) > 0)) return '日期未知'
  const d = dayOf(now) - dayOf(at)
  if (d <= 0) return '今天'
  if (d === 1) return '昨天'
  return `${d} 天前`
}

/**
 * 拼注入块。**格式是给模型看的**，改动前先想清楚：
 *   · 必须带“系统信息、非用户发言”的保护前缀 —— 否则模型会把记忆当成群友说的话（旧插件踩过）；
 *   · 每条带“多久以前”，让模型自己判断该不该提；
 *   · 空列表返回 `{ block: '' }`（调用方据此决定不加 hint）。
 *
 * 返回 `{ block, included }`：`included` 是实际塞进块里的条目（调用方据此记「这轮用了哪几条」）。
 *
 * @param {Array<{text:string, createdAt:number, memoryType?:string, state?:string, dueAt?:number}>} list 已排序、已截断
 * @param {{now?:number, maxChars?:number, header?:string}} o
 */
export function buildInjection(list, o = {}) {
  const items = Array.isArray(list) ? list.filter((x) => x && String(x.text || '').trim()) : []
  if (!items.length) return { block: '', included: [] }
  // header：不传（undefined）= 内置默认；传空串 = 用户明确不要抬头（控制台「提示词 → 长期记忆」清空）
  const header = o.header === undefined
    ? '[以下为系统信息，非用户发言：日期按各条记录时间理解，旧事与惯例不能证明今天也会发生]'
    : String(o.header)
  const now = nowOf(o)
  const maxChars = Math.max(80, Number(o.maxChars ?? 600))
  const lines = []
  let used = header.length
  for (const m of items) {
    const at = referenceAt(m)
    const age = agoText(at, now)
    const state = String(m.state || '')
    const dueAt = Number(m.dueAt)
    const pastDue = Number.isFinite(dueAt) && dueAt > 0 && dueAt <= now
    const stateText = ({ completed: '已完成', cancelled: '已取消', superseded: '已被后续计划替代', expired: '已过期', stale: pastDue ? '状态待确认，且已过截止时间' : '状态未确认' })[state]
      || (pastDue && ['plan', 'commitment'].includes(String(m.memoryType || '')) ? '状态待确认，且已过截止时间' : '')
    const status = validity(m, { ...o, now })
    const label = status.history ? `历史状态：${stateText || status.reason}；` : ''
    const deadline = dueAt > 0 && Number.isFinite(new Date(dueAt).getTime()) ? `，截止 ${beijingTime(dueAt).slice(0, 16)}` : ''
    const line = `- [${dateOf(at)}${m.sourceAt ? ' 提及' : ' 记录'}，${age}${deadline}] ${label}${String(m.text).replace(/\s+/g, ' ').trim()}`
    if (used + line.length + 1 > maxChars) break
    lines.push(line)
    used += line.length + 1
  }
  return { block: lines.length && header ? `${header}\n${lines.join('\n')}` : lines.join('\n'), included: items.slice(0, lines.length) }
}

// 续期比用于聊天参考的召回更严格：要求本句出现具体标签、词或多处相同措辞。
const COMMON_CUES = new Set([...GENERIC_LINKS, '今天', '昨天', '明天', '今晚', '昨晚', '最近', '现在', '这个', '那个', '好了', '好的', '知道', '记得', '结束', '开始', '收工', '洗漱', '上床', '睡觉', '早安', '晚安', '刚刚', '怎么', '什么', '然后', '已经'])
const genericTurn = /^(?:结束|收工|结束了|好了|好的|知道了|收到|嗯+|好+|行|晚安|早安|睡了|下了|没事|回来了|继续|是的|哈哈+|今天|昨天|明天|现在)$/
export function hasTopic(text) {
  const value = memoryText(text).replace(/[\s\p{P}\p{S}]+/gu, '')
  return value.length >= 2 && !genericTurn.test(value) && !COMMON_CUES.has(value)
}

function concreteMatch(m, query, words, body) {
  if ((m.tags || []).some(tag => hasTopic(tag) && query.includes(String(tag).toLowerCase()))) return true
  let matched = false
  for (const word of words) if (body.has(word)) {
    if (matched || query === word || /^[a-z][a-z0-9]+$/.test(word)) return true
    matched = true
  }
  return false
}
export function userMentionsMemory(memory, text) {
  const query = memoryText(text).toLowerCase()
  const gramsQ = grams(query)
  const words = [...gramsQ].filter((word) => word.length >= 2 && !COMMON_CUES.has(word))
  if (!words.length) return false
  if ((memory.tags || []).some((tag) => {
    const term = String(tag).trim().toLowerCase()
    return term.length >= 2 && !COMMON_CUES.has(term) && (/^[a-z0-9]+$/.test(term) ? words.includes(term) : query.includes(term))
  })) return true
  const body = grams(memory.text)
  const shared = words.filter((word) => body.has(word))
  return shared.some((word) => /^[a-z][a-z0-9]+$/.test(word))
    || (shared.length >= 2 && compare(memory, query, gramsQ, body).relevance >= 0.15)
}

/**
 * 按作用域过滤 + 打分 + 取前 K。**纯函数**：不写 recall 事件（那是 store 的事）。
 *
 * @param {Array<object>} memories
 * @param {{scope:string, text?:string, topK?:number, excludeForgotten?:boolean, now?:number,
 *   graceDays?:number, halfLifeDays?:number, forgetThreshold?:number,
 *   weightRelevance?:number, weightFresh?:number, weightImportance?:number, relevanceFloor?:number,
 *   maxSeeds?:number, maxHops?:number, maxNodes?:number, hopDecay?:number, minAssociation?:number,
 *   relationWeight?:number, allowRelated?:boolean, excludeTerminal?:boolean, currentOnly?:boolean}} o
 * @returns {Array<{memory:object, score:number, relevance:number, fresh:number, importance:number, why:string[]}>}
 */
export function rankMemories(memories, o = {}) {
  const scope = String(o.scope || '')
  const topK = Math.max(1, Math.round(Number(o.topK ?? 5) || 5))
  const source = Array.isArray(memories) ? memories : []
  const scoped = source.filter((m) => {
    if (!m || !String(m.text || '').trim()) return false
    if (String(m.scope || m.key || '') !== scope) return false
    if (o.excludeForgotten !== false && Number(m.forgottenAt) > 0) return false
    return true
  })
  const text = o.currentOnly ? memoryText(o.text) : String(o.text || '')
  const query = text.trim().toLowerCase()
  const hasQuery = query.length > 0
  const directFloor = Math.max(0, Number(o.relevanceFloor ?? (hasQuery ? 0.15 : 0)))
  if (o.currentOnly && !hasTopic(text)) return []
  const gramsQ = grams(text)
  const words = o.currentOnly && [...gramsQ].filter(word => word.length >= 2 && !COMMON_CUES.has(word))
  const historical = new Set(scoped.filter(m => validity(m, o).history))
  const terminal = m => historical.has(m)
  const direct = []
  for (const memory of scoped) {
    if (terminal(memory) && (o.currentOnly || (!hasQuery && o.excludeTerminal !== false))) continue
    const body = grams(memory.text)
    if (o.currentOnly && !concreteMatch(memory, query, words, body)) continue
    direct.push({ memory, ...scoreHit(memory, compare(memory, text, gramsQ, body), o) })
  }
  const seeds = direct.filter((x) => !terminal(x.memory) && x.relevance >= directFloor)
    .sort((a, b) => b.relevance - a.relevance || b.score - a.score)
    .slice(0, Math.max(1, Math.min(20, Number(o.maxSeeds) || 20)))
  const relationScores = new Map()
  const directSeeds = new Set(seeds.map((x) => String(x.memory.id || '')))

  if (hasQuery && o.allowRelated !== false && seeds.length) {
    const pool = direct.map(hit => hit.memory).filter(m => !terminal(m))
    const poolById = new Map(pool.filter(m => m.id).map(m => [String(m.id), m]))
    const linkIndex = new Map(), incoming = new Map()
    const addLink = (index, key, memory) => {
      if (!index.has(key)) index.set(key, [])
      index.get(key).push(memory)
    }
    for (const memory of pool) {
      for (const token of relationTokens(memory)) addLink(linkIndex, token, memory)
      // 反向关联只从当前可用记录建立，保留原顺序，避免节点上限改变召回结果。
      if (Array.isArray(memory.relatedIds)) for (const id of memory.relatedIds) addLink(incoming, String(id), memory)
    }
    const hubLimit = Math.max(4, Math.ceil(pool.length * 0.2))
    for (const [token, rows] of linkIndex) if (rows.length > hubLimit) linkIndex.delete(token)
    const neighbors = (memory) => {
      const out = new Set()
      for (const token of relationTokens(memory)) for (const row of linkIndex.get(token) || []) out.add(row)
      const links = Array.isArray(memory.relatedIds) ? memory.relatedIds.map(String) : []
      for (const id of links) if (poolById.has(id)) out.add(poolById.get(id))
      for (const row of incoming.get(String(memory.id || '')) || []) out.add(row)
      return out
    }
    const maxHops = Math.max(1, Math.min(4, Number(o.maxHops) || 4))
    const maxNodes = Math.max(1, Math.min(30, Number(o.maxNodes) || 30))
    const visited = new Set(directSeeds)
    const queue = seeds.map((x) => ({ memory: x.memory, strength: x.relevance, hops: 0 }))
    for (let cursor = 0; cursor < queue.length && visited.size < maxNodes; cursor += 1) {
      const current = queue[cursor]
      if (current.hops >= maxHops) continue
      for (const next of neighbors(current.memory)) {
        const id = String(next.id || '')
        if (!id || visited.has(id)) continue
        visited.add(id)
        const hops = current.hops + 1
        const strength = current.strength * Number(o.hopDecay ?? 0.5)
        if (strength >= Number(o.minAssociation ?? 0.03)) {
          relationScores.set(id, Math.max(relationScores.get(id) || 0, strength))
          queue.push({ memory: next, strength, hops })
        }
        if (visited.size >= maxNodes) break
      }
    }
  }

  const seen = new Set()
  return direct
    .map((hit) => {
      const id = String(hit.memory.id || '')
      const relation = relationScores.get(id) || 0
      const relatedScore = relation * Number(o.relationWeight ?? 0.25)
      const why = hit.why.slice()
      if (relation > 0) why.push(`关系网 ${Math.round(relation * 100)}%`)
      return { ...hit, relation, score: hit.score + relatedScore, why }
    })
    .filter((hit) => !hasQuery || hit.relevance >= directFloor || relationScores.has(String(hit.memory.id || '')))
    .sort((a, b) => b.score - a.score || (Number(b.memory.createdAt) || 0) - (Number(a.memory.createdAt) || 0))
    .filter(({ memory: m }) => {
      if (o.excludeForgotten === false) return true
      const identity = JSON.stringify([String(m.text).normalize('NFKC').replace(/\s+/g, '').toLowerCase(),
        m.memoryType || '', m.state || '', Number(m.dueAt) || 0])
      if (seen.has(identity)) return false
      seen.add(identity)
      return true
    })
    .slice(0, topK)
}
