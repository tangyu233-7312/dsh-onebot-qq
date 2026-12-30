/** QQ当前轮内的公开网页补查复用；不替换provider、不增加重试、不存跨会话正文。 */

const QQ_CHAT = /^(group|private):[1-9]\d{0,11}$/
const LOOKUP_TOOLS = new Set(['web_fetch', 'web_search'])

export function webLookupHint(text = '') {
  // 只保留已有的文档地址备忘。是否查证交给模型，不按通用词追加联网指令。
  const refs = []
  if (/onebot/i.test(text) && !/v\s*12|onebot\s*12/i.test(text)) {
    refs.push('OneBot v11 文档 https://11.onebot.dev/ ，公共 API https://11.onebot.dev/api/public.html')
  }
  if (/comfyui/i.test(text)) refs.push('ComfyUI 文档 https://docs.comfy.org/ ，云端API和本机服务路由有区别')
  return refs.length ? '[文档参考：' + refs.join('。') + ']' : ''
}

const stableJson = (value) => JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
  ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]])) : item)

function requestKey(name, args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return ''
  if (name === 'web_fetch') {
    const url = new URL(args.url)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return ''
    url.hash = '' // HTTP不发送fragment；query和其顺序保留，不能混淆签名/不同资源。
    return name + ':' + stableJson({ ...args, url: url.href })
  }
  if (!Array.isArray(args.queries) || !args.queries.length || args.queries.some((q) => typeof q !== 'string')) return ''
  return name + ':' + stableJson(args)
}

function shareable(name, result) {
  if (!result || result.additionalContexts?.length || result.concludesTurn) return false
  if (result.isError === true) return typeof result.error?.message === 'string' && Array.isArray(result.content)
  if (result.isError !== false || !result.value || typeof result.value !== 'object') return false
  const value = result.value
  if (name === 'web_search') return Array.isArray(value.sources) && typeof value.truncated === 'boolean'
  return typeof value.url === 'string' && Number.isInteger(value.statusCode)
    && ['text', 'html'].includes(value.body?.kind) && typeof value.body.content === 'string'
    && typeof value.truncated === 'boolean'
}

function replay(result) {
  // around-dispatch返回值由宿主重新验证、渲染；不复用原调用的context/终止标记。
  if (result.isError) return { isError: true, error: structuredClone(result.error), content: structuredClone(result.content) }
  return { isError: false, value: structuredClone(result.value), content: [] }
}

function abortReason(signal) {
  return signal.reason instanceof Error ? signal.reason : new DOMException('网页补查已取消', 'AbortError')
}

async function waitForShared(promise, signal) {
  if (!signal) return promise
  if (signal.aborted) throw abortReason(signal)
  let onAbort
  const cancelled = new Promise((_resolve, reject) => {
    onAbort = () => reject(abortReason(signal))
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try { return await Promise.race([promise, cancelled]) }
  finally { signal.removeEventListener('abort', onAbort) }
}

/**
 * 挂在ctx的tools/execute around-dispatch，不改只读exec.arguments。
 * resolveTurn必须来自内核可信session绑定；模型target/工具参数不能充当缓存归属。
 * leader取消仍遵守宿主取消并影响共享请求；跟随者取消只退出自己的等待。
 */
export function createQQWebLookupPolicy({ resolveTurn, now = Date.now, ttlMs = 60_000,
  maxEntries = 16, maxBytes = 512 * 1024 } = {}) {
  const turns = new WeakMap()
  async function execute(exec, next) {
    const name = String(exec?.name || '')
    if (!LOOKUP_TOOLS.has(name)) return next()
    const sid = String(exec?.agent?.session?.id || '')
    const turn = resolveTurn?.(exec)
    if (!sid || !turn || typeof turn !== 'object' || turn.sessionId !== sid || !QQ_CHAT.test(turn.chatKey || '')) return next()
    let key
    try { key = requestKey(name, exec.arguments) } catch { return next() }
    if (!key) return next()
    if (exec.signal?.aborted) throw abortReason(exec.signal)
    // 普通插话换归属快照，但共享本轮效果。自由时间的每批输入仍独立。
    const owner = turn.awakeEpoch ? turn : (turn._effects ?? turn)
    let entries = turns.get(owner)
    if (!entries) { entries = new Map(); turns.set(owner, entries) }
    // DSH 0.3 的执行记录直接带本轮解析到的 definition，不再有 toolSet；旧形状留作兼容。
    let definition = exec.definition
    if (!definition) {
      try { definition = exec.toolSet?.view?.(exec.agent)?.get?.(name) } catch { return next() }
    }
    const old = entries.get(key)
    if (old && old.definition === definition) {
      if (old.promise) {
        const result = await waitForShared(old.promise, exec.signal)
        if (shareable(name, result)) return replay(result)
      } else if (old.expiresAt > now()) return replay(old.result)
      if (entries.get(key) === old) entries.delete(key)
    } else if (old) entries.delete(key)
    // 只逐出本轮已完成项；并发超出容量则照常执行，不攒无界在途记录。
    for (const [entryKey, row] of entries) {
      if (!row.promise && (row.expiresAt <= now() || entries.size >= maxEntries)) entries.delete(entryKey)
    }
    if (entries.size >= maxEntries) return next()
    const row = { promise: null, result: null, expiresAt: 0, definition }
    row.promise = Promise.resolve().then(next)
    entries.set(key, row)
    try {
      // leader必须等已启动body收束，不以Promise.race遗弃宿主拥有的请求。
      const result = await row.promise
      if (shareable(name, result) && result.isError === false) {
        const status = name === 'web_fetch' ? result.value.statusCode : 200
        const reusable = (status >= 200 && status < 300) || status === 404 || status === 410
        const nonemptySearch = name !== 'web_search' || result.value.sources.length > 0
        const bytes = Buffer.byteLength(JSON.stringify(result.value))
        if (reusable && nonemptySearch && bytes <= maxBytes && !exec.signal?.aborted) {
          row.result = replay(result)
          row.expiresAt = now() + Math.min(ttlMs, status === 404 || status === 410 ? 10_000 : 60_000)
        }
      }
      return result
    } finally {
      row.promise = null
      if (!row.result && entries.get(key) === row) entries.delete(key)
    }
  }
  return { execute }
}
