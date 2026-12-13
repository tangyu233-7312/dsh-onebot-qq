# dsh-onebot-qq

当前版本 **3.0.0** · [更新记录](CHANGELOG.md) · [安装与升级](docs/安装与卸载.md) · [使用说明](docs/使用说明书.md) · [排错](docs/排错.md) · [全部文档](docs/README.md)

把 QQ 私聊和群聊接到 DeepSeek Harness（DSH）。每个聊天有独立的 DSH 会话，共用同一个角色。机器人能接续对话、记住偏好、按约定提醒，也能看图、看视频、画图或唱歌。日常管理在 **DSH 设置 → QQ 控制台**。

```text
QQ 账号 → OneBot v11 协议端 ⇄ DSH 中的 QQ 插件 ⇄ 会话与模型
                                   ├─ 实例数据目录  配置、人设、记忆、聊天记录
                                   └─ 可选服务      视频解析、生图、语音与唱歌
```

## 从安装到第一条回复

准备 Node.js 22 或更高版本、DSH `>=0.2.1-rc.2 <0.3.0`、pnpm 和一个可用的聊天模型。先在协议端登录机器人账号，开启 OneBot v11 正向 WebSocket 和 HTTP API。记下两个端点的地址和令牌。协议端可选 NapCat、SnowLuma 等，文件、群历史和空间等扩展能力取决于实际实现。

1. **安装到运行机器人的 profile**。下例使用 `web`，已有其他 profile 时按实际名称替换。

   ```sh
   dsh plugin --profile web add github:tangyu233-7312/dsh-onebot-qq
   ```

2. **首次安装时初始化**。进入 `<profile>/node_modules/dsh-onebot-qq`，在该目录执行以下命令。已有实例先按[升级说明](docs/安装与卸载.md#六升级卸载回滚)备份。

   ```sh
   node bin/dsh-onebot-qq.mjs init
   node bin/dsh-onebot-qq.mjs --version
   ```

3. **启动或重启 DSH**。Web 模式执行 `dsh web`。进入「QQ 控制台 → 总览 → 初始配置」，填写主人 QQ（管理者账号）、WS 和 HTTP 地址及各自令牌。两个服务在不同容器时，填写从 DSH 能访问的地址。
4. **验收收发**。点「系统 → 运维 → OneBot 连接 → 测试连接」。确认 QQ 在线后，用主人账号私聊机器人，再在允许的群里 @ 它。到「总览 → 最近回复诊断」看消息是否进入模型、是否取得 QQ 发送确认。真实对话会调用配置的模型。

离线安装可在源码仓库运行 `npm pack`，再用 `dsh plugin --profile web add /abs/path/dsh-onebot-qq-3.0.0.tgz`。Windows 环境见 [Windows 安装](docs/Windows安装.md)。

## 3.0 的日常用法

| 想做什么 | 操作与结果 |
|---|---|
| 调整不同群的行为 | 「聊天 → 群聊」逐群选择主动接话、记忆、历史图片和媒体权限。主人可说「以后回复简短点」调整当前聊天的偏好。 |
| 更换人格 | 在总览点「切换人格」，或进入「人格 → 人格与语气 → 人设版本」。预览正文和配套文件后确认，保留现有会话。见[人设编写](docs/人设编写.md)。 |
| 查一条过期的约定 | 「人格 → 记忆」按会话和关键词搜索。「仅历史」保留过期和已结束的事，「已遗忘」可按遗忘时间找回。默认只记私聊。见[记忆管理](docs/使用说明书.md#58-长期记忆)。 |
| 让它稍后提醒 | 直接说「十五分钟后提醒我交材料」。以设钟工具的成功回执为准。记忆截止时间只影响召回。见[自主闹钟](docs/自主闹钟.md)。 |
| 让它自行探索或等消息 | 明确让它开启[自由时间](docs/自由时间.md)，成功后持续接收当前聊天的新消息。「聊天 → 自由时间」可查看活动、额度和结束操作。 |
| 看后台进度 | 用 `/draw_jobs`、`/watch_jobs`、`/song_jobs` 查询，用 `/cancel_draw`、`/cancel_watch`、`/cancel_song` 取消。已经开始的远端计算可能继续计费。 |
| 找到改过的配置 | 在控制台搜索设置名或配置键，勾选「仅看已修改」核对默认值。标有「重启后生效」的项目需要重启宿主。 |

## 可选服务

先跑通文字聊天，再按需要接入。总览的「功能自检」显示开关和已知依赖状态。验收媒体功能还需检查实际产物和投递结果。

| 能力 | 需要准备的服务或文件 |
|---|---|
| 图片、GIF、视频和 B 站字幕 | 看图需要视觉模型。GIF 和视频使用[解析侧车](sidecar/README.md)、ffmpeg、ffprobe，按需安装 yt-dlp。侧车源码随包提供，复制到独立目录运行，确保插件能读到生成文件。 |
| 生图和改图 | 配置 ComfyUI 或兼容 API。`/draw` 可直接提交提示词，权限和冷却仍生效。见[使用说明](docs/使用说明书.md#54-生图--图生图)。 |
| 语音和唱歌 | 默认关闭。可用独立 PC 网关，或在同机配置 TTS、RVC 和转码环境。NAS 接入 PC 网关后，计算在 PC 完成，PC 无需启动第二个机器人。见[语音与侧车](docs/定制-语音唱歌与侧车.md)。 |
| 联网查询 | 搜索引擎由 DSH profile 中的搜索插件提供。见[联网与搜索](docs/联网与搜索.md)。 |

外部 PC 网关、Worker、曲库和模型运行环境需自行准备。Git 仓库另含[唱歌工具](tools/singing-pack/README.md)及维护者独立训练的 [Dv5 试用模型](tools/singing-pack/voice-models/README.md)，权重和索引用 Git LFS 获取，效果有限，安装包不含这些文件。

## 升级和排错

- 从 2.1.0 升级时保留实例目录和 `config.json` 的配置版本 `2`。包版本、配置格式和子插件契约分别管理。记忆按时间重新分类，旧记录仍可查询。接入控制台 RPC 的客户端请检查 [3.0 变更](CHANGELOG.md)。
- 升级前备份配置、人设、会话、记忆和任务账本。自由时间会在重启时结束。回退前先确认旧代码能读现有数据，详见[维护与交接](docs/维护与交接.md)。
- 找不到控制台时先核对 profile 和插件加载日志。能打开但不回复时，依次查主人 QQ、协议连接、私聊准入或群唤醒、模型、发送确认。包目录下运行 `node bin/dsh-onebot-qq.mjs doctor --no-net` 可离线检查本地配置。
- 默认数据目录是 `~/.dsh/dsh-onebot-qq`，自定义时让 CLI 和插件指向同一目录。聊天留档、记忆、凭据及个人配置请留在实例目录。按需限制 QQ 会话可用的其他 DSH 工具，详见[安装与权限](docs/安装与卸载.md)。

## 开发与验证

从 `index.js` 和 `contracts.js` 了解装配和事件契约。`kernel/` 处理会话与投递，`plugins/<id>/index.js` 按目录发现，`admin/` 和 `client.js` 分别提供控制台接口与页面。模块定位和扩展方法见[开发指南](docs/开发指南.md)。

```sh
npm install
node scripts/test.mjs test/integration.test.js
npm run verify
node scripts/check-no-secrets.mjs --tracked
```

统一测试入口隔离临时文件。`npm run verify` 运行完整回归以及语法、脱敏、文档、配置和打包检查。模拟环境通过后，仍需单独验收实际协议端、模型和可选服务。

本项目由 [tangyu233-7312/dsh-onebot-qq](https://github.com/tangyu233-7312/dsh-onebot-qq) 独立维护，早期基于 [YUsaltyfish/dsh-onebot-qq](https://github.com/YUsaltyfish/dsh-onebot-qq) 演进。默认分支为 `main`，采用 [MIT 许可](LICENSE)。
