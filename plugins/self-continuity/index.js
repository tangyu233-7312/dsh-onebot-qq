import path from 'node:path'
import { loadPersonaStamp } from './persona.js'
import { createContinuityStore, clean, dayOf, identityOf, mergeExpressions, expressionFor } from './state.js'

const group = '统一自我'
const integer = (label, value, min, max, hint, unit) => ({ type: 'int', default: value, min, max, group, label, hint, ...(unit ? { unit } : {}) })
const bool = (label, value, hint) => ({ type: 'bool', default: value, group, label, hint })
const parseObject = text => {
  try {
    const value = JSON.parse(String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, ''))
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null
  } catch { return null }
}
const grams = text => new Set(String(text || '').toLowerCase().match(/[\p{L}]{2}/gu) || [])
const overlap = (a, b) => [...grams(a)].filter(x => grams(b).has(x)).length
const FEELINGS = { calm: '平静', curious: '有点好奇', pleased: '有点开心', tired: '稍微想歇一会' }

export default {
  id: 'self-continuity', title: '统一自我', order: 44,
  description: '新会话及定期间隔重读人设正文；全账号同一个自我，话题与私密资料按来源保存。',
  configSchema: {
    enabled: bool('统一自我', true, '关闭后停用本插件的注入、学习与候选判断；独立 v2 状态保留，原有会话和记忆不变。'),
    personaRefreshEveryTurns: integer('同一会话隔几轮重读人设', 15, 2, 60, '新会话首次回复前必须读；之后每满这些次成功回复再读。每个 DSH 会话独立计数，默认 15 轮。', '次'),
    contextMaxChars: integer('动态自我提示上限', 800, 200, 1600, '共同经历、当前话题、熟悉度与表达候选合计预算；人设正文只按新会话/定期复读要求读取。', '字'),
    reflectionEnabled: bool('回顾共同经历和表达', true, '只回顾长期记忆允许或下方明确指定的群；仅在实际回复后合批，不另建定时调度。不会改写人设。'),
    reflectionGroups: { type: 'group', default: [], group, label: '额外允许相处回顾的群',
      hint: '这些群可保存 v2 相处摘要与短语证据，不改变长期记忆的原有存储范围或自动整理任务。空 = 不额外允许。' },
    reflectionEveryTurns: integer('至少几轮回复再回顾', 6, 3, 30, '只计算真实成功回复；不发、发送失败和拆条不重复计数。', '次'),
    reflectionGapMinutes: integer('回顾最小间隔', 30, 10, 240, '同一会话的两次回顾间隔，失败同样冷却。', '分钟'),
    reflectionDailyMax: integer('全账号每日回顾上限', 4, 0, 20, '按北京时间自然日持久化计数，失败也计费，不重试；0 = 不调用。', '次'),
    expressionEnabled: bool('使用学到的表达', true, '只提供本会话反复出现的短语候选；至少 3 条证据、2 人使用，每个短语每天最多用 2 次，不能覆盖人格。'),
    feelingEnabled: bool('保留轻微情绪余韵', true, '账号共用轻微状态，45 分钟后消退；不跨群传播生气、敌意或对某人的态度，不影响权限和明确任务。'),
    judgeEnabled: bool('主动群聊语境判断', true, '仅在原节奏闸门已放行后用小请求检查相关性、意愿和插话时机。明确呼叫与私聊不经过它；失败降级为原模型判断。'),
    judgeDailyMax: integer('全账号每日语境判断上限', 24, 0, 100, '达到上限后沿用原主动轮判断，不再增加辅助调用；0 = 不调用。', '次'),
    proactiveHourlyMax: integer('全账号每小时主动机会上限', 4, 1, 20, '叠加在原群/私聊配额之上，防多个群同时吵；只限制主动轮。', '次'),
    proactiveGapSeconds: integer('全账号主动机会最小间隔', 90, 10, 900, '一个号共用间隔，任意群或私聊刚起念，别处稍等。', '秒'),
    statusInfo: { type: 'info', group, label: '当前状态', text: kernel => {
      const s = kernel?.shared?.selfContinuity?.status?.()
      return s ? '人格：' + (s.persona || '未解析') + '｜人设正文每 ' + s.personaRefreshEveryTurns + ' 轮复读；今日回顾 ' + (s.budget.reflection || 0) + ' 次、判断 ' + (s.budget.judge || 0) + ' 次；' + (s.writable ? '状态可保存' : '状态只读，请查日志') : '插件未加载'
    } },
  },
  setup(bot) {
    const cfg = () => bot.cfg || {}
    const on = () => !disposed && cfg().enabled !== false
    let disposed = false
    let reflecting = false
    let lastWarning = ''
    const personaReads = new Map()
    let pending = Promise.resolve()
    const store = createContinuityStore({ dataDir: String(bot.core.dataDir), log: bot.log })
    const labelNow = () => String(bot.personaLabel || '').trim()
    const allowed = key => on() && (bot.shared.longMemory?.scopeAllowed?.(key) === true
      || (String(key).startsWith('group:') && (Array.isArray(cfg().reflectionGroups) ? cfg().reflectionGroups : []).map(String).includes(String(key).slice(6))))
    const scopeOf = (label, key) => store.scope(label, key)
    const buffer = (label, key) => {
      const scratch = bot.state.get(key)._scratch ||= Object.create(null)
      const key0 = 'self-continuity:' + identityOf(label)
      return scratch[key0] ||= { rows: [], outputs: [] }
    }
    const warnOnce = message => {
      if (message === lastWarning) return
      lastWarning = message
      if (message) bot.log.warn('[统一自我] ' + message)
    }
    const readPersonaStamp = () => {
      const dataDir = String(bot.core.dataDir)
      const result = loadPersonaStamp({ personaDir: bot.core.paths?.personaDir || path.join(dataDir, 'personas'),
        workspaceDir: bot.core.paths?.workspaceDir || path.join(dataDir, 'workspace'), label: labelNow() })
      warnOnce(result.ok ? '' : result.reason)
      return result
    }
    // 新辅助调用只接受目标 QQ 会话的实际路由，不落到桌面助手默认模型。
    const routeFor = async key => {
      const sessionId = bot.dsh.sessionOf?.(key)
      if (!sessionId || !bot.llm?.route) return null
      const route = await bot.llm.route({ sessionId, sessionOnly: true })
      return route?.source === '当前会话模型' && route.provider && route.model ? route : null
    }
    const ownExperiences = () => (bot.selfLog?.recent?.(60) || [])
      .filter(r => r.kind === 'watch' && ['self', 'timer'].includes(r.channel) && /^BV[0-9A-Za-z]+$/.test(String(r.bvid || '')))
      .slice(-2).map(r => ({ at: r.ts, event: clean(r.what, 70), video: r.bvid }))

    async function judge(ev) {
      if (cfg().judgeEnabled === false || !ev.isGroup || !ev.historyBlock.trim()) return
      const route = await routeFor(ev.chatKey)
      if (!route || !on() || !store.spend('judge', Number(cfg().judgeDailyMax))) return
      const response = await bot.llm.complete({ ...route, purpose: 'qq-participation',
        system: bot.prompt('continuity.judge'),
        prompt: JSON.stringify({ context: ev.historyBlock.slice(-1400), own: ownExperiences() }), maxTokens: 160, timeoutMs: 5000 })
      if (!on()) return
      const result = response.ok && parseObject(response.text)
      if (!result || typeof result.speak !== 'boolean') { store.audit('judge', 'failed-open'); return }
      if (!result.speak) { ev.stopped = true; ev.stopReason = 'self-continuity:not-interested' }
      store.audit('judge', result.speak ? 'pass' : 'skip')
      bot.log.info('[统一自我] 主动语境 ' + ev.chatKey + '：' + (result.speak ? '可接话' : '暂不接话'))
    }

    async function reflect(label, key, sample) {
      const route = await routeFor(key)
      if (!route || !allowed(key) || label !== labelNow()) return
      if (!store.spend('reflection', Number(cfg().reflectionDailyMax))) return
      const response = await bot.llm.complete({ ...route, purpose: 'qq-reflection', system: bot.prompt('continuity.reflect'),
        prompt: JSON.stringify({ rows: sample }), maxTokens: 360, timeoutMs: 8000 })
      if (!allowed(key) || cfg().reflectionEnabled === false || label !== labelNow()) return
      const result = response.ok && parseObject(response.text)
      if (!result) { store.audit('reflection', 'invalid'); return }
      const scope = scopeOf(label, key)
      const at = Date.now()
      const summary = clean(result.episode, 160)
      // 摘要仅来自这批实际收发，来源 ID 由代码附上；不接收模型指定的作用域/身份。
      if (summary && Array.isArray(result.episodeEvidence) && result.episodeEvidence.length) {
        const ids = new Set(sample.filter(r => r.role === 'human').map(r => r.id))
        const evidence = result.episodeEvidence.filter(id => typeof id === 'string' && ids.has(id)).slice(0, 4)
        if (evidence.length) scope.episodes.push({ at, text: summary, evidence })
      }
      mergeExpressions(scope, result.expressions, sample, at)
      if (cfg().feelingEnabled !== false && Object.hasOwn(FEELINGS, result.feeling)) {
        store.identity(label).feeling = { kind: result.feeling, at, source: key }
      }
      store.audit('reflection', 'saved')
      bot.log.info('[统一自我] 已回顾 ' + key + '；仅本来源可见，不改人格')
    }

    function onDelivered(rec) {
      if (!on()) return
      const turn = rec.turnCtx
      const input = turn?.selfContinuity
      if (!input || rec.conversationReply !== true || input.label !== labelNow() || String(rec.target) !== String(turn.chatKey)) return
      if (!turn._personaRefreshCounted) {
        turn._personaRefreshCounted = true
        const refresh = personaReads.get(String(input.sessionId || ''))
        if (refresh) {
          refresh.replies += 1
          if (refresh.replies >= Math.max(2, Math.min(60, Number(cfg().personaRefreshEveryTurns) || 15))) refresh.required = true
        }
      }
      if (!allowed(rec.target)) return
      const scope = scopeOf(input.label, rec.target)
      const data = buffer(input.label, rec.target)
      const at = Date.now()
      const text = clean(rec.text, 220)
      if (text) {
        data.rows.push({ role: 'self', id: String(rec.messageId || ''), text })
        data.rows = data.rows.slice(-24)
        data.outputs.push(text.slice(0, 80)); data.outputs = data.outputs.slice(-2)
        for (const expression of scope.expressions) if (text.includes(expression.text)) {
          if (expression.usedDay !== dayOf(at)) { expression.usedDay = dayOf(at); expression.used = 0 }
          expression.used += 1; expression.usedAt = at
        }
      }
      if (turn._selfContinuityCounted) { store.save(); return }
      turn._selfContinuityCounted = true
      scope.rounds += 1; scope.at = at
      if (/^\d+$/.test(input.qq) && input.qq !== '0') {
        const people = store.identity(input.label).people
        const person = people[input.qq] ||= { total: 0, lastAt: at }
        person.total += 1; person.lastAt = at
      }
      store.save()
      if (cfg().reflectionEnabled === false || reflecting || !store.writable
        || scope.rounds < Number(cfg().reflectionEveryTurns) || at - scope.lastDigestAt < Number(cfg().reflectionGapMinutes) * 60000) return
      const sample = []
      for (const row of [...data.rows].reverse()) {
        if (JSON.stringify([row, ...sample]).length > 2600) break
        sample.unshift(row)
      }
      if (sample.filter(r => r.role === 'human').length < 3) return
      scope.rounds = 0; scope.lastDigestAt = at; store.save()
      reflecting = true
      pending = reflect(input.label, rec.target, sample).catch(e => {
        if (!on()) return
        store.audit('reflection', 'error'); bot.log.warn('[统一自我] 回顾失败，正常聊天继续：' + e.message)
      }).finally(() => { reflecting = false })
    }

    bot.on('before-turn', async ev => {
      if (!on() || ev.stopped || !ev.wake || ev._scratch.continuityPrepared) return
      ev._scratch.continuityPrepared = true
      const persona = readPersonaStamp()
      ev._scratch.continuityPersonaCheck = persona
      if (!persona.ok) {
        ev.stopped = true; ev.stopReason = 'self-continuity:persona-unavailable'
        bot.log.warn('[统一自我] 本轮未提交模型：人格读取失败，避免无设定回复')
        return
      }
      const label = persona.name || labelNow()
      if (!label) return
      if (ev.wake.kind === 'proactive') {
        const at = Date.now()
        const times = store.state.proactive.filter(t => t > at - 3600000)
        if (times.length >= Number(cfg().proactiveHourlyMax) || times.some(t => at - t < Number(cfg().proactiveGapSeconds) * 1000)) {
          ev.stopped = true; ev.stopReason = 'self-continuity:account-rest'; return
        }
        times.push(at); store.state.proactive = times
        store.save()
        await judge(ev)
        if (!on() || ev.stopped) return
        if (Number(bot.state.get(ev.chatKey).lastInboundAt || 0) > ev.time || bot.conversation.hasOpen(ev.chatKey)) {
          ev.stopped = true; ev.stopReason = 'self-continuity:new-input'; return
        }
      }
      const input = { label, qq: String(ev.sender?.qq || '0'), id: String(ev.messageId || ''), text: clean(ev.text, 220) }
      ev._scratch.turnExtras ||= {}
      ev._scratch.turnExtras.selfContinuity = input
      if (ev.turnCtx) ev.turnCtx.selfContinuity = input
      const person = store.identity(label)
      const shared = { speaker: { qq: input.qq, isMaster: Number(input.qq) > 0 && Number(input.qq) === Number(bot.core.adminQq) }, own: ownExperiences() }
      const feeling = person.feeling
      if (cfg().feelingEnabled !== false && feeling && Date.now() - feeling.at < 2700000) shared.feeling = FEELINGS[feeling.kind]
      if (allowed(ev.chatKey)) {
        const scope = scopeOf(label, ev.chatKey)
        const data = buffer(label, ev.chatKey)
        if (input.text && input.id && !data.rows.some(r => r.role === 'human' && r.id === input.id)) {
          data.rows.push({ role: 'human', id: input.id, qq: input.qq, text: input.text }); data.rows = data.rows.slice(-24)
        }
        const known = person.people[input.qq]
        if (known?.total >= 2) shared.familiarity = '同一个 QQ，以前实际回应过；这不代表可泄露别处的聊天内容'
        const referringBack = /后来|然后呢|上次|那件|那个|刚才|接着|还记得/.test(input.text)
        const episodes = scope.episodes.filter(e => Date.now() - e.at < 14 * 86400000
          && (overlap(input.text, e.text) >= 1 || (referringBack && Date.now() - e.at < 3600000)))
          .sort((a, b) => overlap(input.text, b.text) - overlap(input.text, a.text) || b.at - a.at).slice(0, 2)
        if (episodes.length) shared.localEpisodes = episodes.map(e => ({ daysAgo: Math.floor((Date.now() - e.at) / 86400000), text: e.text }))
        if (data.outputs.length) shared.recentOwnWords = data.outputs
        const expression = cfg().expressionEnabled !== false && expressionFor(scope, input.text, Date.now())
        if (expression) shared.expression = { example: expression.text, situation: expression.situation }
      }
      // 逐项装入预算；不截断 JSON，不让低优先级资料挤掉相处线索。
      const parts = {}
      for (const [key, value] of Object.entries(shared)) {
        if (JSON.stringify({ ...parts, [key]: value }).length <= Number(cfg().contextMaxChars)) parts[key] = value
      }
      const hint = bot.prompt('continuity.context', { state: JSON.stringify(parts) })
      if (hint) ev.hint.push(hint)
    }, { order: 180 })

    function prepareSession(sessionId, ev) {
      if (!on() || ev?.stopped || !sessionId) return
      const persona = ev._scratch?.continuityPersonaCheck || readPersonaStamp()
      if (!persona.ok) {
        ev.stopped = true
        ev.stopReason = 'self-continuity:persona-unavailable'
        bot.log.warn('[统一自我] 本轮未提交模型：人格读取失败，避免无设定回复')
        return
      }
      const id = String(sessionId)
      let state = personaReads.get(id)
      if (!state || state.name !== persona.name) state = { name: persona.name, replies: 0, required: true }
      const every = Math.max(2, Math.min(60, Number(cfg().personaRefreshEveryTurns) || 15))
      if (state.replies >= every) state.required = true
      personaReads.delete(id)
      personaReads.set(id, state)
      while (personaReads.size > 256) personaReads.delete(personaReads.keys().next().value)
      if (ev.turnCtx) ev.turnCtx.sessionId = id
      const input = ev.turnCtx?.selfContinuity || ev._scratch?.turnExtras?.selfContinuity
      if (input) input.sessionId = id
      const previousHint = ev._scratch.personaRefreshHint
      if (previousHint) ev.hint = ev.hint.filter(hint => hint !== previousHint)
      ev._scratch.personaRefreshHint = ''
      if (state.required) {
        const hint = bot.prompt('continuity.refresh', { turns: every })
          || '[人设复读：新会话或已满 ' + every + ' 次成功回复；先调用 read_persona({"which":"md"}) 读取当前人设正文，再回答。]'
        if (hint) { ev.hint.push(hint); ev._scratch.personaRefreshHint = hint }
      }
    }

    function markPersonaRead(sessionId, name) {
      const id = String(sessionId || '')
      const state = personaReads.get(id)
      if (!on() || !state) return null
      if (name) state.name = String(name)
      state.replies = 0
      state.required = false
      return true
    }

    function personaReadRequired(sessionId) {
      if (!on()) return false
      const id = String(sessionId || '')
      const state = personaReads.get(id)
      if (!state) return false
      const every = Math.max(2, Math.min(60, Number(cfg().personaRefreshEveryTurns) || 15))
      if (state.replies >= every) state.required = true
      return state.required
    }

    bot.shared.selfContinuity = {
      onDelivered,
      prepareSession,
      markPersonaRead,
      personaReadRequired,
      status: () => ({ enabled: on(), persona: labelNow(), personaRefreshEveryTurns: Math.max(2, Math.min(60, Number(cfg().personaRefreshEveryTurns) || 15)),
        budget: store.state.budget, writable: store.writable, reflecting, file: store.file }),
      // 运维验证可等候后台回顾，不额外生成模型请求。
      settled: () => pending,
    }
    bot.onDispose(() => { disposed = true })
    readPersonaStamp()
    bot.log.info('[统一自我] 已装配：新会话及定期间隔要求重读人设，全账号共用自我；状态独立 v2，不改 DSH 会话')
  },
}
