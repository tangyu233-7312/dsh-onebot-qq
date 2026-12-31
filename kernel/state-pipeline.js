/**
 * kernel/state-pipeline.js — 会话状态 / 入站管线 / **唯一出站实现**。
 *
 * 这里替代历史实现里散落的一堆隐式共享 Map（lastSendAt / followUp / turnAnchor / spontTurn…）：
 * 状态收进 ChatState，回合串行进 ChatState.serialize，出站只剩 createDeliver 一份。
 */

import { setTimeout as wait } from 'node:timers/promises'
import { AsyncLocalStorage } from 'node:async_hooks'
import { STAGES, createTurnContext, isMasterPrivate } from '../contracts.js'
import { DeliveryError, isConfirmedMessageId } from './onebot-adapter.js'
import { faceMessage, nativeFaceId } from './qq-faces.js'
import {
  escapeCq, extractAtMarkers, sanitizeSensitive, toWellFormedText, splitLongText, clipChars,
} from './format.js'

/** 工具执行时的本轮上下文；bot.currentTurn 由内核按DSH会话身份解析。 */
export const turnStore = new AsyncLocalStorage()

// ============================================================
// 会话状态
// ============================================================

const emptyChatState = () => ({
  lastSendAt: 0,      // 自发接话的"静默期"判据
  lastInboundAt: 0,
  lastContextId: null, // 群上文水位（只补新消息，不整份重发）
  turnQueue: [],      // 引用锚队列：每轮 wake 后 push { triggerId, arrived, at }
})

export class ChatState {
  constructor({ log = console, turnAnchorTtlMs = 300000 } = {}) {
    this.log = log
    this.turnAnchorTtlMs = turnAnchorTtlMs
    this.map = new Map()
    this.chains = new Map() // chatKey → 该线"上一轮结束"的 promise
  }

  get(chatKey) {
    const k = String(chatKey)
    let s = this.map.get(k)
    if (!s) { s = emptyChatState(); this.map.set(k, s) }
    return s
  }

  /**
   * 已有会话的 chatKey 列表（**只读**，不新建条目）。
   * 给内核/节奏模块"遍历所有私聊"这类需求用（例：私聊主动接话要判断谁太久没说话）。
   * 注意：里面既有 group:xxx 也有 private:xxx，调用方自己按前缀筛。
   */
  keys() {
    return [...this.map.keys()]
  }

  /**
   * 同一个会话（QQ 线）**串行**跑回合。
   * 以前两轮可以交错：后一轮顶掉引用锚 + DSH 会话里两轮上下文搅在一起 → 前一轮的回答挂到
   * 后一条消息上（甚至像"认错人"）。前一轮抛错也照跑下一轮 —— 不能让一条线卡死，错误只进日志。
   */
  serialize(chatKey, fn) {
    const k = String(chatKey)
    const prev = this.chains.get(k) || Promise.resolve()
    const next = prev.then(fn, fn)
    this.chains.set(k, next.then(() => {}, () => {}))
    return next
  }

  markSent(chatKey) {
    this.get(chatKey).lastSendAt = Date.now()
  }

  // ── 引用锚（旧 markTurnAnchor / turnAnchorFor / countTurnArrival / quoteNeed）──
  // 判据不是"自上次发言以来刷了多少"，而是"唤醒那条 → 这轮回复真的发出去之间插了几条"：
  // 中间插了话 → 回复得挂引用（否则别人不知道在回哪条）；一条没插 → 引用零信息量，不挂。

  /** 每开一轮 push 一个锚。**队列不是单槽**：同群两轮交错时后一轮会顶掉前一轮的锚，
   *  前一轮输出就挂到后一条消息上（线上真实踩过）。出站取队首＝最早那轮。 */
  markTurnAnchor(chatKey, triggerId) {
    if (triggerId == null || !chatKey) return
    const q = this.get(chatKey).turnQueue
    q.push({ triggerId: Number(triggerId), arrived: 0, at: Date.now() })
    while (q.length > 5) q.shift() // 异常情况下别让队列无限长
  }

  /** 取本轮锚；过期（默认 5 分钟）就当没有 —— 免得隔很久的散消息误挂引用 */
  anchorFor(chatKey) {
    const q = this.get(chatKey).turnQueue
    while (q.length && Date.now() - q[0].at > this.turnAnchorTtlMs) q.shift()
    return q[0] || null
  }

  /** 唤醒之后、回复之前同群又来了几条（跳过唤醒那条自己；队列里每个未答复的锚各记一笔，不串轮） */
  countArrival(chatKey, messageId) {
    for (const a of this.get(chatKey).turnQueue) {
      if (messageId != null && Number(messageId) === a.triggerId) continue
      a.arrived += 1
    }
  }

  /**
   * 这一轮**真正结束**（DSH turn/end）时消费它的锚。
   *
   * 旧桥接的语义：锚从 `turn/start` 活到 `turn/end`，出站取队首＝正在回的那轮；
   * 一轮发多条也只消费一次。**不要**在 prompt admission 时消费 —— 那时模型还没跑，
   * 回复属于哪一轮就说不清了（引错人的根因）。
   * triggerId 不匹配时按 id 兜底删（防御异常/乱序）。
   */
  consumeTurnAnchor(chatKey, triggerId) {
    const q = this.get(chatKey).turnQueue
    if (!q.length) return null
    let idx = 0
    if (triggerId != null && Number(q[0].triggerId) !== Number(triggerId)) {
      idx = q.findIndex((a) => Number(a.triggerId) === Number(triggerId))
      if (idx < 0) return null
    }
    const [removed] = q.splice(idx, 1)
    return removed || null
  }

  /** need = 0 → 永不自动挂（全交给模型显式传 replyTo） */
  quoteNeed(chatKey, need = 1) {
    const n = Number.isFinite(Number(need)) ? Number(need) : 1
    const a = this.anchorFor(chatKey)
    return { allow: n > 0 && !!a && a.arrived >= n, arrived: a ? a.arrived : 0, need: n, triggerId: a ? a.triggerId : null }
  }
}

// ============================================================
// 入站管线
// ============================================================

export class Pipeline {
  constructor({ log = console } = {}) {
    this.log = log
    this.stages = new Map(STAGES.map((s) => [s, []]))
    this._onError = null
  }

  /** 注册插件回调；返回取消函数。order 小的先跑（缺省 100），同 order 按注册顺序。 */
  use(stage, fn, { order = 100, pluginId = '' } = {}) {
    const list = this.stages.get(stage)
    // 阶段名拼错要当场炸：静默不跑 = 功能无声消失，比启动失败难查一百倍
    if (!list) throw new Error(`未知阶段 "${stage}"，只能是 ${STAGES.join(' / ')}`)
    const item = { order: Number(order), pluginId, fn }
    list.push(item)
    list.sort((a, b) => a.order - b.order)
    return () => { const i = list.indexOf(item); if (i >= 0) list.splice(i, 1) }
  }

  /** 旁路监听"插件回调抛异常"（控制台/自检用）；插件异常永远不影响别的插件 */
  onPluginError(fn) {
    this._onError = fn
    return this
  }

  _fail(e, stage, pluginId, ev) {
    this.log.error(`[${stage}] 插件 ${pluginId} 异常: ${e.stack || e.message}`)
    // 两种写法都吃：`pipeline.onPluginError(fn)`（调用注册）或 `pipeline.onPluginError = fn`（赋值）。
    // 赋值会盖掉原型方法 —— 实例上有没有这个属性正好能区分，不用再引入第二个名字。
    const hook = this._onError || (Object.hasOwn(this, 'onPluginError') ? this.onPluginError : null)
    if (typeof hook !== 'function') return
    try { hook(e, { stage, pluginId, ev }) } catch { /* 旁路监听自己崩了也不许影响主流程 */ }
  }

  /**
   * 依次跑五个阶段；没被 stop 且有 wake 才把这一轮交给 terminal（拼 prompt → 交模型）。
   * 容错语义按契约分两种：
   *   · pre-gate **fail-closed**：插件抛错 = 拦住这条（门禁自己都不确定能不能放，就别放）；
   *   · passive-tap **fire-and-forget**：不 await、抛错只记日志（采集/留档不许拖慢也不许弄挂聊天）；
   *   · 其余阶段逐个 try/catch：异常只记日志 + onPluginError，继续下一个。
   */
  async run(ev, terminal, { prepare = true } = {}) {
    if (!ev || ev.stopped) return undefined
    for (const stage of STAGES) {
      if (!prepare && stage === 'before-turn') continue
      for (const s of [...this.stages.get(stage)]) {
        if (ev.stopped) break
        if (stage === 'passive-tap') {
          try { Promise.resolve(s.fn(ev)).catch((e) => this._fail(e, stage, s.pluginId, ev)) }
          catch (e) { this._fail(e, stage, s.pluginId, ev) }
          continue
        }
        try {
          await s.fn(ev)
        } catch (e) {
          if (stage === 'pre-gate') {
            ev.stopped = true
            ev.stopReason = `pre-gate 插件异常(${s.pluginId})`
          }
          this._fail(e, stage, s.pluginId, ev)
        }
      }
      if (ev.stopped) return undefined
    }
    if (!ev.wake) return undefined // 没唤醒 = 这条不归模型管
    // 唤醒通过才创建 TurnContext；工具入口另行绑定实际已读取输入的上下文。
    if (prepare) ev.turnCtx = createTurnContext(ev)
    // Timers and the long-lived agent loop must not inherit a stale input's ALS store.
    return terminal(ev)
  }

  async prepare(ev, { filter, deltaState, dedupeProviders = [] } = {}) {
    const dedupe = dedupeProviders instanceof Set ? dedupeProviders : new Set(dedupeProviders)
    for (const s of [...this.stages.get('before-turn')]) {
      if (ev.stopped) break
      if (typeof filter === 'function' && filter(s.pluginId, ev, s) === false) continue
      const start = ev.hint?.length || 0
      try {
        await s.fn(ev)
        if (deltaState?.hints instanceof Map && dedupe.has(s.pluginId) && Array.isArray(ev.hint)) {
          const added = ev.hint.slice(start)
          if (!added.length) continue
          const signature = JSON.stringify(added)
          if (deltaState.hints.get(s.pluginId) === signature) ev.hint.splice(start)
          else deltaState.hints.set(s.pluginId, signature)
        }
      } catch (e) { this._fail(e, 'before-turn', s.pluginId, ev) }
    }
  }
}

// ============================================================
// 出站：唯一实现
// ============================================================

/**
 * 超长消息 → 合并转发卡片（需求：超长消息发成一张卡片，不刷屏）。
 * 只有明确拒绝才能降级分段；未知结果不能靠重发正文赌卡片没送达。
 */
function deliveryError(error, action) {
  if (error?.code === 'delivery_unknown' || (error?.code === 'delivery_rejected' && error?.deliveryOutcome === 'rejected')) return error
  return new DeliveryError('发送结果未确认，消息可能已发出；请勿自动重发。',
    { action, reason: 'unclassified_error', cause: error })
}

async function confirmedSend(send, action) {
  try {
    const messageId = await send()
    if (!isConfirmedMessageId(messageId)) throw new DeliveryError('协议缺少有效消息ID，发送结果未确认；请勿自动重发。',
      { action, outcome: 'accepted_without_id', reason: 'missing_message_id' })
    return messageId
  } catch (error) { throw deliveryError(error, action) }
}

async function sendLongAsForward({ onebot, log, target, text, longForward, replyMaxLength, onConfirmedPart }) {
  const lf = longForward || {}
  const chunk = Math.max(200, Number(lf.chunkSize) || 800)
  const name = String(onebot.selfNickname || lf.nodeName || '机器人').slice(0, 24)
  const uin = String(onebot.selfId || '')
  const nodes = splitLongText(text, { max: chunk }).map((t) => ({
    type: 'node',
    data: { uin, name, content: [{ type: 'text', data: { text: escapeCq(t) } }] },
  }))
  try {
    // 合并转发同样非幂等：retries:0（同一张卡片发两遍比发失败还糟）
    const messageId = await confirmedSend(() => onebot.sendForward(target, nodes, {
      timeoutMs: Number(lf.timeoutMs) > 0 ? Number(lf.timeoutMs) : 180000,
      retries: 0,
    }), 'send_forward')
    log.info(`[出站] 超长消息 ${text.length} 字 → 合并转发卡片 ${nodes.length} 节 (${target})`)
    return { messageId, mode: 'forward' }
  } catch (e) {
    const cardError = deliveryError(e, 'send_forward')
    if (cardError.code !== 'delivery_rejected') throw cardError
    log.warn(`[出站] 合并转发卡片被明确拒绝 (${target}): ${cardError.message} → 降级普通分段发送`)
    const parts = splitLongText(text, { max: replyMaxLength })
    const confirmedParts = []
    for (let i = 0; i < parts.length; i++) {
      if (i > 0) await new Promise((r) => setTimeout(r, 500)) // 同一秒灌一堆像刷屏
      const wire = escapeCq(parts[i])
      let messageId
      try { messageId = await confirmedSend(() => onebot.sendMessage(target, wire), 'send_message') }
      catch (cause) {
        const error = confirmedParts.length ? new DeliveryError('长文已有分段取得回执，后续发送未完成；请勿整段重发。',
          { outcome: 'partial', reason: 'partial_delivery', action: 'send_message', cause }) : cause
        error.confirmedMessageIds = confirmedParts.map(part => part.messageId)
        error.deliveryProgress = { mode: 'forward-fallback', nextPartIndex: i, totalParts: parts.length,
          failedPartOutcome: cause.code === 'delivery_rejected' ? 'rejected' : 'unknown',
          unconfirmedOutcome: cause.deliveryOutcome, confirmedParts: confirmedParts.map(part => ({ ...part })) }
        throw error
      }
      confirmedParts.push({ partIndex: i, messageId })
      // 每段一经确认就留档；后段失败不会抹掉此前回执。留档异常不能反报发送失败。
      try { await onConfirmedPart?.({ text: parts[i], wire, messageId, partIndex: i, partCount: parts.length }) }
      catch (error) { log.warn(`[出站] 分段留档失败(忽略): ${error.message}`) }
    }
    return { messageId: confirmedParts.at(-1)?.messageId, messageIds: confirmedParts.map(part => part.messageId),
      mode: 'forward-fallback', partsRecorded: true }
  }
}

/**
 * 构造**唯一出站口** `deliver(target, text, opts)`，并在它身上挂两个东西：
 *   · `deliver.onDecorate(fn)` —— 插件挂出站装饰（契约 bot.onOutbound；引用锚定夺/拆条/自发轮去引用）
 *   · `deliver.media(target, cqBody, caption, opts)` —— 带媒体 CQ 串的出站（契约 bot.sendMedia）
 *
 * deliver 内部四步是契约硬编码顺序：① 抽 [AT:] → ② 脱敏+合法化 → ③ decorate → ④ 发送+留档。
 * ⚠️ ①② 顺序反了会出大事（自检逮到过）：先脱敏会把 `[AT:qq=123]` 的号码变成 [已隐去]，
 *   标记当场废掉 → @ 静默失效，而且只在非豁免会话里失效，极难发现。
 *
 * @param {{onebot: object, log?: object, adminQq?: number|string|null, longForward?: object, replyMaxLength?: number,
 *          onBeforeSend?: Function, onAfterSend?: Function, onSendFailed?: Function, outboundHooks?: Function[]}} cfg
 *   onBeforeSend(rec) —— 本地校验后、一次逻辑发送前调用；抛错不发送，也不当成发送未知。
 *   onAfterSend(rec) —— 发送成功后的落点：留档 + ChatState.markSent 都收口在这儿
 *   （deliver 不持有 ChatState，免得同一份状态两处写）
 *   onSendFailed(rec, error) —— 已开始的逻辑发送失败；观察回调异常不能覆盖原发送错误。
 *   outboundHooks —— 宿主自己的出站钩子数组（与 deliver.onDecorate 同一个池子，便于宿主把
 *   `bot.onOutbound` 直接接进去；不传就内部自建）
 */
export function createDeliver({ onebot, log = console, adminQq = null, longForward = {}, replyMaxLength = 3000, onBeforeSend = null, onAfterSend = null, onSendFailed = null, outboundHooks = [] }) {
  const hooks = outboundHooks
  async function notifySendFailed(rec, error) {
    if (!onSendFailed) return
    try { await onSendFailed(rec, error) }
    catch (callbackError) {
      try { log.warn(`[出站] 失败回调异常(保留原发送错误): ${callbackError?.message || callbackError}`) } catch { /* 日志也不能覆盖原发送错误 */ }
    }
  }

  async function deliver(target, text, opts = {}) {
    const m = /^(group|private):(\d{1,12})$/.exec(String(target ?? ''))
    if (!m) throw new Error(`target 格式错误: "${target}"，应为 group:<群号> 或 private:<QQ号>`)
    const to = `${m[1]}:${m[2]}`
    const raw = toWellFormedText(text ?? '')
    const face = nativeFaceId(opts.face)
    if (face && (!opts.fromTool || !opts.allowFace?.(to))) throw new Error('本聊天不允许发送原生表情，未发送')
    if (!raw.trim() && !face) throw new Error('text 不能为空')
    if (opts.fromTool && (/\[(?:CQ:face\b|QQ表情[:：\]])/iu.test(raw)
      || (raw.includes('{face}') && (!face || raw.indexOf('{face}') !== raw.lastIndexOf('{face}'))))) {
      throw new Error('请用 face 参数发一个原生表情，不要手写表情代码。未发送。')
    }
    // ① 先抽 @ 标记，再脱敏（顺序理由见函数头注释）
    const atMarkers = extractAtMarkers(raw)
    // ② 脱敏：命中即清除该字段后照发；唯一豁免是主人私聊（脱敏豁免）
    const exempt = isMasterPrivate(to, adminQq)
    // 先移除位置标志再做整句脱敏，避免标志把敏感串切成两半。文字有变化时退回句末。
    const position = face ? atMarkers.text.indexOf('{face}') : -1
    const safe = sanitizeSensitive(position < 0 ? atMarkers.text : atMarkers.text.replace('{face}', ''), { exempt })
    const ats = (Array.isArray(opts.ats) ? opts.ats : []).map(Number).filter((q) => Number.isInteger(q) && q > 0)
    ats.push(...atMarkers.qq)
    if (atMarkers.names.length) {
      if (m[1] === 'group') {
        for (const nm of atMarkers.names) {
          const q = await onebot.resolveMemberByName?.(m[2], nm) // 测试桩可能没有成员表
          if (q) ats.push(q)
          else log.warn(`[出站] 群 ${m[2]} 里找不到「${nm}」，这条 @ 不了（消息照发）`)
        }
      } else log.warn(`[出站] 私聊里无法解析 [AT:名字]（${atMarkers.names.join('/')}），已忽略`)
    }
    // ③ decorate：钩子可改 text / ats / replyTo / mode。钩子抛错只记日志 —— 话不能因为钩子崩了被吞
    const rawRt = Number(opts.replyTo)
    // replyTo 的合法性：**0 是非零消息 id 里的"空"**（OneBot 用它表示"不挂引用"），负数合法 ——
    // SnowLuma 的 message_id 是有符号 int32 哈希，经常为负；按 >0 过滤会让引用回复静默失效。
    const out = {
      target: to,
      text: toWellFormedText(safe.text),
      ats: [...new Set(ats)],
      replyTo: opts.replyTo == null || !Number.isInteger(rawRt) || rawRt === 0 ? null : rawRt,
      noReply: opts.replyTo !== undefined && opts.replyTo !== null && rawRt === 0,
      mode: face ? 'face' : 'plain',
      turnCtx: opts.turnCtx ?? null,
      // 只有"模型通过 send_message 工具发的回复"才允许内核自动挂引用。
      // 命令 / 答应声 / 冷却 / 生图失败提示等出站没有自己的回合上下文，挂引用只会引错人。
      autoQuote: opts.autoQuote === true,
      ...(opts.deferredTask ? { deferredTask: true } : {}),
      conversationReply: opts.fromTool === true || opts.conversationReply === true,
      fromTool: opts.fromTool === true, // 模型经 send_message 发的正文（拆条等"像真人"的加工只对它做）
      // 不套合并转发卡片。设计时留了这个检查（下面 wantForward 里判 noForward），
      // 但一直没从 opts 接进来 —— 于是谁也用不了（2026-10-30 发现）。
      // 典型用途：命令回执（/help 列十几条命令就过 400 字，转卡片后用户还得展开才看得全）。
      noForward: opts.noForward === true,
    }
    for (const fn of [...hooks]) {
      try { await fn(out) } catch (e) { log.error(`[出站] decorate 钩子异常(忽略): ${e.stack || e.message}`) }
    }
    // 钩子可以显式拦下这一条（例：主动接话一轮最多 2 条）：抛错会被上面吞掉继续发，所以用标记位
    if (out.blocked) throw new Error(out.blockReason || '消息被出站钩子拦下')
    // ④ 发送：超长走卡片 / 超上限报错 / 其余单条
    const lf = longForward || {}
    const forwardLimit = Number(lf.threshold) > 0 ? Number(lf.threshold) : replyMaxLength
    // @/引用是挂在单条消息上的语义，卡片承载不了 —— 有 @ 或引用时保持普通发送（长文场景基本也用不到）
    // out.noForward：主动接话轮等场景要求"不套卡片"（群友随口接一句不该甩一张卡片）
    const wantForward = !face && (out.mode === 'forward'
      || (lf.enabled !== false && out.text.length > forwardLimit && !out.ats.length && out.replyTo == null && out.noForward !== true))
    if (!wantForward && out.text.length > replyMaxLength) {
      throw new Error(`内容 ${out.text.length} 字超过上限 ${replyMaxLength} 字，请精简后再发`)
    }
    let wire = ''
    let messageId = null
    let messageIds
    let partsRecorded = false
    let mode = out.replyTo != null ? 'reply' : (out.ats.length ? 'at' : 'plain')
    if (face) {
      if (out.bubbles) throw new Error('一条原生表情消息不能拆条，未发送')
      mode = 'face'
      const at = position >= 0 && !safe.hits.length && out.text === safe.text ? position : out.text.length
      const message = faceMessage(out, face, at)
      wire = message.wire
      out.text = message.text
    } else if (!wantForward) {
      wire = (out.replyTo != null ? `[CQ:reply,id=${out.replyTo}] ` : '')
        + (out.ats.length ? out.ats.map((q) => `[CQ:at,qq=${q}]`).join(' ') + ' ' : '')
        + escapeCq(out.text)
    }
    const sending = { target: to, text: out.text, ats: out.ats, replyTo: out.replyTo,
      mode: wantForward ? 'forward' : mode, hits: safe.hits, wire, turnCtx: out.turnCtx,
      ...(face ? { groupCapability: 'sticker' } : {}),
      conversationReply: out.conversationReply, ...(out.deferredTask ? { deferredTask: true } : {}) }
    // 前置占用失败属于本地拒绝，必须留在网络发送catch之外。卡片及其降级段共享一次占用。
    opts.signal?.throwIfAborted()
    if (onBeforeSend) await onBeforeSend(sending)
    if (face) {
      // 引用、昵称解析或装饰钩子异步等待期间，会话可能结束，也可能更改分群权限。
      opts.signal?.throwIfAborted()
      if (!opts.allowFace(to)) throw new Error('当前无法发送原生表情，未发送')
      opts.onFaceSending?.()
    }
    try {
      if (wantForward) {
        ({ messageId, messageIds, mode, partsRecorded = false } = await sendLongAsForward({
          onebot, log, target: to, text: out.text, longForward: lf, replyMaxLength,
          onConfirmedPart: async (part) => {
            const rec = { target: to, ...part, ats: out.ats, replyTo: out.replyTo, mode: 'forward-fallback',
              hits: safe.hits, turnCtx: out.turnCtx, conversationReply: out.conversationReply, deliveryOutcome: 'acknowledged' }
            log.info(`[出站] 发送 ${to} (id=${part.messageId}, ${part.text.length} 字, forward-fallback ${part.partIndex + 1}/${part.partCount})`)
            if (onAfterSend) await onAfterSend(rec)
          },
        }))
      } else messageId = await confirmedSend(() => onebot.sendMessage(to, wire, face ? { retries: 0 } : undefined), 'send_message')
    } catch (error) {
      await notifySendFailed(sending, error)
      throw error
    }
    const rec = { target: to, text: out.text, ats: out.ats, replyTo: out.replyTo, mode, messageId,
      ...(messageIds ? { messageIds } : {}), deliveryOutcome: 'acknowledged',
      hits: safe.hits, wire, turnCtx: out.turnCtx, conversationReply: out.conversationReply,
      ...(out.deferredTask ? { deferredTask: true } : {}) }
    // 每条成功出站都留一行 —— 外部脚本/控制台靠它统计出站量，别改静默
    if (!partsRecorded) log.info(`[出站] 发送 ${to} (id=${messageId ?? '?'}, ${out.text.length} 字, ${mode}${safe.hits.length ? ', 脱敏 ' + safe.hits.join('/') : ''})`)
    // 留档 + markSent：留档失败绝不反报"发送失败"（话已经发出去了）
    if (onAfterSend && !partsRecorded) {
      try { await onAfterSend(rec) } catch (e) { log.warn(`[出站] 留档失败(忽略): ${e.message}`) }
    }
    if (out.bubbles?.tails.length) {
      const { tails, delayMs } = out.bubbles
      const ids = [rec.messageId]
      for (const part of tails) {
        try {
          if (delayMs > 0) await wait(delayMs, undefined, { signal: opts.signal })
          opts.signal?.throwIfAborted()
          if (out.turnCtx?._finished || out.turnCtx?._effects?.closed) throw new Error('本轮已结束')
          const tail = await deliver(to, part, { turnCtx: out.turnCtx, conversationReply: true,
            noForward: true, signal: opts.signal })
          ids.push(tail.messageId)
        } catch (cause) {
          const error = new DeliveryError('拆条已有部分送达，已确认前 ' + ids.length + '/' + (tails.length + 1) + ' 条，后续停止，请勿整段重发。',
            { outcome: 'partial', reason: 'partial_delivery', action: 'send_message', cause })
          error.confirmedMessageIds = ids
          error.deliveryProgress = { mode: 'bubbles', nextPartIndex: ids.length, totalParts: tails.length + 1 }
          throw error
        }
      }
      rec.messageIds = ids
    }
    return rec
  }

  /** 插件挂出站装饰（契约 bot.onOutbound）；返回取消函数。 */
  deliver.onDecorate = (fn) => {
    hooks.push(fn)
    return () => { const i = hooks.indexOf(fn); if (i >= 0) hooks.splice(i, 1) }
  }

  /**
   * 发一条**带媒体的 CQ 串**（契约 bot.sendMedia 的实现；图/视频都走这里）。
   * 与 deliver 共用脱敏 / 长度 / 留档纪律，区别只是正文允许带 CQ 媒体码
   * （deliver 会把正文当纯文本转义，发不了图）。底层 sendMedia 强制零重试。
   */
  deliver.media = async (target, cqBody, caption = '', opts = {}) => {
    const m = /^(group|private):(\d{1,12})$/.exec(String(target ?? ''))
    if (!m) throw new Error(`target 格式错误: "${target}"，应为 group:<群号> 或 private:<QQ号>`)
    const to = `${m[1]}:${m[2]}`
    const exempt = isMasterPrivate(to, adminQq)
    const safe = sanitizeSensitive(String(caption ?? ''), { exempt })
    // caption 只有一句说明：超长截断比整条报错好（媒体必须发出去）
    const cap = clipChars(toWellFormedText(safe.text).trim(), replyMaxLength)
    if (!/^\[CQ:/i.test(String(cqBody || ''))) throw new Error('sendMedia 的 cqBody 必须是 CQ 码串（纯文本请用 deliver）')
    // caption 里的 [ ] 会把 CQ 码拆坏，必须转义；cqBody 本身是 CQ 码，不能碰
    const wire = (cap ? escapeCq(cap) + ' ' : '') + cqBody
    // 媒体消息也带上本轮上下文（主动接话统计"已接"、留档排查都要它）；没有上下文时保持 null
    const sending = { target: to, text: cap, ats: [], replyTo: null, mode: 'media', hits: safe.hits, wire,
      turnCtx: opts.turnCtx ?? turnStore.getStore() ?? null, conversationReply: true,
      ...(opts.groupCapability ? { groupCapability: opts.groupCapability } : {}),
      ...(opts.deferredTask ? { deferredTask: true } : {}) }
    if (onBeforeSend) await onBeforeSend(sending)
    if (typeof opts.onSending === 'function') await opts.onSending(sending)
    let messageId
    try { messageId = await confirmedSend(() => onebot.sendMedia(to, wire), 'send_media') }
    catch (error) {
      await notifySendFailed(sending, error)
      throw error
    }
    const rec = { ...sending, messageId, deliveryOutcome: 'acknowledged' }
    if (onAfterSend) {
      try { await onAfterSend(rec) } catch (e) { log.warn(`[出站] 留档失败(忽略): ${e.message}`) }
    }
    return rec
  }

  /**
   * 配置热更新（宿主 reloadConfig 用）：脱敏豁免的主人 QQ / 长文卡片阈值 / 单条上限。
   * 引用阈值（quoteAfterMsgs）由宿主的 decorate 钩子现读运行时配置，不在这里。
   */
  deliver.configure = ({ adminQq: nextAdminQq, longForward: nextLongForward, replyMaxLength: nextReplyMaxLength } = {}) => {
    if (nextAdminQq !== undefined) adminQq = nextAdminQq
    if (nextLongForward !== undefined) longForward = nextLongForward
    if (nextReplyMaxLength !== undefined) replyMaxLength = nextReplyMaxLength
  }

  return deliver
}
