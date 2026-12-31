# 城市复式构建

`room.js`、`kit.js`、`tex.js`、`terrace.js`、`shafts.js` 和 `nav.js` 来自 [dsh-companion-room 4ece8b8](https://github.com/emjlcomcn-tech/dsh-companion-room/tree/4ece8b878feddef5e5b005807f0538a3795c4c5c) 的程序化场景与寻路，依本地 [MIT 许可](LICENSE) 裁剪、适配。`view.js` 管镜头、灯光、着色和资源释放，`actor.js` 对接本项目住客、导航与交互。Three.js r174 的 MIT 声明和来源声明一并写进客户端分块。

`actor.js` 根据活动和形象选择站位，切换失败保留已有画面，可在「住客」点「重试加载」。

- 默认的 `sprites.js` 从 `dsh-v2` 按 12 fps 播放原画，每页 30 帧，每个动作只保留当前和下一张解码页。原画用双面平面。`settings.faceCamera` 关闭时只读动作与座位朝向，开启后正对镜头，游泳只绕竖轴转。检查开关时先暂停同一帧，从侧面切换，关闭后轮廓宽度应缩小，背面为镜像。
- 选用 3D 模型后，`bluebell.js` 分段读取 `feiyu-v1` 的 GLB，借用复式灯光预编译材质。`props.js` 按当前活动生成手持物，动作切换后释放。`wake.js` 给两种形象共用一片涟漪平面，跟随播放时钟。
- `garden.js` 在藤架前布置两组三格种植箱，按 `view.sprouts` 的品种和生长阶段合批更新作物。改变选区只移动边框。点击检测沿用场景射线的遮挡距离，返回 `plot1` 至 `plot6`，与花园公寓共用存档。

两组素材单独授权，见[小屋导览](../../docs/小房间.md#素材来源与使用范围)。不要将素材置于插件、构建输入或提交目录。未装素材时住客位置留空，可导入[自定义模板](../../docs/住客制作.md)。花园公寓、外出地点和 QQ 明信片使用单帧原画或自定义住客。

从仓库根目录运行。下面在系统临时目录创建独立构建目录，也可以把 `ROOM_BUILD` 改成当前任务的空目录。运行中的实例无需装构建依赖。

```powershell
$env:ROOM_BUILD = Join-Path ([IO.Path]::GetTempPath()) ('loft-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $env:ROOM_BUILD | Out-Null
npm install --prefix $env:ROOM_BUILD --no-save --ignore-scripts --no-package-lock esbuild@0.25.1 three@0.174.0
$env:ROOM_NODE_MODULES = Join-Path $env:ROOM_BUILD 'node_modules'
npm run build:room
node tools/loft/build.mjs --check
```

提交源码、许可、根目录 `client.loft.js` 与 `client.js` 的版本标记。后者使 DSH 随分块变化更新入口版本。请勿直接改生成代码。同步和打包只需成品和运行文件，源码保留在仓库。

用隔离实例打开 QQ 控制台，确认进入小房间前不请求分块，进入后能拍照、切换日夜、跟随住客、改活动和导入模板。隐藏页面应停止绘制，切回可继续。桌面、窄屏和关闭 WebGL 的情况都要检查。涉及状态与隐私时再跑 `node scripts/test.mjs test/room.test.js test/room-life.test.js test/room-photo.test.js`。

验收[点地板行走](../../docs/小房间.md#点地板让住客走过去)时，分别试一楼地毯、二楼和露台木板。暂停或切换活动期间，等 `requestWalk()` 成功、播放恢复且 `actors.activity` 与 `view.world.mode` 一致再走。拖动、双击、载入失败或隐藏画布后都不应误走。

单击沙发、床、书桌、灶台和泳池应先显示动作菜单，其他遮挡提示换落点。对照两种形象检查用电脑、小憩、画画的位置及游泳水线。选「逛菜园」应看到种植箱，逐格点编号核对「生活」选区，切换到花园公寓核对作物进度。
