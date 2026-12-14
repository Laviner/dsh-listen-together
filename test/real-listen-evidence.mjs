// Real-path evidence for rev 11: the public listen_now tool is executed with a
// route that can read audio files (antigravity) and one that cannot (openai).
// Scenario "am" records Apple Music playing alone; scenario "chrome" launches
// a real Chrome player and records it playing alone (caller pauses Apple Music
// first). Every WAV is produced by the live capture service, never a fixture.
import { spawn, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { listenNowTool, normalizeConfig, stopCaptureService } from '../index.js'
import { findBrowser, findPython, killBrowserByProfile, launchBrowser, projectRoot, sleep } from './browser-helpers.mjs'

const rawArgs = process.argv.slice(2)
const args = {}
for (let i = 0; i < rawArgs.length; i += 1) {
  const item = rawArgs[i]
  if (!item.startsWith('--')) continue
  const next = rawArgs[i + 1]
  if (next !== undefined && !next.startsWith('--')) {
    args[item.slice(2)] = next
    i += 1
  } else {
    args[item.slice(2)] = 'true'
  }
}
const scenario = args.scenario || 'am'
const seconds = Number(args.seconds || 5)
const stamp = new Date().toISOString().replace(/[:.]/g, '-').replace('T', '-').slice(0, 19)
const outDir = join(projectRoot, 'evidence')

function readWav(file) {
  const buf = readFileSync(file)
  const channels = buf.readUInt16LE(22)
  const sampleRate = buf.readUInt32LE(24)
  const bits = buf.readUInt16LE(34)
  const dataBytes = buf.readUInt32LE(40)
  let peak = 0
  for (let i = 44; i + 1 < buf.length; i += 2) {
    const value = Math.abs(buf.readInt16LE(i)) / 32768
    if (value > peak) peak = value
  }
  return {
    riff: buf.toString('ascii', 0, 4),
    wave: buf.toString('ascii', 8, 12),
    bytes: buf.length,
    channels,
    sampleRate,
    bits,
    dataBytes,
    seconds: Number((dataBytes / (sampleRate * channels * (bits / 8))).toFixed(2)),
    peak: Number(peak.toFixed(4)),
  }
}

function writeToneWav(file, seconds = 12) {
  // Chrome scenario needs an audible source that a clean clone can generate.
  const rate = 48000
  const frames = rate * seconds
  const buf = Buffer.alloc(44 + frames * 4)
  buf.write('RIFF', 0, 'ascii')
  buf.writeUInt32LE(36 + frames * 4, 4)
  buf.write('WAVE', 8, 'ascii')
  buf.write('fmt ', 12, 'ascii')
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(2, 22)
  buf.writeUInt32LE(rate, 24)
  buf.writeUInt32LE(rate * 4, 28)
  buf.writeUInt16LE(4, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36, 'ascii')
  buf.writeUInt32LE(frames * 4, 40)
  for (let i = 0; i < frames; i += 1) {
    const sample = Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 0.2 * 32767)
    buf.writeInt16LE(sample, 44 + i * 4)
    buf.writeInt16LE(sample, 46 + i * 4)
  }
  writeFileSync(file, buf)
}

function makeState() {
  return { settings: normalizeConfig({}), service: null, python: null, lastStatus: null, continuousSessions: new Map() }
}

function execFor(provider, model) {
  return {
    agent: {
      steer: () => {},
      inbox: { nextTurn: [], nextStep: [] },
      model: { current: () => ({ provider, model }) },
    },
  }
}

function smtcNow() {
  const out = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(projectRoot, 'scripts', 'smtc_now.ps1')], { encoding: 'utf8' })
  const line = String(out.stdout || '').trim().split(/\r?\n/).filter(Boolean).pop() || '{}'
  try { return JSON.parse(line) } catch { return { active: false, raw: line } }
}

async function runScenario() {
  let server = null
  let profile = null
  let serveDir = null
  const base = { scenario, at: new Date().toISOString(), seconds }
  const state = makeState()
  const tool = listenNowTool(state, { get: () => null }, { get: () => null })
  try {
    if (scenario === 'chrome') {
      profile = mkdtempSync(join(tmpdir(), 'lt-chrome-real-'))
      const serve = mkdtempSync(join(tmpdir(), 'lt-chrome-serve-'))
      serveDir = serve
      copyFileSync(join(projectRoot, 'test', 'browser-player.html'), join(serve, 'browser-player.html'))
      writeToneWav(join(serve, 'tone.wav'))
      server = spawn(findPython(), ['-m', 'http.server', '38745', '--bind', '127.0.0.1', '--directory', serve], { stdio: 'ignore' })
      for (let i = 0; i < 40; i += 1) {
        await sleep(150)
        try {
          const response = await fetch('http://127.0.0.1:38745/browser-player.html')
          if (response.ok) break
        } catch {
          // server still starting
        }
      }
      const url = `http://127.0.0.1:38745/browser-player.html?src=${encodeURIComponent('/tone.wav')}&title=${encodeURIComponent('LT Chrome Alone')}&artist=${encodeURIComponent('Local Evidence')}&album=${encodeURIComponent('Real Path')}`
      launchBrowser({ browser: findBrowser(), url, profile })
      let seen = null
      for (let i = 0; i < 40; i += 1) {
        await sleep(500)
        seen = smtcNow()
        if (seen.active && seen.title === 'LT Chrome Alone') break
      }
      base.before = seen
      if (!seen || seen.title !== 'LT Chrome Alone') throw new Error(`Chrome session not active: ${JSON.stringify(seen)}`)
    } else {
      base.before = smtcNow()
      if (!base.before.active) throw new Error(`Apple Music is not playing: ${JSON.stringify(base.before)}`)
    }

    // Negative first: an id-pattern-matched model on a route without a binary
    // audio reader must get the caption and must not start the capture service.
    const negative = await tool.execute({ action: 'listen', mode: 'once', seconds }, execFor('openai', 'gemini-4-neon'))
    base.negative = {
      ok: negative.ok,
      mode: negative.mode,
      delivery: negative.delivery,
      track: negative.track ? { title: negative.track.title, artist: negative.track.artist } : null,
      audio: negative.audio,
      service_started: state.service !== null,
      text: negative.text,
    }
    if (negative.mode !== 'caption' || negative.audio !== null || state.service !== null) {
      throw new Error(`negative route check failed: ${JSON.stringify(base.negative)}`)
    }

    // Positive: the public tool under the antigravity route (binary read_file).
    const result = await tool.execute({ action: 'listen', mode: 'once', seconds }, execFor('antigravity', 'gemini-4-neon'))
    base.positive = {
      ok: result.ok,
      mode: result.mode,
      listen_mode: result.listen_mode,
      delivery: result.delivery,
      track: result.track ? { title: result.track.title, artist: result.track.artist, app: result.track.app, source: result.track.source, status: result.track.status } : null,
      audio: result.audio,
      text: result.text,
    }
    if (result.ok !== true || (result.mode !== 'audio' && result.mode !== 'path') || !result.audio?.path || !existsSync(result.audio.path)) {
      throw new Error(`positive route check failed: ${JSON.stringify(base)}`)
    }
    base.wav = readWav(result.audio.path)
    if (base.wav.riff !== 'RIFF' || base.wav.wave !== 'WAVE' || base.wav.channels !== 2 || base.wav.sampleRate < 44100 || base.wav.bits !== 16 || base.wav.peak <= 0.01) {
      throw new Error(`WAV quality check failed: ${JSON.stringify(base.wav)}`)
    }
    const copy = join(outDir, `rev11-${scenario}-${stamp}.wav`)
    const json = join(outDir, `rev11-${scenario}-${stamp}.json`)
    copyFileSync(result.audio.path, copy)
    writeFileSync(json, JSON.stringify(base, null, 2))
    base.saved = { wav: copy, json }
    return base
  } finally {
    await stopCaptureService(state)
    if (profile) killBrowserByProfile(profile)
    if (server) server.kill()
    if (profile) {
      await sleep(500)
      try { rmSync(profile, { recursive: true, force: true }) } catch { /* profile still held by a dying browser */ }
    }
    if (serveDir) {
      try { rmSync(serveDir, { recursive: true, force: true }) } catch { /* served files are temp only */ }
    }
  }
}

try {
  const out = await runScenario()
  console.log(JSON.stringify(out, null, 2))
} catch (error) {
  console.error(JSON.stringify({ ok: false, scenario, error: error.message }))
  process.exitCode = 1
}
