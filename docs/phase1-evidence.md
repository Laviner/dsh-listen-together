# 阶段一实机证据

记录的是这台开发机上的原始输出。所有数字都是当场跑出来的，不是目标值。

## 环境

| 项 | 值 |
| --- | --- |
| OS | Windows NT 10.0.26300.0（Windows 11 24H2，build 26300.10248） |
| PowerShell | 5.1.26100.10248（`C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`） |
| 默认输出端点 | `SAMSUNG (NVIDIA High Definition Audio)`，共享回环 48000 Hz / 8 声道 |
| 真实播放器 | Chrome 158.0.8127.108，HTML5 `<audio>` + Media Session API（页面 `test/browser-player.html`），音源 440 Hz 正弦 WAV |
| Python | 3.15.2，numpy 2.5.4，pyaudiowpatch 0.2.12.9 |

本机没有 Windows 10，没有 Dolby Atmos 设备，网易云音乐已安装但未登录未播放，QQ 音乐未安装，Apple Music 未安装。证据只覆盖 Windows 11 + 浏览器网页播放 + 真实 WASAPI 独占；缺的部分在最后一节单列。

## 1. 真实浏览器媒体会话（SMTC 分支）

命令：`powershell -NoProfile -ExecutionPolicy Bypass -File scripts/smtc_now.ps1 -Trace`，Chrome 正在播放上面那个页面。

三次原始输出（`elapsed` 为整进程墙钟）：

```json
[
  {"elapsed": 586, "json": {"active": true, "source": "smtc", "app": "Chrome.127.0.0.1_layer.html.ltchromeeve2.Default", "app_id": "Chrome.127.0.0.1_layer.html.ltchromeeve2.Default", "title": "晴天", "artist": "周杰伦", "album": "叶惠美", "status": "playing", "position_sec": 0.093, "duration_sec": 40, "confidence": "high", "trace": [{"name": "smtc-init", "ms": 90}, {"name": "smtc-sessions", "ms": 96}, {"name": "smtc-done", "ms": 123}, {"name": "write", "ms": 124}]}},
  {"elapsed": 529, "json": {"active": true, "source": "smtc", "app": "Chrome.127.0.0.1_layer.html.ltchromeeve2.Default", "title": "晴天", "artist": "周杰伦", "status": "playing", "duration_sec": 40}},
  {"elapsed": 594, "json": {"active": true, "source": "smtc", "app": "Chrome.127.0.0.1_layer.html.ltchromeeve2.Default", "title": "晴天", "artist": "周杰伦", "status": "playing", "duration_sec": 40}}
]
```

门 `g-ps-selftest` 同一路径的断言（`node test/check-smtc-selftest.mjs`，2026-12-14 18:24）：

```json
{"ok": true, "evidence": {"browser": {"browser": "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe", "port": 38720, "elapsed": 572, "json": {"active": true, "source": "smtc", "title": "晴天", "artist": "周杰伦", "status": "playing"}}, "window": {"elapsed": 697, "json": {"source": "window", "title": "晴天", "artist": "周杰伦"}}, "idle": {"elapsed": 614, "json": {"active": false, "audio_unavailable_reason": "no_playing_session"}}}}
```

窗口回退（`test/play-tone.ps1` 屏幕外窗口，标题「晴天 - 周杰伦」）697 毫秒；空闲 614 毫秒、`active=false`。三条都在 800 毫秒预算内。

## 2. 真实回环切片（环形缓冲）

浏览器正在播放同一音源时，`GET /snapshot?seconds=5`：

```json
{"status": 200, "ms": 2.4, "body": {"path": "C:\\Users\\vSKR\\AppData\\Local\\Temp\\dsh-listen-together\\clip-20261214-181839-579464.wav", "seconds": 5.0, "bytes": 160000, "sample_rate": 16000, "channels": 1, "rms_dbfs": -12.12, "peak_dbfs": -8.73, "peak": 0.3662, "ok": true, "source": "loopback", "audio_unavailable_reason": null}}
```

落盘文件 160044 字节，头 `RIFF/WAVE`、PCM、1 声道、16000 Hz、16 bit、5 秒。

门 `g-py-selftest` 同一路径的断言（`node test/check-audio-ring.mjs`，2026-12-14 18:24）：

```json
{"ok": true, "evidence": {"snapshot": {"status": 200, "ms": 4, "body": {"bytes": 160000, "peak": 0.3662, "seconds": 5, "player": "Chrome media session"}}, "wav": {"riff": "RIFF", "wave": "WAVE", "format": 1, "channels": 1, "sampleRate": 16000, "bits": 16, "dataBytes": 160000, "totalBytes": 160044, "seconds": 5}}}
```

静音流：播放 amplitude=0 的 WAV 后 `/snapshot` 返回 409 `silent_stream`，不落文件。

## 3. 真实 WASAPI 独占（非模拟）

`test/hold-exclusive.ps1` 用 `IAudioClient::Initialize` 以 `AUDCLNT_SHAREMODE_EXCLUSIVE` 持有默认端点 16 秒，服务在这期间启动：

```json
{"holder": "{\"ok\":true,\"stage\":\"held\",\"seconds\":16,\"channels\":2,\"rate\":48000}"}
{"status": {"source": "none", "audio_unavailable_reason": "atmos_bypass", "buffered_sec": 0.0, "peak": 0.0}, "snapshot_http": 503, "snapshot_ms": 1, "error": "audio_unavailable", "new_clips": 0}
```

服务进程在独占释放后仍存活（`/status` 200）。

注意：WASAPI 对「设备被独占」和「Atmos 硬件旁路」返回同一个 `-9996 Invalid device`，服务端只能归到 `atmos_bypass` 这个原因上；两者的区别只能靠场景标注，错误码本身分不出来。这是实现限制，不是测试漏项。

## 4. 模拟路径（明确标注，不能替代实机）

`--simulate-device-error atmos_bypass` 只验证「设备错误 → 503 + 原因 + 不落文件 + 进程不死」的响应契约。本机没有 Atmos 设备，真实的 Atmos 旁路没有跑过。

## 5. 没有验证到的部分

- Windows 10：本机只有 Windows 11 26300。脚本只用 PS 5.1 + .NET Framework + WASAPI 共享回环，Win10 上是同一套 API，但没有实机跑过。
- Apple Music / 网易云 / QQ 音乐桌面端：一个都没实测。浏览器网页播放走的是同一条 SMTC 读取路径（系统媒体会话），但「某些客户端不报 SMTC 时窗口回退」只在本机用自建窗口验证过。
- 真实 Atmos 硬件旁路。
- 独占取证是「另一进程真实独占设备」，不是「播放器开独占播放音乐」。行为等价，报告里要写清楚。

## 复现

```powershell
# 1. 真浏览器 SMTC
test\browser-player.html 需要用本地 HTTP 服务打开（file:// 下 Chrome 不加载 audio）
python -m http.server 38720 --bind 127.0.0.1 --directory test
& "C:\Program Files\Google\Chrome\Application\chrome.exe" --no-first-run --autoplay-policy=no-user-gesture-required --app="http://127.0.0.1:38720/browser-player.html?src=lt_browser_tone.wav&title=%E6%99%B4%E5%A4%A9&artist=%E5%91%A8%E6%9D%B0%E4%BC%A6" --window-position=-30000,-30000 --window-size=200,120
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/smtc_now.ps1 -Trace

# 2. 真回环切片
python scripts/audio_ring.py --service --port 38651
# 浏览器继续播放时
curl "http://127.0.0.1:38651/snapshot?seconds=5"

# 3. 真实独占
powershell -NoProfile -ExecutionPolicy Bypass -File test/hold-exclusive.ps1 -HoldSeconds 16
python scripts/audio_ring.py --service --port 38652
curl "http://127.0.0.1:38652/status"
curl "http://127.0.0.1:38652/snapshot?seconds=5"

# 4. 两道门（串行）
node test/check-smtc-selftest.mjs
node test/check-audio-ring.mjs
```
