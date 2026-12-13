import fs from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { personaSources } from '../platform/persona-ref.js'
import { isInsidePath } from '../platform/paths.js'

export async function previewPersona({ dir, current }, name) {
  const root = await fs.realpath(dir)
  const files = personaSources(dir, name)
  async function read(file) {
    if (!file) return ''
    const real = await fs.realpath(file)
    if (!isInsidePath(root, real)) throw new Error('预览只支持人设库内的文件')
    if ((await fs.stat(real)).size > 1024 * 1024) throw new Error('人设文件过大，无法预览')
    return fs.readFile(real, 'utf8')
  }
  const [body, lines, wake, base] = await Promise.all([files.md, files.lines, files.wake, files.baseLines].map(read))
  const revision = createHash('sha256').update(JSON.stringify([current, name, files, body, lines, wake, base])).digest('hex')
  const entries = text => text.split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith('#'))
  const missing = ['lines', 'wake', 'baseLines'].filter(key => !files[key])
  return { name, current, revision, body, lines, wake: entries(wake), lineCount: entries(lines).length,
    baseCount: entries(base).length, missing }
}
