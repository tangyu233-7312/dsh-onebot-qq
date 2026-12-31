/** 默认 TTS 语气；最终音色和变调由所选 RVC 模型及配置决定。 */
export const DEFAULT_INSTRUCT =
  '语速轻快，比平时快一点，语调活泼上扬，句尾习惯上翘，透着股机灵和小得意，'
  + '像机灵的小女孩一口气说完一件让她骄傲的事。不要平稳播报的腔调。'
  + '说话带一点小孩子气的稚嫩感，像年纪更小的小女孩，声音小巧清脆。'

export const configSchema = {
  // ── 总开关已移除（2026-10-30）───────────────────────────
  // 原来这里有个「启用这个子插件」，用户反馈是多余的：
  //   · 「语音输出」有 ttsEnabled、「唱歌」有 singEnabled，「曲库」有 autoLibrary，
  //     三个分区各自有独立开关，再套一层总开关只会"开了总开关却什么都没开"；
  //   · 而且它一关，整页只剩这一个开关，看着像坏了。
  // 现在插件加载与否走「子插件」页的停用（config.json 的 plugins.voice=false），
  // 三个分区各自有开关 —— 少一层、不重复。
  // ── 语音输出 ────────────────────────────────────────────
  ttsEnabled: {
    type: 'bool', default: false, group: '语音与唱歌',
    section: '语音输出',
    label: '启用语音输出',
    hint: '开：模型可以调 speak 工具把话念成语音。关：说话只能用文字。'
      + '和「唱歌」是两个独立开关，互不影响。',
  },
  ttsQuoteMinutes: {
    type: 'int', default: 5, min: 0, max: 30, unit: '分钟', group: '语音与唱歌',
    section: '语音输出', label: '引用本机语音时可重演多久', parentKey: 'voice.ttsEnabled',
    hint: '只在内存暂存已确认发出的语音台词。收到原生引用后可转述或换语气重演。0 关闭，不留音频。',
  },
  ttsInstruct: {
    type: 'text', default: DEFAULT_INSTRUCT, group: '语音与唱歌',
    section: '语音输出',
    label: '语气指令',
    hint: '写给 TTS 的「怎么说」。实测教训：别写「稚嫩/奶气/软」，会让语速掉 36%、音高降 40Hz，'
      + '是反效果。要幼就调下面的 pitch，要快就用 atempo。',
  },
  ttsVoice: {
    type: 'str', default: '冰糖', group: '语音与唱歌',
    section: '语音输出',
    label: 'TTS 底音色',
    hint: 'MiMo 内置音色：冰糖 / 茉莉（女）、苏打 / 白桦（男）。'
      + '它只是「原料」，最终音色由 RVC 模型决定。',
  },
  ttsPitch: {
    type: 'str', default: '', group: '语音与唱歌',
    section: '语音输出',
    label: '说话变调（半音）',
    hint: '留空使用所选模型的说话预设；填 0 表示不变调，正负数表示升降半音。',
  },
  ttsModelId: {
    type: 'enum', default: '', group: '语音与唱歌', section: '语音输出', label: '说话 RVC 音色',
    options: kernel => kernel?.shared?.voiceModels?.options?.() || [{ value: '', label: '沿用原有默认音色' }],
    helper: kernel => kernel?.shared?.voiceModels?.defaultId?.() || '',
    hint: '仅控制说话音色。权重、索引与推荐参数由模型清单绑定；离线保留已保存选择。',
  },
  ttsAtempo: {
    type: 'str', default: '1.1', group: '语音与唱歌',
    section: '语音输出',
    label: '说话语速倍率',
    hint: 'ffmpeg atempo，**变速不变调**。1.1 = 快 10%。这是唯一能精确控语速的地方，'
      + 'instruct 里写「快」不准。',
  },
  ttsMaxChars: {
    type: 'int', default: 60, min: 2, max: 300, step: 1, group: '语音与唱歌',
    section: '语音输出',
    label: '单条最多念几个字',
    hint: '超过就不念（返回 ok:false）。人设是短句，60 够用。',
  },
  ttsPerTurn: {
    type: 'int', default: 1, min: 0, max: 5, step: 1, group: '语音与唱歌',
    section: '语音输出',
    label: '每轮最多几条',
    hint: '语音比文字占耳朵，一轮一条就够。0 = 不允许主动发。',
  },

  // ── 唱歌 ───────────────────────────────────────────────
  singEnabled: {
    type: 'bool', default: false, group: '语音与唱歌',
    section: '唱歌',
    label: '启用唱歌',
    hint: '开：模型可以调 sing 工具点歌。独立开关，关掉不影响语音输出。',
  },
  singPitch: {
    type: 'str', default: '', group: '语音与唱歌',
    section: '唱歌',
    label: '唱歌变调（半音）',
    hint: '留空使用所选模型的翻唱预设；填 0 表示不变调。适合的变调取决于原唱音域和目标模型。',
  },
  singModelId: {
    type: 'enum', default: '', group: '语音与唱歌', section: '唱歌', label: '翻唱 RVC 音色',
    options: kernel => kernel?.shared?.voiceModels?.options?.() || [{ value: '', label: '沿用原有默认音色' }],
    helper: kernel => kernel?.shared?.voiceModels?.defaultId?.() || '',
    hint: '与说话音色独立。切换只影响新任务，不复用其他音色的翻唱成品。',
  },
  singPitchGuard: {
    type: 'enum', default: 'auto', group: '语音与唱歌', section: '唱歌', label: '音高检查',
    options: [{ value: 'auto', label: '自动防错' }, { value: 'original', label: '原始' }],
    hint: '自动防错：复核可疑音高和短暂起音断点；原始：保留提取结果。仅影响翻唱，不改变说话。',
  },
  singMaxSeconds: {
    type: 'int', default: 300, min: 30, max: 600, step: 10, group: '语音与唱歌',
    section: '唱歌',
    label: '单首时长上限（秒）',
    hint: '超过这个长度的歌不唱。实测 260 秒的歌能作为单条语音发出（770KB silk）。',
  },
  singCooldownMin: {
    type: 'int', default: 10, min: 0, max: 1440, step: 1, group: '语音与唱歌',
    section: '唱歌',
    label: '别人的点歌冷却（分钟）',
    hint: '除主人外，同一个人在同一个会话里点过一首后，要等这么久才能再点。0 = 不冷却。设这个是因为一首歌要跑 40~90 秒，不限的话很容易被连着点爆。',
  },
  singMasterFree: {
    type: 'bool', default: true, group: '语音与唱歌',
    section: '唱歌',
    label: '主人不受冷却和轮次限制',
    hint: '开：主人点歌想唱几首唱几首、不用等冷却。关：主人也按上面的规则来。',
  },
  singPerTurn: {
    type: 'int', default: 1, min: 0, max: 2, step: 1, group: '语音与唱歌',
    section: '唱歌',
    label: '每轮最多几首',
    hint: '唱歌一次要 40~90 秒，一轮一首就够。0 = 不允许主动唱。',
  },

  // ── 运维 ───────────────────────────────────────────────
  ttsPython: {
    type: 'str', default: '', group: '语音与唱歌', section: '运维',
    label: 'TTS 用的 python',
    hint: '留空 = 用 PATH 里的 python。需要装 edge-tts、pysilk。用来跑 tts_say.py 和 audio2silk.py。\n'
      + 'Windows 示例：C:/Python310/python.exe（正斜杠，别用反斜杠）。',
  },
  rvcPython: {
    type: 'str', default: '', group: '语音与唱歌', section: '运维',
    label: 'RVC 用的 python',
    hint: '留空 = 用 PATH 里的 python。需要装 rvc-python + torch。**必须是 Python 3.10** —— '
      + '3.11 起 fairseq/hydra 的可变 dataclass 默认值会直接报错。\n'
      + '想用 GPU：先装 CUDA 版 torch，再用 python rvc-infer.py info 确认 cudaAvailable=true。',
  },
  rvcDir: {
    type: 'str', default: '', group: '语音与唱歌', section: '运维',
    label: 'RVC 能力包目录',
    hint: '留空 = <数据目录>/singing-pack。里面要有：\n'
      + '· python/rvc-infer.py（仓库 tools/singing-pack/ 里有）\n'
      + '· voice-models/<名字>.pth 与 .index（**你自己训练的，仓库不含**）\n'
      + '· songs/（分离人声时的临时工作目录，会自动建）',
  },
  singModel: {
    type: 'str', default: '', group: '语音与唱歌', section: '运维',
    label: '音色模型文件名',
    hint: '留空 = 自动用 <侧车目录>/voice-models 下找到的第一个 .pth（同名的 .index 会一起带上）。\n'
      + '填了就用它（可以不带 .pth 后缀）。换音色不用改代码，改这里就行。\n'
      + '⚠️ 模型要自己训练或自己准备 —— 本包不附带任何人的音色模型。',
  },
  apiKey: {
    type: 'str', default: '', group: '语音与唱歌', section: '运维',
    label: 'MiMo API Key',
    hint: '只在语音输出时需要。也可写在实例 config 的 credentials.mimoTts。',
  },
  remoteUrl: {
    type: 'str', default: '', group: '语音与唱歌', section: 'PC 算力网关',
    label: 'PC 算力网关地址',
    hint: '例 http://<PC 的局域网 IP>:9000 。留空 = 只用本机进程（老行为）。\n'
      + '填了之后：语音和唱歌交给 PC；连不上或模型不可用时明确报错，不偷偷替换音色。\n'
      + '⚠️ NAS 没 GPU，本机没有 RVC 时留空等于唱歌不可用。\n'
      + '网关是独立程序，不在本仓库内（见 PC算力网关-20261112/README.md）。',
  },
  remoteToken: {
    type: 'str', default: '', group: '语音与唱歌', section: 'PC 算力网关',
    label: 'PC 算力网关 Token',
    hint: '和网关 config.json 里的 token 一致。填了地址不填 token 会被网关 401 拒绝。',
  },
  autoSpeak: {
    type: 'bool', default: false, group: '语音与唱歌', section: '运维',
    label: '自动朗读每条回复',
    hint: '开：每条回复都念一遍（另发一条语音）。关：只靠模型主动调 speak。',
  },
  autoLibrary: {
    type: 'bool', default: true, group: '语音与唱歌',
    section: '曲库',
    label: '收取明确引用的音频文件',
    hint: '仅本机计算模式：群聊原生引用音频文件并同条原生@、私聊引用音频文件后，才收入本机曲库；直接发文件不收。配置PC网关的远程模式不在请求端自动收曲库，由PC维护曲库与计算。超大文件跳过。'
  },
  musicDir: {
    type: 'str', default: '', group: '语音与唱歌',
    section: '曲库',
    label: '曲库目录',
    hint: '留空 = <数据目录>/music_mp3（即 dsh-onebot-qq/music_mp3）。群友发的音频、B 站下载的歌都放这里。',
  },
  biliProxy: {
    type: 'str', default: '', group: '语音与唱歌',
    section: '曲库',
    label: 'B站代理地址',
    hint: '留空 = 自动读 Windows 系统代理（Clash 开「系统代理」时通常是 127.0.0.1:7897）。B 站搜索不走代理会报 412；BV 号下载则不需要代理。',
  },
  biliSearch: {
    type: 'bool', default: true, group: '语音与唱歌',
    section: '曲库',
    label: '本地没有就去 B 站找',
    hint: '开：点歌时曲库里没有，自动去 B 站搜索并下载音频（用 yt-dlp）。关：只在本地曲库找，找不到就如实说没有。',
  },
  libraryMaxMB: {
    type: 'int', default: 50, min: 1, max: 500, step: 1, group: '语音与唱歌',
    section: '曲库',
    label: '单个音频大小上限（MB）',
    hint: '超过这个大小的入站音频不入库，避免一条大文件把磁盘吃满。',
  },
}
