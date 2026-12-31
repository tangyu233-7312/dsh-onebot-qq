/**
 * shelf.js — 表情库的**唯一**存储实现（索引读写 / 入库 / 挑图 / 清单 / 统计）。
 *
 * 为什么自己写：2026-10-26 之前这里用的是随包携带的第三方 vendor
 * （`vendor/dsh-sticker-shelf.mjs`，MIT，JackZo400/dsh-sticker-library）。主人要求不携带别人的代码
 * → 按我们**实际用到**的部分重写。原 vendor 里这些一并去掉（本机从来没用上）：
 *   · 自动打标（tagPending / 看图的 describe 回调 / BLOCK 安全线）—— 内核没有看图能力，是死开关；
 *   · 删除黑名单（blocked-hashes.txt）—— 2026-10-26 已删；
 *   · adult / lowq / renumber / saveFiles / seenCount / lastSeen / desc / use。
 *
 * ## 数据结构
 *
 * `<dir>/index.json`（**紧凑 JSON，单行**）：
 *
 * ```json
 * {"items":[{"id":107,"hash":"9c8b4e611267ea95","file":"107-阴阳怪气-装凶-凶人.jpg",
 *            "tags":["阴阳怪气","装凶"],"tagged":true,"blocked":false,
 *            "uses":9,"lastUsed":1792941917653,"ts":1791819008196}],"nextId":242}
 * ```
 *
 * - `hash`：图片内容 sha1 的前 16 位 → **去重**就靠它（同一张图再被发进群只算"见过"，不重复存）；
 * - `file`：相对 `<dir>` 的文件名 `<id>-<hash>.<ext>` → 索引靠它定位真实图片（改名必须同步改这里）；
 * - `tags`：情绪/场合关键词（索引**只记标签**，不存画面描述）；
 * - `uses` / `lastUsed`：可写模式下发送确认后更新（只读模式不写盘）；
 * - `blocked`：历史字段，目前不用（保留只为兼容旧索引里的值）。
 *
 * ## 单写者
 *
 * 本模块**不自己排队**：插件的 `AsyncQueue` 是唯一写入口（采集 / 挑图记使用 / 删条目都排在它里面）。
 * 每个写函数都是同步一次性调用，不并发。
 *
 * ## 读
 *
 * 读一律走 `readIndex(dir)`（每次读盘、剥 BOM）。这样主人在外部手动改 `index.json` 后，
 * 只读路径（挑图 / 清单 / 控制台统计）能立刻看到新内容。
 * 注意：写路径用内存缓存（`load()` 只读一次），所以**手动改索引前先停 dsh-web**
 * （否则下一次写入会把内存里的旧副本整份写回去 —— 2026-10-20 标签丢失的根因）。
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { readJsonFile, atomicWriteFileSync } from '../../platform/atomic.js'
import { stickerCandidate, stickerExists } from './rotation.js'

/** 只认这几种图片格式（按内容魔数，不看扩展名）。 */
function extOf(buf) {
  if (!buf || buf.length < 12) return ''
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg'
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'png'
  const head6 = buf.subarray(0, 6).toString('latin1')
  if (head6 === 'GIF87a' || head6 === 'GIF89a') return 'gif'
  if (buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp'
  return ''
}

/** 内容哈希（sha1 前 16 位）—— 去重键。 */
const hashOf = (buf) => crypto.createHash('sha1').update(buf).digest('hex').slice(0, 16)

/**
 * 读索引（唯一实现）：文件不存在 / 解析失败 → 空索引。
 * 每次读盘，不做缓存 —— 供只读路径与外部查看用。
 */
export function readIndex(dir) {
  try {
    const data = readJsonFile(path.join(dir, 'index.json'))
    return data && typeof data === 'object' && Array.isArray(data.items) ? data : { items: [], nextId: 1 }
  } catch {
    return { items: [], nextId: 1 }
  }
}

/**
 * 建一个库（每个插件实例一个）。
 * @param {object} opts
 * @param {string} opts.dir            库目录（index.json 与图片都在这里）
 * @param {number} [opts.maxItems]     库上限（张）；满了跳过新图，不淘汰旧的
 * @param {number} [opts.maxBytes]     单张上限（字节）
 * @param {number} [opts.minBytes]     单张下限（字节，挡掉 icon 那种几十字节的垃圾）
 * @param {(msg:string)=>void} [opts.log]
 */
export function createShelf(opts = {}) {
  const dir = String(opts.dir || '').trim()
  if (!dir) throw new Error('createShelf: 需要 dir')
  const maxBytes = Math.max(1, Number(opts.maxBytes) || 2 * 1024 * 1024)
  const minBytes = Math.max(0, Number(opts.minBytes) || 0)
  const log = typeof opts.log === 'function' ? opts.log : () => {}

  let cache = null // { items, nextId } —— 只给写路径用

  function load() {
    if (cache) return cache
    try {
      fs.mkdirSync(dir, { recursive: true })
    } catch {
      /* 已经在了 / 建不了就让后面报错 */
    }
    const idx = readIndex(dir)
    cache = {
      items: idx.items.filter((i) => i && Number.isFinite(Number(i.id))),
      nextId: Math.max(1, Number(idx.nextId) || 1),
    }
    return cache
  }

  /** 原子写回（紧凑 JSON）。失败只记日志，不抛给聊天。 */
  function save() {
    try {
      atomicWriteFileSync(path.join(dir, 'index.json'), JSON.stringify(cache))
      return true
    } catch (e) {
      log('索引写入失败: ' + e.message)
      return false
    }
  }

  /** 清单直接反映索引和磁盘，不初始化写缓存。 */
  function usableItems(rows = readIndex(dir).items) {
    const items = new Map()
    for (const item of rows) if (!items.has(item?.id) && stickerExists(dir, item)) items.set(item.id, item)
    return [...items.values()]
  }

  /**
   * 入库一批（**已由插件按协议字段筛过**的表情段）。
   * @param {object[]} segs     OneBot 消息段（只用它取 file/url，交给 download）
   * @param {(seg:object)=>Promise<Buffer|null>} download 取字节；返回 null = 按"跳过"计
   * @returns {Promise<{added:number, seen:number, skipped:number}>}
   */
  async function harvest(segs, download) {
    const out = { added: 0, seen: 0, skipped: 0 }
    if (!Array.isArray(segs) || !segs.length || typeof download !== 'function') return out
    load()
    for (const seg of segs) {
      let buf = null
      try {
        buf = await download(seg)
      } catch (e) {
        log('取图失败，跳过一张')
        out.skipped += 1
        continue
      }
      if (!buf || buf.length < minBytes || buf.length > maxBytes) {
        out.skipped += 1
        continue
      }
      const ext = extOf(buf)
      if (!ext) {
        out.skipped += 1
        continue
      }
      const hash = hashOf(buf)
      if (cache.items.some((i) => i.hash === hash)) {
        out.seen += 1 // 同一张，不重复存、也不写盘
        continue
      }
      const maxItems = Math.max(1, Number(opts.maxItems) || 200)
      if (cache.items.length >= maxItems) {
        log(`库已满(${maxItems})，跳过新贴图`)
        break
      }
      const id = cache.nextId
      const file = `${id}-${hash}.${ext}`
      try {
        fs.writeFileSync(path.join(dir, file), buf)
      } catch (e) {
        log(`写图片失败 #${id}: ${e.message}`)
        out.skipped += 1
        continue
      }
      cache.nextId = id + 1
      cache.items.push({
        id,
        hash,
        file,
        tags: [],
        tagged: false,
        blocked: false,
        uses: 0,
        lastUsed: 0,
        ts: Date.now(),
      })
      out.added += 1
    }
    if (out.added) save()
    return out
  }

  /** 只摘掉确定缺失的索引，一次写回。权限异常或文件重新出现都不删图。 */
  function pruneMissing() {
    const { items } = load()
    cache.items = items.filter(item => {
      if (!stickerCandidate(item)) return true
      try { return fs.lstatSync(path.join(dir, item.file), { throwIfNoEntry: false }) !== undefined }
      catch { return true }
    })
    const missing = items.length - cache.items.length
    if (missing) save()
    return missing
  }

  /** 由插件在可写模式下排队记录。 */
  function recordUse(id) {
    load()
    const it = cache.items.find((x) => x.id === Number(id))
    if (!it) return
    it.uses = (Number(it.uses) || 0) + 1
    it.lastUsed = Date.now()
    save()
  }

  /**
   * 清单（给模型看）：从**整个库**随机抽几张，一行一张「#编号 标签/标签」。
   * 不做任何排序（新旧 / 久未发都不要）—— 排序会让某一批图长期排到 30 行之外：
   * 2026-10-28 新收的 54 张「赫萝」形象图，模型在前 30 行里一次都没见过，
   * 于是在 QQ 里断言"库里没有角色标签"。整个文件夹随机抽，哪一批都有机会露脸。
   */
  function catalog(limit = 30, pool = usableItems()) {
    const lim = Math.min(50, Math.max(1, Math.trunc(Number(limit) || 30)))
    for (let i = pool.length - 1; i > 0; i--) { // 洗牌（Fisher–Yates）
      const j = Math.floor(Math.random() * (i + 1))
      ;[pool[i], pool[j]] = [pool[j], pool[i]]
    }
    return pool
      .slice(0, lim)
      .map((i) => {
        const tags = (Array.isArray(i.tags) ? i.tags : []).slice(0, 3).join('/').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').slice(0, 72)
        return '#' + i.id + ' ' + (tags || '未打标')
      })
      .join('\n')
  }

  return { harvest, pruneMissing, recordUse, catalog, usableItems }
}
