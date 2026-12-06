# RVC 模型与目录

Git 仓库仅提供 `dv5/Dv5.pth` 与 `dv5/Dv5.index`，使用 Git LFS 存放，附有 `model.json` 推理预设。

**Dv5 由仓库维护者独立训练，仅作为试用模型提供，效果不佳。** 不满意可以自行训练，或寻找效果更好的兼容 RVC 模型替换；内置预设也仅供试用参考。

Python、torch、RVC、Demucs 等环境不提供，需用户自行配置。其他模型（包括 seed200-yu01、feiyu-w61）不在仓库内，需自行取得并配置，不能与 Dv5 权重或索引混用。

## 获取 Dv5

安装 Git LFS 后，在仓库目录执行：

```bash
git lfs install
git lfs pull --include="tools/singing-pack/voice-models/dv5/*"
git lfs ls-files
```

确认取得实际二进制文件，而不是内容以 `version https://git-lfs.github.com/spec/v1` 开头的文本指针。Dv5 权重为 55,186,609 字节，索引为 175,473,899 字节；SHA-256 记录在 [dv5/model.json](dv5/model.json)。npm 插件安装包不包含本能力包及模型，使用时将整个 Dv5 子目录放入实际计算端的 `voice-models/`。

## 独立配置其他模型

每个模型一个子目录，保留各自权重、匹配索引和清单：

```text
voice-models/
  dv5/
    model.json
    Dv5.pth
    Dv5.index
  sample-voice/
    model.json
    voice.pth
    voice.index
```

清单示例：

```json
{
  "id": "sample-voice",
  "name": "示例音色",
  "version": "1",
  "model": "voice.pth",
  "index": "voice.index",
  "defaults": { "ttsPitch": 0, "singPitch": 0 },
  "inference": {
    "version": "v2",
    "f0_method": "rmvpe",
    "index_rate": 0.3,
    "rms_mix_rate": 1.0,
    "protect": 0.33
  }
}
```

本地模型菜单要求 `id` 与目录名一致，权重及索引均为该目录内已存在的文件；不完整目录不列为可用模型。文件无需同名，但索引必须与权重匹配。CLI 可直接指定模型/索引路径，不解析清单，索引可不传。

除明确列出的两个 Dv5 文件外，`.pth` / `.index` 默认被 Git 忽略。模型环境、曲库、实例配置与凭据不能随模型提交。接入方法见[能力包](../README.md)和[机器人配置](../../../docs/定制-语音唱歌与侧车.md)。
