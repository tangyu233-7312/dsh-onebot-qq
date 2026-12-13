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
