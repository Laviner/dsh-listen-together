import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const script = join(root, 'scripts', 'smtc_now.ps1')
const shell = process.env.SystemRoot ? join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : 'powershell.exe'
const result = spawnSync(shell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-SelfTest'], { encoding: 'utf8' })

if (result.error) {
  console.error(`failed to run PowerShell: ${result.error.message}`)
  process.exit(1)
}
if (result.status !== 0) {
  console.error(`self-test exited with ${result.status}\n${result.stderr}`)
  process.exit(1)
}

let report
try {
  report = JSON.parse(result.stdout.trim())
} catch (error) {
  console.error(`self-test output is not JSON: ${error.message}\n${result.stdout}`)
  process.exit(1)
}

const failures = []
if (report.parseOk !== true) {
  for (const item of report.parse ?? []) {
    if (!item.ok) failures.push(`title parse: ${JSON.stringify(item)}`)
  }
  if (failures.length === 0) failures.push('parseOk is not true')
}
if (report.audio?.played !== true) failures.push(`tone playback did not start: ${report.audio?.error ?? 'unknown'}`)
if (report.audio?.detectedSelf !== true) failures.push(`WASAPI probe did not report the test process: ${JSON.stringify(report.audio?.details)}`)

if (failures.length > 0) {
  console.error(failures.join('\n'))
  process.exit(1)
}
console.log(`smtc self-test ok (${report.psVersion})`)
