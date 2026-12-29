const switchOptions = Object.freeze(['inherit', 'off'])

export const GROUP_BEHAVIOR = Object.freeze({
  proactive: Object.freeze(['inherit', 'topic', 'off']),
  experience: switchOptions,
  historyImages: switchOptions,
  memory: Object.freeze(['inherit', 'manual', 'off']),
  freeTime: switchOptions,
  tts: switchOptions,
  sing: switchOptions,
  sticker: switchOptions,
  image: switchOptions,
})

export const validId = value => (typeof value === 'number' || typeof value === 'string')
  && /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value))

/** 群号或 QQ 号列表，兼容旧数组与面板的中英文分隔符。 */
export function toNumList(raw) {
  if (raw == null || raw === '' || (Array.isArray(raw) && !raw.length)) return []
  const values = Array.isArray(raw) ? raw : String(raw).split(/[,，\s]+/)
  return values.map(Number).filter(n => Number.isInteger(n) && n > 0)
}

/** 主动接话的群与私聊名单均支持 { 编号: true }，不能把字符串 "false" 当作启用。 */
export function enabledIds(value) {
  if (Array.isArray(value)) return value.map(id => String(id || '').trim()).filter(Boolean)
  return value && typeof value === 'object' ? Object.keys(value).filter(id => value[id] === true) : []
}

/** 与门禁的历史语义一致，重复群取最后一项，空名单不限制唤醒。 */
export function parseGroupMap(raw, { strict = false } = {}) {
  const map = new Map()
  const add = (id, members) => {
    if (strict) {
      const values = Array.isArray(members) ? members : String(members).split(/[,，\s]+/).filter(Boolean)
      if (!validId(id) || !values.every(validId) || map.has(id)) {
        throw new Error('每个群号只能出现一次，群号与 QQ 号须为十进制正整数')
      }
    }
    map.set(id, [...new Set(toNumList(members))])
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [id, members] of Object.entries(raw)) add(id, members)
  } else if (raw) {
    for (const part of String(raw).split(/[;；\n]/)) {
      if (!part.trim()) continue
      const [id, members, extra] = part.split(/[:：]/, 3)
      if (strict && (!id.trim() || members == null || extra != null)) throw new Error('请按「群号:QQ,QQ」填写名单')
      if (id.trim()) add(id.trim(), members)
    }
  }
  return map
}

export function groupAllows(profiles, target, field) {
  const match = /^group:0*(\d+)$/.exec(String(target || ''))
  return !match || profiles?.[match[1]]?.[field] !== 'off'
}

export function groupBehaviorOf(profiles, groupId) {
  const row = profiles?.[String(groupId)]
  return Object.fromEntries(Object.entries(GROUP_BEHAVIOR).map(([key, allowed]) => [
    key, allowed.includes(row?.[key]) ? row[key] : 'inherit',
  ]))
}
