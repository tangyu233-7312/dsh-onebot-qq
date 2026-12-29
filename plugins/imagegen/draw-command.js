import fs from 'node:fs'
import path from 'node:path'
import { detectImageMediaType, extractText } from '../../kernel/format.js'
import { loadQuotedMessage } from '../../kernel/quoted-message.js'
import { fetchWithTimeout, saveBuf } from './local-runtime.js'

export function registerDrawCommand({ bot, cfg, log, runGenerate, credsNow, failReplyText, busyText }) {
  const lastGen = new Map()
  // ── /draw 命令（2026-12-01）────────────────────────────────────────────
  // 为什么不走模型：聊天模型会先"审查 + 改写"，用户要的是把话原样交给生图接口。
  // 四条硬规则（改之前先读）：
  //   ① 群聊必须 @ 本机（drawRequireAt）—— 否则任何人发 /draw 都能静默烧额度；
  //      没 @ 的 /draw **静默吞掉**：不回复、不进模型、不画图（用户 2026-12-01 明确要求）。
  //   ② 一律跳过提示词优化（skipOptimize）—— 那一步正是用户要绕开的东西。
  //   ③ 失败只在执行器里代答一次；命令层不再补话。
  //   ④ 群聊人数多 → 冷却/权限都放控制台（drawPermission / drawMasterNoCooldown）。
  const genTtlMs = () => Math.max(1, Number(cfg.drawRefTtlMin) || 60) * 60 * 1000
  const REF_MAX_BYTES = 10 * 1024 * 1024

  /** 记下自己刚发的那张（chatKey → 最近 3 张），供"引用它再改"免下载 */
  function rememberGen(chatKey, file, messageId) {
    if (!/^(group|private):\d{1,12}$/.test(String(chatKey || '')) || !file) return
    const now = Date.now()
    const list = (lastGen.get(chatKey) || []).filter((r) => now - r.at < genTtlMs())
    if (messageId != null && String(messageId)) {
      list.push({ file: String(file), messageId: String(messageId), at: now })
    }
    lastGen.set(chatKey, list.slice(-3))
  }

  /** 引用的这条是不是本机器人刚发的那张？返回本地文件路径或 '' */
  function findGen(chatKey, messageId) {
    const id = String(messageId || '')
    if (!id) return ''
    const hit = (lastGen.get(chatKey) || []).find((r) => r.messageId === id && Date.now() - r.at < genTtlMs())
    try {
      return hit && fs.statSync(hit.file).isFile() ? hit.file : ''
    } catch {
      return ''
    }
  }

  /** 把一条 OneBot 图片段读成字节：本地路径优先，其次 URL 下载（10MB 上限、必须是真的图片） */
  async function downloadRefBytes(im = {}) {
    for (const p of [im.path, im.file]) {
      const s = String(p || '').trim()
      if (!s || !path.isAbsolute(s)) continue
      try {
        if (fs.statSync(s).isFile()) return fs.readFileSync(s)
      } catch { /* 不是本地文件就继续 */ }
    }
    const url = String(im.url || '').trim()
    if (!/^https?:\/\//i.test(url)) throw new Error('这张图没有可下载的地址（可能已过期）')
    const res = await fetchWithTimeout(url, {}, 15000, '参考图下载')
    if (!res.ok) throw new Error(`参考图下载失败：HTTP ${res.status}`)
    const buf = Buffer.from(await res.arrayBuffer())
    if (!buf.length) throw new Error('参考图下载失败：内容为空')
    if (buf.length > REF_MAX_BYTES) throw new Error('参考图超过 10MB，换一张小点的')
    if (!detectImageMediaType(buf)) throw new Error('参考图下载回来不是有效图片')
    return buf
  }

  /**
   * /draw 的参考图：本消息附图 > 引用机器人自己发的那张 > 引用里的图。
   * 返回 [] = 文生图；抛错 = 用户明确引用了图但拿不到（**不降级成文生图**，否则画错人还花钱）。
   */
  async function resolveDrawRefs(ev) {
    if (cfg.drawImageRefs === false) return []
    const attached = (Array.isArray(ev.images) ? ev.images : []).filter((im) => im && !im.isSticker)
    if (attached.length) {
      const bytes = await downloadRefBytes(attached[0])
      return [saveBuf(bytes, bot.core?.tmp)]
    }
    const quoteId = String(ev.replyToId || '')
    if (!quoteId) return []
    const own = findGen(ev.chatKey, quoteId)
    if (own) {
      log.info(`[生图] /draw 用机器人上一张图当参考: ${own}`)
      return [own]
    }
    const msg = await loadQuotedMessage(ev, bot.onebot).catch(() => null)
    if (!msg) throw new Error('取不到被引用的图（可能太旧或已过期）')
    const got = extractText(msg.message ?? msg.raw_message ?? '', bot.onebot?.selfId)
    const imgs = (got.images || []).filter((im) => !im.isSticker)
    if (!imgs.length) throw new Error('引用的消息里没有可用的图')
    const bytes = await downloadRefBytes(imgs[0])
    return [saveBuf(bytes, bot.core?.tmp)]
  }

  /**
   * /draw 的正则：允许 [图片]/[表情] 标记出现在命令前后（附图时 OneBot 段序可能把图放前面或后面），
   * 但 `/drawxxx` 这种连写不算命令（交给模型）。
   */
  const DRAW_RE = /^(?:\[图片\]|\[表情[^\]]*\]|\s)*\/draw(?=\s|$|\[)([\s\S]*)$/i

  /**
   * /draw 的实际处理，两条入口共用：
   *   · 内核命令分发（正文以 `/draw` 开头）
   *   · 本插件 intercept 钩子（正文以 `[图片]` 等标记开头，内核不认）
   */
  async function handleDraw(ev, rawPrompt = '') {
      // 群聊没 @ = 静默吞掉：不回复、不进模型、不画图（别把消息留给模型当聊天或当画图请求）
      if (ev.isGroup && cfg.drawRequireAt !== false && !ev.mentionedSelf) {
        ev.stopped = true
        ev.stopReason = 'imagegen:draw-requires-mention'
        log.info(`[生图] /draw 未 @ 本机，静默忽略 (${ev.chatKey})`)
        return
      }
      // 先生效：后面无论成败都不许漏进模型
      ev.stopped = true
      ev.stopReason = 'imagegen:draw'

      if (cfg.drawCommand === false) {
        log.info(`[生图] /draw 已关闭（drawCommand=false），丢弃 (${ev.chatKey})`)
        return
      }
      if (cfg.enabled === false) {
        await bot.deliver(ev.chatKey, '生图功能当前未启用')
        return
      }
      if (String(cfg.drawPermission || 'any') === 'master' && ev.sender?.isMaster !== true) {
        await bot.deliver(ev.chatKey, '🙅 这个命令只有主人能用')
        return
      }
      if (bot.allowedInGroup?.(ev.chatKey, 'image') === false) {
        await bot.deliver(ev.chatKey, '本群已关闭生图')
        return
      }

      let prompt = String(rawPrompt || '')
        .replace(/\[图片\]/g, '')
        .replace(/\[表情[^\]]*\]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
      const maxChars = Math.max(20, Number(cfg.drawMaxPromptChars) || 1200)
      if (prompt.length > maxChars) {
        log.warn(`[生图] /draw 提示词过长(${prompt.length}字)，截到 ${maxChars}`)
        prompt = prompt.slice(0, maxChars)
      }

      // 先判"有没有话"：只有图没字时不该先下载一遍参考图再告诉他要写字
      const hasRef = cfg.drawImageRefs !== false && (
        (Array.isArray(ev.images) && ev.images.some((im) => im && !im.isSticker)) || Boolean(ev.replyToId)
      )
      if (!prompt) {
        await bot.deliver(ev.chatKey, hasRef
          ? '要在 /draw 后面写上想改成什么样'
          : '用法：/draw 提示词（可附图，或引用一张图做图生图）')
        return
      }

      let refs = []
      try {
        refs = await resolveDrawRefs(ev)
      } catch (e) {
        await bot.deliver(ev.chatKey, `⚠️ ${String(e?.message || e).slice(0, 80)}`)
        return
      }

      const suffix = String(cfg.drawPromptSuffix || '').trim()
      const finalPrompt = suffix ? `${prompt} ${suffix}` : prompt
      const size = refs.length ? undefined : (String(cfg.drawSize || '').trim() || undefined)
      const masterBypass = cfg.drawMasterNoCooldown !== false && ev.sender?.isMaster === true
      log.info(`[生图] /draw ${refs.length ? '图生图' : '文生图'} (${ev.chatKey}${masterBypass ? ', 主人免冷却' : ''}) prompt=${finalPrompt.slice(0, 60)}`)
      try {
        const r = await runGenerate(
          { prompt: finalPrompt, target: ev.chatKey, image: refs.length ? refs : undefined, size },
          { fromCommand: true, masterBypass, skipOptimize: true,
            sourceTurn: { chatKey: ev.chatKey, senderQq: ev.sender?.qq, subType: ev.subType, isMaster: ev.sender?.isMaster === true, imagePaths: refs } },
        )
        if (r?.blocked) await bot.deliver(ev.chatKey, r.suggestedText || busyText)
      } catch (e) {
        // 执行器已在失败时代答；能走到这里的是"还没开画就错了"（参数/凭据/参考图）
        log.warn(`/draw 失败 (${ev.chatKey}): ${e.message}`)
        await bot.deliver(ev.chatKey, failReplyText('⚠️ 生图暂时不可用', e?.message || '未知错误', [credsNow().apiKey]))
      }
  }

  bot.registerCommand('draw', {
    permission: 'any',
    visible: ev => cfg.enabled !== false && cfg.drawCommand !== false
      && (cfg.drawPermission !== 'master' || ev.sender?.isMaster)
      && bot.allowedInGroup?.(ev.chatKey, 'image') !== false,
    description: '直接生成图片（不经过聊天模型）；群聊需 @ 本机，可附图或引用一张图做图生图',
    async handler(ev) {
      const m = String(ev.text || '').trim().match(DRAW_RE)
      await handleDraw(ev, m?.[1] || '')
    },
  })

  // 附图时正文会是「[图片]/draw …」——内核按 `startsWith('/')` 分发，这类消息到不了命令表。
  // order 6：紧跟内核命令分发(5)、在 gate-wake(10) 之前；已被命令分发 stop 的事件直接跳过。
  bot.on('intercept', async (ev) => {
    if (ev.stopped) return
    const t = String(ev.text || '').trim()
    if (!t.includes('/draw')) return
    const m = t.match(DRAW_RE)
    if (!m) return
    await handleDraw(ev, m[1] || '')
  }, { order: 6 })
  return rememberGen
}
