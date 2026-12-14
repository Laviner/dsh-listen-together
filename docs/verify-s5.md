# s5 本机验证记录（2026-12-15）

环境：Windows 11（10.0.26300），系统默认端点 SAMSUNG (NVIDIA High Definition Audio) 回环 48 kHz / 8 ch，DSH 0.3.0-rc.1，Python 3.15.2 + pyaudiowpatch 0.2.12.9。

## 单测

`node test/smoke.mjs`：23 tests / 23 pass。

- 模型门控：目录声明 `inputModalities` 带 `audio` 时即使 id 不命中正则也走音频（`model_catalog_audio`，antigravity 用 `path`）；目录明确声明 `text` 时正则可以命中也不给音频（`model_catalog_no_audio`）；目录缺答案时才用 `audioModelPatterns` 兜底（`gemini-4-pro`、`k2-future`、`astra-voice` 命中，`deepseek-v4.1-flash` 与空 id 不命中）；caption 路由的输出里没有 `.wav` 路径。
- 每轮提示：`agent/pre-step` 注入一行在用户消息之前，同一行不重复；`injectHintOnListen: false` 时不注入。
- 伴听循环：`agent/turn-stopping` 时歌还在放才 `agent.steer(...)`，消息源 `plugin:listen-together:continuous`，文本带续听次数；`continuous: false` 永不 steer；暂停（`active: false`）清零计数且不 steer；达到 `continuousMaxSteers` 停止；`signal.aborted` 不 steer；`attachAudio` 走附件通道。

## 真机实测

### Apple Music（系统当前会话）

- 播放中抓 5 秒：`ok: true`，曲目 `妈妈 - 邱比 — 大放`，`source: smtc`，端点 `peak 0.4378`。
- 产物：`clip-20261215-032404-558404.wav`，960,044 B / 960,000 B 数据，48 kHz / 2 ch / 16-bit PCM，峰值比 0.513，1536 kbps。
- 首次调用缓冲还没积累时，`captureSnapshot` 会在 `requestTimeoutMs` 内等缓冲到 1.5 秒，再按已有秒数切片并在文本里说明「缓冲只有 X 秒，先切最近 N 秒」；这次 5.6 秒等待后直接切满 5 秒。

### 浏览器真实播放（Chrome，屏幕外窗口，播放 evidence 里那段 48 kHz 立体声实例样本）

- 同时有 Apple Music 在放时，`smtc_now.ps1 -ExpectTitle 'LT Browser Real'` 返回该 Chrome 会话：`active: true, source: smtc, title: LT Browser Real, artist: Evidence, status: playing`。
- 不带过滤时 OS 的「当前会话」是 Apple Music 的 `妈妈`，说明 `GetCurrentSession` 只取系统当前那一条，多会话并存时由标题过滤选择。
- 浏览器在放时 `captureSnapshot(5)` 同样拿到 `ok: true` 与 960,000 B WAV（峰值含当时 Apple Music 的混音 0.4201）。

### 独占 / Atmos 旁路

本机不能为了测试再次独占端点（会把 Dolby Access 链路抢走，用户就没声了）。该路径沿用阶段一的通用错误语义：`audio_ring.py --probe` 打不开默认回环时返回 `ok:false, error:'device_unavailable'`；HTTP 层 503 `audio_unavailable` + `audio_unavailable_reason`；由 `g-py-selftest` 的 `--simulate-device-error device_unavailable` 钩子验证，证据里标注为模拟。实测中默认回环在正常共享模式下可稳定打开。

## 门

`audit_check`（dsh-listen-together）：6/6 PASS。
