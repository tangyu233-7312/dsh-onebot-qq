/**
 * self-view — 「看看自己 / 翻翻群」（order 88）
 *
 * 用户 2026-10-30 定的口径：
 *   · 回家（私聊）想知道今天群里什么样 → **给摘要，不给原文**
 *     （写空间才需要原文，那里已经有 material.js；私聊里塞原文会把家变成第二个群）
 *   · 想知道自己干过什么 → 读流水账（kernel/self-log.js）
 *
 * 只读工具不产生出站消息或新会话。主人按需检索全文仅限本聊天。
 */
import fs from 'node:fs/promises'
import { createInterface } from 'node:readline'
import path from 'node:path'
import { clipChars, sanitizeSensitive } from '../../kernel/format.js'
import { localHourMinute } from '../../platform/device-time.js'
import { visibleSelfRows } from '../../platform/self-visibility.js'
import { openArchiveFile, registerChatHistory, searchSchema, visibleArchiveRow } from './chat-history.js'

/** 留档文件名：group_<群号>.jsonl[.N] / private_<QQ>.jsonl[.N] */
const ARCHIVE_RE = /^(group|private)_(\d{4,12})\.jsonl(?:\.(\d+))?$/

export default {
  id: 'self-view',
  title: '看自己',
  order: 88,

  configSchema: {
    enabled: {
      type: 'bool', default: true, group: '看自己', label: '翻群、看自己和聊天记录检索',
      hint: '关闭后暂停翻群、当前聊天检索及主动读取流水账。',
    },
    ...searchSchema,
    lookbackHours: {
      type: 'int', default: 6, min: 1, max: 72, step: 1, group: '看自己', label: '翻群看最近多少小时', unit: '小时',
      hint: '默认 6 小时。读的是本地聊天留档（不是协议端接口），所以不消耗协议端配额。',
    },
    maxGroups: {
      type: 'int', default: 8, min: 1, max: 30, step: 1, group: '看自己', label: '最多列几个群',
      hint: '按最近活跃排序取前几个，避免群多时一次刷太长。',
    },
    maxLines: {
      type: 'int', default: 3, min: 0, max: 6, step: 1, group: '看自己', label: '每个群给几条浓缩',
      hint: '0 = 只说「几个人在聊」，不给具体句子。默认 3 条、每条截到 40 字 —— 这里是摘要，不是原文。',
    },
  },

  setup(bot) {
    const cfg = () => bot.cfg || {}
    const on = () => cfg().enabled !== false
    const dataDir = () => String(bot.core?.dataDir || '.')
    const archiveDir = () => {
      const raw = String(bot.core?.archive?.dir || 'logs/qq_chat')
      return path.isAbsolute(raw) ? raw : path.join(dataDir(), raw)
    }
    registerChatHistory(bot, archiveDir)

    // 文件可能轮换，行也可能乱序。逐行计数，只保留最近几条需要展示的消息。
    const summarizeChat = async (chatKey, files, since, maxLines, receivedBefore) => {
      let messages = 0, mine = 0, lastAt = 0
      const rows = []
      const who = new Map()
      for (const file of files) {
        let opened
        try {
          opened = await openArchiveFile(file)
          if (!opened) continue
          const stream = opened.handle.createReadStream({ encoding: 'utf8', autoClose: false })
          for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
            let row
            try { row = JSON.parse(line.trim()) } catch { continue }
            if (!visibleArchiveRow(row, chatKey, receivedBefore)) continue
            const at = Number(row.ts)
            if (!Number.isFinite(at) || at < since) continue
            messages++
            lastAt = Math.max(lastAt, at)
            if (row.dir === 'out') mine++
            else {
              const name = String(row.sender?.card || row.sender?.name || '').trim()
              if (name) who.set(name, (who.get(name) || 0) + 1)
            }
            if (!maxLines || (rows.length === maxLines && at < rows[0].ts)) continue
            rows.push(row)
            rows.sort((a, b) => a.ts - b.ts)
            if (rows.length > maxLines) rows.shift()
          }
        } catch (error) { bot.log?.debug?.(`读取群留档失败 ${error.code || ''}`) }
        finally { await opened?.handle.close() }
      }
      if (!messages) return null
      const top = [...who.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([name]) => sanitizeSensitive(name).text)
      const tail = (maxLines > 0 ? rows.slice(-maxLines) : []).map((r) => {
        const s = r && r.sender ? r.sender : {}
        return {
          at: localHourMinute(r.ts),
          who: r.dir === 'out' ? '我' : clipChars(sanitizeSensitive(s.card || s.name || '某人').text, 12),
          text: clipChars(sanitizeSensitive(r.text).text.replace(/\s+/g, ' '), 40),
        }
      })
      return {
        chatKey: chatKey,
        messages,
        humans: messages - mine,
        mine,
        people: top,
        tail: tail,
        lastAt,
      }
    }

    // ── 工具 ①：翻翻群（摘要）────────────────────────────────
    bot.registerTool('browse_groups', {
      description: '看看群里最近在聊什么（**摘要**：几个人、几条、谁在说、最近几句的浓缩）。'
        + '不读原文、不花 token、不会往群里发任何东西。想知道「家里」以外发生了什么时用。',
      parameters: {
        hours: { type: 'number', description: '看最近多少小时（默认用配置里的值）' },
      },
      async execute(args) {
        const a = args || {}
        if (!on()) return { ok: false, reason: '「看自己」功能没开启' }
        const turn = bot.currentTurn?.()
        const masterHome = turn?.chatKey === `private:${Number(bot.core?.adminQq)}`
        if (!masterHome && !String(turn?.chatKey || '').startsWith('group:')) return { ok: false, reason: '这里只能查看本群，跨群概览请回主人私聊' }
        const hours = Math.max(1, Math.min(72, Number(a.hours) || Number(cfg().lookbackHours) || 6))
        const since = Date.now() - hours * 3600 * 1000
        let groups = []
        // 群名优先用协议端的（可选能力，取不到就只显示号码）
        try {
          const list = await bot.onebot.groupList()
          groups = (Array.isArray(list) ? list : []).map((g) => ({ id: String(g.id), name: String(g.name || '') }))
        } catch { /* 取不到就往下走 */ }
        await bot.flushArchive?.()
        const dir = archiveDir()
        const archives = new Map()
        for (const entry of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
          if (!entry.isFile()) continue
          const name = entry.name
          const m = ARCHIVE_RE.exec(name)
          if (!m || m[1] !== 'group') continue
          if (!archives.has(m[2])) archives.set(m[2], [])
          archives.get(m[2]).push(path.join(dir, name))
        }
        if (!groups.length) groups = [...archives.keys()].map(id => ({ id, name: '' }))
        const seen = new Set()
        const out = []
        for (const g of groups) {
          if (!masterHome && `group:${g.id}` !== turn?.chatKey) continue
          if (seen.has(g.id)) continue
          seen.add(g.id)
          const configuredLines = Number(cfg().maxLines)
          const maxLines = Number.isFinite(configuredLines) ? Math.max(0, Math.min(6, Math.floor(configuredLines))) : 3
          const key = 'group:' + g.id
          const s = await summarizeChat(key, archives.get(g.id) || [], since, maxLines,
            key === turn?.chatKey ? turn._receivedAt : undefined)
          if (!s) continue
          out.push({ group: g.id, name: g.name, ...s })
        }
        out.sort((x, y) => y.lastAt - x.lastAt)
        const maxGroups = Math.max(1, Number(cfg().maxGroups) || 8)
        return {
          ok: true,
          hours: hours,
          groups: out.slice(0, maxGroups),
          more: Math.max(0, out.length - maxGroups),
          note: out.length ? '' : '这段时间群里没人说话（或者留档没开）',
        }
      },
    })

    // ── 工具 ②：看我自己的流水账 ─────────────────────────────
    bot.registerTool('self_log', {
      description: '看看自己今天做过什么（看视频、发说说、翻群、改人设…）以及还剩多少额度。',
      parameters: {
        limit: { type: 'number', description: '看最近几条（默认 20）' },
      },
      async execute(args) {
        const a = args || {}
        if (!on()) return { ok: false, reason: '「看自己」功能没开启' }
        const log = bot.selfLog
        if (!log || typeof log.recent !== 'function') return { ok: false, reason: '内核没暴露流水账（版本太老）' }
        const lim = Math.max(1, Math.min(50, Number(a.limit) || 20))
        const turn = bot.currentTurn?.()
        if (!turn?.chatKey) return { ok: false, reason: '无法确认本轮会话' }
        const visible = visibleSelfRows(log.recent(200), { chatKey: turn.chatKey, adminQq: bot.core?.adminQq })
        return {
          ok: true,
          today: log.todayLine({ rows: visible.filter(r => Date.now() - Number(r.ts) < 86400000) }),
          rows: visible.slice(-lim),
        }
      },
    })

    bot.log.info('[看自己] 已装配：翻群看最近 ' + (Number(cfg().lookbackHours) || 6) + ' 小时（摘要）')
  },
}
