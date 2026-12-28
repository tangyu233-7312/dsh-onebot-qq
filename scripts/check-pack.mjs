#!/usr/bin/env node
/**
 * scripts/check-pack.mjs — npm 包内容守卫。
 *
 * 用 `npm pack --dry-run --json --ignore-scripts` 拿到真实打包清单，断言：
 *   · 不含备份（*.bak-*）、旧实现（standalone.js / *_v1.js / _reference / qq-mcp.js / admin-api.js）；
 *   · 不含实例配置/会话/数据（config.json、sessions*.json、data/、ops.local.mjs）；
 *   · 不含 test/、node_modules/、.env、tgz；
 *   · 必含入口/许可/locale/icon/patch/文档关键文件。
 * 同时打印清单摘要（文件数、总大小、各顶层目录分布、>256KiB 的大文件）。
 *
 * 注意：`--ignore-scripts` 是必须的 —— 否则 `prepack` 会再次调用本脚本造成递归。
 * 退出码：0 = 清单合规；1 = 违规或 npm pack 失败。
 */
import path from 'node:path'
import { readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { isMemoryFile } from './instance-files.mjs'
import { isPublicProfile } from '../admin/profile-fields.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const IS_WIN = process.platform === 'win32'

/** 禁止出现的路径（正则，对 package 内相对 posix 路径匹配）。 */
const FORBIDDEN = [
  { re: /(^|\/)config-profiles\.json(?:$|\.)/, why: '个人配置方案只保存在实例中' },
  { re: /(^|\/)\.bak-|\.bak-[^/]*$/, why: '备份文件（*.bak-*）' },
  { re: /\.before-[^/]*$/, why: '修改前备份（*.before-*）' },
  { re: /^sidecar\/cookies[^/]*\.txt$/i, why: '侧车 Cookie 文件属于登录凭据' },
  { re: /(^|\/)run\.json$|\.log$/, why: '运行记录或日志不进包' },
  { re: /^sidecar\/sidecar\.config\.json\.tmp-/, why: '侧车配置写入临时文件' },
  { re: /(^|\/)standalone\.js$/, why: '旧 standalone 入口（v2 不再提供）' },
  { re: /(^|\/)qq-mcp\.js$/, why: '旧 MCP server（工具改为内核原生注册）' },
  { re: /(^|\/)admin-api\.js$/, why: '旧 admin-api（控制面已并入 admin/）' },
  { re: /\.v1\.js$/, why: '旧版本源码副本（_reference）' },
  { re: /(^|\/)_reference(\/|$)/, why: '旧实现只读参考目录' },
  { re: /(^|\/)test(\/|$)/, why: '测试目录不进包' },
  { re: /(^|\/)data(\/|$)/, why: '运行数据目录不进包' },
  { re: /(^|\/)node_modules(\/|$)/, why: 'node_modules 不进包' },
  { re: /(^|\/)ops\.local\.mjs$/, why: '站点私有运维实现（ops.local.mjs）' },
  { re: /(^|\/)\.env(\..*)?$/, why: '环境/凭据文件' },
  { re: /\.tgz$|\.tar\.gz$/, why: '打包产物不应嵌套' },
  { re: /(^|\/)sessions[^/]*\.json$/, why: '会话映射（含 chatKey/sessionId）' },
  // 2026-11-25 起 sidecar 随包发布；进包的是**模板**（token/路径全空），不是站点私有配置。
  // 必须排在下面的 config.json 规则**之前**：命中 allow 就先 break 掉，否则会被误杀。
  { re: /^sidecar\/sidecar\.config\.json$/, why: '', allow: true },
  { re: /(^|\/)config\.json$/, why: '实例配置（含 QQ/token），只允许 examples/config.example.json' },
  { re: /(^|\/)\.github(\/|$)/, why: 'CI 配置不进包' },
]

/** 必含文件。 */
const REQUIRED = [
  'package.json',
  'index.js',
  'contracts.js',
  'bin/dsh-onebot-qq.mjs',
  'kernel/config-store.js',
  'kernel/qq-compaction.js',
  'kernel/dsh-workspace.js',
  'platform/paths.js',
  'admin/schema.js',
  'admin/profile-fields.js',
  'admin/config-profiles.js',
  'ops/provider.js',
  'locale/en.json',
  'locale/zh.json',
  'icon.svg',
  'cordis.patch.yml',
  'README.md',
  'LICENSE',
  'CHANGELOG.md',
  'docs/README.md',
  'docs/使用说明书.md',
  'docs/开发指南.md',
  'docs/安装与卸载.md',
  'docs/配置参考.md',
  'docs/Windows安装.md',
  'docs/排错.md',
  'docs/运维接口.md',
  'examples/config.example.json',
  'examples/config-profiles/author.json',
  'examples/cordis.patch.yml',
  'examples/presets/qq-chat.patch.yml',
  'examples/windows/setup.ps1',
  // 2026-11-25：侧车随包发布（零 npm 依赖的独立 HTTP 服务）
  'sidecar/server.mjs',
  'sidecar/subtitle.mjs',
  'sidecar/sidecar.config.json',
  'sidecar/README.md',
  'sidecar/start.bat',
  'sidecar/stop.bat',
]

const packArgs = ['pack', '--dry-run', '--json', '--ignore-scripts']
const npmCli = process.env.npm_execpath
const viaNode = npmCli && path.basename(npmCli) === 'npm-cli.js'
const command = viaNode ? process.execPath : IS_WIN ? 'npm.cmd pack --dry-run --json --ignore-scripts' : 'npm'
const run = spawnSync(command, viaNode ? [npmCli, ...packArgs] : IS_WIN ? [] : packArgs, {
  cwd: ROOT,
  encoding: 'utf8',
  shell: IS_WIN && !viaNode,
  env: { ...process.env, npm_config_loglevel: 'error' },
})

if (run.error) {
  console.error(`[check-pack] 无法执行 npm pack：${run.error.message}`)
  process.exit(1)
}
if (run.status !== 0) {
  console.error('[check-pack] npm pack --dry-run 失败：')
  console.error(String(run.stderr || '').trim())
  process.exit(1)
}

/** npm 的 JSON 输出可能夹日志行；从第一个 `[` 起解析。 */
function parsePackJson(stdout) {
  const text = String(stdout || '')
  const start = text.indexOf('[')
  if (start === -1) throw new Error('npm pack 输出里没有 JSON')
  return JSON.parse(text.slice(start))
}

let result
try {
  result = parsePackJson(run.stdout)
} catch (e) {
  console.error(`[check-pack] 解析 npm pack JSON 失败：${e.message}`)
  console.error(String(run.stdout || '').slice(0, 2000))
  process.exit(1)
}

const info = Array.isArray(result) ? result[0] : result
const files = Array.isArray(info?.files) ? info.files : []
if (files.length === 0) {
  console.error('[check-pack] npm pack 清单为空')
  process.exit(1)
}

const paths = files.map((f) => String(f.path).split(path.sep).join('/')).sort()

const violations = []
const readDoc = (name) => readFileSync(path.join(ROOT, name), 'utf8')
const template = 'examples/config-profiles/author.json'
try {
  if (!isPublicProfile(JSON.parse(readDoc(template)))) throw new Error()
} catch {
  violations.push({ path: template, why: '作者自用包含未经批准的键、文本或版本' })
}
if (paths.some(p => p.startsWith('examples/config-profiles/') && p !== template)) {
  violations.push({ path: 'examples/config-profiles/', why: '存在未审核文件' })
}
const manifest = JSON.parse(readDoc('package.json'))
const readme = readDoc('README.md')
if (!readme.includes(manifest.engines.dsh)) {
  violations.push({ path: 'README.md', why: '安装说明须列出发布包声明的 DSH 兼容范围' })
}
const readmeVersion = readme.match(/^当前版本\s+\*\*([^*]+)\*\*/m)?.[1]
if (readmeVersion !== info.version) {
  violations.push({ path: 'README.md', why: '当前版本必须与发布包 ' + info.version + ' 一致' })
}
// 首页的使用场景和子插件清单面向不同读者。精简文档时两者都要能从导航到达。
const [intro, capabilities] = readme.split(/^## 能力一览[ \t]*\r?$/m)
const overview = capabilities?.split(/^## /m)[0]
if (!intro.includes('](#能力一览)') || intro.includes('## 快速安装') || !overview || !/^\| \[.+\]\(.+\) \| .+\|/m.test(overview)) {
  violations.push({ path: 'README.md', why: '请在快速安装前保留能力一览表和顶部导航' })
}
const modules = readme.split(/^## 子插件一览\s*$/m)[1]?.split(/^## /m)[0] || ''
const pluginIds = paths.map(p => p.match(/^plugins\/([^/]+)\/index\.js$/)?.[1]).filter(Boolean)
if (!readme.includes('](#子插件一览)') || pluginIds.some(id => !modules.includes('`' + id + '`'))) {
  violations.push({ path: 'README.md', why: '子插件一览须能从首页访问，并列出安装包中的全部子插件' })
}
for (const [doc, content] of [['README.md', readme], ['docs/安装与卸载.md', readDoc('docs/安装与卸载.md')]]) {
  for (const match of content.matchAll(/dsh-onebot-qq-[\w.+-]+\.tgz/g)) {
    if (match[0] !== info.filename) {
      violations.push({ path: doc, why: '安装示例应使用 ' + info.filename })
    }
  }
}
if (paths.some(isMemoryFile)) {
  console.error('[check-pack] 发布包中含有记忆或聊天留档，路径已隐藏')
  process.exit(1)
}
for (const p of paths) {
  for (const rule of FORBIDDEN) {
    if (!rule.re.test(p)) continue
    if (rule.allow) break // 规则带 allow：命中即放行，且不再看后面的规则
    if (p === 'examples/config.example.json') continue // 示例配置是有意为之
    violations.push({ path: p, why: rule.why })
    break
  }
}
for (const required of REQUIRED) {
  if (!paths.includes(required)) violations.push({ path: required, why: '缺少必需文件' })
}

/** 摘要：顶层分布 + 大文件。 */
const buckets = new Map()
let totalBytes = 0
const big = []
for (const f of files) {
  const p = String(f.path).split(path.sep).join('/')
  const size = Number(f.size) || 0
  totalBytes += size
  const top = p.includes('/') ? p.split('/')[0] : '(root)'
  buckets.set(top, (buckets.get(top) || 0) + 1)
  if (size > 256 * 1024) big.push({ path: p, size })
}

console.error('[check-pack] 清单摘要：')
console.error(`  文件数 ${files.length}，解包大小 ${(totalBytes / 1024).toFixed(1)} KiB，tgz ${info.size ?? '?'} bytes`)
const bucketLine = [...buckets.entries()]
  .sort((a, b) => b[1] - a[1])
  .map(([name, count]) => `${name}:${count}`)
  .join('  ')
console.error(`  顶层分布 ${bucketLine}`)
if (big.length) {
  console.error('  大文件：')
  for (const b of big.sort((a, b) => b.size - a.size)) console.error(`    ${(b.size / 1024).toFixed(0)} KiB  ${b.path}`)
}

if (violations.length) {
  console.error(`\n[check-pack] FAIL ${violations.length} 处清单违规：`)
  for (const v of violations) console.error(`  ${v.path}  —  ${v.why}`)
  process.exit(1)
}

console.error('[check-pack] OK 打包清单合规（无备份/旧实现/配置/数据/测试）')
