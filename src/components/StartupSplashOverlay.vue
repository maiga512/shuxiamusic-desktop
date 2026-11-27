<template>
  <div class="splash-root" :class="{ 'is-fading': fading, 'is-worker': starfieldActive }">
    <canvas ref="canvasRef" class="splash-canvas"></canvas>
  </div>
</template>

<script setup lang="ts">
import { ref, onMounted, onUnmounted } from 'vue'
import { useRouter } from 'vue-router'
import { LocalUserDetailStore } from '@renderer/store/LocalUserDetail'
import { ensureNativePlayback } from '@renderer/utils/audio/nativePlayback'
import {
  WELCOME_DISSOLVE_MS,
  WELCOME_FADE_START_MS,
  WELCOME_OVERLAY_LINGER_MS,
  beginWelcomeTimeline,
  getWelcomeTimelineStartedAt,
  markWelcomeOverlayDone,
  markWelcomeOverlayFading,
  resetWelcomeTimeline
} from '@renderer/utils/navigation/welcomeTransition'
import {
  mountWelcomeStarfield,
  type WelcomeStarfieldHandle
} from '@renderer/utils/welcome/welcomeStarfield'

const emit = defineEmits<{
  (e: 'done'): void
}>()

const router = useRouter()
const canvasRef = ref<HTMLCanvasElement | null>(null)
const starfieldActive = ref(false)
const fading = ref(false)

let starfieldHandle: WelcomeStarfieldHandle | null = null
let disposed = false
let rafId = 0
let resizeHandler: (() => void) | null = null
let fadeTimer: number | null = null
let doneTimer: number | null = null

// 主线程兜底渲染参数（仅当环境不支持 OffscreenCanvas Worker 时启用）
const CFG = {
  particleCount: 150,
  speed: 5.2,
  density: 96,
  starSize: 20,
  focalDepth: 5,
  turbulence: 3.6,
  brightness: 100,
  glitter: 4.5,
  trail: 42
}

const stepZ = CFG.speed * 0.0008
const focalDepthScaled = CFG.focalDepth / 100
const starScale = CFG.starSize * 0.15
const turbulenceScaled = CFG.turbulence * 0.2
const glitter = CFG.glitter * 0.1
const brightnessScaled = Math.min(1, CFG.brightness / 100)
const trail = CFG.trail / 100

type Star = {
  x: number
  y: number
  z: number
  px: number
  py: number
  seed: number
  vmul: number
  flashUntil: number
  nextFlash: number
}

const rand = () => Math.random()
const clamp01 = (v: number) => Math.max(0, Math.min(1, v))
const smoothstep = (t: number) => {
  const x = clamp01(t)
  return x * x * (3 - 2 * x)
}

const waitTwoFrames = () =>
  new Promise<void>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
  })

const waitForTargetTime = (targetAt: number) =>
  new Promise<void>((resolve) => {
    const delay = Math.max(0, targetAt - performance.now())
    window.setTimeout(resolve, delay)
  })

function setupMainThreadStarfield(canvas: HTMLCanvasElement) {
  const outCtx = canvas.getContext('2d', { alpha: true })
  if (!outCtx) return null
  const sceneCanvas = document.createElement('canvas')
  const sceneCtx = sceneCanvas.getContext('2d', { alpha: true })
  if (!sceneCtx) return null

  let width = 0
  let height = 0
  let dpr = 1
  let stars: Star[] = []
  let elapsed = 0
  let lastMs = 0
  let fadeStartMs: number | null = null
  let fadeDurationMs = WELCOME_DISSOLVE_MS

  const resetStar = (s: Star, initial: boolean) => {
    const angle = rand() * Math.PI * 2
    const radius = (0.2 + rand() * 0.8) * (CFG.density / 15)
    s.x = Math.cos(angle) * radius
    s.y = Math.sin(angle) * radius
    s.z = initial ? rand() : 1
    s.px = NaN
    s.py = NaN
    s.seed = rand() * 1000
    s.vmul = 0.6 + rand() * 0.8
    s.flashUntil = 0
    s.nextFlash = elapsed + 1 + rand() * 4 * (1 / Math.max(0.0001, glitter))
  }

  const makeStars = () => {
    stars = Array.from({ length: CFG.particleCount }, () => ({
      x: 0,
      y: 0,
      z: 0,
      px: NaN,
      py: NaN,
      seed: 0,
      vmul: 1,
      flashUntil: 0,
      nextFlash: 0
    }))
    for (const s of stars) resetStar(s, true)
  }

  const resize = () => {
    width = Math.max(1, window.innerWidth)
    height = Math.max(1, window.innerHeight)
    dpr = Math.min(1.5, Math.max(1, window.devicePixelRatio || 1))
    const pw = Math.max(1, Math.round(width * dpr))
    const ph = Math.max(1, Math.round(height * dpr))
    canvas.width = pw
    canvas.height = ph
    sceneCanvas.width = pw
    sceneCanvas.height = ph
    sceneCtx.setTransform(dpr, 0, 0, dpr, 0, 0)
    sceneCtx.globalCompositeOperation = 'source-over'
    sceneCtx.clearRect(0, 0, width, height)
    for (const s of stars) {
      s.px = NaN
      s.py = NaN
    }
  }

  const drawStars = (deltaSec: number) => {
    if (width <= 1 || height <= 1) return
    const dt = Math.max(0.001, Math.min(0.05, deltaSec)) * 60
    const keep = Math.pow(Math.min(0.98, Math.max(0, trail)), dt)
    const trailAlpha = Math.max(0.02, 1 - keep)

    sceneCtx.globalCompositeOperation = 'destination-out'
    sceneCtx.fillStyle = `rgba(0,0,0,${trailAlpha})`
    sceneCtx.fillRect(0, 0, width, height)
    sceneCtx.globalCompositeOperation = 'lighter'

    const cx = width / 2
    const cy = height / 2
    const projScale = Math.max(width, height) * 0.9
    const cullMargin = Math.max(40, starScale * 6)

    for (const s of stars) {
      s.z -= stepZ * s.vmul * dt
      if (s.z <= focalDepthScaled) {
        resetStar(s, false)
        continue
      }
      let tx = s.x
      let ty = s.y
      if (turbulenceScaled > 0) {
        const t = elapsed * 1.2 + s.seed
        const amp = turbulenceScaled * (1 - s.z) * 0.25
        tx += Math.sin(t + s.seed) * amp
        ty += Math.cos(t * 1.13 + s.seed * 0.7) * amp
      }
      const persp = focalDepthScaled / Math.max(s.z, 0.0001)
      const sx = cx + tx * persp * projScale
      const sy = cy + ty * persp * projScale
      if (sx < -cullMargin || sx > width + cullMargin || sy < -cullMargin || sy > height + cullMargin) {
        resetStar(s, false)
        continue
      }
      let flashMult = 1
      if (glitter > 0) {
        if (elapsed >= s.nextFlash && s.flashUntil < elapsed) {
          s.flashUntil = elapsed + 0.04 + rand() * 0.07
          s.nextFlash = elapsed + 1 + rand() * 4 * (1 / Math.max(0.0001, glitter))
        }
        if (elapsed <= s.flashUntil) flashMult = 1 + 2.5 * glitter
      }
      const sizePersp = Math.min(2.5, (focalDepthScaled / Math.max(s.z, 0.0001)) * 0.6)
      const baseR = Math.max(0.25, starScale * (0.4 + sizePersp))
      const maxR = 1 + starScale * 2.5
      const r = Math.min(baseR * flashMult, maxR)
      const lifeT = 1 - s.z
      const a =
        Math.min(1, lifeT * 0.9 + 0.05) * brightnessScaled * (flashMult > 1 ? 1 : 0.85)

      if (!Number.isNaN(s.px) && !Number.isNaN(s.py)) {
        sceneCtx.strokeStyle = `rgba(255,255,255,${(a * 0.5).toFixed(3)})`
        sceneCtx.lineWidth = Math.max(0.4, r * 0.4)
        sceneCtx.lineCap = 'round'
        sceneCtx.beginPath()
        sceneCtx.moveTo(s.px, s.py)
        sceneCtx.lineTo(sx, sy)
        sceneCtx.stroke()
      }
      sceneCtx.fillStyle = `rgba(255,255,255,${a.toFixed(3)})`
      sceneCtx.fillRect(sx - r, sy - r, r * 2, r * 2)
      if (flashMult > 1) {
        const rf = Math.min(r * 1.4, maxR * 1.4)
        sceneCtx.fillStyle = `rgba(255,255,255,${(a * 0.5).toFixed(3)})`
        sceneCtx.fillRect(sx - rf, sy - rf, rf * 2, rf * 2)
      }
      s.px = sx
      s.py = sy
    }
    sceneCtx.globalCompositeOperation = 'source-over'
    elapsed += Math.max(0, Math.min(0.05, deltaSec))
  }

  const composite = (nowMs: number) => {
    let bgAlpha = 1
    let titleAlpha = 1
    let starAlpha = 1
    if (fadeStartMs !== null) {
      const p = clamp01((nowMs - fadeStartMs) / fadeDurationMs)
      bgAlpha = 1 - smoothstep(p / 0.72)
      titleAlpha = 1 - smoothstep(p / 0.62)
      starAlpha = 1 - smoothstep((p - 0.18) / 0.82)
    }

    outCtx.setTransform(1, 0, 0, 1, 0, 0)
    outCtx.clearRect(0, 0, canvas.width, canvas.height)
    if (bgAlpha <= 0.001 && starAlpha <= 0.001 && titleAlpha <= 0.001) return

    if (bgAlpha > 0.001) {
      outCtx.globalAlpha = bgAlpha
      outCtx.fillStyle = '#000000'
      outCtx.fillRect(0, 0, canvas.width, canvas.height)
    }
    if (starAlpha > 0.001) {
      outCtx.globalAlpha = starAlpha
      outCtx.drawImage(sceneCanvas, 0, 0)
    }
    if (titleAlpha > 0.001) {
      outCtx.setTransform(dpr, 0, 0, dpr, 0, 0)
      const titleSize = Math.min(width, height) * 0.062
      outCtx.font = `600 ${titleSize}px -apple-system, BlinkMacSystemFont, "PingFang SC", "Segoe UI", sans-serif`
      outCtx.textAlign = 'center'
      outCtx.textBaseline = 'middle'
      outCtx.globalAlpha = titleAlpha * 0.45
      outCtx.fillStyle = '#000000'
      outCtx.fillText('树夏music', width / 2, height / 2 + 1.5)
      outCtx.globalAlpha = titleAlpha * 0.92
      outCtx.fillStyle = '#ffffff'
      outCtx.fillText('树夏music', width / 2, height / 2)
    }
    outCtx.globalAlpha = 1
  }

  makeStars()
  resize()
  for (let i = 0; i < 20; i++) drawStars(1 / 60)

  const reduced =
    window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches
  if (reduced) {
    for (let i = 0; i < 60; i++) drawStars(1 / 60)
    composite(performance.now())
  } else {
    lastMs = performance.now()
    composite(lastMs)
    const loop = () => {
      if (disposed) return
      const nowMs = performance.now()
      const deltaSec = Math.min(0.05, Math.max(0.001, (nowMs - lastMs) / 1000))
      lastMs = nowMs
      drawStars(deltaSec)
      composite(nowMs)
      rafId = requestAnimationFrame(loop)
    }
    rafId = requestAnimationFrame(loop)
  }

  return {
    resize: () => resize(),
    startFade: (durationMs: number) => {
      if (fadeStartMs === null) {
        fadeDurationMs = Math.max(1, durationMs)
        fadeStartMs = performance.now()
      }
    }
  }
}

async function runStartupSequence(startFadeVisual: (durationMs: number) => void) {
  const startAt = getWelcomeTimelineStartedAt()

  // 后台静默预热 mpv（不读磁盘 store、不阻塞主线程与粒子帧）
  void ensureNativePlayback().catch(() => {})
  try {
    const localUserStore = LocalUserDetailStore()
    if (localUserStore.initialization) {
      const pluginId = localUserStore.userSource?.pluginId
      if (pluginId) {
        void (window as any).api?.plugins?.pinPlugin?.(String(pluginId)).catch(() => {})
      }
    }
  } catch {}

  // 主页已在 main.ts router.isReady() 阶段随根组件第 0 帧一次性就位；此处仅作防御性兜底
  if (router.currentRoute.value.path === '/' || router.currentRoute.value.name === 'welcome') {
    await router.replace('/home/find').catch(() => {})
  }
  await waitTwoFrames()
  if (disposed) return

  const fadeDelay = Math.max(0, startAt + WELCOME_FADE_START_MS - performance.now())
  fadeTimer = window.setTimeout(() => {
    fadeTimer = null
    if (disposed) return
    fading.value = true
    markWelcomeOverlayFading()
    startFadeVisual(WELCOME_DISSOLVE_MS)

    doneTimer = window.setTimeout(() => {
      doneTimer = null
      if (disposed) return
      markWelcomeOverlayDone()
      emit('done')
      // 动态导入避免在 App.vue 顶层早于 app.use(pinia) 触发 globaPlayList 模块初始化
      void import('@renderer/utils/audio/globaPlayList')
        .then(({ initPlayback }) => initPlayback())
        .catch((e) => {
          console.error('[welcome] initPlayback failed', e)
        })
    }, WELCOME_DISSOLVE_MS + WELCOME_OVERLAY_LINGER_MS)
  }, fadeDelay)
}

onMounted(() => {
  beginWelcomeTimeline()
  const canvas = canvasRef.value
  let startFadeVisual = (_durationMs: number) => {}

  if (canvas) {
    starfieldHandle = mountWelcomeStarfield(canvas)
    if (starfieldHandle) {
      starfieldActive.value = true
      const onResize = () => {
        starfieldHandle?.resize(window.innerWidth, window.innerHeight, window.devicePixelRatio || 1)
      }
      // init 消息已携带视口宽高与 dpr；避免开场立即再发 resize 清空首帧星轨
      window.addEventListener('resize', onResize)
      resizeHandler = onResize
      startFadeVisual = (durationMs) => starfieldHandle?.startFade(durationMs)
    } else {
      const fallback = setupMainThreadStarfield(canvas)
      if (fallback) {
        const onResize = () => fallback.resize()
        window.addEventListener('resize', onResize)
        resizeHandler = onResize
        startFadeVisual = (durationMs) => fallback.startFade(durationMs)
      }
    }
  }

  void runStartupSequence(startFadeVisual)
})

onUnmounted(() => {
  disposed = true
  if (fadeTimer !== null) {
    window.clearTimeout(fadeTimer)
    fadeTimer = null
  }
  if (doneTimer !== null) {
    window.clearTimeout(doneTimer)
    doneTimer = null
  }
  if (rafId) {
    cancelAnimationFrame(rafId)
    rafId = 0
  }
  if (resizeHandler) {
    window.removeEventListener('resize', resizeHandler)
    resizeHandler = null
  }
  starfieldHandle?.destroy()
  starfieldHandle = null
  starfieldActive.value = false
  markWelcomeOverlayDone()
  resetWelcomeTimeline()
})
</script>

<style scoped>
.splash-root {
  position: fixed;
  inset: 0;
  width: 100vw;
  height: 100vh;
  background: transparent;
  overflow: hidden;
  z-index: 30000;
}

.splash-root.is-fading {
  pointer-events: none;
}

.splash-canvas {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  display: block;
  transform: translateZ(0);
  will-change: transform;
}
</style>
