export type MediaControlName = 'play' | 'pause' | 'toggle'

export interface MediaControlContext {
  name: MediaControlName
  systemSourced: boolean
  isPlaying: boolean
  nowMs: number
  lastDeviceChangeAtMs: number
  lastSystemWakeAtMs: number
  lastSystemPauseAtMs: number
  deviceSuppressMs: number
  wakeSuppressMs: number
  autoResumePairMs: number
}

export type MediaControlDecision =
  | { action: 'ignore'; reason?: string }
  | { action: 'pause'; reason?: string }
  | { action: 'toggle' }

export const resolveMediaControl = (context: MediaControlContext): MediaControlDecision => {
  const {
    name,
    systemSourced,
    isPlaying,
    nowMs,
    lastDeviceChangeAtMs,
    lastSystemWakeAtMs,
    lastSystemPauseAtMs,
    deviceSuppressMs,
    wakeSuppressMs,
    autoResumePairMs
  } = context

  const inDeviceChangeWindow =
    systemSourced && nowMs - lastDeviceChangeAtMs < deviceSuppressMs
  const inSystemWakeWindow =
    systemSourced && nowMs - lastSystemWakeAtMs < wakeSuppressMs
  const inAutoResumePairWindow =
    systemSourced && nowMs - lastSystemPauseAtMs < autoResumePairMs
  const suppressSystemResume =
    inDeviceChangeWindow || inSystemWakeWindow || inAutoResumePairWindow
  const reason = inDeviceChangeWindow
    ? 'device change'
    : inSystemWakeWindow
      ? 'system wake'
      : inAutoResumePairWindow
        ? 'after system pause'
        : undefined

  if (name === 'play') {
    // System play is never an explicit user action. Keep it inert so a stale
    // Now Playing session cannot resume a paused track.
    return { action: 'ignore', reason }
  }

  if (name === 'pause') {
    if (isPlaying) return { action: 'pause', reason }
    return { action: 'ignore', reason: reason || 'already paused' }
  }

  // A system toggle is how some headphones report a device transition. During
  // a suppression window it must never turn a paused track into playback.
  if (suppressSystemResume) {
    return isPlaying ? { action: 'pause', reason } : { action: 'ignore', reason }
  }

  return { action: 'toggle' }
}
