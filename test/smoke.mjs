import assert from 'node:assert/strict'
import test from 'node:test'

import { normalizeConfig } from '../index.js'

test('defaults compile and clamp nothing', () => {
  const settings = normalizeConfig({})
  assert.equal(settings.port, 38651)
  assert.equal(settings.bufferSeconds, 30)
  assert.equal(settings.defaultSeconds, 20)
  assert.equal(settings.audioModelPatterns.length, 5)
  assert.ok(settings.audioModelPatterns.every((pattern) => pattern instanceof RegExp))
})

test('unknown model ids can be added by pattern alone', () => {
  const settings = normalizeConfig({ audioModelPatterns: ['^gemini-4-', '^k[0-9]+'] })
  assert.ok(settings.audioModelPatterns.some((pattern) => pattern.test('gemini-4-hydrogen')))
  assert.ok(settings.audioModelPatterns.some((pattern) => pattern.test('k2.5-audio-preview')))
  assert.ok(!settings.audioModelPatterns.some((pattern) => pattern.test('gpt-6.3-astra')))
})

test('out-of-range values fail at load, not at first use', () => {
  assert.throws(() => normalizeConfig({ port: 80 }), /port/)
  assert.throws(() => normalizeConfig({ bufferSeconds: 0 }), /bufferSeconds/)
  assert.throws(() => normalizeConfig({ minSeconds: 30, maxSeconds: 10 }), /minSeconds/)
  assert.throws(() => normalizeConfig({ defaultSeconds: 99 }), /defaultSeconds/)
  assert.throws(() => normalizeConfig({ audioModelPatterns: ['('] }), /does not compile/)
  assert.throws(() => normalizeConfig({ audioModelPatterns: [] }), /non-empty/)
})
