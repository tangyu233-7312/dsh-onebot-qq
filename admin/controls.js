import { MERGE_DEFAULTS, REPLY_DEFAULTS } from '../kernel/pacing-defaults.js'
import { SUBMISSION_FAILURE_TEXT, TOOL_INITIATIVES, TOOL_POLICY_DEFAULTS } from '../kernel/config-store.js'
import { PROMPT_TEXT_DEFS } from '../kernel/prompt-texts.js'

// ============================================================
// 注册表 ①：核心开关（映射 raw 配置顶层键）
// ============================================================

/**
 * @typedef {object} ControlDef
 * @property {string} key       面板/白名单键 = raw 配置点路径
 * @property {string} group     控制台页签（首次出现顺序 = 标签页顺序）
 * @property {'bool'|'int'|'float'|'str'|'text'|'enum'|'group'|'info'} type
 * @property {string} label
 * @property {string} [unit]    面板单位（分钟/秒/%/字/毫秒/次）
 * @property {number} [scale]   面板值 × scale = 存储值（只在读写边界换算）
 * @property {number} [min]     面板值下限
 * @property {number} [max]     面板值上限
 * @property {number} [step]
 * @property {Array|object[]} [options]
 * @property {string} [hint]
 * @property {unknown} [default] 配置缺键时的默认值（存储单位）
 * @property {boolean} [secret] 秘密字段：面板只回显占位符
 * @property {string} [text]  `type:'info'` 的说明正文（原样给前端，不参与读写）
 * @property {string[]} [suggestions] str 控件的输入建议（前端渲染成 datalist）
 */
export const CORE_CONTROLS = [
  // ── 群聊页顶部：主人 QQ（全局唯一身份）──────────────────────
  {
    key: 'adminQq', group: '群聊', type: 'int', label: '主人 QQ',
    min: 1, max: 99999999999, step: 1, default: 0,
    hint: '必填：只有这个 QQ 的私聊豁免出口脱敏，群里的“主人指令”也按它判。改完热生效（下一条消息起）。',
  },

  // ── OneBot 连接（对接任意 OneBot v11 协议端）──────
  {
    key: 'info.onebot', group: 'OneBot 连接', type: 'info',
    text: 'WebSocket 接收入站消息，HTTP 用于调用协议端。跨机器部署时，两个地址都应指向协议端所在的主机。',
  },
  {
    key: 'onebot.wsUrl', group: 'OneBot 连接', type: 'str', label: 'OneBot v11 正向 WS 地址',
    default: 'ws://127.0.0.1:3001',
    hint: '协议端的 WebSocket 服务地址（入站消息从这里来）。改了会重新连接。',
  },
  {
    key: 'onebot.wsToken', group: 'OneBot 连接', type: 'str', label: 'WS Token', secret: true, default: '',
    hint: '可留空。填了就是 OneBot 的 access_token（走 Authorization: Bearer）。',
  },
  {
    key: 'onebot.httpUrl', group: 'OneBot 连接', type: 'str', label: 'OneBot HTTP API 地址',
    default: 'http://127.0.0.1:3000',
    hint: '发消息 / 查群列表 / 取头像走这个 HTTP API。',
  },
  {
    key: 'onebot.httpToken', group: 'OneBot 连接', type: 'str', label: 'HTTP Token', secret: true, default: '',
    hint: '多数实现可留空；强制鉴权的实现（如 SnowLuma）必填，与协议端的 HTTP token 一致。',
  },

  // ── 出站（回复长度 / 长文卡片 / 引用）───────────────────────
  {
    key: 'outbound.submissionFailureText', group: '消息设置', type: 'text', label: '消息提交失败提示',
    default: SUBMISSION_FAILURE_TEXT,
    hint: '普通对话建会话或提交失败时发给 QQ 的文字。不会附加内部错误。留空后不发，主动接话失败始终保持安静。',
  },
  {
    key: 'outbound.replyMaxLength', group: '消息设置', type: 'int', label: '单条字数上限',
    min: 100, max: 100000, step: 100, default: 3000,
    hint: '网关硬上限：超过直接报错，让模型精简重发；兜底路径会在换行处切段逐条发。',
  },
  {
    key: 'outbound.longForwardThreshold', group: '消息设置', type: 'int', label: '长文卡片阈值', unit: '字',
    min: 0, max: 100000, step: 100, default: 400,
    hint: '正文超过这个字数就打成一张合并转发卡片（不刷屏）；0 = 用单条字数上限（等于关掉卡片）。',
  },
  {
    key: 'outbound.longForwardChunkSize', group: '消息设置', type: 'int', label: '长文卡片分片大小', unit: '字',
    min: 100, max: 5000, step: 100, default: 800,
    hint: '合并转发卡片里每个节点最多这么多字。',
  },
  {
    key: 'outbound.quoteAfterMsgs', group: '消息设置', type: 'int', label: '引用门槛（唤醒后插了几条才挂引用）',
    min: 0, max: 50, step: 1, default: 3,
    hint: '本群在“唤醒那条”之后又插了 N 条才允许挂引用；0 = 一律不自动挂。',
  },
  {
    key: 'outbound.visitPrivateAllowed', group: '群聊', type: 'bool', label: '串门也允许发到别的私聊', default: false,
    hint: '主人私聊里它可以指定别的会话为目标（串门）。**发到群永远允许**；'
      + '打开这个开关后 `private:<QQ号>` 也放行 —— 也就是它能主动私聊任何人，出事难收回，默认关。',
  },
  {
    key: 'outbound.groupContextCount', group: '群聊', type: 'int', label: '入站条数上限',
    min: 0, max: 50, step: 1, default: 10,
    hint: '**每轮最多带几条“还没给它看过的”群消息**（不是固定带这么多）。\n'
      + '只取新来的群消息，按时间从旧到新排列，不含本条。回看时长在「群聊上文与总结」中设置。'
      + '新消息超过 N 条时**只给最后 N 条，更早的直接丢弃、之后也不会补** —— 所以这是个封顶值。\n'
      + '调大后可参考更多前文。实际输入量还取决于消息长度和引用层数。\n'
      + '0 = 完全不带上文；一般 10~20 够用；要一次性看很多条用 `/history N`，别靠这里顶。',
  },

  // ── 静默合批（连发的几条并成一轮）──────────────────────────
  {
    key: 'pacing.merge.enabled', group: '消息设置', type: 'bool', label: '静默合批（连发的几条并成一轮）', default: true,
    hint: '同群连着叫它的几条消息并成一轮。普通私聊还需设置下方的等待时间。',
  },
  {
    key: 'pacing.merge.privateWindowMs', group: '消息设置', type: 'int', label: '私聊连发等待', unit: '毫秒',
    min: 0, max: 10000, step: 1, default: MERGE_DEFAULTS.privateWindowMs,
    hint: '0 立即提交。填 500 会等最后一条之后安静 500 毫秒再一起回答，受合批最长等待限制。正在回复时直接插话，临时会话不合并。',
  },
  {
    key: 'pacing.merge.windowMs', group: '消息设置', type: 'int', label: '合批等待（冷清时）', unit: '毫秒',
    min: 0, max: 10000, step: 100, default: 2000,
    hint: '上一条离得比较久（不是连发）时，单条只等这么久就发车。',
  },
  {
    key: 'pacing.merge.directWindowMs', group: '消息设置', type: 'int', label: '明确提问首条等待上限', unit: '毫秒',
    min: 0, max: 10000, step: 100, default: 1000,
    hint: '群里单独 @ 或引用机器人并带文字时，首条最多等这么久。连续补充恢复常规合批。0 沿用原等待时间。',
  },
  {
    key: 'pacing.merge.windowActiveMs', group: '消息设置', type: 'int', label: '合批等待（对话进行中）', unit: '毫秒',
    min: 0, max: 10000, step: 100, default: 4000,
    hint: '上一条消息来得近（正在聊）时多等一会儿，把 3~5 秒内的几条收成一轮再答。',
  },
  {
    key: 'pacing.merge.activeGapMs', group: '消息设置', type: 'int', label: '对话判定（距上一条多久算在聊）', unit: '毫秒',
    min: 1000, max: 120000, step: 500, default: 15000,
    hint: '上一条离这条 ≤ 本值 → 用「对话进行中」的等待窗口；否则用「冷清时」。',
  },
  {
    key: 'pacing.merge.maxWaitMs', group: '消息设置', type: 'int', label: '合批最长等待', unit: '毫秒',
    min: 0, max: 15000, step: 100, default: 6000,
    hint: '刷屏时窗口会被不断重置，这是硬上限，到点必须发车。',
  },
  {
    key: 'pacing.merge.skipIfSlowMs', group: '消息设置', type: 'int', label: '慢群不等阈值', unit: '毫秒',
    min: 0, max: 600000, step: 1000, default: 30000,
    hint: '距上一条群消息超过这个间隔 = 不是连发，直接回答、不进合批。',
  },

  // 工具使用只调整 QQ 对话策略和诊断，保留 DSH 的工具声明、调用权限与插话机制。
  {
    key: 'toolPolicy.enabled', group: '工具使用', type: 'bool', label: '主动使用工具', default: TOOL_POLICY_DEFAULTS.enabled,
    hint: '在对话中提示模型自行查证、了解话题。关闭后仍能调用已授权的工具。不会唤醒群聊，也不会按关键词自动执行。',
  },
  {
    key: 'toolPolicy.initiative', group: '工具使用', type: 'enum', label: '工具使用倾向', default: TOOL_POLICY_DEFAULTS.initiative,
    options: Object.entries(TOOL_INITIATIVES).map(([value, label]) => ({ value, label })),
    hint: '开启「主动使用工具」时生效。谨慎侧重必要核实，自然主动鼓励按需了解，积极探索更鼓励深入话题。各档都由模型决定是否调用。',
  },
  {
    key: 'toolPolicy.followThrough', group: '工具使用', type: 'bool', label: '判断是否需要补查', default: TOOL_POLICY_DEFAULTS.followThrough,
    hint: '提示模型在结果缺少关键依据时继续查证，信息够用就回答。只调整提示，不设置固定查询次数。',
  },
  {
    key: 'toolPolicy.privateFinal', group: '工具使用', type: 'bool', label: '私聊提前收尾', default: TOOL_POLICY_DEFAULTS.privateFinal,
    hint: '普通私聊答完或等对方回复时，模型明确标记完成、文字确认送达且没有新输入，才可请求提前结束。关闭后，首条和后续发送都不申请提前收尾。',
  },
  {
    key: 'toolPolicy.privateSeries', group: '工具使用', type: 'bool', label: '连续文字发送后允许收尾',
    parentKey: 'toolPolicy.privateFinal', default: TOOL_POLICY_DEFAULTS.privateSeries,
    hint: '开启「私聊提前收尾」时生效。同一轮内逐次发送到当前私聊，每步只发一条普通文字且均确认成功，最后一次明确完成才可申请。自动拆条、并行发送或穿插其他工具时不申请。',
  },
  {
    key: 'toolPolicy.diagnostics', group: '工具使用', type: 'bool', label: '工具使用诊断', default: TOOL_POLICY_DEFAULTS.diagnostics,
    hint: '「总览 → 最近回复诊断」显示近期工具明细，按轮分别统计私聊首发与后续发送的收尾情况。仅存内存，重启清零，不记录正文或参数。关闭不影响收尾和原有回复统计。',
  },
  {
    key: 'toolPolicy.privateObserve', group: '工具使用', type: 'bool', label: '查询后连续收尾',
    parentKey: ['toolPolicy.privateFinal', 'toolPolicy.privateSeries', 'toolPolicy.diagnostics'],
    default: TOOL_POLICY_DEFAULTS.privateObserve,
    options: [{ value: false, label: '关闭' }, { value: true, label: '仅观察' }],
    hint: '同时开启私聊提前收尾、连续文字发送和工具使用诊断时，统计多发、插话和回看视频后拟结束的情况。只观察，不请求结束，不影响后续回复。关闭后暂停统计，重启清零。',
  },

  // ── 主动接话：没人叫也偶尔接一句（高级项默认折叠）─────────────
  // 频率口径只有一种：实际间隔 = max(最小间隔, 60 分钟 ÷ 每小时次数)。
  {
    key: 'pacing.reply.enabled', group: '主动接话', type: 'bool', label: '允许主动接话（没人叫也偶尔接一句）', default: false,
    hint: '关掉后只在被叫时回话。开 = 到点看群里聊得怎么样，合适就接一句；每个群还要在「群聊」页勾「允许主动接话」，两处都开才生效。',
  },
  {
    key: 'pacing.reply.hourlyMax', group: '主动接话', type: 'int', label: '每小时最多主动接话', unit: '次',
    min: 0, max: 10, step: 1, default: 6,
    hint: '硬上限（不是每条消息的概率）。调大后两次间隔会自动按 60÷次数 收紧；0 = 关。',
  },
  {
    key: 'pacing.reply.minGapMs', group: '主动接话', type: 'int', label: '两次机会至少间隔', unit: '分钟',
    scale: 60000, min: 1, max: 120, step: 1, default: 480000,
    hint: '两次“可以考虑开口”之间至少隔这么久；实际间隔 = max(本值, 60÷每小时次数)。',
  },
  {
    key: 'pacing.reply.silenceEnabled', group: '主动接话', type: 'bool', label: '群冷场时也主动找话', default: true,
    hint: '开 = 群里长时间没人说话也会主动起个话头（按「安静多久算冷场」判定）；'
      + '关 = 不再定时找话，只有群里出现新消息、且语境合适时才可能接一句。',
  },
  {
    key: 'pacing.reply.coldSilenceMs', group: '主动接话', type: 'int', label: '群里安静多久算冷场', unit: '分钟',
    scale: 60000, min: 1, max: 120, step: 1, default: 180000,
    hint: '群里没人说话超过这么久、又到了机会点 → 可能主动起个话头。',
  },
  {
    key: 'pacing.reply.sensitivity', group: '主动接话', type: 'int', label: '语境敏感度（越高越挑时机）', unit: '%',
    scale: 0.01, min: 0, max: 100, step: 5, default: REPLY_DEFAULTS.sensitivity,
    hint: '先给群消息按语境打分（问句、正在热聊、它很久没说话…分高；@别人、纯表情分低），分够高才接。',
  },
  {
    key: 'pacing.reply.maxChars', group: '主动接话', type: 'int', label: '主动接话最多多少字', unit: '字',
    min: 20, max: 500, step: 10, default: 140,
    hint: '提示里要求它主动接话别太长；超了照发但会记日志。',
  },
  {
    key: 'pacing.reply.groups', group: '主动接话', type: 'group', label: '允许主动接话的群',
    default: [],
    hint: '群号列表（空 = 没有群允许主动接话）。推荐在「群聊」页每张群卡片勾「允许主动接话」；这里和群卡片改的是同一份配置。',
  },
  // ── 私聊主动接话：与群聊分开开关，默认关 ────────────────────────
  // 实时额度（只读）：配置项只能写"设定多少"，写不了"已经用了多少"，
  // 而这块连着查了三次线上问题，必须能一眼看到。
  {
    key: 'info.privateUsage', group: '主动接话', section: '私聊主动接话', type: 'info',
    label: '当前额度',
    text: (kernel) => {
      const p = safePacing(kernel)?.private
      if (!p) return '（插件还没装配好，稍后再看）'
      if (p.enabled !== true) return '⏸ 私聊主动接话现在是关的（勾上「私聊也能主动接话」才会自己开口）'
      const list = p.usage || []
      if (!list.length) return '⚠️ 还没配「只对这些人主动」，也没配主人 QQ —— 没有可主动开口的对象'
      return list.map((u) => {
        const day = `今天 ${u.todayUsed}/${u.todayMax} 次`
        const hour = `这小时 ${u.hourUsed}/${u.hourMax} 次`
        const gap = u.nextAllowedMinutes > 0
          ? `距上次 ${u.lastFireMinutesAgo ?? 0} 分钟，还要再等 ${u.nextAllowedMinutes} 分钟`
          : (u.lastFireAt ? `距上次 ${u.lastFireMinutesAgo} 分钟（间隔够）` : '还没主动开口过')
        const blocked = u.blockedBy ? `\n   ⛔ 现在卡在：${u.blockedBy}` : ''
        return `📮 ${u.qq}：${day}　${hour}　${gap}${blocked}`
      }).join('\n')
    },
    hint: '这里是**实时状态**，不是配置。数字含义：今天已开口 / 每天上限、这小时已开口 / 每小时上限、距上次多久 / 还要等多久。\n'
      + '三个闸门任一没过都不会开口；下面「⛔ 现在卡在」会直接说清是哪一道。',
  },
  // ── 私聊主动接话：与群聊分开开关，默认关 ────────────────────────
  {
    key: 'pacing.reply.privateEnabled', group: '主动接话', section: '私聊主动接话', type: 'bool', label: '私聊也能主动接话', default: false,
    // hint 写成函数：这里的数字必须跟着配置走（用户改了参数，这段文字得过期）
    hint: (kernel) => {
      const p = safePacing(kernel)?.private || {}
      const cold = Math.round((Number(p.coldSilenceMs) || REPLY_DEFAULTS.privateColdSilenceMs) / 60000)
      const hourly = p.hourlyMax ?? REPLY_DEFAULTS.privateHourlyMax
      const daily = p.maxPerDay ?? REPLY_DEFAULTS.privateMaxPerDay
      const gap = Math.round((Number(p.minGapMs) || REPLY_DEFAULTS.privateMinGapMs) / 60000)
      return '开 = 一对一私聊里，对方有一阵没说话时可以自己起个话头（不必等你先开口）。\n'
        + `当前设置：安静 ${cold} 分钟才考虑、每小时最多 ${hourly} 次、每天最多 ${daily} 次、两次至少隔 ${gap} 分钟`
        + '（都在下面几项里改，改完这里会跟着变）。\n'
        + '总开关（允许主动接话）关掉时它也不工作；静默时段内同样不开口。'
    },
  },
  {
    key: 'pacing.reply.privateFriendsOnly', group: '主动接话', section: '私聊主动接话', type: 'bool', label: '私聊只对好友开口', default: true,
    hint: '开（推荐）：只对「好友名单」里的人主动发消息；名单取不到（协议端超时）时本轮一个都不开口，宁可不发也不群发。\n'
      + '关：白名单里的人都算——陌生人的临时会话也可能收到主动消息，一般不要关。',
  },
  {
    key: 'pacing.reply.privateColdSilenceMs', group: '主动接话', section: '私聊主动接话', type: 'int', label: '私聊安静多久才考虑开口', unit: '分钟',
    scale: 60000, min: 10, max: 1440, step: 10, default: REPLY_DEFAULTS.privateColdSilenceMs,
    hint: (kernel) => {
      const cur = Math.round((Number(safePacing(kernel)?.private?.coldSilenceMs) || REPLY_DEFAULTS.privateColdSilenceMs) / 60000)
      return `上一次说话（含它自己的回复）之后，超过这么久没动静才会考虑主动发一条。当前 ${cur} 分钟。`
    },
  },
  {
    key: 'pacing.reply.privateHourlyMax', group: '主动接话', section: '私聊主动接话', type: 'int', label: '每个私聊每小时最多', unit: '次',
    min: 0, max: 5, step: 1, default: REPLY_DEFAULTS.privateHourlyMax,
    hint: '单个私聊每小时最多主动几次；0 = 不主动。和「每天最多」「两次至少间隔」一起，三个闸门都满足才开口。',
  },
  {
    key: 'pacing.reply.privateMaxPerDay', group: '主动接话', section: '私聊主动接话', type: 'int', label: '每个私聊每天最多', unit: '次',
    min: 0, max: 20, step: 1, default: REPLY_DEFAULTS.privateMaxPerDay,
    hint: '单个私聊每天最多主动几次，次日 0 点重置。',
  },
  {
    key: 'pacing.reply.privateMinGapMs', group: '主动接话', section: '私聊主动接话', type: 'int', label: '两次主动至少间隔', unit: '分钟',
    scale: 60000, min: 5, max: 1440, step: 5, default: REPLY_DEFAULTS.privateMinGapMs,
    hint: (kernel) => {
      const cur = Math.round((Number(safePacing(kernel)?.private?.minGapMs) || REPLY_DEFAULTS.privateMinGapMs) / 60000)
      return `同一个私聊两次主动开口之间至少隔多久。当前 ${cur} 分钟。\n`
        + '**这是唯一的一项**（以前还有个「至少隔几小时」重复项，已合并到这里）。'
    },
  },
  {
    key: 'pacing.reply.privateQqs', group: '主动接话', section: '私聊主动接话', advanced: true, type: 'group', label: '只对这些人主动（QQ 号，留空 = 全部好友）',
    default: [],
    hint: '留空 = 好友名单里的所有人都可能在冷场时收到主动消息；写了 QQ 号就只对这几个（逗号分隔）。',
  },
  // ── 静默时段：这段时间内不主动开口（被叫照常回）──────────────────
  {
    key: 'pacing.reply.quietEnabled', group: '主动接话', section: '静默时段', type: 'bool', label: '静默时段内不主动开口', default: true,
    hint: '开（默认）：在下面这段小时数里，它不会主动起话头（群聊、私聊都停）；被 @ / 被叫时的正常回话不受影响。\n'
      + '**换个读法更直观**：把这里设成 0 点~7 点，就等于「7:00-24:00 允许它自己来找你，凌晨别打扰」。\n'
      + '关：24 小时都可能主动开口。',
  },
  {
    key: 'pacing.reply.quietStart', group: '主动接话', section: '静默时段', type: 'int', label: '静默开始', unit: '点',
    min: 0, max: 23, step: 1, default: 0,
    hint: '几点开始不主动说话（0~23）。默认 0 点；开始小于结束 = 跨零点区间。',
  },
  {
    key: 'pacing.reply.quietEnd', group: '主动接话', section: '静默时段', type: 'int', label: '静默结束', unit: '点',
    min: 0, max: 24, step: 1, default: 7,
    hint: '几点恢复主动说话（0~24）。默认 7 点。起止相同 = 不启用静默。',
  },
  // 提示词（2026-11-29）：原来只有「主动开口 / 收尾」四个框，其余全写死在代码里。
  // 现在所有注入文案都收进 kernel/prompt-texts.js，由下面的 PROMPT_TEXT_CONTROLS 生成到
  // 单独的「提示词」页；这一页只留一句指路，别再放重复控件（两个入口改同一个键会互相打架）。
  {
    key: 'info.promptTextsPage', group: '主动接话', section: '提示词（已搬到独立页）', type: 'info',
    text: '本页调整主动接话频率、冷场时间和拆条。主动开口文案在「人格 → 提示词」修改。群聊和私聊的表情包提醒在「能力 → 表情包」调整。',
  },
  {
    key: 'pacing.reply.style.splitEnabled', group: '主动接话', type: 'bool', label: '拆条（先短反应再补正话）', default: true,
    hint: '小概率把一条回复拆成两条发（先丢个短反应、隔一会儿补正话），治“每条一个路子”的机器感。',
  },
  {
    key: 'pacing.reply.style.splitProbability', group: '主动接话', type: 'int', label: '拆条概率', unit: '%',
    scale: 0.01, min: 0, max: 100, step: 5, default: 0.5,
    hint: '每次回话拆条的概率；太短的话不拆（见「高级」里的最小长度）。',
  },
  {
    key: 'pacing.reply.style.stickerEnabled', group: '表情包', section: '发送与轮换', type: 'bool', label: '允许提醒发表情包', default: true,
    parentKey: 'stickers.enabled',
    hint: '同时控制群聊和私聊的提醒。关闭后模型仍可主动挑图。禁止发图请关闭表情包发送或调整对应群的权限。',
  },
  {
    key: 'pacing.reply.style.stickerProbability', group: '表情包', section: '群聊提醒', type: 'int', label: '群聊表情包提醒概率', unit: '%',
    parentKey: ['stickers.enabled', 'pacing.reply.style.stickerEnabled'],
    scale: 0.01, min: 0, max: 100, step: 5, default: REPLY_DEFAULTS.style.stickerProbability,
    hint: '群聊符合语境和冷却条件时提示配图的概率。0 关闭群聊提醒。',
  },

  // ── 主动接话·高级（控制台折叠在「高级」按钮里，一般不用动）─────
  {
    key: 'pacing.reply.topicWindowMs', group: '主动接话', advanced: true, type: 'int', label: '机会窗口（到点后再等多久时机）', unit: '分钟',
    scale: 60000, min: 1, max: 30, step: 1, default: REPLY_DEFAULTS.topicWindowMs,
    hint: '到了机会点后在窗口里等一条“值得接”的消息；一直等不到就放弃这次机会（不硬凑）。',
  },
  {
    key: 'pacing.reply.topicMinMsgs', group: '主动接话', advanced: true, type: 'int', label: '窗口内至少几条消息才按话题接',
    min: 1, max: 20, step: 1, default: 3,
    hint: '窗口里消息太少就不按“话题”挑时机（防硬接）；冷场找话不受这条限制。',
  },
  {
    key: 'pacing.reply.style.splitMinLen', group: '主动接话', advanced: true, type: 'int', label: '拆条最小长度', unit: '字',
    min: 0, max: 200, step: 1, default: REPLY_DEFAULTS.style.splitMinLen,
    hint: '短于这个字数的回复不拆条（太短了拆成两条很怪）。',
  },
  {
    key: 'pacing.reply.style.splitDelayMs', group: '主动接话', advanced: true, type: 'int', label: '拆条两条之间的间隔', unit: '秒',
    scale: 1000, min: 0, max: 10, step: 1, default: 1000,
    hint: '拆出来的第一条之后，每条隔多久发（拆成 3 条时是 1×间隔、2×间隔）；调大更像“打完一句再想一句”。',
  },
  {
    key: 'pacing.reply.style.splitMaxParts', group: '主动接话', advanced: true, type: 'int', label: '最多拆几条',
    min: 2, max: 4, step: 1, default: 2,
    hint: '一段回复最多拆成几条发（2~4）。只在句末标点/换行处拆，绝不把一句话拦腰砍；\n句数不够就按实际句数发。'
      + '配「拆条概率」用：概率决定拆不拆、这里决定最多拆几条。',
  },
  // 9 项语境权重：只影响主动接话的“挑时机”，一般只调语境敏感度就够
  { key: 'pacing.reply.weights.intercept', group: '主动接话', advanced: true, type: 'float', label: '语境分：基础分（截距）', min: -5, max: 5, step: 0.05, default: REPLY_DEFAULTS.weights.intercept, hint: '所有加分项都从这一分开始；数越负整体越安静。' },
  { key: 'pacing.reply.weights.mentionBot', group: '主动接话', advanced: true, type: 'float', label: '语境分：提到它名字', min: -5, max: 5, step: 0.05, default: REPLY_DEFAULTS.weights.mentionBot, hint: '消息里出现它的名字/别名时加分（真 @ 或叫到走唤醒那条路，不看这些分）。' },
  { key: 'pacing.reply.weights.atOther', group: '主动接话', advanced: true, type: 'float', label: '语境分：@ 了别人', min: -5, max: 5, step: 0.05, default: REPLY_DEFAULTS.weights.atOther, hint: '群友在点名别人 = 不是冲它来的，减分。' },
  { key: 'pacing.reply.weights.hasQuestion', group: '主动接话', advanced: true, type: 'float', label: '语境分：在提问（问号）', min: -5, max: 5, step: 0.05, default: REPLY_DEFAULTS.weights.hasQuestion, hint: '消息带问号 = 这话在等人回应，加分。' },
  { key: 'pacing.reply.weights.placeholderOnly', group: '主动接话', advanced: true, type: 'float', label: '语境分：只有表情/图', min: -5, max: 5, step: 0.05, default: REPLY_DEFAULTS.weights.placeholderOnly, hint: '只有表情包/图片、没有文字可接，减分。' },
  { key: 'pacing.reply.weights.selfRatio', group: '主动接话', advanced: true, type: 'float', label: '语境分：它自己的话占比', min: -5, max: 5, step: 0.05, default: REPLY_DEFAULTS.weights.selfRatio, hint: '近 5 分钟群里的话有多少是它说的；权重最大的一项。' },
  { key: 'pacing.reply.weights.recentCount', group: '主动接话', advanced: true, type: 'float', label: '语境分：群里刷屏程度', min: -5, max: 5, step: 0.05, default: REPLY_DEFAULTS.weights.recentCount, hint: '近 5 分钟的消息条数；越刷屏越观望。' },
  { key: 'pacing.reply.weights.logSecondsSinceBot', group: '主动接话', advanced: true, type: 'float', label: '语境分：它多久没说话', min: -5, max: 5, step: 0.05, default: REPLY_DEFAULTS.weights.logSecondsSinceBot, hint: '距它上次发言的秒数取对数；越久没说话越有信心。' },
  { key: 'pacing.reply.weights.pendingCount', group: '主动接话', advanced: true, type: 'float', label: '语境分：一次来几条', min: -5, max: 5, step: 0.05, default: REPLY_DEFAULTS.weights.pendingCount, hint: '它正在回一轮时又来消息 = 群里正热，小幅加分。' },

  // ── 其他（2026-10-20）：原来隐藏的 权限/门禁/文件/发图/头像 五组统一并到这一页 ──
  {
    key: 'info.other', group: '其他', type: 'info',
    text: '这里是低频 / 高级配置，按来源分组说明（每一项都有详细悬停解释）：\n'
      + '· 权限：主人 QQ —— 一般由内核按实例配置自动填，不用改。\n'
      + '· 门禁：屏蔽群 / 群内黑名单 / 群内白名单 / 全局允许用户 —— 「群聊」页每张群卡片也有同样的开关，改哪边都一样。\n'
      + '· 门禁（私聊，private-friend-gate）：私聊只回好友 / **回复临时会话**（默认关）/ 额外放行 QQ / 好友列表缓存'
      + ' —— 管「谁能私聊到它」，包括从群里戳过来的临时会话。\n'
      + '· 文件 / 发图：入站文件落盘目录、可发图片目录白名单。\n'
      + '· 头像：QQ 头像缓存目录与过期时长。\n'
      + '平时不用动；改错了热生效，且有配置备份可回滚。',
  },
]

// ============================================================
// 注册表 ①.5：「提示词」页 —— 从 kernel/prompt-texts.js 现生成
// ============================================================
//
// 为什么现生成而不是在 CORE_CONTROLS 里手抄一遍：
//   文案的**唯一真相源**在 kernel/prompt-texts.js（注入点也在那儿）。手抄一份默认原文，
//   改代码时忘了同步，控制台就会显示一段"已经不再是实际生效文案"的旧副本（这种坑踩过）。
// `helper` 让前端给出「↺ 恢复默认提示词」，`default` 让没改过的人看到出厂原文。
const PROMPT_TEXT_CONTROLS = PROMPT_TEXT_DEFS.map((def) => ({
  key: def.path || `promptTexts.${def.id}`,
  promptId: def.id,
  group: '提示词',
  section: def.section,
  type: 'text',
  label: def.label,
  default: def.default,
  helper: () => def.default,
  hint: String(def.hint || '')
    + (def.vars?.length
      ? `\n占位符：${def.vars.map((v) => `{${v}}`).join(' ')}（不认识的占位符会原样保留，方便你发现写错了）`
      : '\n这段没有占位符，原样使用。')
    + '\n**清空这个框 = 这段不再注入**（不会偷偷补回默认句）；想恢复出厂文案点下面的「恢复默认提示词」。',
}))

// 页签顺序：把「提示词」插到「主动接话」前面（那是它最常被改的邻居）
{
  const at = CORE_CONTROLS.findIndex((c) => c.group === '主动接话')
  CORE_CONTROLS.splice(at >= 0 ? at : CORE_CONTROLS.length, 0, ...PROMPT_TEXT_CONTROLS)
}

// ============================================================
// 注册表 ②：动作按钮（需要 ops 的动作未配置时返回“本机未配置”，不是 500）
// ============================================================

/** @typedef {{id:string,group:string,label:string,hint?:string,confirm?:{title?:string,okLabel?:string},hidden?:boolean}} ActionDef */
export const ACTIONS = [
  // ── 侧车（解析 / 看视频的外部服务，需要 sidecar-control 插件）──────
  // 与服务配置、视频登录态统一放在「侧车运维」。onGroup:true = 长在配置页底部。
  // 按钮的实现在 admin/endpoints.js 的 action()，那边调 kernel.state.sidecar
  // （插件在 setup 里把自己的控制器挂上去）。插件没启用时点了会明确说"未安装"。
  {
    id: 'sidecar-status', group: '侧车运维', onGroup: true, label: '侧车状态',
    hint: '解析侧车（默认 127.0.0.1:3972）在不在、ffmpeg / yt-dlp 能不能用。'
      + '「链接解析」和「看视频」都靠它，侧车不在时这两个功能会降级但聊天不受影响。',
  },
  {
    id: 'sidecar-start', group: '侧车运维', onGroup: true, label: '启动侧车',
    hint: '把侧车拉起来（独立进程，关掉 DSH 不会带走它）。启动要 2-3 秒，之后点「侧车状态」确认。',
  },
  {
    id: 'sidecar-stop', group: '侧车运维', onGroup: true, label: '停止侧车',
    hint: '只停「由插件拉起来」的那个侧车。手动启动的（start.bat / 双击窗口）请自己关掉那个窗口。',
    confirm: { title: '⚠️ 确认停止侧车？', okLabel: '确认停止' },
  },
  {
    id: 'sidecar-restart', group: '侧车运维', onGroup: true, label: '重启侧车',
    hint: '停掉再拉起来。改过 sidecar.config.json（端口 / 上限 / 代理）之后用它生效。',
  },

  {
    id: 'selfcheck', group: '运维', label: '跑离线自检',
    hint: '调用本机 ops 提供的离线自检（不碰 QQ）；未配置运维能力时点了会提示“本机未配置”。',
  },
  {
    id: 'clear-qq-sessions', group: '危险操作', label: '🧹 一键清空 QQ 对话',
    hint: '清空全部 QQ 线映射并归档这些会话（含游离会话）。点击后弹窗二次确认才执行；归档只影响侧栏显示、不删文件。',
    confirm: { title: '⚠️ 确认清空全部 QQ 对话？', okLabel: '确认清空' },
  },
  {
    id: 'cleanup-tmp', group: '运维', label: '🧽 清理临时文件',
    hint: '调用本机 ops 的清理能力（默认先预演，确认后才真删）。',
    confirm: { title: '⚠️ 确认清理临时文件？', okLabel: '确认清理' },
  },
  {
    id: 'dedup-baks', group: '运维', label: '🧹 备份代际去重',
    hint: '调用本机 ops 的备份去重能力（默认先预演，确认后才真删）。',
    confirm: { title: '⚠️ 确认删掉旧备份代？', okLabel: '确认去重' },
  },

  // 生图：读本机服务里有哪些模型（模型名由用户填，插件不预设任何模型）
  {
    id: 'imagegen-local-models', group: '生图', onGroup: true, label: '🔍 读取本机可用模型',
    hint: '连本机画图服务问一次「你有哪些模型」，把结果列出来 —— 照着填上面的「本机模型名」。'
      + '插件不写死任何模型名：每套本地服务能跑的模型都不一样，它只管调、不管你有什么。',
  },

  {
    id: 'imagegen-optimize-preview', group: '生图', onGroup: true, label: '如何试用提示词优化',
    hint: '当前面板仅显示聊天操作说明。通过接口试优化会调用文本模型，不生成图片。',
    prompt: {
      title: '试优化一条提示词',
      okLabel: '优化看看',
      fields: [
        {
          name: 'text', label: '用户需求', multiline: true, rows: 3, required: true,
          value: '画一只胖胖的蓝色大肥鱼在拉面店里吃拉面',
          hint: '这里写"用户会怎么说"，不用自己加工 —— 优化器就是要把这种人话变成生图提示词。试试换成你平时会说的话。',
        },
        {
          name: 'system', label: '提示词优化提示词', multiline: true, rows: 12,
          valueFrom: 'imagegen.promptOptimizeText',
          value: '',
          hint: '默认带出控制台里那份；改这里只影响本次试跑，**想长期生效要去上面那个框里改**（改完下一张图就生效）。',
        },
      ],
    },
  },

  // 初始配置 / 连接自检（契约 §3.1）
  {
    id: 'onebot-check', group: '运维', label: '测试连接',
    hint: '向协议端请求一次 get_login_info，检查连接和登录状态。',
  },
  {
    id: 'onebot-reconnect', group: '运维', label: '↻ 重新连接 OneBot',
    hint: '重连协议端的 WebSocket（改完地址/token 但没自动重连时用）。',
  },
  {
    id: 'ensure-workspace', group: '运维', label: '📁 检查 / 创建 QQ 工作区',
    hint: '按「QQ 线工作区」路径在 DSH 侧栏注册工作区（已存在则复用，不重复创建）；「QQ 线工作区名称」是显示名。',
  },
  {
    id: 'check-host-deps', group: '运维', label: '🧪 检查运行环境',
    hint: '逐项检查「安装即用」需要的依赖：DSH 会话 / 工具 / 工作区 / preset 服务、内置 qq-chat、工作区自举、数据目录可写；'
      + '缺什么给出修复建议（可直接把结果交给 DSH，让它安装依赖）。',
  },
  {
    id: 'imagegen-check', group: '运维', label: '🖼 检查生图配置',
    hint: '校验协议 / 地址 / 模型 / API Key；必填都过了会再试一次 GET {base}/models（不通不算失败，只给提示）。',
  },
  {
    id: 'diagnose', group: '运维', label: '🩺 一键诊断 / 导出运维报告',
    hint: '检查配置、DSH preset、工具注册、OneBot 连接、人设、目录可写、生图配置，生成脱敏报告并告诉你保存位置；可直接交给 DSH 本体修复。',
  },

  // 主动接话：按钮长在「主动接话」配置页底部（onGroup = 不在「运维」页重复出现）
  {
    id: 'pacing-reset-private', group: '主动接话', onGroup: true, label: '♻️ 重置私聊接话额度',
    hint: '清空所有私聊的「已开口」记录，三个闸门（每小时/每天/间隔）立刻回到满血。只动本地配额文件，聊天记录不受影响。',
    confirm: { title: '⚠️ 确认重置私聊主动接话额度？', okLabel: '确认重置' },
  },

  // 空间日记：按钮长在「空间日记」配置页底部（onGroup = 不在「运维」页重复出现）
  {
    id: 'qzone-run-now', group: '空间日记', onGroup: true, label: '📔 立刻让它回顾一次',
    hint: '马上装配今天的素材，在「空间工作区」会话里让它决定写不写。异步执行，点完去看那个会话。',
  },
  {
    id: 'qzone-reset-today', group: '空间日记', onGroup: true, label: '♻️ 重置今日空间额度',
    hint: '把今天「已发 / 已跳过」清掉，它还能再写一条。只动本地状态，空间里已有的说说不会被删。',
    confirm: { title: '⚠️ 确认重置今天的空间额度？', okLabel: '确认重置' },
  },

  // 隐藏动作（由控制台特定页面调用，不出现在按钮列表里）
  { id: 'reply-preset', hidden: true, group: '隐藏', label: '主动接话档位', hint: '内部动作：{id:"reply-preset", preset:"quiet|semi|active"}' },
  { id: 'reset-session', hidden: true, group: '隐藏', label: '重置单条会话', hint: '内部动作：{id:"reset-session", chat:"group:<群号>"}' },
  { id: 'stop-awake', hidden: true, group: '隐藏', label: '结束本次自由时间' },
  { id: 'welcome-images', hidden: true, group: '隐藏', label: '入群欢迎图片池', hint: '内部动作：列图片池目录' },
  { id: 'welcome-test', hidden: true, group: '隐藏', label: '模拟入群欢迎', hint: '内部动作：{id:"welcome-test", group_id, confirm?}' },

  // 自己找视频看：按钮长在它自己的配置页底部（onGroup = 不在「运维」页重复出现）
  {
    id: 'wander-run-now', group: '自己找视频看', onGroup: true, label: '🎬 立刻看一个',
    hint: '马上挑一个 B 站视频看一遍，把感想私聊发给你。异步执行（下载 + 抽帧 + 写感想要一两分钟），'
      + '点完去看「看视频的地方」会话。',
  },
  {
    id: 'wander-reset-quota', group: '自己找视频看', onGroup: true, label: '♻️ 重置视频额度与冷却',
    hint: '清掉今天的「自己起的念头」次数与上次看的冷却时间，方便马上测试。'
      + '**主人叫它看的不受影响**（那条本来就不占额度、不受冷却）。',
    confirm: { title: '⚠️ 确认重置视频额度与冷却？', okLabel: '确认重置' },
  },
]


/** 安全取 pacing.stats()：内核没装配好时返回 null，别让控制台整页挂掉。 */
function safePacing(kernel) {
  try {
    const s = kernel?.pacing?.stats?.()
    return s && typeof s === 'object' ? s : null
  } catch { return null }
}
