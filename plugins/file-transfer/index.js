/**
 * file-transfer — 文件收发子插件（id: 'file-transfer', order: 30）
 *
 * ⚠️ **QQ 只收不发文件**：OneBot 的 `upload_private_file` / `upload_group_file` 内核从来没接，
 *    发文件能力已移除 —— **别加回来**。能发出去的只有文本和图片。
 *
 * 两件事：
 *   ① 入站文件（`ev.files`）落盘到 uploadDir，文件名加时间戳前缀防覆盖，`ev.hint` 里告知路径；
 *      字节溯源优先本地路径/fileId → 直链下载，拿不到如实写进 hint。
 *   ② 出站图片工具 `send_image`：**realpath 解析后**做路径白名单校验（软链穿不出去），
 *      防任意本地文件（含配置/凭据）被当图片发出去；之后走 `bot.sendMedia()`。
 *
 * 平台边界：白名单判定只用 `platform/paths.js` 的 `isInsidePath()`（Windows 反斜杠/大小写都正确）；
 * 媒体码只用 `platform/cq-file.js` 的 `cqImage()`；默认目录由内核按 dataDir 解析成绝对路径。
 */

import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { isInsidePath } from '../../platform/paths.js'
import { cqImage } from '../../platform/cq-file.js'
import { createSourceAccess, isWithinRealDirectory } from './sources.js'
import { hasQuotedFileRequest, fileReadIdentity } from './read-consent.js'
import { detailSchema, setupImageDetails } from './image-detail.js'

/** target 只认这两种形态（sendImageTo 的校验口径） */
const TARGET_RE = /^(group|private):(\d{1,12})$/
/** 入站文件下载超时：QQ 文件可能几十 MB，给足时间；失败只记日志，不阻塞聊天 */
const FILE_TIMEOUT_MS = 60000

/**
 * 校验本地图片路径：必须是白名单目录下的真实**文件**，返回 realpath。
 * 发图与图生图都是"把本地文件交给外部"（发 QQ / 发第三方中转），所以白名单必须有，
 * 且必须先 realpath 再比对 —— 否则一个指向系统目录的软链就能把配置/凭据发出去。
 */
function resolveAllowedImage(file, roots) {
  if (!file || !fs.existsSync(file)) throw new Error(`图片文件不存在: ${file}`)
  const real = fs.realpathSync(file)
  if (!roots.some((root) => isInsidePath(root, real))) {
    throw new Error(`图片路径必须在白名单目录下（当前白名单：${roots.join(' / ')}）: ${file}`)
  }
  if (!fs.statSync(real).isFile()) throw new Error(`不是文件: ${file}`)
  return real
}

/** 文件名加时间戳前缀防覆盖；basename + 过滤控制字符，防路径穿越/奇怪名字 */
function destName(name) {
  const base = path.basename(String(name || '').replace(/\\/g, '/')) || 'file'
  const safe = base.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').slice(0, 120) || 'file'
  const ts = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14) // yyyymmddhhmmss
  return `${ts}-${randomUUID().slice(0, 8)}-${safe}`
}

/**
 * 取入站文件流。`ev.files` 给 `{ name, url, path, size, fileId }`：
 *   · url/path 是**这台机器上真实存在**的本地文件 → 直接读；
 *   · url 是 http 直链 → 下载；
 *   · 只有 fileId（或容器路径读不到）时 → 回协议端要 http 直链（getFileUrl）→ 下载；
 *   · 最后才回 getFile 的本地路径（PC 直装、非容器部署时它是有效的）；
 *   · 都拿不到 → 抛错（如实写进 hint，比静默吞掉强：模型能看出文件没到）。
 *
 * 为什么顺序是这样：容器部署下 `get_file` 回的 `/app/...` 在宿主机**根本不存在**，
 * 以前先信它 → existsSync false → 报「文件段没有可取的地址（缺 url）」，
 * 用户看到的就是"文件发了三遍都收不到"。（2026-11-18 踩过）
 */
async function fileSource(bot, f, ctx = {}) {
  // 直到写端已打开才创建读流，避免来源被清理时 error 早于消费者监听。
  async function* localFile(file) { yield* fs.createReadStream(file) }
  async function chunks(res) {
    // 正式宿主使用 fetch 的可读流，兼容只提供 arrayBuffer 的适配器。
    return res.body ?? [Buffer.from(await res.arrayBuffer())]
  }
  const src = String(f?.url || f?.path || '')
  if (src && fs.existsSync(src) && fs.statSync(src).isFile()) return localFile(src)
  let directError
  if (/^https?:\/\//.test(src)) {
    try {
      const res = await fetch(src, { signal: AbortSignal.timeout(FILE_TIMEOUT_MS) })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      return chunks(res)
    } catch (e) { directError = e }
  }
  // ① 容器部署的关键一步：拿 file_id 换 http 直链（宿主机能下，协议端自己回源）
  if (f?.fileId && typeof bot.onebot?.getFileUrl === 'function') {
    const url = await bot.onebot.getFileUrl(f.fileId, ctx)
    if (url) {
      const res = await fetch(url, { signal: AbortSignal.timeout(FILE_TIMEOUT_MS) })
      if (res.ok) return chunks(res)
      throw new Error(`直链下载 HTTP ${res.status}（签名链接可能已过期，重发一次文件即可）`)
    }
  }
  // ② 退回本地缓存路径（PC 直装部署有效；容器部署拿到的是容器内路径，必然读不到）
  if (f?.fileId && typeof bot.onebot?.getFile === 'function') {
    const info = await bot.onebot.getFile(f.fileId)
    const local = info?.file
    if (local && fs.existsSync(local) && fs.statSync(local).isFile()) return localFile(local)
    if (info?.url && /^https?:\/\//.test(info.url)) {
      const res = await fetch(info.url, { signal: AbortSignal.timeout(FILE_TIMEOUT_MS) })
      if (!res.ok) throw new Error(`溯源直链 HTTP ${res.status}`)
      return chunks(res)
    }
  }
  if (directError) throw new Error('原文件直链下载失败，且未取得新的可下载地址')
  if (src) throw new Error('文件不在这台机器上')
  throw new Error(f?.fileId ? `协议端没给可下载地址（file_id 有，直链取不到）` : '文件段没有可取的地址（缺 url 且缺 file_id）')
}

// 不信任附件自报的大小。落盘成功前不登记来源，错误或超限时只撤掉本次独占创建的半份文件。
async function saveUpload(dest, source, limit, active) {
  let handle, total = 0, complete = false
  try {
    handle = await fs.promises.open(dest, 'wx', 0o600)
    for await (const chunk of source) {
      total += chunk.byteLength
      if (limit && total > limit) return null
      if (!active()) throw new Error('文件接收已取消')
      await handle.writeFile(chunk)
    }
    complete = active()
    if (!complete) throw new Error('文件接收已取消')
    return total
  } finally {
    await handle?.close()
    if (!complete && handle) await fs.promises.unlink(dest).catch(() => {})
  }
}

export default {
  id: 'file-transfer',
  title: '文件与图片',
  order: 30,
  configSchema: {
    enabled: {
      type: 'bool', default: true, group: '文件与图片', section: '开关与收件目录',
      label: '文件与图片（收文件 + 发图）',
      hint: '关闭后不接收入站文件，不能放大查看、圈图或用 send_image 发图。普通文字聊天照常。',
    },
    downloadPolicy: {
      type: 'enum', default: 'woken', group: '文件与图片', section: '收文件：何时下、多大、几个',
      label: '旧版下载策略（兼容）',
      options: [{ value: 'woken', label: '引用后下载（群聊还须 @，默认）' }, { value: 'all', label: '兼容旧 all（群引用+@，私聊引用）' }],
      hint: '兼容旧配置保留此项；两种值都只接收同会话的原生引用文件。群聊还须同条消息原生 @ 机器人；私聊无法 @，引用即可。主人不免引用，直接发文件不会下载。',
    },
    maxFileMB: {
      type: 'int', default: 20, unit: 'MB', min: 0, max: 500, group: '文件与图片', section: '收文件：何时下、多大、几个',
      label: '单个文件大小上限',
      hint: '超过就不下载、只在提示里写明「未接收」（0 = 不限）。防大文件吃内存 / 塞满盘。'
        + '注意这不是"QQ 只能发这么大"：协议端和网络本身另有上限，这里只是本机的拦收线。',
    },
    maxFilesPerMsg: {
      type: 'int', default: 5, min: 1, max: 20, group: '文件与图片', section: '收文件：何时下、多大、几个',
      label: '单条消息最多处理几个文件',
      hint: '防一次刷一堆文件；超出的只提示、不下载。',
    },
    uploadDir: {
      type: 'str', default: 'qq_uploads', group: '文件与图片', section: '开关与收件目录',
      label: '入站文件目录（文件就存在这儿）',
      hint: '群聊原生引用并同条原生 @、私聊原生引用后接收的文件，会按「时间戳-随机码-原文件名」存进这个**独立目录**。'
        + '\n· 相对路径按数据目录解析，留空 = <数据目录>/qq_uploads；\n'
        + '· 提示里给模型的完整路径就是这里拼出来的，`read_file` 工具**只认这一个目录**；\n'
        + '· 它与配置 / 人设 / 记忆 / 聊天记录分开放，磁盘紧张可以整个换到大盘目录。',
    },
    keepDays: {
      type: 'int', default: 5, unit: '天', min: 0, max: 365, group: '文件与图片', section: '开关与收件目录',
      label: '入站文件保留天数',
      hint: '默认 **5 天**：每 24 小时检查一次，把超过这个天数的入站文件删掉（0 = 永不清）。'
        + '删的只是上面那个收件目录里的东西，不碰人设、记忆、聊天记录。',
    },
    ...detailSchema,
    imageWhitelist: {
      type: 'group', default: [], group: '文件与图片', section: '发图',
      label: '可发图片目录白名单',
      hint: '允许 send_image / 图生图读取的目录白名单（一项一个目录，相对路径按数据目录解析）。默认由内核注入「数据目录 + 系统临时目录」；'
        + '自己填了就只认填的目录。校验会先 realpath（软链穿不出去），不是真实文件也发不出去。想让它发某个固定文件夹的图，把那个目录加进来即可。'
        + '\n⚠️ 这是**发图**用的白名单，和上面「入站文件目录」是两件事：收进来的文件由 `read_file` 读（只认收件目录），发图才看这里。',
    },
  },

  setup(bot) {
    const log = bot.log
    const sources = createSourceAccess(bot.core?.dataDir)
    const cfgNow = () => bot.cfg || {}
    const enabledNow = () => cfgNow().enabled !== false
    const fallbackUploadDir = () => path.join(String(bot.core?.dataDir || '.'), 'qq_uploads')
    // 内核已在 buildPluginCfg 里把它解析成绝对路径；这里仍兜一层（单测/手工装配时 cfg 可能是相对值）
    const uploadDirNow = () => {
      const raw = String(cfgNow().uploadDir || '').trim()
      if (!raw) return fallbackUploadDir()
      return path.isAbsolute(raw) ? raw : path.resolve(String(bot.core?.dataDir || '.'), raw)
    }
    /** 单文件上限（字节；0 = 不限） */
    const maxFileBytes = () => {
      const mb = Number(cfgNow().maxFileMB)
      return Number.isFinite(mb) && mb > 0 ? Math.round(mb * 1024 * 1024) : 0
    }
    /** 单条消息最多处理几个文件（1~20，默认 5） */
    const maxFilesPerMsg = () => {
      const n = Number(cfgNow().maxFilesPerMsg)
      return Number.isFinite(n) && n >= 1 ? Math.min(20, Math.floor(n)) : 5
    }
    const whitelist = () => {
      const v = cfgNow().imageWhitelist
      const list = Array.isArray(v) ? v : typeof v === 'string' ? v.split(/[,，\n]/) : []
      const roots = list.map((x) => String(x).trim()).filter(Boolean)
      if (roots.length) return roots
      // 内核注入缺失时（单测/手工装配）的兜底：数据目录 + 临时根
      return [String(bot.core?.dataDir || '.'), String(bot.core?.tmp?.root || '')].filter(Boolean)
    }
    // 仅记短期撤回通知的聊天与消息号。正在解码、扫描或等待附件时也能撤销本轮许可。
    const recalls = new Map()
    const forget = (chat, id) => {
      if (id == null) return
      recalls.set((chat || '*') + '/' + id, Date.now() + 30 * 60000)
      while (recalls.size > 512) recalls.delete(recalls.keys().next().value)
    }
    const revoked = (chat, id) => recalls.get(chat + '/' + id) > Date.now() || recalls.get('*/' + id) > Date.now()
    // 空间配图沿用这一份目录白名单，仍须独立检查真实调用来源。
    if (bot.shared) bot.shared.fileTransfer = { imageRoots: whitelist, revoked, forget, enabled: enabledNow }
    const imageDetails = setupImageDetails(bot, { resolve: file => resolveAllowedImage(file, whitelist()), revoked })
    const sharedImage = file => {
      const refs = bot.shared?.imagegen?.isSharedReference
      const inRefs = typeof refs === 'function' ? refs(file) : isWithinRealDirectory(file, path.join(String(bot.core?.dataDir || '.'), 'qq-refs'))
      let stickers = path.join(String(bot.core?.dataDir || '.'), 'qq-stickers')
      try { stickers = bot.shared?.stickerStats?.()?.dir || stickers } catch { /* 库未就绪时仅认默认目录 */ }
      return inRefs || isWithinRealDirectory(file, stickers)
    }

    /**
     * 清理过期入站文件（默认保留 5 天，每 24 小时检查一次）。
     *
     * 为什么要有定时器而不只是启动时清一次：NAS 上的机器人一跑就是十几天不重启，
     * 只挂启动钩子 = 实际永远不清，收件箱会一直涨。（2026-11-18 用户要求）
     *
     * 判定用 mtime：下载完成那一刻就是 mtime，比文件名里的时间戳更可靠。
     * 失败只记日志，绝不影响聊天。
     * @param {boolean} force 忽略 24 小时节流（启动时跑的那次）
     */
    let lastPruneAt = 0
    function pruneOldUploads(force = false) {
      const days = Number(cfgNow().keepDays)
      if (!(days > 0)) return 0
      const intervalMs = 24 * 3600 * 1000
      if (!force && Date.now() - lastPruneAt < intervalMs) return 0
      lastPruneAt = Date.now()
      const dir = uploadDirNow()
      let names = []
      try { names = fs.readdirSync(dir) } catch { return 0 }
      const cutoff = Date.now() - days * intervalMs
      let removed = 0
      for (const name of names) {
        const file = path.join(dir, name)
        try {
          const st = fs.statSync(file)
          if (st.isFile()) {
            if (st.mtimeMs >= cutoff) continue
            fs.unlinkSync(file)
            removed += 1
          } else if (st.isDirectory()) {
            // 收件箱里理论只有文件；真出现子目录（手工放的），整棵树过期了才删
            if (st.mtimeMs >= cutoff) continue
            fs.rmSync(file, { recursive: true, force: true })
            removed += 1
          }
        } catch { /* 单个文件清理失败不影响其它 */ }
      }
      if (removed) log.info(`已清理 ${removed} 个过期入站文件（保留 ${days} 天，目录 ${dir}）`)
      return removed
    }
    try { pruneOldUploads(true) } catch (e) { log.warn(`清理过期入站文件失败: ${e.message}`) }
    // 每 24 小时自检一次；unref() 让它不阻止进程退出（机器人正常运行时进程一直在，无影响）
    const pruneTimer = setInterval(() => {
      try { pruneOldUploads() } catch (e) { log.warn(`定时清理入站文件失败: ${e.message}`) }
    }, 24 * 3600 * 1000)
    if (typeof pruneTimer.unref === 'function') pruneTimer.unref()
    bot.onDispose?.(() => clearInterval(pruneTimer))

    // ── 入站：文件段落盘 ───────────────────────────────────────
    // 只处理内核已经验证同会话的引用附件。直接附件与旧 all 策略均不能绕过。
    async function handleFiles(ev, files) {
      if (!enabledNow()) return
      if (!files.length) return
      const scratch = ev._scratch || (ev._scratch = Object.create(null))
      if (scratch.fileTransferDone) return // 两个阶段都挂着时防重复（热改策略的瞬间）
      scratch.fileTransferDone = true
      const cap = maxFilesPerMsg()
      const picked = files.slice(0, cap)
      if (files.length > picked.length) {
        ev.hint.push(bot.prompt('file.truncated', { total: files.length, picked: picked.length }))
      }
      const limitBytes = maxFileBytes()
      const maxMB = Number(cfgNow().maxFileMB) || 0
      const dir = uploadDirNow()
      const active = () => enabledNow() && !ev.stopped && !revoked(ev.chatKey, ev.messageId) && !revoked(ev.chatKey, ev.replyToId)
      try {
        fs.mkdirSync(dir, { recursive: true })
      } catch (e) {
        log.warn(`建入站文件目录失败 (${dir}): ${e.message}`)
        return
      }
      for (const f of picked) {
        if (!active()) return
        const label = f?.name || '?'
        const declared = Number(f?.size) || 0
        if (limitBytes && declared > limitBytes) {
          ev.hint.push(bot.prompt('file.tooBigDeclared', { name: label, max: maxMB, size: (declared / 1048576).toFixed(1) }))
          log.info(`跳过超大入站文件（声明 ${declared} 字节 > ${limitBytes}）`)
          continue
        }
        try {
          const dest = path.join(dir, destName(label))
          const source = await fileSource(bot, f, {
            groupId: ev.groupId ?? null,
            // 私聊时发送者就是文件所有者；群聊也带上（会话类型判断错时还有一次机会）
            userId: ev._scratch?.replyFileSender ?? ev.sender?.qq ?? null,
            fileHash: f?.fileHash || '',
          })
          const size = await saveUpload(dest, source, limitBytes, active)
          if (size == null) {
            ev.hint.push(bot.prompt('file.tooBigActual', { name: label, max: maxMB }))
            log.info(`文件流超过接收上限（${limitBytes} 字节），已停止接收`)
            continue
          }
          sources.remember(dest, ev.chatKey)
          const extras = scratch.turnExtras || (scratch.turnExtras = {})
          const grants = extras.fileReadGrants || (extras.fileReadGrants = [])
          grants.push({ chatKey: ev.chatKey, messageId: ev.messageId, replyToId: ev.replyToId,
            files: [fileReadIdentity(dest)] })
          // hint 会原样拼进 prompt：让模型知道"用户发了这个文件、在服务器哪儿"，**并且知道怎么读它**。
          // 没有后半句的后果（2026-11-18）：文件明明落盘了，模型只会说"本鱼没有打开文件的工具"。
          const isZip = /\.zip$/i.test(label)
          ev.hint.push(bot.prompt('file.saved', {
            path: dest,
            size: (size / 1024).toFixed(1),
            zipTip: isZip ? bot.prompt('file.zipTip') : '',
          }))
          log.info(`QQ 文件已保存（${size} 字节）`)
        } catch (e) {
          // 落盘失败也如实告知；不抛，别让一个坏文件拖垮整条消息
          const error = /^(?:直链下载 HTTP \d+|溯源直链 HTTP \d+|原文件直链下载失败|文件不在这台机器上|协议端没给可下载地址|文件段没有可取的地址|文件接收已取消)/.exec(e?.message)?.[0] || '直链或文件不可用'
          log.warn(`QQ 文件接收失败：${error}`)
          ev.hint.push(bot.prompt('file.failed', { name: label, error }))
        }
      }
    }

    // 内核 order:50 完成引用反查；群须引用+原生@，私聊只须原生引用。
    bot.on('before-turn', async (ev) => {
      if (!ev.wake || !enabledNow()) return
      if (!hasQuotedFileRequest(ev, bot.selfId ?? bot.onebot?.selfId)) {
        if (ev.files?.length || ev._scratch?.replyFiles?.length) {
          ev.hint.push('文件未读取：已收到文件消息，但本轮未满足读取条件，尚未读取内容。请告诉用户：私聊需原生引用该文件消息后提问；群聊还须在同条提问中原生 @ 机器人。不要说“没收到/没看到文件”，也不要要求重复上传。主人不免引用，旧路径不能代替本轮许可。')
        }
        return
      }
      const quoted = ev._scratch?.replyFiles
      if (!Array.isArray(quoted) || !quoted.length) return
      await handleFiles(ev, quoted)
    }, { order: 55 })

    // ── 出站：发图工具（引擎会加工具前缀，名字沿用旧工具，人设/指令文件不用改） ──
    bot.registerTool('send_image', {
      description: '发本聊天或共享库白名单图片。本轮提问者直发或引用的静图可改用 zoom 只看局部，或 mark 圈图发回，两者互斥。位置均按整图从左上起算。',
      parameters: {
        target: { type: 'string', required: true, description: '会话目标，形如 group:<群号> 或 private:<QQ号>' },
        file: { type: 'string', required: true, description: '图片绝对路径，按提示原样传入' },
        zoom: { type: 'string', description: '只看不发。九宫格 1–9（逐行）或千分比 x,y,宽,高' },
        mark: { type: 'string', description: '需要指位置才填，格式同 zoom，分号隔开至多三处，发整图' },
        text: { type: 'string', description: '随图说明，勿写内部路径' },
      },
      async execute(args, exec) {
        if (!enabledNow()) throw new Error('文件与发图未启用（file-transfer.enabled=false）：先去控制台「文件与图片」页打开开关')
        const target = String(args?.target || '')
        if (!TARGET_RE.test(target)) {
          throw new Error(`target 格式错误: "${target}"，应为 group:<群号> 或 private:<QQ号>`)
        }
        const turn = bot.currentTurn?.()
        if (!turn?.chatKey) throw new Error('拿不到可信当前会话，不能发送图片；请重试。')
        if (args.zoom !== undefined || args.mark !== undefined) return imageDetails(args, turn, exec)
        const masterPrivate = turn.isMaster === true && turn.chatKey === `private:${bot.core?.adminQq}`
        if (!masterPrivate && target !== turn.chatKey) throw new Error('图片只能发送到真实当前会话，不能通过 target 切换目标。')
        const real = resolveAllowedImage(String(args?.file || ''), whitelist())
        if (!sources.allows(real, turn, sharedImage(real))) throw new Error('当前会话没有这张图片的来源权限；请先在本会话发图，或使用共享参考图。')
        const r = await bot.sendMedia(target, cqImage(real), String(args?.text ?? '').trim())
        const messageId = r && typeof r === 'object' ? (r.messageId ?? null) : (r ?? null)
        log.info(`发出图片 ${target} (${real}, id=${messageId ?? '?'})`)
        return { ok: true, target, file: real, messageId }
      },
    })
  },
}
