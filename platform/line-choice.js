/** 按聊天和句池轮换，缩小窗口时先丢弃旧记录。 */
export function pickFreshLine(lines, recent, limit) {
  if (recent?.length > limit) recent.splice(0, recent.length - limit)
  if (!recent || !limit) return lines[Math.floor(Math.random() * lines.length)]
  const fresh = lines.filter(line => !recent.includes(line))
  const choice = fresh.length ? fresh[Math.floor(Math.random() * fresh.length)]
    : recent.find(line => lines.includes(line))
  const index = recent.indexOf(choice)
  if (index !== -1) recent.splice(index, 1)
  recent.push(choice)
  if (recent.length > limit) recent.shift()
  return choice
}
