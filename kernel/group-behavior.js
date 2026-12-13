export const GROUP_BEHAVIOR = Object.freeze({
  proactive: Object.freeze(['inherit', 'topic', 'off']),
  historyImages: Object.freeze(['inherit', 'off']),
  freeTime: Object.freeze(['inherit', 'off']),
})

export function groupBehaviorOf(profiles, groupId) {
  const row = profiles?.[String(groupId)]
  return Object.fromEntries(Object.entries(GROUP_BEHAVIOR).map(([key, allowed]) => [
    key, allowed.includes(row?.[key]) ? row[key] : 'inherit',
  ]))
}
