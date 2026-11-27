import { ref } from 'vue'

/**
 * 启动星空交叉融化时间轴：
 * - 独立覆盖层在 App.vue 顶层持续渲染，切换 / -> /home/find 不中断粒子动画。
 * - 先在黑底粒子中静默挂载主页，随后黑底与标题平滑融开，粒子在主页上方继续流动尾段并缓缓淡出。
 */
export const WELCOME_ROUTE_MOUNT_MS = 0
export const WELCOME_FADE_START_MS = 1100
export const WELCOME_DISSOLVE_MS = 1500
export const WELCOME_OVERLAY_LINGER_MS = 100

// 兼容导出
export const WELCOME_HOME_MOUNT_MS = WELCOME_ROUTE_MOUNT_MS
export const WELCOME_OVERLAY_LEAVE_MS = WELCOME_DISSOLVE_MS + WELCOME_OVERLAY_LINGER_MS

export const welcomeTransitionActive = ref(false)
export const welcomeOverlayDone = ref(false)
export const welcomeOverlayFading = ref(false)

let timelineStartAt: number | null = null
const overlayDoneCallbacks = new Set<() => void>()

export function beginWelcomeTimeline(now = performance.now()) {
  timelineStartAt = now
  welcomeTransitionActive.value = true
  welcomeOverlayDone.value = false
  welcomeOverlayFading.value = false
}

export function getWelcomeTimelineStartedAt() {
  return timelineStartAt ?? performance.now()
}

export function markWelcomeOverlayFading() {
  welcomeOverlayFading.value = true
}

export function markWelcomeOverlayDone() {
  welcomeTransitionActive.value = false
  welcomeOverlayFading.value = false
  if (!welcomeOverlayDone.value) {
    welcomeOverlayDone.value = true
  }
  if (overlayDoneCallbacks.size > 0) {
    const callbacks = Array.from(overlayDoneCallbacks)
    overlayDoneCallbacks.clear()
    for (const cb of callbacks) {
      try {
        cb()
      } catch (error) {
        console.warn('[welcome] overlay done callback failed', error)
      }
    }
  }
}

export function onWelcomeOverlayDone(cb: () => void): () => void {
  if (welcomeOverlayDone.value) {
    let cancelled = false
    Promise.resolve().then(() => {
      if (!cancelled) cb()
    })
    return () => {
      cancelled = true
    }
  }
  overlayDoneCallbacks.add(cb)
  return () => {
    overlayDoneCallbacks.delete(cb)
  }
}

export function resetWelcomeTimeline() {
  timelineStartAt = null
}
