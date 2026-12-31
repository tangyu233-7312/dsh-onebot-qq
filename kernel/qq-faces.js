// QQ 系统表情的常用名称，按协议目录 QSid / QDes 核对。两个方向共用，
// 不把未知编号、昵称、外部消息或模型给的 CQ 串当作可以执行的协议片段。
const names = new Map(Object.entries({
  0: '惊讶', 1: '撇嘴', 2: '色', 3: '发呆', 4: '得意', 5: '流泪', 6: '害羞', 7: '闭嘴',
  8: '睡', 9: '大哭', 10: '尴尬', 11: '发怒', 12: '调皮', 13: '呲牙', 14: '微笑',
  15: '难过', 16: '酷', 18: '抓狂', 19: '吐', 20: '偷笑', 21: '可爱', 22: '白眼',
  23: '傲慢', 24: '饥饿', 25: '困', 26: '惊恐', 27: '流汗', 28: '憨笑', 29: '悠闲',
  30: '奋斗', 31: '咒骂', 32: '疑问', 33: '嘘', 34: '晕', 35: '折磨', 36: '衰',
  37: '骷髅', 38: '敲打', 39: '再见', 41: '发抖', 49: '拥抱', 53: '蛋糕', 60: '咖啡',
  63: '玫瑰', 66: '爱心', 67: '心碎', 74: '太阳', 75: '月亮', 76: '赞', 77: '踩',
  78: '握手', 79: '胜利', 96: '冷汗', 97: '擦汗', 98: '抠鼻', 99: '鼓掌', 100: '糗大了',
  101: '坏笑', 104: '哈欠', 105: '鄙视', 106: '委屈', 107: '快哭了', 108: '阴险',
  110: '吓', 111: '可怜', 118: '抱拳', 120: '拳头', 122: '爱你', 124: 'OK',
  129: '挥手', 172: '眨眼睛', 173: '泪奔', 174: '无奈', 175: '卖萌', 178: '斜眼笑',
  179: 'doge', 180: '惊喜', 182: '笑哭', 193: '大笑', 194: '不开心', 201: '点赞',
  206: '害怕', 212: '托腮', 222: '抱抱', 226: '拍桌', 229: '干杯', 231: '哼',
  237: '偷看', 264: '捂脸',
}))
const ids = new Map(Array.from(names, ([id, name]) => [name.toLowerCase(), id]))
// 这四个编号同时有动画大图。支持 large 的协议端显式选小图，其余编号保留标准 id 段。
const animated = new Set(['5', '53', '74', '75'])

export function faceLabel(id) {
  const name = (typeof id === 'string' || typeof id === 'number') && names.get(String(id))
  return name ? '[QQ表情:' + name + ']' : '[QQ表情]'
}

export function nativeFaceId(name) {
  if (name == null || (typeof name === 'string' && !name.trim())) return null
  const id = typeof name === 'string' && ids.get(name.trim().toLowerCase())
  if (!id) throw new Error('未知 QQ 表情，请用常用名称如白眼、捂脸、偷笑，或省略 face。未发送。')
  return id
}

// 段数组里的 text 是字面值，不能先做 CQ 串转义。只有这里构造的几个段能触发协议动作。
export function faceMessage(out, id, position) {
  const parts = []
  if (out.replyTo != null) parts.push({ type: 'reply', data: { id: String(out.replyTo) } })
  for (const qq of out.ats) parts.push({ type: 'at', data: { qq: String(qq) } })
  const left = out.text.slice(0, position), right = out.text.slice(position)
  if (left) parts.push({ type: 'text', data: { text: left } })
  parts.push({ type: 'face', data: animated.has(id) ? { id, large: false } : { id } })
  if (right) parts.push({ type: 'text', data: { text: right } })
  return { wire: parts, text: left + faceLabel(id) + right }
}
