import assert from 'node:assert/strict'
import test from 'node:test'
import { resolveMediaControl } from './mediaControlPolicy.ts'

const baseContext = {
  systemSourced: true,
  isPlaying: false,
  nowMs: 10_000,
  lastDeviceChangeAtMs: 9_500,
  lastSystemWakeAtMs: 0,
  lastSystemPauseAtMs: 0,
  deviceSuppressMs: 10_000,
  wakeSuppressMs: 8_000,
  autoResumePairMs: 8_000
}

test('device-change toggle cannot resume a paused track', () => {
  assert.deepEqual(
    resolveMediaControl({ ...baseContext, name: 'toggle' }),
    { action: 'ignore', reason: 'device change' }
  )
})

test('device-change toggle still pauses an actively playing track', () => {
  assert.deepEqual(
    resolveMediaControl({ ...baseContext, name: 'toggle', isPlaying: true }),
    { action: 'pause', reason: 'device change' }
  )
})

test('user toggle outside suppression remains a toggle', () => {
  assert.deepEqual(
    resolveMediaControl({
      ...baseContext,
      name: 'toggle',
      lastDeviceChangeAtMs: 0,
      lastSystemWakeAtMs: 0,
      lastSystemPauseAtMs: 0
    }),
    { action: 'toggle' }
  )
})
