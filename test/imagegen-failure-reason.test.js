import test from 'node:test'
import assert from 'node:assert/strict'

import { classifyTierFailure, summarizeTierFailures } from '../plugins/imagegen/index.js'

/**
 * 2026-11-29：线上生图失败时，用户只听得到句池那句「画失败了…」。
 * 这里锁住两件事：
 *   ① 原始英文/中文报错能被归类成一句中文短语（超时 / 模型不支持 / 内容审核没过…）；
 *   ② 多级失败能拼成「主站（第2级）：超时；备用1（第3级）：账号不支持这个模型」这种句子。
 * 归类只影响给用户看的那句，原始信息仍留在日志和工具错误里（由 remoteGenerateChain 负责）。
 */

test('归类：线上真实出现过的三类失败', () => {
  assert.equal(
    classifyTierFailure('The operation was aborted due to timeout'),
    '超时',
  )
  assert.equal(
    classifyTierFailure('Model "gpt-image-2.6" is not supported by any configured account in this group'),
    '账号不支持这个模型',
  )
  assert.equal(
    classifyTierFailure('内容审核未通过，请修改提示词或参考图后重试（积分已退还）'),
    '内容审核没过',
  )
})

test('归类：鉴权 / 限流 / 服务端 / 参数 / 认不出来', () => {
  assert.equal(classifyTierFailure('HTTP 401 Unauthorized'), '密钥无效')
  assert.equal(classifyTierFailure('429 rate limit exceeded'), '额度或限流')
  assert.equal(classifyTierFailure('HTTP 502 bad gateway'), '对方服务出错')
  assert.equal(classifyTierFailure('HTTP 400 invalid request: size not supported'), '请求被对方拒绝')
  assert.equal(classifyTierFailure('something odd happened'), '失败')
  assert.equal(classifyTierFailure(''), '失败')
})

test('多级失败拼成一句话：带级别标签，用中文原因', () => {
  const fails = [
    { label: '主站（第2级）', reason: 'The operation was aborted due to timeout' },
    { label: '备用1（第3级）', reason: 'Model "gpt-image-2.6" is not supported by any configured account in this group' },
    { label: '备用2（第4级）', reason: '内容审核未通过，请修改提示词或参考图后重试' },
  ]
  assert.equal(
    summarizeTierFailures(fails),
    '主站（第2级）：超时；备用1（第3级）：账号不支持这个模型；备用2（第4级）：内容审核没过',
  )
  assert.equal(summarizeTierFailures([]), '')
  assert.equal(summarizeTierFailures(null), '')
})

test('已经带 kind 的失败不重复归类', () => {
  assert.equal(summarizeTierFailures([{ label: '本机', kind: '超时', reason: 'whatever' }]), '本机：超时')
})
