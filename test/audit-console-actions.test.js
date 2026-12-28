import { test } from 'node:test'
import assert from 'node:assert/strict'
import { renderClientPage, walkElements, findElement, textOfNode, bootSchema } from './client-fixture.mjs'

test('侧车设置和操作集中在侧车运维，链接解析不再显示重复入口', async t => {
  const schema = await bootSchema(t)
  const keys = [
    'sidecar-control.autoStart', 'sidecar-control.sidecarUrl', 'sidecar-control.sidecarDir',
    'sidecar-control.prepareConfig', 'sidecar-control.nodePath', 'sidecar-control.pythonPath',
    'link-parser.biliCookie', 'link-parser.extras', 'link-parser.extrasDanmaku',
  ]
  for (const key of keys) {
    const controls = schema.controls.filter(c => c.key === key)
    assert.equal(controls.length, 1, key + ' 入口应唯一')
    assert.equal(controls[0].group, '侧车运维', key)
  }
  assert.equal(schema.controls.find(c => c.key === 'link-parser.biliCookie').secret, true)
  assert.equal(schema.controls.find(c => c.key === 'link-parser.enabled').group, '链接解析')

  for (const section of ['服务与启动', '视频登录与附加内容']) {
    const page = renderClientPage({ tab: 'group:侧车运维', schema, click: new RegExp(section) })
    const text = textOfNode(page.tree)
    for (const control of schema.controls.filter(c => c.group === '侧车运维' && c.section === section)) {
      assert.ok(text.includes(control.label), control.key + ' 应可在新入口展开')
    }
  }
  const sidecar = renderClientPage({ tab: 'group:侧车运维', schema })
  const parser = renderClientPage({ tab: 'group:链接解析', schema })
  for (const id of ['sidecar-status', 'sidecar-start', 'sidecar-stop', 'sidecar-restart']) {
    const action = schema.actions.find(a => a.id === id)
    assert.equal(action.group, '侧车运维')
    assert.equal(action.onGroup, true)
    assert.ok(findElement(sidecar.tree, n => n.type === 'button' && textOfNode(n).includes(action.label)), id)
    assert.equal(textOfNode(parser.tree).includes(action.label), false, id + ' 不再分散在链接解析')
  }
  assert.doesNotMatch(textOfNode(parser.tree), /看视频（侧车）|视频登录与附加内容/)
  const status = schema.actions.find(a => a.id === 'sidecar-status')
  await findElement(sidecar.tree, n => n.type === 'button' && textOfNode(n).includes(status.label)).props.onClick()
  assert.ok(sidecar.requests.some(([, endpoint, payload]) => endpoint === 'action' && payload.id === 'sidecar-status'),
    '新入口应仍调用原来的侧车动作接口')
})

test('业务页显示各自的操作；点击重置先显示确认而不直接执行', async t => {
  const schema = await bootSchema(t)
  for (const [group, labels, reset] of [
    ['主动接话', ['重置私聊接话额度'], /重置私聊接话额度/],
    ['空间日记（看自己）', ['立刻让它回顾一次', '重置今日空间额度'], /重置今日空间额度/],
    ['自己找视频看', ['立刻看一个', '重置视频额度'], /重置视频额度/],
  ]) {
    const { tree, renderShell, requests } = renderClientPage({ tab: 'group:' + group, schema, click: reset })
    const buttons = []
    walkElements(tree, el => { if (el.type === 'button') buttons.push(textOfNode(el)) })
    for (const label of labels) assert.ok(buttons.some(s => s.includes(label)), group + ': ' + label)
    const confirm = schema.actions.find(a => reset.test(a.label)).confirm
    assert.ok(confirm?.title)
    await new Promise(resolve => setImmediate(resolve))
    assert.ok(textOfNode(renderShell()).includes(confirm.title), '点击后应进入确认弹窗')
    assert.equal(requests.some(args => args.some(value => value?.confirm === true)), false, '确认前不得发起实际重置')
  }
})
