# @local/dsh-listen-together

让 DSH 跟你一起听歌。一个 DSH 主机插件，只暴露一个工具 `listen_now`。

Windows 上把默认输出设备的回环音频按设备原生格式（默认 48 kHz 立体声 PCM16，不重采样、不再压成 16 kHz）抓进 30 秒环形缓冲，取最近 20 秒直接写 WAV；曲目信息先查 SMTC（Apple Music、Spotify、Chrome/Edge 网页播放等），查不到再退回播放器窗口标题（网易云音乐、QQ 音乐桌面版）。

```
用户：最近在听什么？
DSH： listen_now → 曲目 + 20 秒 WAV → 直接说出歌名、歌手，以及这段音乐的节奏和情绪
```

## 要求

- Windows 10 或 11。XP/Vista/7/8 不支持：SMTC 和 WASAPI Loopback 都是 Win10 起的 API。
- DSH 0.2.x（`ctx.tools` / `ctx.attachments` / `ctx.on` 的 `agent/pre-step` 与 `agent/turn-stopping` 钩子）。
- Python 3.9+，装 `pyaudiowpatch` 和 `numpy`。没有则只用曲目识别，音频功能返回明确的不可用原因。
- 系统自带 Windows PowerShell 5.1 即可，不需要 PowerShell 7。

## 安装

```powershell
# 在 DSH profile 的 package.json 里加一行 link
"@local/dsh-listen-together": "link:C:/path/to/dsh-listen-together"
```

再把 `@local/dsh-listen-together` 加进 `dsh.profile.bundles`，重启 DSH。

重启后 `listen_now` 出现，`injectHintOnListen` 默认开启，每轮带一行当前曲目。

## 配置

| 键 | 默认 | 作用 |
| --- | --- | --- |
| `enabled` | `true` | 关掉等于没装 |
| `pythonPath` | `''` | 指定解释器；空则依次探 `DSH_LISTEN_PYTHON`、`python`、`py -3`（不再扫描安装目录） |
| `port` | `38651` | 采集服务端口，只绑 127.0.0.1 |
| `bufferSeconds` | `30` | 环形缓冲长度 |
| `defaultSeconds` / `minSeconds` / `maxSeconds` | `20` / `5` / `30` | `listen` 切片长度 |
| `audioModelPatterns` | `['^gemini-', 'astra', 'audio', '^kimi-', '^k[0-9]']` | 目录缺省时用来解释「像音频模型但路由读不了」的原因；reader 路由不看它 |
| `audioReadProviders` | `['antigravity']` | 具备二进制音频读取能力的路由白名单；这是当前唯一能把 WAV 送进模型的通道 |
| `attachAudio` | `false` | 命中路由时把 WAV 也写进 `ctx.attachments` |
| `injectHintOnListen` | `true` | 每轮注入一行曲目（60 秒缓存，同一行不重复） |
| `fallbackMic` | `false` | 回环打不开时退麦克风，并标 `source=mic_fallback` |
| `requestTimeoutMs` | `4000` | `/snapshot` 等本机请求超时 |

续听没有全局开关：`continuous` 由会话通过工具参数启动，按会话隔离。

## 工具

`listen_now` 沿用 rev 11 的公开签名：

| 参数 | 取值 | 默认 |
| --- | --- | --- |
| `action` | `listen` / `stop` / `status` | 必填 |
| `mode` | `once` / `continuous` | `once` |
| `seconds` | 5–30 | 20 |
| `interval_s` | 15–60（仅 `continuous`） | 25 |
| `max_rounds` | 1–50（仅 `continuous`） | 8 |

- `action=listen`：能识别曲目就返回曲目和进度；路由是 reader 路由（`provider` 在 `audioReadProviders` 里）时切最近 N 秒 WAV，返回 `mode: path`、`audio.path`、体积、时长和电平；其余路由只回曲目文字并说明原因，采集服务不会启动。
- `action=listen` + `mode=continuous`：在 `once` 的行为之后再为**当前会话**装上一个续听循环——只有这一轮的模型路由真的能听音频、且这次拿到了有效音频才会装上；路由不够格时附带 `continuous: null` 不装。若本会话已有一个进行中的循环，再带 `mode=continuous` 调 `listen` 只是**取下一段**：沿用同一个会话循环、累计轮数、间隔与上限，不会拆掉或重置。达到 `max_rounds` 后该会话的循环标为 `exhausted`，后续再带 `mode=continuous` 的取片仍会返回这次的切片，但不会新开循环；要重新开始得先 `action=stop`（或显式 `mode=once` 清掉记录，再重新 `continuous`）。
- `action=listen`（`mode=once`，默认）：显式单次取片，仍是“一次就停”——会拆掉本会话先前装上的循环。
- `action=stop`：拆除当前会话的续听循环（等待中立刻放行，`exhausted` 记录一并清掉）并停掉采集服务。
- `action=status`：返回当前 track、本会话续听状态（`armed` / `rounds` / `max_rounds` / `interval_s` / `seconds`）和服务是否在跑。

`injectHintOnListen` 开启时，每轮对话前注入一行 `现在在放：歌名 - 歌手`（曲目缓存 60 秒，不重复注入同一行）。注入走 `agent/pre-step` 的用户消息，不动 system prompt。

续听状态机是**会话级**的：每个 agent 对象各自记 `armed / rounds / maxRounds / intervalMs`，不存在跨会话共享的全局计数。`agent/turn-stopping` 到来时若本会话有已启动的循环：

1. 没启动、已到 `max_rounds`、正在播放的会话不存在、或 inbox 里已有用户待处理消息 → 不 steer。
2. 否则等 `interval_s`：每 1.5 秒重读一次曲目（不进 60 秒提示缓存），检测到歌名或歌手变了就提前唤醒。
3. 等到点后再确认一次仍在播放、期间没有用户消息、循环未被 `stop` / abort 取消、轮数未到上限，才 `agent.steer(...)` 一条续听消息，`rounds += 1`。这条消息点名了可执行的取片方式：`listen_now（action: listen，mode: continuous，seconds: <本轮秒数>）`——模型照做只会拿下一段 WAV，不会拆循环、不会把 `rounds` 归零；到 `max_rounds` 的那次 steer 之后循环标 `exhausted`（`armed: false`），下一轮边界不再 steer，后续取片也不再新开循环。
4. 等待中收到 `stop`、abort、暂停或用户消息 → 立刻拆掉循环并放行，绝不再 steer。模型开始新一轮 step 时若新消息来自用户（`agent/pre-step` 的 user 消息），同样拆掉该会话的循环；`mode=once` 的调用也会结束本会话先前装上的循环。

## 音频怎么送到模型

先说清约束：DSH 的模型模态表只有 `text` 和 `image`（0.3.0-rc.1 的 `ModelModalityMap` 依然如此），没有 `audio`；`ctx.attachments` 存的 WAV 进到上下文也只是可以用文件工具读的路径，不会变成音频输入。能不能真正“听”，取决于宿主路由后面有没有一个能读二进制音频的读取通道。插件不假装能，按下面的顺序判定：

- 唯一能听的通道是 reader 路由：`provider` 在 `audioReadProviders` 里（默认只有 `antigravity`，即 dsh-agy-link 内置的 `read_file`，它能把 WAV 直接读进 Gemini）。对这些路由 `listen_now` 返回 `mode: path`，给出 `%TEMP%` 绝对路径和提示，模型用自己的 `read_file` 打开即可听到内容。
- 如果未来 DSH 目录真的声明了 `audio`（`ctx.llm.resolveModelInfo(provider, model).inputModalities` 含 `audio`）且路由可读文件，返回 `mode: audio`。
- 其余路由：只返回曲目和进度（`mode: caption`），`audio: null`，`delivery.reason` 写明是模型不支持（`model_catalog_no_audio` / `unrecognized_model`）还是路由读不了（`route_cannot_read_audio`），且不启动采集服务。

## 明确的边界

- 设备被播放器独占、走 Dolby Atmos 硬件旁路，或者其他原因导致回环打不开时，这些情况在 WASAPI 里都只回 `-9996 Invalid device`，分不清具体原因。服务统一返回 `audio_unavailable_reason: device_unavailable`，不猜是 Atmos 还是独占，也不会拿静音文件充数。配了 `fallbackMic: true` 才切麦克风，并标 `source=mic_fallback`。
- 只抓默认输出设备。多声卡、虚拟声卡（VB-Cable 之类）要先把目标设备设成默认。
- 受 DRM 保护的流（部分流媒体）回环可能是静音，这是系统行为。
- 切片写 `%TEMP%/dsh-listen-together/`，只留最近 3 个，不写工作区。
- 端口只绑 `127.0.0.1`，不出本机；不上传任何音频。

## 采集服务

插件按需拉起一个 detached 子进程，只绑 `127.0.0.1`：

```powershell
python scripts/audio_ring.py --service --port 38651 --buffer-seconds 30
```

| 端点 | 作用 |
| --- | --- |
| `GET /status` | 缓冲秒数、最近 1 秒 RMS/峰值（dBFS 与 0–1 比值）、静音秒数、降级原因 |
| `GET /snapshot?seconds=20[&rate=44100][&channels=1]` | 切出最近 N 秒（5–30）WAV，默认设备采样率与立体声；返回路径、体积、时长、电平 |
| `GET /stop` | 停止服务 |

`/snapshot` 只在真的抓到声音时落盘：

| 情况 | 响应 | 文件 |
| --- | --- | --- |
| 正常 | 200，带 `path`、`bytes`、`peak` | 写 |
| 缓冲不足 1 秒 | 409 `buffer_too_short` | 不写 |
| 最近 1 秒静音 | 409 `silent_stream` | 不写 |
| 设备不可用（独占等） | 503 `audio_unavailable` + `audio_unavailable_reason: device_unavailable` | 不写 |

`--probe` 打开一次默认回环设备并报告设备与电平，用来排查「有声音但抓不到」。`--self-test` 不需要声卡，覆盖环形缓冲、重采样、声道对选择、错误分类和切片清理。`--simulate-silence` 和 `--simulate-device-error` 是给门用的测试钩子：本机常驻播放音乐，静音混音制造不出来；独占会打断 Dolby Access 链路，也只验证响应契约，不碰硬件。

回环端点空闲时不产生回调，所以刚启动的几秒 `buffered_sec` 是 0；有声音播放后开始累积。

## 结构

```
index.js              DSH 主机插件：工具、每轮提示与 turn-stopping 续听、模型模态门控、Python 探测、投递策略
scripts/smtc_now.ps1  PowerShell 5.1：SMTC 优先 + 窗口标题兜底
scripts/audio_ring.py WASAPI 回环 → 设备原生格式环形缓冲（48 kHz / 8 ch 端点）→ 默认 48 kHz 立体声 WAV 切片
test/smoke.mjs        单元 + 契约测试
test/browser-player.html  真实浏览器媒体会话（Media Session + 本地音源），门用
test/browser-helpers.mjs  起 Chrome/Edge 与本地 HTTP 音源，屏幕外窗口
docs/phase1-evidence.md   阶段一实机证据（OS、播放器、原始 JSON 与耗时）
```

## 开发

```powershell
node --check index.js
node test/smoke.mjs
node test/check-smtc-selftest.mjs   # 真跑 powershell.exe：自检、当前真实播放、强制窗口分支、标题过滤、耗时
node test/check-audio-ring.mjs      # 真开回环：当前真实播放切片、WAV 头/码率、电平、静音钩子、设备错误钩子
python scripts/audio_ring.py --self-test
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/smtc_now.ps1
```

两道硬件门都**不合成、不播放测试音**，只观测机器此刻真实在放的声音：SMTC 门读取当前真实播放会话（SMTC 优先，其次窗口标题），并验证 `-ForceWindow` 与 `-ExpectTitle` 两条契约分支；音频门直接对默认端点里正在渲染的音乐切片，校验 44.1 kHz 下限、320 kbps 下限与 48 kHz 立体声默认契约。跑门之前系统里要有可听的声音，否则音频门会以「no audible playback」明确失败。静音与设备失败用 `--simulate-silence`、`--simulate-device-error` 两个钩子走真实 HTTP 处理器，证据里单独标注「钩子」。两门串行跑（同一输出端点），单次 30–60 秒，`audit.json` 给到 180 秒超时。

窗口回退那条会在屏幕外开一个无任务的播放窗口，浏览器的 `--app` 窗口也在屏幕外，全程不弹对话框，不用 nohup 也看不到窗口。

`smtc_now.ps1` 正常输出一行 JSON：`active`、`source`（`smtc`/`window`/`none`）、`app`、`title`、`artist`、`album`、`status`、`position_sec`、`duration_sec`、`confidence`。没在播放时输出 `{"active":false,...}` 并带 `audio_unavailable_reason`，退出码仍是 0。

## 许可

MIT
