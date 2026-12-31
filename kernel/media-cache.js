/** 原件/抽帧结果的内容寻址缓存。只省下载和预处理，不代表已投递模型。 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { readJsonFile, atomicWriteFile } from '../platform/atomic.js'

const sha = (value) => createHash('sha256').update(value).digest('hex')
const validHash = (value) => /^[a-f0-9]{64}$/.test(String(value || ''))

// extractText 只保留有地址的图片。按原始段序映射，缺地址时后续图片不能被提前一位。
export function imageSlots(segments) {
  const positions = [], missing = []
  let count = 0
  for (const seg of segments || []) if (seg?.type === 'image') {
    const data = seg.data ?? seg
    const target = data.file || data.url ? positions : missing
    target.push(++count)
  }
  return { count, positions, missing }
}

export function mediaSource(ev, image, index = 0) {
  const source = image._mediaSource || {}
  return {
    chatKey: String(ev.chatKey || ''), messageId: String(source.messageId ?? ev.messageId ?? ''),
    index: Number(source.index ?? index), at: Number(source.at ?? ev.time) || Date.now(),
    who: String(source.who ?? (ev.sender?.card || ev.sender?.name || '')),
    qq: String(source.qq ?? ev.sender?.qq ?? ''),
  }
}

export function createMediaCache({ dir, config = () => ({}), log = console, now = Date.now } = {}) {
  const objectsDir = path.join(dir, 'objects'), indexFile = path.join(dir, 'index.json')
  let db = { records: {}, objects: {} }, closed = false, running = 0, lastWarning = 0
  let cleanupTimer, nextCleanupAt = 0, lastCleanupAt = 0
  const pending = new Map(), queue = []
  const counters = { hits: 0, misses: 0, frameHits: 0, refused: 0, lastError: '' }
  const enabled = () => config().enabled !== false && config().cacheEnabled !== false
  const ttl = () => Math.max(1, Math.min(168, Number(config().cacheHours) || 24)) * 3600000
  const maxBytes = () => Math.max(1, Number(config().cacheMaxMb) || 1024) * 1048576
  const cleanupTime = () => /^([01]\d|2[0-3]):[0-5]\d$/.test(String(config().cacheCleanupTime || ''))
    ? config().cacheCleanupTime : '23:50'
  const live = (row) => row && now() - Number(row.at) < ttl()
  const fileOf = (name) => {
    if (!/^[a-f0-9]{64}(?:-[a-f0-9]{64}-\d+)?\.bin$/.test(String(name))) throw new Error('无效缓存文件名')
    return path.join(objectsDir, name)
  }
  try {
    const saved = readJsonFile(indexFile)
    if (saved?.records && saved?.objects && !Array.isArray(saved.records) && !Array.isArray(saved.objects)) {
      db.records = Object.fromEntries(Object.entries(saved.records)
        .filter(([id, row]) => validHash(id) && row && validHash(row.hash) && /^(group|private):\d+$/.test(row.chatKey)))
      for (const [hash, item] of Object.entries(saved.objects)) {
        if (!validHash(hash) || !item || !Number.isFinite(item.bytes)) continue
        const variants = {}
        for (const [key, frames] of Object.entries(item.variants || {})) {
          if (!validHash(key) || !Array.isArray(frames)) continue
          if (frames.every((f, i) => f && f.file === hash + '-' + key + '-' + i + '.bin')) variants[key] = frames
        }
        db.objects[hash] = { bytes: item.bytes, variants }
      }
    }
  } catch { /* 首次启动无索引；损坏索引不影响正常收图 */ }
  // Serialize capacity checks, file replacement and cleanup. Downloads and cache reads stay concurrent.
  let writes = Promise.resolve(), dirty = false, indexTimer
  function mutate(fn) {
    const next = writes.then(fn)
    writes = next.catch(() => warn('媒体缓存更新失败，聊天仍按原路径处理'))
    return next
  }
  async function flushIndex() {
    clearTimeout(indexTimer)
    indexTimer = null
    if (!dirty) return
    dirty = false
    try { await atomicWriteFile(indexFile, JSON.stringify(db) + '\n') }
    catch { dirty = true; warn('媒体缓存索引写入失败，聊天仍按原路径处理') }
  }
  function persist() {
    dirty = true
    if (closed || indexTimer) return
    indexTimer = setTimeout(() => { void mutate(flushIndex) }, 150)
    indexTimer.unref?.()
  }
  function warn(message) {
    counters.lastError = message
    if (now() - lastWarning > 60000 || !lastWarning) { lastWarning = now(); log.warn?.(message) }
  }
  const usage = () => Object.values(db.objects).reduce((total, item) => total + (Number(item.bytes) || 0)
    + Object.values(item.variants || {}).reduce((n, frames) => n + frames.reduce((sum, f) => sum + (Number(f.bytes) || 0), 0), 0), 0)

  async function sweepExpired(at, cutoff) {
    lastCleanupAt = at
    let changed = false
    for (const [id, row] of Object.entries(db.records)) {
      if (Number(row.at) <= cutoff) { delete db.records[id]; changed = true }
    }
    const referenced = new Set(Object.values(db.records).map((row) => row.hash))
    for (const [hash, item] of Object.entries(db.objects)) {
      if (referenced.has(hash) || !validHash(hash)) continue
      const names = [hash + '.bin', ...Object.values(item.variants || {}).flat().map((f) => f.file)]
      for (const name of names) { try { await fs.unlink(fileOf(name)) } catch { /* 只清本缓存登记的过期产物 */ } }
      delete db.objects[hash]; changed = true
    }
    if (changed) persist()
  }
  function sweep() {
    const at = now(), cutoff = at - ttl()
    return closed ? writes : mutate(() => sweepExpired(at, cutoff))
  }
  const idOf = (source, image) => sha(JSON.stringify([source.chatKey, source.messageId, source.index, image._forwardLabels || []]))
  const referenceOf = (image) => sha(JSON.stringify([String(image.file || ''), String(image.url || '')]))

  function find(source, image) {
    if (image._cacheRecord) {
      const row = db.records[image._cacheRecord]
      return live(row) && row.chatKey === source.chatKey ? row : null
    }
    const row = db.records[idOf(source, image)]
    if (live(row) && row.chatKey === source.chatKey) return row
    if (!image.file && !image.url) return null
    const ref = referenceOf(image)
    return Object.values(db.records).find((r) => live(r) && r.chatKey === source.chatKey && r.reference === ref) || null
  }
  function link(source, image, hash) {
    if (!live(source) || !validHash(hash)) return false
    const id = idOf(source, image)
    const prior = db.records[id], reference = referenceOf(image)
    const at = Math.max(Number(prior?.at) || 0, source.at)
    if (prior && prior.hash === hash && prior.at === at && prior.reference === reference
      && prior.who === source.who && prior.qq === source.qq) return false
    db.records[id] = { ...source, at, hash, reference }
    return true
  }

  async function load(ev, image, index, loader) {
    const source = mediaSource(ev, image, index)
    const id = idOf(source, image)
    const read = async () => {
      const row = find(source, image)
      if (!row || !db.objects[row.hash]) return null
      try {
        const bytes = await fs.readFile(fileOf(row.hash + '.bin'))
        if (sha(bytes) !== row.hash || !enabled() || !live(row) || find(source, image)?.hash !== row.hash) return null
        // at 来自原消息；模型读取历史不刷新 24h，用户重新发送才会带来更晚的 at。
        if (!image._cacheRecord && !closed && link(source, image, row.hash)) persist()
        counters.hits++
        return { bytes, hash: row.hash, file: fileOf(row.hash + '.bin'), cached: true }
      } catch { return null }
    }
    while (enabled() && pending.has(id)) {
      try { await pending.get(id) } catch { /* 后台预取失败时，当前读取仍按自己的限制重新尝试 */ }
    }
    const work = (async () => {
      if (enabled()) {
        const hit = await read()
        if (hit) return hit
      }
      counters.misses++
      const bytes = await loader()
      const hash = sha(bytes)
      const fallback = { bytes, hash, file: '', cached: false }
      if (enabled() && !closed && live(source)) {
        return mutate(async () => {
          if (!enabled() || !live(source)) return fallback
          if (!db.objects[hash] && usage() + bytes.length > maxBytes()) {
            counters.refused++; warn('媒体缓存容量不足：本图照常处理但未留存，不提前删除24小时内图片')
            return fallback
          }
          const file = fileOf(hash + '.bin')
          try { await atomicWriteFile(file, bytes) }
          catch { warn('媒体缓存写入失败：本图照常处理但未留存'); return fallback }
          db.objects[hash] ||= { bytes: bytes.length, variants: {} }
          link(source, image, hash); persist()
          return { bytes, hash, file, cached: true }
        })
      }
      return fallback
    })()
    pending.set(id, work)
    try { return await work } finally { if (pending.get(id) === work) pending.delete(id) }
  }

  function own(chatKey, hash) {
    return enabled() && Object.values(db.records).some((r) => live(r) && r.chatKey === chatKey && r.hash === hash)
  }
  async function getFrames(chatKey, hash, params) {
    if (!own(chatKey, hash)) return null
    const frames = db.objects[hash]?.variants?.[sha(JSON.stringify(params))]
    if (!frames) return null
    try {
      const result = await Promise.all(frames.map(async frame => ({ ...frame, data: await fs.readFile(fileOf(frame.file), 'base64') })))
      if (!own(chatKey, hash)) return null
      counters.frameHits++; return result
    } catch { return null }
  }
  async function writeFrames(chatKey, hash, params, parts) {
    if (!own(chatKey, hash) || !db.objects[hash]) return
    const key = sha(JSON.stringify(params)), item = db.objects[hash]
    if (item.variants[key]) return
    const size = parts.reduce((n, p) => n + Buffer.byteLength(p.data, 'base64'), 0)
    if (usage() + size > maxBytes()) { counters.refused++; warn('媒体缓存容量不足：GIF本轮可读，但抽帧结果未缓存'); return }
    const written = []
    try {
      const frames = []
      for (const [i, part] of parts.entries()) {
        const file = hash + '-' + key + '-' + i + '.bin', data = Buffer.from(part.data, 'base64')
        await atomicWriteFile(fileOf(file), data)
        written.push(file)
        frames.push({ file, mediaType: part.mediaType, sec: part.sec, bytes: data.length,
          ...(Array.isArray(part.sampleSecs) ? { sampleSecs: [...part.sampleSecs] } : {}) })
      }
      item.variants[key] = frames; persist()
    } catch {
      for (const file of written) { try { await fs.unlink(fileOf(file)) } catch { /* 只回收本次未完成写入 */ } }
      warn('GIF抽帧缓存写入失败，后续可能需要重新抽帧')
    }
  }
  function saveFrames(chatKey, hash, params, parts) {
    if (!closed && own(chatKey, hash)) return mutate(() => writeFrames(chatKey, hash, params, parts))
  }

  function enqueue(ev, resolver) {
    if (!enabled() || closed) return
    // 入队时立即快照，避免后续引用/转发展开改变事件图片列表和来源。
    for (const [index, original] of (ev.images || []).slice(0, 20).entries()) {
      if (queue.length >= 100) { counters.refused++; warn('媒体缓存下载队列已满，部分新图未留存'); break }
      const image = { ...original, _mediaSource: mediaSource(ev, original, index) }
      const snapshot = { chatKey: ev.chatKey, messageId: ev.messageId, time: ev.time, sender: { ...ev.sender } }
      queue.push(() => load(snapshot, image, index, () => resolver(image)))
    }
    drain()
  }
  function drain() {
    while (!closed && running < 2 && queue.length) {
      const task = queue.shift(); running++
      Promise.resolve().then(task).catch(() => warn('部分入站图片下载失败，未保存24小时缓存'))
        .finally(() => { running--; drain() })
    }
  }
  async function idle() {
    while (running || queue.length || pending.size) await new Promise((resolve) => setTimeout(resolve, 5))
    await mutate(flushIndex)
  }
  function recent(chatKey, count, since) {
    return Object.entries(db.records).filter(([, r]) => live(r) && r.chatKey === chatKey && r.at >= since)
      .sort((a, b) => b[1].at - a[1].at).slice(0, count)
      .map(([id, row]) => ({ _cacheRecord: id, _mediaSource: row }))
  }
  function stats() {
    return { ...counters, bytes: usage(), records: Object.values(db.records).filter(live).length,
      objects: Object.keys(db.objects).length, queued: queue.length, running, maxBytes: maxBytes(), hours: ttl() / 3600000,
      cleanupTime: cleanupTime(), nextCleanupAt, lastCleanupAt }
  }
  function scheduleCleanup() {
    clearTimeout(cleanupTimer)
    if (closed) return
    const stamp = now(), offset = 8 * 3600000
    const date = new Date(stamp + offset), [hour, minute] = cleanupTime().split(':').map(Number)
    nextCleanupAt = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), hour, minute) - offset
    if (nextCleanupAt <= stamp) nextCleanupAt += 24 * 3600000
    // 一次只安排下一次北京时间到点执行；不扫描轮询，重启也不额外扫描。
    cleanupTimer = setTimeout(() => {
      void sweep()
      scheduleCleanup()
    }, nextCleanupAt - stamp)
    cleanupTimer.unref?.()
  }
  scheduleCleanup()
  // 只给本轮已加载后被缩小的静图找同一原件。不按路径反查、不续期、不重新下载。
  function originalFor(source, hash) {
    if (!enabled() || closed || !validHash(hash)) return null
    const row = db.records[idOf(source, {})]
    return live(row) && row.hash === hash && db.objects[hash] ? fileOf(hash + '.bin') : null
  }
  return { load, getFrames, saveFrames, enqueue, recent, stats, idle, sweep, scheduleCleanup, originalFor,
    close() {
      closed = true
      queue.length = 0
      clearTimeout(cleanupTimer)
      clearTimeout(indexTimer)
      return mutate(flushIndex)
    } }
}
