# s6 端到端验收：desktop profile 接入与真机听歌

日期：2026-12-15。验收路由：`antigravity/gemini-4-hydrogen`（dsh-agy-link CLI 会话）。

## 安装与生效

- 安装方式：`plugin_manager install_bundle` 以绝对路径安装，profile 里落成 link：
  - `C:\Users\vSKR\.dsh\profiles\desktop\package.json` 依赖 `"@local/dsh-listen-together": "link:C:/Users/vSKR/Documents/deepseek-harness/default-workspace/dsh-listen-together"`，bundle 列表 45 项含 `@local/dsh-listen-together`。
  - 文件合法 JSON、无 BOM；`cordis.patch.yml` 未改、无 BOM。
- 生效：`plugin_manager set_plugin include:listen-together` 返回 `application: applied`，热重载即时可用；正式重启 DSH 后配置仍在 profile 里，`listen_now` 照常出现。
- 提示层验证：安装后每轮出现 `现在在放：<歌名> - <歌手>`（`injectHintOnListen` 默认开）。

## 真机听歌记录

子代理 `hear-test-1`（provider antigravity，model gemini-4-hydrogen）执行 `listen_now`（`action=listen`、`mode=once`、`seconds=20`）：

- 返回值：`ok: true`、`mode: path`、`delivery.reason: route_reader`。
- 曲目：`Salvatore — Lana Del Rey`，`AppleInc.AppleMusicWin_nzyj5cx40ttqa!App`，进度 3:22/4:41，`source: smtc`，`confidence: high`。
- 音频：20 秒 WAV，`bytes: 3840000`（960000 采样/声道，48 kHz、16-bit、立体声，2 声道），`peak: 0.3430`。
- 路径：`C:\Users\vSKR\AppData\Local\Temp\dsh-win-bash-262024-90f44245\dsh-listen-together\clip-20261215-043940-558404.wav`。

模型用其自带 `read_file` 打开该 WAV 后描述：

- 女声独唱与和声，英语；听到歌词片段 "I was so wrong not to care... tangerine dreams... Catch me if you can, working on my tan..."。
- 伴奏以弦乐铺底、慢速鼓点与低音贝斯为主，空间混响重；节奏偏慢，风格 Dream Pop / Baroque Pop，情绪慵懒忧郁。

结论：`listen_now` → `mode: path` → 模型 `read_file` 听取音频，歌名、人声与 20 秒片段内容均对得上，端到端听歌验收通过。

## 为什么是 path 而不是 audio

DSH 0.3.0-rc.1 的 `ModelModalityMap` 只有 `text` 和 `image`；dsh-agy-link 也把每个模型声明为 `inputModalities: ['text','image']`。宿主层没有音频模态，catalog-audio 分支在这版永远为假。当前唯一能听的是 reader 路由：插件给绝对路径，模型用自己的二进制读取工具打开。`audioReadProviders` 白名单控制这个通道，默认只有 `antigravity`。

## 复验命令

```bash
node --test test/smoke.mjs                 # 33/33
node test/check-smtc-selftest.mjs          # 本机 SMTC 自检 + 兜底窗口 + 计时
node test/check-audio-ring.mjs             # 本机采集服务 + /snapshot + 设备失败
```
