import { test } from 'node:test'
import assert from 'node:assert/strict'
import { makeShellReact, loadClient, renderClientPage, findElement, textOfNode, countInputs, bootSchema } from './client-fixture.mjs'
import { defaultRules } from '../kernel/compaction-rules.js'

test('群聊筛选能定位末尾的群，保留名单输入，非法号码不能提交', async t => {
  const groupList = Array.from({ length: 20 }, (_, i) => ({ id: String(20001 + i), name: '测试群' + i }))
  const view = renderClientPage({ tab: 'group:群聊', schema: await bootSchema(t), status: { groupList } })
  const control = label => findElement(view.tree, e => e.props?.['aria-label'] === label)
  const change = (label, value) => { control(label).props.onChange({ target: { value } }); view.rerender() }
  const field = '群 20020 白名单 QQ 号'
  assert.equal(control(field), null)
  change('筛选群聊', '测试群19')
  change(field, '1e3')
  assert.ok(control('群 20020 加入白名单').props.disabled)
  change(field, '30001')
  change('筛选群聊', '20001')
  assert.equal(control(field), null)
  change('筛选群聊', '20020')
  assert.equal(control(field).props.value, '30001')
  assert.equal(control('群 20020 加入白名单').props.disabled, false)
  assert.deepEqual(view.requests, [])
})

test('配置方案只提交所选分组与名称，内置方案只读，差异按面板单位显示，一键切换带页面版本', async () => {
  const data = { revision: 'revision-a', total: 3, groups: [['主动接话', 2], ['记忆', 1]], canUndo: true,
    items: [{ id: 'author', name: '作者自用', builtin: true, count: 2, changed: 1 },
      { id: 'mine', name: '日常', count: 3, changed: 0 }] }
  const changes = [{ key: 'pacing.reply.minGapMs', group: '主动接话', label: '最小间隔', unit: '分钟', from: 5, to: 15 }]
  const view = renderClientPage({ tab: 'profiles', schema: { controls: [], groups: [] }, page: [data, null, { id: 'author', changes }] })
  const control = label => findElement(view.tree, e => e.props?.['aria-label'] === label)
  const button = text => findElement(view.tree, e => e.type === 'button' && textOfNode(e) === text)
  assert.ok(findElement(view.renderShell(), e => e.type === 'button' && textOfNode(e).includes('配置方案')))
  assert.match(textOfNode(view.tree), /5分钟.*15分钟/)
  assert.equal(control('删除 · 作者自用'), null)
  assert.equal(control('更新 · 作者自用'), null)
  assert.ok(control('删除 · 日常'))
  assert.ok(control('应用 · 日常').props.disabled)
  await control('应用 · 作者自用').props.onClick()
  assert.deepEqual(view.requests.at(-1).slice(1), ['profiles', { op: 'apply', id: 'author', revision: 'revision-a' }])
  view.rerender()
  assert.match(textOfNode(view.tree), /未收到配置方案确认/)
  button('保存当前为方案').props.onClick()
  view.rerender()
  control('方案名称').props.onChange({ target: { value: '休息' } })
  view.rerender()
  findElement(view.tree, e => e.type === 'input' && e.props.type === 'checkbox').props.onChange({ target: { checked: false } })
  view.rerender()
  await findElement(view.tree, e => e.type === 'form').props.onSubmit({ preventDefault() {} })
  const payload = view.requests.at(-1)[2]
  assert.equal(payload.op, 'create')
  assert.equal(payload.name, '休息')
  assert.deepEqual(payload.groups, ['记忆'])
  assert.equal(payload.values, undefined)
})

test('筛选方案差异只改变预览，隐藏项目时明确确认实际范围，保留原有风险提示', () => {
  const data = { revision: 'rev', groups: [], items: [{ id: 'demo', name: '测试', count: 2, changed: 2, shorter: true }] }
  const changes = [
    { key: 'archive.days', group: '存储', label: '保留期限', unit: '天', from: 7, to: 3 },
    { key: 'mode', group: '聊天', label: '模式', from: 'auto', to: 'model', restart: true },
  ]
  const view = renderClientPage({ tab: 'profiles', schema: { controls: [] }, page: [data, null, { id: 'demo', changes }] })
  const change = (label, value) => {
    findElement(view.tree, e => e.props['aria-label'] === label).props.onChange({ target: { value } })
    return textOfNode(view.rerender())
  }
  const click = text => {
    findElement(view.tree, e => e.type === 'button' && textOfNode(e) === text).props.onClick()
    return textOfNode(view.rerender())
  }
  assert.match(change('搜索方案差异', '存储 DAYS'), /显示 1 \/ 2 项.*7天.*3天/)
  assert.match(change('差异分组', '聊天'), /没有匹配的差异/)
  assert.match(click('清除筛选'), /显示 2 \/ 2 项/)
  const restarts = click('仅需重启')
  assert.doesNotMatch(restarts, /保留期限/)
  assert.match(restarts, /模式.*重启后生效.*自动.*模型/)
  click('应用全部')
  const dialog = findElement(view.renderShell(), e => e.type === 'dialog')
  assert.match(textOfNode(dialog), /全部 2 项差异.*隐藏的 1 项.*缩短/)
  assert.deepEqual(view.requests, [])
  findElement(dialog, e => e.type === 'button' && textOfNode(e) === '确认切换').props.onClick()
  assert.deepEqual(view.requests[0].slice(1), ['profiles', { op: 'apply', id: 'demo', revision: 'rev' }])
})

test('专用预设只允许手动指定高活跃群，切回统一设置时名单不丢失', async t => {
  const schema = await bootSchema(t)
  const rules = defaultRules()
  const active = { thresholdPercent: 45, retainTokens: 60000 }
  const panel = { active, defaults: active, editable: true, rules, recommended: defaultRules(), rulesRevision: 'v1' }
  const view = renderClientPage({ tab: 'qq-preset', schema, page: [panel, rules, active, false] })
  const control = label => findElement(view.tree, n => n.props?.['aria-label'] === label)
  const button = label => findElement(view.tree, n => n.type === 'button' && textOfNode(n) === label)
  const change = (el, value) => { el.props.onChange({ target: { value } }); view.rerender() }
  assert.match(textOfNode(view.tree), /手动指定 0 个/)
  assert.equal(control('主人私聊 近期原文').props.value, 100000)
  change(control('群号'), '20001')
  button('设为高活跃群').props.onClick()
  view.rerender()
  assert.match(textOfNode(view.tree), /手动指定 1 个/)
  change(control('会话类型'), 'private')
  assert.equal(button('设为高活跃群'), null)
  change(findElement(view.tree, n => n.props?.value === 'unified'), 'unified')
  await button('保存模式与分类').props.onClick()
  const payload = view.requests.at(-1)[2]
  assert.equal(payload.rules.mode, 'unified')
  assert.deepEqual(payload.rules.overrides, { 'group:20001': 'active' })
})

test('控制台能注册到设置入口，数据未到时能显示加载状态', () => {
  const react = makeShellReact({ shell: [] })
  const client = loadClient(react)
  const registrations = []
  const ctx = {
    slots: { inject: (_, fn) => fn(), register: (options, component) => {
      const registration = { options, component, active: true }
      registrations.push(registration)
      return () => { registration.active = false }
    } },
    connection: { rpc: { call: async () => ({ ok: true, value: {} }) } },
  }
  client.apply(ctx)
  const registration = registrations.find(item => item.options.name === 'settings.section')
  const sidebar = registrations.find(item => item.options.name === 'sidebar.panellist')
  const main = registrations.find(item => item.options.name === 'main')
  assert.equal(registration.options.label(), 'QQ 控制台')
  assert.equal(sidebar.options.label(), 'QQ 控制台', '侧边栏入口默认注册')
  assert.equal(main.options.key, 'dsh-onebot-qq', '侧边栏入口对应独立主页面')
  const workspace = main.component({ ctx })
  assert.equal(workspace.props.children.type.name, 'ConsoleShell')
  assert.equal(workspace.props.children.props.standalone, true)
  const element = registration.component({ ctx })
  react.__shell()
  const tree = element.type(element.props)
  const sidebarSetting = findElement(tree, n => n.type === 'label' && textOfNode(n).includes('显示在侧边栏'))
  assert.ok(findElement(sidebarSetting, n => n.type === 'input').props.checked, '侧边栏开关默认开启')
  findElement(sidebarSetting, n => n.type === 'input').props.onChange({ target: { checked: false } })
  assert.equal(sidebar.active, false, '关闭开关后移除侧栏入口')
  react.__shell()
  const updated = element.type(element.props)
  const updatedToggle = findElement(findElement(updated, n => n.type === 'label' && textOfNode(n).includes('显示在侧边栏')), n => n.type === 'input')
  assert.equal(updatedToggle.props.checked, false)
  updatedToggle.props.onChange({ target: { checked: true } })
  assert.equal(registrations.filter(item => item.options.name === 'sidebar.panellist').at(-1).active, true, '重新开启后重新注册入口')
  react.__other()
  const loading = findElement(tree, n => n.props.role === 'status')
  assert.match(textOfNode(loading), /正在打开 QQ 控制台/)
  assert.doesNotMatch(textOfNode(loading), /已登录|已连接/)
})

test('总览先收到状态时可读，设置就绪前不可执行操作', () => {
  const status = { health: { onebotLinked: true, qqLoggedIn: true }, persona: { current: '甲', personas: [{ name: '乙' }] },
    onboarding: [{ id: 'onebot', label: 'OneBot 连接', ok: true, hint: '已连接' }] }
  const view = renderClientPage({ tab: 'overview', schema: null, status })
  assert.match(textOfNode(view.tree), /QQ 已登录.*当前人格 甲/)
  for (const label of ['检查 QQ 登录', '切换人格']) {
    assert.equal(findElement(view.tree, n => n.type === 'button' && textOfNode(n).includes(label)).props.disabled, true)
  }
})

test('主动接话高级设置点击后真正显示；入群欢迎页面可展开渲染', async t => {
  const schema = await bootSchema(t)
  const collapsed = renderClientPage({ tab: 'group:主动接话', schema }).tree
  assert.equal(countInputs(collapsed), 0)
  const opened = renderClientPage({ tab: 'group:主动接话', schema, click: /^[▸▾] 高级/ }).tree
  const advanced = schema.controls.filter(c => c.group === '主动接话' && c.advanced)
  assert.ok(advanced.length > 0)
  assert.ok(countInputs(opened) >= advanced.length)
  for (const c of advanced) assert.ok(textOfNode(opened).includes(c.label), c.key)
  const welcome = renderClientPage({ tab: 'group:群聊', schema, click: /入群欢迎/ }).tree
  const welcomeText = textOfNode(welcome)
  assert.equal(welcomeText.match(/欢迎语模式/g)?.length, 1)
  assert.equal(welcomeText.match(/图片池（欢迎时/g)?.length, 1)
  assert.doesNotMatch(welcomeText, /入群欢迎组暂时没有开关/)
})

test('总览区分主动候选、自由时间和工具耗时', async t => {
  const schema = await bootSchema(t)
  const view = renderClientPage({ tab: 'overview', schema, status: { recentReplies: [
    { id: 1, at: 1, chatType: 'group', source: 'topic', outcome: 'proactive_suppressed', stages: { candidate: 0, suppressed: 10 } },
    { id: 2, at: 2, chatType: 'private', outcome: 'consumed', stages: { awakeBuffered: 1, consumed: 30 },
      tools: { calls: 2, failed: 1, running: 0, elapsedMs: 54 } },
    { id: 3, at: 3, chatType: 'group', outcome: 'sent', stages: { consumed: 80, sending: 180, sent: 210 } },
  ], chatArchive: { enabled: true, queued: 3, written: 20, failed: 1, refused: 2 } } })
  const expand = label => {
    const block = findElement(view.tree, e => e.type === 'details' && textOfNode(e.props.children[0]).includes(label))
    block.props.onToggle({ currentTarget: { open: true } })
    view.rerender()
  }
  assert.doesNotMatch(textOfNode(view.tree), /热聊接话/)
  expand('最近回复诊断')
  assert.doesNotMatch(textOfNode(view.tree), /开始发送 \+/)
  expand('#2')
  expand('#3')
  const { tree } = view
  assert.match(textOfNode(tree), /聊天留档.*待写 3.*已写 20.*写入未确认 1.*未入队 2/)
  assert.match(textOfNode(tree), /热聊接话.*主动候选已拦截.*自由时间缓冲.*QQ 工具 2 次.*54 ms.*失败 1/)
  assert.match(textOfNode(tree), /首回 210 ms.*开始发送 \+100 ms.*QQ 确认 \+30 ms/)
})

test('私聊多发观察区分实发、拟结束和插话前后动作，缺少统计时不展示', () => {
  const status = { privateObservationStats: {
    multi: 8, steered: 3, watch: 5, retry: 1, split: 1, noSubtitle: 1,
    missing: 1, more: 3, done: 1, early: 2, earlyAfterInput: 1, candidate: 3, action: 1, input: 1, afterInput: 1, text: 1, unknown: 1, incomplete: 2,
  }, recentReplies: [{
    id: 1, at: 1, chatType: 'private', outcome: 'sent', stages: { consumed: 1, sent: 50 },
    toolUse: { steps: 4, fromStep: 1, calls: 4, extra: 1, recent: [], end: 'completed',
      privateObservation: { sends: 3, step: 3, action: true, input: true, afterInput: true } },
  }] }
  const view = renderClientPage({ tab: 'overview', schema: { controls: [] }, status })
  const expand = label => {
    findElement(view.tree, n => n.type === 'details' && textOfNode(n.props.children[0]).includes(label))
      .props.onToggle({ currentTarget: { open: true } })
    return textOfNode(view.rerender())
  }
  const summary = expand('最近回复诊断')
  assert.match(summary, /仅观察，不触发收尾.*实际多发 8 轮.*有新输入 3 轮.*先回看视频 5 轮.*确认不全 2 轮/)
  assert.match(summary, /首次填 true 仍调工具 2 轮.*读到新输入后才继续 1 轮.*拟结束 3 轮.*仍有动作.*1 轮.*读到后又调工具 1 轮/)
  assert.match(expand('#1'), /确认发送 3 次.*第 3 步拟结束.*读到新输入前仍有动作.*读到新输入后又调工具/)
  delete status.privateObservationStats
  delete status.recentReplies[0].toolUse.privateObservation
  assert.doesNotMatch(textOfNode(view.rerender()), /私聊多发|第 3 步拟结束/)
  assert.deepEqual(view.requests, [])
})

test('回复诊断按确认、处理失败和来源筛选，未唤醒与门禁不算失败，零毫秒也计为已发送', () => {
  const rows = ['not_woken', 'gated', 'ended_without_confirmed_send', 'send_unconfirmed', 'ingress_failed', 'sent', 'sent']
    .map((outcome, i) => ({ id: i + 1, at: i, outcome, chatType: 'group', stages: i > 4 ? { sent: (i - 5) * 100 } : {},
      ...(i === 5 ? { tools: { failed: 1 }, source: 'topic' } : {}) }))
  rows.push({ id: 8, at: 8, outcome: 'sent', stages: { sendFailed: 0, sent: 10 } },
    { id: 9, at: 9, outcome: 'ended_without_confirmed_send', stages: { submissionFailed: 0, ended: 1 } })
  const view = renderClientPage({ tab: 'overview', schema: { controls: [] }, status: { recentReplies: rows } })
  const list = findElement(view.tree, e => e.type === 'details' && textOfNode(e).includes('最近回复诊断'))
  list.props.onToggle({ currentTarget: { open: true } })
  const ids = () => textOfNode(view.rerender()).match(/#\d+/g)
  assert.equal(ids().length, 9)
  assert.match(textOfNode(view.tree), /#8.*另有发送未确认.*#9.*提交失败/)
  for (const [name, expected] of [['未确认', ['#3', '#4', '#8', '#9']], ['有失败', ['#5', '#6', '#9']], ['已发送', ['#6', '#7', '#8']]]) {
    findElement(view.tree, e => e.type === 'button' && textOfNode(e).startsWith(name)).props.onClick()
    assert.deepEqual(ids(), expected)
  }
  const select = (label, value) => findElement(view.tree, e => e.props['aria-label'] === label).props.onChange({ target: { value } })
  select('回复排序', '首回最慢')
  assert.deepEqual(ids(), ['#7', '#8', '#6'])
  select('回复来源', '热聊接话')
  assert.deepEqual(ids(), ['#6'])
  assert.deepEqual(view.requests, [])
})

test('总览首屏和人格与语气的人设版本共用切换入口，预览前不修改人设', async t => {
  const schema = await bootSchema(t)
  const status = { health: { selfNickname: '昵称示例' }, persona: { current: '甲', personas: [{ name: '甲' }, { name: '乙' }] } }
  for (const tab of ['overview', 'group:人设与语气']) {
    const view = renderClientPage({ tab, schema, status })
    const header = findElement(view.renderShell(), n => n.type === 'header')
    if (tab !== 'overview') assert.match(textOfNode(view.tree), /人设全文常驻系统提示词.*重启后生效/)
    assert.doesNotMatch(textOfNode(header), /QQ 控制台|昵称示例|甲/)
    assert.match(textOfNode(view.tree), tab === 'overview' ? /当前人格 甲 切换人格.*今日入站/ : /人格与语气.*人设版本.*当前人格 甲 切换人格.*同一会话隔几轮重读人设/)
    const button = pattern => findElement(view.tree, n => n.type === 'button' && pattern.test(textOfNode(n)))
    button(/^切换人格$/).props.onClick()
    assert.match(textOfNode(view.rerender()), /甲（使用中）.*乙/)
    assert.equal(view.requests.length, 0)
    await button(/^乙$/).props.onClick()
    assert.deepEqual(view.requests.map(r => r.slice(1)), [['persona', { op: 'preview', name: '乙' }]])
    if (tab !== 'overview') {
      const fold = button(/^人设版本$/)
      assert.equal(fold.props['aria-expanded'], true)
      fold.props.onClick()
      assert.doesNotMatch(textOfNode(view.rerender()), /当前人格|切换人格|使用中/)
    }
  }
  const empty = renderClientPage({ tab: 'overview', schema, status: { persona: { personas: [] } } })
  assert.match(textOfNode(empty.tree), /暂无可用的人设版本/)
  assert.equal(findElement(empty.tree, n => n.type === 'button' && textOfNode(n) === '切换人格').props.disabled, true)
})

test('初始配置和功能自检常驻，全部就绪仍可定位连接设置并返回总览', async t => {
  const schema = await bootSchema(t)
  const status = { onboarding: [{ id: 'onebot', label: 'OneBot 连接', ok: true, hint: '已连接' }],
    features: [{ id: 'tts', label: '语音输出', state: 'on', hint: '语音网关' }] }
  const view = renderClientPage({ tab: 'overview', schema, status })
  for (const title of ['初始配置', '功能自检']) {
    const section = findElement(view.tree, n => n.type === 'section' && n.props['aria-label'] === title)
    assert.ok(findElement(section, n => n.type === 'li'))
    assert.equal(findElement(section, n => n.type === 'details'), null)
  }
  findElement(view.tree, n => n.props['aria-label'] === '设置OneBot 连接').props.onClick()
  const page = view.rerender()
  assert.ok(findElement(page, n => n.props['data-setting'] === 'onebot.wsUrl'))
  assert.ok(findElement(page, n => n.type === 'input' && n.props.type === 'password'))
  findElement(view.renderShell(), n => n.type === 'button' && textOfNode(n) === '返回总览').props.onClick()
  assert.match(textOfNode(view.rerender()), /初始配置.*已连接.*功能自检.*语音网关/)
  assert.equal(view.requests.length, 0)
})

test('自由时间页展示本次活动和剩余额度，确认后只结束选中的活动', async t => {
  const schema = await bootSchema(t)
  const status = { freeTime: { active: [{ chatKey: 'group:20001', epoch: 'current', startedAt: 1, expiresAt: 60001,
    activity: '等待消息', remainingMinutes: 1, queued: 1, admitted: 2, consumed: 2 }], history: [],
    budget: { ok: true, resources: [{ kind: 'image', limits: [{ span: 3600000, cap: 12, remaining: 5 }] }] } } }
  const view = renderClientPage({ tab: 'group:自由时间', schema, status, click: /^结束活动$/ })
  assert.match(textOfNode(view.tree), /等待消息.*到期.*剩余 1 分钟.*生图.*5 \/ 12/)
  assert.equal(view.requests.length, 0)
  const confirm = findElement(view.renderShell(), n => n.type === 'button' && textOfNode(n) === '确认结束')
  confirm.props.onClick()
  assert.deepEqual(view.requests[0].slice(1), ['action', { id: 'stop-awake', chat: 'group:20001', epoch: 'current' }])
  status.freeTime.budget = { ok: false, reason: '账本不可用' }
  assert.match(textOfNode(renderClientPage({ tab: 'group:自由时间', schema, status }).tree), /账本不可用/)
})

test('控制台按用途导航，搜索可直接定位原有表单', async t => {
  const schema = await bootSchema(t)
  const rendered = renderClientPage({ tab: 'overview', schema })
  const shell = () => rendered.renderShell()
  const nav = findElement(shell(), n => n.type === 'nav' && n.props['aria-label'] === '控制台页面')
  const chat = findElement(nav, n => n.type === 'button' && textOfNode(n) === '聊天')
  chat.props.onClick()
  const pages = findElement(shell(), n => n.type === 'nav' && n.props['aria-label'] === '聊天设置')
  assert.match(textOfNode(pages), /群聊.*主动接话/)
  const search = findElement(shell(), n => n.type === 'input' && n.props['aria-label'] === '搜索设置')
  search.props.onChange({ target: { value: '合批最长等待' } })
  const tree = rendered.rerender()
  assert.match(textOfNode(tree), /1 项匹配/)
  assert.match(textOfNode(tree), /合批最长等待/)
  assert.equal(countInputs(tree), 1)
  schema.controls.find(c => c.key === 'toolPolicy.privateFinal').value = false
  const series = schema.controls.find(c => c.key === 'toolPolicy.privateSeries')
  Object.assign(series, { value: false, resetValue: true })
  search.props.onChange({ target: { value: series.label } })
  const results = rendered.rerender()
  for (const label of [series.label, '恢复默认：' + series.label]) {
    assert.equal(findElement(results, n => n.props?.['aria-label'] === label).props.disabled, true)
  }
})

test('工具使用页保留私聊收尾的从属设置，可预览并恢复当前档位的提示词', async t => {
  const schema = await bootSchema(t)
  const prompt = schema.controls.find(c => c.key === 'promptTexts.tools.natural')
  assert.ok(prompt)
  prompt.value = '测试文案'
  const view = renderClientPage({ tab: 'group:工具使用', schema })
  const nav = findElement(view.renderShell(), n => n.type === 'nav' && n.props['aria-label'] === '聊天设置')
  assert.match(textOfNode(nav), /工具使用/)
  const privateFinal = schema.controls.find(c => c.key === 'toolPolicy.privateFinal')
  const series = () => findElement(view.tree, n => n.props?.['aria-label'] === '连续文字发送后允许收尾').props
  assert.match(textOfNode(view.tree), /私聊提前收尾.*连续文字发送后允许收尾.*工具使用诊断/)
  assert.equal(series().disabled, false)
  privateFinal.value = false
  view.rerender()
  assert.equal(series().disabled, true)
  assert.equal(series().checked, true)
  assert.match(textOfNode(view.tree), /开启「私聊提前收尾」后生效/)
  const select = findElement(view.tree, n => n.type === 'select')
  assert.equal(select.props.value, 'natural')
  assert.match(textOfNode(select), /谨慎.*自然主动.*积极探索/)
  const preview = () => textOfNode(findElement(view.tree, n => n.type === 'details'))
  assert.match(preview(), /测试文案/)
  const enabled = schema.controls.find(c => c.key === 'toolPolicy.enabled')
  enabled.value = false
  privateFinal.value = true
  view.rerender()
  assert.equal(series().disabled, false)
  assert.doesNotMatch(preview(), /测试文案/)
  assert.ok(preview().includes(schema.controls.find(c => c.key === 'promptTexts.tools.followThrough').value))
  findElement(view.tree, n => n.type === 'button' && textOfNode(n).includes('编辑工具使用提示词')).props.onClick()
  const editor = view.rerender()
  assert.equal(findElement(editor, n => n.type === 'textarea' && n.props['aria-label'] === prompt.label).props.defaultValue, prompt.value)
  assert.equal(view.requests.length, 0)
  findElement(editor, n => n.type === 'button' && textOfNode(n).includes('恢复默认提示词')).props.onClick()
  assert.deepEqual(view.requests[0].slice(1), ['set', { key: prompt.key, value: prompt.helperDefault }])
})

test('查询后连续收尾只可关闭或观察，保留暂停期间的设置且只提交布尔值', async t => {
  const schema = await bootSchema(t)
  const settings = key => schema.controls.find(c => c.key === 'toolPolicy.' + key)
  const view = renderClientPage({ tab: 'group:工具使用', schema })
  const select = () => findElement(view.tree, n => n.type === 'select' && n.props['aria-label'] === '查询后连续收尾')
  assert.deepEqual(select().props.children.map(textOfNode), ['关闭', '仅观察'])
  for (const key of ['privateFinal', 'privateSeries', 'diagnostics']) {
    settings(key).value = false
    view.rerender()
    assert.equal(select().props.disabled, true)
    assert.equal(select().props.value, 'true')
    settings(key).value = true
  }
  view.rerender()
  assert.equal(select().props.disabled, false)
  await select().props.onChange({ target: { value: 'false' } })
  assert.deepEqual(view.requests[0].slice(1), ['set', { key: 'toolPolicy.privateObserve', value: false }])
})

test('「提示词」页：每段提示词都是一个可编辑框（默认收起，点开能看到原文）', async t => {
  const schema = await bootSchema(t)
  const page = schema.controls.filter(c => c.group === '提示词')
  assert.ok(page.length >= 60, `提示词页应有全部可编辑段，当前 ${page.length}`)
  // 默认整页折叠：一个输入框都不该先摊开
  const collapsed = renderClientPage({ tab: 'group:提示词', schema }).tree
  assert.equal(countInputs(collapsed), 0)
  // 点开第一个折叠块（每次回话的骨架）→ 里面每条都渲染成多行文本框，标签与默认原文都在
  const opened = renderClientPage({ tab: 'group:提示词', schema, click: /每次回话的骨架/ }).tree
  const skeleton = page.filter(c => c.section === '每次回话的骨架')
  assert.ok(countInputs(opened) >= skeleton.length, '折叠块里的提示词框没渲染出来')
  for (const c of skeleton) assert.ok(textOfNode(opened).includes(c.label), c.key)
  const text = textOfNode(opened)
  assert.ok(text.includes('清空这个框') || text.includes('恢复默认提示词'), '每个框都要讲清"清空=不注入"并给恢复入口')
})

test('立即整理记忆先提示模型费用，只有确认后才提交整理请求', async t => {
  const schema = await bootSchema(t)
  const view = renderClientPage({ tab: 'group:记忆', schema, click: /^立即整理$/ })
  assert.match(textOfNode(view.renderShell()), /可能产生费用/)
  assert.equal(view.requests.length, 0)
  findElement(view.renderShell(), n => n.type === 'button' && textOfNode(n) === '确认整理').props.onClick()
  assert.deepEqual(view.requests[0].slice(1), ['mem', { op: 'organize', confirm: true, force: true }])
})

test('记忆库每条记录都有编辑入口，打开后可改正文、标签、人物和记忆类型', async t => {
  const schema = await bootSchema(t)
  const item = {
    id: 'm_test', scope: 'private:10001', text: '旧正文', importance: 0.6,
    tags: ['旧标签'], entities: [{ qq: '10001', name: '主人' }], memoryType: 'fact',
    createdAt: Date.now(), relatedIds: [],
  }
  const initialPage = Array(18).fill(undefined)
  initialPage[2] = { ok: true, total: 1, filtered: 1, items: [item] }
  const closed = renderClientPage({ tab: 'group:记忆', schema, page: initialPage })
  assert.ok(findElement(closed.tree, n => n.type === 'button' && textOfNode(n) === '编辑'))

  const opened = renderClientPage({ tab: 'group:记忆', schema, page: initialPage, click: /^编辑$/ })
  assert.match(textOfNode(opened.tree), /编辑记忆/)
  assert.match(textOfNode(opened.tree), /关联人物/)
  assert.ok(findElement(opened.tree, n => n.type === 'textarea' && n.props.value === '旧正文'))
  assert.ok(findElement(opened.tree, n => n.type === 'select' && n.props.value === 'fact'))
  const itemRow = findElement(opened.tree, n => n.type === 'div' && n.props.key === 'm_test')
  assert.equal(itemRow.props.children[0].props.key, 'edit-memory', '编辑表单应紧贴所编辑记忆显示')
  assert.equal(typeof itemRow.props.children[0].props.ref, 'object', '编辑表单应能滚入当前可视区域')
  const meta1 = findElement(opened.tree, n => n.type === 'div' && n.props.key === 'meta1')
  const meta2 = findElement(opened.tree, n => n.type === 'div' && n.props.key === 'meta2')
  assert.doesNotMatch(textOfNode(meta1), /重要性/, '重要性整组应从第一行移走')
  assert.match(textOfNode(meta2), /重要性.*记忆状态.*进行中.*仅历史.*已遗忘/)
  const viewState = findElement(opened.tree, n => n.type === 'select' && n.props.value === 'current')
  viewState.props.onChange({ target: { value: 'history' } })
  const updated = opened.rerender()
  const save = findElement(updated, n => n.type === 'button' && textOfNode(n) === '保存')
  await save.props.onClick()
  const editCall = opened.requests.find(([, endpoint, payload]) => endpoint === 'mem' && payload.op === 'edit')
  assert.ok(editCall, '保存应调用 mem.edit')
  assert.equal(editCall[2].viewState, 'history')
  assert.deepEqual(editCall[2].tags, ['旧标签'])
  assert.equal(editCall[2].text, '旧正文')
  assert.match(editCall[2].entities, /10001: 主人/)
})

test('记忆库本页多选后只发起一次带所选 ID 的批量彻底删除', async t => {
  const schema = await bootSchema(t)
  const items = ['m_select_a', 'm_select_b'].map((id, index) => ({
    id, scope: 'private:10001', text: `可选择记忆 ${index + 1}`, importance: 0.6,
    tags: [], entities: [], memoryType: 'fact', createdAt: Date.now() + index, relatedIds: [],
  }))
  const page = Array(18).fill(undefined)
  page[2] = { ok: true, total: 2, filtered: 2, items }
  page[3] = ''
  const rendered = renderClientPage({ tab: 'group:记忆', schema, page })
  const selectAll = findElement(rendered.tree, n => n.type === 'label' && /全选本页/.test(textOfNode(n)))
  assert.ok(selectAll)
  findElement(selectAll, n => n.type === 'input').props.onChange({ target: { checked: true } })
  let tree = rendered.rerender()
  assert.match(textOfNode(tree), /已选 2 条/)
  findElement(tree, n => n.type === 'button' && textOfNode(n) === '批量彻底删除').props.onClick()
  const confirmTree = rendered.renderShell()
  assert.match(textOfNode(confirmTree), /只保留本次所选记录的快照，不备份整个记忆库/)
  const confirm = findElement(confirmTree, n => n.type === 'button' && textOfNode(n) === '彻底删除' && n.props.style?.background === '#b3261e')
  assert.ok(confirm, '批量删除前必须二次确认')
  await confirm.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 0))
  const request = rendered.requests.find(([, endpoint, payload]) => endpoint === 'mem' && payload.op === 'purgeMany')
  assert.deepEqual(request[2].ids, ['m_select_a', 'm_select_b'])
})

test('记忆页ⓘ悬停时显示深色说明，点击固定后可关闭', async t => {
  const schema = await bootSchema(t)
  const page = renderClientPage({ tab: 'group:记忆', schema, click: /存储范围与整理模型/ })
  const info = findElement(page.tree, n => n.type === 'button' && String(n.props['aria-label'] || '').includes('查看说明'))
  assert.ok(info, '说明入口应是 button，支持键盘操作')
  assert.equal(info.props.type, 'button')
  assert.equal(typeof info.props.onMouseEnter, 'function')
  assert.equal(typeof info.props.onFocus, 'function')
  assert.equal(typeof info.props.onKeyDown, 'function')
  assert.equal(info.props['aria-expanded'], false)

  info.props.onMouseEnter()
  let tree = page.rerender()
  let hovered = findElement(tree, n => n.type === 'button' && String(n.props['aria-label'] || '') === info.props['aria-label'])
  let tooltip = findElement(tree, n => n.type === 'div' && n.props.id === hovered.props['aria-describedby'])
  assert.ok(tooltip, '悬停后应渲染说明气泡')
  assert.match(String(tooltip.props.style.background), /24,34,46/, '气泡使用深色背景')
  assert.ok(textOfNode(tooltip).length > 0)

  hovered.props.onClick()
  tree = page.rerender()
  const pinned = findElement(tree, n => n.type === 'button' && String(n.props['aria-label'] || '') === info.props['aria-label'])
  pinned.props.onMouseLeave()
  tree = page.rerender()
  tooltip = findElement(tree, n => n.type === 'div' && n.props.id === pinned.props['aria-describedby'])
  assert.ok(tooltip, '点击固定的说明不应因鼠标离开而消失')

  const pinnedAgain = findElement(tree, n => n.type === 'button' && String(n.props['aria-label'] || '') === info.props['aria-label'])
  pinnedAgain.props.onClick()
  tree = page.rerender()
  assert.equal(findElement(tree, n => n.type === 'div' && n.props.id), null, '再次点击应关闭说明')
})

test('记忆页彻底删除后重新拉列表，不会把操作结果当搜索词（2026-11-30 回归）', async t => {
  const schema = await bootSchema(t)
  const item = {
    id: 'm_purge', scope: 'private:10001', text: '要删的记忆', importance: 0.6,
    tags: [], entities: [], memoryType: 'fact', createdAt: Date.now(), relatedIds: [],
  }
  const initialPage = Array(18).fill(undefined)
  initialPage[2] = { ok: true, total: 1, filtered: 1, items: [item] }
  initialPage[3] = '' // q（组件第一个 hook 是 useCallback(call)，所以 data=1 / list=2 / q=3）
  const rendered = renderClientPage({ tab: 'group:记忆', schema, page: initialPage })
  const purge = findElement(rendered.tree, n => n.type === 'button' && textOfNode(n) === '彻底删除')
  assert.ok(purge, '页面上应有彻底删除按钮')
  await purge.props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 0)) // onClick 没返回 act 的 Promise，等异步刷新跑完
  const listCalls = rendered.requests.filter(([, endpoint, payload]) => endpoint === 'mem' && payload?.op === 'list')
  assert.ok(listCalls.length >= 1, '删除后应重新拉列表')
  const last = listCalls[listCalls.length - 1][2]
  assert.equal(typeof last.q, 'string', 'q 必须是字符串，不能是操作结果对象')
  assert.equal(last.q, '', '删除后应清空搜索词再拉列表')
})
