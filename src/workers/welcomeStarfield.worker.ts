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

type WorkerMessage =
  | {
      type: 'init'
      canvas: OffscreenCanvas
      width: number
      height: number
      dpr: number
    }
  | { type: 'resize'; width: number; height: number; dpr: number }
  | { type: 'start-fade'; durationMs: number }
  | { type: 'dispose' }

const CFG = {
  particleCount: 150,
  speed: 5.2,
  density: 96,
  starSize: 20,
  focalDepth: 5,
  turbulence: 3.6,
  brightness: 100,
  glitter: 4.5,
  trail: 42,
}

const stepZ = CFG.speed * 0.0008
const focalDepthScaled = CFG.focalDepth / 100
const starScale = CFG.starSize * 0.15
const turbulenceScaled = CFG.turbulence * 0.2
const glitter = CFG.glitter * 0.1
const brightnessScaled = Math.min(1, CFG.brightness / 100)
const trail = CFG.trail / 100

let output: OffscreenCanvas | null = null
let outputCtx: OffscreenCanvasRenderingContext2D | null = null
let scene: OffscreenCanvas | null = null
let sceneCtx: OffscreenCanvasRenderingContext2D | null = null
let width = 0
let height = 0
let dpr = 1
let stars: Star[] = []
let elapsed = 0
let lastFrameMs = 0
let fadeStartMs: number | null = null
let fadeDurationMs = 1500
let timer = 0
let rafId = 0
let disposed = false

const rand = () => Math.random()
const clamp01 = (v: number) => Math.max(0, Math.min(1, v))
const smoothstep = (t: number) => {
  const x = clamp01(t)
  return x * x * (3 - 2 * x)
}

function resetStar(star: Star, initial: boolean) {
  const angle = rand() * Math.PI * 2
  const radius = (0.2 + rand() * 0.8) * (CFG.density / 15)
  star.x = Math.cos(angle) * radius
  star.y = Math.sin(angle) * radius
  star.z = initial ? rand() : 1
  star.px = NaN
  star.py = NaN
  star.seed = rand() * 1000
  star.vmul = 0.6 + rand() * 0.8
  star.flashUntil = 0
  star.nextFlash = elapsed + 1 + rand() * 4 * (1 / Math.max(0.0001, glitter))
}

function makeStars() {
  stars = Array.from({ length: CFG.particleCount }, () => ({
    x: 0,
    y: 0,
    z: 0,
    px: NaN,
    py: NaN,
    seed: 0,
    vmul: 1,
    flashUntil: 0,
    nextFlash: 0,
  }))
  for (const star of stars) resetStar(star, true)
}

function resize(nextWidth: number, nextHeight: number, nextDpr: number) {
  width = Math.max(1, nextWidth)
  height = Math.max(1, nextHeight)
  dpr = Math.min(1.5, Math.max(1, nextDpr))
  if (!output || !outputCtx || !scene || !sceneCtx) return

  const pixelWidth = Math.max(1, Math.round(width * dpr))
  const pixelHeight = Math.max(1, Math.round(height * dpr))
  output.width = pixelWidth
  output.height = pixelHeight
  scene.width = pixelWidth
  scene.height = pixelHeight
  sceneCtx.setTransform(dpr, 0, 0, dpr, 0, 0)
  sceneCtx.globalCompositeOperation = 'source-over'
  sceneCtx.clearRect(0, 0, width, height)
  for (const star of stars) {
    star.px = NaN
    star.py = NaN
  }
}

function drawStarfield(deltaSec: number) {
  if (!sceneCtx || width <= 1 || height <= 1) return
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

  for (const star of stars) {
    star.z -= stepZ * star.vmul * dt
    if (star.z <= focalDepthScaled) {
      resetStar(star, false)
      continue
    }

    let tx = star.x
    let ty = star.y
    if (turbulenceScaled > 0) {
      const t = elapsed * 1.2 + star.seed
      const amp = turbulenceScaled * (1 - star.z) * 0.25
      tx += Math.sin(t + star.seed) * amp
      ty += Math.cos(t * 1.13 + star.seed * 0.7) * amp
    }

    const persp = focalDepthScaled / Math.max(star.z, 0.0001)
    const sx = cx + tx * persp * projScale
    const sy = cy + ty * persp * projScale
    if (sx < -cullMargin || sx > width + cullMargin || sy < -cullMargin || sy > height + cullMargin) {
      resetStar(star, false)
      continue
    }

    let flashMult = 1
    if (elapsed >= star.nextFlash && star.flashUntil < elapsed) {
      star.flashUntil = elapsed + 0.04 + rand() * 0.07
      star.nextFlash = elapsed + 1 + rand() * 4 * (1 / Math.max(0.0001, glitter))
    }
    if (elapsed <= star.flashUntil) flashMult = 1 + 2.5 * glitter

    const sizePersp = Math.min(2.5, (focalDepthScaled / Math.max(star.z, 0.0001)) * 0.6)
    const baseR = Math.max(0.25, starScale * (0.4 + sizePersp))
    const maxR = 1 + starScale * 2.5
    const r = Math.min(baseR * flashMult, maxR)
    const lifeT = 1 - star.z
    const alpha =
      Math.min(1, lifeT * 0.9 + 0.05) * brightnessScaled * (flashMult > 1 ? 1 : 0.85)

    if (!Number.isNaN(star.px) && !Number.isNaN(star.py)) {
      sceneCtx.strokeStyle = `rgba(255,255,255,${(alpha * 0.5).toFixed(3)})`
      sceneCtx.lineWidth = Math.max(0.4, r * 0.4)
      sceneCtx.lineCap = 'round'
      sceneCtx.beginPath()
      sceneCtx.moveTo(star.px, star.py)
      sceneCtx.lineTo(sx, sy)
      sceneCtx.stroke()
    }
    sceneCtx.fillStyle = `rgba(255,255,255,${alpha.toFixed(3)})`
    sceneCtx.fillRect(sx - r, sy - r, r * 2, r * 2)
    if (flashMult > 1) {
      const rf = Math.min(r * 1.4, maxR * 1.4)
      sceneCtx.fillStyle = `rgba(255,255,255,${(alpha * 0.5).toFixed(3)})`
      sceneCtx.fillRect(sx - rf, sy - rf, rf * 2, rf * 2)
    }
    star.px = sx
    star.py = sy
  }

  sceneCtx.globalCompositeOperation = 'source-over'
  elapsed += Math.max(0, Math.min(0.05, deltaSec))
}

function composite(nowMs: number) {
  if (!output || !outputCtx || !scene) return

  // 两段式交叉融化：黑底先柔和融开露出主页，粒子尾段保持更长并在主页上空继续穿梭后淡出。
  let bgAlpha = 1
  let titleAlpha = 1
  let starAlpha = 1
  if (fadeStartMs !== null) {
    const p = clamp01((nowMs - fadeStartMs) / fadeDurationMs)
    bgAlpha = 1 - smoothstep(p / 0.72)
    titleAlpha = 1 - smoothstep(p / 0.62)
    starAlpha = 1 - smoothstep((p - 0.18) / 0.82)
  }

  outputCtx.setTransform(1, 0, 0, 1, 0, 0)
  outputCtx.clearRect(0, 0, output.width, output.height)
  if (bgAlpha <= 0.001 && starAlpha <= 0.001 && titleAlpha <= 0.001) return

  if (bgAlpha > 0.001) {
    outputCtx.globalAlpha = bgAlpha
    outputCtx.fillStyle = '#000000'
    outputCtx.fillRect(0, 0, output.width, output.height)
  }

  if (starAlpha > 0.001) {
    outputCtx.globalAlpha = starAlpha
    outputCtx.drawImage(scene, 0, 0)
  }

  if (titleAlpha > 0.001) {
    outputCtx.setTransform(dpr, 0, 0, dpr, 0, 0)
    const titleSize = Math.min(width, height) * 0.062
    outputCtx.font = `600 ${titleSize}px -apple-system, BlinkMacSystemFont, "PingFang SC", "Segoe UI", sans-serif`
    outputCtx.textAlign = 'center'
    outputCtx.textBaseline = 'middle'
    outputCtx.globalAlpha = titleAlpha * 0.45
    outputCtx.fillStyle = '#000000'
    outputCtx.fillText('树夏music', width / 2, height / 2 + 1.5)
    outputCtx.globalAlpha = titleAlpha * 0.92
    outputCtx.fillStyle = '#ffffff'
    outputCtx.fillText('树夏music', width / 2, height / 2)
  }
  outputCtx.globalAlpha = 1
}

function scheduleNextFrame() {
  if (disposed) return
  const workerRaf = (self as unknown as { requestAnimationFrame?: (cb: () => void) => number })
    .requestAnimationFrame
  if (typeof workerRaf === 'function') {
    // 不混用 rAF 参数 ts（Safari/WKWebView Worker 中 ts 与 performance.now() 时基可能不同）。
    rafId = workerRaf(() => renderLoop())
  } else {
    timer = self.setTimeout(() => renderLoop(), 16)
  }
}

function renderLoop() {
  if (disposed) return
  const nowMs = performance.now()
  const deltaSec = lastFrameMs === 0 ? 1 / 60 : Math.min(0.05, Math.max(0.001, (nowMs - lastFrameMs) / 1000))
  lastFrameMs = nowMs
  drawStarfield(deltaSec)
  composite(nowMs)
  scheduleNextFrame()
}

self.onmessage = (event: MessageEvent<WorkerMessage>) => {
  const message = event.data
  if (message.type === 'init') {
    output = message.canvas
    outputCtx = output.getContext('2d', { alpha: true })
    scene = new OffscreenCanvas(1, 1)
    sceneCtx = scene.getContext('2d', { alpha: true })
    makeStars()
    resize(message.width, message.height, message.dpr)
    // 首帧即预热星轨并同步绘制一次，避免开场第 1~2 帧空白或清屏顿挫
    for (let i = 0; i < 20; i++) drawStarfield(1 / 60)
    const nowMs = performance.now()
    lastFrameMs = nowMs
    composite(nowMs)
    if (!disposed && !timer && !rafId) scheduleNextFrame()
    return
  }
  if (message.type === 'resize') {
    resize(message.width, message.height, message.dpr)
    return
  }
  if (message.type === 'start-fade') {
    if (fadeStartMs === null) {
      fadeDurationMs = Math.max(1, message.durationMs)
      fadeStartMs = performance.now()
    }
    return
  }
  if (message.type === 'dispose') {
    disposed = true
    if (timer) {
      self.clearTimeout(timer)
      timer = 0
    }
    const workerCancelRaf = (self as unknown as { cancelAnimationFrame?: (id: number) => void })
      .cancelAnimationFrame
    if (rafId && typeof workerCancelRaf === 'function') {
      workerCancelRaf(rafId)
    }
    rafId = 0
    output = null
    outputCtx = null
    scene = null
    sceneCtx = null
  }
}
