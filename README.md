# @local/dsh-listen-together

让 DSH 跟你一起听歌。一个 DSH 主机插件，只暴露一个工具 `listen_now`。

Windows 上把默认输出设备的回环音频抓进 30 秒环形缓冲，取最近 20 秒压成 16 kHz PCM16 WAV；曲目信息先查 SMTC（Apple Music、Spotify、Chrome/Edge 网页播放等），查不到再退回播放器窗口标题（网易云音乐、QQ 音乐桌面版）。

```
用户：最近在听什么？
DSH： listen_now → 曲目 + 20 秒 WAV → 直接说出歌名、歌手，以及这段音乐的节奏和情绪
```

## 要求

- Windows 10 或 11。XP/Vista/7/8 不支持：SMTC 和 WASAPI Loopback 都是 Win10 起的 API。
- DSH 0.2.x（`ctx.tools` / `ctx.commands` / `ctx.attachments`）。
- Python 3.9+，装 `pyaudiowpatch` 和 `numpy`。没有则只用曲目识别，音频功能返回明确的不可用原因。
- 系统自带 Windows PowerShell 5.1 即可，不需要 PowerShell 7。

## 安装

```powershell
# 在 DSH profile 的 package.json 里加一行 link
"@local/dsh-listen-together": "link:C:/path/to/dsh-listen-together"
```

再把 `@local/dsh-listen-together` 加进 `dsh.profile.bundles`，重启 DSH。

重启后 `listen_now` 出现，`/listen on` 开启每轮轻量提示。

## 工具与命令

`listen_now` 只有一个参数组合：

| 参数 | 取值 | 默认 |
| --- | --- | --- |
| `action` | `snapshot` / `start` / `stop` / `status` | `snapshot` |
| `seconds` | 5–30 | 20 |

- `snapshot`：返回曲目、进度，以及刚过去的 N 秒 WAV 路径。
- `start` / `stop`：启停后台采集进程（首次 `snapshot` 会自动启动）。
- `status`：服务是否在跑、缓冲里有多少秒、最近一秒的电平。

`/listen on` 开启后，每轮对话前面注入一行当前曲目和缓冲状态；`/listen off` 关掉，零 token；`/listen status` 查状态。

## 音频怎么送到模型

同一份 16 kHz 单声道 PCM16 WAV，按通道分别投递：

- `dsh-agy-link`：返回 `%TEMP%` 里的绝对路径，交给它内置的 `read_file`。
- 官方 API、中转站、`dsh-codex-subscription` 3.3.1+：同时写入 `ctx.attachments` 拿 durable 文件引用，走附件透传。
- 路由不支持音频输入：只返回曲目和进度，不给 base64，理由写在返回文本里。

模型是否支持音频输入由模型目录的 `audio` 模态声明决定，其次才是可配的正则。默认正则覆盖 `^gemini-`、`astra`、`audio`、`^kimi-`、`^k[0-9]`，新模型只要 id 命中就能用，不用改代码。

## 明确的边界

- Dolby Atmos 走硬件旁路、或播放器开了 WASAPI 独占时，回环抓到的可能是静音流。检测到这种设备错误会返回 `audio_unavailable_reason`（`atmos_bypass` 或 `exclusive_mode`），不会拿静音文件充数。配了 `fallbackMic: true` 才切麦克风，并标 `source=mic_fallback`。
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
| `GET /status` | 缓冲秒数、最近 1 秒 RMS/峰值 dBFS、静音秒数、降级原因 |
| `GET /snapshot?seconds=20` | 切出最近 N 秒（5–30）WAV，返回路径、时长、电平 |
| `GET /stop` | 停止服务 |

`--probe` 打开一次默认回环设备并报告设备与电平，用来排查「有声音但抓不到」。`--self-test` 不需要声卡，覆盖环形缓冲、重采样、声道对选择、错误分类和切片清理。

回环端点空闲时不产生回调，所以刚启动的几秒 `buffered_sec` 是 0，`/snapshot` 返回 409 `buffer_too_short`；有声音播放后开始累积。

## 结构

```
index.js              DSH 主机插件：工具、/listen、Python 探测、投递策略
scripts/smtc_now.ps1  PowerShell 5.1：SMTC 优先 + 窗口标题兜底
scripts/audio_ring.py WASAPI 回环 → 16 kHz 环形缓冲 → WAV 切片
test/smoke.mjs        单元 + 契约测试
```

## 开发

```powershell
node --check index.js
node test/smoke.mjs
node test/check-smtc-selftest.mjs
python scripts/audio_ring.py --self-test
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/smtc_now.ps1
```

`smtc_now.ps1` 正常输出一行 JSON：`active`、`source`（`smtc`/`window`/`none`）、`app`、`title`、`artist`、`album`、`status`、`position_sec`、`duration_sec`、`confidence`。没在播放时输出 `{"active":false,...}` 并带 `audio_unavailable_reason`，退出码仍是 0。

## 许可

MIT
