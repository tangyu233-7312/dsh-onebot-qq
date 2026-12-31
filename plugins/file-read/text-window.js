import { open } from 'node:fs/promises'
import { StringDecoder } from 'node:string_decoder'

const BLOCK = 64 * 1024
// 大量空行也要限 CPU。分块读盘时让出事件循环，每块至多处理 64 Ki 行。
const LINE_CAP = 500000
// 在原文截断前判断整行是否含凭据。只跨块保留短接缝，不能让前缀被裁掉后露出 Cookie 等的值。
const credential = /\b(?:access[_-]?token|token|cookie|authorization|api[_-]?key|password|passwd|secret)["']?\s*(?:[:=：]|$)|(?:密码|口令)\s*(?:[:=：]|$)|\bBearer(?:\s|$)|\bsk-[A-Za-z0-9_-]{8,}/i
const front = (s, n) => s.length <= n ? s : s.slice(0, n - 1).replace(/[\uD800-\uDBFF]$/, '') + '…'
const back = (s, n) => s.length <= n ? s : '…' + s.slice(1 - n).replace(/^[\uDC00-\uDFFF]/, '')

function integer(value, name, min, max, fallback) {
  if (value == null) return fallback
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(name + ' 须为 ' + min + ' 到 ' + max + ' 的整数')
  return value
}

// 正向按行取段，倒读优先命中最新的报错。倒读把块首跨界的 UTF-8 续字节带给前一块。
async function* blocks(file, size, maxBytes, reverse, check) {
  const decoder = new StringDecoder('utf8')
  let suffix = Buffer.alloc(0)
  for (let done = 0; done < Math.min(size, maxBytes);) {
    check()
    const count = Math.min(BLOCK, size - done, maxBytes - done)
    const buf = Buffer.allocUnsafe(count + suffix.length)
    const start = reverse ? size - done - count : done
    const { bytesRead } = await file.read(buf, 0, count, start)
    if (bytesRead !== count) throw new Error('文件内容已变，请重新引用')
    done += count
    if (!reverse) {
      yield { text: decoder.write(buf), done }
      continue
    }
    suffix.copy(buf, count)
    let first = 0
    while (start > 0 && first < 3 && (buf[first] & 0xc0) === 0x80) first++
    suffix = buf.subarray(0, first)
    yield { text: buf.toString('utf8', first), done }
  }
}

// 以行号去重合并相邻命中的上下文。只在内存保留可返回的片段，超长行仍检索跨块命中。
export async function readTextWindow(path, args, { maxBytes, maxChars, check }) {
  const find = args.find ?? ''
  if (typeof find !== 'string' || find.length > 128 || /[\x00\r\n]/.test(find) || (args.find != null && !find.trim()))
    throw new Error('find 须为 1–128 字的单行文字')
  const tail = integer(args.tail, 'tail', 1, 1000, 0)
  const reverse = !!(find || tail)
  if ((reverse && args.offset != null) || (tail && !find && args.limit != null) || (!find && args.context != null))
    throw new Error('offset/limit 用于正向读行，tail 单独取末尾，查找时用 find、context 和 limit，可加 tail 限定末尾范围')
  const offset = integer(args.offset, 'offset', 1, LINE_CAP, 1)
  const limit = integer(args.limit, 'limit', 1, find ? 10 : LINE_CAP, find ? 3 : LINE_CAP)
  const context = integer(args.context, 'context', 0, 5, 2)
  const rows = new Map(), after = []
  let seen = 0, matches = 0, before = 0, scannedBytes = 0, retained = 0
  let complete = false, clipped = false, limited = false
  let carry = '', hit = '', long = false, sensitive = false, edge = ''
  function add(row) {
    if (rows.has(row.n)) return
    rows.set(row.n, row)
    retained += row.text.length + 9
  }
  function line(part, end) {
    sensitive ||= credential.test(part) || !!edge && credential.test(reverse ? part.slice(-48) + edge : edge + part.slice(0, 48))
    const s = reverse ? part + carry : carry + part
    if (find && !hit) {
      const i = s.lastIndexOf(find)
      if (i >= 0) hit = back(s.slice(0, i), 200) + front(s.slice(i), 360)
    }
    if (!end) {
      const cap = find ? 560 : maxChars
      long ||= s.length > cap
      edge = reverse ? part.slice(0, 48) : part.slice(-48)
      // 待匹配的接缝只保留原文，不能把截断符误认作文件里的文字。
      carry = find ? s.slice(0, cap) : reverse ? back(s, cap) : front(s, cap)
      return false
    }
    seen++
    if (find) {
      const match = !!hit && matches < limit
      const row = { n: seen, text: sensitive ? '[已隐去]' : (match ? hit : front(s, 220)).replace(/\r$/, ''), match, cut: long || s.length > (match ? hit.length : 220) }
      if (match) {
        matches++
        add(row)
        for (const r of after) add(r)
        before = context
      } else if (before) { add(row); before-- }
      if (context) { after.push(row); if (after.length > context) after.shift() }
    } else if (seen >= offset) add({ n: seen, text: sensitive ? '[已隐去]' : s.replace(/\r$/, ''), cut: long })
    carry = hit = edge = ''
    sensitive = long = false
    if (seen >= LINE_CAP) { limited = true; return true }
    if (find) return matches === limit && !before || !!tail && seen >= tail
    if (retained > maxChars) { clipped = true; return true }
    return tail ? seen === tail : seen >= offset + limit - 1
  }

  const file = await open(path, 'r')
  try {
    const stat = await file.stat()
    check(stat)
    const { size } = stat
    let first = true, stopped = false
    for await (const { text, done } of blocks(file, size, maxBytes, reverse, check)) {
      scannedBytes = done
      let pos = reverse ? text.length : 0
      // tail 跟常见日志工具一致，末尾换行不独占一行。
      if (first && reverse && text.endsWith('\n')) pos--
      first = false
      for (;;) {
        const at = reverse ? (pos ? text.lastIndexOf('\n', pos - 1) : -1) : text.indexOf('\n', pos)
        const part = reverse ? text.slice(at + 1, pos) : text.slice(pos, at < 0 ? undefined : at)
        stopped = line(part, at >= 0)
        if (stopped || at < 0) break
        pos = reverse ? at : at + 1
      }
      if (stopped) break
    }
    if (!stopped) {
      complete = scannedBytes === size
      if (!complete) {
        limited = long = true
        // 逆向读到扫描边界时无法排除未读行首的敏感标记。
        if (reverse) sensitive = true
      }
      if (size || !reverse) line('', true)
    }
  } finally { await file.close() }
  check()
  // 先保留命中，再补上下文；从尾部取时优先保留较新的行。
  const selected = [], ordered = [...rows.values()].sort((a, b) => Number(!!b.match) - Number(!!a.match) || a.n - b.n)
  let left = maxChars
  for (const row of ordered) {
    const label = reverse && !complete ? '尾' + row.n : String(reverse ? seen - row.n + 1 : row.n)
    const prefix = label.padStart(5, ' ') + (row.match ? '> ' : '| ')
    const room = left - prefix.length - Number(!!selected.length)
    if (room < 2) { clipped = true; break }
    const safe = row.text
    if (row.match && safe.length > room) { clipped = true; break }
    clipped ||= row.cut || safe.length > room
    selected.push({ ...row, body: prefix + (tail && !find ? back(safe, room) : front(safe, room)) })
    left = room - Math.min(safe.length, room)
  }
  selected.sort((a, b) => reverse ? b.n - a.n : a.n - b.n)
  const notes = []
  if (limited) notes.push('达到扫描上限，边界行可能不完整，不能判断范围外的内容')
  if (!reverse && !selected.length) notes.push(complete ? '指定行已超过全文' : '扫描范围内未到指定行')
  if (reverse && !complete) notes.push('尾1 为最后一行，未扫描更早部分')
  if (clipped) notes.push('部分行或正文已截断')
  if (find) notes.push('> 为命中行，按最新优先选取，未列出不代表全文不存在')
  return { scannedBytes, partial: !complete, truncated: clipped || limited,
    ...(complete && { totalLines: seen }), ...(!reverse && { from: offset, to: selected.at(-1)?.n ?? seen }),
    ...(find && { matches: selected.filter(row => row.match).length }),
    ...(notes.length && { message: notes.join('。') }), content: selected.map(row => row.body).join('\n') }
}
