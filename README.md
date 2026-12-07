# dsh-onebot-qq

运行在 DSH 中的 QQ 机器人，通过 OneBot v11 协议连接 QQ，支持聊天、人设、生图、长期记忆、视频理解和语音唱歌。日常配置集中在 DSH 设置里的「QQ 控制台」。

![license](https://img.shields.io/badge/license-MIT-blue) ![node](https://img.shields.io/badge/node-%3E%3D22-green) ![dsh](https://img.shields.io/badge/dsh-%3E%3D0.2.1--rc.2-7c3aed)

这是一个**独立维护**的项目，源码在 [tangyu233-7312/dsh-onebot-qq](https://github.com/tangyu233-7312/dsh-onebot-qq)，默认分支 `main`。
早期基于 [YUsaltyfish/dsh-onebot-qq](https://github.com/YUsaltyfish/dsh-onebot-qq) 演进，现已分家：功能、配置与行为以**本仓库**为准，不再跟随上游更新，也不把与上游的差异当作永久不变的清单。

先配置基础聊天，再按需开启生图、视频、语音等能力。**功能开关、插件是否加载、外部服务是否就绪是三件不同的事**；不是所有模块装上就能直接用。

| 要做什么 | 看哪里 |
|---|---|
| 第一次安装 / 升级 / 卸载 | [安装与卸载](docs/安装与卸载.md) · [Windows 安装](docs/Windows安装.md) |
| 查功能、配置或排错 | [文档总览](docs/README.md) · [使用说明书](docs/使用说明书.md) · [配置参考](docs/配置参考.md) |
| 接联网搜索、换搜索引擎 | [联网与搜索](docs/联网与搜索.md) |
| 配语音、唱歌、PC 算力或视频侧车 | [语音唱歌与解析侧车](docs/定制-语音唱歌与侧车.md) |
| 改代码 / 接手维护 | [开发指南](docs/开发指南.md) · [维护与交接](docs/维护与交接.md) |

## 安装与快速开始

| 组件 | 要求 |
|---|---|
| Node.js | `>= 22` |
| DSH | `>= 0.2.1-rc.2 < 0.3.0`，并配置可用的聊天模型 |
| QQ 协议端 | 兼容 OneBot v11，提供正向 WebSocket 与 HTTP API；可使用 [NapCat](https://github.com/NapNeko/NapCatQQ)，其他实现按接口兼容性配置 |
| QQ 账号 | 在协议端登录，用于机器人收发消息 |

~~~sh
# 安装（默认分支即 main）
dsh plugin --profile web add github:tangyu233-7312/dsh-onebot-qq

# 也可以安装本地 npm pack 产物，或链接开发目录（二选一）
# dsh plugin --profile web add /abs/path/dsh-onebot-qq-2.0.12.tgz
# dsh plugin --profile web add link:/abs/path/dsh-onebot-qq
~~~

`web` 是示例 profile；请使用实际运行机器人的 profile。配置数据目录、启动 DSH 的完整步骤见 [安装与卸载](docs/安装与卸载.md)。

1. 在协议端登录 QQ，开启 WebSocket 和 HTTP API，记录地址及 token。常见地址是 `ws://127.0.0.1:3001`、`http://127.0.0.1:3000`，以协议端配置为准。
2. 打开 DSH 设置 →「QQ 控制台」，按新手向导填写主人 QQ 和连接信息。
3. 保存并测试连接；确认机器人在线后，在 QQ 中 @ 它或私聊测试回复。

首次缺少主人 QQ 时会进入待配置模式，控制台仍可用。协议端与 DSH 不在同一台机器或容器时，需要填写 DSH 实际能访问的地址。

如果你的 QQ profile 里装了全局工具插件（`dsh-ops`、agent-team、MCP 资源等），又不想让 QQ 会话用到它们，可以装**上游作者**维护的独立小包 `dsh-onebot-qq-opsgate`——**本仓库没有它的代码，也不随本插件安装**。纯聊天用不到它。详见 [安装与卸载](docs/安装与卸载.md)。

群聊回复后默认保留 60 秒同人接话窗口：无需再次 @，由模型判断是否仍在对它说话；纯呼名先固定应答。窗口长度（0~600 秒）与收集间隔在「门禁与唤醒」中配置，忙时新消息插入下一个模型步骤。

## 按需开启的能力

下表是代码默认值，不代表已有实例的当前设置。插件加载由「子插件」页管理，各功能还有自己的开关、权限和额度。

| 能力 | 默认或启用条件 | 需要准备什么 |
|---|---|---|
| **语音 / 唱歌** | `ttsEnabled`、`singEnabled` 分别默认关闭；语音插件本身正常加载 | NAS 部署使用外部 PC 算力网关；通用 PC 机器人也可在同机准备 TTS、RVC、音色和转码环境 |
| **曲库收集** | `autoLibrary` 默认开启，与语音、唱歌开关独立 | 可写的曲库目录；不需要自动收音频时关闭此项 |
| **看视频 / B 站链接与 BV 号** | 视频理解功能默认开启；定时自己找视频看默认关闭 | 解析侧车、ffmpeg/ffprobe、按需安装 yt-dlp，以及能处理图片的模型；当前链接平台以 B 站为主，抖音支持已下线 |
| **GIF 与群历史看图** | GIF识别、普通群聊及主动接话历史附图默认开启，均可调整 | 支持图片的聊天模型；GIF抽帧复用视频侧车，普通静图不抽帧；见[用法](docs/使用说明书.md#513-gif与历史图片) |
| **图片缓存 / 设备时间** | 群与私聊图片保存到独立磁盘目录，按每日计划清理；设备时间工具默认开启 | 可写数据目录；设备系统时钟，不需联网校时 |
| **自主闹钟** | 默认开启，模型可设置、查看、修改和取消一次性提醒 | 可写数据目录；到点在原群聊或私聊唤醒模型再提醒，控制台可配置，见[自主闹钟](docs/自主闹钟.md) |
| **链接媒体搬运** | `link-parser.enabled` 默认关闭 | 同一套解析侧车，将下载的媒体发送到 QQ |
| **侧车自动启动** | `sidecar-control.autoStart` 默认关闭 | 配好侧车目录后，可用控制台或主人命令 `/sidecar start` 手动启动，也可开启自动拉起 |
| **生图 / 图生图** | 配置好至少一个生图来源才可用 | 本机或远端 ComfyUI，或兼容的生图 API；可配置备用来源。聊天里说「画…」走模型；`@本机 /draw 提示词` 是**不经过聊天模型**的直达命令（群聊默认须在同一条消息 @，可附图/引用图做图生图） |
| **长期记忆 / 语气守卫** | 按各自开关和作用域工作；长期记忆默认只记私聊 | 各自的模型接口配置；接口调用可能产生费用 |
| **统一自我 / 相处回顾** | 每个新会话及默认每 15 次成功回复提醒重读人设正文；成功读取即解除门禁，间隔可在控制台调整 | 同号共用身份、会话经历按来源隔离；后台辅助调用有全账号每日预算，见[统一自我与聊天](docs/统一自我与聊天.md) |
| **联网搜索** | 联网工具行随 preset 启用；能否真的搜到取决于 profile 里的搜索插件 | 引擎 API key（可选，有免 key 引擎），见[联网与搜索](docs/联网与搜索.md) |

**NAS 部署只通过 HTTP 请求 PC，TTS、RVC、音高处理和 Silk 转码全部在 PC 执行。** 网关、Worker、音色模型及音频计算依赖只放计算端，不在 NAS 放音色模型或安装 TTS/RVC 环境；PC QQ 机器人无需启动。配置远端后，合成、翻唱或转码失败均明确返回失败，不在 NAS 回落计算或替换音色。未配远端的本机计算仅保留给通用 PC 同机部署。网关程序不包含在本仓库中。

通用 PC 本机语音链路使用 MiMo TTS 后接 RVC，不能把“脚本支持 edge-tts”理解为“只装 edge-tts 就能运行当前语音功能”。详细依赖与接口见 [语音唱歌与解析侧车](docs/定制-语音唱歌与侧车.md)。

控制台可分别选择说话/唱歌模型，翻唱默认自动音高防错并保留原始模式。Git 仓库通过 Git LFS 提供 Dv5：**由维护者独立训练，仅供试用，效果不佳**；不满意可自行训练或更换更好的兼容 RVC 模型。运行环境、其他模型和曲库需用户自行配置，获取方式见[模型说明](tools/singing-pack/voice-models/README.md)。

## 子插件一览

插件由 `plugins/<id>/index.js` 自动发现。**控制台按功能归组，插件与页签不是一一对应**；具体开关、默认值和加载错误以控制台及代码为准。

| 模块 | 子插件 | 能力 |
|---|---|---|
| 唤醒与权限 | `gate-wake`、`commands`、`private-friend-gate` | @、引用、唤醒词、基础命令、好友准入 |
| 发言节奏 | `anti-repeat`、`tone-guard` | 重复消息冷却、按语境处理辱骂与垃圾消息 |
| 人设与表达 | `persona-voice`、`persona-version` | 固定句池、回复拆条、人设读取与版本管理 |
| 媒体与图片 | `file-transfer`、`file-read`、`gif-read`、`media-context`、`imagegen`、`stickers` | 收件箱、GIF抽帧、带来源的历史图片、磁盘缓存、生图/改图、头像和表情库 |
| 设备时间 | `device-time` | 只读当前设备系统时间，供日期、问候和时间间隔判断 |
| 提醒与调度 | `alarms` | 持久一次性闹钟、原会话到点唤醒、修改与取消 |
| 视频理解 | `video-read`、`video-link-read`、`video-wander` | 看视频附件、B 站链接/BV 号、按需或定时观看 |
| 侧车与解析 | `sidecar-control`、`link-parser` | 侧车状态与启动管理、下载链接媒体 |
| 语音与唱歌 | `voice` | 语音输出、曲库管理、RVC 翻唱、本机或 PC 网关计算 |
| 记忆与自我记录 | `long-memory`、`self-view`、`self-continuity` | 长期记忆、带来源的共同经历、账号共用自我、受控表达学习与流水账 |
| 群与空间 | `group-welcome`、`qzone` | 入群欢迎、QQ 空间日记及发布记录 |

主动接话、合批和静默时段由内核与配置协同处理。内置「蓝色大肥鱼」示例人设和 [人设模板](examples/personas/_模板.md)，可在控制台管理；创作与核心减负见[人设编写](docs/人设编写.md)，更换人设及旧会话生效问题见 [使用说明书](docs/使用说明书.md) 和 [维护与交接](docs/维护与交接.md)。

B 站视频可同时读取画面与可用字幕；字幕开关、Cookie 获取方法和状态诊断见 [侧车字幕说明](sidecar/README.md#b-站字幕配置与排查)。当前没有语音识别回退，视频中烧录的文字也不等于可下载的字幕轨。

`watch_now` 将画面交给当前会话里的模型理解；`watch_video` 每条视频使用独立后台会话，可按需补查后再投递感想。`watch_read` 查询已看记录与保存画面；观看档案和留帧默认保留 3 天，每天北京时间 23:00 清理，控制台可调保留天数。它们与跨会话流水账、长期记忆分别管理，详见 [一个脑子](docs/一个脑子.md) 与 [配置参考](docs/配置参考.md)。

## 仓库、发布包与外部程序

| 位置 | 内容 | 交付方式 |
|---|---|---|
| `kernel/`、`admin/`、`platform/`、`plugins/` | DSH 插件内核、控制台与子插件 | 随插件包发布，在 DSH 进程内运行 |
| `docs/`、`examples/` | 通用文档、配置与人设示例 | 随插件包发布 |
| `sidecar/` | 视频下载、抽帧和解析 HTTP 服务 | **随插件包发布**（`npm pack` 含 `sidecar/`，装完在 `node_modules/dsh-onebot-qq/sidecar`）。它是独立进程，先复制到实例数据目录或专用部署目录，再把控制台「侧车目录」指向运行副本；不要从 Git 工作区运行，以免配置和 Cookie 写入仓库。另需本机有 ffmpeg/ffprobe、按需装 yt-dlp。见 [侧车说明](sidecar/README.md) |
| `tools/singing-pack/` | RVC 推理/安装脚本、Dv5 试用模型 | Git 中提供，Dv5 权重/索引用 Git LFS；当前 npm 包不含，环境、其他模型和曲库自备 |
| PC 算力网关 / Worker | 接收语音和唱歌任务的计算服务 | 外部程序，仓库只提供插件侧接入 |

解析侧车默认监听 `127.0.0.1:3972`，需要 Node.js 22+、ffmpeg/ffprobe，下载 B 站视频时还需要 yt-dlp。它返回本地媒体路径，通常与机器人部署在同一文件系统；跨机器部署不能只改一个 IP，还需解决文件可达性。

## 开发与发布检查

~~~sh
# 根据实际改动选择相关测试；此处仅为示例
node --test test/history-images.test.js
npm run check
node scripts/check-no-secrets.mjs --tracked
# 跨多个核心模块或需要完整验收时
npm run verify
~~~

默认先列测试计划，只跑改动相关套件。`npm run check` 执行语法、隐私、文档链接、配置参考一致性和发布包检查；`npm run verify` 先跑完整测试再执行这些守卫。CI 使用 `npm run verify`，另检查所有 Git 跟踪文件。配置表单独核对可运行 `npm run check:config-docs`。新增文件先精确暂存，再补查跟踪文件和待推送历史。多处安装核验流程见[维护与交接](docs/维护与交接.md)。

实例配置、真实 QQ/群号、密钥、聊天数据、运行环境和本地部署备份不应提交。音色模型仅允许明确列出的 Dv5 两个 LFS 文件；其他权重与索引默认忽略。文档使用占位值，运行数据保留在实例数据目录。

## 版本与支持

当前版本 **2.0.12**，变更见 [CHANGELOG](CHANGELOG.md)。

- **DSH**：`>= 0.2.1-rc.2 < 0.3.0`
- **Node.js**：`>= 22`
- 平台：Linux / Windows / macOS

> 升级 DSH 本体或用 `dsh plugin add` 重装后，profile 里的插件目录可能被换成仓库版本，
> 本地改动会"消失"。改过代码的实例重装后请重新同步。

## License

[MIT](LICENSE)
