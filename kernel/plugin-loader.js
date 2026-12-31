import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { withDefaults } from '../contracts.js'
import { resolveRuntimePaths } from './config-store.js'

const PLUGINS_DIR = fileURLToPath(new URL('../plugins', import.meta.url))

// 在所有 setup 完成后核验可选能力，避免把后加载的提供者误判为缺失。
export function capabilityStatus(plugin, shared) {
  const missing = Object.entries(plugin.optional || {}).filter(([key]) => shared[key] == null)
  return { provides: (plugin.provides || []).filter(key => shared[key] != null),
    fallback: missing.map(([, reason]) => reason) }
}

/**
 * 目录自动发现：`readdir(plugins/)` → `import(plugins/<id>/index.js)` → 校验 id/契约 → 按 order 排序。
 * 单个插件 import 失败只记日志（不影响其他插件）；`plugins[id]===false` 的不加载但保留定义。
 * @returns {Promise<Array<{id:string, plugin:object, cfg:object, disabled:boolean}>>}
 */
export async function discoverPlugins({ runtime, dataDir, log }) {
  let ids = []
  try {
    ids = fs.readdirSync(PLUGINS_DIR, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .filter((id) => fs.existsSync(path.join(PLUGINS_DIR, id, 'index.js')))
      .sort()
  } catch (e) {
    log.error(`子插件目录读取失败: ${e.message}`)
    return []
  }
  const found = []
  for (const id of ids) {
    const file = path.join(PLUGINS_DIR, id, 'index.js')
    try {
      const mod = await import(pathToFileURL(file).href)
      const plugin = mod.default
      if (!plugin || typeof plugin !== 'object') throw new Error('没有默认导出的插件对象')
      if (String(plugin.id) !== id) throw new Error(`插件 id=${plugin.id} 与目录名 ${id} 不一致`)
      if (typeof plugin.setup !== 'function') throw new Error('缺少 setup(bot)')
      const cfg = buildPluginCfg(plugin, runtime, dataDir, log)
      found.push({ id, plugin, cfg, disabled: runtime.plugins?.[id] === false, lastError: null })
    } catch (e) {
      log.error(`插件 ${id} 导入失败（跳过，内核继续运行）: ${e.stack || e.message}`)
    }
  }
  found.sort((a, b) => (Number(a.plugin.order) || 100) - (Number(b.plugin.order) || 100) || a.id.localeCompare(b.id))
  return found
}

/**
 * 单个插件的生效配置：schema 默认值 → 实例配置覆盖 → 相对 dataDir 的路径解析成绝对路径。
 * 内核负责的跨插件约定也在这里落地（gate-wake.adminQq、file-transfer 白名单默认值、
 * pacing.reply.style → 拆条/表情概率同步）。
 */
export function buildPluginCfg(plugin, runtime, dataDir, log) {
  const id = String(plugin.id)
  // 老配置键迁移（2026-11-25）：插件可以导出 migrateConfig(raw) => raw，
  // 在套 schema 默认值**之前**把改过名的键折过来。不接这一步，
  // 老实例里被改名的键会静默退回默认值（用户看到的是「我设的值自己变了」）。
  // 只在内存里迁，不回写 config.json —— 用户下次在控制台保存时才落成新键。
  let stored = runtime.pluginConfig?.[id]
  if (typeof plugin.migrateConfig === 'function') {
    try {
      const next = plugin.migrateConfig(stored)
      if (next !== undefined) stored = next
    } catch (e) {
      log.warn(`[${id}] 老配置迁移失败，按原配置继续：${e?.message || e}`)
    }
  }
  const merged = withDefaults(plugin.configSchema, stored)
  const cfg = resolveRuntimePaths(merged, dataDir)
  // gate-wake 的 adminQq：实例配置里只有一个权威值（runtime.adminQq）
  if (id === 'gate-wake' && !(Number(cfg.adminQq) > 0)) cfg.adminQq = Number(runtime.adminQq) || 0
  // file-transfer 图片白名单：缺省 = [dataDir, 系统临时目录]（内核注入，插件里不写死任何机器路径）
  if (id === 'file-transfer' && !(Array.isArray(cfg.imageWhitelist) && cfg.imageWhitelist.length)) {
    cfg.imageWhitelist = [dataDir, os.tmpdir()]
  }
  // file-transfer 的入站文件目录与 file-read 的**唯一可读目录**必须是同一个绝对路径：
  // 在核心里解析一次、两边各自读配置字符串，免得一边相对一边绝对导致白名单对不上。
  if (id === 'file-transfer') {
    const raw = String(cfg.uploadDir || '').trim()
    cfg.uploadDir = raw ? path.resolve(dataDir, raw) : path.join(dataDir, 'qq_uploads')
  }
  if (id === 'file-read') {
    // 单一真相源：读 file-transfer 的入站目录。file-read 自己不再接受任意目录配置。
    const ft = runtime.pluginConfig?.['file-transfer'] || {}
    const raw = String(ft.uploadDir || '').trim()
    cfg.uploadDir = raw ? path.resolve(dataDir, raw) : path.join(dataDir, 'qq_uploads')
  }
  // 回复节奏的「风格」以顶层 pacing.reply.style 为权威（控制台「主动接话」页）；插件字段作 fallback。
  const style = runtime.pacing?.reply?.style
  if (style && typeof style === 'object') {
    if (id === 'persona-voice') {
      if (typeof style.splitEnabled === 'boolean') cfg.splitReplyEnabled = style.splitEnabled
      if (Number(style.splitProbability) >= 0) cfg.splitReplyProbability = Math.round(Number(style.splitProbability) * 100)
      if (Number(style.splitMinLen) > 0) cfg.splitReplyMinLen = Number(style.splitMinLen)
      if (Number(style.splitDelayMs) >= 0) cfg.splitReplyDelayMs = Math.round(Number(style.splitDelayMs) / 1000)
      if (Number(style.splitMaxParts) >= 2) cfg.splitReplyMaxParts = Math.min(4, Math.round(Number(style.splitMaxParts)))
    } else if (id === 'stickers') {
      if (Number(style.stickerProbability) >= 0) cfg.offerPercent = Math.round(Number(style.stickerProbability) * 100)
      // 权威开关在顶层 pacing.reply.style.stickerEnabled：关掉 = 不再提醒模型发表情
      if (style.stickerEnabled === false) cfg.offerPercent = cfg.privateOfferPercent = 0
    }
  }
  return cfg
}

/** 原地更新配置对象（保持对象身份：插件 setup 时捕获的 `bot.cfg` 引用继续有效 → 热改立即生效）。 */
export function replaceInPlace(target, next) {
  for (const k of Object.keys(target)) {
    if (!(k in next)) delete target[k]
  }
  Object.assign(target, next)
  return target
}
