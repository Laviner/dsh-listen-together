// Gate for scripts/smtc_now.ps1, run against whatever the machine is really
// playing: no test tone is generated or played here.
// 1 self-test        -> parser contract only
// 2 real playback    -> active track from SMTC (or a window fallback)
// 3 forced window    -> window branch contract (track or explicit reason)
// 4 title filter     -> a missing title yields no_matching_session
import { spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const script = join(root, 'scripts', 'smtc_now.ps1')
const shell = process.env.SystemRoot
  ? join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  : 'powershell.exe'

const failures = []
const evidence = {}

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

async function main() {
  evidence.shell = shell

  const selftest = runScript(['-SelfTest'], 60000)
  evidence.selftest = { elapsed: selftest.elapsed, json: selftest.json }
  if (selftest.status !== 0 || !selftest.json) {
    failures.push(`self-test failed (${selftest.status}): ${selftest.stdout} ${selftest.stderr}`)
  } else if (selftest.json.parseOk !== true) {
    failures.push(`self-test parseOk false: ${JSON.stringify(selftest.json.parse)}`)
  }

  // Warm run: the plugin pays this path on every listen_now call.
  const real = runScript(['-Trace'])
  evidence.real = { elapsed: real.elapsed, json: real.json }
  if (real.status !== 0 || !real.json) {
    failures.push(`real run not JSON (${real.status}): ${real.stdout} ${real.stderr}`)
  } else {
    if (real.json.active !== true) failures.push(`no real playback detected: ${JSON.stringify(real.json)} (start media and rerun)`)
    if (!['smtc', 'window'].includes(real.json.source)) failures.push(`real run source=${real.json.source}`)
    if (!real.json.title) failures.push('real run has no title')
    if (real.elapsed >= 1500) failures.push(`real run took ${real.elapsed} ms (budget 1500 ms)`)
  }

  // Window branch contract: with -ForceWindow the SMTC branch is skipped, so
  // either an audible window exposes a track or the reason is explicit.
  const windowRun = runScript(['-Trace', '-ForceWindow'])
  evidence.window = { elapsed: windowRun.elapsed, json: windowRun.json }
  if (windowRun.status !== 0 || !windowRun.json) {
    failures.push(`window run failed (${windowRun.status}): ${windowRun.stdout} ${windowRun.stderr}`)
  } else {
    if (windowRun.json.active === true) {
      if (windowRun.json.source !== 'window') failures.push(`window run source=${windowRun.json.source}, expected window`)
      if (!windowRun.json.title) failures.push('window run active without title')
    } else if (!windowRun.json.audio_unavailable_reason) {
      failures.push('window run inactive without a reason')
    }
    if (windowRun.elapsed >= 1500) failures.push(`window run took ${windowRun.elapsed} ms (budget 1500 ms)`)
  }

  // Title filter contract: a placeholder that cannot match anything must not
  // fall back to some other playing app.
  const noMatch = runScript(['-Trace', '-ExpectTitle', '__lt_no_match__'])
  evidence.noMatch = { elapsed: noMatch.elapsed, json: noMatch.json }
  if (noMatch.status !== 0 || !noMatch.json) {
    failures.push(`no-match run failed (${noMatch.status}): ${noMatch.stdout} ${noMatch.stderr}`)
  } else {
    if (noMatch.json.active !== false) failures.push(`no-match run active=${noMatch.json.active}`)
    if (noMatch.json.audio_unavailable_reason !== 'no_matching_session') failures.push(`no-match reason=${noMatch.json.audio_unavailable_reason}`)
    if (noMatch.elapsed >= 1500) failures.push(`no-match run took ${noMatch.elapsed} ms (budget 1500 ms)`)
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
