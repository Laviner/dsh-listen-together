// Shared helpers for the hardware gates: a real Chromium media session that
// plays a local tone, off-screen so no window ever appears, plus process
// cleanup. Both the SMTC gate and the audio gate use one real player instead of
// hand-written fakes.
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const projectRoot = dirname(dirname(fileURLToPath(import.meta.url)))
export const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

export function findPython() {
  // The WindowsApps alias for python is a stub that fails spawn with UNKNOWN,
  // so probe the env override and PATH before falling back to the bare name.
  for (const candidate of [process.env.PYTHON, process.env.DSH_LISTEN_PYTHON, 'python']) {
    if (!candidate) continue
    const probe = spawnSync(candidate, ['-c', 'import pyaudiowpatch'], { windowsHide: true, stdio: 'ignore' })
    if (probe.status === 0) return candidate
  }
  return 'python'
}

export function findBrowser() {
  const candidates = [
    join(process.env.ProgramFiles || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    join(process.env.ProgramFiles || 'C:\\Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  ]
  return candidates.find((candidate) => existsSync(candidate)) || ''
}

export function killTree(pid) {
  if (!pid) return
  spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'])
}

// The spawned chrome.exe is often only a launcher that hands off to another
// process, so killing its pid leaves the real browser (and its audio session)
// alive. Match every chrome/msedge process that carries this profile path.
export function killBrowserByProfile(profile) {
  const marker = profile.replace(/'/g, "''")
  const command = [
    `$marker='${marker}'`,
    "foreach($name in 'chrome.exe','msedge.exe'){",
    '  Get-CimInstance Win32_Process -Filter "Name=\'$name\'" -ErrorAction SilentlyContinue |',
    '    Where-Object { $_.CommandLine -and $_.CommandLine.Contains($marker) } |',
    '    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }',
    '}',
  ].join('\n')
  spawnSync('powershell.exe', ['-NoProfile', '-Command', command])
}

export async function startToneServer(ports = [38720, 38721, 38722, 38723]) {
  for (const port of ports) {
    const server = spawn(findPython(), ['-m', 'http.server', String(port), '--bind', '127.0.0.1', '--directory', join(projectRoot, 'test')], {
      stdio: 'ignore',
    })
    for (let attempt = 0; attempt < 20; attempt += 1) {
      await sleep(150)
      try {
        const response = await fetch(`http://127.0.0.1:${port}/browser-player.html`)
        if (response.ok) return { port, server }
      } catch {
        // server not listening yet
      }
    }
    server.kill()
  }
  throw new Error('could not start the tone HTTP server')
}

// A clean clone has no tracked WAV fixtures, so the Chrome scenario generates
// its own audible source. Keep the format the capture path expects: 48 kHz,
// stereo, 16-bit PCM.
export function writeToneWav(file, seconds = 12) {
  const rate = 48000
  const frames = rate * seconds
  const buffer = Buffer.alloc(44 + frames * 4)
  buffer.write('RIFF', 0, 'ascii')
  buffer.writeUInt32LE(36 + frames * 4, 4)
  buffer.write('WAVE', 8, 'ascii')
  buffer.write('fmt ', 12, 'ascii')
  buffer.writeUInt32LE(16, 16)
  buffer.writeUInt16LE(1, 20)
  buffer.writeUInt16LE(2, 22)
  buffer.writeUInt32LE(rate, 24)
  buffer.writeUInt32LE(rate * 4, 28)
  buffer.writeUInt16LE(4, 32)
  buffer.writeUInt16LE(16, 34)
  buffer.write('data', 36, 'ascii')
  buffer.writeUInt32LE(frames * 4, 40)
  for (let i = 0; i < frames; i += 1) {
    const sample = Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 0.2 * 32767)
    buffer.writeInt16LE(sample, 44 + i * 4)
    buffer.writeInt16LE(sample, 46 + i * 4)
  }
  writeFileSync(file, buffer)
}

export function launchBrowser({ browser, url, profile }) {
  return spawn(
    browser,
    [
      '--no-first-run',
      '--no-default-browser-check',
      '--autoplay-policy=no-user-gesture-required',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      `--user-data-dir=${profile}`,
      `--app=${url}`,
      '--window-position=-30000,-30000',
      '--window-size=200,120',
    ],
    { stdio: 'ignore' },
  )
}

export function browserUrl(port, params) {
  const query = new URLSearchParams(params)
  return `http://127.0.0.1:${port}/browser-player.html?${query}`
}
