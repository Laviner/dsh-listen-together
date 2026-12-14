// End-to-end gate for the audio ring service, on the real default WASAPI
// endpoint:
// A idle buffer      -> 409 buffer_too_short, no file
// B real browser     -> timed snapshot WAV from a real Chromium media session
// C silent stream    -> 409 silent_stream, no file
// D real exclusive   -> a second process holds the endpoint exclusively, the
//                      service must report the device error and 503 without a file
// E simulated Atmos  -> contract hook only, labelled as simulated
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { browserUrl, findBrowser, findPython, killBrowserByProfile, killTree, launchBrowser, sleep, startToneServer } from './browser-helpers.mjs'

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

function playSilent(file, seconds) {
  const script = [
    'Add-Type -AssemblyName PresentationCore,WindowsBase',
    '$mp = New-Object System.Windows.Media.MediaPlayer',
    `$mp.Open([uri]'${file}')`,
    '$mp.Volume = 1.0',
    '$mp.Play()',
    `Start-Sleep -Seconds ${seconds}`,
  ].join('\n')
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  return spawn('powershell.exe', ['-NoProfile', '-EncodedCommand', encoded], { stdio: 'ignore', windowsHide: true })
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
  const tonePath = join(workDir, 'tone.wav')
  const silentPath = join(workDir, 'silent.wav')
  const portA = 38800 + Math.floor(Math.random() * 40)
  const portB = portA + 1
  const portC = portA + 2
  const portD = portA + 3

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
    failures.push(`environment: default WASAPI loopback refuses to open (${probeJson.detail ?? 'device_unavailable'}); restore an output device and rerun`)
    const summary = { ok: false, failures, evidence }
    writeFileSync(join(tmpdir(), 'lt-gate-audio-last.json'), JSON.stringify(summary, null, 2))
    console.log(JSON.stringify(summary, null, 2))
    process.exit(1)
  }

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

  // B: real browser media session -> timed snapshot with a valid WAV.
  const browser = findBrowser()
  if (!browser) {
    failures.push('no Chrome or Edge found; the real-player slice needs a real browser media session')
  } else {
    const toneFile = join(repoRoot, 'test', 'lt_browser_tone.wav')
    const browserTone = await run(python, ['scripts/audio_ring.py', '--write-tone', 'test/lt_browser_tone.wav', '--tone-seconds', '40'])
    check(browserTone.code === 0 && existsSync(toneFile), `browser tone write failed: ${browserTone.stderr}`)
    const { port, server } = await startToneServer()
    const url = browserUrl(port, { src: 'lt_browser_tone.wav', title: '晴天', artist: '周杰伦', album: '叶惠美' })
    const profile = join(workDir, 'chrome-profile')
    const browserProcess = launchBrowser({ browser, url, profile })
    try {
      const filled = await waitForStatus(portA, (body) => body.buffered_sec >= 5.5, 20000)
      check(filled !== null, `real browser produced no loopback frames (buffered_sec=${filled && filled.buffered_sec})`)
      if (filled) {
        const snap = await getJson(`${portA}/snapshot?seconds=5`)
        evidence.snapshot = { status: snap.status, ms: snap.ms, body: snap.body, player: 'Chrome media session' }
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
    } finally {
      killTree(browserProcess.pid)
      killBrowserByProfile(profile)
      server.kill()
      await sleep(2000)
    }
  }

  // C: a silent stream must not produce a file.
  const serviceB = startService(['--service', '--port', String(portB), '--buffer-seconds', '6'])
  await waitForStatus(portB, (body) => body.ok === true)
  const silentPlayer = playSilent(silentPath, 4)
  const silentFilled = await waitForStatus(portB, (body) => body.buffered_sec >= 2.5, 10000)
  check(silentFilled !== null, 'silent playback did not fill the buffer')
  if (silentFilled) {
    const silentSnap = await getJson(`${portB}/snapshot?seconds=5`)
    evidence.silent = { status: silentSnap.status, body: silentSnap.body }
    check(silentSnap.status === 409 && silentSnap.body.error === 'silent_stream', 'silent stream should be 409 silent_stream')
    check(!silentSnap.body.path, 'silent stream must not write a file')
  }
  silentPlayer.kill()

  // D: real exclusive mode. A second process takes the endpoint exclusively
  // before the service starts; shared-mode loopback must fail with the WASAPI
  // error instead of producing silence.
  const holder = spawn(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(repoRoot, 'test', 'hold-exclusive.ps1'), '-HoldSeconds', '16'],
    { cwd: repoRoot, windowsHide: true },
  )
  let holderOut = ''
  holder.stdout.on('data', (chunk) => (holderOut += chunk))
  await sleep(4000)
  const clipsBefore = listClips()
  const serviceC = startService(['--service', '--port', String(portC)])
  const exclusiveStatus = await waitForStatus(portC, (body) => Boolean(body.audio_unavailable_reason), 12000)
  check(exclusiveStatus !== null, 'service never reported a device error under real exclusive mode')
  if (exclusiveStatus) {
    const exclusiveSnap = await getJson(`${portC}/snapshot?seconds=5`)
    evidence.exclusive = { holder: holderOut.trim(), status: exclusiveStatus, snapshot: exclusiveSnap.body, http: exclusiveSnap.status }
    check(exclusiveSnap.status === 503 && exclusiveSnap.body.error === 'audio_unavailable', 'real exclusive mode should be 503 audio_unavailable')
    check(exclusiveSnap.body.audio_unavailable_reason === 'device_unavailable', `real exclusive reason ${exclusiveSnap.body.audio_unavailable_reason}`)
    check(!exclusiveSnap.body.path, 'real exclusive mode must not write a file')
    const clipsAfter = listClips()
    check(clipsAfter.length === clipsBefore.length, `real exclusive mode wrote ${clipsAfter.length - clipsBefore.length} clip(s)`)
  }
  await new Promise((done) => holder.on('exit', done))
  evidence.exclusive = evidence.exclusive || {}
  evidence.exclusive.holder = holderOut.trim()
  check(holderOut.includes('"ok":true'), `exclusive holder failed: ${holderOut}`)
  const alive = await getJson(`${portC}/status`)
  check(alive.status === 200 && alive.body.ok === true, 'service died after a real exclusive-mode error')

  // E: simulated device error -> contract hook only (this machine has no way
  // to force a real Atmos bypass, and exclusive mode is covered for real above).
  const serviceD = startService(['--service', '--port', String(portD), '--simulate-device-error', 'device_unavailable'])
  const simulated = await waitForStatus(portD, (body) => body.ok === true)
  check(simulated !== null, 'service D never answered /status')
  if (simulated) {
    check(simulated.audio_unavailable_reason === 'device_unavailable', `status reason ${simulated.audio_unavailable_reason}`)
    const unavailable = await getJson(`${portD}/snapshot?seconds=5`)
    evidence.simulated = { status: unavailable.status, body: unavailable.body }
    check(unavailable.status === 503 && unavailable.body.error === 'audio_unavailable', 'simulated device error should be 503 audio_unavailable')
    check(!unavailable.body.path, 'simulated unavailable snapshot must not write a file')
  }

  for (const [service, port] of [
    [serviceA, portA],
    [serviceB, portB],
    [serviceC, portC],
    [serviceD, portD],
  ]) {
    const exitCode = await stopService(service, port)
    check(exitCode === 0 || exitCode === null, `service on ${port} exited ${exitCode}`)
  }

  const summary = { ok: failures.length === 0, failures, evidence }
  console.log(JSON.stringify(summary, null, 2))
  process.exit(failures.length === 0 ? 0 : 1)
}

main().catch((error) => {
  console.error(JSON.stringify({ ok: false, failures: [error.stack || String(error)] }))
  process.exit(1)
})
