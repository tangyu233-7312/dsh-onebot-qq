#!/usr/bin/env node
/**
 * scripts/check-no-secrets.mjs — 打包前隐私/凭据守卫。
 *
 * 扫描范围 = `package.json` 的 `files` 白名单展开（运行文件 + docs + README + examples + locale…）
 *            + test/（--with-tests）；--tracked 检查所有 Git 已跟踪文件的工作区内容。
 * --range A..B 扫描待推送区间每个提交的完整树和提交说明；新文件须先暂存。
 * 规则：
 *   1. 私有绝对路径：`/opt/…`、`/root/…`、`/var/log/…`、`C:\Users\<真名>`；
 *   2. QQ 号：QQ 字段上下文里的 5–12 位数字 + 裸 10/11 位号码；占位值放过。
 *   3. 凭据：`sk-…`、密钥赋值、B 站 Cookie 与侧车 Cookie 文件（占位符放过）。
 *   4. 私有名词（可选）：环境变量 `QQ_BOT_PRIVATE_NAMES=名字1,名字2` 时一并扫描（站点 CI 用，不进仓库）。
 *
 * 退出码：0 = 干净；1 = 命中。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { instanceFileRule, isMemoryExport } from './instance-files.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
/** --with-tests：把 test/ 也纳入扫描（测试会进 git，同样不能带真实号）。 */
const WITH_TESTS = process.argv.includes('--with-tests')
// 发布到 Git 时还要覆盖 scripts/、sidecar/、Python 与非标准扩展名的文件。
const TRACKED = process.argv.includes('--tracked')
const rangeAt = process.argv.indexOf('--range')
const RANGE = rangeAt < 0 ? null : process.argv[rangeAt + 1]
if (rangeAt >= 0 && (!RANGE || RANGE.startsWith('-') || RANGE.includes('...')
  || !/^[^\s]+\.\.[^\s]+$/.test(RANGE) || TRACKED || WITH_TESTS)) {
  console.error('[check-secrets] --range 需要 A..B，且不能与其他扫描模式合用')
  process.exit(1)
}
const TEXT_EXTS = new Set([
  '.js', '.mjs', '.cjs', '.json', '.md', '.yml', '.yaml', '.txt', '.svg',
  '.ps1', '.sh', '.py', '.example', '.html', '.css',
])
const SKIP_DIRS = new Set(['node_modules', '.git', '_reference', 'coverage', 'data', 'dist'])

/** 合成占位 QQ（文档/示例/测试统一用这些值；真实号码一律不放过）。 */
const SAFE_QQ = new Set([
  '10000', '10001', '10002', '20001', '20002', '30001',
  '12345', '123456', '1234567', '12345678', '123456789', '1234567890',
  '99999', '999999', '9999999',
])

/**
 * 测试夹具用的**合成**号码/凭据（2026-10-30）。
 * 给测试目录一个可审计的白名单，而不是在规则里写一堆特例：
 * 只有这几个值算"明显是假的"，其它一律照常报。
 */
const TEST_FIXTURE_LITERALS = new Set([
  '1122334455', '2233445566', // 群记忆积累测试里的两个群
  '888888', '555555', '987654321', '5e5' // @ / 群号 用例
  , '50001', '50002'          // 普通群友
  , '3500000001'              // bot_offline 用例的 user_id（占位）
  , '573100001', '573100002'  // 空间/看自己用例的两个群（占位）
  , '1700000000'              // 秒级时间戳（被当成 10 位号码）
  , '198.51.100.42', '8444'   // RFC 5737 文档专用 IP
  , 'super-secret-api-key', 'SUPER_SECRET_TOKEN_123'
  , 'sk-proj-abcdefgh1234', 'sk-abcdefgh12345678'
])

/** 明显不是 QQ 的常见文档数字常量。 */
const SAFE_NUMBERS = new Set([
  '104857600', '1073741824', '2147483647', '4294967295', '4294967296',
  // 数字输入框的上界（QQ 号/群号 max 之类的 schema 常量，不是真实号码）
  '9999999999', '99999999999', '999999999999',
])

// Three r174 的 sRGB 系数、Mulberry32、半精度浮点表、位掩码和 GLB 的 JSON 块标志。只认分块中的精确数学表达式。
const THREE_MATH = new RegExp([
  String.raw`(?<=\.)${9_478_672_986}(?=\s*\+)`,
  String.raw`(?<=\+)${1_831_565_813}(?=\|0)`,
  String.raw`(?<=\+=)${1_831_565_813}(?=;)`,
  String.raw`(?<=\[31\]=)${1_199_570_944}(?=,)`,
  String.raw`(?<=\[32\]=)${2_147_483_648}(?=;)`,
  String.raw`(?<=\]=)${2_147_483_648}(?=\+\()`,
  String.raw`(?<=\[63\]=)${3_347_054_592}(?=;)`,
  String.raw`(?<=\)&)${1_431_655_765}(?=,)`,
  String.raw`(?<=JSON:)${1_313_821_514}(?=,BIN:5130562})`,
].join('|'), 'g')

/** 占位符判定：文档里写 `YOUR_TOKEN` / `<token>` / `REPLACE_ME` 这类不算泄露。 */
const PLACEHOLDER_RE =
  /^(?:<[^>]*>|YOUR[_A-Z-]*|EXAMPLE|PLACEHOLDER|CHANGE[_-]?ME|REPLACE[_-]?ME|REDACTED|TODO|xxx+|\*+|\.{3}|…)/i

function isPlaceholder(value) {
  const v = String(value ?? '').trim()
  if (!v) return true
  if (PLACEHOLDER_RE.test(v)) return true
  if (new Set(v).size <= 2) return true
  return false
}

/** 从 package.json 的 files 白名单展开待扫描文件（文件不存在则忽略）。 */
function collectFiles() {
  if (TRACKED) {
    const names = execFileSync('git', ['ls-files', '-z', '--cached'], { cwd: ROOT, encoding: 'utf8' })
    return [...new Set(names.split('\0').filter(Boolean))]
      .map((name) => path.join(ROOT, name))
      .filter((abs) => fs.existsSync(abs) && fs.statSync(abs).isFile()).sort()
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
  const entries = Array.isArray(pkg.files) ? pkg.files : []
  const out = new Set()
  const addFile = (abs) => {
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return
    if (!TEXT_EXTS.has(path.extname(abs).toLowerCase()) && path.basename(abs) !== 'LICENSE'
      && !instanceFileRule(path.relative(ROOT, abs))) return
    out.add(abs)
  }
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue
        walk(path.join(dir, entry.name))
      } else if (entry.isFile()) {
        addFile(path.join(dir, entry.name))
      }
    }
  }
  for (const entry of entries) {
    const abs = path.join(ROOT, entry)
    if (!fs.existsSync(abs)) continue
    if (fs.statSync(abs).isDirectory()) walk(abs)
    else addFile(abs)
  }
  // README/LICENSE/CHANGELOG 已在 files 里；这里兜底再扫一次顶层说明文件。
  for (const name of ['README.md', 'CHANGELOG.md', 'LICENSE']) addFile(path.join(ROOT, name))
  // 测试目录不能掩盖发布范围为空的错误。
  if (!out.size) return []
  if (WITH_TESTS) {
    const testDir = path.join(ROOT, 'test')
    if (fs.existsSync(testDir)) walk(testDir)
  }
  return [...out].sort()
}

/** 批量读 Git blob，不检出历史、不执行历史代码；同一对象只扫描一次。 */
function collectHistory(range) {
  const git = (args, options = {}) => execFileSync('git', args, {
    cwd: ROOT, maxBuffer: 256 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'], ...options,
  })
  const commits = git(['rev-list', '--reverse', '--end-of-options', range], { encoding: 'utf8' }).trim().split('\n').filter(Boolean)
  const blobs = new Map()
  const sources = []
  for (const commit of commits) {
    sources.push({ rel: commit.slice(0, 12) + ':提交说明', buf: git(['show', '-s', '--format=%B', commit]) })
    const tree = git(['ls-tree', '-rz', '--full-tree', '-r', commit], { encoding: 'utf8' })
    for (const row of tree.split('\0').filter(Boolean)) {
      const tab = row.indexOf('\t')
      const [, type, oid] = row.slice(0, tab).split(' ')
      const name = row.slice(tab + 1)
      const rel = commit.slice(0, 12) + ':' + name
      // 路径禁令不随内容去重，空 Cookie 文件也必须报错。
      if (type === 'blob' && instanceFileRule(name)) sources.push({ rel, buf: Buffer.alloc(0) })
      else if (type === 'blob' && !blobs.has(oid)) blobs.set(oid, rel)
    }
  }
  const ids = [...blobs.keys()]
  if (ids.length) {
    const batch = git(['cat-file', '--batch'], { input: ids.join('\n') + '\n' })
    let offset = 0
    for (const oid of ids) {
      const end = batch.indexOf(10, offset)
      const header = batch.subarray(offset, end).toString('ascii').split(' ')
      const size = Number(header[2])
      if (header[0] !== oid || header[1] !== 'blob' || !Number.isSafeInteger(size) || size < 0
        || end < offset || end + size + 1 >= batch.length || batch[end + size + 1] !== 10) {
        throw new Error('Git blob 批量读取不完整')
      }
      sources.push({ rel: blobs.get(oid), buf: batch.subarray(end + 1, end + 1 + size) })
      offset = end + size + 2
    }
    if (offset !== batch.length) throw new Error('Git blob 批量读取长度异常')
  }
  return { sources, commits: commits.length }
}

function* iterLines(text) {
  let start = 0
  let lineNo = 1
  while (start <= text.length) {
    const idx = text.indexOf('\n', start)
    const end = idx === -1 ? text.length : idx
    yield { lineNo, line: text.slice(start, end) }
    if (idx === -1) break
    start = idx + 1
    lineNo += 1
  }
}

/** 逐行规则表。 */
const LINE_RULES = [
  {
    name: 'private-path:/opt',
    re: /\/opt\/[A-Za-z0-9._/-]+/g,
    message: '私有绝对路径（生产部署目录），文档/示例请改用 dataDir 或占位路径',
  },
  {
    name: 'private-path:/root',
    re: /\/root\/[A-Za-z0-9._/-]+/g,
    message: '私有绝对路径（站点用户主目录），文档/示例请改用 <dataDir> 或相对路径',
  },
  {
    name: 'private-path:/var/log',
    re: /\/var\/log\/[A-Za-z0-9._/-]+/g,
    message: '私有绝对路径（站点日志目录），请改用配置项或相对路径',
  },
  {
    name: 'private-path:C:\\Users',
    re: /[a-z]:[\\/]+Users[\\/]+(?!(?:你的|YOUR|USER|用户名|TestOwner(?=[\\/]|['"\s]|$)))[\p{L}0-9._-]+/giu,
    message: '疑似真实 Windows 用户目录，请改用 C:\\... 或 %USERPROFILE% 占位',
  },
  {
    name: 'private-path:home',
    re: /\/(?:home|Users)\/(?!(?:YOUR|USER|用户名|testowner)(?:\/|['"\s]|$))[\p{L}0-9._-]+\//giu,
    message: '疑似真实用户主目录，请改用占位路径',
  },
  {
    name: 'credential:sk-',
    re: /(?:^|[^A-Za-z0-9])sk-[A-Za-z0-9][A-Za-z0-9_-]{9,}/g,
    message: '疑似 API Key（sk- 前缀字面量）',
  },
  {
    name: 'qq:context',
    re: /(?:adminQq|admin_qq|at_qq|group_id|user_id|sender_qq|target_qq|qq_?id|QQ号|群号)[^\d\n]{0,20}(\d{5,12})/gi,
    message: '疑似真实 QQ/群号（请换成 10001 等占位值）',
  },
  {
    name: 'qq:bare-10-11',
    re: /(?:^|[^\d])([1-9]\d{9,10})(?![\d])/g,
    message: '疑似 10/11 位真实 QQ 号（请换成占位值）',
  },
  {
    name: 'credential:assignment',
    re: /(?<![\w:-])(?:api[_-]?key|apikey|token|secret|password|passwd|credential)s?\b["']?\s*[:=]\s*["']([^"'\n]{16,})["']/gi,
    message: '疑似凭据字面量（请用空串、环境变量或 YOUR_*_TOKEN 占位）',
  },
  {
    name: 'credential:bili-cookie',
    re: /(?<![\w:-])(?:biliCookies?|SESSDATA|bili_jct)\b["']?\s*[:=]\s*["']([^"'\n]+)["']/gi,
    message: '疑似 B 站登录凭据（公开模板只允许空串或占位符）',
  },
]

const hits = []
function addHit(file, lineNo, rule, message) {
  hits.push({ file, lineNo, rule, message })
}

let files
try {
  if (RANGE) {
    const history = collectHistory(RANGE)
    files = history.sources
    console.error(`[check-secrets] 历史范围 ${history.commits} 个提交，${files.length} 个去重对象/说明`)
    if (!history.commits) process.exit(0)
  } else {
    files = collectFiles().map(abs => ({ rel: path.relative(ROOT, abs).split(path.sep).join('/'), buf: fs.readFileSync(abs) }))
  }
} catch {
  console.error('[check-secrets] 无法读取扫描范围，请检查 Git 引用、文件权限和对象完整性')
  process.exit(1)
}
if (files.length === 0) {
  console.error('[check-secrets] 没找到可扫描文件（检查 package.json files）')
  process.exit(1)
}

const privateNames = String(process.env.QQ_BOT_PRIVATE_NAMES || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)

for (const { rel, buf } of files) {
  const forbidden = instanceFileRule(RANGE ? rel.slice(13) : rel)
  if (forbidden) {
    addHit('[实例数据路径已隐藏]', 1, ...forbidden)
    continue
  }
  if (buf.includes(0)) continue // 二进制（图标等）跳过
  const text = buf.toString('utf8')
  if (isMemoryExport(text)) {
    addHit('[导出文件名已隐藏]', 1, 'private:memory-export', '检测到记忆导出，请从发布范围移除')
    continue
  }

  for (const { lineNo, line } of iterLines(text)) {
    for (const rule of LINE_RULES) {
      rule.re.lastIndex = 0
      let m
      const source = rule.name === 'qq:bare-10-11' && /^(?:[\da-f]{12}:)?client\.loft\.js$/.test(rel)
        ? line.replace(THREE_MATH, '0') : line
      while ((m = rule.re.exec(source)) !== null) {
        const captured = m[1] ?? m[0]
        // 测试夹具里的合成值（只在 --with-tests 时生效之外也放过：
        // 这些值出现在文档/示例里同样不该报警）
        if (TEST_FIXTURE_LITERALS.has(String(captured).trim()) || TEST_FIXTURE_LITERALS.has(String(m[0]).trim())) continue
        if (rule.name.startsWith('qq:')) {
          const num = String(captured).replace(/^\D+/, '')
          if (SAFE_QQ.has(num) || SAFE_NUMBERS.has(num)) continue
          if (TEST_FIXTURE_LITERALS.has(num)) continue
        }
        if (rule.name === 'credential:sk-') {
          // m[0] 可能是 'api_key=sk-xxx' 这种整体，把里面的 sk- 片段抽出来比对白名单
          const skPart = (String(m[0]).match(/sk-[A-Za-z0-9_-]+/) || [''])[0]
          if (skPart && TEST_FIXTURE_LITERALS.has(skPart)) continue
        }
        if (rule.name === 'credential:sk-' && /(?:YOUR|EXAMPLE|REPLACE|PLACEHOLDER|xxx|REDACTED)/i.test(m[0])) continue
        if (['credential:assignment', 'credential:bili-cookie'].includes(rule.name) && isPlaceholder(captured)) continue
        addHit(rel, lineNo, rule.name, rule.message)
        break // 同一行同一规则只报一次
      }
    }
    if (privateNames.length) {
      for (const name of privateNames) {
        if (line.includes(name)) addHit(rel, lineNo, 'private-name', '命中本地配置的私有名词')
      }
    }
  }
}

if (hits.length) {
  console.error(`[check-secrets] FAIL ${hits.length} 处疑似隐私/凭据（扫描 ${files.length} 个文件）：`)
  const byFile = new Map()
  for (const h of hits) {
    if (!byFile.has(h.file)) byFile.set(h.file, [])
    byFile.get(h.file).push(h)
  }
  for (const [file, list] of byFile) {
    console.error(`\n${file}`)
    // 检查日志也可能进入 CI / 工单，不回显命中的凭据或源代码。
    for (const h of list) console.error(`  ${h.lineNo}: [${h.rule}] ${h.rule === 'private-name' ? '命中本地配置的私有名词' : h.message}`)
  }
  process.exit(1)
}

console.error(`[check-secrets] OK 扫描 ${files.length} 个文件，未发现私有路径 / QQ 号 / 凭据字面量`)
