/** 主动接话默认参数：配置缺键时用它（与 config-store v2 的默认配置对齐，改默认值只改这里） */
export const REPLY_DEFAULTS = {
  enabled: false,            // 默认关：不装调度、不起念
  hourlyMax: 6,              // 每小时最多几次"机会"（0 = 关）
  minGapMs: 480000,          // 两次机会最小间隔（8 分钟）
  coldSilenceMs: 180000,     // 群安静多久算冷场（3 分钟）
  silenceEnabled: true,      // 冷场找话：关 = 只在群里有新消息时才可能接话（不定时找话）
  topicWindowMs: 600000,     // 机会窗口：到点后再等多久的合适时机（10 分钟）
  topicMinMsgs: 3,           // 窗口内至少几条消息才按"话题"挑时机（防单条消息就接）
  sensitivity: 0.45,         // 语境敏感度 0~1（越高越挑"值得接"的时机）
  maxChars: 140,             // 主动接话单条字数上限（提示用；超了照发但记日志）
  groups: [],                // 允许主动接话的群号（数组或 {"群号": true} 对象都认）
  // 静默时段（2026-10-27 线下加的，此前**只在 NAS 生产副本里**，2026-10-29 回流进仓库以生产为准）：
  // 这段时间内不起念、不主动开口；被 @ / 被叫时的正常回话不受影响。
  quietEnabled: true,        // 静默时段内不主动接话（被叫照常回）
  quietStart: 0,             // 静默开始（小时 0~23）
  quietEnd: 7,               // 静默结束（小时 0~24；小于开始 = 跨零点）
  // 私聊主动接话（2026-10-29）：对方一段时间没说话，可以自己起个话头。
  // 社交默认值比群聊保守得多 —— 私聊里"没人叫却开口"更容易显得打扰，所以间隔更长、冷场更久。
  privateEnabled: false,     // 总开关（默认关；只在「允许主动接话」也开时生效）
  privateQqs: [],            // 允许主动接话的 QQ 号（数组或 {"QQ号": true} 都认；空 = 全部好友）
  privateFriendsOnly: true,  // 只对好友开口（协议端 get_friend_list；取不到名单 = 一个都不开口）
  privateColdSilenceMs: 7200000, // 私聊冷场阈值：对方多久没说话才算"该主动找一句"（2 小时）
  privateHourlyMax: 1,       // 每个私聊每小时最多几次（内部闸门，比群聊更严）
  privateMaxPerDay: 3,       // 每个私聊每天最多几次（内部闸门）
  privateMinGapMs: 10800000, // 与实例配置默认的 3 小时一致
                             // ⚠️ 曾经同时存在过一个 privateMinHourGap（小时），两处重复且取更严的，
                             //    用户改了其中一个却没生效 —— 已合并成这一项（分钟），别再拆开。
  // 主动开口时给模型的提示词（2026-10-29 从代码里搬出来，控制台可改；2026-11-29 起入口在「提示词」页）。
  // 为什么不写死在代码里：这类话术是「口味」问题，不是逻辑问题 ——
  // 改一句语气不该动代码、不该发版。默认值就是原来写死的那几句；
  // 配置键沿用 `pacing.reply.prompts.*`（老实例改过的值不搬家），注册表与渲染见 kernel/prompt-texts.js。
  // 占位符 {n} = 这期间的新消息条数，会在拼接时替换掉。
  prompts: {
    // 私聊主动开口：一对一里没有「别人在聊」可以插，唯一的理由是对方安静了一阵
    private: '[这是你和主人的私聊（你的家），对方已经安静了一阵。'
      + '你可以：说点什么（刚看到的、想起的事，或者轻轻问一句）；'
      + '自己找点事做 —— 调 browse_groups 看看群里在聊什么、调 watch_video 去看个视频、'
      + '想记点什么就写空间；也可以什么都不做。'
      + '只参考当前私聊可见的经历。没列出的事情不能推断是否发生，观看额度用 watch_status 查询。'
      + '不想说话就不发，这轮不发完全没问题]',
    // 群聊主动开口：没人点它名，所以要求「不发也要留痕」
    group: '[没人叫你，群里正聊着。想接就自然接一句；实在插不上嘴就不发，并在正文写一行 [不发] 原因]',
    // 收尾提醒（贴在 prompt 最后一行；模型读到最后看的正是这句）
    tailPrivate: '[提醒: 想说话就调 send_message；不想说就不发，不用解释]',
    tailGroup: '[提醒: 发到群里必须调 send_message；这轮不打算说话也要在正文写一行 [不发] 原因]',
  },

  style: {
    splitEnabled: true,
    splitProbability: 0.5,   // 拆条概率（0~1）
    splitMinLen: 12,
    splitDelayMs: 1000,
    splitMaxParts: 2,        // 一段回复最多拆几条（2~4）
                             // 2026-10-30：默认 3 → 2。NAS 上原来是硬编码"主动接话一轮最多 2 条"，
                             // 这里改成可调（控制台「主动接话 → 高级」），行为等价但不写死。
    stickerEnabled: true,
    stickerProbability: 0.8, // 表情包概率（0~1）
  },
  weights: {                 // 语境权重（MaiBot 日志拟合值；一般不用动，改「语境敏感度」就够了）
    intercept: -1.2005,
    mentionBot: 1.5852,
    atOther: -1.1157,
    hasQuestion: 0.4807,
    placeholderOnly: -1.0281,
    selfRatio: 2.6525,
    recentCount: -0.0367,
    logSecondsSinceBot: 0.0571,
    pendingCount: 0.1012,
  },
}

/** 合批默认参数（与 config-store v2 的默认配置对齐） */
export const MERGE_DEFAULTS = {
  enabled: true,
  windowMs: 2000,         // 冷清时（上一条隔了很久）窗口 —— 单条提问要快
  windowActiveMs: 4000,   // 对话进行中（上一条 ≤ activeGapMs）等更久，收得住连发
  activeGapMs: 15000,     // 距上一条 ≤ 这么多毫秒 = 还在同一个对话里
  maxWaitMs: 6000,        // 硬上限：一群人刷屏时也必须发车
  skipIfSlowMs: 30000,    // 距上一条 > 这么多 = 不是连发，直接回答
}
