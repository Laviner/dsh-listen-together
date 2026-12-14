import { randomUUID } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'listen-together'
export const inject = []

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SMTC_SCRIPT = path.join(HERE, 'scripts', 'smtc_now.ps1')
const RING_SCRIPT = path.join(HERE, 'scripts', 'audio_ring.py')
const POWERSHELL = process.env.SystemRoot
  ? path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  : 'powershell.exe'

const DEFAULTS = {
  enabled: true,
  pythonPath: '',
  port: 38651,
  bufferSeconds: 30,
  keepClips: 3,
  minSeconds: 5,
  maxSeconds: 30,
  defaultSeconds: 20,
  fallbackMic: false,
  requestTimeoutMs: 4000,
  audioModelPatterns: ['^gemini-', 'astra', 'audio', '^kimi-', '^k[0-9]'],
  injectHintOnListen: true,
  attachAudio: false,
  audioReadProviders: ['antigravity'],
}

export function apply(ctx, config = {}) {
  const settings = normalizeConfig(config)
  if (!settings.enabled) return
  const state = createState(settings)

  ctx.inject(['tools'], (inner) => {
    state.disposeTool = inner.tools.register(listenNowTool(state, ctx, inner))
    return () => {
      try {
        state.disposeTool?.()
      } catch {
        // A failed unregister must not keep the capture process alive.
      }
    }
  })

  state.hintSink = attachTurnHint(ctx, state)
  state.continuousSink = attachContinuous(ctx, state)

  return () => {
    state.hintSink?.dispose?.()
    state.continuousSink?.dispose?.()
    disarmAllSessions(state)
    void stopCaptureService(state)
  }
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

/**
 * Validate deployment config once, at load, so a bad port or pattern fails the
 * bundle instead of the first listen_now call.
 *
 * @param {object} config - cordis.patch.yml row config.
 * @returns {object} frozen settings with numeric fields clamped to their ranges.
 * @throws {Error} when a pattern does not compile or a range is unusable.
 */
export function normalizeConfig(config = {}) {
  const merged = { ...DEFAULTS, ...config }
  const settings = {
    ...merged,
    port: integerInRange(merged.port, 1024, 65535, 'port'),
    bufferSeconds: integerInRange(merged.bufferSeconds, 5, 120, 'bufferSeconds'),
    keepClips: integerInRange(merged.keepClips, 1, 10, 'keepClips'),
    minSeconds: integerInRange(merged.minSeconds, 1, 120, 'minSeconds'),
    maxSeconds: integerInRange(merged.maxSeconds, 1, 120, 'maxSeconds'),
    defaultSeconds: integerInRange(merged.defaultSeconds, 1, 120, 'defaultSeconds'),
    requestTimeoutMs: integerInRange(merged.requestTimeoutMs, 500, 30000, 'requestTimeoutMs'),
    fallbackMic: Boolean(merged.fallbackMic),
    injectHintOnListen: Boolean(merged.injectHintOnListen),
    attachAudio: Boolean(merged.attachAudio),
  }
  if (settings.minSeconds > settings.maxSeconds) {
    throw new Error('listen-together: minSeconds must not exceed maxSeconds')
  }
  if (settings.defaultSeconds < settings.minSeconds || settings.defaultSeconds > settings.maxSeconds) {
    throw new Error('listen-together: defaultSeconds must sit inside [minSeconds, maxSeconds]')
  }
  if (!Array.isArray(merged.audioModelPatterns) || merged.audioModelPatterns.length === 0) {
    throw new Error('listen-together: audioModelPatterns must be a non-empty array')
  }
  if (!Array.isArray(merged.audioReadProviders)) {
    throw new Error('listen-together: audioReadProviders must be an array of provider ids')
  }
  settings.audioReadProviders = merged.audioReadProviders.map((provider) => {
    if (typeof provider !== 'string' || provider.trim() === '') {
      throw new Error('listen-together: every audioReadProviders entry must be a non-empty provider id')
    }
    return provider.trim()
  })
  settings.audioModelPatterns = merged.audioModelPatterns.map((pattern) => {
    if (typeof pattern !== 'string' || pattern.length === 0) {
      throw new Error('listen-together: every audioModelPattern must be a non-empty string')
    }
    try {
      return new RegExp(pattern, 'i')
    } catch (error) {
      throw new Error(`listen-together: audioModelPatterns entry ${JSON.stringify(pattern)} does not compile: ${error.message}`)
    }
  })
  return Object.freeze(settings)
}

function integerInRange(value, min, max, field) {
  const number = Number(value)
  if (!Number.isInteger(number) || number < min || number > max) {
    throw new Error(`listen-together: ${field} must be an integer in [${min}, ${max}], got ${JSON.stringify(value)}`)
  }
  return number
}

// ---------------------------------------------------------------------------
// Python discovery
// ---------------------------------------------------------------------------

/**
 * Ordered interpreter candidates: configured path, env override, PATH names,
 * the py launcher, then the usual Windows install roots.
 *
 * @param {object} settings - normalized config.
 * @param {NodeJS.ProcessEnv} [env] - environment to read.
 * @returns {Array<{command: string, args: string[]}>} candidates, best first.
 */
export function pythonCandidates(settings, env = process.env) {
  const list = []
  const add = (command, args = []) => {
    if (typeof command !== 'string' || command.trim() === '') return
    if (list.some((item) => item.command === command && item.args.join(' ') === args.join(' '))) return
    list.push({ command, args })
  }
  add(settings.pythonPath)
  add(env.DSH_LISTEN_PYTHON)
  add('python')
  add('py', ['-3'])
  for (const root of ['C:/Python315/python.exe', 'C:/Python314/python.exe', 'C:/Python313/python.exe', 'C:/Python312/python.exe']) {
    add(root)
  }
  return list
}

/**
 * First candidate that can import the capture dependency. Probing is one
 * `--version`-style import check, cached by the caller.
 *
 * @param {object} settings - normalized config.
 * @param {(candidate: {command: string, args: string[]}) => boolean} [probe] - test hook.
 * @returns {{command: string, args: string[]} | null} chosen interpreter.
 */
export function findPython(settings, probe = probePython) {
  for (const candidate of pythonCandidates(settings)) {
    if (probe(candidate)) return candidate
  }
  return null
}

function probePython(candidate) {
  const result = spawnSync(candidate.command, [...candidate.args, '-c', 'import pyaudiowpatch, numpy'], {
    timeout: 8000,
    windowsHide: true,
    stdio: 'ignore',
  })
  return result.status === 0
}

// ---------------------------------------------------------------------------
// SMTC track lookup
// ---------------------------------------------------------------------------

/**
 * Parse the one-line JSON printed by scripts/smtc_now.ps1. Tolerates stray
 * console noise by taking the last non-empty line.
 *
 * @param {string} stdout - raw command output.
 * @returns {object | null} track record, or null when nothing parses.
 */
export function parseSmtcOutput(stdout) {
  const lines = String(stdout ?? '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      const value = JSON.parse(lines[index])
      if (value && typeof value === 'object' && typeof value.active === 'boolean') return value
    } catch {
      // The script may print a warning first; keep scanning upwards.
    }
  }
  return null
}

/**
 * One human line for a playing track, used by the tool and the per-turn hint.
 *
 * @param {object} track - parsed smtc_now.ps1 record.
 * @returns {string} empty string when nothing is playing.
 */
export function formatTrackLine(track) {
  if (!track || track.active !== true) return ''
  const title = typeof track.title === 'string' && track.title !== '' ? track.title : '未知曲目'
  const artist = typeof track.artist === 'string' && track.artist !== '' ? track.artist : ''
  const position = formatClock(track.position_sec)
  const duration = formatClock(track.duration_sec)
  const progress = position === '' ? '' : duration === '' ? `（进度 ${position}）` : `（进度 ${position}/${duration}）`
  return artist === '' ? `${title}${progress}` : `${title} - ${artist}${progress}`
}

function formatClock(seconds) {
  const value = Number(seconds)
  if (!Number.isFinite(value) || value < 0) return ''
  const total = Math.floor(value)
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`
}

/**
 * Run the SMTC script through Windows PowerShell 5.1.
 *
 * @param {object} settings - normalized config.
 * @param {(command: string, args: string[], options: object) => Promise<{stdout: string}>} [run] - test hook.
 * @returns {Promise<object | null>} parsed track record, or null on failure.
 */
export async function readTrack(settings, run = runProcess) {
  try {
    const { stdout } = await run(POWERSHELL, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', SMTC_SCRIPT], {
      timeoutMs: Math.min(15000, settings.requestTimeoutMs * 4),
      windowsHide: true,
    })
    return parseSmtcOutput(stdout)
  } catch {
    return null
  }
}

function runProcess(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: options.windowsHide !== false, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        // The process may already be gone.
      }
      reject(new Error(`listen-together: ${path.basename(command)} timed out`))
    }, options.timeoutMs ?? 15000)
    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    child.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code === 0) resolve({ stdout, stderr })
      else reject(new Error(`listen-together: ${path.basename(command)} exited ${code}: ${stderr.slice(0, 300)}`))
    })
  })
}

// ---------------------------------------------------------------------------
// Model and delivery planning
// ---------------------------------------------------------------------------

/**
 * Whether a model id may receive audio, by configurable regex only. New audio
 * models work as soon as their id matches; unknown ids fail closed.
 *
 * @param {string} modelId - runtime model id, may be empty.
 * @param {RegExp[]} patterns - compiled patterns from settings.
 * @returns {boolean} true when the route is expected to accept audio.
 */
export function matchesAudioModel(modelId, patterns) {
  const id = String(modelId ?? '').trim()
  if (id === '') return false
  return patterns.some((pattern) => pattern.test(id))
}

/**
 * Decide what a listen hands back for this route. DSH's model catalog has no
 * audio modality (ModelModality is text|image only), so "the model accepts
 * audio" is never true on the wire. The real channel is a route whose built-in
 * tool can read a binary audio file: that route gets the WAV path in text and
 * the model opens it with its own reader. A route whose catalog declares audio
 * still gets the attachment/path when it can also read files; everything else
 * gets the track caption and never receives a WAV path.
 *
 * @param {{modelId?: string, patterns?: RegExp[], provider?: string, modalities?: string[], canReadAudio?: boolean}} input - route facts.
 * @returns {{mode: 'audio' | 'path' | 'caption', transport: string, provider: string, model: string, reason: string}} delivery plan.
 */
export function planDelivery({ modelId = '', patterns = [], provider = '', modalities = undefined, canReadAudio = undefined } = {}) {
  const declared = Array.isArray(modalities) ? modalities : undefined
  const catalogAudio = declared !== undefined && declared.includes('audio')
  const readable = canReadAudio === undefined ? provider === 'antigravity' : Boolean(canReadAudio)
  if (catalogAudio && readable) {
    return { mode: 'audio', transport: 'path', provider, model: modelId, reason: 'model_catalog_audio' }
  }
  if (readable) {
    // The reader route hears the file itself; the catalog's text|image answer
    // describes the wire, not the CLI's read_file capability.
    return { mode: 'path', transport: 'reader', provider, model: modelId, reason: 'route_reader' }
  }
  let reason
  if (catalogAudio) reason = 'route_cannot_read_audio'
  else if (declared === undefined && matchesAudioModel(modelId, patterns)) reason = 'route_cannot_read_audio'
  else if (declared === undefined) reason = 'unrecognized_model'
  else reason = 'model_catalog_no_audio'
  return { mode: 'caption', transport: 'none', provider, model: modelId, reason }
}

// ---------------------------------------------------------------------------
// Capture service lifecycle
// ---------------------------------------------------------------------------

/**
 * Spawn scripts/audio_ring.py --service and wait until /status answers.
 * Reuses a live process; a dead one is replaced.
 *
 * @param {object} state - plugin state.
 * @returns {Promise<{ok: true, port: number, status: object} | {ok: false, error: string}>} service facts.
 */
export async function startCaptureService(state) {
  const settings = state.settings
  if (state.service && state.service.child.exitCode === null && state.service.child.signalCode === null) {
    return { ok: true, port: settings.port, status: state.lastStatus ?? null }
  }
  const python = state.python ?? findPython(settings)
  if (python === null) return { ok: false, error: 'python_unavailable' }
  state.python = python
  const args = [RING_SCRIPT, '--service', '--port', String(settings.port), '--buffer-seconds', String(settings.bufferSeconds)]
  if (settings.fallbackMic) args.push('--fallback-mic')
  const child = spawn(python.command, [...python.args, ...args], { windowsHide: true, stdio: 'ignore' })
  state.service = { child, port: settings.port }
  const deadline = Date.now() + 12000
  while (Date.now() < deadline) {
    if (child.exitCode !== null) break
    try {
      const status = await requestJson(settings.port, '/status', 700)
      state.lastStatus = status
      return { ok: true, port: settings.port, status }
    } catch {
      await delay(200)
    }
  }
  state.service = null
  try {
    child.kill()
  } catch {
    // Already exited.
  }
  return { ok: false, error: 'service_unavailable' }
}

/**
 * Stop the capture service. Killing the tree matters on Windows: py.exe may
 * wrap the real interpreter in a child process.
 *
 * @param {object} state - plugin state.
 * @returns {Promise<void>} resolves once the process is signalled.
 */
export async function stopCaptureService(state) {
  const service = state.service
  state.service = null
  if (!service) return
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/PID', String(service.child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 8000 })
    } else {
      service.child.kill('SIGTERM')
    }
  } catch {
    // The process already left.
  }
}

/**
 * Lightweight JSON GET against the loopback service.
 *
 * @param {number} port - service port.
 * @param {string} pathname - request path including query.
 * @param {number} timeoutMs - hard deadline.
 * @returns {Promise<object>} parsed body.
 */
export function requestJson(port, pathname, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const request = http.get({ host: '127.0.0.1', port, path: pathname, timeout: timeoutMs }, (response) => {
      let body = ''
      response.setEncoding('utf8')
      response.on('data', (chunk) => {
        body += chunk
      })
      response.on('end', () => {
        try {
          resolve(JSON.parse(body))
        } catch (error) {
          reject(new Error(`listen-together: bad JSON from ${pathname}: ${error.message}`))
        }
      })
    })
    request.on('timeout', () => request.destroy(new Error(`listen-together: ${pathname} timed out`)))
    request.on('error', reject)
  })
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// ---------------------------------------------------------------------------
// Snapshot orchestration
// ---------------------------------------------------------------------------

/**
 * Read the track and, only when the caller wants audio, the last N seconds of
 * the loopback ring buffer. A recognised track never forces the service to
 * start; an audio request does, so the caller learns the real device state.
 *
 * @param {object} state - plugin state.
 * @param {number} seconds - clip length, already clamped.
 * @param {{readTrackFn?: Function}} [hooks] - test hooks.
 * @param {{wantAudio?: boolean}} [options] - skip the service when only text is wanted.
 * @returns {Promise<object>} structured tool payload: {ok, track, audio, error?, reason?, text}.
 */
export async function captureSnapshot(state, seconds, hooks = {}, options = {}) {
  const wantAudio = options.wantAudio ?? true
  const read = hooks.readTrackFn ?? (state.readTrackFn ? () => state.readTrackFn(state.settings) : readTrack)
  const track = await read(state.settings)
  const line = formatTrackLine(track)
  if (!wantAudio) {
    return { ok: true, track: track ?? null, audio: null, text: line === '' ? '没有活动的播放会话，也没有切音频。' : line }
  }
  const started = await startCaptureService(state)
  if (!started.ok) {
    return { ok: false, track: track ?? null, audio: null, error: started.error, text: '本地音频服务起不来：找不到能用的 Python（需要 pyaudiowpatch + numpy）。' }
  }
  const status = started.status ?? {}
  if (status.audio_unavailable_reason === 'device_unavailable' || (status.source === 'none' && status.audio_unavailable_reason)) {
    return {
      ok: false,
      track: track ?? null,
      audio: null,
      error: 'audio_unavailable',
      reason: status.audio_unavailable_reason,
      text: '音频设备不可用（被独占或走硬件旁路），拿不到回环。',
    }
  }
  // A freshly started service answers /status before the ring has data, and a
  // first call asking for 20 s cannot wait in a tool call. Give the buffer a
  // short chance, then slice whatever it already holds and say so.
  let buffered = Number(status.buffered_sec ?? 0)
  const deadline = Date.now() + state.settings.requestTimeoutMs
  while (buffered < 1.5 && Date.now() < deadline) {
    await delay(200)
    try {
      buffered = Number((await requestJson(state.settings.port, '/status', 800)).buffered_sec ?? 0)
    } catch {
      break
    }
  }
  const available = Math.floor(buffered - 0.5)
  const effective = available >= 1 && available < seconds ? available : seconds
  let payload
  try {
    payload = await requestJson(state.settings.port, `/snapshot?seconds=${effective}`, state.settings.requestTimeoutMs)
  } catch {
    return { ok: false, track: track ?? null, audio: null, error: 'service_unavailable', text: '音频服务没有响应 /snapshot。' }
  }
  if (payload?.ok === true && typeof payload.path === 'string') {
    const note = effective < seconds ? `（缓冲只有 ${buffered.toFixed(1)} 秒，先切最近 ${effective} 秒）` : ''
    return {
      ok: true,
      track: track ?? null,
      audio: { path: payload.path, bytes: payload.bytes, peak: payload.peak, seconds: payload.seconds },
      text: `已切出最近 ${payload.seconds} 秒${note}：${payload.path}（peak ${Number(payload.peak).toFixed(4)}）`,
    }
  }
  return {
    ok: false,
    track: track ?? null,
    audio: null,
    error: payload?.error ?? 'snapshot_failed',
    text: payload?.error === 'silent_stream'
      ? '最近 1 秒是静音，没东西可切。'
      : payload?.error === 'buffer_too_short'
        ? '缓冲还不足 1 秒，等一下再试。'
        : `切片失败：${payload?.error ?? '未知原因'}`,
  }
}

// ---------------------------------------------------------------------------
// Tool and command surface
// ---------------------------------------------------------------------------

export function listenNowTool(state, ctx, inner) {
  const settings = state.settings
  return losslessToolOutput({
    name: 'listen_now',
    description:
      'Listen along on this Windows machine: read the playing track and capture the last N seconds of system audio as a WAV path. Audio is only handed out when the calling route both accepts audio input (catalog declaration or configured id pattern) and has a binary audio reader; other routes get the track caption and no capture starts. In once mode (default) one slice is returned. In continuous mode a session-level loop is armed: at each turn boundary it waits interval_s (waking early on a track change) and steers one fresh listening step, until stop, a user message, playback pause or max_rounds.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['listen', 'stop', 'status'],
          description: 'listen: read the track and (when allowed) capture a slice, optionally arming continuous listen; stop: disarm this session loop and stop capture; status: report loop, service and track facts.',
        },
        mode: {
          type: 'string',
          enum: ['once', 'continuous'],
          description: 'once (default) returns one slice; continuous arms the session-level turn-stopping loop.',
        },
        seconds: {
          type: 'integer',
          minimum: settings.minSeconds,
          maximum: settings.maxSeconds,
          description: `Clip length for listen, ${settings.minSeconds}..${settings.maxSeconds}, default ${settings.defaultSeconds}.`,
        },
        interval_s: {
          type: 'integer',
          minimum: 15,
          maximum: 60,
          description: 'Seconds between continuous steers; a track change wakes earlier. Default 25.',
        },
        max_rounds: {
          type: 'integer',
          minimum: 1,
          maximum: 50,
          description: 'Maximum number of continuous steers for this session. Default 8.',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => renderResult(value),
    },
    async execute(args, exec) {
      const action = String(args?.action ?? 'listen')
      const agent = exec?.agent ?? null
      if (action === 'stop') {
        const session = disarmSession(state, agent)
        await stopCaptureService(state)
        return {
          ok: true,
          action: 'stop',
          disarmed: Boolean(session),
          text: session ? '伴听续听已停止，采集服务已停止。' : '采集服务已停止。',
        }
      }
      if (action === 'status') {
        const track = await trackFor(state)
        const session = agent ? state.continuousSessions.get(agent) : null
        const current = session ? publicSession(session) : null
        return {
          ok: true,
          action: 'status',
          track: track ?? null,
          continuous: current,
          service_running: Boolean(state.service),
          text: `${track?.active ? `正在播放：${formatTrackLine(track)}` : '没有活动的播放会话。'}${current ? `；伴听循环已接第 ${current.rounds}/${current.max_rounds} 轮。` : '；没有伴听循环。'}`,
        }
      }
      if (action !== 'listen') {
        return { ok: false, error: 'unknown_action', text: 'action 只能是 listen、stop 或 status。' }
      }
      const mode = args?.mode === 'continuous' ? 'continuous' : 'once'
      const seconds = clampSeconds(settings, args?.seconds)
      const route = readRoute(ctx, exec)
      const modalities = await resolveInputModalities(ctx, route)
      const delivery = planDelivery({
        modelId: route.model,
        patterns: settings.audioModelPatterns,
        provider: route.provider,
        modalities,
        canReadAudio: settings.audioReadProviders.includes(route.provider),
      })
      if (mode === 'once') {
        // A once call is an explicit "just one slice": it ends any loop this
        // session had armed earlier instead of letting a stale loop steer later.
        disarmSession(state, agent)
      }
      const hooks = state.readTrackFn ? { readTrackFn: state.readTrackFn } : {}
      const wantsAudio = delivery.mode !== 'caption'
      const result = state.captureFn
        ? await state.captureFn({ seconds, hooks, wantAudio: wantsAudio })
        : await captureSnapshot(state, seconds, hooks, { wantAudio: wantsAudio })
      const payload = await composeSnapshot(result, delivery, state, inner)
      if (mode !== 'continuous') return { ...payload, listen_mode: 'once' }
      if (delivery.mode === 'caption') {
        return { ...payload, listen_mode: 'continuous', continuous: null, text: `${payload.text}\n这条路由听不了音频，不启动伴听循环。` }
      }
      if (payload.ok !== true) {
        return { ...payload, listen_mode: 'continuous', continuous: null, text: `${payload.text}\n这一轮没拿到音频，不启动伴听循环。` }
      }
      const existing = agent ? state.continuousSessions.get(agent) : null
      if (existing?.exhausted) {
        // Past max_rounds: the follow-up fetch that comes after the final steer
        // must not open a fresh loop. Only stop (or an explicit once call) clears it.
        return {
          ...payload,
          listen_mode: 'continuous',
          continuous: publicSession(existing),
          text: `${payload.text}\n本会话续听已达上限（${existing.rounds}/${existing.maxRounds} 轮），沿用这次切片返回，不再新开循环；要重新开始先 action=stop。`,
        }
      }
      if (existing?.armed) {
        // The continuation hint tells the model to fetch with mode=continuous:
        // that fetch keeps the same session, its rounds and its interval.
        return {
          ...payload,
          listen_mode: 'continuous',
          continuous: publicSession(existing),
          text: `${payload.text}\n伴听循环进行中（已续听 ${existing.rounds}/${existing.maxRounds} 轮），沿用原有间隔与上限。`,
        }
      }
      const intervalS = clampInteger(args?.interval_s, 25, 15, 60)
      const maxRounds = clampInteger(args?.max_rounds, 8, 1, 50)
      const session = armContinuousSession(state, { agent, intervalMs: intervalS * 1000, maxRounds, seconds })
      return {
        ...payload,
        listen_mode: 'continuous',
        continuous: publicSession(session),
        text: `${payload.text}\n伴听循环已启动：每 ${intervalS} 秒或切歌时续听，最多 ${maxRounds} 轮；用户插话、暂停或 stop 即停。`,
      }
    },
  })
}

function losslessToolOutput(tool) {
  const execute = tool.execute.bind(tool)
  tool.execute = async (...args) => losslessOutput(await execute(...args))
  return tool
}

function losslessOutput(value) {
  // DSH validates tool results as lossless JSON: undefined fields and
  // non-finite numbers do not survive the wire, so strip them here.
  if (value === null || value === undefined) return value
  try {
    return JSON.parse(JSON.stringify(value))
  } catch {
    return null
  }
}

function clampInteger(value, fallback, min, max) {
  const number = Number(value)
  if (!Number.isInteger(number)) return fallback
  return Math.min(max, Math.max(min, number))
}

function clampSeconds(settings, value) {
  const number = Number(value)
  if (!Number.isInteger(number)) return settings.defaultSeconds
  return Math.min(settings.maxSeconds, Math.max(settings.minSeconds, number))
}

function renderResult(value) {
  const lines = []
  if (typeof value?.text === 'string' && value.text !== '') lines.push(value.text)
  lines.push(JSON.stringify(value, null, 2))
  return [{ type: 'text', text: lines.join('\n') }]
}

/**
 * The route the calling turn really uses: agent.model.current() from the tool
 * activation, then the session's default selection. An unknown route is not an
 * error; delivery falls back to a caption.
 *
 * @param {object} ctx - root plugin context.
 * @param {object} [exec] - tool activation context.
 * @returns {{provider: string, model: string}} route facts.
 */
export function readRoute(ctx, exec) {
  const probes = [
    () => exec?.agent?.model?.current?.(),
    () => ctx.get?.('agentDefaultModel')?.currentSelection?.(),
  ]
  for (const probe of probes) {
    try {
      const selection = probe()
      if (selection && typeof selection.provider === 'string' && selection.provider !== '') {
        return { provider: selection.provider, model: typeof selection.model === 'string' ? selection.model : '' }
      }
    } catch {
      // Try the next seam.
    }
  }
  return { provider: '', model: '' }
}

/**
 * Input modalities from the official model catalog, when the service can answer.
 * An absent answer means unknown, not "no audio".
 *
 * @param {object} ctx - root plugin context.
 * @param {{provider: string, model: string}} route - route facts.
 * @returns {Promise<string[] | undefined>} declared input modalities.
 */
export async function resolveInputModalities(ctx, route) {
  if (route.provider === '' || route.model === '') return undefined
  try {
    const llm = ctx.get?.('llm')
    if (!llm || typeof llm.resolveModelInfo !== 'function') return undefined
    const info = await llm.resolveModelInfo(route.provider, route.model)
    return Array.isArray(info?.inputModalities) ? info.inputModalities : undefined
  } catch {
    return undefined
  }
}

/**
 * Shape one tool payload from capture facts and the delivery decision. Caption
 * mode never carries a WAV path the route cannot use.
 *
 * @param {object} result - captureSnapshot output.
 * @param {object} delivery - planDelivery output.
 * @param {object} state - plugin state.
 * @param {object} inner - injected context (attachments when mounted).
 * @returns {Promise<object>} final tool payload.
 */
export async function composeSnapshot(result, delivery, state, inner) {
  const trackLine = formatTrackLine(result.track)
  const base = { ok: result.ok, mode: delivery.mode, delivery, track: result.track ?? null, audio: null }
  if (delivery.mode !== 'caption') {
    if (result.ok !== true || !result.audio) {
      const head = trackLine === '' ? '' : `${trackLine}\n`
      return { ...base, ok: false, error: result.error ?? 'audio_unavailable', text: `${head}${result.text ?? '拿不到音频。'}\n${routeNote(delivery)}` }
    }
    const audio = { ...result.audio }
    if (state.settings.attachAudio) {
      const attachment = await saveAudioAttachment(inner, audio.path)
      if (attachment) audio.attachment = attachment
    }
    const head = trackLine === '' ? '' : `${trackLine}\n`
    return { ...base, ok: true, audio, text: `${head}${result.text}\n${routeNote(delivery)}` }
  }
  if (result.ok !== true || !result.audio) {
    const text = trackLine === '' ? `${result.text ?? '拿不到音频。'}\n${routeNote(delivery)}` : `${trackLine}\n${routeNote(delivery)}`
    return { ...base, ok: trackLine !== '', error: trackLine === '' ? (result.error ?? 'audio_unavailable') : undefined, text }
  }
  return { ...base, ok: true, text: `${trackLine}\n${routeNote(delivery)}` }
}

function routeNote(delivery) {
  const route = delivery.provider === '' ? '未识别' : delivery.provider
  const model = delivery.model === '' ? '' : `/${delivery.model}`
  if (delivery.mode === 'caption') {
    return `当前路由 ${route}${model} 不支持音频输入（${delivery.reason}），只回曲目信息，不给音频字节。`
  }
  if (delivery.mode === 'path') {
    return `音频文件在返回值 audio.path；用 ${route}${model} 的二进制读取工具（例如 read_file）打开它就能听到内容。`
  }
  return `音频路径交给 ${route}${model} 的读取通道使用。`
}

/**
 * Store the slice through the attachment seam when the composition mounts it.
 * A failure here leaves the plain path in place; it never fails the snapshot.
 *
 * @param {object} inner - injected context.
 * @param {string} filePath - WAV on disk.
 * @returns {Promise<{attachmentId: string, name: string, bytes: number} | null>} durable ref.
 */
async function saveAudioAttachment(inner, filePath) {
  try {
    const attachments = inner?.get?.('attachments')
    if (!attachments || typeof attachments.saveFile !== 'function') return null
    const data = await fs.readFile(filePath)
    const ref = await attachments.saveFile({ data, name: path.basename(filePath) })
    return { attachmentId: ref.attachmentId, name: ref.name, bytes: ref.bytes }
  } catch {
    return null
  }
}

/** Per-turn hint seam: one stable line while playing, nothing when closed or unchanged. */
export function attachTurnHint(ctx, state) {
  if (typeof ctx.on !== 'function') return null
  const beforeStep = async (payload, next) => {
    const decision = await next()
    if (!decision || decision.kind === 'reject' || payload?.signal?.aborted) return decision
    if (Array.isArray(decision.messages) && decision.messages.some((message) => message?.source?.kind === 'user')) {
      // A fresh user message ends the continuous loop for this session.
      const agent = payload?.agent
      if (agent) state.continuousSessions?.get(agent)?.disarm?.()
    }
    if (!state.settings.injectHintOnListen) return decision
    try {
      const line = hintLine(await cachedTrack(state))
      if (line === '' || line === state.lastHint) return decision
      const entering = Array.isArray(decision.messages) ? decision.messages : []
      if (entering.some((message) => message?.source?.kind === HINT_SOURCE_KIND)) return decision
      state.lastHint = line
      const message = hintMessage(line)
      const index = entering.findLastIndex((item) => item?.source?.kind === 'user')
      const messages = [...entering]
      messages.splice(index < 0 ? entering.length : index, 0, message)
      return { ...decision, messages }
    } catch {
      // A failed hint must never block the turn.
      return decision
    }
  }
  try {
    const dispose = ctx.on('agent/pre-step', beforeStep, { prepend: true })
    return { dispose: typeof dispose === 'function' ? dispose : () => {} }
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// Session-level continuous listen
// ---------------------------------------------------------------------------

const DEFAULT_POLL_MS = 1500

/**
 * Arm (or re-arm) the continuous loop of one session. The loop listens on
 * `agent/turn-stopping`; arming is keyed by the live agent object so two
 * sessions never share rounds or cancellation.
 *
 * @param {object} state - plugin state (owns continuousSessions).
 * @param {{agent: object, intervalMs: number, maxRounds: number, seconds: number, pollMs?: number, readTrackFn?: Function}} options
 * @returns {object} armed session record.
 */
export function armContinuousSession(state, { agent, intervalMs, maxRounds, seconds, pollMs = DEFAULT_POLL_MS, readTrackFn = null }) {
  if (!agent) throw new Error('listen-together: continuous listen needs an agent')
  const previous = state.continuousSessions.get(agent)
  if (previous) previous.disarm()
  const session = {
    agent,
    armed: true,
    exhausted: false,
    rounds: 0,
    maxRounds,
    seconds,
    intervalMs,
    pollMs,
    readTrackFn: readTrackFn ?? (state.readTrackFn ? () => state.readTrackFn(state.settings) : () => readTrack(state.settings)),
    cancelWaiters: new Set(),
    disarm(reason = 'stopped') {
      const wasArmed = this.armed
      this.armed = false
      if (reason === 'exhausted') {
        // Keep the exhausted record visible so a post-cap fetch cannot rearm.
        this.exhausted = true
      } else if (state.continuousSessions.get(agent) === this) {
        state.continuousSessions.delete(agent)
      }
      if (wasArmed || reason !== 'exhausted') {
        for (const wake of this.cancelWaiters) wake()
        this.cancelWaiters.clear()
      }
    },
  }
  state.continuousSessions.set(agent, session)
  return session
}

export function disarmSession(state, agent) {
  if (!agent) return null
  const session = state.continuousSessions.get(agent)
  if (!session) return null
  session.disarm()
  return session
}

export function disarmAllSessions(state) {
  for (const session of [...state.continuousSessions.values()]) session.disarm()
}

function publicSession(session) {
  return {
    armed: session.armed,
    exhausted: session.exhausted,
    rounds: session.rounds,
    max_rounds: session.maxRounds,
    interval_s: Math.round(session.intervalMs / 1000),
    seconds: session.seconds,
  }
}

async function trackFor(state) {
  return state.readTrackFn ? state.readTrackFn(state.settings) : readTrack(state.settings)
}

function trackKey(track) {
  return `${track?.title ?? ''}\u0000${track?.artist ?? ''}`
}

function hasUserPending(agent) {
  try {
    const inbox = agent?.inbox
    if (!inbox) return false
    for (const list of [inbox.nextTurn, inbox.nextStep]) {
      if (Array.isArray(list) && list.some((message) => message?.source?.kind === 'user')) return true
    }
    return false
  } catch {
    return false
  }
}

function waitInterruptible(session, ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      session.cancelWaiters.delete(wake)
      resolve()
    }, ms)
    const wake = () => {
      clearTimeout(timer)
      resolve()
    }
    session.cancelWaiters.add(wake)
  })
}

/**
 * Continuous listen seam. At the turn stop boundary of a session with an armed
 * loop: if music is playing, no user message is pending and the round cap is
 * not reached, wait interval_s (a track change wakes early) and steer one fresh
 * listening step. Pause, user interjection, stop, abort or cap disarm without
 * steering. Cancellation during the wait is honoured before any steer.
 *
 * @param {object} ctx - root plugin context.
 * @param {object} state - plugin state.
 * @returns {{dispose: () => void} | null} detach handle, or null when the seam is unavailable.
 */
export function attachContinuous(ctx, state) {
  if (typeof ctx.on !== 'function') return null
  const onTurnStopping = async (payload) => {
    const agent = payload?.agent
    const session = agent ? state.continuousSessions.get(agent) : null
    if (!session || !session.armed) return
    if (payload?.signal?.aborted) { session.disarm(); return }
    if (session.rounds >= session.maxRounds) {
      session.disarm('exhausted')
      return
    }
    if (hasUserPending(agent)) {
      session.disarm()
      return
    }
    const initial = await session.readTrackFn()
    if (!session.armed) return
    if (payload?.signal?.aborted) { session.disarm(); return }
    if (!initial || initial.active !== true) {
      session.disarm()
      return
    }
    let lastKey = trackKey(initial)
    const deadline = Date.now() + session.intervalMs
    while (session.armed) {
      if (payload?.signal?.aborted) { session.disarm(); return }
      if (hasUserPending(agent)) {
        session.disarm()
        return
      }
      const remaining = deadline - Date.now()
      if (remaining <= 0) break
      await waitInterruptible(session, Math.min(session.pollMs, remaining))
      if (!session.armed) return
      if (payload?.signal?.aborted) { session.disarm(); return }
      if (hasUserPending(agent)) {
        session.disarm()
        return
      }
      if (Date.now() < deadline) {
        const track = await session.readTrackFn()
        if (!session.armed) return
        if (payload?.signal?.aborted) { session.disarm(); return }
        if (!track || track.active !== true) {
          session.disarm()
          return
        }
        const key = trackKey(track)
        if (key !== lastKey) {
          lastKey = key
          break
        }
      }
    }
    if (!session.armed) return
    if (payload?.signal?.aborted) { session.disarm(); return }
    if (hasUserPending(agent)) {
      session.disarm()
      return
    }
    const finalTrack = await session.readTrackFn()
    if (!session.armed) return
    if (payload?.signal?.aborted) { session.disarm(); return }
    if (!finalTrack || finalTrack.active !== true) {
      session.disarm()
      return
    }
    if (session.rounds >= session.maxRounds) {
      session.disarm()
      return
    }
    session.rounds += 1
    agent.steer(continuousMessage(session, finalTrack))
    if (session.rounds >= session.maxRounds) session.disarm('exhausted')
  }
  try {
    const dispose = ctx.on('agent/turn-stopping', onTurnStopping)
    return { dispose: typeof dispose === 'function' ? dispose : () => {} }
  } catch {
    return null
  }
}

export function continuousMessage(session, track) {
  const line = hintLine(track)
  return {
    id: randomUUID(),
    role: 'user',
    source: { kind: 'plugin:listen-together:continuous', form: 'snapshot', sections: [{ name: HINT_SECTION, text: line }] },
    content: [{
      type: 'text',
      text: `（伴听续听第 ${session.rounds}/${session.maxRounds} 轮）${line}。请调用 listen_now（action: listen，mode: continuous，seconds: ${session.seconds}）拉最近 ${session.seconds} 秒的音频；这不会重置本轮续听。只讲新出现的增量，不要重复上一轮说过的话。`,
    }],
  }
}

const HINT_SOURCE_KIND = 'plugin:listen-together'
const HINT_SECTION = 'listen-together:now-playing'

export function hintLine(track) {
  if (!track || track.active !== true) return ''
  const title = typeof track.title === 'string' && track.title !== '' ? track.title : '未知曲目'
  const artist = typeof track.artist === 'string' && track.artist !== '' ? track.artist : ''
  return artist === '' ? `现在在放：${title}` : `现在在放：${title} - ${artist}`
}

function hintMessage(line) {
  return {
    id: randomUUID(),
    role: 'user',
    source: { kind: HINT_SOURCE_KIND, form: 'snapshot', sections: [{ name: HINT_SECTION, text: line }] },
    content: [{ type: 'text', text: line }],
  }
}

// A hint cheaper than a PowerShell spawn per turn: re-read at most once a minute.
const TRACK_CACHE_MS = 60000

async function cachedTrack(state) {
  const now = Date.now()
  if (state.trackCache && now - state.trackCache.at < TRACK_CACHE_MS) return state.trackCache.track
  const track = await readTrack(state.settings)
  state.trackCache = { at: now, track }
  return track
}

function createState(settings) {
  return {
    settings,
    service: null,
    lastStatus: null,
    python: null,
    hintSink: null,
    continuousSink: null,
    disposeTool: null,
    continuousSessions: new Map(),
    readTrackFn: null,
    lastHint: '',
    trackCache: null,
  }
}

