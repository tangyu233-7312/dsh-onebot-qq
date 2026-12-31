import { BILI_REGIONS, DEFAULT_WATCH_PROMPT } from './catalog.js'
import { WATCH_DEFAULTS } from '../../kernel/watch-settings.js'

/** 在套用默认值前将旧小时配置换成分钟。新键优先，旧键保留供回退。 */
export function migrateConfig(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw
  const hasNew = raw.everyMinutes !== undefined && raw.everyMinutes !== null && raw.everyMinutes !== ''
  const hasOld = raw.everyHours !== undefined && raw.everyHours !== null && raw.everyHours !== ''
  if (!hasOld || hasNew) return raw
  const hours = Number(raw.everyHours)
  if (!Number.isFinite(hours) || hours <= 0) return raw
  return { ...raw, everyMinutes: watchNumber({ everyMinutes: hours * 60 }, 'everyMinutes') }
}

const schedule = { group: '自己找视频看', section: '观看安排' }
const selection = { group: '自己找视频看', section: '选片与兴趣' }
const sharing = { group: '自己找视频看', section: '感想与分享' }
const history = { group: '自己找视频看', section: '观看档案与检索' }
const frames = { group: '自己找视频看', section: '画面与时长' }
const service = { group: '自己找视频看', section: '侧车与超时' }

export const configSchema = {
  // ── 常用 ────────────────────────────────────────────────
  enabled: {
    type: 'bool', default: true, ...schedule,
    label: '启用「自己找视频看」插件',
    hint: '关闭后停止发起新的观看任务。群视频抽帧和 B 站链接解析有各自的开关。',
  },
  autoEnabled: {
    type: 'bool', default: false, ...schedule,
    label: '定时自动看视频',
    hint: '到点从 B 站排行榜选片，可能把感想私聊发给主人。关闭定时不影响主动接话、自由时间、点看和手动触发。',
  },
  everyMinutes: {
    type: 'int', default: WATCH_DEFAULTS.everyMinutes, unit: '分钟', ...schedule,
    min: 1, max: 4320, step: 1,
    label: '定时观看间隔',
    hint: '两次定时观看之间的最短间隔。每分钟检查一次，受静默时段和每日上限限制。',
  },
  maxPerDay: {
    type: 'int', default: WATCH_DEFAULTS.maxPerDay, unit: '次', ...schedule,
    min: 0, max: 24, step: 1,
    label: '定时观看每日上限',
    hint: '按本地自然日计数。填 0 暂停定时观看，其他方式仍可用。',
  },
  // ── 对话里自己看（与上面的定时器完全独立）──────────────
  // 这两项只作用于「聊着聊着它自己想去看看」，不占上面那份配额。
  chatCooldownMin: {
    type: 'int', default: 30, unit: '分钟', ...schedule,
    min: 0, max: 1440, step: 5,
    label: '主动接话观看冷却',
    hint: '仅限制主动接话时的观看间隔。填 0 不冷却。',
  },
  chatMaxPerDay: {
    type: 'int', default: WATCH_DEFAULTS.chatMaxPerDay, unit: '次', ...schedule,
    min: 0, max: 24, step: 1,
    label: '主动接话观看每日上限',
    hint: '主动接话时自己找视频看的次数。填 0 也会禁止自由时间观看。大于 0 时，自由时间另按共享额度计数。',
  },
  masterMaxPerDay: {
    type: 'int', default: WATCH_DEFAULTS.masterMaxPerDay, unit: '次', ...schedule,
    min: 0, max: 100, step: 1,
    label: '聊天点看每日上限',
    hint: '普通聊天中被叫去看视频的次数，独立于主动接话和定时观看。填 0 不限次数。',
  },

  regions: {
    type: 'group', default: ['全站'], ...selection,
    label: '从哪些分区挑（逗号分隔，可写名字或编号）',
    hint: '从这些分区的「热门排行」里随机挑；写几个就每个都拉一遍再一起挑，更容易碰到不一样的东西。\n'
      + '可选名字：' + BILI_REGIONS.map((r) => r.label).join(' / ') + '。\n'
      + '也认 B 站分区编号（' + BILI_REGIONS.slice(0, 4).map((r) => r.value + '=' + r.label).join('、') + ' …）。默认「全站」。',
  },
  masterQq: {
    type: 'str', default: '', ...sharing,
    label: '看完发给谁（QQ 号）',
    hint: '留空 = 发给实例配置里的主人 QQ（adminQq，也就是能发命令的那个号）。'
      + '填了就以这里为准；必须是你自己的号，不然它会去骚扰别人。',
  },
  watchPrompt: {
    type: 'text', ...sharing,
    label: '看到画面后让它怎么想',
    default: DEFAULT_WATCH_PROMPT,
    hint: '塞在视频信息和最终提交要求之间。\n'
      + '想让它多抒情、少点分析，或者明确要求跟主人说一句话，都改这里。\n'
      + '整段会被原样拼进 prompt，换行保留。',
  },
  thoughtMaxChars: {
    type: 'int', default: 450, unit: '字', ...sharing,
    min: 30, max: 2000, step: 10,
    label: '感想最多多少字',
    hint: '提示里要求它写多长；超了会按这个数字截断再发（免得一条私聊甩几千字过来）。',
  },
  researchMaxCalls: {
    type: 'int', default: 2, min: 0, max: 2, unit: '次', ...sharing, advanced: true,
    label: '每条视频最多补查几次',
    hint: '按需调用 web_search / web_fetch 的合计上限，默认 2；0 = 不联网补查。查清关键点就停。',
  },
  historyKeepDays: {
    type: 'int', default: 3, min: 1, max: 365, unit: '天', ...history,
    label: '观看记录、画面和会话保留几天',
    hint: '默认 3 天，控制 watch_read 查询窗口及观看档案、留帧和原始 DSH 会话的保留期；字幕随观看档案保存。每天北京时间 23:00 清理，修改天数后等待下一次执行。到期的空闲原始会话会移入 DSH 归档，不物理删除；仍有活动的会话由宿主拒绝归档，之后每日重试。',
  },
  contentMaxResults: {
    type: 'int', default: 3, unit: '条', min: 0, max: 6, step: 1, ...history,
    label: '内容检索最多返回',
    hint: '仅主人普通私聊可按感想或字幕短语找视频，每条只返回一小段。0 关闭内容检索，仍可按标题或记录号回看。',
  },
  contentReadMiB: {
    type: 'int', default: 8, unit: 'MiB', min: 1, max: 16, step: 1, ...history,
    label: '内容检索单次读盘上限',
    hint: '单次累计读取的档案大小，1 MiB = 1024 KiB。逐条读取，不常驻内存。每条最多 256 KiB，最多检查 2000 项，超限时提示结果不全。',
  },
  // ── 挑视频 ──────────────────────────────────────────────
  candidatesLimit: {
    type: 'int', default: 50, unit: '条', ...selection, advanced: true,
    min: 1, max: 100, step: 1,
    label: '每个分区拉多少条候选',
    hint: '排行榜一次最多给 100 条。拉得多 = 更不容易总挑到同一批。默认 50。',
  },
  maxPickTries: {
    type: 'int', default: 3, unit: '次', ...selection, advanced: true,
    min: 1, max: 10, step: 1,
    label: '一个下不动就换几个试试',
    hint: 'B 站偶尔有不给下载的稿子（版权/分区限制）。挑中但下载失败时，换个候选再试，最多试这么多次。'
      + '默认 3 —— 全都失败就当这次没看成，不打扰你。',
  },
  excludeDays: {
    type: 'int', default: 7, unit: '天', ...selection, advanced: true,
    min: 0, max: 90, step: 1,
    label: '多久之内看过的不再挑',
    hint: '同一个 BV 号在这段时间内不会被再挑中。0 = 不排除（可能重复看同一条）。默认 7 天。',
  },
  // ── 看的时候 ────────────────────────────────────────────
  frames: {
    type: 'int', default: 10, unit: '帧', ...frames, advanced: true,
    min: 1, max: 12, step: 1,
    label: '短视频抽几帧',
    hint: '跟「看视频」一致即可。帧越多它看得越全，但一次多模态调用也越贵。\n'
      + '超过下面「多长算长视频」的片子改用「长视频抽几帧」。',
  },
  framesLong: {
    type: 'int', default: 13, unit: '帧', ...frames, advanced: true,
    min: 1, max: 24, step: 1,
    label: '长视频抽几帧',
    hint: '视频超过下面「多长算长视频」时改用这个帧数，默认 13。\n'
      + '为什么分开：10 分钟的片子 10 帧够概括，再长就开始漏内容，多给几帧能接上「讲了哪几段」；'
      + '一分钟的小视频抽 13 帧纯属浪费（相邻帧几乎一样），所以短的仍走「短视频抽几帧」。',
  },
  framesSplitMin: {
    type: 'int', default: 10, unit: '分钟', ...frames, advanced: true,
    min: 1, max: 120, step: 1,
    label: '多长算"长视频"',
    hint: '超过这个时长（按分钟填）就按「长视频抽几帧」抽，默认 10 分钟。\n'
      + '只影响抽帧数量，不影响上面「最长看多久的视频」—— 那个超了是整条跳过不看。',
  },
  maxSide: {
    type: 'int', default: 1024, unit: 'px', ...frames, advanced: true,
    min: 256, max: 2048, step: 64,
    label: '帧的长边像素',
    hint: '1024 足够看清画面；DSH 单图上限 2MB，压到这个尺寸基本不会超。',
  },
  maxMinutes: {
    type: 'int', default: 40, unit: '分钟', ...frames, advanced: true,
    min: 1, max: 120, step: 1,
    label: '最长看多久的视频',
    hint: '超过这个时长的视频直接跳过（换一个）。默认 40 分钟——排行榜上长视频不少，不设上限会一直看纪录片。',
  },
  sidecarUrl: {
    type: 'str', default: 'http://127.0.0.1:3972', ...service, advanced: true,
    label: '侧车地址',
    hint: '跟「看视频」共用一个侧车。留空 = 不跑（本插件需要它下载抽帧）。',
  },
  sidecarTimeoutSec: {
    type: 'int', default: 300, unit: '秒', ...service, advanced: true,
    min: 30, max: 900, step: 10,
    label: '等侧车的超时',
    hint: '链接要现下载，比群文件慢。超时就放弃这一次（不会记进「已看」，下次还能再挑）。',
  },
  reportGraceSec: {
    type: 'int', default: 20, unit: '秒', ...service, advanced: true,
    min: 5, max: 180, step: 5,
    label: '它说完话后再等多久收感想',
    hint: '实测模型常常「先回一句话、下一步才调工具交感想」。这一轮讲完之后再等这么久，'
      + '还没交才算它没写。默认 20 秒；模型慢的时候可以调大。',
  },
  turnTimeoutMinutes: {
    type: 'int', default: 5, unit: '分钟', ...service, advanced: true,
    min: 1, max: 30, step: 1,
    label: '等它写完感想的超时',
    hint: '起一轮模型看帧 + 写感想，超过这么久还没交就放弃这一次。',
  },
  retryMinutes: {
    type: 'int', default: 10, unit: '分钟', ...service, advanced: true,
    min: 5, max: 360, step: 5,
    label: '失败后多久再试',
    hint: '侧车挂了 / 没挑到合适的 / 模型没写，都按这个间隔重试（不算进「多久看一次」的正常节奏）。',
  },
  // ── 静默时段（自己一套，跟主动接话解耦）──────────────────
  quietEnabled: {
    type: 'bool', default: true, ...schedule,
    label: '静默时段内不看',
    hint: '开（默认）：下面这段时间里不起新的观看（正在进行的那次会照常跑完）。\n'
      + '注意这和「主动接话」的静默时段是**两套**配置，可以设成不一样。',
  },
  quietStart: {
    type: 'int', default: 0, unit: '点', ...schedule,
    min: 0, max: 23, step: 1,
    label: '静默开始',
    hint: '几点开始不看（0~23）。默认 0 点。',
  },
  quietEnd: {
    type: 'int', default: 7, unit: '点', ...schedule,
    min: 0, max: 24, step: 1,
    label: '静默结束',
    hint: '几点恢复（0~24）。默认 7 点。开始大于结束 = 跨零点；起止相同 = 不启用静默。',
  },
  // 只改下一次选片的权重，不另外调度。
  personalInterests: {
    type: 'bool', default: true, ...selection,
    label: '保留自己的观看兴趣',
    hint: '自主观看后，角色可记下想继续看的作者或分区。只影响自选视频，不增加观看次数。关闭后暂停记录和使用，旧兴趣按原期限失效。',
  },
  interestHalfLifeDays: {
    type: 'int', default: 3, unit: '天', min: 1, max: 14, step: 1, ...selection,
    parentKey: 'video-wander.personalInterests',
    label: '兴趣权重减半时间',
    hint: '每经过这么多天，个人兴趣增加的选中权重减半。兴趣最晚 14 天失效，并受观看保留期限制。不会改变聊天里的分享偏好。',
  },
  explorePercent: {
    type: 'int', default: 25, unit: '%', min: 0, max: 100, step: 1, ...selection,
    parentKey: 'video-wander.personalInterests',
    label: '随机探索比例',
    hint: '每次自选时跳过跨天兴趣加权的概率。0 表示每次都考虑兴趣，100 表示始终跳过。两者都遵守聊天偏好、去重和自由时间当次的选片规则。',
  },
  preferenceWindowMin: {
    type: 'int', default: 5, unit: '分钟', min: 0, max: 30, step: 1, ...sharing,
    label: '可不引用原分享的时长',
    hint: '主人明确要求调整某个作者或分区时，只认这段时间内本聊天唯一一次已确认分享。0 或有多条时须引用原分享。引用最长有效 2 小时，重启失效。',
  },
  shareFrame: {
    type: 'bool', default: true, ...sharing,
    label: '分享感想时可带一张截图',
    hint: '只在原来的私聊分享中，允许从本次实际看到的画面选一张随文字发出。找不到那一帧时只发文字，不会为配图重新下载视频。',
  },
  sendLink: {
    type: 'bool', default: true, ...sharing,
    label: '感想后面附视频链接',
    hint: '开启后附 B 站原视频链接。关闭只隐藏链接，标题和截图分别设置。',
  },
  sendTitle: {
    type: 'bool', default: true, ...sharing,
    label: '也带上视频标题和时长',
    hint: '开（默认）：在感想前面标一行「看了：<标题>（<时长>）」，不然你不知道它在说哪个视频。',
  },
}

/** 子插件数值与控制台单位一致。手改配置绕过面板时，运行路径仍遵守同一上下限。 */
export function watchNumber(cfg, key) {
  const { min, max, default: fallback } = configSchema[key]
  const raw = cfg?.[key]
  const value = raw == null || raw === '' ? fallback : Number(raw)
  return Number.isFinite(value) ? Math.max(min, Math.min(max, Math.round(value))) : fallback
}
