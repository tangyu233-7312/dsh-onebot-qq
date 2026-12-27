import path from 'node:path'
import { isFullAbsolute, normForCompare } from '../platform/paths.js'

// 0.4 将目录移到默认环境。只匹配主目录，不能按第二个挂载目录认领别的工作区。
export function workspaceDirectory(registry, workspace) {
  try {
    const dir = workspace?.defaultEnvironmentId != null
      ? registry.environments?.mainDirectory?.(workspace.defaultEnvironmentId)
      : workspace?.path
    return typeof dir === 'string' && isFullAbsolute(dir) ? path.normalize(dir) : ''
  } catch {
    // 工作区可能刚被删除。跳过失效环境，继续检查其余条目。
    return ''
  }
}

export async function findWorkspace(registry, directory) {
  if (!registry || !directory) return null
  const dir = path.resolve(directory)
  try {
    const match = await registry.resolveByPath?.(dir)
    if (match?.id) return match
  } catch { /* 旧宿主或路径规范化失败，用注册表中的主目录核对 */ }
  const wanted = normForCompare(dir)
  try {
    for (const workspace of registry.list?.() ?? []) {
      const main = workspaceDirectory(registry, workspace)
      if (workspace?.id && main && normForCompare(path.resolve(main)) === wanted) return workspace
    }
  } catch { /* 注册表不可读时仍允许调用方按目录启动会话 */ }
  return null
}
