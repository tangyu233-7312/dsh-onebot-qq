// Compare only explicit, opposite preferences about the same subject in one chat.
export function pendingConflicts(memories) {
  const byTopic = new Map(), conflicts = new Set()
  for (const row of memories) {
    if (!row?.scope || row.forgottenAt || !['fact', 'preference'].includes(row.memoryType)) continue
    const text = String(row.text).normalize('NFKC').replace(/\s+/g, '').toLowerCase()
      .replace(/^主人说“我(.+)”$/, '主人$1')
    const match = /^(主人|[\p{L}\d]{1,16}?)(?:现在|目前)?(不再|不)?喜欢([^,。!?;，！？；]{1,40}?)了?[。.!！]?$/.exec(text)
    if (!match) continue
    const [, who, negative, topic] = match
    const key = JSON.stringify([row.scope, who, topic])
    if (!byTopic.has(key)) byTopic.set(key, [[], []])
    byTopic.get(key)[negative ? 1 : 0].push(row.id)
  }
  for (const [yes, no] of byTopic.values()) {
    if (yes.length && no.length) for (const id of [...yes, ...no]) conflicts.add(id)
  }
  return conflicts
}
