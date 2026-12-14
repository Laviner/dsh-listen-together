import assert from 'node:assert/strict'
import test from 'node:test'

import {
  apply,
  armContinuousSession,
  attachContinuous,
  attachTurnHint,
  captureSnapshot,
  composeSnapshot,
  continuousMessage,
  disarmSession,
  formatTrackLine,
  hintLine,
  listenNowTool,
  matchesAudioModel,
  normalizeConfig,
  parseSmtcOutput,
  planDelivery,
  pythonCandidates,
  requestJson,
  startCaptureService,
  stopCaptureService,
} from '../index.js'

test('defaults compile and clamp nothing', () => {
  const settings = normalizeConfig({})
  assert.equal(settings.port, 38651)
  assert.equal(settings.bufferSeconds, 30)
  assert.equal(settings.defaultSeconds, 20)
  assert.equal(settings.audioModelPatterns.length, 5)
  assert.ok(settings.audioModelPatterns.every((pattern) => pattern instanceof RegExp))
  assert.deepEqual(settings.audioReadProviders, ['antigravity'])
  assert.equal('continuous' in settings, false, 'continuous is armed per session through the tool, not by config')
})

test('unknown model ids can be added by pattern alone', () => {
  const settings = normalizeConfig({ audioModelPatterns: ['^gemini-4-', '^k[0-9]+'] })
  assert.ok(settings.audioModelPatterns.some((pattern) => pattern.test('gemini-4-hydrogen')))
  assert.ok(settings.audioModelPatterns.some((pattern) => pattern.test('k2.5-audio-preview')))
  assert.ok(!settings.audioModelPatterns.some((pattern) => pattern.test('gpt-6.3-astra')))
})

test('out-of-range values fail at load, not at first use', () => {
  assert.throws(() => normalizeConfig({ port: 80 }), /port/)
  assert.throws(() => normalizeConfig({ bufferSeconds: 0 }), /bufferSeconds/)
  assert.throws(() => normalizeConfig({ minSeconds: 30, maxSeconds: 10 }), /minSeconds/)
  assert.throws(() => normalizeConfig({ defaultSeconds: 99 }), /defaultSeconds/)
  assert.throws(() => normalizeConfig({ audioModelPatterns: ['('] }), /does not compile/)
  assert.throws(() => normalizeConfig({ audioModelPatterns: [] }), /non-empty/)
  assert.throws(() => normalizeConfig({ audioReadProviders: 'antigravity' }), /array/)
  assert.throws(() => normalizeConfig({ audioReadProviders: [''] }), /non-empty/)
})

test('python candidates put config first and dedupe', () => {
  const settings = normalizeConfig({ pythonPath: 'C:/custom/python.exe' })
  const list = pythonCandidates(settings, { DSH_LISTEN_PYTHON: 'C:/env/python.exe' })
  assert.equal(list[0].command, 'C:/custom/python.exe')
  assert.equal(list[1].command, 'C:/env/python.exe')
  const commands = list.map((item) => `${item.command} ${item.args.join(' ')}`.trim())
  assert.equal(new Set(commands).size, commands.length)
  assert.ok(commands.includes('py -3'))
})

test('smtc output tolerates console noise and takes the last record', () => {
  const out = [
    'XamlObjectReader warning: something',
    '{"active":true,"source":"smtc","title":"测试曲目","artist":"测试歌手","status":"playing","position_sec":134,"duration_sec":269}',
    '',
  ].join('\r\n')
  const track = parseSmtcOutput(out)
  assert.equal(track.title, '测试曲目')
  assert.equal(formatTrackLine(track), '测试曲目 - 测试歌手（进度 2:14/4:29）')
  assert.equal(formatTrackLine(parseSmtcOutput('{"active":false}')), '')
  assert.equal(parseSmtcOutput('garbage'), null)
})

test('audio model matching never hardcodes a model list', () => {
  const settings = normalizeConfig({})
  for (const id of ['gemini-4-neon', 'gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-4-k', 'k2.5-audio-preview', 'gpt-6.3-astra']) {
    assert.ok(matchesAudioModel(id, settings.audioModelPatterns), id)
  }
  for (const id of ['deepseek-v4.1-flash', 'gpt-6.3', 'claude-opus-4']) {
    assert.ok(!matchesAudioModel(id, settings.audioModelPatterns), id)
  }
  const audio = planDelivery({ modelId: 'gemini-4-hydrogen', patterns: settings.audioModelPatterns, provider: 'antigravity' })
  assert.equal(audio.mode, 'path')
  assert.equal(audio.transport, 'reader')
  assert.equal(audio.reason, 'route_reader')
  const relay = planDelivery({ modelId: 'gpt-6.3-astra', patterns: settings.audioModelPatterns, provider: 'openai' })
  assert.equal(relay.mode, 'caption')
  assert.equal(relay.transport, 'none')
  assert.equal(relay.reason, 'route_cannot_read_audio')
  const catalog = planDelivery({ modelId: 'mystery-1', patterns: settings.audioModelPatterns, provider: 'openai', modalities: ['audio'] })
  assert.equal(catalog.mode, 'caption', 'catalog audio alone is not enough without a binary audio reader')
  assert.equal(catalog.reason, 'route_cannot_read_audio')
  const catalogReadable = planDelivery({ modelId: 'mystery-1', patterns: settings.audioModelPatterns, provider: 'antigravity', modalities: ['audio'], canReadAudio: true })
  assert.equal(catalogReadable.mode, 'audio')
  assert.equal(catalogReadable.reason, 'model_catalog_audio')
  const configured = planDelivery({ modelId: 'gemini-4-neon', patterns: settings.audioModelPatterns, provider: 'custom', canReadAudio: true })
  assert.equal(configured.mode, 'path')
  const refused = planDelivery({ modelId: 'deepseek-v4.1-flash', patterns: settings.audioModelPatterns, provider: 'openai', modalities: ['text', 'image'] })
  assert.equal(refused.mode, 'caption')
  assert.equal(refused.reason, 'model_catalog_no_audio')
  assert.equal(planDelivery({ modelId: '', patterns: settings.audioModelPatterns }).mode, 'caption')
})

test('capture service starts, answers /status and dies on stop', async () => {
  const settings = normalizeConfig({ port: 38731 })
  const state = { settings, service: null, python: null, lastStatus: null }
  const started = await startCaptureService(state)
  assert.equal(started.ok, true, JSON.stringify(started))
  assert.ok(typeof started.status.source === 'string')
  await stopCaptureService(state)
  await new Promise((resolve) => setTimeout(resolve, 500))
  await assert.rejects(() => requestJson(settings.port, '/status', 500), /timed out|ECONNREFUSED/)
})

test('playing track becomes exactly one stable hint line', () => {
  assert.equal(hintLine({ active: true, title: '测试曲目', artist: '测试歌手' }), '现在在放：测试曲目 - 测试歌手')
  assert.equal(hintLine({ active: true, title: '测试曲目' }), '现在在放：测试曲目')
  assert.equal(hintLine({ active: false }), '')
  assert.equal(hintLine(null), '')
})

test('the reader route outranks a catalog that has no audio', () => {
  const settings = normalizeConfig({})
  const byCatalog = planDelivery({ modelId: 'gemini-4-neon', patterns: settings.audioModelPatterns, provider: 'antigravity', modalities: ['text'] })
  assert.equal(byCatalog.mode, 'path')
  assert.equal(byCatalog.reason, 'route_reader')
  const byPattern = planDelivery({ modelId: 'mystery-audio-model', patterns: settings.audioModelPatterns, provider: 'antigravity' })
  assert.equal(byPattern.mode, 'path')
  assert.equal(byPattern.reason, 'route_reader')
  const unreadable = planDelivery({ modelId: 'gemini-4-neon', patterns: settings.audioModelPatterns, provider: 'openai', modalities: ['audio', 'text'] })
  assert.equal(unreadable.mode, 'caption')
  assert.equal(unreadable.reason, 'route_cannot_read_audio')
  const unknown = planDelivery({ modelId: 'mystery-unknown-model', patterns: settings.audioModelPatterns, provider: 'openai', modalities: [] })
  assert.equal(unknown.mode, 'caption')
  assert.equal(unknown.reason, 'model_catalog_no_audio')
})

test('catalog audio wins even when no pattern matches the model id', () => {
  const settings = normalizeConfig({})
  const declared = planDelivery({ modelId: 'future-gemini-5', patterns: settings.audioModelPatterns, provider: 'antigravity', modalities: ['text', 'audio'] })
  assert.equal(declared.mode, 'audio')
  assert.equal(declared.reason, 'model_catalog_audio')
  assert.equal(declared.transport, 'path')
})

test('patterns cover the configured families and reject strangers', () => {
  const patterns = normalizeConfig({}).audioModelPatterns
  assert.equal(matchesAudioModel('gemini-4-pro', patterns), true)
  assert.equal(matchesAudioModel('k2-future', patterns), true)
  assert.equal(matchesAudioModel('astra-voice', patterns), true)
  assert.equal(matchesAudioModel('deepseek-v4.1-flash', patterns), false)
  assert.equal(matchesAudioModel('', patterns), false)
})

test('an unsupported route never receives the audio path', async () => {
  const settings = normalizeConfig({})
  const delivery = planDelivery({ modelId: 'deepseek-v4.1-flash', patterns: settings.audioModelPatterns, provider: 'deepseek', modalities: ['text'] })
  const composed = await composeSnapshot({ ok: false, track: null, audio: null, error: 'audio_unavailable', text: '拿不到音频。' }, delivery, { settings }, {})
  assert.equal(composed.mode, 'caption')
  assert.equal(composed.ok, false)
  assert.equal(composed.audio, null)
  assert.doesNotMatch(composed.text, /\.wav|C:[/\\]/)
  assert.match(composed.text, /不支持音频输入/)
})


function testAgent(steered, inbox = { nextTurn: [], nextStep: [] }) {
  return { steer: (message) => steered.push(message), inbox }
}

function testExec(agent, provider = 'antigravity', model = 'gemini-4-neon') {
  agent.model = { current: () => ({ provider, model }) }
  return { agent }
}

function testCtxWithStop() {
  let handler = null
  const ctx = { on: (event, listener) => { if (event === 'agent/turn-stopping') handler = listener; return () => {} } }
  return { ctx, handler: () => handler }
}

const playing = (title = '测试曲目', artist = '测试歌手') => ({ active: true, source: 'smtc', title, artist, status: 'playing' })

test('a session that never started continuous listen never steers', async () => {
  const state = { settings: normalizeConfig({}), continuousSessions: new Map() }
  const { ctx, handler } = testCtxWithStop()
  attachContinuous(ctx, state)
  const steered = []
  const agent = testAgent(steered)
  await handler()({ agent, turn: 1, signal: { aborted: false } })
  assert.equal(steered.length, 0)
})

test('continuous waits interval_s then steers one fresh listening step', async () => {
  const state = { settings: normalizeConfig({}), continuousSessions: new Map(), readTrackFn: async () => playing() }
  const { ctx, handler } = testCtxWithStop()
  attachContinuous(ctx, state)
  const steered = []
  const agent = testAgent(steered)
  const session = armContinuousSession(state, { agent, intervalMs: 60, maxRounds: 3, seconds: 10, pollMs: 5 })
  assert.equal(session.armed, true)
  const started = Date.now()
  await handler()({ agent, turn: 0, signal: { aborted: false } })
  const waited = Date.now() - started
  assert.ok(waited >= 45, `should wait the interval, waited ${waited} ms`)
  assert.equal(steered.length, 1)
  assert.equal(steered[0].source.kind, 'plugin:listen-together:continuous')
  assert.match(steered[0].content[0].text, /伴听续听第 1\/3 轮/)
  assert.match(steered[0].content[0].text, /测试曲目 - 测试歌手/)
  assert.match(steered[0].content[0].text, /mode: continuous/, 'the hint names the fetch call that keeps the loop armed')
  assert.match(steered[0].content[0].text, /seconds: 10/)
  assert.equal(session.rounds, 1)
  session.disarm()
})

test('a track change wakes the wait early', async () => {
  const tracks = [playing('测试曲目'), playing('测试曲目'), playing('第二首'), playing('第二首')]
  let i = 0
  const state = { settings: normalizeConfig({}), continuousSessions: new Map() }
  const { ctx, handler } = testCtxWithStop()
  attachContinuous(ctx, state)
  const steered = []
  const agent = testAgent(steered)
  const session = armContinuousSession(state, { agent, intervalMs: 4000, maxRounds: 3, seconds: 10, pollMs: 10, readTrackFn: async () => tracks[Math.min(i++, tracks.length - 1)] })
  const started = Date.now()
  await handler()({ agent, turn: 0, signal: { aborted: false } })
  const waited = Date.now() - started
  assert.equal(steered.length, 1)
  assert.ok(waited < 1000, `track change should wake before the interval, waited ${waited} ms`)
  assert.match(steered[0].content[0].text, /第二首/)
  session.disarm()
})

test('continuous stops without steering when the user has pending input', async () => {
  const state = { settings: normalizeConfig({}), continuousSessions: new Map(), readTrackFn: async () => playing() }
  const { ctx, handler } = testCtxWithStop()
  attachContinuous(ctx, state)
  const steered = []
  const inbox = { nextTurn: [{ source: { kind: 'user' } }], nextStep: [] }
  const agent = testAgent(steered, inbox)
  const session = armContinuousSession(state, { agent, intervalMs: 20, maxRounds: 3, seconds: 10, pollMs: 5 })
  await handler()({ agent, turn: 0, signal: { aborted: false } })
  assert.equal(steered.length, 0)
  assert.equal(session.armed, false)
})

test('continuous stops without steering when playback pauses during the wait', async () => {
  const tracks = [playing(), playing(), { active: false }]
  let i = 0
  const state = { settings: normalizeConfig({}), continuousSessions: new Map() }
  const { ctx, handler } = testCtxWithStop()
  attachContinuous(ctx, state)
  const steered = []
  const agent = testAgent(steered)
  const session = armContinuousSession(state, { agent, intervalMs: 60, maxRounds: 3, seconds: 10, pollMs: 5, readTrackFn: async () => tracks[Math.min(i++, tracks.length - 1)] })
  await handler()({ agent, turn: 0, signal: { aborted: false } })
  assert.equal(steered.length, 0)
  assert.equal(session.armed, false)
})

test('stop during the wait disarms and never steers', async () => {
  const state = { settings: normalizeConfig({}), continuousSessions: new Map(), readTrackFn: async () => playing() }
  const { ctx, handler } = testCtxWithStop()
  attachContinuous(ctx, state)
  const steered = []
  const agent = testAgent(steered)
  const session = armContinuousSession(state, { agent, intervalMs: 80, maxRounds: 3, seconds: 10, pollMs: 5 })
  const running = handler()({ agent, turn: 0, signal: { aborted: false } })
  await new Promise((resolve) => setTimeout(resolve, 15))
  const tool = listenNowTool(state, { get: () => null }, {})
  const stopped = await tool.execute({ action: 'stop' }, { agent })
  assert.equal(stopped.disarmed, true)
  await running
  assert.equal(steered.length, 0)
  assert.equal(session.armed, false)
})

test('aborting during the wait disarms and never steers', async () => {
  const state = { settings: normalizeConfig({}), continuousSessions: new Map(), readTrackFn: async () => playing() }
  const { ctx, handler } = testCtxWithStop()
  attachContinuous(ctx, state)
  const steered = []
  const agent = testAgent(steered)
  const session = armContinuousSession(state, { agent, intervalMs: 80, maxRounds: 3, seconds: 10, pollMs: 5 })
  const signal = { aborted: false }
  const running = handler()({ agent, turn: 0, signal })
  await new Promise((resolve) => setTimeout(resolve, 15))
  signal.aborted = true
  await running
  assert.equal(steered.length, 0)
  assert.equal(session.armed, false)
})

test('continuous stops at max_rounds and resets nothing for a new session', async () => {
  const state = { settings: normalizeConfig({}), continuousSessions: new Map(), readTrackFn: async () => playing() }
  const { ctx, handler } = testCtxWithStop()
  attachContinuous(ctx, state)
  const steered = []
  const agent = testAgent(steered)
  const session = armContinuousSession(state, { agent, intervalMs: 1, maxRounds: 2, seconds: 10, pollMs: 1 })
  await handler()({ agent, turn: 0, signal: { aborted: false } })
  await handler()({ agent, turn: 0, signal: { aborted: false } })
  await handler()({ agent, turn: 0, signal: { aborted: false } })
  assert.equal(steered.length, 2)
  assert.equal(session.armed, false)
  // A different session is independent and can arm its own loop.
  const other = testAgent(steered)
  const otherSession = armContinuousSession(state, { agent: other, intervalMs: 1, maxRounds: 1, seconds: 10, pollMs: 1 })
  await handler()({ agent: other, turn: 0, signal: { aborted: false } })
  assert.equal(steered.length, 3)
  assert.equal(otherSession.armed, false)
})

test('a new user message disarms the session loop at the pre-step seam', async () => {
  const state = { settings: normalizeConfig({}), continuousSessions: new Map(), lastHint: '', trackCache: { at: Date.now(), track: playing() }, readTrackFn: async () => playing() }
  let preStep = null
  const ctx = { on: (event, handler) => { if (event === 'agent/pre-step') preStep = handler; return () => {} } }
  attachTurnHint(ctx, state)
  const steered = []
  const agent = testAgent(steered)
  const session = armContinuousSession(state, { agent, intervalMs: 1000, maxRounds: 3, seconds: 10 })
  const decision = { kind: 'enter', messages: [{ source: { kind: 'user' }, content: [] }] }
  await preStep({ agent, signal: { aborted: false }, turn: 1 }, async () => decision)
  assert.equal(session.armed, false)
})

test('a once call ends a loop this session had armed earlier', async () => {
  const settings = normalizeConfig({})
  const state = {
    settings, continuousSessions: new Map(), service: null, python: null, lastStatus: null,
    readTrackFn: async () => playing(),
    captureFn: async () => ({ ok: true, track: playing(), audio: { path: 'slice/slice.wav', peak: 0.2, seconds: 5 }, text: '已切出最近 5 秒。' }),
  }
  const agent = testAgent([])
  const tool = listenNowTool(state, { get: () => null }, {})
  const exec = testExec(agent)
  const first = await tool.execute({ action: 'listen', mode: 'once', seconds: 5 }, exec)
  assert.equal(first.mode, 'path')
  const session = armContinuousSession(state, { agent, intervalMs: 1000, maxRounds: 3, seconds: 10 })
  assert.equal(session.armed, true)
  const second = await tool.execute({ action: 'listen', mode: 'once', seconds: 5 }, exec)
  assert.equal(second.listen_mode, 'once')
  assert.equal(session.armed, false)
})

test('listen_now cannot be called without an action and exposes the rev 11 schema', () => {
  const settings = normalizeConfig({})
  const state = { settings, continuousSessions: new Map(), service: null, python: null, lastStatus: null }
  const tool = listenNowTool(state, { get: () => null }, {})
  assert.deepEqual(tool.parameters.properties.action.enum, ['listen', 'stop', 'status'])
  assert.deepEqual(tool.parameters.properties.mode.enum, ['once', 'continuous'])
  assert.equal(tool.parameters.properties.seconds.minimum, 5)
  assert.equal(tool.parameters.properties.seconds.maximum, 30)
  assert.equal(tool.parameters.properties.interval_s.minimum, 15)
  assert.equal(tool.parameters.properties.interval_s.maximum, 60)
  assert.equal(tool.parameters.properties.max_rounds.minimum, 1)
  assert.deepEqual(tool.parameters.required, ['action'])
  assert.equal(tool.parameters.additionalProperties, false)
})

test('listen action=listen mode=continuous arms a session loop the public tool can stop', async () => {
  const settings = normalizeConfig({})
  const state = {
    settings, continuousSessions: new Map(), service: null, python: null, lastStatus: null,
    readTrackFn: async () => playing(),
    captureFn: async () => ({ ok: true, track: playing(), audio: { path: 'slice/slice.wav', peak: 0.2, seconds: 10 }, text: '已切出最近 10 秒。' }),
  }
  const steered = []
  const agent = testAgent(steered)
  const tool = listenNowTool(state, { get: () => null }, {})
  const exec = testExec(agent)
  const armed = await tool.execute({ action: 'listen', mode: 'continuous', seconds: 10, interval_s: 15, max_rounds: 3 }, exec)
  assert.equal(armed.ok, true)
  assert.equal(armed.listen_mode, 'continuous')
  assert.deepEqual(armed.continuous, { armed: true, exhausted: false, rounds: 0, max_rounds: 3, interval_s: 15, seconds: 10 })
  assert.equal(state.continuousSessions.get(agent).intervalMs, 15000)
  const status = await tool.execute({ action: 'status' }, exec)
  assert.equal(status.continuous.armed, true)
  const stopped = await tool.execute({ action: 'stop' }, exec)
  assert.equal(stopped.disarmed, true)
  assert.equal(state.continuousSessions.has(agent), false)
})

test('public tool + turn-stopping: two full listen rounds, tool fetches keep the loop and the cap stops steering', async () => {
  const settings = normalizeConfig({})
  let captures = 0
  const state = {
    settings, continuousSessions: new Map(), service: null, python: null, lastStatus: null,
    readTrackFn: async () => playing(),
    captureFn: async () => {
      captures += 1
      return { ok: true, track: playing(), audio: { path: `slice/slice-${captures}.wav`, peak: 0.2, seconds: 10 }, text: `已切出第 ${captures} 段 10 秒。` }
    },
  }
  const steered = []
  const agent = testAgent(steered)
  const tool = listenNowTool(state, { get: () => null }, {})
  const exec = testExec(agent)
  let handler = null
  attachContinuous({ on: (event, listener) => { if (event === 'agent/turn-stopping') handler = listener; return () => {} } }, state)

  // 1) Start the session loop through the public tool, as the model would.
  const started = await tool.execute({ action: 'listen', mode: 'continuous', seconds: 10, interval_s: 15, max_rounds: 2 }, exec)
  assert.equal(started.ok, true)
  assert.equal(started.continuous.armed, true)
  assert.equal(started.continuous.rounds, 0)
  const session = state.continuousSessions.get(agent)
  assert.equal(session.intervalMs, 15000)
  // Speed up the clock for the regression only; the public parameters stay rev 11.
  session.intervalMs = 25
  session.pollMs = 2

  // 2) First turn boundary -> steer #1; the model follows the hint literally.
  await handler({ agent, turn: 0, signal: { aborted: false } })
  assert.equal(steered.length, 1)
  assert.match(steered[0].content[0].text, /第 1\/2 轮/)
  const hint = steered[0].content[0].text
  const hintSeconds = Number(/seconds: (\d+)/.exec(hint)[1])
  assert.match(hint, /mode: continuous/)
  const fetch1 = await tool.execute({ action: 'listen', mode: 'continuous', seconds: hintSeconds }, exec)
  assert.equal(fetch1.ok, true)
  assert.equal(fetch1.mode, 'path')
  assert.equal(fetch1.audio.path, 'slice/slice-2.wav')
  assert.equal(state.continuousSessions.get(agent), session, 'the fetch keeps the same session object')
  assert.equal(session.armed, true)
  assert.equal(session.rounds, 1, 'a continuous fetch must not reset accumulated rounds')

  // 3) Second boundary -> steer #2 (the cap); the fetch after it still gets its slice
  //    but the session is exhausted, not restarted.
  await handler({ agent, turn: 0, signal: { aborted: false } })
  assert.equal(steered.length, 2)
  assert.match(steered[1].content[0].text, /第 2\/2 轮/)
  assert.equal(session.armed, false)
  assert.equal(session.exhausted, true)
  assert.equal(session.rounds, 2)
  const fetch2 = await tool.execute({ action: 'listen', mode: 'continuous', seconds: hintSeconds }, exec)
  assert.equal(fetch2.ok, true, 'the last steered step still receives its audio slice')
  assert.equal(fetch2.audio.path, 'slice/slice-3.wav')
  assert.equal(fetch2.continuous.armed, false)
  assert.equal(fetch2.continuous.exhausted, true)
  assert.equal(session.rounds, 2, 'the post-cap fetch must not reopen or reset the loop')

  // 4) Another turn boundary after the cap steers nothing.
  await handler({ agent, turn: 0, signal: { aborted: false } })
  assert.equal(steered.length, 2)
  // Another explicit continuous fetch still cannot bypass the cap.
  const fetch3 = await tool.execute({ action: 'listen', mode: 'continuous', seconds: 10 }, exec)
  assert.equal(fetch3.continuous.exhausted, true)
  assert.equal(steered.length, 2)
  assert.equal(state.continuousSessions.get(agent).rounds, 2)
  assert.equal(captures, 4, 'start + 2 steered fetches + one post-cap fetch; the extra fetch after them is number 5 only after the fresh start check')

  // 5) stop clears the exhausted record; a later continuous listen starts fresh.
  const stopped = await tool.execute({ action: 'stop' }, exec)
  assert.equal(stopped.disarmed, true)
  assert.equal(state.continuousSessions.has(agent), false)
  const fresh = await tool.execute({ action: 'listen', mode: 'continuous', seconds: 10, interval_s: 15, max_rounds: 3 }, exec)
  assert.equal(fresh.continuous.armed, true)
  assert.equal(fresh.continuous.rounds, 0)
  assert.equal(state.continuousSessions.get(agent).rounds, 0)
})

test('explicit once still ends an armed loop while a continuous fetch keeps it alive', async () => {
  const settings = normalizeConfig({})
  const state = {
    settings, continuousSessions: new Map(), service: null, python: null, lastStatus: null,
    readTrackFn: async () => playing(),
    captureFn: async () => ({ ok: true, track: playing(), audio: { path: 'slice/slice.wav', peak: 0.2, seconds: 10 }, text: '已切出。' }),
  }
  const steered = []
  const agent = testAgent(steered)
  const tool = listenNowTool(state, { get: () => null }, {})
  const exec = testExec(agent)
  const armed = await tool.execute({ action: 'listen', mode: 'continuous', seconds: 10, max_rounds: 5 }, exec)
  assert.equal(armed.continuous.armed, true)
  const kept = await tool.execute({ action: 'listen', mode: 'continuous', seconds: 10 }, exec)
  assert.equal(kept.continuous.armed, true)
  assert.equal(state.continuousSessions.has(agent), true)
  const once = await tool.execute({ action: 'listen', seconds: 10 }, exec)
  assert.equal(once.listen_mode, 'once')
  assert.equal(state.continuousSessions.has(agent), false, 'an explicit once call still disarms')
})

test('a route matched by pattern but without a binary audio reader gets only the caption and no capture', async () => {
  const settings = normalizeConfig({})
  const calls = []
  const state = {
    settings, continuousSessions: new Map(), service: null, python: null, lastStatus: null,
    captureFn: async ({ wantAudio }) => { calls.push(wantAudio); return { ok: true, track: playing(), audio: wantAudio ? { path: 'slice/should-not-exist.wav', peak: 0.2, seconds: 10 } : null, text: '测试曲目 - 测试歌手' } },
  }
  const agent = testAgent([])
  const tool = listenNowTool(state, { get: () => null }, {})
  // openai is not in audioReadProviders; the id pattern would otherwise match.
  const exec = testExec(agent, 'openai', 'gemini-4-neon')
  const result = await tool.execute({ action: 'listen', mode: 'continuous', seconds: 10 }, exec)
  assert.deepEqual(calls, [false], 'capture was asked for text only, never for audio')
  assert.equal(result.mode, 'caption')
  assert.equal(result.audio, null)
  assert.match(result.text, /不支持音频输入/)
  assert.match(result.text, /route_cannot_read_audio/)
  assert.equal(result.continuous, null)
  assert.equal(state.continuousSessions.has(agent), false)
  assert.doesNotMatch(JSON.stringify(result), /should-not-exist/)
})

test('captureSnapshot skips the service when only text is wanted', async () => {
  const state = { settings: normalizeConfig({}), service: null, python: null, lastStatus: null }
  const result = await captureSnapshot(state, 20, {
    readTrackFn: async () => ({ active: true, source: 'smtc', title: '测试曲目', artist: '测试歌手', status: 'playing', position_sec: 12, duration_sec: 269 }),
  }, { wantAudio: false })
  assert.equal(result.ok, true)
  assert.equal(result.audio, null)
  assert.match(result.text, /测试曲目 - 测试歌手/)
  assert.equal(state.service, null, 'no service was started for a text-only read')
})

test('caption delivery hides the audio path and names the route reason', async () => {
  const settings = normalizeConfig({})
  const track = { active: true, source: 'smtc', title: '测试曲目', artist: '测试歌手', position_sec: 12, duration_sec: 269 }
  const delivery = planDelivery({ modelId: 'deepseek-v4.1-flash', patterns: settings.audioModelPatterns, provider: 'deepseek', modalities: ['text'] })
  const composed = await composeSnapshot({ ok: false, track, audio: null, error: 'audio_unavailable', text: '拿不到音频。' }, delivery, { settings }, {})
  assert.equal(composed.mode, 'caption')
  assert.equal(composed.audio, null)
  assert.match(composed.text, /测试曲目 - 测试歌手/)
  assert.match(composed.text, /不支持音频输入/)
})

test('reader delivery keeps the path and tells the model to open it', async () => {
  const settings = normalizeConfig({})
  const track = { active: true, source: 'smtc', title: '测试曲目', artist: '测试歌手' }
  const delivery = planDelivery({ modelId: 'gemini-4-neon', patterns: settings.audioModelPatterns, provider: 'antigravity' })
  const composed = await composeSnapshot({ ok: true, track, audio: { path: 'slice/slice.wav', peak: 0.2, seconds: 20 }, text: '已切出最近 20 秒。' }, delivery, { settings }, {})
  assert.equal(composed.mode, 'path')
  assert.equal(composed.audio.path, 'slice/slice.wav')
  assert.match(composed.text, /read_file/)
  assert.match(composed.text, /antigravity/)
})

test('apply registers one tool, the hint seam and the continuous seam', () => {
  const registered = { tools: [], preStep: null, turnStopping: null }
  const inner = {
    tools: { register: (definition) => { registered.tools.push(definition); return () => {} } },
    get: () => null,
  }
  const ctx = {
    inject: (_services, callback) => callback(inner),
    on: (event, handler) => {
      if (event === 'agent/pre-step') registered.preStep = handler
      if (event === 'agent/turn-stopping') registered.turnStopping = handler
      return () => {}
    },
  }
  const dispose = apply(ctx, {})
  assert.equal(registered.tools.length, 1)
  assert.equal(registered.tools[0].name, 'listen_now')
  assert.equal(typeof registered.preStep, 'function')
  assert.equal(typeof registered.turnStopping, 'function', 'the session loop seam is always registered; it acts only for sessions armed through the tool')
  dispose()
})

test('an injected hint rides before the current user message exactly once', async () => {
  const settings = normalizeConfig({})
  const state = { settings, lastHint: '', trackCache: { at: Date.now(), track: { active: true, title: '测试曲目', artist: '测试歌手' } } }
  let captured = null
  const ctx = { on: (event, handler) => { if (event === 'agent/pre-step') captured = handler; return () => {} } }
  attachTurnHint(ctx, state)
  assert.equal(typeof captured, 'function')
  const decision = { kind: 'enter', messages: [{ source: { kind: 'user' }, content: [] }] }
  const first = await captured({ signal: { aborted: false }, turn: 1 }, async () => decision)
  assert.equal(first.kind, 'enter')
  assert.equal(first.messages.length, 2)
  assert.equal(first.messages[0].source.kind, 'plugin:listen-together')
  assert.match(first.messages[0].content[0].text, /测试曲目 - 测试歌手/)
  assert.equal(first.messages[1].source.kind, 'user')
  const second = await captured({ signal: { aborted: false }, turn: 2 }, async () => decision)
  assert.equal(second.messages.length, 1, 'unchanged track must not inject twice')
  let offHandler = null
  attachTurnHint({ on: (event, handler) => { if (event === 'agent/pre-step') offHandler = handler; return () => {} } }, { settings: normalizeConfig({ injectHintOnListen: false }), lastHint: '', trackCache: state.trackCache })
  const third = await offHandler({ signal: { aborted: false }, turn: 3 }, async () => decision)
  assert.equal(third.messages.length, 1, 'hint off injects nothing')
})

test('attachAudio stores the slice through the attachment seam', async () => {
  const { mkdtempSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const file = join(mkdtempSync(join(tmpdir(), 'lt-attach-')), 'slice.wav')
  writeFileSync(file, Buffer.from([1, 2, 3, 4]))
  const settings = normalizeConfig({ attachAudio: true })
  const delivery = planDelivery({ modelId: 'gemini-4-neon', patterns: settings.audioModelPatterns, provider: 'antigravity' })
  const inner = { get: () => ({ saveFile: async ({ data, name }) => ({ attachmentId: `sha256:${data.length}`, name, bytes: data.length }) }) }
  const composed = await composeSnapshot({ ok: true, track: null, audio: { path: file, peak: 0.3, seconds: 20 }, text: '已切出。' }, delivery, { settings }, inner)
  assert.equal(composed.audio.attachment.attachmentId, 'sha256:4')
  assert.equal(composed.audio.attachment.name, 'slice.wav')
})

test('generated chrome tone wav carries the pcm header the capture path expects', async () => {
  const { mkdtempSync, readFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { writeToneWav } = await import('./browser-helpers.mjs')
  const dir = mkdtempSync(join(tmpdir(), 'lt-tone-'))
  const file = join(dir, 'tone.wav')
  try {
    writeToneWav(file, 2)
    const buf = readFileSync(file)
    assert.equal(buf.toString('ascii', 0, 4), 'RIFF')
    assert.equal(buf.toString('ascii', 8, 12), 'WAVE')
    assert.equal(buf.readUInt16LE(22), 2)
    assert.equal(buf.readUInt32LE(24), 48000)
    assert.equal(buf.readUInt16LE(34), 16)
    assert.equal(buf.readUInt32LE(40), 48000 * 2 * 2 * 2)
    let peak = 0
    for (let i = 44; i + 1 < buf.length; i += 2) peak = Math.max(peak, Math.abs(buf.readInt16LE(i)) / 32768)
    assert.ok(peak > 0.15 && peak <= 0.21)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
