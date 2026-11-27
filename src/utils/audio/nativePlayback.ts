import { useEqualizerStore } from '@renderer/store/Equalizer'
import { useAudioEffectsStore } from '@renderer/store/AudioEffects'
import { playSetting as usePlaySettingStore } from '@renderer/store/playSetting'
import { isLtInRoom } from '@renderer/utils/listenTogether/state'
import { isAppWindowVisible } from '@renderer/utils/appWindowState'

type NativeBackend = 'unknown' | 'mpv'

type NativeLoadOptions = {
  autoplay?: boolean
  startTime?: number
  volume?: number
  playbackRate?: number
  headers?: Record<string, string>
  referrer?: string
  userAgent?: string
  fadeIn?: boolean
  fadeInDurationMs?: number
}

type NativeSnapshot = {
  phase?: string
  url?: string | null
  currentTime?: number
  current_time?: number
  duration?: number | null
  volume?: number
  paused?: boolean
  playbackRate?: number
  playback_rate?: number
  generation?: number
  backendReady?: boolean
  backend_ready?: boolean
}

type NativeEventPayload = {
  reason?: string
  code?: string
  message?: string
  current_time?: number
  currentTime?: number
  duration?: number | null
  phase?: string
  state?: NativeSnapshot
}

const mpvApi = () => (window as any).api?.mpv

let backend: NativeBackend = 'unknown'
let probePromise: Promise<boolean> | null = null
let listenersInstalled = false
let stateTransitioning = false
let listenerCleanups: Array<() => void> = []
let currentUrl = ''
let currentGeneration = 0
let lastProgressAt = 0
let lastPublishedTime = -1
let lastSeekAt = 0
let lastErrorAt = 0
let lastErrorCode = ''
let endedGuardUntil = 0
let volumeFadeTimer: ReturnType<typeof setInterval> | null = null
let volumeFadeToken = 0
let currentMpvVolume = 80
let desiredVolume = 80
let lastPlaybackRate = 1
let lastAppliedFilterKey = ''
let filterSyncQueue: Promise<void> = Promise.resolve()
let lastPlayPublished = false
let lastPausePublished = false
let lastCanPlayPublished = false
let lastAppliedPlaybackRate: number | null = null
let mediaFileLoaded = false
let loadSessionToken = 0
let pendingFadeInDurationMs = 0

export type NativeLoadReadyReason = 'file-loaded' | 'error' | 'buffering' | 'timeout' | 'cancelled'
export type NativeLoadReadyResult = { ok: boolean; reason: NativeLoadReadyReason }

let activeLoadWaiter: {
  token: number
  resolve: (result: NativeLoadReadyResult) => void
  timer: ReturnType<typeof setTimeout>
} | null = null

const settleLoadWaiter = (token: number | null, result: NativeLoadReadyResult) => {
  if (!activeLoadWaiter) return
  if (token !== null && activeLoadWaiter.token !== token) return
  const waiter = activeLoadWaiter
  activeLoadWaiter = null
  clearTimeout(waiter.timer)
  waiter.resolve(result)
}

let clockAnchorMs = 0
let clockAnchorTime = 0
let clockRate = 1
let clockPlaying = false
let localClockTimer: ReturnType<typeof setTimeout> | null = null
let driftTimer: ReturnType<typeof setTimeout> | null = null
let lastDriftAt = 0
const DRIFT_INTERVAL_MS = 5000

// macOS CoreAudio AO 静默死亡恢复:系统默认输出设备切换 / 蓝牙连接断开 /
// coreaudiod 重启 / 睡眠唤醒后,mpv 的音频输出会哑掉但解码照常推进。监听
// devicechange,防抖后让 mpv 重建 AO(aid 循环),音频随即回到当前默认设备。
let reloadingAudioOutput = false
let lastAudioReloadAt = 0
let deviceChangeTimer: ReturnType<typeof setTimeout> | null = null
const AUDIO_RELOAD_COOLDOWN_MS = 1500
const DEVICE_CHANGE_DEBOUNCE_MS = 800

// 最近一次音频设备拓扑变化(耳机插拔/蓝牙连断)的时间戳。macOS 会在这类变化前后
// 替 App 发一条系统媒体指令(拔耳机发 pause、插回发 play/toggle)，前端据此抑制"戴上又自动播"。
let lastAudioDeviceChangeAt = 0

// 最近一次真实系统唤醒(合盖开盖、锁屏解锁、休眠唤醒)的时间戳。// macOS 唤醒后若 Now Playing 会话仍标记为 playing，会替 App 发 play 指令尝试恢复播放。// 前端据此在唤醒后一段时间内抑制所有系统来源的 play，防止"解锁 Mac 自动播放"。
let lastSystemWakeAt = 0
export const lastSystemWakeAtMs = (): number => lastSystemWakeAt
export const lastAudioDeviceChangeAtMs = (): number => lastAudioDeviceChangeAt

let audioStoreRef: any = null
export const attachNativePlaybackStore = (store: any) => {
  audioStoreRef = store
}
const getAudioStore = () => audioStoreRef

const firstNumber = (...values: Array<number | null | undefined>): number => {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value)) return value
  }
  return 0
}

const snapshotFromPayload = (payload?: NativeEventPayload | null): NativeSnapshot => {
  return (payload?.state || payload || {}) as NativeSnapshot
}

const snapshotTime = (snapshot: NativeSnapshot, payload?: NativeEventPayload | null): number => {
  return firstNumber(
    payload?.currentTime,
    payload?.current_time,
    snapshot.currentTime,
    snapshot.current_time
  )
}

const snapshotDuration = (snapshot: NativeSnapshot, payload?: NativeEventPayload | null): number => {
  return firstNumber(payload?.duration as number | undefined, snapshot.duration as number | undefined)
}

const snapshotPaused = (snapshot: NativeSnapshot): boolean => {
  if (typeof snapshot.paused === 'boolean') return snapshot.paused
  return snapshot.phase === 'paused' || snapshot.phase === 'stopped' || snapshot.phase === 'ended'
}

const interpolatedTime = (): number => {
  if (!clockPlaying) return clockAnchorTime
  const elapsed = (performance.now() - clockAnchorMs) / 1000
  const next = clockAnchorTime + elapsed * (clockRate > 0 ? clockRate : 1)
  const duration = getAudioStore()?.Audio.duration || 0
  if (duration > 0) return Math.min(next, duration)
  return Math.max(0, next)
}

const armClock = (time: number, playing: boolean, rate?: number) => {
  clockAnchorTime = Math.max(0, Number(time) || 0)
  clockAnchorMs = performance.now()
  clockPlaying = playing
  if (typeof rate === 'number' && rate > 0) clockRate = rate
  if (playing) {
    startLocalClock()
    startDriftSync()
  } else {
    stopLocalClock()
    stopDriftSync()
  }
}

const progressPublishInterval = () => {
  // Keep UI progress local. High-frequency Pinia publishes are fine;
  // crossing into Tauri custom-protocol IPC is what burns both processes.
  // Full-screen lyrics/progress only need ~4fps locally. Dock/taskbar sync is
  // throttled separately; do not let the local clock drive custom-protocol IPC.
  if (typeof document !== 'undefined' && document.body.classList.contains('full-play-open')) return 250
  if (isAppWindowVisible()) return 1000
  return 2000
}

const stopLocalClock = () => {
  if (localClockTimer) {
    clearTimeout(localClockTimer)
    localClockTimer = null
  }
}

const startLocalClock = () => {
  if (localClockTimer) return
  const tick = () => {
    localClockTimer = null
    if (!clockPlaying || !isNativePlaybackActive()) return
    publishLocalProgress()
    localClockTimer = setTimeout(tick, progressPublishInterval())
  }
  tick()
}

const stopDriftSync = () => {
  if (driftTimer) {
    clearTimeout(driftTimer)
    driftTimer = null
  }
}

const startDriftSync = () => {
  if (driftTimer) return
  const tick = () => {
    driftTimer = null
    if (!clockPlaying || !isNativePlaybackActive()) return
    void syncClockFromMpv()
    driftTimer = setTimeout(tick, DRIFT_INTERVAL_MS)
  }
  driftTimer = setTimeout(tick, DRIFT_INTERVAL_MS)
}

const publishLocalProgress = (force = false) => {
  const store = getAudioStore()
  if (!store) return
  const nextTime = interpolatedTime()
  const now = Date.now()
  const quantized = Math.round(nextTime * 10) / 10
  if (!force && now - lastProgressAt < progressPublishInterval() && quantized === lastPublishedTime) return
  lastProgressAt = now
  lastPublishedTime = quantized
  store.setCurrentTime(nextTime)
  if (isAppWindowVisible() || force) store.publish('timeupdate')
}

const syncClockFromMpv = async () => {
  const api = mpvApi()
  if (!api?.getState || !isNativePlaybackActive()) return
  const now = Date.now()
  if (now - lastSeekAt < 400) return
  if (now - lastDriftAt < DRIFT_INTERVAL_MS - 250) return
  lastDriftAt = now
  try {
    const snapshot = (await api.getState()) as NativeSnapshot
    const nextTime = snapshotTime(snapshot)
    const paused = snapshotPaused(snapshot)
    const rate = firstNumber(snapshot.playbackRate, snapshot.playback_rate, clockRate) || 1
    if (rate > 0) clockRate = rate
    const duration = snapshotDuration(snapshot)
    const store = getAudioStore()
    if (store && duration > 0) store.setDuration(duration)
    const local = interpolatedTime()
    if (paused || Math.abs(local - nextTime) > 0.35) {
      armClock(nextTime, !paused, rate)
      publishLocalProgress(true)
    }
  } catch {}
}

export const isNativePlaybackAvailable = (): boolean => backend === 'mpv'

export const isNativePlaybackActive = (): boolean =>
  backend === 'mpv' && Boolean(currentUrl)

// 让 mpv 重建音频输出(AO),从 macOS CoreAudio 静默死亡中恢复。
// 冷却 + 单飞:短时间内的多次 devicechange(蓝牙切换常连发)只重建一次,
// 避免反复拆装音频链造成可听的断断续续。失败软处理,绝不冒充播放错误。
const reloadNativeAudioOutput = async (): Promise<void> => {
  const api = mpvApi()
  if (!api?.reloadAudioOutput || !isNativePlaybackActive()) return
  if (reloadingAudioOutput) return
  const now = Date.now()
  if (now - lastAudioReloadAt < AUDIO_RELOAD_COOLDOWN_MS) return
  reloadingAudioOutput = true
  lastAudioReloadAt = now
  try {
    await api.reloadAudioOutput()
    // 重建期间 mpv 时钟未停,这里对齐一次本地时钟,避免进度跳动。
    await syncClockFromMpv()
  } catch (error) {
    console.warn('[nativePlayback] 重建音频输出失败:', error)
  } finally {
    reloadingAudioOutput = false
  }
}

// devicechange 防抖:系统切换默认设备 / 蓝牙连断会瞬间连发多次事件,
// 等设备拓扑稳定后再重建一次 AO。
const scheduleAudioReload = () => {
  if (!isNativePlaybackActive()) return
  if (deviceChangeTimer) clearTimeout(deviceChangeTimer)
  deviceChangeTimer = setTimeout(() => {
    deviceChangeTimer = null
    void reloadNativeAudioOutput()
  }, DEVICE_CHANGE_DEBOUNCE_MS)
}

const shouldUseNativePlayback = (): boolean => backend === 'mpv'

export const shouldRoutePlaybackToNative = (): boolean =>
  shouldUseNativePlayback() && Boolean(mpvApi()?.load)

const stopVolumeFade = () => {
  volumeFadeToken += 1
  if (volumeFadeTimer) {
    clearInterval(volumeFadeTimer)
    volumeFadeTimer = null
  }
}

// 滑条百分比 -> mpv 音量值(0-100，100=设备满刻度，即系统音量档位的完整音量)。
//
// 关键：mpv 的 volume 属性不是线性增益。实测(打包内 mpv v0.41，ao=pcm + volumedetect)：
//   gain = (volume/100)^3   —— volume=50 实测 -18.0dB、volume=80 实测 -5.8dB。
// 所以把滑条百分比直接当 volume 下发(或再叠一层 p²)，实际增益会被三次曲线再压一次：
//   p²/100 曲线下 50% ≈ -36dB、80% ≈ -11.6dB —— 滑条下半段几乎全废，
//   这就是"调到 80% 就很小了、没有循序渐进"的根因。
// 这里反解这条三次曲线，让最终增益 = 滑条百分比/100（等比例）：
//   100%→100(满)、80%→92.83(-1.9dB)、50%→79.37(-6dB)、0%→0。
// 与 Electron 版 audio.volume = v/100 的线性行为一致，也满足"把系统音量档位
// 分成 100 份、按比例对应"的预期；不读取、不修改系统音量。
const sliderToMpvVolume = (percent: number): number => {
  const p = Math.max(0, Math.min(100, percent))
  return 100 * Math.cbrt(p / 100)
}

let lastSentMpvVolume = Number.NaN
let volumeIpcBusy = false
let pendingMpvVolume: number | null = null

const flushMpvVolumeIpc = async () => {
  const api = mpvApi()
  if (!api?.setVolume || volumeIpcBusy) return
  volumeIpcBusy = true
  try {
    while (pendingMpvVolume !== null) {
      const send = pendingMpvVolume
      pendingMpvVolume = null
      // 去抖按 mpv 音量域(0-100)比较：曲线后低音量段每 1% 滑条只动 ~0.2，阈值取 0.25
      if (Number.isFinite(lastSentMpvVolume) && Math.abs(lastSentMpvVolume - send) < 0.25) {
        continue
      }
      lastSentMpvVolume = send
      await api.setVolume(send)
    }
  } finally {
    volumeIpcBusy = false
    if (pendingMpvVolume !== null) {
      void flushMpvVolumeIpc().catch(() => {})
    }
  }
}

const applyMpvVolumeNow = async (volume: number, immediate = false) => {
  const next = Math.max(0, Math.min(100, volume))
  currentMpvVolume = next
  // 展示/状态保持滑条百分比域，真正下发给 mpv 的是感知曲线值
  const mpvVolume = sliderToMpvVolume(next)
  pendingMpvVolume = mpvVolume
  if (immediate) {
    pendingMpvVolume = null
    lastSentMpvVolume = mpvVolume
    const api = mpvApi()
    if (api?.setVolume) await api.setVolume(mpvVolume)
    return
  }
  await flushMpvVolumeIpc()
}

const fadeMpvVolume = async (target: number, lengthen = false): Promise<void> => {
  const api = mpvApi()
  if (!api?.setVolume) return
  const next = Math.max(0, Math.min(100, target))
  if (!isAppWindowVisible()) {
    stopVolumeFade()
    await applyMpvVolumeNow(next, true)
    return
  }
  stopVolumeFade()
  const token = volumeFadeToken
  const steps = lengthen ? 10 : 8
  const from = currentMpvVolume
  const delta = next - from
  if (Math.abs(delta) < 0.5) {
    await applyMpvVolumeNow(next, true)
    return
  }
  let step = 0
  await new Promise<void>((resolve) => {
    volumeFadeTimer = setInterval(() => {
      if (token !== volumeFadeToken) {
        resolve()
        return
      }
      step += 1
      const value = from + (delta * step) / steps
      void applyMpvVolumeNow(value).catch(() => {})
      if (step >= steps) {
        stopVolumeFade()
        void applyMpvVolumeNow(next, true).catch(() => {})
        resolve()
      }
    }, 32)
  })
}

const fadeMpvVolumeSmooth = async (
  fromPercent: number,
  targetPercent: number,
  durationMs: number
): Promise<void> => {
  const api = mpvApi()
  if (!api?.setVolume) return
  const from = Math.max(0, Math.min(100, fromPercent))
  const target = Math.max(0, Math.min(100, targetPercent))
  const duration = Math.max(300, Math.min(3000, durationMs))
  stopVolumeFade()
  const token = volumeFadeToken
  if (Math.abs(target - from) < 0.5) {
    await applyMpvVolumeNow(target, true)
    return
  }
  const startedAt = performance.now()
  await new Promise<void>((resolve) => {
    volumeFadeTimer = setInterval(() => {
      if (token !== volumeFadeToken) {
        resolve()
        return
      }
      const t = Math.max(0, Math.min(1, (performance.now() - startedAt) / duration))
      if (t >= 1) {
        stopVolumeFade()
        void applyMpvVolumeNow(target, true).catch(() => {})
        resolve()
        return
      }
      // 缓入曲线：前段更轻柔，随后自然攀升到目标音量，避免刚开播吓人一跳
      const eased = Math.pow(t, 1.35)
      const next = from + (target - from) * eased
      void applyMpvVolumeNow(next).catch(() => {})
    }, 40)
  })
}

const triggerPendingFadeInIfNeeded = () => {
  if (pendingFadeInDurationMs <= 0) return
  const ms = pendingFadeInDurationMs
  pendingFadeInDurationMs = 0
  if (desiredVolume > 0) {
    void fadeMpvVolumeSmooth(0, desiredVolume, ms).catch(() => {
      void applyMpvVolumeNow(desiredVolume, true).catch(() => {})
    })
  }
}

const publishOnce = (event: 'play' | 'pause' | 'ended' | 'error' | 'canplay' | 'seeked' | 'timeupdate') => {
  const store = getAudioStore()
  if (!store) return
  if (event === 'play') {
    if (lastPlayPublished) return
    lastPlayPublished = true
    lastPausePublished = false
  } else if (event === 'pause') {
    if (lastPausePublished) return
    lastPausePublished = true
    lastPlayPublished = false
  } else if (event === 'ended' || event === 'error') {
    lastPlayPublished = false
    lastPausePublished = false
    lastCanPlayPublished = false
  } else if (event === 'canplay') {
    if (lastCanPlayPublished) return
    lastCanPlayPublished = true
  }
  store.publish(event)
}

const applyProgressToStore = (
  snapshot: NativeSnapshot,
  payload?: NativeEventPayload | null,
  force = false
) => {
  const store = getAudioStore()
  if (!store) return
  const nextTime = snapshotTime(snapshot, payload)
  const nextDuration = snapshotDuration(snapshot, payload)
  if (nextDuration > 0) store.setDuration(nextDuration)
  const paused = snapshotPaused(snapshot)
  const rate = firstNumber(snapshot.playbackRate, snapshot.playback_rate, clockRate) || 1
  const anchored = nextTime > 0 || force ? nextTime : interpolatedTime()
  const allowTick = (mediaFileLoaded || snapshot.phase !== 'loading') && !paused && Boolean(currentUrl)
  armClock(anchored, allowTick, rate)
  publishLocalProgress(force)
}

const applyStateToStore = (snapshot: NativeSnapshot, payload?: NativeEventPayload | null) => {
  const store = getAudioStore()
  if (!store) return
  const generation = Number(snapshot.generation || 0)
  if (generation && currentGeneration && generation < currentGeneration) return
  if (generation) currentGeneration = generation
  const nextUrl = typeof snapshot.url === 'string' ? snapshot.url : currentUrl
  if (nextUrl) {
    currentUrl = nextUrl
    store.Audio.url = nextUrl
  }
  const nextDuration = snapshotDuration(snapshot, payload)
  if (nextDuration > 0) store.setDuration(nextDuration)
  const paused = snapshotPaused(snapshot)
  // During play/pause transitions, the explicit command sets isPlay and the
  // mpv event can race with it. Skip the auto-sync until the command settles.
  if (!stateTransitioning) {
    store.Audio.isPlay = !paused
  }
  if (paused) {
    if (snapshot.phase === 'ended') return
    publishOnce('pause')
  } else {
    publishOnce('play')
  }
}

const handleProgress = (payload?: NativeEventPayload | null) => {
  if (!isNativePlaybackActive()) return
  const snapshot = snapshotFromPayload(payload)
  applyProgressToStore(snapshot, payload)
}

const handleState = (payload?: NativeEventPayload | null) => {
  if (!isNativePlaybackActive()) return
  const snapshot = snapshotFromPayload(payload)
  const reason = String(payload?.reason || '')
  if (reason === 'file-loaded') {
    mediaFileLoaded = true
    settleLoadWaiter(loadSessionToken, { ok: true, reason: 'file-loaded' })
    if (!snapshotPaused(snapshot)) {
      triggerPendingFadeInIfNeeded()
    }
  }
  applyStateToStore(snapshot, payload)
  if (['play', 'pause', 'seek', 'load', 'file-loaded', 'end-file', 'stop'].includes(reason)) {
    applyProgressToStore(snapshot, payload, true)
    if (reason === 'load' || reason === 'file-loaded') {
      lastCanPlayPublished = false
      publishOnce('canplay')
    }
    return
  }
  const paused = snapshotPaused(snapshot)
  const shouldTick = (mediaFileLoaded || snapshot.phase !== 'loading') && !paused
  if (shouldTick !== clockPlaying) {
    armClock(interpolatedTime(), shouldTick, clockRate)
  }
}

const handleEnded = (payload?: NativeEventPayload | null) => {
  if (!isNativePlaybackActive()) return
  const now = Date.now()
  if (now < endedGuardUntil) return
  endedGuardUntil = now + 800
  mediaFileLoaded = false
  settleLoadWaiter(loadSessionToken, { ok: false, reason: 'cancelled' })
  const store = getAudioStore()
  if (store) store.Audio.isPlay = false
  armClock(store?.Audio.duration || interpolatedTime(), false)
  publishOnce('ended')
  window.dispatchEvent(new CustomEvent('global-music-control', { detail: { name: 'autoNext' } }))
  void payload
}

const handleError = (payload?: NativeEventPayload | null) => {
  const code = String(payload?.code || '')
  if (code === 'mpv_init_failed' || code === 'mpv_listen_failed' || code === 'mpv_ipc_disconnected') {
    mediaFileLoaded = false
    settleLoadWaiter(null, { ok: false, reason: 'error' })
    disableNativePlayback(payload?.message || code)
    return
  }
  if (code === 'mpv_end_file_error' || code === 'mpv_load_failed') {
    mediaFileLoaded = false
    settleLoadWaiter(loadSessionToken, { ok: false, reason: 'error' })
  }
  if (!isNativePlaybackActive()) return
  const now = Date.now()
  if (code && code === lastErrorCode && now - lastErrorAt < 1200) return
  lastErrorAt = now
  lastErrorCode = code
  const store = getAudioStore()
  if (store) store.Audio.isPlay = false
  publishOnce('error')
}

const installListeners = () => {
  if (listenersInstalled) return
  const api = mpvApi()
  if (!api?.onState) return
  listenersInstalled = true
  listenerCleanups = [
    api.onState?.(handleState),
    api.onProgress?.(handleProgress),
    api.onEnded?.(handleEnded),
    api.onError?.(handleError)
  ].filter((item): item is () => void => typeof item === 'function')
  // 窗口可见性唤醒（最小化/恢复、隐藏/显示主窗口）与 15s 闲置唤醒：只对齐进度时钟。
  // 绝不重建 MPV 音频链——窗口级唤醒与 CoreAudio 存活状态无关，若在每次恢复窗口时
  // 拆装 AO，会产生可听见的停顿（最小化后恢复窗口声音"卡一下"的根因）。
  const onWindowWake = () => {
    if (!isNativePlaybackActive()) return
    void syncClockFromMpv()
    if (clockPlaying) startLocalClock()
  }
  window.addEventListener('shuxia-wake', onWindowWake)
  listenerCleanups.push(() => window.removeEventListener('shuxia-wake', onWindowWake))

  // 真实系统睡眠/唤醒（Rust 侧 NSWorkspace didWake 派发的 app-system-wake）：
  // 唤醒后 CoreAudio AO 常已静默失效，主动重建一次音频输出。
  const onSystemWake = () => {
    lastSystemWakeAt = Date.now()
    if (!isNativePlaybackActive()) return
    void syncClockFromMpv()
    if (clockPlaying) startLocalClock()
    void reloadNativeAudioOutput()
  }
  const offSystemWake = (window as any).api?.app?.onSystemWake?.(onSystemWake)
  if (typeof offSystemWake === 'function') listenerCleanups.push(offSystemWake)

  // 默认输出设备变化（Rust 侧 CoreAudio 派发 app-audio-device-changed）：耳机插拔、
  // 蓝牙连断、手动切换输出设备。比 WebView 的 devicechange 可靠（WebKit 在 macOS
  // 不暴露 audiooutput 设备）。既用于重建 AO，也用于标记"刚发生过设备变化"，
  // 供 globaPlayList 抑制 macOS 替 App 发的系统媒体指令（避免"戴上耳机自动播"）。
  const onNativeDeviceChange = () => {
    lastAudioDeviceChangeAt = Date.now()
    scheduleAudioReload()
  }
  const offDeviceChanged = (window as any).api?.app?.onAudioDeviceChanged?.(onNativeDeviceChange)
  if (typeof offDeviceChanged === 'function') {
    listenerCleanups.push(offDeviceChanged)
    listenerCleanups.push(() => {
      if (deviceChangeTimer) {
        clearTimeout(deviceChangeTimer)
        deviceChangeTimer = null
      }
    })
  }

  // 兜底：WebView 的 devicechange（蓝牙连断、coreaudiod 重启等也会连发）。
  const mediaDevices = navigator?.mediaDevices
  if (mediaDevices?.addEventListener) {
    const onDeviceChange = () => {
      lastAudioDeviceChangeAt = Date.now()
      scheduleAudioReload()
    }
    mediaDevices.addEventListener('devicechange', onDeviceChange)
    listenerCleanups.push(() => {
      mediaDevices.removeEventListener('devicechange', onDeviceChange)
      if (deviceChangeTimer) {
        clearTimeout(deviceChangeTimer)
        deviceChangeTimer = null
      }
    })
  }
}

const disableNativePlayback = (reason?: string) => {
  backend = 'unknown'
  probePromise = null
  currentUrl = ''
  currentGeneration = 0
  mediaFileLoaded = false
  pendingFadeInDurationMs = 0
  settleLoadWaiter(null, { ok: false, reason: 'cancelled' })
  lastSentMpvVolume = Number.NaN
  lastAppliedFilterKey = ''
  lastAppliedPlaybackRate = null
  filterSyncQueue = Promise.resolve()
  stopVolumeFade()
  armClock(0, false)
  if (reason) console.warn('[nativePlayback] mpv 中断:', reason)
}

let restartPromise: Promise<boolean> | null = null

/**
 * 重启底层 mpv 进程与事件监听，用于久置/睡眠/IPC 僵死后的强制自愈。
 */
export const resetNativePlaybackEngine = async (): Promise<boolean> => {
  if (restartPromise) return restartPromise
  restartPromise = (async () => {
    const api = mpvApi()
    if (!api?.init || !api?.load) return false
    stopVolumeFade()
    currentUrl = ''
    currentGeneration = 0
    mediaFileLoaded = false
    pendingFadeInDurationMs = 0
    settleLoadWaiter(null, { ok: false, reason: 'cancelled' })
    lastSentMpvVolume = Number.NaN
    lastAppliedFilterKey = ''
    lastAppliedPlaybackRate = null
    filterSyncQueue = Promise.resolve()
    lastPlayPublished = false
    lastPausePublished = false
    lastCanPlayPublished = false
    armClock(0, false)
    try {
      if (typeof api.restart === 'function') {
        await api.restart()
      } else {
        await api.shutdown?.().catch(() => {})
        await api.init()
      }
      backend = 'mpv'
      probePromise = null
      installListeners()
      return true
    } catch (error) {
      backend = 'unknown'
      probePromise = null
      console.warn('[nativePlayback] mpv 重启自愈失败:', error)
      return false
    } finally {
      restartPromise = null
    }
  })()
  return restartPromise
}

export const ensureNativePlayback = async (): Promise<boolean> => {
  if (backend === 'mpv') return true
  if (probePromise) return probePromise
  probePromise = (async () => {
    const api = mpvApi()
    if (!api?.init || !api?.load) {
      throw new Error('mpv 接口不可用')
    }
    await api.init()
    backend = 'mpv'
    installListeners()
    return true
  })().catch((error) => {
    probePromise = null
    backend = 'unknown'
    throw error
  })
  return probePromise
}

const currentNativeMedia = (url: string): NativeLoadOptions => {
  const media =
    ((window as any).__shuxiaCurrentNativeMedia && typeof (window as any).__shuxiaCurrentNativeMedia === 'object'
      ? (window as any).__shuxiaCurrentNativeMedia
      : {}) || {}
  return {
    headers: media.headers && typeof media.headers === 'object' ? media.headers : undefined,
    referrer: typeof media.referrer === 'string' ? media.referrer : media.referer,
    userAgent: typeof media.userAgent === 'string' ? media.userAgent : media.user_agent,
    url
  } as NativeLoadOptions
}

export const syncNativeAudioFilters = async (): Promise<void> => {
  const run = async () => {
    if (!isNativePlaybackAvailable()) return
    const api = mpvApi()
    if (!api?.setAudioFilters) return
    const eq = useEqualizerStore()
    const fx = useAudioEffectsStore()
    const request = {
      equalizer: {
        enabled: Boolean(eq.enabled),
        gains: Array.isArray(eq.gains) ? [...eq.gains] : []
      },
      bassBoost: {
        enabled: Boolean(fx.bassBoost.enabled),
        gain: Number(fx.bassBoost.gain) || 0
      },
      surround: {
        enabled: Boolean(fx.surround.enabled),
        mode: fx.surround.mode || 'off'
      },
      balance: {
        enabled: Boolean(fx.balance.enabled),
        value: Number(fx.balance.value) || 0
      },
      loudness: {
        enabled: Boolean(fx.loudness.enabled),
        target: fx.loudness.target || 'standard'
      }
    }
    const key = JSON.stringify(request)
    if (key === lastAppliedFilterKey) return
    lastAppliedFilterKey = key
    await api.setAudioFilters(request)
  }
  const queued = filterSyncQueue.then(run, run)
  filterSyncQueue = queued.then(
    () => undefined,
    () => undefined
  )
  await queued
}

export const nativeLoad = async (url: string, options: NativeLoadOptions = {}): Promise<boolean> => {
  if (!(await ensureNativePlayback()) || !shouldUseNativePlayback()) return false
  const api = mpvApi()
  if (!api?.load) return false
  const trimmed = url.trim()
  if (!trimmed) return false
  const store = getAudioStore()
  if (!store) return false
  stopVolumeFade()
  loadSessionToken += 1
  mediaFileLoaded = false
  pendingFadeInDurationMs = 0
  settleLoadWaiter(null, { ok: false, reason: 'cancelled' })
  lastPlayPublished = false
  lastPausePublished = false
  lastCanPlayPublished = false
  lastAppliedPlaybackRate = null
  lastPublishedTime = -1
  lastErrorCode = ''
  endedGuardUntil = 0
  currentUrl = trimmed
  store.Audio.url = trimmed
  store.Audio.srcA = ''
  store.Audio.srcB = ''
  store.Audio.secondaryUrl = ''
  store.Audio.currentTime = options.startTime && options.startTime > 0 ? options.startTime : 0
  store.Audio.duration = 0
  store.Audio.isPlay = Boolean(options.autoplay)
  // 0 是合法的滑条值（用户可精确拖到 0% = 静音），只有非有限数才回退到 80。
  // 旧代码把 0 强行改成 80，导致"拖到底部又弹回"，见 nativeSetVolume 同款注释。
  desiredVolume =
    typeof options.volume === 'number' && Number.isFinite(options.volume)
      ? options.volume
      : store.Audio.volume
  if (!Number.isFinite(desiredVolume)) desiredVolume = 80
  desiredVolume = Math.max(0, Math.min(100, desiredVolume))
  const useFadeIn = Boolean(options.fadeIn && desiredVolume > 0)
  const fadeInDurationMs = useFadeIn
    ? Math.max(300, Math.min(3000, Number(options.fadeInDurationMs) || 1350))
    : 0
  currentMpvVolume = useFadeIn ? 0 : desiredVolume
  const targetMpvVolume = useFadeIn ? 0 : sliderToMpvVolume(desiredVolume)
  lastSentMpvVolume = targetMpvVolume
  const media = currentNativeMedia(trimmed)
  const payload = {
    url: trimmed,
    headers: options.headers || media.headers,
    referrer: options.referrer || media.referrer,
    userAgent: options.userAgent || media.userAgent,
    autoplay: Boolean(options.autoplay),
    startTimeSeconds: options.startTime || 0,
    volume: targetMpvVolume,
    playbackRate: options.playbackRate || lastPlaybackRate || 1
  }
  let snapshot: NativeSnapshot
  try {
    snapshot = (await api.load(payload)) as NativeSnapshot
  } catch (firstError) {
    // 久置/睡眠后若 mpv 进程或 IPC 意外僵死，自动重启引擎后重试一次
    const restarted = await resetNativePlaybackEngine()
    if (!restarted) {
      currentUrl = ''
      lastPlayPublished = false
      lastPausePublished = false
      lastCanPlayPublished = false
      lastAppliedPlaybackRate = null
      console.error('[nativePlayback] mpv 加载失败', firstError)
      throw firstError
    }
    try {
      currentUrl = trimmed
      snapshot = (await mpvApi().load(payload)) as NativeSnapshot
    } catch (retryError) {
      currentUrl = ''
      lastPlayPublished = false
      lastPausePublished = false
      lastCanPlayPublished = false
      lastAppliedPlaybackRate = null
      console.error('[nativePlayback] mpv 重建后加载仍失败', retryError)
      throw retryError
    }
  }
  pendingFadeInDurationMs = fadeInDurationMs
  currentGeneration = Number(snapshot?.generation || currentGeneration || 0)
  applyStateToStore(snapshot)
  applyProgressToStore(snapshot, null, true)
  // 异步 loadfile 真正 file-loaded 之前不启动假时钟，避免 0 声音却空跑进度条
  armClock(
    store.Audio.currentTime || snapshotTime(snapshot) || 0,
    false,
    options.playbackRate || lastPlaybackRate || 1
  )
  void syncNativeAudioFilters().catch((error) => {
    console.warn('[nativePlayback] 音效滤镜应用失败，继续直出', error)
  })
  publishOnce('canplay')
  return true
}

/**
 * 等待 mpv 对当前 loadfile 完成真实打开（file-loaded）或确认处于缓冲中，
 * 在指定超时内若既未就绪也未缓冲（而是 core-idle / 出错），立即判失败以便上层换源/重取链。
 */
export const waitForNativePlaybackReady = async (
  timeoutMs = 5000
): Promise<NativeLoadReadyResult> => {
  if (!isNativePlaybackActive()) return { ok: false, reason: 'cancelled' }
  if (mediaFileLoaded) {
    triggerPendingFadeInIfNeeded()
    return { ok: true, reason: 'file-loaded' }
  }

  const token = loadSessionToken
  const waitResult = await new Promise<NativeLoadReadyResult>((resolve) => {
    settleLoadWaiter(null, { ok: false, reason: 'cancelled' })
    const timer = setTimeout(() => {
      if (activeLoadWaiter?.token === token) {
        activeLoadWaiter = null
      }
      resolve({ ok: false, reason: 'timeout' })
    }, Math.max(500, timeoutMs))
    activeLoadWaiter = { token, resolve, timer }
  })

  if (token !== loadSessionToken) {
    return { ok: false, reason: 'cancelled' }
  }
  if (waitResult.ok || waitResult.reason !== 'timeout') {
    if (waitResult.ok) triggerPendingFadeInIfNeeded()
    return waitResult
  }

  try {
    const api = mpvApi()
    const snapshot = (await api?.getState?.()) as
      | (NativeSnapshot & { core_idle?: boolean; paused_for_cache?: boolean; pausedForCache?: boolean; coreIdle?: boolean })
      | undefined
    if (snapshot) {
      if (snapshot.pausedForCache === true || snapshot.paused_for_cache === true) {
        triggerPendingFadeInIfNeeded()
        return { ok: true, reason: 'buffering' }
      }
      const coreIdle = snapshot.coreIdle === true || snapshot.core_idle === true
      if (snapshot.phase === 'playing' && !coreIdle && !snapshotPaused(snapshot)) {
        mediaFileLoaded = true
        applyProgressToStore(snapshot, null, true)
        triggerPendingFadeInIfNeeded()
        return { ok: true, reason: 'file-loaded' }
      }
    }
  } catch {}

  return { ok: false, reason: 'timeout' }
}

export const nativePlay = async (): Promise<boolean> => {
  if (!isNativePlaybackActive()) return false
  const api = mpvApi()
  if (!api?.play) return false
  const store = getAudioStore()
  if (!store) return false
  stateTransitioning = true
  try {
    stopVolumeFade()
    const hasPendingFadeIn = pendingFadeInDurationMs > 0
    if (!hasPendingFadeIn) {
      await applyMpvVolumeNow(desiredVolume, true)
    }
    await api.play()
    store.Audio.isPlay = true
    publishOnce('play')
    if (mediaFileLoaded) {
      armClock(interpolatedTime(), true, lastPlaybackRate || 1)
      if (hasPendingFadeIn) triggerPendingFadeInIfNeeded()
    }
    return true
  } catch (error) {
    store.Audio.isPlay = false
    throw error
  } finally {
    stateTransitioning = false
  }
}

export const nativePause = async (options: { fade?: boolean } = {}): Promise<boolean> => {
  if (!isNativePlaybackActive()) return false
  const api = mpvApi()
  if (!api?.pause) return false
  const store = getAudioStore()
  if (!store) return false
  const playSetting = usePlaySettingStore()
  const skipTransition =
    options.fade === false ||
    !playSetting.getIsPauseTransition ||
    isLtInRoom() ||
    !isAppWindowVisible()
  store.Audio.isPlay = false
  stateTransitioning = true
  try {
    if (!skipTransition) {
      await fadeMpvVolume(0, true)
      await applyMpvVolumeNow(desiredVolume, true)
    } else {
      stopVolumeFade()
    }
    await api.pause()
    armClock(interpolatedTime(), false)
    publishOnce('pause')
    return true
  } catch (error) {
    publishOnce('error')
    throw error
  } finally {
    stateTransitioning = false
  }
}

export const nativeSeek = async (seconds: number): Promise<boolean> => {
  if (!isNativePlaybackActive()) return false
  const api = mpvApi()
  if (!api?.seek) return false
  const next = Math.max(0, Number(seconds) || 0)
  lastSeekAt = Date.now()
  const store = getAudioStore()
  if (store) store.setCurrentTime(next)
  armClock(next, Boolean(store?.Audio.isPlay), lastPlaybackRate || 1)
  await api.seek(next)
  store?.publish('seeked')
  return true
}

export const nativeSetVolume = async (volume: number, transition = false): Promise<boolean> => {
  if (!isNativePlaybackAvailable()) return false
  pendingFadeInDurationMs = 0
  // 0 是合法值：滑条拖到底就是静音（mpv volume 0），必须原样下发。
  // 旧代码在这里把 0 改写成 80，于是"点到底部又弹回 80%"——用户要的是
  // 精确控制（0%、1% 都能点），所以只对非有限数兜底。
  const parsed = Number(volume)
  desiredVolume = Number.isFinite(parsed) ? Math.max(0, Math.min(100, parsed)) : 0
  if (!isNativePlaybackActive()) return true
  if (transition && getAudioStore()?.Audio.isPlay) {
    void fadeMpvVolume(desiredVolume).catch(() => {})
    return true
  }
  stopVolumeFade()
  await applyMpvVolumeNow(desiredVolume, true)
  return true
}

export const nativeSetPlaybackRate = async (rate: number): Promise<boolean> => {
  lastPlaybackRate = rate > 0 ? rate : 1
  if (!isNativePlaybackActive()) return false
  const api = mpvApi()
  if (!api?.setPlaybackRate) return false
  // Same-rate no-ops must not cross custom-protocol IPC. A previous loop was:
  // set_playback_rate -> mpv://state -> canplay -> set_playback_rate.
  if (
    lastAppliedPlaybackRate !== null &&
    Math.abs(lastAppliedPlaybackRate - lastPlaybackRate) < 0.001
  ) {
    armClock(interpolatedTime(), clockPlaying, lastPlaybackRate)
    return true
  }
  await api.setPlaybackRate(lastPlaybackRate)
  lastAppliedPlaybackRate = lastPlaybackRate
  armClock(interpolatedTime(), clockPlaying, lastPlaybackRate)
  return true
}

export const nativeSetMuted = async (muted: boolean): Promise<boolean> => {
  if (!isNativePlaybackActive()) return false
  if (muted) {
    stopVolumeFade()
    await applyMpvVolumeNow(0)
    return true
  }
  await applyMpvVolumeNow(desiredVolume)
  return true
}

export const nativeStop = async (): Promise<void> => {
  if (!isNativePlaybackAvailable()) return
  const api = mpvApi()
  stopVolumeFade()
  currentUrl = ''
  mediaFileLoaded = false
  pendingFadeInDurationMs = 0
  settleLoadWaiter(null, { ok: false, reason: 'cancelled' })
  lastAppliedFilterKey = ''
  lastPlayPublished = false
  lastPausePublished = false
  filterSyncQueue = Promise.resolve()
  armClock(0, false)
  try {
    await api?.stop?.()
  } catch {}
}

export const nativeCurrentTime = (): number =>
  isNativePlaybackActive() ? interpolatedTime() : getAudioStore()?.Audio.currentTime || 0
export const nativeDuration = (): number => getAudioStore()?.Audio.duration || 0
export const nativeIsPaused = (): boolean => !getAudioStore()?.Audio.isPlay
export const lastNativeSeekAt = (): number => lastSeekAt
