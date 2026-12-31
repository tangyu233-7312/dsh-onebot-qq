import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { readJsonFile, stripBom, writeJsonFileSync } from '../../platform/atomic.js'
import { visibleSelfRows } from '../../platform/self-visibility.js'

const textOf = (content) => typeof content === 'string' ? content
  : (Array.isArray(content) ? content.filter((p) => p.type === 'text').map((p) => p.text).join('\n') : '')
const stampOf = (value) => Number(value) || Date.parse(value) || 0
const titleOf = (row) => String(row.title || (String(row.what || '').match(/「(.+)」/) || [])[1] || row.what || '')
const keyOf = (value) => crypto.createHash('sha256').update(String(value)).digest('hex')

// 只传档案文件名短标识，旧记录原 id 可能包含宿主会话号。定位时仍逐条核对可见性。
export const watchRecordId = row => keyOf(row.id).slice(0, 16)

export function visibleWatch(row, turn, adminQq) {
  if (!turn?.chatKey) return null
  // 老版就地观看没有 chatKey，仅在仍属同一宿主会话时认领。
  const inline = (row.status ?? row.reason) === 'inline'
  const origin = row.chatKey || (row.sessionId && row.sessionId === turn.sessionId ? turn.chatKey : '')
  // 配置的私聊收件人可以不同于管理员，仅确认投递到本私聊的那条允许回看。
  if (row.sent === true && row.chatKey === turn.chatKey && turn.chatKey.startsWith('private:')) return row
  const [visible] = visibleSelfRows([{
    kind: 'watch', ts: row.ts ?? row.at, what: row.title, channel: row.channel ?? row.trigger,
    bvid: row.bvid, thought: row.thought, where: row.where,
    chatKey: inline ? origin : '', archive: row,
  }], { chatKey: turn.chatKey, adminQq })
  if (!visible) return null
  // 跨聊天共享的自主观看只剩公开字段，不能再按 BV 回填私下的感想、图片或字幕。
  return visible.archive ?? { ts: visible.ts, bvid: visible.bvid, title: visible.what, publicOnly: true }
}

/** 观看档案独立于短期 self-log；原会话、原日志和图片均不改写。 */
export function createWatchHistory({ dataDir, dsh, selfLog, log }) {
  const root = path.join(dataDir, 'state', 'video-wander', 'history')
  const recordsDir = path.join(root, 'records')
  let importing = null
  let searching = false
  let warning = ''
  function put(row) {
    if (!row.id) throw new Error('观看记录缺少 id')
    writeJsonFileSync(path.join(recordsDir, keyOf(row.id) + '.json'), row)
    return row
  }
  function read(name) {
    try {
      const file = path.join(recordsDir, name)
      const stat = fs.lstatSync(file)
      if (!stat.isFile() || stat.nlink !== 1) throw new Error('非独立档案')
      const row = readJsonFile(file)
      if (!row?.id || keyOf(row.id) + '.json' !== name) throw new Error('档案标识不一致')
      return row
    } catch (e) {
      warning = '部分观看档案读取失败，原始会话仍保留'
      log.warn('[观看档案] ' + name + ' 读取失败: ' + e.message)
    }
  }
  function* records(recordId = '') {
    if (!fs.existsSync(recordsDir)) return
    for (const name of fs.readdirSync(recordsDir)) {
      if (!name.startsWith(recordId) || !/^[0-9a-f]{64}\.json$/.test(name)) continue
      const row = read(name)
      if (row) yield row
    }
  }
  // 常规翻页只收集有权限的短索引，避免同时保留所有字幕、感想和文件路径。
  function list(recordId, select) {
    const rows = []
    for (const entry of records(recordId)) {
      const row = select(entry)
      if (!row) continue
      const { id, ts, bvid, title, publicOnly } = row
      rows.push({ id, ts, bvid, title, publicOnly })
    }
    return rows.sort((a, b) => b.ts - a.ts)
  }
  function detail(id) {
    return read(keyOf(id) + '.json')
  }
  // 不建字幕副本或全文索引。单实例一次只做一轮，异步逐条读，只保留指定数量的最新摘录。
  // 读盘预算同时约束异常大文件和超多小文件。触顶时明确报告部分结果。
  async function search({ content, turn, adminQq, since, subtitleOf, signal, maxResults, readMiB }) {
    const needle = typeof content === 'string' ? content.trim().toLowerCase() : ''
    if (needle.length < 2 || needle.length > 80)
      return { ok: false, reason: '请给出感想或字幕中 2 到 80 字的短语。' }
    if (searching) return { ok: false, reason: '已有一次内容检索在进行。' }
    searching = true
    const hits = []
    const block = Buffer.alloc(256 * 1024)
    let partial = false, files = 0, budget = readMiB * 1024 * 1024
    try {
      const dir = await fs.promises.opendir(recordsDir)
      for await (const entry of dir) {
        signal?.throwIfAborted()
        if (++files > 2000 || budget <= 0) { partial = true; break }
        if (!entry.isFile() || !/^[0-9a-f]{64}\.json$/.test(entry.name)) continue
        let file, record
        try {
          file = await fs.promises.open(path.join(recordsDir, entry.name), 'r')
          const stat = await file.stat()
          const { size } = stat
          if (!stat.isFile() || stat.nlink !== 1 || size > block.length) { partial = true; continue }
          if (size > budget) { partial = true; break }
          budget -= size
          const { bytesRead } = await file.read(block, 0, size, 0)
          if (bytesRead !== size) { partial = true; continue }
          record = JSON.parse(stripBom(block.toString('utf8', 0, size)))
        } catch { partial = true; continue }
        finally { await file?.close() }
        if (!record?.id || keyOf(record.id) + '.json' !== entry.name || !Number.isFinite(record.ts)) { partial = true; continue }
        if (record.ts < since || record.ts > Date.now()) continue
        const row = visibleWatch(record, turn, adminQq)
        if (!row || row.publicOnly) continue
        const sources = [['感想', row.thought], ['字幕', subtitleOf(row).subtitle?.text]]
        for (const [field, text] of sources) {
          if (typeof text !== 'string') continue
          const index = text.toLowerCase().indexOf(needle)
          if (index < 0) continue
          const start = Math.max(0, index - 28)
          hits.push({ ts: row.ts, item: { record_id: watchRecordId(row), title: String(row.title || '').slice(0, 80).toWellFormed(),
            bvid: String(row.bvid || '').slice(0, 80), field, excerpt: text.slice(start, index + needle.length + 28).toWellFormed() } })
          hits.sort((a, b) => b.ts - a.ts)
          if (hits.length > maxResults) { hits.pop(); partial = true }
          break
        }
      }
    } catch (error) {
      if (error.code !== 'ENOENT') return { ok: false, reason: '这次没能完成观看记录搜索。' }
    } finally { searching = false }
    return { ok: true, matches: hits, partial }
  }
  function prune(cutoff) {
    if (!fs.existsSync(recordsDir)) return
    for (const name of fs.readdirSync(recordsDir).filter((n) => /^[a-f0-9]{64}\.json$/.test(n))) {
      const file = path.resolve(recordsDir, name)
      if (path.dirname(file) !== path.resolve(recordsDir)) throw new Error('观看档案清理路径越界')
      const row = readJsonFile(file)
      if (Number(row.ts) > 0 && Number(row.ts) < cutoff) fs.unlinkSync(file)
    }
  }
  function oldRows() {
    const rows = [...(selfLog?.readSinceDays?.(90) || [])]
    const logRoot = selfLog?.rootOf?.()
    if (logRoot && fs.existsSync(logRoot)) {
      for (const name of fs.readdirSync(logRoot).filter((n) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(n))) {
        for (const line of fs.readFileSync(path.join(logRoot, name), 'utf8').split('\n').filter(Boolean)) {
          rows.push(JSON.parse(line))
        }
      }
    }
    return rows.filter((r) => r.kind === 'watch').map((r) => ({
      id: 'self-log:' + keyOf([r.ts, r.bvid, r.what, r.thought].join('|')),
      ts: Number(r.ts) || 0, title: titleOf(r), bvid: String(r.bvid || ''),
      thought: String(r.thought || ''), channel: String(r.channel || ''), status: r.thought ? 'reported' : 'no_report',
    }))
  }
  async function importLegacy() {
    if (importing) return importing
    importing = (async () => {
      const marker = path.join(root, 'legacy-import.json')
      if (fs.existsSync(marker)) return
      const supplements = oldRows()
      const stateFile = path.join(dataDir, 'video-wander-state.json')
      if (fs.existsSync(stateFile)) {
        for (const r of readJsonFile(stateFile).runs || []) {
          supplements.push({ id: 'run:' + keyOf([r.at, r.bvid, r.reason].join('|')), ts: Number(r.at) || 0,
            title: titleOf(r), bvid: String(r.bvid || ''), thought: '', channel: String(r.trigger || ''),
            status: r.reason === 'inline' ? 'inline' : r.reason === 'sent' ? 'reported' : 'no_report', reason: r.reason })
        }
      }
      const sid = dsh.sessionOf?.('desk:video-wander') || ''
      const imported = []
      if (sid) {
        const events = await dsh.readSessionEvents(sid)
        let current = null
        const calls = new Map()
        for (const event of events) {
          if (event.type === 'user/message' && event.surfaceOp === 'append') {
            const text = textOf(event.data?.content)
            const title = text.match(/^视频：(.+)$/m)?.[1]
            if (text.startsWith('[看视频的地方]') && title) {
              current = { id: 'session:' + sid + ':' + event.seq, ts: stampOf(event.time), title,
                bvid: text.match(/^链接：.*\/(BV[\w]{10})/m)?.[1] || '', thought: '', status: 'no_report',
                sessionId: sid, sourceSeq: event.seq }
              imported.push(current)
            }
          }
          if (event.type === 'tool/call' && current && /(?:^|__)(report_watched|skip_watching)$/.test(event.data?.name || '')) {
            try { calls.set(event.data.callId, { row: current, data: event.data, args: JSON.parse(event.data.arguments), seq: event.seq }) } catch { /* 原日志保留无法解析的调用 */ }
          }
          if (event.type === 'tool/result') {
            const msg = event.data?.message
            const call = calls.get(msg?.source?.callId)
            if (!call || msg.isError) continue
            let value
            try { value = JSON.parse(textOf(msg.content)) } catch { continue }
            if (value?.ok !== true) continue
            Object.assign(call.row, { thought: String(call.args.thought || ''), reason: String(call.args.reason || ''),
              status: call.data.name.endsWith('skip_watching') ? 'skipped' : 'reported', sourceReportSeq: call.seq })
          }
        }
      }
      // 旧 prompt 没有 BV 号，用相近时间的原台账补齐；不从标题猜视频编号。
      for (const row of supplements.sort((a, b) => Boolean(b.thought) - Boolean(a.thought))) {
        const matches = imported.filter((r) => Math.abs(r.ts - row.ts) < (r.sourceSeq !== undefined ? 30 * 60000 : 5000)
          && ((row.bvid && r.bvid === row.bvid) || (row.title && (r.title.startsWith(row.title) || row.title.startsWith(r.title)))))
          .sort((a, b) => Math.abs(a.ts - row.ts) - Math.abs(b.ts - row.ts))
        const match = matches[0]
        if (match) {
          if (!match.bvid) match.bvid = row.bvid
          if (!match.thought && row.thought) { match.thought = row.thought; match.status = row.status }
          if (!match.channel) match.channel = row.channel
        } else imported.push({ ...row })
      }
      for (const row of imported) put(row)
      writeJsonFileSync(marker, { completedAt: Date.now(), sessionId: sid, count: imported.length })
      log.info('[观看档案] 已保留旧记录 ' + imported.length + ' 条；原观看会话未修改')
    })().catch((e) => {
      importing = null
      warning = '旧观看索引尚未导入完成，原会话和文件仍保留'
      log.warn('[观看档案] ' + warning + ': ' + e.message)
      throw e
    })
    await importing
    warning = ''
  }
  return { put, list, detail, records, search, prune, importLegacy, warning: () => warning, root }
}
