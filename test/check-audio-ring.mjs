// End-to-end gate for the audio ring service: opens the real default WASAPI
// loopback, records a timed /snapshot, inspects the WAV, and exercises the
// unavailable paths. Runs on the machine that plays music, no mocks.
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, statSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const python = process.env.PYTHON || 'python'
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
    await new Promise((done) => setTimeout(done, 150))
  }
  return null
}

function startService(args) {
  const child = spawn(python, ['scripts/audio_ring.py', ...args], {
    cwd: repoRoot,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let firstLine = ''
  child.stdout.on('data', (chunk) => {
    if (!firstLine) firstLine += chunk
  })
  return { child, firstLine: () => firstLine.trim() }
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

function playTone(file, title, seconds) {
  const script = [
    'Add-Type -AssemblyName PresentationCore,WindowsBase',
    `$host.UI.RawUI.WindowTitle = '${title}'`,
    '$mp = New-Object System.Windows.Media.MediaPlayer',
    `$mp.Open([uri]'${file}')`,
    '$mp.Volume = 1.0',
    '$mp.Play()',
    `Start-Sleep -Seconds ${seconds}`,
  ].join('\n')
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  return spawn('powershell.exe', ['-NoProfile', '-EncodedCommand', encoded], { stdio: 'ignore', windowsHide: true })
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

async function main() {
  const workDir = mkdtempSync(join(tmpdir(), 'lt-gate-audio-'))
  const tonePath = join(workDir, 'tone.wav')
  const silentPath = join(workDir, 'silent.wav')
  const portA = 38800 + Math.floor(Math.random() * 50)
  const portB = portA + 1
  const portC = portA + 2

  const selftest = await run(python, ['scripts/audio_ring.py', '--self-test'])
  const selftestJson = JSON.parse(selftest.stdout.split('\n').pop() || '{}')
  evidence.selftest = selftestJson
  check(selftest.code === 0 && selftestJson.ok === true, `self-test failed: ${selftest.stdout} ${selftest.stderr}`)

  const tone = await run(python, ['scripts/audio_ring.py', '--write-tone', tonePath, '--tone-seconds', '8'])
  check(tone.code === 0 && existsSync(tonePath), `tone write failed: ${tone.stderr}`)
  const silent = await run(python, ['scripts/audio_ring.py', '--write-tone', silentPath, '--tone-seconds', '4', '--tone-amplitude', '0'])
  check(silent.code === 0 && existsSync(silentPath), `silent write failed: ${silent.stderr}`)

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

  // B: real audio -> timed snapshot with a valid WAV.
  const player = playTone(tonePath, 'LT Gate - Tone', 8)
  const filled = await waitForStatus(portA, (body) => body.buffered_sec >= 5.5, 14000)
  check(filled !== null, `loopback produced no frames (buffered_sec=${filled && filled.buffered_sec})`)
  if (filled) {
    const snap = await getJson(`${portA}/snapshot?seconds=5`)
    evidence.snapshot = { status: snap.status, ms: snap.ms, body: snap.body }
    check(snap.status === 200, `snapshot status ${snap.status}: ${JSON.stringify(snap.body)}`)
    check(snap.ms < 200, `snapshot took ${snap.ms} ms (budget 200 ms)`)
    if (snap.body.path) {
      check(existsSync(snap.body.path), 'snapshot path does not exist')
      const wav = readWav(snap.body.path)
      evidence.wav = wav
      check(wav.riff === 'RIFF' && wav.wave === 'WAVE', 'not a RIFF/WAVE file')
      check(wav.format === 1 && wav.channels === 1 && wav.sampleRate === 16000 && wav.bits === 16, `unexpected WAV layout ${JSON.stringify(wav)}`)
      check(wav.seconds >= 4.9 && wav.seconds <= 5.1, `snapshot seconds=${wav.seconds}`)
      check(wav.totalBytes < 1.5 * 1024 * 1024, `snapshot ${wav.totalBytes} bytes exceeds 1.5 MB`)
      check(snap.body.peak > 0.01, `peak ratio ${snap.body.peak} should exceed 0.01`)
    }
  }
  player.kill()

  // C: a silent stream must not produce a file.
  const serviceB = startService(['--service', '--port', String(portB), '--buffer-seconds', '6'])
  await waitForStatus(portB, (body) => body.ok === true)
  const silentPlayer = playTone(silentPath, 'LT Gate - Silent', 4)
  const silentFilled = await waitForStatus(portB, (body) => body.buffered_sec >= 2.5, 10000)
  check(silentFilled !== null, 'silent playback did not fill the buffer')
  if (silentFilled) {
    const silentSnap = await getJson(`${portB}/snapshot?seconds=5`)
    evidence.silent = { status: silentSnap.status, body: silentSnap.body }
    check(silentSnap.status === 409 && silentSnap.body.error === 'silent_stream', 'silent stream should be 409 silent_stream')
    check(!silentSnap.body.path, 'silent stream must not write a file')
  }
  silentPlayer.kill()

  // D: a device error -> 503 with a reason, process stays up, no file.
  const serviceC = startService(['--service', '--port', String(portC), '--simulate-device-error', 'atmos_bypass'])
  const simulated = await waitForStatus(portC, (body) => body.ok === true)
  check(simulated !== null, 'service C never answered /status')
  if (simulated) {
    check(simulated.audio_unavailable_reason === 'atmos_bypass', `status reason ${simulated.audio_unavailable_reason}`)
    const unavailable = await getJson(`${portC}/snapshot?seconds=5`)
    evidence.unavailable = { status: unavailable.status, body: unavailable.body }
    check(unavailable.status === 503 && unavailable.body.error === 'audio_unavailable', 'device error should be 503 audio_unavailable')
    check(unavailable.body.audio_unavailable_reason === 'atmos_bypass', 'unavailable reason missing')
    check(!unavailable.body.path, 'unavailable snapshot must not write a file')
    const alive = await getJson(`${portC}/status`)
    check(alive.status === 200 && alive.body.ok === true, 'service died after a device error')
  }

  for (const service of [serviceA, serviceB, serviceC]) {
    try {
      await getJson(`${service === serviceA ? portA : service === serviceB ? portB : portC}/stop`)
    } catch {
      // already gone
    }
    await new Promise((done) => setTimeout(done, 600))
    check(service.child.exitCode === 0 || service.child.exitCode === null, `service exited ${service.child.exitCode}`)
  }

  const summary = { ok: failures.length === 0, failures, evidence }
  console.log(JSON.stringify(summary, null, 2))
  process.exit(failures.length === 0 ? 0 : 1)
}

main().catch((error) => {
  console.error(JSON.stringify({ ok: false, failures: [String(error)] }))
  process.exit(1)
})
