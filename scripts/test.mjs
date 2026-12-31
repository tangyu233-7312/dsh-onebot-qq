// Explicit discovery works on Node 22+ and every shell; helpers are not tests.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
const root = new URL('../', import.meta.url)
const available = fs.readdirSync(new URL('test/', root)).filter(name => name.endsWith('.test.js')).sort()
const args = process.argv.slice(2)
const selected = args.filter(arg => !arg.startsWith('-') && /\.test\.js$/.test(arg))
const files = selected.length ? [...new Set(selected.map(arg => arg.replace(/^(?:\.\/)?test\//, '').replace(/^test\\/, '')))] : available
const missing = files.filter(file => !available.includes(file))
if (missing.length) {
  console.error(`[test] 没有找到测试文件：${missing.join('、')}`)
  process.exit(1)
}
let runDir
try {
  runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-test-run-'))
  const result = spawnSync(process.execPath, ['--test', ...args.filter(arg => !selected.includes(arg)), ...files.map(name => 'test/' + name)], {
    cwd: root, stdio: 'inherit',
    env: { ...process.env, TEMP: runDir, TMP: runDir, TMPDIR: runDir },
  })
  if (result.error) throw result.error
  process.exitCode = result.status ?? 1
} catch (error) {
  console.error(`[test] 测试运行失败：${error.message}`)
  process.exitCode = 1
} finally {
  if (runDir) {
    if (process.env.QQ_TEST_KEEP_TEMP === '1') {
      console.error(`[test] 已按 QQ_TEST_KEEP_TEMP=1 保留临时现场：${runDir}`)
    } else {
      try {
        fs.rmSync(runDir, { recursive: true, force: true, maxRetries: 3 })
      } catch (error) {
        console.error(`[test] 无法清理本次临时目录 ${runDir}：${error.message}`)
        process.exitCode = 1
      }
    }
  }
}
