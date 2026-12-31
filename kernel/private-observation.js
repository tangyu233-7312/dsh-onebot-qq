// 独立于停轮判定，只消费已发生的事件。活动轮以外仅保留计数与脱敏明细。
export function privateObservationEnabled(policy) {
  return policy?.diagnostics !== false && policy?.privateObserve !== false
    && policy?.privateFinal !== false && policy?.privateSeries !== false
}

export function observationCounters() {
  return {
    multi: 0, steered: 0, watch: 0, missing: 0, more: 0, done: 0,
    early: 0, earlyAfterInput: 0, retry: 0, split: 0, noSubtitle: 0, incomplete: 0,
    candidate: 0, action: 0, input: 0, afterInput: 0, text: 0, unknown: 0,
  }
}

function rawArgs(data) {
  if (typeof data !== 'string') return data
  try { return JSON.parse(data) } catch { return null }
}

function textOnly(args) {
  return args?.frames === '0' && args.message_id == null && args.frame == null
    && args.at_sec == null && args.resample == null
}

// 每次调用沿用 tool-trace 本步现有的配对项。原始参数、回执、聊天标识均不进明细。
export class PrivateObservation {
  constructor(input, prefix) {
    this.target = input.chatKey
    this.persona = input._personaHinted
    this.prefix = prefix
    this.blocked = input.deliveryMode !== 'queue' || !input.requestId
    this.attempts = this.sends = 0
  }

  input(consumed) {
    this.blocked = this.steered = true
    if (this.point) this.point.input = true
    if (consumed && this.claimSent) this.read = true
  }

  context() {
    this.blocked = true
    if (this.point) this.point.unknown = true
  }

  missingReceipt() {
    this.blocked = this.incomplete = true
  }

  step(n) {
    if (this.expected) this.missingReceipt()
    if (n !== (this.n ?? 0) + 1 || (this.n && !this.assistantSeen)) this.blocked = true
    this.expected = undefined
    this.assistantSeen = false
    this.n = n
  }

  assistant(parts) {
    if (this.point && parts?.some(p => p?.type === 'text' && p.text?.length)) this.body = true
    if (this.blocked) return
    for (const part of parts ?? []) {
      if (part?.type !== 'tool-call') continue
      if (this.expected || !part.id) {
        this.blocked = true
        break
      }
      this.expected = { id: part.id, name: part.name }
    }
    if (this.assistantSeen || !this.expected) this.blocked = true
    this.assistantSeen = true
  }

  call(data, entry) {
    if (this.claimed && !this.early) {
      this.early = true
      this.earlyAfterInput = this.read
    }
    if (this.point) this.point[this.read ? 'afterInput' : 'action'] = true
    if (!entry) return this.missingReceipt()
    const name = data.name
    if (this.expected?.id !== data.callId || name !== this.expected?.name || !entry.call.name) this.blocked = true
    this.expected = undefined
    if (name === this.prefix + 'send_message') {
      const args = rawArgs(data.arguments)
      // 戳人不产生文字回执，也不应把「文字 + 戳人」记为私聊多发或漏发。
      if (args?.poke === true) { this.blocked = true; return }
      entry.send = true
      this.attempts++
      if (!this.ready) this.blocked = true
      if (!this.blocked) {
        if (args?.target !== this.target || typeof args.final !== 'boolean') this.blocked = true
        else entry.declared = args.final
      }
    } else if (name === this.prefix + 'watch_read' && !this.attempts) {
      if (!this.blocked && (this.watch || !textOnly(rawArgs(data.arguments)))) this.blocked = true
      this.watch = true
    } else if (name !== this.prefix + 'read_persona' || this.n !== 1 || !this.persona) this.blocked = true
  }

  // 仅同一普通私聊已获 QQ 确认才进入这里。一次自动拆条也只有一次调用。
  delivered(entry, final, gate, check) {
    if (!entry.send || entry.ack) return this.missingReceipt()
    if (gate === 'input') this.input(false)
    if (check?.split) this.split = true
    entry.ack = true
    entry.choice = final === true ? 'done' : final === false ? 'more' : 'missing'
    if (this.watch && final === true) this.claimSent = true
    if (!check?.safe || check.split || gate !== 'sequence' || final !== entry.declared) this.blocked = true
    // 按投递时刻标记，避免漏掉 QQ 已确认、宿主落账前到达的插话。两层回执齐全后再计入。
    if (!this.blocked && this.sends && final === true) {
      this.point = { step: this.n }
      entry.proposed = true
      this.blocked = true
    }
  }

  execution(entry, exec, result) {
    if (entry.observed) return this.missingReceipt()
    entry.observed = true
    const value = result.value
    if (exec.parent || (exec.rootCallId && exec.rootCallId !== exec.callId) || exec.signal?.aborted
      || result.concludesTurn || result.additionalContexts?.length) {
      this.context()
      entry.proposed = false
    }
    if (result.isError !== false || value?.ok === false) return this.missingReceipt()
    if (entry.send) {
      entry.confirmed = entry.ack && value?.ok === true && value.target === this.target && value.message_id != null
      if (exec.arguments?.target !== this.target || exec.arguments.final !== entry.declared
        || value?.mode !== 'plain' || value.sticker || value.stickerNote) {
        this.blocked = true
        entry.proposed = false
      }
    } else if (exec.name === this.prefix + 'watch_read') {
      const item = value?.items?.[0]
      const hasSubtitle = item?.subtitleStatus === 'available' && typeof item.subtitle?.text === 'string' && item.subtitle.text.length > 0
      if (item?.record_id && item.subtitleStatus && !hasSubtitle) this.noSubtitle = true
      if (!textOnly(exec.arguments) || value?.ok !== true || value.count !== 1 || value.items?.length !== 1
        || !item?.record_id || item.publicOnly || value.historyWarning || value.visualStatus !== 'not_requested'
        || !hasSubtitle || item.subtitle.truncated !== false) this.blocked = true
      else entry.detail = true
    } else if (value?.ok !== true || value.which !== 'md' || !value.text) this.blocked = true
  }

  receipt(entry, msg) {
    if (!entry.observed || !entry.returned || entry.failed || msg?.isError !== false || !msg.toolCallId) {
      this.missingReceipt()
      return
    }
    if (entry.detail) this.ready = true
    if (!entry.send) return
    if (!entry.confirmed) return this.missingReceipt()
    this.sends++
    this.first ??= entry.choice
    if (!this.watch || entry.choice !== 'done') return
    // 第一次声明完成后仍调工具，与严格候选后仍调工具分开统计。永不覆盖第一次。
    this.claimed = true
    if (entry.proposed) this.candidate = true
    this.blocked = true
  }

  finish(totals, end, retries) {
    const row = { sends: this.sends }
    const uncertain = this.incomplete || end !== 'completed' || this.attempts !== this.sends
    if (this.attempts > 1 && uncertain) totals.incomplete++
    if (this.sends >= 2 && !uncertain) {
      totals.multi++
      if (this.steered) totals.steered++
      if (this.watch) {
        totals.watch++
        totals[this.first]++
        if (retries) totals.retry++
        if (this.split) totals.split++
        if (this.noSubtitle) totals.noSubtitle++
      }
    }
    if (this.steered) row.steered = true
    if (this.early) {
      totals.early++
      row.early = true
      if (this.earlyAfterInput) {
        totals.earlyAfterInput++
        row.earlyAfterInput = true
      }
    }
    if (this.candidate) {
      totals.candidate++
      const c = this.point
      if (uncertain || c.unknown) c.unknown = true
      else if (!c.action && !c.input && !c.afterInput) c[this.body ? 'text' : 'unknown'] = true
      for (const key of ['action', 'input', 'afterInput', 'text', 'unknown']) if (c[key]) totals[key]++
      Object.assign(row, c)
    }
    if (this.sends > 1 || this.early || this.candidate) return row
  }
}
