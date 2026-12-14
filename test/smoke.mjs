import assert from 'node:assert/strict'
import test from 'node:test'

import {
  apply,
  attachContinuous,
  attachTurnHint,
  captureSnapshot,
  composeSnapshot,
  continuousMessage,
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
    '{"active":true,"source":"smtc","title":"晴天","artist":"周杰伦","status":"playing","position_sec":134,"duration_sec":269}',
    '',
  ].join('\r\n')
  const track = parseSmtcOutput(out)
  assert.equal(track.title, '晴天')
  assert.equal(formatTrackLine(track), '晴天 - 周杰伦（进度 2:14/4:29）')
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
  assert.equal(audio.mode, 'audio')
  assert.equal(audio.transport, 'path')
  assert.equal(audio.reason, 'pattern_match')
  const relay = planDelivery({ modelId: 'gpt-6.3-astra', patterns: settings.audioModelPatterns, provider: 'openai' })
  assert.equal(relay.transport, 'path+attachment')
  const catalog = planDelivery({ modelId: 'mystery-1', patterns: settings.audioModelPatterns, provider: 'openai', modalities: ['audio'] })
  assert.equal(catalog.mode, 'audio')
  assert.equal(catalog.reason, 'model_catalog_audio')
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
  assert.equal(hintLine({ active: true, title: '晴天', artist: '周杰伦' }), '现在在放：晴天 - 周杰伦')
  assert.equal(hintLine({ active: true, title: '晴天' }), '现在在放：晴天')
  assert.equal(hintLine({ active: false }), '')
  assert.equal(hintLine(null), '')
})

test('catalog modalities outrank id patterns when both answer', () => {
  const settings = normalizeConfig({})
  const byCatalog = planDelivery({ modelId: 'gemini-4-neon', patterns: settings.audioModelPatterns, provider: 'antigravity', modalities: ['text'] })
  assert.equal(byCatalog.mode, 'caption')
  assert.equal(byCatalog.reason, 'model_catalog_no_audio')
  const byPattern = planDelivery({ modelId: 'mystery-audio-model', patterns: settings.audioModelPatterns, provider: 'openai' })
  assert.equal(byPattern.mode, 'audio')
  assert.equal(byPattern.reason, 'pattern_match')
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

test('continuous off never steers even with music playing', async () => {
  const settings = normalizeConfig({ continuous: false })
  const state = { settings, steerStreak: 0, trackCache: { at: Date.now(), track: { active: true, title: '晴天' } } }
  let handler = null
  attachContinuous({ on: (event, listener) => { if (event === 'agent/turn-stopping') handler = listener; return () => {} } }, state)
  const steered = []
  await handler({ agent: { steer: (message) => steered.push(message) }, turn: 1, signal: { aborted: false } })
  assert.equal(steered.length, 0)
  assert.equal(state.steerStreak, 0)
})

test('continuous resumes counting after a pause and returns to zero on stop', async () => {
  const settings = normalizeConfig({ continuous: true, continuousMaxSteers: 3 })
  const state = { settings, steerStreak: 0, trackCache: { at: Date.now(), track: { active: true, title: '晴天' } } }
  const steered = []
  const agent = { steer: (message) => steered.push(message) }
  let handler = null
  attachContinuous({ on: (event, listener) => { if (event === 'agent/turn-stopping') handler = listener; return () => {} } }, state)
  await handler({ agent, turn: 1, signal: { aborted: false } })
  await handler({ agent, turn: 1, signal: { aborted: false } })
  assert.equal(steered.length, 2)
  state.trackCache = { at: Date.now(), track: { active: false } }
  await handler({ agent, turn: 1, signal: { aborted: false } })
  assert.equal(state.steerStreak, 0, 'pause resets the streak')
  state.trackCache = { at: Date.now(), track: { active: true, title: '晴天' } }
  await handler({ agent, turn: 1, signal: { aborted: false } })
  assert.equal(steered.length, 3, 'playback again steers again')
  assert.match(steered[2].content[0].text, /第 1 次/)
})

test('captureSnapshot skips the service when only text is wanted', async () => {
  const state = { settings: normalizeConfig({}), service: null, python: null, lastStatus: null }
  const result = await captureSnapshot(state, 20, {
    readTrackFn: async () => ({ active: true, source: 'smtc', title: '晴天', artist: '周杰伦', status: 'playing', position_sec: 12, duration_sec: 269 }),
  }, { wantAudio: false })
  assert.equal(result.ok, true)
  assert.equal(result.audio, null)
  assert.match(result.text, /晴天 - 周杰伦/)
  assert.equal(state.service, null, 'no service was started for a text-only read')
})

test('caption delivery hides the audio path and names the route reason', async () => {
  const settings = normalizeConfig({})
  const track = { active: true, source: 'smtc', title: '晴天', artist: '周杰伦', position_sec: 12, duration_sec: 269 }
  const delivery = planDelivery({ modelId: 'deepseek-v4.1-flash', patterns: settings.audioModelPatterns, provider: 'deepseek', modalities: ['text'] })
  const composed = await composeSnapshot({ ok: false, track, audio: null, error: 'audio_unavailable', text: '拿不到音频。' }, delivery, { settings }, {})
  assert.equal(composed.mode, 'caption')
  assert.equal(composed.audio, null)
  assert.match(composed.text, /晴天 - 周杰伦/)
  assert.match(composed.text, /不支持音频输入/)
})

test('audio delivery keeps the path and adds the route note', async () => {
  const settings = normalizeConfig({})
  const track = { active: true, source: 'smtc', title: '晴天', artist: '周杰伦' }
  const delivery = planDelivery({ modelId: 'gemini-4-neon', patterns: settings.audioModelPatterns, provider: 'antigravity' })
  const composed = await composeSnapshot({ ok: true, track, audio: { path: 'C:/tmp/slice.wav', peak: 0.2, seconds: 20 }, text: '已切出最近 20 秒。' }, delivery, { settings }, {})
  assert.equal(composed.mode, 'audio')
  assert.equal(composed.audio.path, 'C:/tmp/slice.wav')
  assert.match(composed.text, /音频路径交给/)
  assert.match(composed.text, /antigravity/)
})

test('listen_now keeps one tool and a two-field schema', async () => {
  const settings = normalizeConfig({})
  const state = { settings, service: null, python: null, lastStatus: null, listenOn: false }
  const tool = listenNowTool(state, { get: () => null }, {})
  assert.equal(tool.name, 'listen_now')
  assert.deepEqual(tool.parameters.properties.action.enum, ['snapshot', 'start', 'stop', 'status'])
  assert.equal(tool.parameters.properties.seconds.minimum, 5)
  assert.equal(tool.parameters.properties.seconds.maximum, 30)
  assert.deepEqual(tool.parameters.required, ['action'])
  const stopped = await tool.execute({ action: 'stop' })
  assert.equal(stopped.ok, true)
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
  assert.equal(typeof registered.turnStopping, 'function', 'continuous seam is registered even when the mode is off')
  dispose()
})

test('an injected hint rides before the current user message exactly once', async () => {
  const settings = normalizeConfig({})
  const state = { settings, lastHint: '', trackCache: { at: Date.now(), track: { active: true, title: '晴天', artist: '周杰伦' } } }
  let captured = null
  const ctx = { on: (event, handler) => { if (event === 'agent/pre-step') captured = handler; return () => {} } }
  attachTurnHint(ctx, state)
  assert.equal(typeof captured, 'function')
  const decision = { kind: 'enter', messages: [{ source: { kind: 'user' }, content: [] }] }
  const first = await captured({ signal: { aborted: false }, turn: 1 }, async () => decision)
  assert.equal(first.kind, 'enter')
  assert.equal(first.messages.length, 2)
  assert.equal(first.messages[0].source.kind, 'plugin:listen-together')
  assert.match(first.messages[0].content[0].text, /晴天 - 周杰伦/)
  assert.equal(first.messages[1].source.kind, 'user')
  const second = await captured({ signal: { aborted: false }, turn: 2 }, async () => decision)
  assert.equal(second.messages.length, 1, 'unchanged track must not inject twice')
  let offHandler = null
  attachTurnHint({ on: (event, handler) => { if (event === 'agent/pre-step') offHandler = handler; return () => {} } }, { settings: normalizeConfig({ injectHintOnListen: false }), lastHint: '', trackCache: state.trackCache })
  const third = await offHandler({ signal: { aborted: false }, turn: 3 }, async () => decision)
  assert.equal(third.messages.length, 1, 'hint off injects nothing')
})

test('continuous mode steers one message at the stop boundary while music plays', async () => {
  const settings = normalizeConfig({ continuous: true })
  const state = { settings, steerStreak: 0, trackCache: { at: Date.now(), track: { active: true, title: '晴天', artist: '周杰伦' } } }
  const steered = []
  const agent = { steer: (message) => steered.push(message) }
  let handler = null
  const ctx = { on: (event, listener) => { if (event === 'agent/turn-stopping') handler = listener; return () => {} } }
  attachContinuous(ctx, state)
  assert.equal(typeof handler, 'function')
  await handler({ agent, turn: 2, signal: { aborted: false } })
  assert.equal(steered.length, 1)
  assert.equal(steered[0].source.kind, 'plugin:listen-together:continuous')
  assert.match(steered[0].content[0].text, /晴天 - 周杰伦/)
  assert.equal(state.steerStreak, 1)
  state.trackCache = { at: Date.now(), track: { active: false } }
  await handler({ agent, turn: 2, signal: { aborted: false } })
  assert.equal(steered.length, 1, 'no steer when nothing is playing')
  assert.equal(state.steerStreak, 0, 'inactive playback resets the streak')
})

test('continuous mode stops steering at the configured cap and respects aborts', async () => {
  const settings = normalizeConfig({ continuous: true, continuousMaxSteers: 2 })
  const state = { settings, steerStreak: 0, trackCache: { at: Date.now(), track: { active: true, title: '晴天' } } }
  const steered = []
  const agent = { steer: (message) => steered.push(message) }
  let handler = null
  attachContinuous({ on: (event, listener) => { if (event === 'agent/turn-stopping') handler = listener; return () => {} } }, state)
  await handler({ agent, turn: 1, signal: { aborted: false } })
  await handler({ agent, turn: 1, signal: { aborted: false } })
  await handler({ agent, turn: 1, signal: { aborted: false } })
  assert.equal(steered.length, 2, 'cap holds at continuousMaxSteers')
  await handler({ agent, turn: 1, signal: { aborted: true } })
  assert.equal(steered.length, 2, 'aborted turn steers nothing')
  const message = continuousMessage(state, { active: true, title: '晴天', artist: '周杰伦' })
  assert.equal(message.role, 'user')
  assert.match(message.content[0].text, /伴听续听第 2 次/)
})

test('attachAudio stores the slice through the attachment seam', async () => {
  const { mkdtempSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const file = join(mkdtempSync(join(tmpdir(), 'lt-attach-')), 'slice.wav')
  writeFileSync(file, Buffer.from([1, 2, 3, 4]))
  const settings = normalizeConfig({ attachAudio: true })
  const delivery = planDelivery({ modelId: 'gemini-4-neon', patterns: settings.audioModelPatterns, provider: 'openai' })
  const inner = { get: () => ({ saveFile: async ({ data, name }) => ({ attachmentId: `sha256:${data.length}`, name, bytes: data.length }) }) }
  const composed = await composeSnapshot({ ok: true, track: null, audio: { path: file, peak: 0.3, seconds: 20 }, text: '已切出。' }, delivery, { settings }, inner)
  assert.equal(composed.audio.attachment.attachmentId, 'sha256:4')
  assert.equal(composed.audio.attachment.name, 'slice.wav')
})
