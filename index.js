export const name = 'listen-together'
export const inject = []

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
}

export function apply(ctx, config = {}) {
  const settings = normalizeConfig(config)
  if (!settings.enabled) return
  // The tool, the slash command and the capture service arrive in later
  // steps. A scaffold that registers nothing cannot break a live session.
  void ctx
  void settings
}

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
