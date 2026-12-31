import { videoTopics } from '../../kernel/chat-preferences.js'
import { watchNumber } from './config.js'

const DAY = 86400000

// 这是角色自己表达的短期兴趣。只存作者/分区与时间，不存标题、BV、字幕、感想或来源聊天。
export function retainInterests(st, keepDays, at = Date.now()) {
  const cutoff = at - Math.min(keepDays, 14) * DAY
  st.interests = (st.interests || []).filter(row => row?.at >= cutoff && row.at <= at).slice(-24)
}

export function learnInterest(st, video, at = Date.now()) {
  const { owner, category } = videoTopics(video)
  if (!owner && !category) return
  st.interests = [...(st.interests || []).filter(r => r.owner !== owner || r.category !== category),
    { owner, category, at }].slice(-24)
}

// 明确禁止的内容不参与探索。探索只跳过跨天兴趣，仍遵守本聊天偏好和自由时间当次的选片规则。
export function pickCandidate(candidates, { cfg, actionOf, interests = [], current, random = Math.random, at = Date.now() }) {
  let pool = candidates.map(video => ({ video, action: actionOf?.(video) })).filter(r => r.action !== 'off')
  if (!pool.length) return null
  if (current) {
    const fresh = pool.filter(({ video }) => !current.recent.includes(video.bvid))
    const related = fresh.filter(({ video }) => (current.owner && video.owner === current.owner)
      || (current.category && video.tname === current.category))
    if (related.length) pool = related
    else if (fresh.length) pool = fresh
  }
  const follow = interests.length && random() * 100 >= watchNumber(cfg, 'explorePercent')
  const halfLife = watchNumber(cfg, 'interestHalfLifeDays') * DAY
  let total = 0
  const edges = pool.map(({ video, action }) => {
    const { owner, category } = videoTopics(video)
    let bonus = 0
    if (follow && !action) for (const item of interests) {
      const match = owner && item.owner === owner ? 3 : category && item.category === category ? 1.5 : 0
      if (match) bonus = Math.max(bonus, match * 2 ** (-Math.max(0, at - item.at) / halfLife))
    }
    total += action === 'more' ? 5 : action === 'less' ? 0.2 : 1 + bonus
    return total
  })
  const choice = random() * total
  return pool[edges.findIndex(edge => choice < edge)]?.video ?? pool.at(-1).video
}
