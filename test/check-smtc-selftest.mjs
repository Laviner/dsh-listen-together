// Gate for scripts/smtc_now.ps1: runs the real script through powershell.exe
// three ways (self-test, playing window, idle), records timing and raw JSON,
// and fails if the window fallback or idle contract breaks.
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const script = join(root, 'scripts', 'smtc_now.ps1')
const python = process.env.PYTHON || 'python'
const shell = process.env.SystemRoot
  ? join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  : 'powershell.exe'

const failures = []
const evidence = {}
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

function runScript(extraArgs = [], timeoutMs = 20000) {
  const started = Date.now()
  const result = spawnSync(shell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, ...extraArgs], {
    encoding: 'utf8',
    timeout: timeoutMs,
  })
  const elapsed = Date.now() - started
  const stdout = (result.stdout || '').trim()
  let json = null
  try {
    json = JSON.parse(stdout.split('\n').pop())
  } catch {
    json = null
  }
  return { elapsed, status: result.status, stdout, stderr: (result.stderr || '').trim(), json }
}

function playWithTitle(file, title) {
  const result = spawnSync(
    shell,
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(root, 'test', 'play-tone.ps1'), '-Path', file, '-Title', title],
    { encoding: 'utf8' },
  )
  const pid = Number.parseInt((result.stdout || '').trim(), 10)
  return Number.isFinite(pid) ? pid : 0
}

function killPlayer(pid) {
  if (!pid) return
  spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'])
}

async function main() {
  evidence.shell = shell

  const selftest = runScript(['-SelfTest'], 60000)
  evidence.selftest = { elapsed: selftest.elapsed, json: selftest.json }
  if (selftest.status !== 0 || !selftest.json) {
    failures.push(`self-test failed (${selftest.status}): ${selftest.stdout} ${selftest.stderr}`)
  } else {
    if (selftest.json.parseOk !== true) failures.push(`self-test parseOk false: ${JSON.stringify(selftest.json.parse)}`)
    if (selftest.json.audio?.played !== true) failures.push('self-test tone did not play')
    if (selftest.json.audio?.detectedSelf !== true) failures.push('self-test WASAPI probe missed its own process')
  }

  // The first run compiles the WASAPI probe into %TEMP%; measure the warm path
  // the plugin actually hits on every /listen call.
  const warmup = runScript([], 30000)
  evidence.warmup = { elapsed: warmup.elapsed, status: warmup.status }

  const workDir = mkdtempSync(join(tmpdir(), 'lt-gate-smtc-'))
  const tonePath = join(workDir, 'tone.wav')
  const tone = spawnSync(python, ['scripts/audio_ring.py', '--write-tone', tonePath, '--tone-seconds', '10'], {
    cwd: root,
    encoding: 'utf8',
  })
  if (tone.status !== 0 || !existsSync(tonePath)) failures.push(`tone write failed: ${tone.stderr}`)

  const playerPid = playWithTitle(tonePath, '晴天 - 周杰伦')
  await sleep(2600)
  const windowRun = runScript(['-Trace'], 20000)
  evidence.window = { elapsed: windowRun.elapsed, json: windowRun.json }
  if (windowRun.status !== 0 || !windowRun.json) {
    failures.push(`window run failed (${windowRun.status}): ${windowRun.stdout} ${windowRun.stderr}`)
  } else {
    if (windowRun.json.active !== true) failures.push(`window run active=false: ${windowRun.stdout}`)
    if (windowRun.json.source !== 'window') failures.push(`window run source=${windowRun.json.source}, expected window`)
    if (windowRun.json.title !== '晴天') failures.push(`window title=${JSON.stringify(windowRun.json.title)}`)
    if (windowRun.json.artist !== '周杰伦') failures.push(`window artist=${JSON.stringify(windowRun.json.artist)}`)
    if (windowRun.elapsed >= 800) failures.push(`window run took ${windowRun.elapsed} ms (budget 800 ms)`)
  }
  killPlayer(playerPid)

  let idleRun = null
  for (let attempt = 0; attempt < 4; attempt += 1) {
    await sleep(1200)
    idleRun = runScript(['-Trace'], 20000)
    if (idleRun.json && idleRun.json.active === false) break
  }
  evidence.idle = { elapsed: idleRun.elapsed, json: idleRun.json }
  if (!idleRun.json) {
    failures.push(`idle run not JSON: ${idleRun.stdout} ${idleRun.stderr}`)
  } else {
    if (idleRun.json.active !== false) failures.push(`idle run active=${idleRun.json.active}; stop music playback and rerun`)
    if (!idleRun.json.audio_unavailable_reason) failures.push('idle run missing audio_unavailable_reason')
    if (idleRun.elapsed >= 800) failures.push(`idle run took ${idleRun.elapsed} ms (budget 800 ms)`)
  }

  const summary = { ok: failures.length === 0, failures, evidence }
  writeFileSync(join(tmpdir(), 'lt-gate-smtc-last.json'), JSON.stringify(summary, null, 2))
  console.log(JSON.stringify(summary, null, 2))
  process.exit(failures.length === 0 ? 0 : 1)
}

main().catch((error) => {
  console.error(JSON.stringify({ ok: false, failures: [String(error)] }))
  process.exit(1)
})
