/**
 * gate-wake.js — 硬门禁 + 唤醒判定 + 免模型拦截（id: 'gate-wake', order: 10）
 *
 * 门禁优先级：
 *   ① 群内黑名单 `groupUserBlocklist`（最高优先，命中**不回、不入站留档**）
 *   ② 群屏蔽 `ignoreGroups` + 运行时 `runtimeIgnore`（compat 网关 / 控制台群卡片共用）
 *   ③ 群内白名单 `groupUserAllowlist[群号]`（该群配了非空白名单时，非主人不在名单 → 拦）
 *   ④ 全局 `allowedUsers`（非空时，非主人不在名单 → 拦；**主人永远放行**）
 * ⚠️ 这些值**每次判定都现读 `bot.cfg`**（控制台写配置会原地热同步这个对象，热改要立即生效），
 *    不在 setup 开头算死。本插件只认实例配置，**没有旧配置文件回落**。
 *
 * 唤醒行为约束（都是线上踩出来的，改之前先看手册 §2 / §4 / §7）：
 *   · 唤醒顺序：**@本机 → 引用本机 → 关键词 → 候选接话窗口**。@ 优先，因为"@ 了还带正文"是最明确的呼叫。
 *   · 判"是不是在叫本机"看**内容**，不看 @ 的是谁（模型侧纪律见 QQ 线指令文件）——
 *     所以这里只做代码能判的：@ 段、被引发送者、唤醒词，不猜语义。
 *   · 纯 @ / 纯呼名 / 只引用但无正文 → **先回一句罐头话（callAck）+ 开接续窗口，不进模型、零 token**
 *     （群线一次调用 ≈1 万 token，不值得为"干嘛呀"花）。但**纯 @ + 带引用**例外：引用本身就是
 *     "我在说这条"，直接按被引内容答。
 *   · **纯呼名不参与关键词冷却**：它不拦、也不写冷却时间戳 —— 两处沾一样就会出现
 *     "刚聊完再喊一声 + 补正文 → 整段没人应"。
 *   · 引用反查拿不到发送者 → 当**没叫本机**（宁可漏唤醒，也不越界插话）。
 *
 * 免模型拦截（intercept）：
 *   · 被戳 → 回戳 **+** 回一句话（句池 poke 节；适配器不支持 poke 时只剩回话，不影响回话）。
 *   · 引用一条 + 说"撤回" → 撤那一条，**同一条只试一次**（批量重试会把群刷爆）。
 *   · 审批等待期的「允许/拒绝」→ 交给内核挂的回调（本插件不持有审批状态）。
 */

import { scratchOf } from '../../contracts.js'
import { pickFreshLine } from '../../platform/line-choice.js'
import { parseGroupMap, toNumList } from '../../kernel/group-behavior.js'
import { loadQuotedMessage } from '../../kernel/quoted-message.js'

/** 纯呼名判定用的语气词（「名字呀」/「名字～」这种不算正文） */
const NAME_ONLY_FILLERS = /[呀啊欸诶嘛啦哦喔咯嗯哎哟呜呦]/g
/** 没有 callAck 句池时的兜底（句池由 persona-voice 挂在 bot.linesPool 上） */
const DEFAULT_ACK = ['在', '嗯？', '怎么了？', '听着呢']
/** 没有 poke 句池时的兜底 */
const DEFAULT_POKE = ['嗯？', '在', '怎么了？', '别戳', '有事说事']

/** 本插件开关表（控制台据此渲染；值每轮现读 bot.cfg） */
const configSchema = {
  enabled: { type: 'bool', default: true, group: '唤醒', label: '门禁与唤醒', hint: '总开关：关掉后群里不再响应 @ / 唤醒词 / 戳一戳（等于机器人闭嘴）。' },
  adminQq: {
    type: 'int', default: 0, group: '权限', label: '主人 QQ（一般不用改）',
    hint: '插件侧的主人 QQ（内核会用实例配置的 adminQq 自动填，两边保持一致）。用途：① 主人私聊豁免出站脱敏；② 群里「主人指令」按它判定；③ 改配置类命令只认它。'
      + '一般不用动；在「群聊」页顶部改主人 QQ 后，内核会自动同步到这里。',
  },
  keywords: {
    type: 'text', default: '', group: '唤醒', label: '群唤醒词（免 @ 唤醒）',
    hint: '控制台用「填空 + 添加」维护（加/删写 config，底层存储仍是 `*: 词1,词2` / `<群号>: 词1,词2` 文本行）；人设 `.wake.txt` 里的词**合并生效**（去重）。',
  },
  ignoreGroups: {
    type: 'group', default: [], group: '门禁', label: '屏蔽群（整群不理）',
    hint: '群号列表（逗号分隔）。这些群的消息完全忽略：@ 它、叫它、发文件都不处理，不回复、不进对话映射。'
      + '例：123456789,987654321。「群聊」页每张群卡片上的「屏蔽」改的是同一份配置，改哪边都一样；热生效，不用重启。',
  },
  groupUserBlocklist: {
    type: 'str', default: '', group: '门禁', label: '群内黑名单「群号:QQ,QQ;群号:QQ」',
    hint: '格式：群号:QQ,QQ;群号:QQ。名单成员不能直接唤醒机器人，其消息不写入本地入站留档，主人也受限。群历史和引用仍可展示这些消息，方便理解对话。可用于防止两个机器人互相唤醒。'
      + '例：123456789:10001,10002;987654321:10003。也接受 {"群号":[QQ]} 的 JSON 对象形态；「群聊」页群卡片里的「黑名单」改的是同一份配置。',
  },
  groupUserAllowlist: {
    type: 'str', default: '', group: '门禁', label: '群内白名单「群号:QQ,QQ;群号:QQ」',
    hint: '格式同黑名单：群号:QQ,QQ;群号:QQ。某个群配了非空白名单后，只有名单内的人和主人能在这个群触发对话（别人发的消息不处理）；留空 = 该群不限制。'
      + '例：123456789:10001,10002。也接受 JSON 对象形态；「群聊」页群卡片里的「白名单」改的是同一份配置。',
  },
  allowedUsers: {
    type: 'group', default: [], group: '门禁', label: '全局允许用户（空 = 不限制）',
    hint: 'QQ 号列表（逗号分隔）。非空时：只有名单内的 QQ 和主人能使用本机（群聊 + 私聊都生效）；空 = 不限制。'
      + '和「群内白名单」的区别：这个限制所有群和私聊，群内白名单只限制某一个群。适合「只给自己和几个朋友用」的场景。',
  },
  countUnwokenGroups: {
    type: 'bool', default: false, group: '唤醒', label: '汇总群聊未唤醒次数',
    hint: '默认不统计。开启后计入每日入站和未唤醒总数，仍不逐条记录回复诊断。不影响群历史和聊天留档。',
  },
  groupAtRequired: { type: 'bool', default: true, group: '唤醒', label: '群聊必须被叫才回', hint: '开：群里必须 @ 它或叫到唤醒词才回；关：没人叫也会接话（容易吵，一般保持开）。' },
  followUpRefresh: {
    type: 'enum', default: 'wake', group: '唤醒', label: '接话窗口刷新时机',
    options: [
      { value: 'wake', label: '明确唤醒时' },
      { value: 'both', label: '明确唤醒及回复送达时' },
      { value: 'reply', label: '回复送达时（旧规则）' },
    ],
    hint: '同群同人独立计时。默认 @、唤醒词、引用机器人立即开窗或刷新，机器人回复不延长。普通补充不刷新。纯呼名始终立即开窗。',
  },
  groupFollowUpMs: {
    type: 'int', default: 60, unit: '秒', unitKey: 'groupFollowUpUnit', group: '唤醒', label: '免唤醒接话窗口',
    min: 0, max: 600, step: 5,
    hint: '窗口内同一人在本群继续说话，无需再喊名字，交模型判断是否接话。0 关闭，最大 600 秒。时间越长，提交给模型的闲聊可能越多。',
  },
  followUpDebounceMs: {
    type: 'int', default: 1000, min: 0, max: 3000, unit: '毫秒', group: '唤醒', label: '接话连发收集时间',
    hint: '同一人分条发出的候选接话短暂合并，默认 1 秒，0 立即提交。另受接话最长等待限制。',
  },
  followUpMaxWaitMs: {
    type: 'int', default: 3000, min: 0, max: 15000, unit: '毫秒', group: '唤醒', label: '接话最长等待',
    hint: '从同一人首条候选接话开始计时，再次发言也不会延长这个上限。0 立即提交。',
  },
  keywordCooldownMs: {
    type: 'int', default: 60000, min: 0, unit: '毫秒', unitKey: 'keywordCooldownUnit', group: '唤醒', label: '关键词冷却',
    hint: '仅限制同群同一人在自己窗口外重复用唤醒词提问。本人窗口内、纯呼名、@ 和引用机器人不受限。0 关闭。冷却长于接话窗口时，窗口结束后可能还有剩余冷却。',
  },
  callAck: { type: 'bool', default: true, group: '唤醒', label: '被叫但没正文时先答应一声', hint: '开：有人只叫了它名字却没接着说事，先回一声「在」再等下文；关：安静等对方把话说完。' },
  callAckMs: {
    type: 'int', default: 20000, min: 0, unit: '毫秒', group: '唤醒', label: '纯呼名重复应答间隔',
    hint: '同群同人在间隔内再次只喊名字、只 @ 或只引用机器人，照常刷新窗口但不重复答应。0 每次都答应。',
  },
  pokeBack: {
    type: 'bool', default: true, group: '唤醒', label: '被戳回一句',
    hint: '有人戳一戳（双击头像）它时：开 = 回戳时再加一句（句子从人设 `.lines.txt` 的 `## poke` 节里挑，回戳失败也照常回话）；关 = 完全不理。戳一戳不算唤醒，不会进模型、不花 token。',
  },
  pokeCooldownMs: {
    type: 'int', default: 3000, min: 0, unit: '毫秒', group: '唤醒', label: '回戳冷却',
    hint: '同一聊天中，同一个人在冷却内重复戳机器人时，不重复回戳和回话。0 不限制。',
  },
  activePoke: {
    type: 'bool', default: true, group: '唤醒', label: '允许主动戳一戳',
    hint: '聊天时可自行戳一下刚发消息的群友或私聊好友，不定时找人。群聊还需允许本群表情包。与被戳回一句分开控制。',
  },
  activePokeCooldownSec: {
    type: 'int', default: 300, min: 30, max: 3600, step: 1, unit: '秒', group: '唤醒',
    parentKey: 'gate-wake.activePoke', label: '主动戳人间隔',
    hint: '同一聊天共用。即使投递未确认，也不会马上再戳。',
  },
  lineHistorySize: {
    type: 'int', default: 3, min: 0, max: 12, unit: '句', group: '唤醒', label: '呼名和回戳避开最近几句',
    hint: '同一聊天内，纯呼名和回戳各记各的。句子用完先复用最早的一句。0 完全随机，不改变冷却时间。',
  },
  parentQuoteChars: {
    type: 'int', default: 80, min: 0, max: 120, unit: '字', group: '唤醒', label: '引用再往前看一条',
    hint: '直接引用的消息也有引用时，最多补一小段原话。只取同一聊天的文字，不读取上层附件。0 关闭。',
  },
}

/** 是否"只喊了名字"：剥掉关键词后只剩空白/标点/符号(含 emoji)/语气词 → true */
function isNameOnlyCall(text, keyword) {
  let t = String(text || '')
  if (keyword) t = t.replace(new RegExp(String(keyword).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), '')
  return t.replace(/[\s\p{P}\p{S}]/gu, '').replace(NAME_ONLY_FILLERS, '').length === 0
}

/** 每个实例、每种名单仅保留上一份文本。旧对象可能就地修改，始终现读本群。 */
function groupLookup() {
  let previous, map
  return (raw, gid) => {
    if (typeof raw !== 'string') {
      if (Array.isArray(raw)) return parseGroupMap(raw).get(gid)
      return raw && Object.hasOwn(raw, gid) ? toNumList(raw[gid]) : undefined
    }
    if (raw !== previous) {
      map = parseGroupMap(raw)
      previous = raw
    }
    return map.get(gid)
  }
}

/** 取生效值：**每次判定现读 `bot.cfg`**（控制台热改立即生效），缺键回落到 schema 默认值。 */
function effective(bot, field) {
  const cur = bot?.cfg?.[field]
  return cur === undefined ? configSchema[field]?.default : cur
}

/**
 * 运行时屏蔽（compat 网关的 `/ignore/*` 与控制台群卡片共用同一份）。
 * 除了任务要求的 `{ set, add, remove, list, has }`，额外给 `delete` 别名与迭代器：
 * kernel/compat-server.js 里那份实现是 `Set`（用 `delete` + `[...set]`），这样它可以**直接换成这一份**
 * 而不用改写法（见汇报里的接线建议）。
 */
function createRuntimeIgnore() {
  const set = new Set()
  const norm = (gid) => String(Number(gid))
  return {
    set,
    add(gid) {
      const g = norm(gid)
      if (!/^\d+$/.test(g)) throw new Error(`群号不合法: ${gid}`)
      set.add(g)
      return [...set]
    },
    remove(gid) {
      set.delete(norm(gid))
      return [...set]
    },
    delete(gid) {
      set.delete(norm(gid))
      return [...set]
    },
    list() {
      return [...set]
    },
    has(gid) {
      return set.has(norm(gid))
    },
    [Symbol.iterator]() {
      return set[Symbol.iterator]()
    },
  }
}

/** 冷却判定：距上次不足 ms → 还在冷却；否则记下这次。旧 inCooldown 的语义（放行才点时间戳）。 */
function inCooldown(scratch, key, ms) {
  const now = Date.now()
  if (now - (scratch[key] || 0) < ms) return true
  scratch[key] = now
  return false
}

/** 同一聊天内不同人共用轮换，回戳与纯呼名各自独立。 */
function pickLine(bot, scratch, pool, fallback) {
  const limit = Math.max(0, Math.min(configSchema.lineHistorySize.max, Math.trunc(effective(bot, 'lineHistorySize')) || 0))
  const recent = scratch['gate-wake:lines:' + pool] ??= []
  try {
    const picked = bot.linesPool?.pick?.(pool, recent, limit)
    if (typeof picked === 'string' && picked) return picked
  } catch (e) {
    bot.log.warn(`句池 ${pool} 取句失败: ${e.message}`)
  }
  return pickFreshLine(fallback, recent, limit)
}

/**
 * 反查被引消息的发送者（唤醒判定用；只看发送者，不下载图）。
 * 使用已有引用身份或与 before-turn 共用同一次查询，
 * 最后从群历史里找。全拿不到 = 当没叫本机（宁可漏唤醒，不越界插话）。
 */
async function quotedSenderOf(bot, ev) {
  if (ev.quotedSenderQq != null) return ev.quotedSenderQq
  if (ev.quotedSenderId != null) return ev.quotedSenderId
  if (ev._scratch?.quote?.senderId != null) return ev._scratch.quote.senderId
  if (!ev.replyToId) return null
  try {
    const msg = await loadQuotedMessage(ev, bot.onebot)
    const uid = msg?.sender?.user_id ?? msg?.user_id
    if (uid != null) return uid
  } catch (e) {
    bot.log.warn(`引用反查失败 (rid=${ev.replyToId}): ${e.message}`)
  }
  return null
}

function selfIdOf(bot, ev) {
  return bot.onebot?.selfId ?? bot.selfId ?? ev.selfId ?? null
}

async function isQuotingSelf(bot, ev) {
  if (!ev.replyToId) return false
  const selfId = selfIdOf(bot, ev)
  if (!selfId) return false
  const sender = await quotedSenderOf(bot, ev)
  return sender != null && String(sender) === String(selfId)
}

/**
 * 该群生效的唤醒词（含人设词表）：
 *   ① persona-voice 挂的 `bot.readWakeWords`（人设 `.wake.txt` 覆盖全局 `*`，群号专属叠加）；
 *   ② 它没注册/返回空时，回落内核解析好的 `bot.core.keywordTable`（`pluginConfig['gate-wake'].keywords`）。
 */
function wakeWordsOf(bot, gid) {
  const norm = (list) => list.map((x) => String(x ?? '').trim().toLowerCase()).filter(Boolean)
  try {
    const v = bot.readWakeWords?.(gid)
    const list = Array.isArray(v) ? v : Array.isArray(v?.words) ? v.words : []
    if (list.length) return norm(list)
  } catch (e) {
    bot.log.warn(`读唤醒词失败: ${e.message}`)
  }
  const table = bot.core?.keywordTable
  if (!table || typeof table !== 'object') return []
  const global = Array.isArray(table['*']) ? table['*'] : []
  const extra = gid != null && gid !== '' && Array.isArray(table[String(gid)]) ? table[String(gid)] : []
  return norm([...global, ...extra])
}

/** 命中哪个唤醒词（包含匹配、大小写不敏感）；没词表 = 不启用关键词唤醒（不自己造词，通用词会误触发） */
function matchKeyword(bot, ev) {
  const text = String(ev.text || '').toLowerCase()
  if (!text) return null
  return wakeWordsOf(bot, ev.groupId).find((k) => text.includes(k)) || null
}

/**
 * "叫了本机但没正文" → 先答应一声（纯 @ / 纯呼名 / 只引用 三种入口共用）。
 * ⚠️ 直接发罐头句、**不走模型**：秒回且零 token；引用[对方那条呼叫消息]回复，看起来才像在应他；
 *    重复应答的间隔不影响接话窗口。
 */
async function ackCall(bot, ev, why) {
  const scratch = scratchOf(bot, ev.chatKey)
  const key = `callAck:${ev.sender?.qq ?? ''}`
  if (effective(bot, 'callAck') === false) return
  if (inCooldown(scratch, key, effective(bot, 'callAckMs'))) return
  const line = pickLine(bot, scratch, 'callAck', DEFAULT_ACK)
  bot.log.debug(`${why}: 先答应一声`)
  // ⚠️ 必须走 deliver（唯一出站口）：脱敏/留档/引用定夺都在里面
  await bot.deliver(ev.chatKey, line, { replyTo: ev.messageId, turnCtx: null })
}

/** 答应一声 + 开窗口 + 这条到此为止（不进模型） */
async function ackAndWait(bot, ev, why) {
  // Register before awaiting the send, so a quick supplement cannot slip through.
  bot.conversation.open(ev.chatKey, ev.sender?.qq, { replyToId: ev.replyToId, images: [...ev.images] })
  ev._scratch.finishWake?.()
  await ackCall(bot, ev, why)
  ev.stopped = true
  ev.stopReason = `gate-wake:followup(${why})`
}

/**
 * 被戳（OneBot notice：notice_type=notify / sub_type=poke）→ 回戳 **+** 回一句句池话。
 * 事件形态由 format.normalizeEvent 塞进 `ev._scratch.notice`；
 * `ev.mentionedSelf` 已在那边按 target_id === selfId 算好 —— 戳别人的不理。
 *
 * ⚠️ 回戳和回话**不是二选一**（2026-10-31 修）：原来「poke 成功就 return」，
 *    而 NAS 上的 NapCat 支持 send_poke 且一直成功 → 人设 `## poke` 句池**永远发不出去**，
 *    只看到一个回戳、群里一句话没有。戳一戳本来就是轻交互，两样都做才像被戳了有反应。
 */
async function handlePoke(bot, ev, notice) {
  // notice 永远不是聊天消息：这条到此为止，哪怕不回（否则宽松模式下空正文会进模型）
  ev.stopped = true
  ev.stopReason = 'gate-wake:poke'
  if (effective(bot, 'pokeBack') === false || !ev.mentionedSelf) return
  const poker = notice?.userId ?? ev.sender?.qq ?? null
  const scratch = scratchOf(bot, ev.chatKey)
  // 主动戳后对方立刻戳回来，到这里收住。与普通回戳的冷却分开。
  const last = scratch.activePoke
  if (last?.user === poker && Date.now() - last.at < 10000) return
  if (inCooldown(scratch, `poke:${poker ?? ''}`, effective(bot, 'pokeCooldownMs'))) return
  // 回戳是锦上添花：适配器没有 poke / 本机 QQ 不支持 send_poke / 接口抽风，都不该连带着把话也吞了
  let poked = false
  try {
    if (typeof bot.onebot?.poke === 'function') poked = await bot.onebot.poke(ev.chatKey, poker)
    else bot.log.debug(`[戳一戳] 适配器没有 poke，只回一句`)
  } catch (e) {
    bot.log.warn(`回戳失败 (${ev.chatKey}): ${e.message}（照常回一句）`)
  }
  bot.log.info(`[戳一戳] ${ev.chatKey} user=${poker} 戳了本机 → ${poked ? '回戳 + 回一句' : '回一句'}`)
  await bot.deliver(ev.chatKey, pickLine(bot, scratch, 'poke', DEFAULT_POKE))
}

const RECALL_INTERNAL = /Timeout|NTEvent|EventRet|decode failed|recallMsg|result\s*[:=]?\s*7/i

/**
 * 撤回失败时给群里看的话术：**绝不回显协议端原始报错**（NTEvent/EventRet/decode failed…）。
 * 2026-10-23 15:37 线上事故：适配器把 `wording` 原样拼进 `res.msg`，gate-wake 又原样贴进群里。
 */
function recallFailureNote(res) {
  const raw = String(res?.raw || '')
  const msg = String(res?.msg || '')
  if (RECALL_INTERNAL.test(raw) || RECALL_INTERNAL.test(msg)) {
    return '撤回没成功：撤回接口超时/返回异常（这条可能已经过期、被删了，或协议端临时抽风）'
  }
  if (/超时/.test(msg)) return '撤回没成功：撤回接口超时（这条可能已经过期，或协议端临时故障）'
  if (/权限|permission|denied/i.test(msg)) return '撤回没成功：本机没有权限撤这条消息'
  if (msg && msg.length <= 80 && !/[\n{}]/.test(msg)) return msg // 适配器给的人话
  return '无法撤回（可能不是本机能撤的消息、没权限，或超过时限）'
}

/**
 * "引用一条消息 + 说撤回" → 撤那一条。返回 true = 已处理（调用方直接 return）。
 * ⚠️ 同一条只试一次：以前批量撤回时对同一条反复重试, 每条都超时, 把群刷爆了。
 */
async function tryRecall(bot, ev) {
  if (!ev.replyToId || !/^(?:请|帮我|麻烦|请帮我)?\s*(?:(?:撤回|撤掉)(?:一下)?(?:这条(?:消息)?|它)?|(?:撤销|回收|删除)(?:一下)?(?:这条(?:消息)?|它)|把(?:它|这条(?:消息)?)撤了|撤了这条(?:消息)?)(?:吧|下)?[。！!]*$/u.test(String(ev.text || '').trim())) return false
  const source = await loadQuotedMessage(ev, bot.onebot).catch(() => null)
  if (!source) {
    ev.stopped = true
    ev.stopReason = 'gate-wake:recall-unverified'
    await bot.deliver(ev.chatKey, '无法核实引用属于本聊天，没有尝试撤回。')
    return true
  }
  const scratch = scratchOf(bot, ev.chatKey)
  const tried = (scratch.recallTried ||= new Set())
  const key = String(ev.replyToId)
  if (tried.has(key)) {
    await bot.deliver(ev.chatKey, '🙅 这条已经试过撤回啦，撤不掉就别难为人家了嘛～')
    ev.stopped = true
    return true
  }
  if (tried.size > 500) tried.clear()
  tried.add(key)
  // 适配器 recall() 返回 `{ok, msg}` 且**不抛错**（超时也包成 ok:false）；改成抛错的实现也一并认。
  try {
    const res = await bot.onebot.recall(ev.replyToId)
    const ok = res === true || res?.ok === true
    if (ok) {
      bot.log.info(`已撤回消息 (${ev.chatKey}, rid=${ev.replyToId})`)
      await bot.deliver(ev.chatKey, '✅ 已撤回那条消息~')
    } else {
      bot.log.warn(`[撤回] ${ev.chatKey} rid=${ev.replyToId} 失败：${String(res?.raw || res?.msg || '').slice(0, 500)}`)
      await bot.deliver(ev.chatKey, `🙅 ${recallFailureNote(res)}\u3000剩下还超时内的可以继续引用着撤～`)
    }
  } catch (e) {
    bot.log.warn(`[撤回] ${ev.chatKey} rid=${ev.replyToId} 请求异常：${String(e?.message || e).slice(0, 500)}`)
    await bot.deliver(ev.chatKey, `🙅 ${recallFailureNote({ raw: e?.message })}\u3000剩下还超时内的可以继续引用着撤～`)
  }
  ev.stopped = true
  ev.stopReason = 'gate-wake:recall'
  return true
}

export default {
  id: 'gate-wake',
  title: '门禁与唤醒',
  order: 10,
  configSchema,

  // 只在装配时迁移旧单位。关键词冷却使用毫秒，接话窗口沿用旧键名、值按秒存。
  migrateConfig(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw
    const cd = Number(raw.keywordCooldownMs)
    if (raw.keywordCooldownUnit !== '毫秒' && Number.isFinite(cd) && cd > 0) {
      raw = { ...raw, keywordCooldownMs: Math.round(cd < 1000 ? cd * 1000 : cd), keywordCooldownUnit: '毫秒' }
    }
    const n = Number(raw.groupFollowUpMs)
    if (!Number.isFinite(n) || n < 1000) return raw
    return { ...raw, groupFollowUpMs: Math.min(600, Math.round(n / 1000)) }
  },

  setup(bot) {
    // ── 运行时屏蔽：挂在 bot 与共享的 bot.state 上（:3971/ignore/* 与控制台群卡片读同一份） ──
    // 不放插件私有 Map：控制台/HTTP 端点从内核那边也要拿到它，而 state 是所有插件共享的实例。
    const runtimeIgnore = createRuntimeIgnore()
    const blocked = groupLookup()
    const allowed = groupLookup()
    bot.runtimeIgnore = runtimeIgnore
    Object.defineProperty(bot, 'runtimeIgnoreSet', {
      get: () => runtimeIgnore.set,
      configurable: true,
    })
    if (bot.state && typeof bot.state === 'object') {
      bot.state.runtimeIgnore ||= runtimeIgnore
      bot.state.runtimeIgnoreSet ||= runtimeIgnore.set
    }
    // 现读：内核/控制台若替换了 runtimeIgnore，以它为准（没有就用本插件这份）
    const runtimeOf = (b) => b.runtimeIgnore ?? b.state?.runtimeIgnore ?? runtimeIgnore

    // 贴回应或主动戳人时再次核实当前名单。私聊没有群名单，仍受全局名单限制。
    if (bot.shared) bot.shared.canReactWith = (gid, qq) => {
      if (gid && blocked(effective(bot, 'groupUserBlocklist'), gid)?.includes(qq)) return false
      if (qq === Number(bot.cfg.adminQq)) return true
      const members = gid && allowed(effective(bot, 'groupUserAllowlist'), gid)
      const users = toNumList(effective(bot, 'allowedUsers'))
      return (!members?.length || members.includes(qq)) && (!users.length || users.includes(qq))
    }
    if (bot.shared) bot.shared.activePoke = (chat, user) => {
      if (!effective(bot, 'enabled') || !effective(bot, 'activePoke')) return null
      const scratch = scratchOf(bot, chat)
      const ms = Math.min(3600, Math.max(30, Number(effective(bot, 'activePokeCooldownSec')) || 300)) * 1000
      if (scratch.activePoke && Date.now() - scratch.activePoke.at < ms) return null
      return () => { scratch.activePoke = { user, at: Date.now() } }
    }

    /** 门禁拦下：统一置 stopped + 原因（后续阶段全跳过 = 不写留档、不采集表情） */
    const stopGate = (ev, why, reason) => {
      bot.log.debug(why)
      ev.stopped = true
      ev.stopReason = `gate-wake:${reason}`
    }

    // ── pre-gate：硬门禁（fail-closed 阶段；异常会被内核当"拦住"，所以只做纯判断） ──
    bot.on('pre-gate', (ev) => {
      // 内核 normalizeEvent 已按 adminQq 填 sender.isMaster；本插件 adminQq 配了就以它为准
      // （配置迁移时 admins 可能不止一个，靠这一手兜底）。
      if (ev.sender && bot.cfg.adminQq) ev.sender.isMaster = String(ev.sender.qq) === String(bot.cfg.adminQq)

      // ⚠️ 下面的 effective() 每次判定都现读 `bot.cfg`（控制台热同步就地改这个对象 → 热改立即生效）
      const isMaster = ev.sender?.isMaster === true
      const qq = Number(ev.sender?.qq)
      const runtime = runtimeOf(bot)
      // 通知事件（入群/退群/戳一戳…）不是"某个人发的消息"：③④ 的用户级白名单不能套在它身上
      // （否则配了群内白名单的群，新人永远不在名单里 → 入群欢迎永远不触发）。
      // ①② 是群级屏蔽 / 用户黑名单语义，通知同样适用（屏蔽群不欢迎、拉黑的人入群也不欢迎）。
      const isNotice = Boolean(ev._scratch?.notice)

      if (ev.isGroup) {
        const gid = String(ev.groupId)
        // ① 群内黑名单**最高优先**：命中不回、不入站（连留档都不写），主人也不例外
        if (blocked(effective(bot, 'groupUserBlocklist'), gid)?.includes(qq)) {
          return stopGate(ev, `忽略群 ${gid} 黑名单用户 ${qq}（不回、不入站）`, 'blocklist')
        }
        // ② 群屏蔽：静态配置 + 运行时（compat 网关 /ignore/*、控制台群卡片；API 或裸 Set 两种持有形态都认）
        const ignored = toNumList(effective(bot, 'ignoreGroups')).includes(Number(ev.groupId))
        const runtimeIgnored = runtime?.has?.(gid) === true || runtime?.has?.(Number(ev.groupId)) === true
        if (ignored || runtimeIgnored) {
          return stopGate(ev, `忽略群 ${gid}（ignoreGroups/runtimeIgnore）`, 'ignore-group')
        }
        if (!isNotice) {
          // ③ 群内白名单：该群配了非空白名单时，非主人不在名单 → 拦
          const allow = allowed(effective(bot, 'groupUserAllowlist'), gid)
          if (allow?.length && !isMaster && !allow.includes(qq)) {
            return stopGate(ev, `群 ${gid} 白名单外用户 ${qq}`, 'group-allowlist')
          }
        }
      }

      if (!isNotice) {
        // ④ 全局允许用户：群聊 + 私聊都生效；主人永远放行（旧 isAllowed 的语义 + 主人豁免）
        const users = toNumList(effective(bot, 'allowedUsers'))
        if (users.length && !isMaster && !users.includes(qq)) {
          return stopGate(ev, `忽略未授权用户 ${qq}（allowedUsers）`, 'allowed-users')
        }
      }
    })

    // ── intercept：免模型拦截（戳一戳 / 撤回 / 审批应答） ──
    bot.on('intercept', async (ev) => {
      if (ev.stopped) return

      // 戳一戳：OneBot 里它是 notice，不是 message；format.normalizeEvent 把它原样塞在 ev._scratch.notice。
      const notice = ev._scratch?.notice
      if (notice && notice.type === 'notify' && notice.subType === 'poke') return handlePoke(bot, ev, notice)

      // 撤回：引用一条 + 说撤回
      if (await tryRecall(bot, ev)) return

      // 审批应答：挂起状态在内核，插件只负责"给内核一个优先处理的机会"。
      // 契约没定回调名 → 认 bot.onApprovalReply / bot.approval.handle；没有就跳过（消息照常往下走）。
      const answer = bot.onApprovalReply || bot.approval?.handle
      if (typeof answer === 'function') {
        try {
          if (await answer(ev)) {
            ev.stopped = true
            ev.stopReason = 'gate-wake:approval'
          }
        } catch (e) {
          bot.log.warn(`审批应答处理失败: ${e.message}`)
        }
      }
    })

    // 只在同一人的明确呼叫尚未完成准入时排一下顺序。其他人、命令、模型和媒体处理都不在此队列里。
    const admitting = new Map()
    // ── wake：唤醒判定（顺序:@ → 引用本机 → 关键词 → 候选接话窗口） ──
    bot.on('wake', async (ev) => {
      if (ev.stopped || ev.wake) return // 别的插件（/history、自发接话）已经定了就不抢
      // notice 永远不是"聊天正文"（戳一戳/撤回/入群/点赞通知…）：绝不进模型。
      // 戳一戳在 intercept 已处理并 stop；其余 notice 到这里直接放弃。
      // （曾经漏了这条：点赞通知没有 user_id/group_id → 被下面"私聊永远算被叫"放行，造出空对话）
      if (ev._scratch?.notice) return

      if (bot.shared.awake?.isActive(ev.chatKey)) {
        const keyword = ev.isGroup ? matchKeyword(bot, ev) : null
        ev._scratch.awakeNormalWake = !ev.isGroup ? { kind: 'private' }
          : ev.mentionedSelf ? { kind: 'at' }
            : await isQuotingSelf(bot, ev) ? { kind: 'quote' }
              : keyword ? { kind: 'keyword', keyword }
                : bot.cfg.groupAtRequired === false ? { kind: 'at' } : null
        ev.wake = { kind: 'awake', reason: '自由时间持续接收' }
        return
      }

      // 私聊永远算被叫
      if (!ev.isGroup) {
        ev.wake = { kind: 'private' }
        return
      }

      const keyword = ev.mentionedSelf ? null : matchKeyword(bot, ev)
      const key = ev.chatKey + '/' + ev.sender.qq
      const prior = admitting.get(key)
      if (prior || ev.mentionedSelf || ev.replyToId || keyword) {
        const { promise, resolve } = Promise.withResolvers()
        admitting.set(key, promise)
        ev._scratch.finishWake = () => {
          if (admitting.get(key) === promise) admitting.delete(key)
          delete ev._scratch.finishWake
          resolve()
        }
        if (prior) await prior
      }
      const hasBody = Boolean(String(ev.text || '').trim())
        || (ev.images?.length ?? 0) > 0
        || (ev.files?.length ?? 0) > 0

      // ① @本机（最明确）
      if (ev.mentionedSelf) {
        if (!hasBody && !ev.replyToId) {
          // 纯 @(无正文无引用)：先不答，答应一声 + 等同一人补正文
          return ackAndWait(bot, ev, '纯@(无正文)')
        }
        // 有正文直接答；纯 @ + 带引用也直接答 —— 引用本身就是"我在说这条"，
        // 把被引内容当正文回应（手册 §2.3）
        ev.wake = { kind: 'at' }
        return
      }

      // ② 引用本机消息 = 在跟本机说话（哪怕没 @）—— 靠**代码**反查被引发送者，引用别人的不算（不越界）
      if (ev.replyToId && await isQuotingSelf(bot, ev)) {
        if (!hasBody) return ackAndWait(bot, ev, '纯引用(无正文)')
        ev.wake = { kind: 'quote' }
        return
      }

      // ③ 关键词（支持人设热读词表；取不到 = 不启用，回落由 persona-voice 负责）
      if (keyword) {
        // 纯呼名：复用"纯 @"那套（开窗口等补正文），且**在冷却之前**、**不点冷却** ——
        // 否则"刚聊完再喊一声 + 补正文"整段没人应
        if (isNameOnlyCall(ev.text, keyword)) {
          return ackAndWait(bot, ev, `纯呼名「${keyword}」(不参与冷却)`)
        }
        const scratch = scratchOf(bot, ev.chatKey)
        const cdMs = bot.conversation.hasOpen(ev.chatKey, ev.sender.qq) ? 0 : Math.max(0, Number(effective(bot, 'keywordCooldownMs')) || 0)
        if (inCooldown(scratch, 'keywordWakeAt:' + ev.sender.qq, cdMs)) {
          // 被挡不延长冷却，不逐条写未唤醒日志，也不堵死下游主动接话。
          ev.stopReason = 'gate-wake:keyword-cooldown'
          return
        }
        bot.log.debug(`关键词唤醒「${keyword}」 user=${ev.sender?.qq}`)
        ev.wake = { kind: 'keyword', keyword }
        return
      }

      // ④ Candidate only: the model decides whether this is still addressed to it.
      if (bot.conversation.capture(ev)) return

      // ⑤ groupAtRequired=false = 整群当对话态（旧 groupConversationTtlMs 的宽松分支，新契约没有 TTL）
      if (bot.cfg.groupAtRequired === false) {
        ev.wake = { kind: 'at' }
        return
      }
      // 未被 @/引用/接续/关键词唤醒：不设 ev.stopped —— 这条消息本身不进模型，
      // 但内核会把它交给「主动接话」看看要不要捡成接话时机（见 kernel/pacing.js 的 consider）。
      ev.stopReason = 'gate-wake:not-woken'
    })
  },
}
