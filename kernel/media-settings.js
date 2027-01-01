/** 子插件保存面板单位。入站装配每次现读，默认值与边界和设置页共用。 */
const field = (section, label, unit, value, min, max, hint) =>
  ({ type: 'int', group: '文件与图片', section, label, unit, default: value, min, max, hint })
const forward = (...args) => field('合并转发', ...args)
const video = (...args) => ({ ...field('视频画面追问', ...args), step: 1 })

export const mediaControls = {
  imageFollowUpMin: field('图片追问', '同人图片追问窗口', '分钟', 5, 0, 60,
    '只关联本聊天同一人已读提问的图片和已送达的生图。0 关闭。明确引用优先，多份候选时请对方指定。'),
  imageDownloadSec: field('图片下载', '单张图片下载等待', '秒', 15, 1, 120,
    '当前、引用、追问与转发图片的单图等待。反查、下载和重试共用，转发图还受整批限制。'),
  imageDownloadRetries: field('图片下载', '图片下载额外重试', '次', 1, 0, 3,
    '仅在看图时对暂时的网络或服务错误重试。0 关闭。不会增加未唤醒群聊的后台下载次数。'),
  imageRetryDelayMs: field('图片下载', '图片下载重试间隔', '毫秒', 200, 0, 3000,
    '每次失败后等多久再试，0 立即重试。剩余时间不足时不再等待。'),
  historyMaxAgeMin: field('群聊历史图片', '历史图回看时间', '分钟', 30, 1, 1440,
    '只从现有群上文范围里选择这段时间内的图，不扩大群上文条数。'),
  historyImageMb: field('群聊历史图片', '历史单图体积', 'MB', 10, 1, 32,
    '限制一张历史图的原件体积，不影响直接发图和引用。'),
  historyTotalMb: field('群聊历史图片', '历史图片总量', 'MB', 24, 1, 128,
    '本轮历史图片共用原件字节额度，按实际读取计入。'),
  historyImageSec: field('群聊历史图片', '历史图总等待', '秒', 10, 1, 120,
    '历史图片合计等待时长，到期保留已读画面，不影响直接发送和引用的图片。'),
  historyDownloadSec: field('群聊历史图片', '历史单图下载等待', '秒', 5, 1, 60,
    '每张历史图的反查、下载和重试共用等待时间，不能超过本轮剩余时间。'),
  forwardMaxCards: forward('转发卡片上限', '个', 2, 1, 8, '一条消息最多展开几份合并转发。'),
  forwardMaxItems: forward('转发条目上限', '条', 50, 1, 200, '多份转发和嵌套条目共用此数量。'),
  forwardItemChars: forward('每条文字摘录', '字', 120, 1, 1000, '每条转发正文最多保留多少字。'),
  forwardTotalChars: forward('转发文字总量', '字', 4000, 1, 20000, '包含转发中的昵称和序号，超出会提示截断。'),
  forwardTailPercent: forward('末尾占比', '%', 60, 0, 100, '超出条数或总字数时，给末尾留多少比例。0 从头读，100 从末尾读，摘录始终按原顺序显示。'),
  forwardDepth: forward('转发嵌套层数', '层', 2, 1, 6, '第一层是原卡片。超过上限的嵌套转发不展开。'),
  forwardImages: forward('转发图片上限', '张', 6, 0, 24, '按不同图片计数，0 只读转发文字。'),
  forwardRequests: forward('转发反查次数', '次', 4, 0, 20, '原始消息已有内容时不反查。0 只使用消息自带条目。'),
  forwardResolveSec: forward('反查转发总等待', '秒', 30, 1, 120, '多份转发共用反查时长。'),
  forwardFollowUpMin: forward('同人转发追问窗口', '分钟', 5, 0, 60, '同一聊天同一人可追问近期转发，0 关闭。'),
  forwardImageMb: forward('转发单图体积', 'MB', 10, 1, 32, '按原始字节计，不影响直接发送的图片。'),
  forwardTotalMb: forward('转发图片总量', 'MB', 24, 1, 128, '一条消息的转发图片共用，压缩后不返还预算。'),
  forwardImageSec: forward('转发图片总等待', '秒', 45, 1, 180, '一条消息的转发图片共用，超时保留已读取的部分。'),
  videoFollowUpMin: video('聊天视频回看窗口', '分钟', 5, 0, 60,
    '从模型读到视频开始计时。只供原聊天的同一提问者追问，0 关闭。不影响自主观看档案。'),
  videoFollowUpFrames: video('每轮最多补几张画面', '张', 3, 1, 12,
    '上下文不足时才按需回看。指定帧或秒数只取一张，未指定时均匀选取。还受整轮画面预算限制。'),
  videoFollowUpResample: { group: '文件与图片', section: '视频画面追问', type: 'bool', default: true, label: '允许重新抽帧',
    hint: '仅在工具回看时，临时画面不可用或明确要求重抽才重新读取原视频。重抽受原视频时长和观看额度限制，可能重新下载。关闭后只复用已有帧。' },
  videoFollowUpTimeoutSec: video('单次回看最长等待', '秒', 30, 1, 240,
    '核实原消息、读图和必要的重新抽帧共用。到期停止等候，已开始的侧车任务可能继续。'),
}

export function mediaValue(config, key) {
  const field = mediaControls[key]
  if (field.type === 'bool') return typeof config?.[key] === 'boolean' ? config[key] : field.default
  const value = Number(config?.[key] ?? field.default)
  return Number.isInteger(value) && value >= field.min && value <= field.max ? value : field.default
}
