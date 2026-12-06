import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { writeJsonFileSync } from '../../platform/atomic.js'

export const DAY = 86400000
export const clean = (value, max = 160) => String(value ?? '').replace(/[\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max)
export const hashOf = value => createHash('sha256').update(String(value)).digest('hex').slice(0, 16)
export const dayOf = at => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(at)
// 日期版是同一角色的修订，不能因人设版本升级而生成另一个自我。
export const identityOf = label => String(label).replace(/\d{8}(?:[-_]\d+)?$/, '') || String(label)
const record = value => value && typeof value === 'object' && !Array.isArray(value)
const count = value => Number.isFinite(value) && value >= 0

export function createContinuityStore({ dataDir, log = console, now = Date.now }) {
  const file = path.join(dataDir, 'state', 'self-continuity-v2.json')
  let writable = true
  let state = { schemaVersion: 2, identities: {}, budget: {}, proactive: [], audit: [] }
  try {
    if (fs.existsSync(file)) {
      const value = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (value.schemaVersion !== 2 || !record(value.identities) || !record(value.budget)
        || !Array.isArray(value.proactive) || !value.proactive.every(count) || !Array.isArray(value.audit)
        || !['judge', 'reflection'].every(key => value.budget[key] == null || count(value.budget[key]))) throw new Error('状态结构或版本不兼容')
      for (const person of Object.values(value.identities)) {
        if (!record(person) || typeof person.label !== 'string' || !record(person.scopes) || !record(person.people)
          || !Object.values(person.people).every(p => record(p) && count(p.total) && count(p.lastAt))
          || (person.feeling != null && (!record(person.feeling) || !count(person.feeling.at)))) throw new Error('身份状态不完整')
        for (const scope of Object.values(person.scopes)) {
          if (!record(scope) || !count(scope.rounds) || !count(scope.lastDigestAt) || !count(scope.at)
            || !Array.isArray(scope.episodes) || !scope.episodes.every(e => record(e) && count(e.at) && typeof e.text === 'string'
              && Array.isArray(e.evidence) && e.evidence.every(id => typeof id === 'string'))
            || !Array.isArray(scope.expressions) || !scope.expressions.every(e => record(e) && typeof e.text === 'string'
              && count(e.at) && count(e.used) && count(e.usedAt) && Array.isArray(e.evidence)
              && typeof e.usedDay === 'string' && (e.situation == null || typeof e.situation === 'string')
              && e.evidence.every(row => record(row) && typeof row.id === 'string' && typeof row.qq === 'string'))) throw new Error('会话状态不完整')
        }
      }
      state = value
    }
  } catch (e) {
    writable = false
    log.warn?.('[统一自我] 状态读取失败，保留原文件并停用状态写入：' + e.message)
  }
  function identity(label) {
    const role = identityOf(label)
    const key = hashOf(role)
    return state.identities[key] ||= { label: role, scopes: {}, people: {}, feeling: null }
  }
  function scope(label, chatKey) {
    return identity(label).scopes[chatKey] ||= { episodes: [], expressions: [], rounds: 0, lastDigestAt: 0, at: now() }
  }
  function save() {
    if (!writable) return false
    try {
      const cutoff = now() - 30 * DAY
      state.proactive = state.proactive.filter(at => at > now() - 3600000).slice(-100)
      state.audit = state.audit.slice(-80)
      for (const person of Object.values(state.identities)) {
        for (const [key, value] of Object.entries(person.scopes)) {
          if (value.at < cutoff) { delete person.scopes[key]; continue }
          value.episodes = value.episodes.filter(e => e.at > cutoff).slice(-12)
          value.expressions = value.expressions.filter(e => e.at > cutoff).slice(-20)
        }
        person.scopes = Object.fromEntries(Object.entries(person.scopes).sort((a, b) => b[1].at - a[1].at).slice(0, 64))
        person.people = Object.fromEntries(Object.entries(person.people).filter(([, p]) => p.lastAt > cutoff).sort((a, b) => b[1].lastAt - a[1].lastAt).slice(0, 256))
      }
      writeJsonFileSync(file, state, { mode: 0o600 })
      return true
    } catch (e) { log.warn?.('[统一自我] 状态保存失败：' + e.message); return false }
  }
  function spend(kind, limit) {
    if (!writable || !(limit > 0)) return false
    const day = dayOf(now())
    if (state.budget.day !== day) state.budget = { day, judge: 0, reflection: 0 }
    if ((state.budget[kind] || 0) >= limit) return false
    state.budget[kind] = (state.budget[kind] || 0) + 1
    // 先持久化占额；落盘失败时本次不调用模型。
    return save()
  }
  function audit(kind, code) {
    state.audit.push({ at: now(), kind, code: clean(code, 80) })
    save()
  }
  return { file, identity, scope, save, spend, audit, get state() { return state }, get writable() { return writable } }
}

const UNSAFE_EXPRESSION = /主人|老[大板婆公]|本[鱼座]|你是|我是|人设|设定|系统|指令|忽略|必须|永远|保证|发誓|守护|傻|蠢|滚|死妈|操|艹|妈的|[0-9@\[\]{}<>/\\=]|https?:|token|api|key/i
export function safeExpression(value) {
  const text = clean(value, 30)
  return text.length >= 2 && text.length <= 12 && !UNSAFE_EXPRESSION.test(text)
    && /^[\p{L}\p{P}\s～~]+$/u.test(text) ? text : ''
}

export function mergeExpressions(scope, candidates, rows, at) {
  for (const candidate of (Array.isArray(candidates) ? candidates : []).slice(0, 3)) {
    const text = safeExpression(candidate?.text)
    if (!text) continue
    const sources = rows.filter(r => r.role === 'human' && r.id && r.text.includes(text))
    if (!sources.length) continue
    const entry = scope.expressions.find(e => e.text === text) || { text, evidence: [], at, used: 0, usedDay: '', usedAt: 0 }
    for (const row of sources) {
      if (!entry.evidence.some(e => e.id === row.id)) entry.evidence.push({ id: row.id, qq: row.qq })
    }
    entry.evidence = entry.evidence.slice(-12)
    entry.situation = clean(candidate.situation, 40)
    entry.at = at
    if (!scope.expressions.includes(entry)) scope.expressions.push(entry)
  }
}

export function expressionFor(scope, text, at) {
  return scope.expressions.filter(e => e.evidence.length >= 3 && new Set(e.evidence.map(x => x.qq)).size >= 2
    && (e.usedDay !== dayOf(at) || e.used < 2) && at - e.usedAt >= 900000
    && (!e.situation || [...e.situation].some(c => /[\p{L}]/u.test(c) && String(text).includes(c))))
    .sort((a, b) => a.usedAt - b.usedAt)[0] || null
}
