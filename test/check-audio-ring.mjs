// End-to-end gate for the audio ring service on the real default WASAPI
// endpoint. Nothing here synthesizes or plays audio: the capture scenarios use
// whatever the machine is actually playing, so run it while music is audible.
// A idle buffer   -> 409 buffer_too_short, no file
// B real playback -> timed snapshot WAV at device rate, no downsampling
// C silent stream -> 409 silent_stream through the documented zero-fill hook
// D device error  -> 503 audio_unavailable through the documented hook
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { findPython, sleep } from './browser-helpers.mjs'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const python = findPython()
const failures = []
const evidence = {}
const check = (condition, message) => {
  if (!condition) failures.push(message)
}

function run(command, args, timeoutMs = 20000) {
  return new Promise((resolveRun) => {
    const child = spawn(command, args, { cwd: repoRoot, windowsHide: true })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => child.kill(), timeoutMs)
    child.stdout.on('data', (chunk) => (stdout += chunk))
    child.stderr.on('data', (chunk) => (stderr += chunk))
    child.on('exit', (code) => {
      clearTimeout(timer)
      resolveRun({ code, stdout: stdout.trim(), stderr: stderr.trim() })
    })
    child.on('error', (error) => {
      clearTimeout(timer)
      resolveRun({ code: -1, stdout, stderr: String(error) })
    })
  })
}

async function getJson(path) {
  const started = Date.now()
  const response = await fetch(`http://127.0.0.1:${path}`)
  const body = await response.json()
  return { status: response.status, body, ms: Date.now() - started }
}

async function waitForStatus(port, predicate, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const { body } = await getJson(`${port}/status`)
      if (predicate(body)) return body
    } catch {
      // service not up yet
    }
    await sleep(150)
  }
  return null
}

function startService(args) {
  return spawn(python, ['scripts/audio_ring.py', ...args], {
    cwd: repoRoot,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

function clipDir() {
  return join(process.env.TEMP || tmpdir(), 'dsh-listen-together')
}

function listClips() {
  try {
    return readdirSync(clipDir()).filter((name) => name.startsWith('clip-'))
  } catch {
    return []
  }
}

function readWav(file) {
  const header = readFileSync(file, { length: 44 })
  const info = {
    riff: header.toString('ascii', 0, 4),
    wave: header.toString('ascii', 8, 12),
    format: header.readUInt16LE(20),
    channels: header.readUInt16LE(22),
    sampleRate: header.readUInt32LE(24),
    bits: header.readUInt16LE(34),
    dataBytes: header.readUInt32LE(40),
    totalBytes: statSync(file).size,
  }
  info.seconds = Math.round((info.dataBytes / (info.sampleRate * info.channels * (info.bits / 8))) * 100) / 100
  return info
}

async function stopService(service, port) {
  try {
    await getJson(`${port}/stop`)
  } catch {
    // already gone
  }
  await sleep(600)
  return service.exitCode
}

async function main() {
  const workDir = mkdtempSync(join(tmpdir(), 'lt-gate-audio-'))
  const portA = 38840 + Math.floor(Math.random() * 40)
  const portB = portA + 1
  const portC = portA + 2

  const selftest = await run(python, ['scripts/audio_ring.py', '--self-test'])
  const selftestJson = JSON.parse(selftest.stdout.split('\n').pop() || '{}')
  evidence.selftest = selftestJson
  check(selftest.code === 0 && selftestJson.ok === true, `self-test failed: ${selftest.stdout} ${selftest.stderr}`)

  // Fail fast when the machine has no openable output endpoint: the rest of the
  // gate would otherwise spin for minutes without ever producing real audio.
  const probe = await run(python, ['scripts/audio_ring.py', '--probe'], 15000)
  const probeJson = JSON.parse(probe.stdout.split('\n').pop() || '{}')
  evidence.probe = probeJson
  if (probeJson.ok !== true && probeJson.error === 'device_unavailable') {
    failures.push(`environment: default WASAPI loopback refuses to open (${probeJson.detail ?? 'device_unavailable'})`)
    const summary = { ok: false, failures, evidence }
    writeFileSync(join(tmpdir(), 'lt-gate-audio-last.json'), JSON.stringify(summary, null, 2))
    console.log(JSON.stringify(summary, null, 2))
    process.exit(1)
  }

  // A: idle endpoint -> explicit short-buffer reason, no WAV.
  const serviceA = startService(['--service', '--port', String(portA), '--buffer-seconds', '10'])
  const up = await waitForStatus(portA, (body) => body.ok === true)
  check(up !== null, 'service A never answered /status')
  if (up) {
    const idle = await getJson(`${portA}/snapshot?seconds=5`)
    evidence.idle = { status: idle.status, body: idle.body }
    check(idle.status === 409 && idle.body.error === 'buffer_too_short', 'idle snapshot should be 409 buffer_too_short')
    check(!idle.body.path, 'idle snapshot must not write a file')
  }

  // B: whatever the machine is playing -> timed snapshot with a device-rate WAV.
  const playing = await waitForStatus(portA, (body) => body.buffered_sec >= 5.5 && body.peak > 0.01, 25000)
  evidence.playing = playing && { buffered_sec: playing.buffered_sec, peak: playing.peak, sample_rate: playing.sample_rate, channels: playing.channels }
  check(playing !== null, 'no audible playback on the default endpoint; start real music and rerun')
  if (playing) {
    const snap = await getJson(`${portA}/snapshot?seconds=5`)
    evidence.snapshot = { status: snap.status, ms: snap.ms, body: snap.body, player: 'system mix' }
    check(snap.status === 200, `snapshot status ${snap.status}: ${JSON.stringify(snap.body)}`)
    check(snap.ms < 200, `snapshot took ${snap.ms} ms (budget 200 ms)`)
    check(snap.body.path && readFileSync(snap.body.path).length > 0, 'snapshot path missing or empty')
    if (snap.body.path) {
      const wav = readWav(snap.body.path)
      evidence.wav = wav
      check(wav.riff === 'RIFF' && wav.wave === 'WAVE', 'not a RIFF/WAVE file')
      check(wav.format === 1 && wav.bits === 16, `unexpected WAV layout ${JSON.stringify(wav)}`)
      check(wav.channels === snap.body.channels, `WAV channels ${wav.channels} != contract ${snap.body.channels}`)
      check(wav.sampleRate === snap.body.sample_rate, `WAV rate ${wav.sampleRate} != contract ${snap.body.sample_rate}`)
      check(wav.sampleRate >= 44100, `sample rate ${wav.sampleRate} below the 44.1 kHz floor`)
      check((wav.totalBytes * 8) / wav.seconds > 320000, `bitrate ${Math.round((wav.totalBytes * 8) / wav.seconds)} below 320 kbps`)
      check(wav.seconds >= 4.9 && wav.seconds <= 5.1, `snapshot seconds=${wav.seconds}`)
      check(snap.body.peak > 0.01, `peak ratio ${snap.body.peak} should exceed 0.01`)
    }
  }

  // C: a silent stream must not produce a file.
  const serviceB = startService(['--service', '--port', String(portB), '--buffer-seconds', '6', '--simulate-silence'])
  const silentFilled = await waitForStatus(portB, (body) => body.buffered_sec >= 2.5, 15000)
  check(silentFilled !== null, 'silent hook did not fill the buffer')
  if (silentFilled) {
    const silentSnap = await getJson(`${portB}/snapshot?seconds=5`)
    evidence.silent = { status: silentSnap.status, body: silentSnap.body }
    check(silentSnap.status === 409 && silentSnap.body.error === 'silent_stream', 'silent stream should be 409 silent_stream')
    check(!silentSnap.body.path, 'silent stream must not write a file')
  }

  // D: device error contract hook. A real device failure cannot be forced
  // without taking the endpoint away from the user's Dolby Access chain.
  const clipsBefore = listClips()
  const serviceC = startService(['--service', '--port', String(portC), '--simulate-device-error', 'device_unavailable'])
  const unavailableStatus = await waitForStatus(portC, (body) => body.ok === true)
  check(unavailableStatus !== null, 'service C never answered /status')
  if (unavailableStatus) {
    check(unavailableStatus.audio_unavailable_reason === 'device_unavailable', `status reason ${unavailableStatus.audio_unavailable_reason}`)
    const unavailable = await getJson(`${portC}/snapshot?seconds=5`)
    evidence.unavailable = { status: unavailable.status, body: unavailable.body }
    check(unavailable.status === 503 && unavailable.body.error === 'audio_unavailable', 'device error should be 503 audio_unavailable')
    check(!unavailable.body.path, 'device error must not write a file')
    check(listClips().length === clipsBefore.length, 'device error wrote a clip')
  }

  for (const [service, port] of [
    [serviceA, portA],
    [serviceB, portB],
    [serviceC, portC],
  ]) {
    const exitCode = await stopService(service, port)
    check(exitCode === 0 || exitCode === null, `service on ${port} exited ${exitCode}`)
  }

  const summary = { ok: failures.length === 0, failures, evidence }
  writeFileSync(join(tmpdir(), 'lt-gate-audio-last.json'), JSON.stringify(summary, null, 2))
  console.log(JSON.stringify(summary, null, 2))
  process.exit(failures.length === 0 ? 0 : 1)
}

main().catch((error) => {
  console.error(JSON.stringify({ ok: false, failures: [error.stack || String(error)] }))
  process.exit(1)
})
