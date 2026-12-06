# RVC 翻唱能力包

命令行工具：输入本地音频与 RVC 模型，输出转换后的音频。加 `--keep-bgm` 时先分离人声/伴奏，只转换人声，再混回原伴奏。不加时直接转换输入音轨，输入为整曲就会连伴奏一起处理。

本目录在 Git 仓库内，不随 npm 插件包安装。仅 Dv5 试用模型的权重和索引通过 Git LFS 提供，见[模型说明](voice-models/README.md)；其他模型、曲库和全部运行环境需用户自行准备。机器人接入、模型选择与 PC 网关接口见[语音唱歌配置](../../docs/定制-语音唱歌与侧车.md)。

## 目录与依赖

```text
singing-pack/
  install.bat / install.sh
  python/rvc-infer.py
  python/pitch_guard.py
  voice-models/<模型ID>/model.json、权重、索引
  songs/                         用户自备原曲
  out/                           本地输出，不入库
```

建议使用 Python 3.10，并准备与硬件匹配的 torch；CUDA 是否可用需在实际环境确认。`install` 安装 `rvc-python` 与 `imageio-ffmpeg`，后者可提供 ffmpeg；已有可用环境不必重装或升级。

新环境安装：

```bat
install.bat
rem 无 CUDA 时：install.bat --torch-cpu
```

Linux/macOS 使用 `bash install.sh`，无 CUDA 时加 `--torch-cpu`。安装脚本只准备基础依赖：`--keep-bgm` 还需要用户自行准备 Demucs 及分离权重；自动音高复核需要现有环境中的 torchcrepe、NumPy 等依赖。Demucs 默认模型是 `htdemucs_ft`，可用环境变量 `RVC_DEMUCS_MODEL` 指定其他已准备好的模型。

## 环境检查与转换

在能力包目录执行，Windows 示例：

```bat
.venv\Scripts\python.exe python\rvc-infer.py info
.venv\Scripts\python.exe python\rvc-infer.py infer ^
  -m "voice-models/dv5/Dv5.pth" ^
  --index "voice-models/dv5/Dv5.index" ^
  -i "songs/example.mp3" -o "out/example-dv5.mp3" ^
  --keep-bgm --pitch 4 --pitch-guard auto --device cuda:0
```

Linux/macOS 将解释器换成 `.venv/bin/python`，续行符换成 `\`。CPU 直接调用请显式写 `--device cpu`。变调需要按模型和歌曲选择，示例的 `4` 是 Dv5 预设，不是通用音域上限。

`info` 输出格式化 JSON，仅检查 RVC、torch、ffmpeg 等基础依赖，不验证模型文件、Demucs 或完整推理链路。`infer` 的 stdout 最后一行是结果 JSON，进程集成时设置 `PYTHONUTF8=1` 并留足任务超时。

| 参数 | 默认 | 用途 |
|---|---|---|
| `-m/--model`、`-i/--input`、`-o/--output` | 必填 | 权重、输入、输出路径 |
| `--index` | 空 | 与权重匹配的检索索引，不要求同名 |
| `--device` | 自动 | 显式指定 `cuda:0` 或 `cpu` |
| `--version`、`--f0-method` | v2、rmvpe | 模型版本与音高提取方法 |
| `--pitch` | 0 | 整体变调，单位半音 |
| `--auto-pitch`、`--pitch-target-hz` | 关、220 | 按输入音域估算八度补调；得到补调值时替代手动 pitch |
| `--index-ratio`、`--rms-mix-rate`、`--protect` | 0.75、0.25、0.33 | 检索、音量包络与清辅音保护 |
| `--keep-bgm` | 关 | 分离人声、转换后混回伴奏 |
| `--vocal-gain`、`--inst-gain` | 1.0、0.9 | 混音时的人声与伴奏增益 |
| `--pitch-guard` | original | `auto` 自动防错 / `original` 原始 |
| `--pitch-cache` | 输出旁 `.pitch-cache` | 可指定共用音高缓存 |
| `--ffmpeg` | 自动寻找 | 显式指定 ffmpeg |

CLI 直接接受任意合法模型路径，不自动读取 `model.json`；机器人模型菜单读取独立目录清单，并将其参数传给计算端。

## 自动防错与缓存

自动模式保留 RMVPE 主分析，对疑点用已有 torchcrepe 局部复核，有证据才修正错音和短暂起音断点。不按歌名或歌词修补，不将整曲量化音阶或统一平滑。它与 `--auto-pitch` 的整体音域调整不同。

`rvc-infer.py` 与 [pitch_guard.py](python/pitch_guard.py) 必须一起部署。CLI 默认 `original`，机器人默认 `auto`；自动复核要求 `--f0-method rmvpe`，其他方法会返回 `skipped`。基础分析缓存可跨音色和变调复用，变调最终只应用一次。

输出旁还可能生成 `.sep-cache`（分轨缓存）与 `.rvc-tmp`（中间音频）。这些是本机运行产物，不是模型或运行环境。

## 判断结果与排错

- `ok:true`、有效的 `output` 和非空文件表示转换产物已写出；实际音色与音质仍需听辨。
- 需要伴奏时检查 `keepBgm.mixed` 和日志。分离失败会退回整轨直转，混音失败会退回转换后的人声；仅凭 `ok:true` 不能声称完整带伴奏流程成功。
- 自动检查完成须看 `pitchGuard.status` 为 `checked` / `repaired`；`fallback` / `skipped` 要读原因。复核失败保留原始曲线，应保留原始模式作对照。
- 显存不足会尝试清理重试、再退 CPU；耗时依硬件、输入和缓存变化，不承诺固定速度。
- 破音可能来自音高误判、叠唱、分离残留或模型音域。先比较原始/自动模式和合理变调，不套用固定半音上限。

模型与歌曲的使用、分发许可应分别确认；本仓库的代码许可不替代模型及歌曲本身的许可。
