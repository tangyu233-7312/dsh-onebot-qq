/**
 * admin/schema.js — 控制面的**描述表**（核心开关 + 各子插件 configSchema 汇总）。
 *
 * 设计（沿用现网 admin-api 最值钱的那部分：描述表驱动）：
 *   · 加一个核心开关 = controls.js 的 CORE_CONTROLS 加一行；
 *   · 加一个子插件开关 = 只改插件自己的 configSchema —— 这里、控制台 UI 都不用动；
 *   · 控制台只能改**白名单里的键**：`readValue/writeValue` 按 key 找到注册项，找不到就抛错。
 *
 * 控制台按功能归页：一个页面可汇总多个子插件；sidecar-control 独立为「侧车运维」。
 * 具体归属以本文件的分组映射与 client.js 导航为准，不能由插件数量推算页面数量。
 *
 * 键与配置路径的映射（v2 配置结构见 kernel/config-store.js）：
 *   · 核心项：`key` 就是 raw 配置里的点路径（`pacing.reply.hourlyMax`、`onebot.wsUrl`…）；
 *   · 子插件项：`key = <pluginId>.<field>`，落到 `raw.pluginConfig[<pluginId>][<field>]`。
 *
 * 单位口径（**两套，别混**）：
 *   · 核心项：raw 存“底层单位”（毫秒 / 0~1 分数），面板显示“人话单位”（分钟 / 秒 / %）；
 *     `scale` = 面板值 × scale = 存储值，换算只在 readValue/writeValue 的边界做一次。
 *   · 子插件项：raw 里**本来就存面板单位**（秒 / % —— 各插件 configSchema 的 default 就是面板值），
 *     所以这里**不做 scale 换算**；`scale` 只是“× scale = 插件内部基准单位”的说明字段，前端不读。
 *
 * 秘密字段（onebot token）读出来给占位符，写回占位符 = 不改。
 */

import fs from 'node:fs'
import path from 'node:path'

import { defaultConfig } from '../kernel/config-store.js'
import { promptTextValue } from '../kernel/prompt-texts.js'
import { enabledIds, parseGroupMap, validId } from '../kernel/group-behavior.js'
import { addressBook } from '../plugins/persona-voice/address.js'
import { CORE_CONTROLS, ACTIONS } from './controls.js'

export { ACTIONS }

const coreDefaults = defaultConfig()

export const SECRET_MASK = '••••••••'

const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v)
const memberLists = new Set(['gate-wake.groupUserAllowlist', 'gate-wake.groupUserBlocklist'])
const idLists = new Set(['gate-wake.ignoreGroups', 'gate-wake.allowedUsers', 'private-friend-gate.allowList',
  'pacing.reply.groups', 'pacing.reply.privateQqs', 'group-welcome.groups'])

/** 点路径读取（`a.b.c` 或数组）。 */
export function getPath(obj, dotted) {
  const parts = Array.isArray(dotted) ? dotted : String(dotted).split('.')
  return parts.reduce((o, k) => (o == null ? undefined : o[k]), obj)
}

/** 点路径写入（中间层不存在就建对象）。 */
export function setPath(obj, dotted, value) {
  const parts = Array.isArray(dotted) ? dotted.slice() : String(dotted).split('.')
  const last = parts.pop()
  const target = parts.reduce((o, k) => (o[k] == null ? (o[k] = {}) : o[k]), obj)
  target[last] = value
  return obj
}

/** 数字保留 3 位小数（面板值显示用；避免 0.1*3 这类浮点尾巴）。 */
const round3 = (n) => Math.round(n * 1000) / 1000
const round6 = (n) => Math.round(n * 1e6) / 1e6

/**
 * 子插件里**由内核权威配置接管**的字段：不在控制台聚合里渲染（插件字段保留作 fallback）。
 * 拆条 / 表情概率的权威存储是顶层 `pacing.reply.style`（内核 reload 时同步进插件 cfg），
 * 两边都给控件会互相覆盖，所以子插件侧只保留配置、不暴露控件。
 */
const HIDDEN_PLUGIN_FIELDS = {
  voice: new Set(['singModel']),
  'persona-voice': new Set(['splitReplyEnabled', 'splitReplyProbability', 'splitReplyMinLen', 'splitReplyDelayMs', 'splitReplyMaxParts']),
  stickers: new Set(['offerPercent']),
}

/** 控制台「运维」页要渲染的动作按钮（过滤隐藏项；confirm 透传给前端二次确认）。 */
function visibleActions() {
  return ACTIONS.filter((a) => !a.hidden).map((a) => ({
    id: a.id,
    group: a.group,
    // ⚠️ onGroup 必须带出去：前端 client.js 用 `a.onGroup && a.group === group`
    // 决定"这个按钮长在配置页底部还是运维页"。漏了这个字段，所有 onGroup 的按钮
    // 都会在配置页底部**看不见**（2026-10-30 实测：加了「重置视频额度与冷却」却找不到）。
    onGroup: a.onGroup === true,
    label: a.label,
    hint: a.hint || '',
    confirm: a.confirm || null,
    // 保留可填字段供支持该动作的客户端使用。内置面板只显示操作说明。
    prompt: a.prompt || null,
    // 附带参数（危险动作预演/确认两段用同一份参数）
    params: a.params || null,
  }))
}

// ============================================================
// 配置路径 → 白名单键（endpoints 的 group / memory 端点共用）
// ============================================================

/** 群管控写哪几段配置（v2 结构）。唤醒词落点 = `pluginConfig['gate-wake'].keywords`（文本行）。 */
export const GROUP_PATHS = {
  ignore: ['pluginConfig', 'gate-wake', 'ignoreGroups'],
  allowlist: ['pluginConfig', 'gate-wake', 'groupUserAllowlist'],
  blocklist: ['pluginConfig', 'gate-wake', 'groupUserBlocklist'],
  keywords: ['pluginConfig', 'gate-wake', 'keywords'],
  spont: ['pacing', 'reply', 'groups'],
  welcome: ['pluginConfig', 'group-welcome', 'groups'],
}

// ============================================================
// 子插件展开
// ============================================================

const defOf = (item) => (item && item.plugin) || item

/**
 * 全部**已发现**的子插件定义（含被配置停用的）。
 * 内核优先给 `kernel.pluginDefs`；退回 `kernel.pluginsAll`；最后退回 `kernel.plugins`（只有已加载的）。
 * @returns {{id:string, def:object, cfg:object|null, loaded:boolean}[]}
 */
export function pluginDefs(kernel = {}) {
  const out = []
  const seen = new Set()
  const add = (item, loaded) => {
    const def = defOf(item)
    const id = String((item && item.id) || (def && def.id) || '')
    if (!id || seen.has(id)) return
    seen.add(id)
    out.push({ id, def: def && typeof def === 'object' ? def : {}, cfg: (item && item.cfg) || null, loaded })
  }
  if (Array.isArray(kernel?.pluginDefs)) for (const p of kernel.pluginDefs) add(p, false)
  if (Array.isArray(kernel?.pluginsAll)) for (const p of kernel.pluginsAll) add(p, false)
  if (Array.isArray(kernel?.plugins)) for (const p of kernel.plugins) add(p, true)
  // 插件定义（kernel.pluginDefs）里没有 cfg；把内核已加载条目的**已解析 cfg**（含默认值/绝对路径）补上，
  // 这样控制台某字段在 raw 没写时能回落到真正的运行时值，而不是 schema 里的相对默认值。
  const loadedCfg = new Map(
    (Array.isArray(kernel?.plugins) ? kernel.plugins : []).map((p) => [String(p?.id || p?.plugin?.id || ''), p?.cfg || null]),
  )
  for (const rec of out) if (!rec.cfg) rec.cfg = loadedCfg.get(rec.id) || null
  const order = (p) => Number(p.def?.order) || 100
  return out.sort((a, b) => order(a) - order(b) || a.id.localeCompare(b.id))
}

/** 核心项 → 注册项（内部形态；`configPath` 为 raw 配置点路径数组）。 */
function coreEntries() {
  return CORE_CONTROLS.map((c) => ({
    kind: 'core',
    key: c.key,
    parentKey: c.parentKey,
    promptId: c.promptId,
    // info 是纯说明块：不映射任何配置路径，读写都被挡（见 readValue/writeValue）
    configPath: c.type === 'info' ? null : String(c.key).split('.'),
    plugin: 'core',
    field: '',
    group: c.group,
    type: c.type,
    label: c.label,
    unit: c.unit || '',
    scale: Number(c.scale) > 0 ? Number(c.scale) : 1,
    min: c.min,
    max: c.max,
    step: c.step,
    options: Array.isArray(c.options) ? c.options : null,
    hint: c.hint || '',
    text: c.text,
    suggestions: Array.isArray(c.suggestions) ? c.suggestions : null,
    default: c.default,
    // helper：与子插件项同口径（没设过值时现算初值，见 pluginEntries）
    helper: typeof c.helper === 'function' ? c.helper : null,
    secret: c.secret === true,
    // 进阶项：控制台折叠显示（如「主动接话」页的「高级」按钮）
    advanced: c.advanced === true,
    // 具名折叠块：同一标签页里再分小组（如「私聊主动接话」），前端按 section 渲染成独立折叠块
    section: c.section || '',
  }))
}

/** 子插件 configSchema → 注册项：key = `<插件id>.<字段>`，落到 `pluginConfig.<id>.<field>`。 */
function pluginEntries(kernel) {
  const out = []
  for (const { id, def, cfg } of pluginDefs(kernel)) {
    const schema = def?.configSchema
    if (!isPlainObject(schema)) continue
    const title = String(def.title || id)
    const hidden = HIDDEN_PLUGIN_FIELDS[id] || null
    for (const [field, fdef] of Object.entries(schema)) {
      if (!isPlainObject(fdef)) continue
      if (hidden && hidden.has(field)) continue // 权威配置在核心项里，见文件头
      // 插件字段可以映射到别的配置路径（例：生图凭据仍存 credentials.gptImage.*，
      // 但面板归属算 imagegen —— 这样「生图」页 = 一个子插件，旧配置零迁移）
      const configPath = fdef.type === 'info'
        ? null
        : (Array.isArray(fdef.configPath) ? fdef.configPath : ['pluginConfig', id, field])
      out.push({
        kind: 'plugin',
        parentKey: fdef.parentKey,
        key: String(fdef.key || `${id}.${field}`),
        configPath,
        plugin: id,
        field,
        title,
        cfg,
        group: fdef.group || title, // 不写 group 的字段按插件标题归组
        // section：同一个 group 里再分小节（前端折叠）。2026-10-30 合并语音页签时
        // 只接了 group、漏了它 —— 结果"语音输出/唱歌/曲库/运维"四个 section 全丢，
        // 24 个配置项平铺在一页，用户根本找不到「音色模型文件名」。
        section: fdef.section || '',
        type: String(fdef.type || 'str'),
        label: fdef.label || field,
        unit: fdef.unit || '',
        unitKey: fdef.unitKey,
        restartRequired: fdef.restartRequired === true,
        migrateConfig: def.migrateConfig,
        scale: Number(fdef.scale) > 0 ? Number(fdef.scale) : 1,
        min: fdef.min,
        max: fdef.max,
        step: fdef.step,
        options: typeof fdef.options === 'function'
          ? safeHelper(fdef.options, kernel) || []
          : (Array.isArray(fdef.options) ? fdef.options : null),
        // hint 可以是函数（与核心项同口径，见 resolveHint）：要提"当前值"的提示词必须现算
        hint: fdef.hint || '',
        text: fdef.text,
        suggestions: Array.isArray(fdef.suggestions) ? fdef.suggestions : null,
        default: fdef.default,
        // helper：字段**没设过值**时，控制台按它现算一个初值显示出来（不落盘）。
        // 解决"提示词类字段改了默认值，老用户还看到旧副本"——插件只放函数，不在配置里存一份默认文案。
        helper: typeof fdef.helper === 'function' ? fdef.helper : null,
        secret: fdef.secret === true,
      })
    }
  }
  return out
}

/** 注册表全量（核心 + 子插件）。 */
export function allControls(kernel) {
  return [...coreEntries(), ...pluginEntries(kernel)]
}

/** 按 key 找注册项；找不到返回 null（写值时调用方负责抛“不在白名单”）。 */
export function findControl(kernel, key) {
  const k = String(key || '')
  return allControls(kernel).find((e) => e.key === k) || null
}

/** raw 配置里该注册项的**存储值**（子插件项缺键时退回内核已加载的插件 cfg，再退回 schema 默认值）。 */
function storedValue(entry, rawConfig = {}, kernel = {}) {
  if (entry.type === 'info') return undefined
  const raw = rawConfig || {}
  // 展示与模型一致的当前文案，兼容旧版默认值，不改写已有配置。
  if (entry.promptId) return promptTextValue(raw, entry.promptId)
  if (entry.kind === 'core') return getPath(raw, entry.configPath)
  // 控制台读磁盘原件。带单位标记的字段与运行时复用同一个迁移钩子。
  const inFile = entry.unitKey && entry.migrateConfig
    ? entry.migrateConfig(raw.pluginConfig?.[entry.plugin])?.[entry.field]
    : getPath(raw, entry.configPath)
  if (inFile !== undefined) return inFile
  // cfg 来的值**只在它是"用户真的设过"的时候**才算数：
  //   · 内核 buildPluginCfg 会把 schema 默认值套进 cfg（withDefaults），所以 cfg 里几乎总有值；
  //   · 默认值里有函数的（提示词类字段的 helper）一律当作"没设过"——不然用户永远看不到
  //     可编辑的默认原文，也就没有"改了就生效"这回事（2026-11-06 踩过：提示词框进来是空的）。
  // runtime（已解析配置，含 raw 文件里的覆盖）优先级高于 cfg。
  const fromRt = kernel?.runtime ? getPath(kernel.runtime, entry.configPath) : undefined
  if (fromRt !== undefined) return fromRt
  const fromCfg = entry.cfg && entry.field ? entry.cfg[entry.field] : undefined
  // 只有 helper 字段的空串算"没设过"（其余字段原样返回，行为与以前一致）
  if (entry.helper && fromCfg === '') return undefined
  return fromCfg
}

/** 存储值 → 面板值（核心项按 scale 除；子插件项原样；秘密字段回显占位符）。 */
export function panelValue(entry, rawConfig, kernel) {
  if (entry.type === 'info') return undefined
  const stored = storedValue(entry, rawConfig, kernel)
  // 没设过值 + 插件给了 helper → 用 helper 现算的初值（只影响显示，不写盘）
  let value = stored === undefined
    ? (typeof entry.helper === 'function' ? safeHelper(entry.helper, kernel) : entry.default)
    : stored
  if (entry.secret && value) return SECRET_MASK
  if (memberLists.has(entry.key) && isPlainObject(value)) return JSON.stringify(value)
  // 列表型（group）：配置里既可能是数组，也可能是 {"编号": true} 这种对象写法（如 pacing.reply.privateQqs），
  // 面板一律显示成数组，否则前端 join 会得到 "[object Object]"
  if (entry.type === 'group' && value && typeof value === 'object' && !Array.isArray(value)) {
    return enabledIds(value)
  }
  if (entry.kind === 'core' && entry.scale !== 1 && typeof value === 'number' && Number.isFinite(value)) {
    return round3(value / entry.scale)
  }
  return value
}

/** 按注册项的类型/范围归一**面板值**（不做 scale 换算 —— 换算在 writeValue 里一次性做）。 */
function coercePanel(entry, raw) {
  const key = entry.key
  if (entry.type === 'info') throw new Error(`${key} 是说明块，不能写值`)
  if (entry.type === 'bool') {
    if (typeof raw !== 'boolean') throw new Error(`${key} 需要布尔值（true/false）`)
    return raw
  }
  if (entry.type === 'int') {
    const n = Number(raw)
    if (!Number.isFinite(n) || !Number.isInteger(n)) throw new Error(`${key} 需要整数`)
    if (entry.min != null && n < entry.min) throw new Error(`${key} 不能小于 ${entry.min}${entry.unit || ''}`)
    if (entry.max != null && n > entry.max) throw new Error(`${key} 不能大于 ${entry.max}${entry.unit || ''}`)
    return n
  }
  if (entry.type === 'float') {
    const n = Number(raw)
    if (!Number.isFinite(n)) throw new Error(`${key} 需要数字`)
    if (entry.min != null && n < entry.min) throw new Error(`${key} 不能小于 ${entry.min}`)
    if (entry.max != null && n > entry.max) throw new Error(`${key} 不能大于 ${entry.max}`)
    return n
  }
  if (entry.type === 'str' || entry.type === 'text') {
    if (key === 'persona-voice.addresses') addressBook(raw)
    if (memberLists.has(key)) {
      if (isPlainObject(raw)) return JSON.stringify(raw)
      if (typeof raw !== 'string') throw new Error('请填写群名单文本或 JSON 对象')
    }
    const s = raw == null ? '' : String(raw)
    if (/[\u0000]/.test(s)) throw new Error(`${key} 不能包含空字符`)
    return s
  }
  if (entry.type === 'enum') {
    const v = raw == null ? '' : String(raw)
    const hit = (entry.options || []).some((o) => String(o && o.value !== undefined ? o.value : o) === v)
    if (!hit) throw new Error(`${key} 不在可选项里：${v}`)
    return v
  }
  if (entry.type === 'group') {
    // 群号列表这类：接受数组或逗号/空白分隔字符串 → 统一成字符串数组（去空、去重）
    const arr = Array.isArray(raw) ? raw : String(raw ?? '').split(/[,，\s]+/)
    const out = new Set()
    for (const x of arr) {
      const s = typeof x === 'string' ? x.trim() : x
      if (s === '') continue
      if (idLists.has(key) && !validId(s) && !(key === 'group-welcome.groups' && s === '*')) {
        throw new Error('群号与 QQ 号须为十进制正整数')
      }
      out.add(String(s))
    }
    return [...out]
  }
  throw new Error(`${key} 的控件类型未知：${entry.type}`)
}

/** 面板值 → 存储值（核心项按 scale 乘，子插件项原样 —— 见文件头单位口径）。 */
function storedOf(entry, panel) {
  if (memberLists.has(entry.key)) {
    let value = panel
    if (panel.trimStart().startsWith('{')) {
      try { value = JSON.parse(panel) } catch { throw new Error('群名单 JSON 格式有误') }
    }
    parseGroupMap(value, { strict: true })
    return value
  }
  if (entry.kind !== 'core' || entry.scale === 1 || typeof panel !== 'number') return panel
  const stored = round6(panel * entry.scale)
  return entry.type === 'int' && entry.scale >= 1 ? Math.round(stored) : stored
}

/**
 * 读一个白名单键的**面板值**（供 schema/status 与测试用）。
 * @param {object} kernel
 * @param {string} key
 * @param {object} [rawConfig]
 */
export function readValue(kernel, key, rawConfig = {}) {
  const entry = findControl(kernel, key)
  if (!entry) throw new Error(`不在控制台白名单里：${key}`)
  if (entry.type === 'info') return undefined // 说明块：Read 不产出
  return panelValue(entry, rawConfig, kernel)
}

/** 仅提供可通过原写入校验的面板单位默认值，连接凭据和路径不做快捷重置。 */
export function resetValue(entry) {
  if (!entry || entry.secret || !['int', 'float', 'enum', 'bool'].includes(entry.type)) return undefined
  const value = entry.kind === 'core' ? panelValue(entry, coreDefaults, {}) : entry.default
  if (value == null || typeof value === 'object') return undefined
  try { return coercePanel(entry, value) } catch { return undefined }
}

/**
 * 写一个白名单键：校验/归一 → 返回该落在 raw 配置的哪个路径、存什么值。
 * **不落盘**（落盘由 admin/store.js 负责，方便先校验后备份）。
 * @returns {{key:string, value:unknown, stored:unknown, configPath:string[], unchanged?:boolean}}
 */
export function writeValue(kernel, key, value, rawConfig = {}) {
  const entry = findControl(kernel, key)
  if (!entry) throw new Error(`不在控制台白名单里：${key}`)
  return writeControl(entry, value, rawConfig)
}

/** 批量校验时复用本次取得的注册项，避免每个字段都重新解析整个插件表。 */
export function writeControl(entry, value, rawConfig) {
  const key = entry.key
  if (entry.type === 'info') throw new Error(`${key} 是说明块，不能写值`)
  if (entry.secret) {
    const s = value == null ? '' : String(value)
    if (s === SECRET_MASK) {
      return { key, value: SECRET_MASK, stored: SECRET_MASK, configPath: entry.configPath, unchanged: true }
    }
    // 秘密字段允许直接写成空串（清空）或新值
  }
  const panel = coercePanel(entry, value)
  const stored = storedOf(entry, panel)
  if (isPlainObject(rawConfig)) {
    setPath(rawConfig, entry.configPath, stored)
    if (entry.unitKey) setPath(rawConfig, ['pluginConfig', entry.plugin, entry.unitKey], entry.unit)
  }
  return { key, value: panel, stored, configPath: entry.configPath }
}

// ============================================================
// 汇总：controls / groups / modules / actions
// ============================================================

/**
 * 原来的「隐藏组」：权限/门禁/文件/发图/头像 五组不再各占一页，而是统一并到「其他」页
 * （配置路径与插件读取逻辑完全不变，只是换了个面板入口 + 补详细悬停解释）。
 */
const OTHER_GROUPS = new Set(['权限', '门禁', '文件', '发图', '头像'])
const OTHER_LABEL = '其他'

/**
 * 分组归并（2026-11-09 控制台精简）：把性质相同的旧分组并进一页，**配置路径与插件读取逻辑完全不变**，
 * 只换面板入口。合并后每页的小节由 `sectionOf()` 给名字，前端按它渲染成折叠块（功能名版）。
 *
 * 原则：一页 = 用户心里的一件事。
 *   · 「人设与语气」= 它怎么说话（消息设置 / 唤醒 / 语气守卫 / 句池 / 人设版本）
 *   · 「空间日记（看自己）」= 它自己记录什么、又怎么看自己（看自己只是空间日记同一类「翻自己的记录」）
 *   · 入群欢迎属于群设置 → 并进「群聊」；OneBot 连接属于运维 → 并进「运维」；记忆高级参数收进「记忆」。
 */
const GROUP_MERGE = {
  消息设置: '人设与语气',
  唤醒: '人设与语气',
  语气守卫: '人设与语气',
  句池: '人设与语气',
  人设版本: '人设与语气',
  入群欢迎: '群聊',
  空间日记: '空间日记（看自己）',
  看自己: '空间日记（看自己）',
  'OneBot 连接': '运维',
  '记忆（高级）': '记忆',
}

/** 归并后各页的首选页签顺序（没列到的按后端首次出现顺序排在后面）。 */
const GROUP_ORDER = ['运维', '侧车运维', '群聊', '人设与语气', '提示词', '主动接话', '工具使用', '闹钟', '文件与图片', '生图', '空间日记（看自己）', '记忆', '其他']

/** 分组（合并后）→ 小节名。同一页里多个旧分组各自成块；没列到的用 group 当小节名。 */
const SECTION_OF = {
  群聊: '群设置',
  入群欢迎: '入群欢迎',
  侧车运维: '服务与启动',
  'OneBot 连接': 'OneBot 连接',
  消息设置: '消息设置',
  唤醒: '唤醒',
  语气守卫: '语气守卫',
  句池: '句池',
  人设版本: '人设版本',
  '空间日记（看自己）': '空间日记',
  看自己: '看自己',
  记忆: '存储与整理',
  主动接话: '主动接话',
  工具使用: '', // 单页直接展示，无需再展开一层同名折叠块。
  文件与图片: '文件与图片',
  生图: '生图',
  表情包: '表情包',
  链接解析: '链接解析',
  自己找视频看: '自己找视频看',
  语音与唱歌: '语音与唱歌',
}

/** 原来的分组名 → 合并后的页名（没在表里的原样返回）。 */
function mergedGroupOf(group) {
  const g = String(group || '')
  if (OTHER_GROUPS.has(g)) return OTHER_LABEL
  return GROUP_MERGE[g] || g
}

/**
 * 某一项在它所属页里的小节名（= 折叠块标题）。
 * 入参是**合并后**的页名与原分组名；两者相同时用 SECTION_OF 给个更像人话的块名。
 */
function sectionOf(mergedPage, originalGroup) {
  const key = String(originalGroup || '')
  return SECTION_OF[key] ?? String(mergedPage || key)
}

/**
 * 文件与图片页：一张"文件到底存哪儿"的实时说明块。
 *
 * 为什么要它（2026-11-18）：`入站文件目录` 原来是相对路径（`qq_uploads`），
 * 面板上只能看到这五个字，用户根本不知道文件真存到磁盘哪个位置；
 * 而 `read_file` 又只认这个目录 —— 两边对不上时极难排查。
 * 这里直接按内核解析后的绝对路径显示，并标出目录在不在、有几个文件、占多少。
 */
function fileStoreInfo() {
  return {
    key: 'info.fileStore', group: '文件与图片', section: '开关与收件目录', type: 'info',
    label: '文件实际存在哪',
    text: (kernel) => {
      // ⚠️ kernel.core 是**函数**（getter），不是对象 —— 取数据目录要用 kernel.dataDir；
      //    插件配置从 kernel.plugins（数组）里按 id 找，那边才是内核解析后的绝对路径。
      const dataDir = String(kernel?.dataDir || '')
      const ft = Array.isArray(kernel?.plugins) ? kernel.plugins.find((p) => p?.id === 'file-transfer') : null
      const raw = String(ft?.cfg?.uploadDir || '').trim()
      const dir = raw
        ? (path.isAbsolute(raw) ? raw : path.resolve(dataDir || '.', raw))
        : (dataDir ? path.join(dataDir, 'qq_uploads') : '(数据目录未就绪)')
      let tail = ''
      try {
        const names = fs.readdirSync(dir)
        let bytes = 0
        for (const n of names) {
          try { bytes += fs.statSync(path.join(dir, n)).size } catch { /* 单项失败忽略 */ }
        }
        tail = `\n现在里面有 ${names.length} 个文件，共 ${(bytes / 1048576).toFixed(1)} MB。`
      } catch {
        tail = '\n（这个目录还不存在 —— 收到第一个文件时会自动创建）'
      }
      return `📁 ${dir}${tail}\n`
        + `模型读文件（read_file）只认这一个目录；改上面的「入站文件目录」会同步改这里。`
    },
  }
}

/**
 * 解析 hint：可以是字符串，也可以是 (kernel, rawConfig) => string 的函数。
 *
 * 为什么要有函数形式（2026-10-30）：hint 里写"默认 2 小时、每小时 1 次、每天 3 次"
 * 这类具体数字，用户改了参数之后这段话就成了**假信息**——
 * 实测有人把冷场改成 45 分钟、每小时 3 次、每天 14 次，hint 还在说 2 小时/1 次/3 次。
 * 所以凡是要提到"当前值"的 hint，一律写成函数现算。
 */
function resolveHint(entry, kernel, rawConfig) {
  try {
    if (typeof entry.hint === 'function') return String(entry.hint(kernel, rawConfig) || '')
    return String(entry.hint || '')
  } catch { return '' }
}

/** helper 兜底：现算出错就当没给（退回 default），不让一个插件把整张控制表搞崩。 */
function safeHelper(fn, kernel) {
  try {
    const v = fn(kernel)
    return v === undefined ? undefined : v
  } catch {
    return undefined
  }
}

/** 控制面板值（含默认值回填；schema 端点直接返回它）。 */
function controlView(entry, rawConfig, kernel) {
  if (entry.type === 'info') {
    // 说明块：只带 text（前端渲染整行说明），没有 value/min/max/options。
    // text 可以是函数 (kernel) => string —— 用来显示**实时状态**（如"今天已开口 3/14 次"）。
    // 2026-10-30 加：配置项只能表达"设定值"，表达不了"现在用了多少"，
    // 而私聊接话的配额连着查了三次，用户需要一眼看到剩余额度。
    const text = typeof entry.text === 'function'
      ? entry.text(kernel, rawConfig)
      : String(entry.text || '')
    return {
      key: entry.key,
      group: entry.group,
      // section 也要带出去 —— 前端按 section 把控件折叠成小节，
      // 漏了它这个说明块会跑到页面最上面，离它相关的配置很远。
      section: entry.section || '',
      type: 'info',
      label: entry.label || '',
      text: String(text || ''),
      hint: resolveHint(entry, kernel, rawConfig),
    }
  }
  const view = {
    key: entry.key,
    group: entry.group,
    type: entry.type,
    label: entry.label,
    unit: entry.unit,
    scale: entry.scale,
    min: entry.min,
    max: entry.max,
    step: entry.step,
    options: entry.options,
    value: panelValue(entry, rawConfig, kernel),
    // helper 现算出来的"默认原文"（多为提示词类字段）：控制台据此提供「恢复默认」。
    // 只在插件声明了 helper 时才带，其它控件不受影响。
    ...(typeof entry.helper === 'function' ? { helperDefault: safeHelper(entry.helper, kernel) } : {}),
    hint: resolveHint(entry, kernel, rawConfig),
    default: entry.default,
  }
  if (entry.kind === 'plugin') {
    view.plugin = entry.plugin
    view.field = entry.field
    // 字段映射到别的配置路径（key 不以 <插件id>. 开头）→ 标 mapped，前端/测试都别按老约定猜
    if (!String(entry.key).startsWith(`${entry.plugin}.`)) view.mapped = true
  }
  if (entry.secret) view.secret = true
  if (entry.parentKey) view.parentKey = entry.parentKey
  if (entry.restartRequired) view.restartRequired = true
  const initial = resetValue(entry)
  if (initial !== undefined && view.value !== initial) view.resetValue = initial
  if (!entry.secret && getPath(rawConfig, entry.configPath) !== undefined && (entry.default !== undefined || view.helperDefault !== undefined)) {
    const original = initial ?? view.helperDefault ?? (entry.kind === 'core' ? panelValue(entry, coreDefaults, {}) : entry.default)
    view.modified = JSON.stringify(view.value) !== JSON.stringify(original)
  }
  // 进阶项：控制台默认折叠在「高级」按钮里（比如主动接话的语境权重）
  if (entry.advanced) view.advanced = true
  // 具名折叠块：前端据此在同一个标签页里额外渲染一个独立折叠区（如「私聊主动接话」）
  if (entry.section) view.section = String(entry.section)
  // str 控件的输入建议（前端渲染 <datalist>）
  if (Array.isArray(entry.suggestions) && entry.suggestions.length) view.suggestions = entry.suggestions
  return view
}

/**
 * 子插件清单（控制台「子插件」页与「总览 → 可选模块」）。
 * `on` = 配置层面的启用态；`loaded` = 内核当前是否真的加载成功。
 */
export function collectModules(kernel, rawConfig = {}) {
  const raw = isPlainObject(rawConfig) ? rawConfig : {}
  const errs = kernel?.pluginErrors instanceof Map ? kernel.pluginErrors : null
  const loadedIds = new Set(
    (Array.isArray(kernel?.plugins) ? kernel.plugins : []).map((p) => String(p?.id || p?.plugin?.id || '')).filter(Boolean),
  )
  const list = []
  const seen = new Set()
  for (const { id, def } of pluginDefs(kernel)) {
    seen.add(id)
    const cfg = raw.pluginConfig && isPlainObject(raw.pluginConfig[id]) ? raw.pluginConfig[id] : {}
    const hardOff = Boolean(raw.plugins && raw.plugins[id] === false)
    const hasEnabled = isPlainObject(def.configSchema) && Boolean(def.configSchema.enabled)
    // 方案首次写入某插件的参数不会写 enabled，仍按它原有的默认开关显示。
    const on = !hardOff && (cfg.enabled ?? def.enabled ?? def.configSchema?.enabled?.default) !== false
    const order = Number(def.order) || 100
    const err = errs?.get?.(id)
    const defError = typeof def.error === 'string' && def.error ? def.error : null
    const loaded = loadedIds.has(id)
    list.push({
      id,
      title: def.title || id,
      label: `${def.title || id}（${id}）`,
      capabilities: def.capabilities,
      order,
      key: hasEnabled ? `${id}.enabled` : null,
      on,
      alwaysOn: !hasEnabled,
      loaded,
      lastError: err ? String(err?.message || err) : defError,
      desc: String(def.description || def.desc || ''),
      hint: `管线顺序 order=${order}｜${loaded ? '已加载' : '未加载'}`
        + (hardOff ? '｜插件级关闭（plugins.<id> = false）' : ''),
    })
  }
  if (errs) {
    for (const [id, e] of errs) {
      if (seen.has(id)) continue
      seen.add(id)
      list.push({
        id, title: id, label: id, order: 100, key: null, on: false, alwaysOn: false,
        loaded: false, lastError: String(e?.message || e), desc: '',
        hint: '插件加载失败（详见内核日志）',
      })
    }
  }
  for (const [id, v] of Object.entries(raw.plugins || {})) {
    if (v !== false || seen.has(id)) continue
    list.push({
      id, title: id, label: id, order: 100, key: null, on: false, alwaysOn: false,
      loaded: false, lastError: null, desc: '', hint: '在配置里被插件级关闭（plugins.<id> = false）',
    })
  }
  return list.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
}

/**
 * 汇总成控制台能直接渲染的 schema（形状对齐现网 /admin/schema 响应）。
 * @param {object} kernel
 * @param {object} [rawConfig] 实例配置 raw（v2；缺省用 kernel.raw）
 * @returns {{controls:object[], groups:{name:string,plugins:string[]}[], modules:object[], actions:object[]}}
 */
export function collectSchema(kernel, rawConfig) {
  const raw = isPlainObject(rawConfig) ? rawConfig : (isPlainObject(kernel?.raw) ? kernel.raw : {})
  // ① 分组归并（2026-11-09）：权限/门禁/文件/发图/头像 →「其他」；消息设置/唤醒/语气守卫/句池/人设版本 →「人设与语气」；
  //    入群欢迎 →「群聊」；看自己 →「空间日记（看自己）」；OneBot 连接 →「运维」；记忆（高级）→「记忆」。
  //    配置路径一个都不变，只是换面板入口与小节名。
  //    ⚠️ section 只在**旧分组名**上现算：已经是自身小节的项（如「主动接话」里的「私聊主动接话」）
  //       必须原样保留 —— 覆盖它们会把 50 多个高级项全平铺出来。
  const entries = allControls(kernel).map((e) => {
    const merged = mergedGroupOf(e.group)
    const mapped = sectionOf(merged, e.group)
    const keepOwn = !GROUP_MERGE[e.group] && !OTHER_GROUPS.has(e.group) && e.section
    return { ...e, group: merged, section: keepOwn ? e.section : (mapped || '') }
  })
  // 「表情包」页顶部一行实时概况（数量/标签数随时变 → 插件现算后给，不塞进静态 schema 文字）。
  // 插件没加载 / 没提供统计时静默跳过，控制台照常可用。
  const stickerStats = (() => {
    const fn = kernel?.shared?.stickerStats
    if (typeof fn !== 'function') return null
    try { return fn() } catch { return null }
  })()
  if (stickerStats?.ok) {
    const at = entries.findIndex((e) => e.group === '表情包')
    if (at >= 0) {
      entries.splice(at, 0, {
        key: 'info.stickers', group: '表情包', type: 'info', kind: 'plugin', plugin: 'stickers',
        text: `当前表情库：${stickerStats.count} 张（其中 ${stickerStats.tagged} 张打过标签，共 ${stickerStats.tags} 个标签）｜上限 ${stickerStats.max} 张`
          + (stickerStats.dead > 0 ? `\n⚠️ 另有 ${stickerStats.dead} 条索引指向已被删除的图片（挑到会跳过；打开「收表情」后会自动清理）` : '')
          + `\n收表情（会写索引）：${stickerStats.collect ? '开 —— 会收新图并写 index.json' : '关 —— 库只读，只能挑现有图发'}`,
      })
    }
  }
  // 「文件与图片」页：紧跟在「入站文件目录」那段后面插一张"文件实际存在哪"的说明块。
  // 位置讲究：要挂在同一个 section 里、且排在目录输入框之后，不然它会跑到页面最上面（controlView 已保留 section）。
  {
    const store = fileStoreInfo()
    const at = entries.findIndex((e) => e.key === 'file-transfer.uploadDir')
    if (at >= 0) entries.splice(at + 1, 0, store)
    else {
      const first = entries.findIndex((e) => e.group === '文件与图片')
      if (first >= 0) entries.splice(first, 0, store)
    }
  }
  const controls = entries.map((e) => controlView(e, raw, kernel))
  const groups = new Map() // group 名 -> Set<来源>（core / 插件 id），保持首次出现顺序
  for (const e of entries) {
    if (!groups.has(e.group)) groups.set(e.group, new Set())
    groups.get(e.group).add(e.kind === 'core' ? 'core' : e.plugin)
  }
  return {
    controls,
    groups: [...groups].map(([name, plugins]) => ({ name, plugins: [...plugins] })),
    // 页签顺序（合并后的页名；前端按它排，「其他」永远最后）
    groupOrder: [...new Set([...GROUP_ORDER, ...[...groups.keys()]])],
    modules: collectModules(kernel, raw),
    actions: visibleActions(),
    personaGroups: [], // 旧客户端保留字段。人设控件已归入「人格与语气」。
  }
}
