import { BILI_REGIONS, DEFAULT_WATCH_PROMPT } from './catalog.js'
import { WATCH_DEFAULTS } from '../../kernel/watch-settings.js'

/**
 * 老配置升级：`everyHours`（小时）→ `everyMinutes`（分钟）。
 *
 * 为什么必须有（2026-11-25）：间隔改成分钟口径后，老实例的配置里只有 `everyHours: 1`，
 * 新键 `everyMinutes` 缺失 → withDefaults 当时会悄悄退回旧默认 240 分钟，
 * 用户看到的是「我设的 1 小时变成了 4 小时」，而且没有任何报错。
 *
 * 内核在套 schema 默认值之前调用本函数（见 kernel/plugin-loader.js 的 buildPluginCfg），
 * 所以这里的入参是**用户实际存过的原始配置**，不是补过默认值的对象。
 * 纯函数：不改入参，返回新对象；没有需要迁移的键就原样返回。
 */
export function migrateConfig(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw
  const hasNew = raw.everyMinutes !== undefined && raw.everyMinutes !== null && raw.everyMinutes !== ''
  const hasOld = raw.everyHours !== undefined && raw.everyHours !== null && raw.everyHours !== ''
  // 新键已经在用 → 不拿旧键去覆盖（用户可能先在新面板里设过值）
  if (!hasOld || hasNew) return raw
  const hours = Number(raw.everyHours)
  if (!Number.isFinite(hours) || hours <= 0) return raw
  const out = { ...raw }
  out.everyMinutes = Math.max(1, Math.min(4320, Math.round(hours * 60)))
  // 旧键留着不删：万一哪天要回滚到旧版本，节奏仍然是用户原来那个值。
  return out
}

export const configSchema = {
  // ── 常用 ────────────────────────────────────────────────
  enabled: {
    type: 'bool', default: true, group: '自己找视频看',
    label: '启用「自己找视频看」插件',
    hint: '关闭后停止发起新的观看任务。群视频抽帧和 B 站链接解析有各自的开关。',
  },
  autoEnabled: {
    type: 'bool', default: false, group: '自己找视频看',
    label: '定时自动看视频',
    hint: '到点从 B 站排行榜选片，可能把感想私聊发给主人。关闭定时不影响主动接话、自由时间、点看和手动触发。',
  },
  // 2026-11-25：原来只有整小时的 everyHours（min 1 小时），用户想设 20 分钟设不了。
  // 改成分钟口径；老配置里的小时值由 migrateConfig() 折算过来（内核在套默认值前调用）。
  everyMinutes: {
    type: 'int', default: WATCH_DEFAULTS.everyMinutes, unit: '分钟', group: '自己找视频看',
    min: 1, max: 4320, step: 1,
    label: '定时观看间隔',
    hint: '两次定时观看之间的最短间隔。每分钟检查一次，受静默时段和每日上限限制。',
  },
  maxPerDay: {
    type: 'int', default: WATCH_DEFAULTS.maxPerDay, unit: '次', group: '自己找视频看',
    min: 0, max: 24, step: 1,
    label: '定时观看每日上限',
    hint: '按本地自然日计数。填 0 暂停定时观看，其他方式仍可用。',
  },
  // ── 对话里自己看（与上面的定时器完全独立）──────────────
  // 这两项只作用于「聊着聊着它自己想去看看」，不占上面那份配额。
  chatCooldownMin: {
    type: 'int', default: 30, unit: '分钟', group: '自己找视频看',
    min: 0, max: 1440, step: 5,
    label: '主动接话观看冷却',
    hint: '仅限制主动接话时的观看间隔。填 0 不冷却。',
  },
  chatMaxPerDay: {
    type: 'int', default: WATCH_DEFAULTS.chatMaxPerDay, unit: '次', group: '自己找视频看',
    min: 0, max: 24, step: 1,
    label: '主动接话观看每日上限',
    hint: '主动接话时自己找视频看的次数。填 0 也会禁止自由时间观看。大于 0 时，自由时间另按共享额度计数。',
  },
  masterMaxPerDay: {
    type: 'int', default: WATCH_DEFAULTS.masterMaxPerDay, unit: '次', group: '自己找视频看',
    min: 0, max: 100, step: 1,
    label: '聊天点看每日上限',
    hint: '普通聊天中被叫去看视频的次数，独立于主动接话和定时观看。填 0 不限次数。',
  },

  regions: {
    // 控制台没有多选控件，用逗号分隔的列表（type:'group' 就是干这个的）；
    // 中文分区名和 B 站 rid 都认，见 resolveRegions()
    type: 'group', default: ['全站'], group: '自己找视频看',
    label: '从哪些分区挑（逗号分隔，可写名字或编号）',
    hint: '从这些分区的「热门排行」里随机挑；写几个就每个都拉一遍再一起挑，更容易碰到不一样的东西。\n'
      + '可选名字：' + BILI_REGIONS.map((r) => r.label).join(' / ') + '。\n'
      + '也认 B 站分区编号（' + BILI_REGIONS.slice(0, 4).map((r) => r.value + '=' + r.label).join('、') + ' …）。默认「全站」。',
  },
  masterQq: {
    type: 'str', default: '', group: '自己找视频看',
    label: '看完发给谁（QQ 号）',
    hint: '留空 = 发给实例配置里的主人 QQ（adminQq，也就是能发命令的那个号）。'
      + '填了就以这里为准；必须是你自己的号，不然它会去骚扰别人。',
  },
  // 看到画面之后让它怎么想 —— 2026-10-29 从代码里搬出来，控制台可改。
  // 这里是最容易被"口味"影响的一段：要不要它抒情、要不要它跟主人说话、允不允许说无聊。
  watchPrompt: {
    type: 'text', group: '自己找视频看',
    label: '看到画面后让它怎么想',
    default: DEFAULT_WATCH_PROMPT,
    hint: '塞在视频信息和最终提交要求之间。\n'
      + '想让它多抒情、少点分析，或者明确要求跟主人说一句话，都改这里。\n'
      + '整段会被原样拼进 prompt，换行保留。',
  },
  thoughtMaxChars: {
    type: 'int', default: 450, unit: '字', group: '自己找视频看',
    min: 30, max: 2000, step: 10,
    label: '感想最多多少字',
    hint: '提示里要求它写多长；超了会按这个数字截断再发（免得一条私聊甩几千字过来）。',
  },
  researchMaxCalls: {
    type: 'int', default: 2, min: 0, max: 2, unit: '次', group: '自己找视频看', advanced: true,
    label: '每条视频最多补查几次',
    hint: '按需调用 web_search / web_fetch 的合计上限，默认 2；0 = 不联网补查。查清关键点就停。',
  },
  historyKeepDays: {
    type: 'int', default: 3, min: 1, max: 365, unit: '天', group: '自己找视频看',
    label: '观看记录、画面和会话保留几天',
    hint: '默认 3 天，控制 watch_read 查询窗口及观看档案、留帧和原始 DSH 会话的保留期；字幕随观看档案保存。每天北京时间 23:00 清理，修改天数后等待下一次执行。到期的空闲原始会话会移入 DSH 归档，不物理删除；仍有活动的会话由宿主拒绝归档，之后每日重试。',
  },
  // ── 挑视频 ──────────────────────────────────────────────
  candidatesLimit: {
    type: 'int', default: 50, unit: '条', group: '自己找视频看', advanced: true,
    min: 1, max: 100, step: 1,
    label: '每个分区拉多少条候选',
    hint: '排行榜一次最多给 100 条。拉得多 = 更不容易总挑到同一批。默认 50。',
  },
  maxPickTries: {
    type: 'int', default: 3, unit: '次', group: '自己找视频看', advanced: true,
    min: 1, max: 10, step: 1,
    label: '一个下不动就换几个试试',
    hint: 'B 站偶尔有不给下载的稿子（版权/分区限制）。挑中但下载失败时，换个候选再试，最多试这么多次。'
      + '默认 3 —— 全都失败就当这次没看成，不打扰你。',
  },
  excludeDays: {
    type: 'int', default: 7, unit: '天', group: '自己找视频看', advanced: true,
    min: 0, max: 90, step: 1,
    label: '多久之内看过的不再挑',
    hint: '同一个 BV 号在这段时间内不会被再挑中。0 = 不排除（可能重复看同一条）。默认 7 天。',
  },
  // ── 看的时候 ────────────────────────────────────────────
  frames: {
    type: 'int', default: 10, unit: '帧', group: '自己找视频看', advanced: true,
    min: 1, max: 12, step: 1,
    label: '短视频抽几帧',
    hint: '跟「看视频」一致即可。帧越多它看得越全，但一次多模态调用也越贵。\n'
      + '超过下面「多长算长视频」的片子改用「长视频抽几帧」。',
  },
  // 2026-11-25：与「文件与图片」页的视频插件对齐 —— 原来这里只有单一帧数，
  // 现网最长会看 40 分钟的片子，8 帧根本接不上「讲了哪几段」。
  // 侧车 pickFrames(durSec,{frames,framesLong,framesSplitSec}) 一直支持分档，只是本插件没传。
  framesLong: {
    type: 'int', default: 13, unit: '帧', group: '自己找视频看', advanced: true,
    min: 1, max: 24, step: 1,
    label: '长视频抽几帧',
    hint: '视频超过下面「多长算长视频」时改用这个帧数，默认 13。\n'
      + '为什么分开：10 分钟的片子 10 帧够概括，再长就开始漏内容，多给几帧能接上「讲了哪几段」；'
      + '一分钟的小视频抽 13 帧纯属浪费（相邻帧几乎一样），所以短的仍走「短视频抽几帧」。',
  },
  framesSplitMin: {
    type: 'int', default: 10, unit: '分钟', group: '自己找视频看', advanced: true,
    min: 1, max: 120, step: 1,
    label: '多长算"长视频"',
    hint: '超过这个时长（按分钟填）就按「长视频抽几帧」抽，默认 10 分钟。\n'
      + '只影响抽帧数量，不影响上面「最长看多久的视频」—— 那个超了是整条跳过不看。',
  },
  maxSide: {
    type: 'int', default: 1024, unit: 'px', group: '自己找视频看', advanced: true,
    min: 256, max: 2048, step: 64,
    label: '帧的长边像素',
    hint: '1024 足够看清画面；DSH 单图上限 2MB，压到这个尺寸基本不会超。',
  },
  maxMinutes: {
    type: 'int', default: 40, unit: '分钟', group: '自己找视频看', advanced: true,
    min: 1, max: 120, step: 1,
    label: '最长看多久的视频',
    hint: '超过这个时长的视频直接跳过（换一个）。默认 40 分钟——排行榜上长视频不少，不设上限会一直看纪录片。',
  },
  sidecarUrl: {
    type: 'str', default: 'http://127.0.0.1:3972', group: '自己找视频看', advanced: true,
    label: '侧车地址',
    hint: '跟「看视频」共用一个侧车。留空 = 不跑（本插件需要它下载抽帧）。',
  },
  sidecarTimeoutSec: {
    type: 'int', default: 300, unit: '秒', group: '自己找视频看', advanced: true,
    min: 30, max: 900, step: 10,
    label: '等侧车的超时',
    hint: '链接要现下载，比群文件慢。超时就放弃这一次（不会记进「已看」，下次还能再挑）。',
  },
  reportGraceSec: {
    type: 'int', default: 20, unit: '秒', group: '自己找视频看', advanced: true,
    min: 5, max: 180, step: 5,
    label: '它说完话后再等多久收感想',
    hint: '实测模型常常「先回一句话、下一步才调工具交感想」。这一轮讲完之后再等这么久，'
      + '还没交才算它没写。默认 20 秒；模型慢的时候可以调大。',
  },
  turnTimeoutMinutes: {
    type: 'int', default: 5, unit: '分钟', group: '自己找视频看', advanced: true,
    min: 1, max: 30, step: 1,
    label: '等它写完感想的超时',
    hint: '起一轮模型看帧 + 写感想，超过这么久还没交就放弃这一次。',
  },
  retryMinutes: {
    type: 'int', default: 10, unit: '分钟', group: '自己找视频看', advanced: true,
    min: 5, max: 360, step: 5,
    label: '失败后多久再试',
    hint: '侧车挂了 / 没挑到合适的 / 模型没写，都按这个间隔重试（不算进「多久看一次」的正常节奏）。',
  },
  // ── 静默时段（自己一套，跟主动接话解耦）──────────────────
  quietEnabled: {
    type: 'bool', default: true, group: '自己找视频看',
    label: '静默时段内不看',
    hint: '开（默认）：下面这段时间里不起新的观看（正在进行的那次会照常跑完）。\n'
      + '注意这和「主动接话」的静默时段是**两套**配置，可以设成不一样。',
  },
  quietStart: {
    type: 'int', default: 0, unit: '点', group: '自己找视频看',
    min: 0, max: 23, step: 1,
    label: '静默开始',
    hint: '几点开始不看（0~23）。默认 0 点。',
  },
  quietEnd: {
    type: 'int', default: 7, unit: '点', group: '自己找视频看',
    min: 0, max: 24, step: 1,
    label: '静默结束',
    hint: '几点恢复（0~24）。默认 7 点。开始大于结束 = 跨零点；起止相同 = 不启用静默。',
  },
  // ── 发出去的样子 ─────────────────────────────────────────
  sendLink: {
    type: 'bool', default: true, group: '自己找视频看',
    label: '感想后面附视频链接',
    hint: '开（默认）：消息末尾带上 https://www.bilibili.com/video/<BV号>，你想看就点。关：只发感想。',
  },
  sendTitle: {
    type: 'bool', default: true, group: '自己找视频看',
    label: '也带上视频标题和时长',
    hint: '开（默认）：在感想前面标一行「看了：<标题>（<时长>）」，不然你不知道它在说哪个视频。',
  },
}
