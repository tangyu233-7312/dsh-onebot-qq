import { watchSettings } from '../kernel/watch-settings.js'

function watchSummary(config) {
  const limits = watchSettings(config)
  const timer = limits.timer ? `定时每 ${limits.everyMinutes} 分钟，最多 ${limits.maxPerDay} 次/天`
    : config.autoEnabled === true ? '定时已停用（日上限为 0）' : '定时已关闭'
  const proactive = limits.chatMaxPerDay ? `主动接话最多 ${limits.chatMaxPerDay} 次/天` : '主动接话观看已关闭'
  const request = limits.masterMaxPerDay ? `点看最多 ${limits.masterMaxPerDay} 次/天` : '点看不限次数'
  return [timer, proactive, request].join(' · ')
}

export function createOverview({ getPath, configAccessOk, pluginCfgRuntime, pluginCfg, toStr, toStrList }) {
  /** 初始配置清单。可选功能不影响必填项就绪状态。 */
  function onboardingOf(raw, persona, health, imagegen, toneGuard) {
    const adminQq = Number(getPath(raw, 'adminQq')) || 0
    const napOk = Boolean(health?.linked) && !health?.stale
    const writable = configAccessOk()
    const items = [
      {
        id: 'config', label: '配置文件', required: true, ok: writable,
        hint: writable ? '文件和数据目录可读写' : '文件或数据目录不可写，请检查权限',
      },
      {
        id: 'adminQq', label: '主人 QQ', required: true, ok: adminQq > 0,
        hint: adminQq > 0 ? String(adminQq) : '缺少主人 QQ 号',
      },
      {
        id: 'onebot', label: 'OneBot 连接', required: true, ok: napOk,
        hint: napOk ? '协议端已连接' : '未连接，请核对地址和令牌',
      },
      {
        id: 'persona', label: '人设', required: true, ok: Boolean(persona?.current),
        hint: persona?.current
          ? '已选择版本'
          : persona?.personas?.length ? '尚未选择版本' : '人设库为空',
      },
      {
        id: 'imagegen', label: '生图（可选）', required: false, ok: Boolean(imagegen?.configured),
        hint: imagegen?.configured ? (imagegen.local?.enabled ? '优先使用本地服务' : '接口和密钥已配置') : '未配置生图接口',
      },
    ]
    // 语气守卫（可选，2026-11-08）：判定接口没填时它整个不启用 —— 这件事必须在总览上看得见，
    // 否则用户以为开着、其实一句都没判过。提醒只走控制台，绝不往 QQ 上说话。
    if (toneGuard) {
      const ready = toneGuard.ready === true && toneGuard.enabled !== false
      const missing = Array.isArray(toneGuard.missing) && toneGuard.missing.length ? toneGuard.missing.join(' / ') : '地址 / 模型'
      items.push({
        id: 'toneGuard', label: '语气守卫', required: false, ok: ready,
        hint: ready
          ? (toneGuard.mode === 'host' ? '使用宿主默认模型' : '使用独立模型 ' + (toneGuard.model || ''))
          : (toneGuard.enabled === false
            ? '未启用语气判定'
            : '未填' + missing),
      })
    }
    return items
  }

  /**
   * 生成功能自检清单。
   * @param {object} raw  实例配置
   * @param {object} sc   侧车状态（可能为 null = 插件不在/没暴露）
   */
  function featuresOf(raw, sc, extra = {}) {
    const on = (b) => b === true
    const pcfg = (id) => ({ ...pluginCfgRuntime(id), ...pluginCfg(raw, id) })
    const enabled = (id, config) => raw?.plugins?.[id] !== false && config.enabled !== false
    const items = []
    const push = (id, label, state, hint, where) => items.push({ id, label, state, hint, where })

    // ── 视频三路 ──
    const sidecarUp = sc?.up === true
    const sidecarWhy = sc?.why || '侧车状态未知'
    const videoRead = pcfg('video-read')
    const vrOn = enabled('video-read', videoRead)
    push('videoRead', '群视频抽帧',
      !vrOn ? 'off' : (sidecarUp ? 'on' : 'unavailable'),
      !vrOn ? '不读取群视频画面'
        : (sidecarUp ? '视频解析服务在线' : `侧车不可达（${sidecarWhy}）`),
      '文件与图片 → 群里的视频；侧车在 侧车运维')

    const videoLink = pcfg('video-link-read')
    const vlOn = enabled('video-link-read', videoLink)
    push('videoLink', 'B站链接 / BV 号',
      !vlOn ? 'off' : (sidecarUp ? 'on' : 'unavailable'),
      !vlOn ? '不自动解析视频链接'
        : (sidecarUp ? (videoLink.subtitle === false ? '只读画面，字幕已关闭' : '读取画面和可用字幕')
          : `侧车不可达（${sidecarWhy}）`),
      '文件与图片 → B站链接；字幕与 Cookie 见 侧车运维')

    const wander = pcfg('video-wander')
    const wanderOn = enabled('video-wander', wander)
    const wanderProblem = wander.sidecarUrl !== undefined && !toStr(wander.sidecarUrl)
      ? '未填写视频解析服务地址' : !sidecarUp ? `侧车不可达（${sidecarWhy}）` : ''
    push('videoWander', '自己找视频看', !wanderOn ? 'off' : wanderProblem ? 'unavailable' : 'on',
      !wanderOn ? '视频观看插件已停用' : wanderProblem || watchSummary(wander), '自己找视频看')

    // ── 链接媒体搬运（默认关）──
    const lp = pcfg('link-parser')
    const lpOn = raw?.plugins?.['link-parser'] !== false && on(lp.enabled)
    push('linkParser', '链接媒体搬运',
      lpOn ? (sidecarUp ? 'on' : 'unavailable') : 'off',
      lpOn
        ? (sidecarUp ? '下载并发送链接中的媒体' : `侧车不可达（${sidecarWhy}）`)
        : '不自动下载或转发媒体',
      '链接解析')

    // ── 语音 / 唱歌 ──
    const voice = pcfg('voice')
    const ttsOn = enabled('voice', voice) && on(voice.ttsEnabled)
    const singOn = enabled('voice', voice) && on(voice.singEnabled)
    push('tts', '语音输出',
      ttsOn ? 'on' : 'off',
      ttsOn ? (voice.remoteUrl ? '由 PC 算力网关合成' : '使用本地语音服务') : '不合成语音消息',
      '语音与唱歌')
    push('sing', '唱歌（RVC）',
      singOn ? 'on' : 'off',
      singOn
        ? (voice.remoteUrl ? '由 PC 算力网关处理' : '使用本地翻唱服务')
        : '不处理翻唱请求',
      '语音与唱歌')

    // ── 长期记忆 ──
    const lm = pcfg('long-memory')
    const lmMode = toStr(lm.groupsMode) || 'none'
    const lmHasLlm = lm.useSessionModel !== false || Boolean(toStr(lm.llmBaseUrl) && toStr(lm.llmModel))
    const lmHasPrivate = toStrList(lm.privateInclude).length > 0 || lm.privateAll !== false
    const lmHasGroups = lmMode === 'all' || (lmMode === 'list' && toStrList(lm.groupsInclude).length > 0)
    const lmScope = [lmHasPrivate ? '私聊' : '', lmHasGroups ? (lmMode === 'all' ? '所有群聊' : '指定群聊') : ''].filter(Boolean).join('、')
    if (!enabled('long-memory', lm)) {
      push('longMemory', '长期记忆', 'off', '记忆插件已停用', '记忆')
    } else if (!lmHasPrivate && !lmHasGroups) {
      push('longMemory', '长期记忆', 'off',
        '未选择存储范围，已有记忆保留',
        '记忆')
    } else if (!lmHasLlm) {
      push('longMemory', '长期记忆', 'unavailable',
        `${lmScope}可检索，独立整理接口配置不全`,
        '记忆 → 整理接口')
    } else {
      push('longMemory', '长期记忆', 'on',
        `${lmScope}，${lm.useSessionModel !== false ? '优先使用会话模型' : '使用独立整理接口'}${lm.autoOrganize === false ? '，手动整理' : ''}`, '记忆')
    }

    // ── 表情包 ──
    const stickers = pcfg('stickers')
    const stats = extra.stickerStats
    if (!enabled('stickers', stickers)) {
      push('stickers', '表情包', 'off', '不收集或发送表情包', '表情包')
    } else if (on(stickers.collect)) {
      push('stickers', '表情包', 'on',
        `会收集新表情${stats?.usable != null ? `，现有 ${stats.usable} 张可用` : ''}`,
        '表情包')
    } else {
      push('stickers', '表情包', 'on',
        `仅使用现有表情${stats?.usable != null ? `，可用 ${stats.usable} 张` : ''}`,
        '表情包')
    }

    // ── 空间日记 ──
    const qzone = pcfg('qzone')
    if (!enabled('qzone', qzone)) {
      push('qzone', '空间日记', 'off', '不生成空间日记', '空间日记')
    } else if (Number(qzone.nudgeHour ?? 22) === 0) {
      push('qzone', '空间日记', 'on', '仅手动触发，定时提醒已关闭', '空间日记')
    } else if (!toStr(qzone.nudgeTo)) {
      push('qzone', '空间日记', 'unavailable',
        '未填写「提醒发到哪」，仅可手动触发',
        '空间日记')
    } else {
      const clock = [qzone.nudgeHour ?? 22, qzone.nudgeMinute ?? 30].map(n => String(n).padStart(2, '0')).join(':')
      push('qzone', '空间日记', 'on', `每天 ${clock} 提醒`, '空间日记')
    }

    // ── 群历史看图 ──
    const hi = pcfg('media-context')
    const modes = [hi.groupEnabled !== false && '群聊', hi.proactiveEnabled !== false && '主动接话'].filter(Boolean)
    const historyOn = enabled('media-context', hi) && modes.length && Number(raw?.outbound?.groupContextCount ?? raw?.groupContextCount ?? 5) > 0
    push('historyImages', '群历史看图', historyOn ? 'on' : 'off',
      historyOn ? `${modes.join('、')}，每轮最多 ${hi.maxFrames ?? 4} 张历史画面` : '不附加历史图片', '文件与图片 → 群聊历史图片')

    return items
  }

  return { onboardingOf, featuresOf }
}
