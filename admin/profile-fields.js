/**
 * 配置方案的封闭清单。新增控件必须单独审核，不能按类型、分组或 secret=false 自动放行。
 * 公开项仅含数值、行为选项和固定枚举。身份、权限、能力总开关、连接、路径、模型、
 * 提示词、名单、档案和人设均不允许。存储路径另按核心 / 子插件逐项核对。
 */
function keys(groups) {
  return Object.entries(groups).flatMap(([prefix, names]) =>
    names.trim().split(/\s+/).map(field => prefix + '.' + field))
}

const video = 'frames framesLong framesSplitSec maxSide maxSeconds timeoutMs perUserHour perGroupHour tellOnFail'
export const publicKeys = keys({
  outbound: 'replyMaxLength longForwardThreshold longForwardChunkSize quoteAfterMsgs groupContextCount',
  'pacing.merge': 'windowMs directWindowMs windowActiveMs activeGapMs maxWaitMs skipIfSlowMs',
  'pacing.reply': `hourlyMax minGapMs coldSilenceMs sensitivity maxChars privateColdSilenceMs privateHourlyMax
    privateMaxPerDay privateMinGapMs quietEnabled quietStart quietEnd topicWindowMs topicMinMsgs`,
  'pacing.reply.style': 'splitEnabled splitProbability stickerProbability splitMinLen splitDelayMs splitMaxParts',
  'pacing.reply.weights': 'intercept mentionBot atOther hasQuestion placeholderOnly selfRatio recentCount logSecondsSinceBot pendingCount',
  'gate-wake': 'groupFollowUpMs followUpDebounceMs keywordCooldownMs callAck callAckMs pokeBack pokeCooldownMs lineHistorySize',
  'anti-repeat': 'repeatLimit windowMin cooldownMin silent',
  'tone-guard': 'timeoutMs maxTokens contextCount minConfidence strikeLimit windowMin attackMin spamStreakLimit spamMuteMin spamSilent',
  'private-friend-gate': 'cacheMin',
  'file-transfer': 'maxFileMB maxFilesPerMsg',
  'file-read': 'maxChars',
  'persona-voice': 'quoteEnforce',
  'media-context': 'maxMedia gifFrames maxFrames turnMaxFrames',
  'persona-version': 'maxChars promptFullMaxBytes personaRefreshEveryTurns',
  'gif-read': 'frames maxPerMessage maxSide maxSeconds timeoutMs tellOnFail',
  'video-read': 'recentVideoSec ' + video,
  'video-link-read': video + ' extras extrasDanmaku subtitleMaxChars',
  'long-memory': `llmReasoningEffort organizeIntervalMin minNewMessages maxMessagesPerRound maxCharsPerRound
    minAutoImportance maxMemoriesPerRound maxCharsPerMemory topK injectMaxChars recallContextLines episodeDays
    planReviewDays graceDays halfLifeDays forgetThreshold weightRelevance weightFresh weightImportance`,
  'video-wander': `everyMinutes maxPerDay chatCooldownMin chatMaxPerDay masterMaxPerDay thoughtMaxChars researchMaxCalls
    candidatesLimit maxPickTries excludeDays frames framesLong framesSplitMin maxSide maxMinutes sidecarTimeoutSec
    reportGraceSec turnTimeoutMinutes retryMinutes quietEnabled quietStart quietEnd sendLink sendTitle
    interestHalfLifeDays explorePercent`,
  voice: 'ttsMaxChars ttsPerTurn singPitchGuard singMaxSeconds singCooldownMin singPerTurn',
  'group-welcome': 'mode atNewcomer delayMs cooldownMs imageChance modelFallback modelFallbackMs modelMinGapMs',
  imagegen: `primaryTimeoutMs downloadTimeoutMs fallback1TimeoutMs fallback2TimeoutMs localDenoise cooldownMs
    ackCooldownMs timeoutMs promptOptimizeTimeoutMs drawRefTtlMin drawMaxPromptChars avatarCacheHours
    reviewMaxSide reviewTimeoutSec reviewMaxChars reviewMaxTokens`,
  qzone: 'nudgeHour nudgeMinute nudgeMinute2 dailyLimit maxChars maxImages materialMaxChars materialMsgsPerChat materialDays feedDays recentDays',
  'link-parser': 'maxBytes continueWhenAddressed modelTextThreshold extras extrasDanmaku',
  stickers: 'skipGif contextualOffers offerCooldownMs privateOfferPercent privateOfferCooldownMs maxPerTurn',
  alarms: 'mentionRequester minDelaySeconds maxDelayDays maxPerChat maxTotal overdueGraceMinutes pollSeconds wakeWaitSeconds maxConcurrentWake maxChainDepth',
  'free-time': 'idleWakeLimit stickerPerMinute ttsPerMinute imagePerHour imagePerDay videoPerHour videoPerDay singPerHour singPerDay qzonePerDay',
  'self-view': 'lookbackHours maxGroups maxLines',
})

// 清理周期、容量及有格式的字符串只在本机保存。禁止任意文案进入模板。
export const localKeys = keys({
  'file-transfer': 'keepDays',
  'media-context': 'cacheHours cacheCleanupTime cacheMaxMb',
  'video-wander': 'historyKeepDays contentReadMiB',
  voice: 'ttsPitch ttsAtempo singPitch libraryMaxMB',
  imagegen: 'drawSize',
  stickers: 'max',
  qzone: 'keepDays',
  alarms: 'historyDays timezone',
})

export const localFormats = new Map([
  ['voice.ttsPitch', /^[+-]?\d{1,2}(?:\.\d{1,3})?$/],
  ['voice.singPitch', /^[+-]?\d{1,2}(?:\.\d{1,3})?$/],
  ['voice.ttsAtempo', /^\d{1,2}(?:\.\d{1,4})?$/],
  ['imagegen.drawSize', /^\d{1,5}[xX]\d{1,5}$/],
  ['media-context.cacheCleanupTime', /^(?:[01]?\d|2[0-3]):[0-5]\d$/],
  ['alarms.timezone', /^[a-zA-Z][a-zA-Z_+\-/0-9]{0,55}$/],
])

// 按会话分类的通用参数在 QQ 实例内，指定聊天的 overrides 和宿主统一预设不在范围内。
export const compressionFields = [
  { field: 'mode', label: '压缩模式', type: 'enum', options: ['unified', 'byType'] },
  ...Object.entries({ owner: '主人私聊', private: '普通私聊', group: '普通群聊', active: '高活跃群聊' })
    .flatMap(([id, title]) => [
      { field: 'profiles.' + id + '.thresholdPercent', label: title + '压缩阈值', type: 'int', unit: '%', min: 10, max: 90 },
      { field: 'profiles.' + id + '.retainTokens', label: title + '保留原文', type: 'int', unit: 'token', min: 1000, max: 500000 },
    ]),
].map(item => {
  const key = 'dsh.compaction.' + item.field
  return { ...item, key, configPath: key.split('.'), group: '分类压缩', scale: 1, kind: 'core' }
})

const publicOptions = new Map([
  ['dsh.compaction.mode', ['unified', 'byType']],
  ['long-memory.llmReasoningEffort', ['', 'low', 'medium', 'high']],
  ['voice.singPitchGuard', ['auto', 'original']],
  ['group-welcome.mode', ['fixed', 'model']],
])
const approved = new Set([...publicKeys, ...compressionFields.map(c => c.key)])

// 随包文件与打包检查共用同一边界，禁止额外元数据、自由文本和嵌套对象。
export function isPublicProfile(doc) {
  if (doc?.version !== 1 || Object.keys(doc).length !== 2 || !doc.values || typeof doc.values !== 'object') return false
  const pairs = Object.entries(doc.values)
  return pairs.length > 0 && pairs.every(([key, v]) => approved.has(key) && (publicOptions.has(key)
    ? publicOptions.get(key).includes(v) : typeof v === 'boolean' || Number.isFinite(v)))
}
