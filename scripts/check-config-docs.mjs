#!/usr/bin/env node
/** 校验配置参考中已列出的子插件配置项与各插件 configSchema 的元数据。 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const docsFile = process.argv[2]
  ? path.resolve(process.cwd(), process.argv[2])
  : path.join(ROOT, 'docs', '配置参考.md')
const knownUnits = new Set(['毫秒', '秒', '分钟', '小时', '天', '字', '次', '条', 'MB', 'KB', '%'])
const docTypeAliases = new Map([['path', 'str'], ['array', 'group']])
const errors = []
let checkedRows = 0
let checkedDefaults = 0

function parseLiteral(cell) {
  const code = cell.match(/`([^`]*)`/)
  let value = code ? code[1] : cell.replaceAll('**', '').trim().split(/[\s（(]/, 1)[0]
  value = value.trim()
  if (!value || /^(?:内置|见代码|见下|同上|—|-)/.test(value)) return null
  try {
    return { parsed: true, value: JSON.parse(value) }
  } catch {
    return null
  }
}

function equal(left, right) {
  return JSON.stringify(left) === JSON.stringify(right)
}

function report(file, line, message) {
  errors.push(`${path.relative(ROOT, file)}:${line}: ${message}`)
}

async function loadPluginDefinitions() {
  const pluginRoot = path.join(ROOT, 'plugins')
  const folders = fs.readdirSync(pluginRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
  const definitions = []
  for (const folder of folders) {
    const entryFile = path.join(pluginRoot, folder.name, 'index.js')
    if (!fs.existsSync(entryFile)) continue
    const module = await import(pathToFileURL(entryFile).href)
    if (module.default?.id) definitions.push(module.default)
  }
  return definitions
}

function docType(cell) {
  const match = cell.trim().match(/^([\w-]+)(?:\(([^)]+)\))?/
  )
  if (!match) return null
  return {
    type: docTypeAliases.get(match[1]) || match[1],
    qualifier: match[2] || '',
  }
}

function checkRange(description, control, file, line) {
  const ranges = [...description.matchAll(/(\d+(?:\.\d+)?)\s*(?:-|–|—|~|～|至)\s*(\d+(?:\.\d+)?)/g)]
  const uniqueRanges = [...new Set(ranges.map((match) => `${match[1]}:${match[2]}`))]
  if (uniqueRanges.length !== 1 || (control.min == null && control.max == null)) return
  const [min, max] = uniqueRanges[0].split(':').map(Number)
  if (control.min != null && min !== control.min) report(file, line, `${control.key} 文档范围下限 ${min} 与 schema ${control.min} 不一致`)
  if (control.max != null && max !== control.max) report(file, line, `${control.key} 文档范围上限 ${max} 与 schema ${control.max} 不一致`)
}

try {
  const definitions = await loadPluginDefinitions()
  const controls = new Map()
  for (const definition of definitions) {
    for (const [field, metadata] of Object.entries(definition.configSchema || {})) {
      controls.set(`${definition.id}.${field}`, {
        key: `${definition.id}.${field}`,
        field,
        plugin: definition.id,
        type: metadata.type,
        default: metadata.default,
        min: metadata.min,
        max: metadata.max,
        unit: metadata.unit,
      })
    }
  }
  const documentedPlugins = new Set()
  const lines = fs.readFileSync(docsFile, 'utf8').split(/\r?\n/)
  let currentPlugin = ''

  for (const [index, line] of lines.entries()) {
    const heading = line.match(/^###\s+`([^`]+)`/)
    if (heading) {
      const candidate = heading[1]
      currentPlugin = [...controls.values()].some((control) => control.plugin === candidate)
        ? candidate
        : ''
      continue
    }
    if (!currentPlugin || !line.trim().startsWith('|')) continue
    const cells = line.trim().replace(/^\||\|$/g, '').split('|').map((cell) => cell.trim())
    if (cells.length < 4 || cells[0] === '键' || /^[-: ]+$/.test(cells[0])) continue
    const field = cells[0].match(/^`([^`]+)`$/)?.[1] || ''
    if (!/^[A-Za-z_$][\w$]*$/.test(field)) continue

    const control = controls.get(`${currentPlugin}.${field}`)
    if (!control) {
      report(docsFile, index + 1, `${currentPlugin}.${field} 在插件 configSchema 中不存在`)
      continue
    }
    checkedRows++

    const documentedType = docType(cells[1])
    if (documentedType && documentedType.type !== control.type) {
      report(docsFile, index + 1, `${control.key} 类型写作 ${documentedType.type}，schema 为 ${control.type}`)
    }
    if (documentedType?.qualifier && knownUnits.has(documentedType.qualifier)
      && documentedType.qualifier !== String(control.unit || '')) {
      report(docsFile, index + 1, `${control.key} 单位写作 ${documentedType.qualifier}，schema 为 ${control.unit || '未声明'}`)
    }
    if (control.unit && knownUnits.has(control.unit) && documentedType?.qualifier !== control.unit) {
      report(docsFile, index + 1, `${control.key} 的 schema 单位为 ${control.unit}，文档类型栏未标注该单位`)
    }

    const documentedDefault = parseLiteral(cells[2])
    if (documentedDefault) {
      checkedDefaults++
      if (!equal(documentedDefault.value, control.default)) {
        report(docsFile, index + 1, `${control.key} 默认值文档为 ${JSON.stringify(documentedDefault.value)}，schema 为 ${JSON.stringify(control.default)}`)
      }
    }
    checkRange(cells.slice(3).join('|'), control, docsFile, index + 1)
    documentedPlugins.add(currentPlugin)
  }

  if (!documentedPlugins.size) throw new Error('没有找到可与 configSchema 对照的子插件配置表')
  console.log(`[check-config-docs] 子插件 ${documentedPlugins.size} 个，文档配置项 ${checkedRows} 个，字面默认值 ${checkedDefaults} 个，问题 ${errors.length}`)
  for (const error of errors) console.error(error)
  process.exitCode = errors.length ? 1 : 0
} catch (error) {
  console.error(`[check-config-docs] 检查失败：${error.message}`)
  process.exitCode = 1
}
