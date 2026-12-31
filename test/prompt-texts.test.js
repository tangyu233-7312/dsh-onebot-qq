/**
 * prompt-texts — 注入提示词的注册表与"控制台改了真的生效"（2026-11-29）
 *
 * 覆盖的公开行为（用户能看见的）：
 *   ① 控制台「提示词」页每条控件都对应注册表里一条 def，默认原文 = 出厂文案；
 *   ② 配置里没写 → 用出厂文案；写成空串 → 这段不注入（不是偷偷补默认值）；
 *   ③ 改了配置 → 拼出来的 prompt 真的变了（buildPromptText / 插件 hint 都走同一个渲染器）；
 *   ④ 占位符：声明过的能替换，没声明的原样保留（方便用户发现自己写错）。
 *
 * 为什么需要它：这轮把 60 多条写死的文案搬进配置，最容易犯的错是
 * "注册表说某条可改、实际注入点还在用字面量"或者"控制台显示默认、运行时用另一份"。
 * 所以这里既查注册表自洽（id/路径唯一、占位符声明齐全），也查渲染与 schema 的接线。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  PROMPT_TEXT_DEFS, PROMPT_TEXT_DEFAULTS, promptTextValue, renderText, pickVariant,
} from '../kernel/prompt-texts.js'
import { buildPromptText } from '../kernel/format.js'
import { collectSchema } from '../admin/schema.js'

const PLACEHOLDER = /\{(\w+)\}/g

const ev = (over = {}) => ({
  chatKey: 'group:1', isGroup: true, groupId: '1', messageId: 1,
  sender: { qq: 0, name: '', card: null, isMaster: false },
  text: '', hint: [], imageParts: [], imagePaths: [], cards: [],
  wake: { kind: 'proactive' },
  ...over,
})

test('注册表自洽：id / 配置路径唯一，label 与分组齐全', () => {
  const ids = new Set()
  const paths = new Set()
  for (const def of PROMPT_TEXT_DEFS) {
    assert.ok(def.id && !ids.has(def.id), `id 重复或为空：${def.id}`)
    ids.add(def.id)
    const p = def.path || `promptTexts.${def.id}`
    assert.ok(!paths.has(p), `配置路径重复：${p}`)
    paths.add(p)
    assert.ok(def.label, `${def.id} 缺 label`)
    assert.ok(def.section, `${def.id} 缺 section（控制台折叠块）`)
    assert.equal(typeof def.default, 'string')
    assert.ok(def.default.trim(), `${def.id} 的出厂文案不能为空（空串语义 = 不注入，会和"默认就关"混淆）`)
    // 占位符必须都声明过：没声明的 {} 会被当成数据，用户改起来不知道能填什么
    const used = new Set([...def.default.matchAll(PLACEHOLDER)].map((m) => m[1]))
    for (const v of used) assert.ok((def.vars || []).includes(v), `${def.id} 用了未声明的占位符 {${v}}`)
  }
})

test('取值语义：没配 → 出厂；空串 → 空；空白 → 空；配了 → 原文', () => {
  assert.equal(promptTextValue({}, 'tail.default'), PROMPT_TEXT_DEFAULTS['tail.default'])
  assert.equal(promptTextValue({ promptTexts: {} }, 'tail.default'), PROMPT_TEXT_DEFAULTS['tail.default'])
  assert.equal(promptTextValue({ promptTexts: { tail: { default: '' } } }, 'tail.default'), '')
  assert.equal(promptTextValue({ promptTexts: { tail: { default: '   ' } } }, 'tail.default'), '')
  assert.equal(promptTextValue({ promptTexts: { tail: { default: '别啰嗦]' } } }, 'tail.default'), '别啰嗦]')
})

test('主动开口四条沿用老配置键（不给老用户搬家）', () => {
  const legacy = {
    'proactive.prompt.private': 'pacing.reply.prompts.private',
    'proactive.prompt.group': 'pacing.reply.prompts.group',
    'proactive.tail.private': 'pacing.reply.prompts.tailPrivate',
    'proactive.tail.group': 'pacing.reply.prompts.tailGroup',
  }
  for (const [id, path] of Object.entries(legacy)) {
    const def = PROMPT_TEXT_DEFS.find((d) => d.id === id)
    assert.ok(def, `缺 ${id}`)
    assert.equal(def.path, path, `${id} 的配置路径不能改（老实例里已经有用户改过的值）`)
  }
  const raw = { pacing: { reply: { prompts: { group: '群里我自己写的一句' } } } }
  assert.equal(promptTextValue(raw, 'proactive.prompt.group'), '群里我自己写的一句')
  assert.equal(promptTextValue(raw, 'proactive.prompt.private'), PROMPT_TEXT_DEFAULTS['proactive.prompt.private'])
})

test('渲染：认识的占位符替换，不认识的保留（写错了看得出来）', () => {
  assert.equal(renderText('[QQ会话 {chatKey}｜{msgId}]', { chatKey: 'group:9', msgId: 3 }), '[QQ会话 group:9｜3]')
  assert.equal(renderText('{a}{a}', { a: 'x' }), 'xx')
  assert.equal(renderText('保留 {who} 和 {tag}', { tag: '开心' }), '保留 {who} 和 开心')
  assert.equal(renderText('', {}), '')
  // 值里带 $ 也不能被当成 replace 的替换模式
  assert.equal(renderText('{p}', { p: '$&$1' }), '$&$1')
})

test('控制台「提示词」页：每条 def 一个控件，且带可恢复的默认原文', () => {
  const raw = { promptTexts: {}, pacing: { reply: { prompts: {} } } }
  const schema = collectSchema({ raw, runtime: raw, plugins: [], pluginDefs: [] }, raw)
  const page = schema.controls.filter((c) => c.group === '提示词')
  assert.ok(page.length >= PROMPT_TEXT_DEFS.length, '每个 def 都要有控件')
  for (const def of PROMPT_TEXT_DEFS) {
    const key = def.path || `promptTexts.${def.id}`
    const c = page.find((x) => x.key === key)
    assert.ok(c, `控制台缺控件：${key}`)
    assert.equal(c.type, 'text')
    assert.equal(c.helperDefault, def.default, `${key} 的「恢复默认」要用出厂文案`)
    assert.ok(String(c.hint).includes('清空这个框'), `${key} 的说明要讲清"清空 = 不注入"`)
  }
  // 老入口（主动接话页那四个框）不再重复出现：一个键只给一个入口（现在都归「提示词」页）
  const legacyPage = schema.controls.filter((c) => String(c.key).startsWith('pacing.reply.prompts.'))
  assert.equal(legacyPage.length, 4, '四条主动开口提示词仍要能改')
  assert.ok(legacyPage.every((c) => c.group === '提示词'), '它们只能出现在「提示词」页')
})

test('改配置真的改 prompt：开头 / 收尾 / 唤醒标记', () => {
  const texts = {
    ...PROMPT_TEXT_DEFAULTS,
    'head.first': '[QQ线:回话须调工具·我改过] [QQ会话 {chatKey}｜本条消息ID {msgId}]',
    'tail.default': '[提醒:我改过的收尾]',
    'wake.followup': '[接着刚才那句]',
    'tail.followup': '[提醒:我改过的接上条收尾]',
  }
  const t = (id, vars) => renderText(texts[id] ?? '', vars)
  const plain = buildPromptText(ev({ wake: { kind: 'at' }, text: '在吗' }), { promptText: t })
  assert.match(plain, /\[QQ线:回话须调工具·我改过\] \[QQ会话 group:1｜本条消息ID 1\]/)
  assert.match(plain, /\[提醒:我改过的收尾\]/)
  const direct = buildPromptText(ev({ chatKey: 'private:1', isGroup: false, wake: { kind: 'private' },
    turnCtx: { deliveryMode: 'queue' } }), { promptText: t })
  assert.match(direct, /\[提醒:我改过的收尾\]/)
  assert.doesNotMatch(direct, /"final":true/)
  assert.equal(plain.includes(PROMPT_TEXT_DEFAULTS['tail.default']), false, '改过之后不该还出现出厂尾巴')
  // 「接上条」的标记与收尾各自独立生效
  const followup = buildPromptText(ev({ wake: { kind: 'followup' }, text: '嗯' }), { promptText: t })
  assert.match(followup, /\[接着刚才那句\]/)
  assert.match(followup, /\[提醒:我改过的接上条收尾\]/)
})

test('新旧模板只兼容完整的旧出厂值，保留自定义和清空', () => {
  for (const id of ['tail.private', 'tools.followThrough', 'tools.video']) {
    const [section, key] = id.split('.')
    const get = value => promptTextValue({ promptTexts: { [section]: { [key]: value } } }, id)
    const prior = PROMPT_TEXT_DEFS.find(def => def.id === id).previousDefault
    assert.ok(prior && prior !== PROMPT_TEXT_DEFAULTS[id], id)
    assert.equal(get(prior), PROMPT_TEXT_DEFAULTS[id], id)
    assert.equal(get(prior + ' 自定义'), prior + ' 自定义', id)
    assert.equal(get(''), '', id)
  }
})

test('普通私聊只在允许时提示一次答完，兼容旧默认且不覆盖自定义或清空', () => {
  const previous = '[提醒:回话请调用工具send_message，写正文对方收不到，更不要在正文编造对方信息]'
  const render = (tail, toolPolicy = {}, mode = 'queue') => buildPromptText(ev({
    chatKey: 'private:1', isGroup: false, wake: { kind: 'private' }, turnCtx: { deliveryMode: mode },
  }), {
    toolPolicy, promptText: (id, vars) => renderText(promptTextValue({ promptTexts: { tail } }, id), vars),
  })
  const normal = render({ default: previous })
  assert.match(normal, /关键事实缺依据，先查再答.*send_message.*补发、查证或办事.*"final":false.*全部完成或只等对方.*"final":true/)
  assert.equal(normal, render({}))
  assert.doesNotMatch(render({}, { enabled: false }), /关键事实缺依据|\{check\}/)
  assert.doesNotMatch(render({}, { privateFinal: false }), /"final"/)
  assert.doesNotMatch(render({}, {}, 'steer'), /"final"/)
  assert.match(render({ private: '私聊收尾' }), /私聊收尾/)
  assert.doesNotMatch(render({ default: '' }), /send_message|final/)
  assert.doesNotMatch(render({ private: '' }), /send_message|final/)
  assert.ok(render({ default: previous + '保留' }).endsWith(previous + '保留'))
})

test('清空收尾 = 这轮不带尾巴（合成轮与普通回话都一样）', () => {
  const t = (id, vars) => renderText(({
    'head.later': '', 'tail.default': '', 'tail.followup': '',
    'proactive.tail.private': '', 'proactive.tail.group': '',
  })[id] ?? PROMPT_TEXT_DEFAULTS[id] ?? '', vars)
  const plain = buildPromptText(ev({ wake: { kind: 'at' }, text: '在吗' }), { promptText: t })
  assert.equal(plain.includes(PROMPT_TEXT_DEFAULTS['tail.default']), false)
  const proactive = buildPromptText(ev({ chatKey: 'private:1', isGroup: false, groupId: null }), { promptText: t })
  assert.equal(/\[提醒:/.test(proactive), false, '收尾句清空后不该冒出默认提醒')
})

test('多行模板（表情包句式）一行一个，随机挑；空模板不注入', () => {
  const tpl = PROMPT_TEXT_DEFAULTS['stickers.offerTagged']
  assert.ok(tpl.split('\n').length >= 2, '默认应该有多条句式轮换')
  const a = pickVariant(tpl, { tag: '开心' }, () => 0)
  const b = pickVariant(tpl, { tag: '开心' }, () => 0.999)
  assert.match(a, /开心/)
  assert.match(b, /开心/)
  assert.notEqual(a, b, '两条随机结果应来自不同句式')
  assert.equal(pickVariant('', {}), '')
})

