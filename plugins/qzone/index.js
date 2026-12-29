/**
 * 空间日记共用全账号的当日额度。定时器只提醒，手动回顾使用受限会话及公开群聊素材。
 * post_qzone 才能发布，skip_qzone 只记决定。未收到可靠回执时，查询可核对本地账本，
 * 不代替模型再次发布。所有状态变更经 withState 持久化。
 */
import fs from 'node:fs'
import path from 'node:path'
import { buildDailyMaterial, localDateOf } from './material.js'
import { readOwnFeed, postDigest } from './feed.js'
import { sanitizeSensitive } from '../../kernel/format.js'
import { createSourceAccess, isWithinRealDirectory } from '../file-transfer/sources.js'

const STATE_FILE = 'qzone-state.json'
// 旧工作区可能已装入私聊原文；保留旧会话，今后公开回顾另用无旧隐私上下文的新线。
const DESK_CHAT_KEY = 'desk:qzone-public-v2'
const DESK_TITLE = '空间工作区'
const FEED_TTL_MS = 6 * 3600 * 1000

/** 控制台计数用的运行时快照（schema 渲染早于 setup，拿不到 bot） */
const RUNTIME = { dataDir: '', limit: 1, nudge: '', ready: false }

const statePath = (dataDir) => path.join(String(dataDir || '.'), STATE_FILE)

function emptyState() {
  return { version: 2, days: {}, desk: {}, feed: null }
}

function readState(dataDir, strict = false) {
  try {
    const raw = JSON.parse(fs.readFileSync(statePath(dataDir), 'utf8'))
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)
      || (raw.days != null && (typeof raw.days !== 'object' || Array.isArray(raw.days)))) throw new Error('状态格式错误')
    const st = emptyState()
    if (raw.days && typeof raw.days === 'object') st.days = raw.days
    if (raw.desk && typeof raw.desk === 'object') st.desk = raw.desk
    if (raw.feed && typeof raw.feed === 'object') st.feed = raw.feed
    return st
  } catch (error) {
    if (strict && error?.code !== 'ENOENT') throw new Error('空间状态读取失败，已保留原文件并暂停写入')
    return emptyState()
  }
}

/** 原子写：先写 .tmp 再 rename，避免进程被杀时留下半个 JSON */
function writeState(dataDir, value) {
  const file = statePath(dataDir)
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = file + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2))
    fs.renameSync(tmp, file)
    return true
  } catch {
    return false
  }
}

function dayOf(all, date) {
  const d = String(date || localDateOf(Date.now()))
  const cur = all.days[d]
  if (cur && typeof cur === 'object') {
    cur.date = d
    if (!Number.isFinite(Number(cur.posted))) cur.posted = 0
    if (!Number.isFinite(Number(cur.attempts))) cur.attempts = 0
    if (typeof cur.skipped !== 'boolean') cur.skipped = false
    if (typeof cur.text !== 'string') cur.text = ''
    return cur
  }
  const fresh = {
    date: d, posted: 0, chars: 0, images: 0, at: 0, text: '', source: '',
    skipped: false, skipReason: '', decidedAt: 0, nudgedAt: 0, nudged2At: 0, attempts: 0,
    sessionId: '', material: null,
  }
  all.days[d] = fresh
  return fresh
}

/** 只留最近 keepDays 天（按日期键排序，最旧的先丢） */
function prune(all, keepDays) {
  const keep = Math.max(7, Number(keepDays) || 90)
  const dates = Object.keys(all.days).sort()
  if (dates.length <= keep) return
  for (const d of dates.slice(0, dates.length - keep)) delete all.days[d]
}

const decided = (day) => Number(day.posted) > 0 || day.skipped === true

/** 控制台顶部计数行（每次读 schema 现算，刷新即最新） */
function consoleSummary() {
  if (!RUNTIME.ready) return '📔 今日已发 —/—（等插件首次装配）'
  const all = readState(RUNTIME.dataDir)
  const day = all.days[localDateOf(Date.now())]
  if (day?.pendingPost) return '📔 上次发布结果待确认，请先核对空间'
  if (!day || !decided(day)) {
    return '📔 今日还没写' + (RUNTIME.nudge ? '（' + RUNTIME.nudge + ' 会提醒它一次）' : '')
  }
  if (Number(day.posted) > 0) return '📔 今日已发 ' + day.posted + '/' + RUNTIME.limit + '（' + day.chars + ' 字）'
  return '📔 今日决定不写：' + (day.skipReason || '(未说原因)')
}

/** 最近几天的时间线（控制台 info 块） */
function recentLines(n) {
  if (!RUNTIME.ready) return ''
  const all = readState(RUNTIME.dataDir)
  const dates = Object.keys(all.days).sort().slice(-(Number(n) || 7)).reverse()
  if (!dates.length) return '（还没有任何记录）'
  const out = []
  for (const d of dates) {
    const x = all.days[d]
    if (x.pendingPost) out.push('· ' + d + ' 发布结果待确认')
    else if (Number(x.posted) > 0) out.push('· ' + d + ' 写了：' + (String(x.text || '').slice(0, 40) || '(无摘要)'))
    else if (x.skipped) out.push('· ' + d + ' 没写：' + (x.skipReason || '(未说原因)'))
    else out.push('· ' + d + ' 没决定（' + (x.nudgedAt ? '提醒过' : '未提醒') + '）')
  }
  return out.join('\n')
}

export default {
  id: 'qzone',
  optional: { longMemory: '长期记忆不可用，空间日记仅从公开群聊留档提取聊天素材' },
  title: 'QQ 空间日记',
  order: 62,

  configSchema: {
    info: {
      type: 'info', group: '空间日记',
      get text() {
        return consoleSummary() + '\n\n'
          + '最近几天（新→旧）\n' + recentLines(7) + '\n\n'
          + '给它一块自己的 QQ 空间当日记本：每天的额度全账号共享，写不写由它自己定。\n'
          + '· 素材可汇总多个群聊，**不会读取私聊原文**。\n'
          + '· 到点只按设置提醒。手动回顾才会进入「空间工作区」。\n'
          + '· 那个会话只放行 post_qzone / skip_qzone / qzone_status，碰不到聊天。\n'
          + '· 配图只接受本地绝对路径（表情包库、群友发来的图、生成图都可引用，只读不改）。'
      },
    },
    enabled: {
      type: 'bool', default: true, group: '空间日记',
      label: '启用空间日记',
      hint: '关掉后停止定时提醒，禁止发布说说。',
    },
    nudgeHour: {
      type: 'int', default: 22, min: 0, max: 23, step: 1, group: '空间日记',
      label: '每天几点提醒它写空间',
      hint: '24 小时制。到点还没写也没跳过，就**在私聊里问一句**（不自动写、不催第三句）。'
        + '填 0 = 不提醒（全靠它自己想起来）。',
    },
    nudgeMinute: {
      type: 'int', default: 30, min: 0, max: 59, step: 1, group: '空间日记',
      label: '提醒的分钟',
      hint: '配合上一项，默认 22:30。',
    },
    nudgeMinute2: {
      type: 'int', default: 30, min: 1, max: 240, step: 5, group: '空间日记',
      label: '第二次提醒隔多久（分钟）',
      hint: '第一次提醒后它还没决定写不写，隔这么多分钟再问一句（默认 30 = 23:00）。\n'
        + '**只问两次**，之后不再打扰 —— 写不写是它自己的事。',
    },
    nudgeTo: {
      type: 'str', default: '', group: '空间日记',
      label: '提醒发到哪',
      hint: '留空 = 不推（只记日志）；填 private:<主人QQ> 就在私聊里问它。例：private:10001',
    },
    dailyLimit: {
      type: 'int', default: 1, min: 1, max: 5, step: 1, group: '空间日记',
      label: '每天最多发几条（全账号）',
      hint: '按整个空间算，不分群。建议保持 1 —— 只有一次机会才写得认真。',
    },
    maxChars: {
      type: 'int', default: 300, min: 20, max: 2000, step: 10, group: '空间日记',
      label: '单条最多多少字',
      hint: '说说正文上限，超出会被截断（不是报错）。',
    },
    maxImages: {
      type: 'int', default: 1, min: 0, max: 9, step: 1, group: '空间日记',
      label: '最多配几张图',
      hint: '默认 1 张稳妥；QQ 空间本身支持到 9 张。填 0 = 不许配图。',
    },
    imageDir: {
      type: 'str', default: 'qzone-imgs', group: '空间日记',
      label: '配图目录',
      hint: '相对数据目录。生成/转存的空间配图放这里。',
    },
    allowStickers: {
      type: 'bool', default: true, group: '空间日记',
      label: '允许引用表情包库里的图',
      hint: '只读引用（不发、不写、不改图库）。关掉后只能引用配图目录与其它本地路径。',
    },
    materialMaxChars: {
      type: 'int', default: 60000, min: 5000, max: 200000, step: 5000, group: '空间日记',
      label: '素材总字数上限',
      hint: '群聊素材正文的总上限，不含私聊原文；超了从最早的消息开始丢。越大越全，token 也越多。',
    },
    materialMsgsPerChat: {
      type: 'int', default: 400, min: 20, max: 3000, step: 20, group: '空间日记',
      label: '每个会话最多取多少条',
      hint: '从最近的消息往前取；和下面「素材往回看多少天」配合使用（热闹的群靠条数截、冷清的群靠天数兜）。',
    },
    materialDays: {
      type: 'int', default: 2, min: 1, max: 7, step: 1, group: '空间日记',
      label: '素材往回看多少天',
      hint: '1 = 只看今天（推荐）；2 = 今天 + 昨天。再往前的事对「今天写什么」没意义，别调太大。',
    },
    deskDryRun: {
      type: 'bool', default: false, group: '空间日记',
      label: '演练模式（只回顾、不发出去）',
      hint: '开着时：照常装配素材、照常让它回顾，但 post_qzone 会被拒，空间不会有任何变化。用来看它到底怎么想。',
    },
    feedDays: {
      type: 'int', default: 30, min: 0, max: 180, step: 1, group: '空间日记',
      label: '读自己空间最近多少天',
      hint: '写之前先看看前些天写了什么，避免天天一个调子。填 0 = 不读（只靠本地记录）。',
    },
    recentDays: {
      type: 'int', default: 7, min: 1, max: 60, step: 1, group: '空间日记',
      label: '回顾时带上最近几天写过的说说',
      hint: '从本地决策记录里取最近 N 天「写过什么/为什么没写」一起放进提示词。',
    },
    keepDays: {
      type: 'int', default: 90, min: 7, max: 365, step: 1, group: '空间日记',
      label: '本地保留多少天决策记录',
      hint: '状态文件里每天一条记录（写了什么摘要、为什么没写），过期自动清。',
    },
  },

  setup(bot) {
    const cfg = () => bot.cfg || {}
    const dataDir = String(bot.core?.dataDir || '')
    const sources = createSourceAccess(dataDir)
    const masterPrivate = turn => turn?.isMaster === true && turn.chatKey === `private:${bot.core?.adminQq}`
    // 素材落在「QQ 工作区」里：GUI 侧栏能直接打开看（相对路径按数据目录解析，和内核一致）
    const workspaceRaw = String(bot.core?.dsh?.qqWorkspacePath || 'workspace')
    const workspaceDir = path.isAbsolute(workspaceRaw) ? workspaceRaw : path.join(dataDir, workspaceRaw)
    const limit = () => Math.max(1, Number(cfg().dailyLimit) || 1)
    const currentLimit = turn => {
      if (bot.shared?.freeTime?.active(turn) !== true) return limit()
      const freeLimit = Number(bot.shared.freeTime.limit('qzone'))
      return Number.isFinite(freeLimit) ? (freeLimit <= 0 ? 0 : Math.max(limit(), freeLimit)) : Math.max(limit(), 3)
    }

    function nudgeLabel() {
      const h = Math.max(0, Number(cfg().nudgeHour) || 0)
      if (!h) return ''
      const m = Math.max(0, Math.min(59, Number(cfg().nudgeMinute) || 0))
      return String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0')
    }

    /**
     * 协议端只读句柄：新内核叫 bot.onebot，2026-10 之前的安装副本叫 bot.napcat。
     * 两个名字都认，插件才能在老副本上先跑起来（否则发说说会静默变成 undefined）。
     */
    const nb = () => bot.onebot || bot.napcat || {}

    RUNTIME.dataDir = dataDir
    RUNTIME.limit = limit()
    RUNTIME.nudge = nudgeLabel()
    RUNTIME.ready = true

    /** 读状态 → 改 → 写回。所有落盘都走这里（唯一写入口） */
    function withState(mutator, requireSaved = false) {
      const all = readState(dataDir, true)
      const out = mutator(all)
      prune(all, cfg().keepDays)
      const ok = writeState(dataDir, all)
      if (!ok && requireSaved) throw new Error('空间状态无法保存，暂停发布')
      if (!ok) bot.log?.warn?.('[空间] 状态落盘失败：重启后可能重复计数')
      return out
    }

    const today = () => dayOf(readState(dataDir), localDateOf(Date.now()))
    // 额度属于同一个 QQ 账号；跨会话同时发布也必须串行检查和记账。失败不阻塞后续请求。
    let pendingPosts = 0
    let postTail = Promise.resolve()
    const serialPost = (handler) => (args, exec) => {
      pendingPosts++
      const run = postTail.then(() => handler(args, exec)).finally(() => { pendingPosts-- })
      postTail = run.catch(() => {})
      return run
    }

    /** 配图校验：必须存在；只读引用，不改图库（表情包库里的图也能发） */
    const checkImage = (p, turn) => {
      const raw = String(p || '').trim()
      if (!raw) return { ok: false, msg: '图片路径为空' }
      const abs = path.resolve(raw)
      let real = abs
      try { real = fs.realpathSync(abs) } catch { return { ok: false, msg: '图片不存在：' + abs } }
      if (!fs.statSync(real).isFile()) return { ok: false, msg: '配图必须是普通文件' }
      const roots = bot.shared?.fileTransfer?.imageRoots?.() || [dataDir, bot.core?.tmp?.root].filter(Boolean)
      if (!roots.some(root => isWithinRealDirectory(real, root))) return { ok: false, msg: '配图路径必须在图片白名单目录下' }
      let stickerDir = path.join(dataDir, 'qq-stickers')
      try { stickerDir = bot.shared?.stickerStats?.()?.dir || stickerDir } catch { /* 库未就绪时仅认默认目录 */ }
      const inStickers = isWithinRealDirectory(real, stickerDir)
      if (cfg().allowStickers === false) {
        if (inStickers) {
          return { ok: false, msg: '配置里关掉了「引用表情包库」，请换一张图' }
        }
      }
      const sharedRefs = bot.shared?.imagegen?.isSharedReference
      const inRefs = typeof sharedRefs === 'function' ? sharedRefs(real) : isWithinRealDirectory(real, path.join(dataDir, 'qq-refs'))
      if (!inStickers && !inRefs && !sources.allows(real, turn)) return { ok: false, msg: '当前会话没有这张配图的来源权限；请使用本会话图片或明确共享的参考图。' }
      return { ok: true, path: real }
    }

    // 工作区仅能核对状态，不扩展其工具权限或返回说说正文。核对不触发发布。
    const verifyHint = '发布结果尚未确认。稍后用 qzone_status(verify=true) 核对，不要直接重发。'
    function reconcile(day, res, checkedAt) {
      const pending = day.pendingPost
      if (!pending || pendingPosts || !res.ok) return 'unknown'
      const since = Math.floor(pending.at / 1000) * 1000
      const newer = res.items.filter(item => item.ts >= since)
      const hit = newer.find(item => item.digest === pending.digest && item.pics === pending.pics)
      // 先给空间留出同步时间。旧缓存、不完整列表、同一时段有其他内容都不能解锁。
      if (!hit && (newer.length || checkedAt - pending.at < 60000 || !res.complete)) return 'unknown'
      return withState(current => {
        const d = dayOf(current, day.date)
        if (d.pendingPost?.at !== pending.at || d.pendingPost?.digest !== pending.digest) return 'unknown'
        if (hit) {
          d.posted++
          d.at = d.decidedAt = hit.ts
          d.text = hit.text.slice(0, 120)
          d.chars = pending.chars
          d.images = hit.pics
        }
        delete d.pendingPost
        current.feed = null
        return hit ? 'published' : 'not_found'
      }, true)
    }

    // ── 工具 ①：写说说 ──────────────────────────────────────
    bot.registerTool('post_qzone', {
      description: '把一条说说发到自己的 QQ 空间，按全账号的每日配置额度计数（不是每个群各一份），余量可用 qzone_status 确认。'
        + '在任何对话里都能直接写（包括跟你主人的私聊）；自由时间采用较宽的全账号日额度，是否跟别人分享由你决定。'
        + '不想写时千万不要调这个工具，改调 skip_qzone() —— 千万别把「今天不写」当正文发出去，那是公开可见的。'
        + 'images 只能给本地文件绝对路径；配图数和是否允许引用表情包以当前配置为准，只读引用图片不会修改图库。',
      parameters: {
        target: {
          type: 'string',
          description: '留空即可（自动按当前对话）；也接受 desk / group:<群号> / private:<QQ号>',
        },
        content: {
          type: 'string', required: true,
          description: '说说正文（就是这一条的内容本身；不要写「今天不写」这类话）',
        },
        images: {
          description: '配图：本地文件绝对路径，可传字符串或数组。可选。',
          oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
        },
      },
      execute: serialPost(async (args = {}, exec) => {
        if (cfg().enabled === false) return { ok: false, reason: '空间日记未启用' }
        if (cfg().deskDryRun === true) {
          return { ok: false, reason: '现在是演练模式（控制台「空间日记」里关掉它才能真的发出去）' }
        }
        const day = dayOf(readState(dataDir, true), localDateOf(Date.now()))
        const turn = bot.currentTurn?.()
        const free = bot.shared?.freeTime?.active(turn) === true
        if (exec?.signal?.aborted || turn?._finished || (turn?.awakeEpoch && !free)) return { ok: false, cancelled: true, reason: '本次空间发布已取消' }
        if (day.pendingPost) {
          return { ok: false, uncertain: true, reason: verifyHint }
        }
        const cap = currentLimit(turn)
        if (free && cap <= 0) return { ok: false, blocked: true, reason: '自由时间中的空间发布已关闭' }
        if (day.posted >= cap) {
          return { ok: false, blocked: true, reason: '今天已经写过 ' + day.posted + ' 条了（全账号上限 ' + cap + '），明天再来' }
        }
        const text = String(args.content ?? '').trim()
        if (!text) return { ok: false, reason: 'content 不能为空' }
        if (/^[【\[]?不写[】\]]?[。.]?$/.test(text) || /^今天不写/.test(text)) {
          return { ok: false, reason: '这看起来是「不写」的意思 —— 请改用 skip_qzone()，不要发到空间' }
        }
        const maxChars = Math.max(1, Number(cfg().maxChars) || 300)
        const body = text.length > maxChars ? text.slice(0, maxChars) : text

        const rawImg = args.images
        const list = Array.isArray(rawImg) ? rawImg : (rawImg ? [rawImg] : [])
        const configuredImages = Number(cfg().maxImages)
        const maxImg = Number.isFinite(configuredImages) ? Math.max(0, Math.floor(configuredImages)) : 1
        if (maxImg === 0 && list.length) return { ok: false, reason: '配置里关掉了配图（最多配图数 = 0）' }
        const paths = []
        for (const p of list.slice(0, maxImg)) {
          const r = checkImage(p, bot.currentTurn?.())
          if (!r.ok) return { ok: false, reason: r.msg }
          paths.push(r.path)
        }

        const adapter = nb()
        if (typeof adapter.sendQzoneMsg !== 'function') {
          return { ok: false, reason: '这个安装副本的协议端封装里没有 sendQzoneMsg（内核太旧）' }
        }
        if (free) {
          const budget = bot.shared.freeTime.claim(turn, 'qzone')
          if (!budget.ok) return budget
        }
        // 先占用本次发布。超时、进程退出、确认后落盘失败都不能把未知结果当作未发送。
        const pending = { at: Date.now(), chars: body.length, pics: paths.length, digest: postDigest(sanitizeSensitive(body).text) }
        const date = localDateOf(pending.at)
        withState(all => {
          dayOf(all, date).pendingPost = pending
          all.feed = null
        }, true)
        let res
        try { res = await adapter.sendQzoneMsg({ content: body, images: paths }) }
        catch { res = { ok: false, uncertain: true } }
        if (!res?.ok) {
          if (res?.rejected === true) {
            withState(all => { delete dayOf(all, date).pendingPost })
            return { ok: false, reason: res.msg || '协议端明确拒绝发布' }
          }
          return { ok: false, uncertain: true, reason: verifyHint }
        }

        withState((all) => {
          const d = dayOf(all, date)
          delete d.pendingPost
          all.feed = null
          d.posted += 1
          d.chars = body.length
          d.images = paths.length
          d.at = Date.now()
          d.text = body.slice(0, 120)
          d.source = String(args.target || '')
          d.decidedAt = Date.now()
        })
        bot.log?.info?.('[空间] 发出说说 ' + body.length + ' 字' + (paths.length ? ' + ' + paths.length + ' 张图' : '')
          + '（今天第 ' + (day.posted + 1) + '/' + cap + ' 条，来源 ' + String(args.target || '未知') + '）')
        // 跨会话流水账（2026-10-30）：写说说多半发生在「空间工作区」这个专用会话里，
        // 私聊里的它根本不知道，于是会问「我是不是还没写」。记一行，家里那轮就能看到。
        try {
          bot.selfLog?.append?.({
            kind: 'qzone',
            what: '在 QQ 空间发了一条说说（' + body.length + ' 字' + (paths.length ? ' + ' + paths.length + ' 张图' : '') + '）',
            why: '我自己想记一笔',
            where: '空间工作区',
          })
        } catch { /* 记账失败不影响已经发出去的说说 */ }
        return {
          ok: true,
          posted: true,
          chars: body.length,
          images: paths.length,
          next: free ? '发出去了。是否分享、继续做别的事或等待，由你决定。'
            : '发出去了。现在用你自己的话跟对方说一句 —— 你刚才在空间里写了什么、为什么写，'
              + '像聊天那样说，别复述正文、别说"已发布"。',
        }
      }),
    })

    // ── 工具 ②：今天不写（绝不发任何东西）──────────────────────
    bot.registerTool('skip_qzone', {
      description: '今天不写说说。**这个工具不会往空间发任何内容**，只记下「我考虑过了，今天没有想写的」。'
        + '从允许的群聊、私聊或空间工作区调用，都会记录当天全局跳过，晚间回顾据此不再发布。',
      parameters: {
        target: { type: 'string', description: '兼容旧调用的目标字段；跳过决定对当天全局生效' },
        reason: { type: 'string', description: '为什么不想写（只记日志，不会发到空间）' },
      },
      async execute(args = {}) {
        // 从任意允许的会话决定当天不写，结果按日期全局生效。
        const a = args || {}
        const why = String(a.reason ?? '').trim() || '(没说原因)'
        withState((all) => {
          const d = dayOf(all, localDateOf(Date.now()))
          d.skipped = true
          d.skipReason = why
          d.decidedAt = Date.now()
        })
        bot.log?.info?.('[空间] 今天决定不写：' + why)
        try {
          bot.selfLog?.append?.({ kind: 'qzone', what: '今天不写说说（' + why.slice(0, 40) + '）', why: '自己决定的', where: '空间工作区' })
        } catch { /* ignore */ }
        return { ok: true, skipped: true, global: true }
      },
    })

    // ── 工具 ④：读自己空间最近写了什么（只读，任何会话都能调）──────
    // 2026-10-31：主人私聊里问「你昨天写了什么」时，原先没有任何工具能答 ——
    // 读说说只发生在空间工作区的装配提示里，工具面只有写/跳过/查状态。
    bot.registerTool('qzone_read', {
      description: '读**自己 QQ 空间**最近发过的说说（只读，不会发任何东西）。'
        + '想回答「我前几天写了什么」「空间里最近有什么」就调它；也能用来避开老调子再决定写什么。'
        + '返回每条的时间、正文（截断）、图片张数；读不到会告诉你原因（未登录 / cookie 失效 / 配置关了）。',
      parameters: {
        days: {
          type: 'string',
          description: '往前看几天，默认按配置「读自己空间最近多少天」（默认 30），最多 180。传 0 表示不限天数，只取最近 40 条。',
        },
      },
      async execute(args = {}) {
        const all = readState(dataDir)
        const def = Math.max(0, Number(cfg().feedDays) || 0)
        const want = args?.days === undefined || args?.days === null || args?.days === ''
          ? def
          : Number(args.days)
        const days = Number.isFinite(want) && want >= 0 ? Math.min(180, Math.floor(want)) : def
        if (cfg().enabled === false) return { ok: false, reason: '空间日记未启用（控制台「空间日记」里打开）' }
        const day = dayOf(all, localDateOf(Date.now()))
        const pending = day.pendingPost
        const checkedAt = Date.now()
        const res = pending || days <= 0
          ? await readOwnFeed({ onebot: nb(), days: days || 180, log: bot.log })
          : await feedItems(all, { days })
        if (!res.ok) {
          // 读不到时不假装读过：把原因原样给它，让它如实跟主人说
          return { ok: false, reason: res.reason || '读不到自己的说说', items: [] }
        }
        const confirmation = pending && reconcile(day, res, checkedAt)
        return {
          ok: true,
          ...(pending ? { confirmation } : {}),
          days: days > 0 ? days : '不限',
          count: res.items.length,
          items: res.items.slice(0, 40).map((it) => ({
            date: localDateOf(it.ts) + ' ' + String(new Date(it.ts).getHours()).padStart(2, '0') + ':'
              + String(new Date(it.ts).getMinutes()).padStart(2, '0'),
            text: it.text || '(无正文)',
            pics: it.pics || 0,
          })),
          note: confirmation === 'unknown' ? verifyHint : res.items.length ? '' : '暂时未查到这段时间里的说说',
        }
      },
    })

    // ── 工具 ③：查状态 ────────────────────────────────────────
    bot.registerTool('qzone_status', {
      description: '查今天这块空间的状况（写过没有、还剩几次机会、素材覆盖了多少会话）。'
        + '在任何会话里都能调；想确认「今天我是不是已经写过了」就用它。',
      parameters: {
        target: { type: 'string', description: '可留空' },
        verify: { type: 'boolean', description: '仅在发布结果未知时填 true，实时核对一次，不会发帖。' },
      },
      async execute(args = {}) {
        let d = dayOf(readState(dataDir, true), localDateOf(Date.now()))
        let confirmation
        if (args.verify === true && d.pendingPost && !pendingPosts && cfg().enabled !== false) {
          const checkedAt = Date.now()
          confirmation = reconcile(d, await readOwnFeed({ onebot: nb(), days: 2, log: bot.log }), checkedAt)
          d = today()
        }
        const cap = currentLimit(bot.currentTurn?.())
        return {
          ok: true,
          enabled: cfg().enabled !== false,
          date: d.date,
          used: d.posted,
          limit: cap,
          remaining: d.pendingPost ? 0 : Math.max(0, cap - d.posted),
          ...(confirmation ? { confirmation } : {}),
          ...(d.pendingPost ? { unconfirmed: true, note: verifyHint } : {}),
          skippedToday: d.skipped === true,
          skipReason: masterPrivate(bot.currentTurn?.()) ? (d.skipReason || '') : '',
          decided: decided(d),
          nudgedAt: d.nudgedAt || 0,
          material: d.material || null,
          feedDays: Number(cfg().feedDays) || 0,
        }
      },
    })

    // ── 空间工作区会话 ───────────────────────────────────────
    let deskRunning = false

    async function ensureDeskSession() {
      const dsh = bot.dsh
      if (typeof dsh?.ensureSession !== 'function') throw new Error('会话控制器不可用，无法开空间工作区')
      const sessionId = await dsh.ensureSession(DESK_CHAT_KEY, DESK_TITLE)
      // 登记成受限会话：这个会话里只放行空间三件套（内核按 scopedSessions 拦）
      try {
        bot.core?.markScope?.(sessionId, DESK_TITLE, ['post_qzone', 'skip_qzone', 'qzone_status'])
      } catch { /* 老内核没有 markScope 就退化成普通会话 */ }
      try { if (typeof dsh.rename === 'function') await dsh.rename(sessionId, DESK_TITLE) } catch { /* 改名失败不影响 */ }
      return sessionId
    }

    /** 给会话发一条提示词并等这一轮结束（超时返回 { timeout: true }，不抛） */
    function promptAndWait(sessionId, text, timeoutMs) {
      const dsh = bot.dsh
      return new Promise((resolve, reject) => {
        let off = null
        let done = false
        let timer = null
        const finish = (v) => {
          if (done) return
          done = true
          if (timer) clearTimeout(timer)
          try { off?.() } catch { /* ignore */ }
          resolve(v)
        }
        timer = setTimeout(() => finish({ timeout: true }), Math.max(30000, Number(timeoutMs) || 720000))
        timer.unref?.()
        try {
          off = dsh.onTurnEnd(sessionId, () => finish({ timeout: false }))
        } catch (e) {
          clearTimeout(timer)
          return reject(e)
        }
        Promise.resolve(dsh.prompt(sessionId, text)).catch((e) => {
          if (done) return
          done = true
          clearTimeout(timer)
          try { off?.() } catch { /* ignore */ }
          reject(e)
        })
      })
    }

    /** 最近 N 天写过的说说（本地记录，秒回） */
    function recentPosted(all, days) {
      const out = []
      const dates = Object.keys(all.days).sort().slice(-Math.max(1, Number(days) || 7))
      for (const d of dates.slice().reverse()) {
        const x = all.days[d]
        if (Number(x.posted) > 0 && x.text) out.push('· ' + d + '：' + x.text)
        else if (x.skipped) out.push('· ' + d + '：（那天没写）')
      }
      return out.length ? out.join('\n') : '（最近几天都没写过）'
    }

    /** 读自己空间的说说（6 小时缓存；失败就当没有）。`days` 不传则按配置。 */
    async function feedItems(all, { days: want } = {}) {
      const days = Number.isFinite(want) ? Math.max(0, Number(want)) : Math.max(0, Number(cfg().feedDays) || 0)
      if (!days) return { ok: false, items: [], reason: '配置里关掉了读取' }
      const cached = all.feed
      if (cached && Array.isArray(cached.items) && Date.now() - Number(cached.at || 0) < FEED_TTL_MS) {
        return { ok: Boolean(cached.ok), items: cached.items, reason: cached.reason || '' }
      }
      const res = await readOwnFeed({ onebot: nb(), days, log: bot.log })
      withState((s) => { s.feed = { at: Date.now(), ok: Boolean(res.ok),
        items: res.items.map(({ digest, ...row }) => row), reason: res.reason || '' } })
      return res
    }

    function buildDeskPrompt({ material, feed, all, reason, onlyChatKey = '' }) {
      const now = new Date()
      const stamp = localDateOf(now.getTime()) + ' ' + String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0')
      const parts = []
      const rangeText = Number(material.stats && material.stats.days) > 1 ? '最近 ' + material.stats.days + ' 天' : '今天'
      parts.push('【' + rangeText + '的经历】' + (onlyChatKey ? '（只看 ' + onlyChatKey + ' 这一段）' : '') + '（' + stamp + '，' + reason + '）')
      parts.push(material.text)
      parts.push('')
      parts.push('【你最近几天写过的说说】')
      parts.push(recentPosted(all, Number(cfg().recentDays) || 7))
      if (feed.ok && feed.items.length) {
        parts.push('')
        parts.push('【你空间里最近 ' + (Number(cfg().feedDays) || 0) + ' 天的说说（含更早的）】')
        for (const it of feed.items.slice(0, 40)) {
          const t = new Date(it.ts)
          parts.push('· ' + localDateOf(it.ts) + ' ' + String(t.getHours()).padStart(2, '0') + ':' + String(t.getMinutes()).padStart(2, '0')
            + '：' + (it.text || '(无正文)') + (it.pics ? '（' + it.pics + ' 张图）' : ''))
        }
      }
      parts.push('')
      parts.push('【现在】全账号今天已写 ' + Number(dayOf(all, localDateOf(Date.now())).posted || 0) + ' 条，上限 ' + limit() + ' 条。说说可能对外可见，不公开私聊原文或他人隐私。')
      if (cfg().deskDryRun === true) {
        parts.push('【演练模式】这次不发出去：**不要调任何工具**。把你想写的那一条原样写出来，再补一句为什么这么写；如果今天不想写，也直说。')
      } else {
        parts.push('想写就调 post_qzone(target="desk", content=..., images=...)：写你**自己**今天真正想记下的一件事，不是群聊流水账。')
        parts.push('不想写就调 skip_qzone(target="desk", reason=...)：这也是完全正常的选项，不欠账，明天照常。')
        parts.push('别只回一句话就结束 —— 要么调工具，要么说清为什么今天不写（同样要调 skip）。')
      }
      return parts.join('\n')
    }

    /** 仅手动启动回顾。到点提醒不会自动发起模型调用。 */
    async function runDesk(reason, opts = {}) {
      const onlyChatKey = String(opts.onlyChatKey || '').trim()
      if (deskRunning) return { skipped: 'running' }
      deskRunning = true
      try {
        await bot.flushArchive?.()
        const archiveRaw = String(bot.core?.archive?.dir || 'logs/qq_chat')
        const archiveDir = path.isAbsolute(archiveRaw) ? archiveRaw : path.join(dataDir, archiveRaw)
        const material = buildDailyMaterial({
          archiveDir,
          groupMemories: bot.shared.longMemory?.publicGroupRows?.() || new Map(),
          workspaceDir,
          date: localDateOf(Date.now()),
          msgPerChat: Number(cfg().materialMsgsPerChat) || 400,
          totalChars: Number(cfg().materialMaxChars) || 60000,
          onlyChatKey,
          days: Math.max(1, Number(cfg().materialDays) || 1),
          memoryMaxAgeDays: Math.max(1, Number(cfg().materialDays) || 1),
        })
        withState((all) => {
          const d = dayOf(all, localDateOf(Date.now()))
          d.nudgedAt = Date.now()
          d.attempts = (Number(d.attempts) || 0) + 1
          d.material = material.stats
        })
        bot.log?.info?.('[空间] 当日回顾开始：' + material.stats.chats + ' 个会话 / ' + material.stats.messages + ' 条消息'
          + '（素材 ' + material.stats.chars + ' 字' + (material.file ? '，' + material.file : '') + '）')

        if (!material.stats.messages) {
          withState((all) => {
            const d = dayOf(all, localDateOf(Date.now()))
            d.skipped = true
            const rangeText = Number(material.stats.days) > 1 ? '最近 ' + material.stats.days + ' 天' : '今天'
            d.skipReason = onlyChatKey ? ('这一段' + rangeText + '没有人说话（' + onlyChatKey + '）') : (rangeText + '没有任何人说话')
            d.decidedAt = Date.now()
          })
          bot.log?.info?.('[空间] 今天没人说话，不打扰它了')
          return { skipped: 'empty' }
        }

        const all = readState(dataDir)
        const feed = await feedItems(all)
        const sessionId = await ensureDeskSession()
        withState((s) => { dayOf(s, localDateOf(Date.now())).sessionId = sessionId })
        const prompt = buildDeskPrompt({ material, feed, all, reason, onlyChatKey })
        const r = await promptAndWait(sessionId, prompt, 12 * 60000)
        // 假警报防护：模型偶发「先说一句、下一步才调工具」，turn/end 到落库之间有几百毫秒到十几秒，
        // 直接判「没做决定」会在日志里留下误导性 WARN。给 20 秒缓冲再判一次。
        const result = today()
        if (!decided(result) && !result.pendingPost) await new Promise((resolve) => { const t = setTimeout(resolve, 20000); t.unref?.() })
        if (cfg().deskDryRun === true) {
          bot.log?.info?.('[空间] 演练结束（没有发出去）；去看「' + DESK_TITLE + '」会话里它怎么写的')
          return { ok: true, dryRun: true }
        }
        const after = today()
        if (after.pendingPost) return { ok: false, uncertain: true, reason: verifyHint }
        if (decided(after)) {
          bot.log?.info?.('[空间] 当日回顾结束：' + (Number(after.posted) > 0
            ? '写了 ' + after.chars + ' 字'
            : '决定不写（' + (after.skipReason || '未说原因') + '）'))
          return { ok: true, decided: true }
        }
        bot.log?.warn?.('[空间] 回顾结束但它没做决定（' + (r.timeout ? '超时' : '只回了话没调工具') + '）')
        return { ok: false, reason: 'undecided' }
      } catch (e) {
        bot.log?.warn?.('[空间] 当日回顾失败：' + (e?.message || e))
        return { ok: false, reason: String(e?.message || e) }
      } finally {
        deskRunning = false
      }
    }

    // 每日两次提醒共用落盘记录。
    const currentMinutes = () => { const n = new Date(); return n.getHours() * 60 + n.getMinutes() }
    const nudgeMinutes = () => {
      const h = Math.max(0, Math.min(23, Number(cfg().nudgeHour) || 0))
      if (!h) return 0
      const m = Math.max(0, Math.min(59, Number(cfg().nudgeMinute) || 0))
      return h * 60 + m
    }

    async function tick() {
      if (cfg().enabled === false) return
      const start = nudgeMinutes()
      if (!start || currentMinutes() < start) return
      const d = today()
      if (deskRunning || decided(d) || d.pendingPost) return
      // 演练模式下不推（否则每小时都可能往私聊塞一句）
      const dry = cfg().deskDryRun === true

      const now = Date.now()
      const secondAt = Math.max(start + 1, Number(cfg().nudgeMinute2) ? start + Math.max(1, Number(cfg().nudgeMinute2)) : start + 30)
      const firstDone = Number(d.nudgedAt) > 0
      const secondDone = Number(d.nudged2At) > 0
      if (firstDone && (secondDone || currentMinutes() < secondAt)) return

      const round = firstDone ? 2 : 1
      withState((all) => {
        const x = dayOf(all, localDateOf(Date.now()))
        if (round === 1) x.nudgedAt = now
        else x.nudged2At = now
      })
      if (dry) {
        bot.log?.info?.('[空间] 演练模式：到点了，但不推提醒（第 ' + round + ' 次）')
        return
      }
      // 仅向明确配置的会话发送提醒。
      const to = String(cfg().nudgeTo || '').trim()
      const line = round === 1
        ? '今天快过完了，要不要记点什么到空间？（不写也完全没关系，明天照常）'
        : '再问一次：今天想不想记点什么？不写也行，以后不问了。'
      bot.log?.info?.('[空间] 到点提醒（第 ' + round + ' 次）' + (to ? ' → ' + to : '（没配提醒会话，只记日志）'))
      if (!to) return
      try { await bot.deliver(to, line) } catch (e) { bot.log?.warn?.('[空间] 提醒发送失败: ' + (e?.message || e)) }
    }

    const checkReminder = () => tick().catch(() => bot.log?.warn?.('[空间] 提醒检查失败，请核对本地状态文件'))
    const timer = setInterval(checkReminder, 60000)
    const boot = setTimeout(checkReminder, 90000)
    timer.unref?.()
    boot.unref?.()
    bot.onDispose?.(() => { clearInterval(timer); clearTimeout(boot) })
    // 老内核没有 bot.onDispose（2026-10 之前的副本）：用进程级槽兜底，
    // 否则控制台每改一次配置热重载插件，就多叠一个 60s 定时器。
    const slot = Symbol.for('dsh.onebot.qzone.timers')
    const prev = globalThis[slot]
    if (prev) { try { clearInterval(prev.timer); clearTimeout(prev.boot) } catch { /* ignore */ } }
    globalThis[slot] = { timer, boot }

    // ── 主人手动触发（/qzone 或 /空间）─────────────────────────
    const cmdReply = async (ev, text, name) => {
      ev.stopped = true
      ev.stopReason = 'qzone:' + name
      try { await bot.deliver(ev.chatKey, text, { replyTo: ev.messageId }) } catch { /* 回复失败不影响状态 */ }
    }
    for (const name of ['qzone', '空间']) {
      bot.registerCommand(name, {
        permission: 'master',
        description: '立刻让它回顾今天并决定写不写空间（仅主人）；/空间 群聊 = 只按本群的事写',
        async handler(ev, args = []) {
          if (ev.sender?.isMaster !== true) return cmdReply(ev, '🙅 这个命令只有主人能用', 'qzone')
          const mode = String((args || [])[0] || '').trim()
          const scoped = mode === '群聊' || mode === '群' || mode === '本群'
          if (mode && !scoped) {
            return cmdReply(ev, '📔 用法：/空间（按一整天的经历写）或 /空间 群聊（只按本群的事写）', 'qzone')
          }
          if (scoped && !String(ev.chatKey || '').startsWith('group:')) {
            return cmdReply(ev, '📔 「群聊」要在一个群里发，才知道读哪个群的记忆', 'qzone')
          }
          const d = today()
          if (decided(d)) {
            return cmdReply(ev, d.posted > 0
              ? '📔 今天已经写过了（' + d.chars + ' 字）'
              : '📔 今天已经决定不写了' + (masterPrivate({ ...ev.sender, chatKey: ev.chatKey }) ? '：' + (d.skipReason || '未说原因') : ''), 'qzone')
          }
          await cmdReply(ev, scoped
            ? '📔 好，我按这个群今天的事来写写看。'
            : '📔 好，我把今天一整天过一遍再决定。', 'qzone')
          runDesk(scoped ? '主人叫的（本群）' : '主人叫的', scoped ? { onlyChatKey: ev.chatKey } : {}).catch(() => {})
        },
      })
    }

    /** 控制台按钮：重置今天的额度（只动本地状态，不碰空间里已有的说说） */
    bot.shared.qzoneResetToday = (opts = {}) => {
      const all = readState(dataDir)
      const d = dayOf(all, localDateOf(Date.now()))
      if (opts && opts.preview) {
        return {
          ok: true,
          previewLines: [
            '日期：' + d.date,
            '今天已发：' + Number(d.posted || 0) + ' 条' + (d.text ? '（' + d.text.slice(0, 40) + '）' : ''),
            '今天是否已跳过：' + (d.skipped ? '是（' + (d.skipReason || '未说原因') + '）' : '否'),
            '重置后：今天的额度归零，它还可以再写一条；空间里已经发出去的说说不会被删。',
          ],
          message: '预演完成，确认后才会真的重置',
        }
      }
      withState((s) => {
        const x = dayOf(s, localDateOf(Date.now()))
        delete x.pendingPost
        x.posted = 0
        x.chars = 0
        x.images = 0
        x.at = 0
        x.text = ''
        x.source = ''
        x.skipped = false
        x.skipReason = ''
        x.decidedAt = 0
        x.nudgedAt = 0
        x.nudged2At = 0
        x.attempts = 0
      })
      bot.log?.info?.('[空间] 主人重置了今天的额度')
      return { ok: true, message: '今日额度已重置（今天还能再写一条）' }
    }

    // 控制台/排障可手动触发一次回顾
    bot.shared.qzoneRunNow = (note) => {
      runDesk(String(note || '控制台手动触发')).catch(() => {})
      return { ok: true, message: '已经让它开始回顾了，去看「' + DESK_TITLE + '」会话' }
    }

    bot.shared.qzoneDesk = {
      running: () => deskRunning || pendingPosts > 0,
      runNow: (note) => runDesk(String(note || '手动触发')),
      status: () => {
        const all = readState(dataDir)
        const d = dayOf(all, localDateOf(Date.now()))
        return { date: d.date, posted: d.posted, decided: decided(d), material: d.material, nudgedAt: d.nudgedAt, attempts: d.attempts }
      },
    }
  },
}
