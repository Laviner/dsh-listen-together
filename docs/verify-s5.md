# s5 本机验证记录（rev 11 历史；当前规则见 s6）

本文记录 rev 11 的实跑与门控原文。rev 12 起投递规则已改成「reader 路由直接给 WAV 路径」，当前行为以 `docs/s6-profile-e2e.md` 与 README 为准；下文「能力门控」一节保留原文作为历史。

环境：Windows 11（10.0.26300），系统默认端点 SAMSUNG (NVIDIA High Definition Audio) 回环 48 kHz / 8 ch，DSH 0.3.0-rc.1，Python 3.15.2 + pyaudiowpatch 0.2.12.9。

## 单测

`PYTHON=<解释器路径> node --test test/smoke.mjs`：**33 tests / 33 pass**。

- 公开工具 schema：`action: listen|stop|status`、`mode: once|continuous`、`seconds 5..30`、`interval_s 15..60`、`max_rounds 1..50`，`required: ['action']`，`additionalProperties: false`。配置里不再有 `continuous` / `continuousMaxSteers`。
- 能力门控：`audioReadProviders` 默认 `['antigravity']`；`planDelivery` 要求“模型接受音频输入（目录 `inputModalities` 优先，缺答案才看 `audioModelPatterns`）且路由可读二进制音频”同时成立才给 `audio/path`。id 命中正则但路由不在白名单（如 `openai/gemini-4-neon`）→ `mode: caption`、`reason: route_cannot_read_audio`、`audio: null`、无路径泄露；工具级用例同时断言 `captureFn` 只收到 `wantAudio: false` 且不装续听循环。
- 会话级续听状态机（`armContinuousSession` / `attachContinuous` / `disarmSession`，每个 agent 对象一份）：
  - 未通过工具启动 continuous 的会话永不 steer；
  - 启动后等 `interval_s` 才 steer，一条 `plugin:listen-together:continuous` 消息，带“第 n/max 轮”、歌名歌手，`rounds` 递增；
  - 等待中歌名或歌手变化（切歌）→ 提前唤醒，4000 ms 间隔的用例在 1 s 内完成（实际约 30 ms）；
  - 等待中暂停（`active:false`）→ 拆循环不 steer；
  - inbox 有用户消息（`nextTurn`/`nextStep` 中 `source.kind === 'user'`）→ 拆循环不 steer；
  - `action=stop`（公共工具）在等待中调用 → 等待立刻结束、不 steer、返回 `disarmed: true`；
  - abort 信号在等待中置位 → 拆循环不 steer；
  - `max_rounds: 2` → 两轮后循环标 `exhausted`（`armed: false`），第三次 turn-stopping 不再 steer；另一会话独立起自己的循环；
  - **公开工具 + turn-stopping 联动回归**：同一 agent 下从 `listen_now({action:'listen', mode:'continuous', seconds:10, interval_s:15, max_rounds:2})` 启动（测试里只把时钟调快），每次 turn-stopping 产生一条 steer，模型按 steer 文案里的 `listen_now action: listen, mode: continuous, seconds: 10` 实际调用公开工具取片：第一次取片后仍是同一 session 对象、`armed: true`、`rounds: 1`（未重置）；第二次 steer 后 `rounds: 2`、`exhausted: true`、`armed: false`，随后按提示取片仍拿到自己的切片但不会重开循环；再调一次 turn-stopping 与再调一次 continuous 工具都不再 steer、`rounds` 仍为 2；`stop` 清掉 exhausted 记录后，新的 continuous 调用从 `rounds: 0` 重新开始；
  - 显式 `mode: once`（或不带 mode）仍会拆掉本会话正在进行的循环，而 `mode: continuous` 的取片不会；
  - 新一轮 pre-step 出现用户消息 → 该会话循环被拆；`mode=once` 调用也会结束本会话先前装上的循环；
  - 公共工具 `action=listen, mode=continuous` 回 `continuous: {armed, rounds, max_rounds, interval_s, seconds}`，`action=status` 能读回，`action=stop` 拆除。

## 正常工具路径真机实测（`test/real-listen-evidence.mjs`）

脚本直接调用插件注册的 `listen_now` 工具 `execute()`，路由由 `exec.agent.model.current()` 给出，采集走真实 `audio_ring.py` 服务；没有任何标题过滤或测试专用钩子。每个场景先跑“非白名单路由”负例，再跑“antigravity 路由”正例。

### Apple Music 单独播放（场景 `am`）

- 负例 `openai/gemini-4-neon`：`mode: caption`、`reason: route_cannot_read_audio`、`audio: null`、`service_started: false`，文本只有 `示例曲目 - 示例歌手 — 示例专辑（进度 2:56/4:55）` 与原因。
- 正例 `antigravity/gemini-4-neon`：`ok: true`、`mode: audio`、`delivery.reason: pattern_match`；曲目 `示例曲目 - 示例歌手 — 示例专辑`（`source: smtc, status: playing`）；WAV 960,044 B（数据 960,000 B）、48 kHz / 2 ch / 16-bit / 5.00 s、峰值比 **0.3754**。
- 证据：`evidence/rev11-am-2026-12-14-19-34-15.json`、`evidence/rev11-am-2026-12-14-19-34-15.wav`。

### Chrome 单独播放（场景 `chrome`）

- 先用 `test/smtc-control.ps1 -Action pause -Match AppleMusic` 通过 SMTC `TryPauseAsync` 停住 Apple Music，`smtc_now.ps1` 随即 `active:false, reason:no_playing_session`；之后才启动 Chrome（屏幕外、独立临时 profile、autoplay），页面是 `test/browser-player.html`。音源不再依赖被 git 忽略的 `evidence/*.wav`：脚本每次在临时目录生成 12 秒 440 Hz 测试音（`tone.wav`）并把页面一起拷过去托管，元数据 `title=LT Chrome Alone, artist=Local Evidence`。
- 负例：轨道 `LT Chrome Alone - Local Evidence`，`mode: caption`、`audio: null`、`service_started: false`。
- 正例：`ok: true`、`mode: path`（rev 12 起；rev 11 历史记录为 `audio`）；`track: LT Chrome Alone - Local Evidence`、`source: smtc`、`status: playing`、`app: Chrome.127.0.0.1_layer.html...`；WAV 960,044 B（数据 960,000 B）、48 kHz / 2 ch / 16-bit / 5.00 s、峰值比 **0.2903**。这份 WAV 回环到的是当时唯一在放的 Chrome，不混 Apple Music。
- 证据：`evidence/rev11-chrome-2026-12-14-19-34-26.json`、`evidence/rev11-chrome-2026-12-14-19-34-26.wav`；JSON 里的用户目录与临时路径已替换为 `%TEMP%\\…`，曲名歌手是占位符。
- 结束清理：按 profile 结束测试 Chrome、停采集服务、删除临时 profile；然后用 SMTC `TryPlayAsync` 恢复 Apple Music，`smtc-control.ps1 -Action status` 确认回到 `Playing`。

## 边界（沿用阶段一结论）

- 默认回环打不开（独占、Atmos 硬件旁路等）统一报 `audio_unavailable_reason: device_unavailable`，不猜原因、不写静音假文件；测试只用 `audio_ring.py --simulate-device-error device_unavailable` 钩子验证该语义，不为了测试去独占用户正在用的端点。
- 续听循环的真实 turn-stopping / steer 生命周期由导出的状态机函数在单测里覆盖；真机验证聚焦“工具正常路径返回的曲目与 WAV”。`injectHintOnListen` 的每轮一行提示仍默认开，与续听循环互不依赖。

## 门

`audit_check`（dsh-listen-together）：g-index-syntax、g-index-tests、g-ps-selftest、g-py-syntax、g-py-selftest、coverage 全量跑；最近一次见账本。
