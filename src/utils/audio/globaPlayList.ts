import { ref, toRaw, watch } from 'vue'
import { storeToRefs } from 'pinia'
import { ControlAudioStore } from '@renderer/store/ControlAudio'
import { playSetting as usePlaySetting } from '@renderer/store/playSetting'
import { LocalUserDetailStore } from '@renderer/store/LocalUserDetail'
import { useGlobalPlayStatusStore } from '@renderer/store/GlobalPlayStatus'
import { PlayMode, type SongList } from '@renderer/types/audio'
import { MessagePlugin } from 'tdesign-vue-next'
import defaultCoverImg from '/default-cover.png'
import mediaSessionController from '@renderer/utils/audio/useSmtc'
import { mediaDiagLog } from '@renderer/utils/audio/useSmtc'
import {
  getSongRealUrl,
  initPlaylistEventListeners,
  destroyPlaylistEventListeners
} from '@renderer/utils/playlist/playlistManager'
import { waitForAudioReady, getCandidateSongs, verifyPlayableUrl } from './audioHelpers'
import { isSameSongCandidate } from './candidateIdentity'
import { getPreferredPlaybackQuality } from './qualityAvailability'
import { isAppWindowVisible } from '@renderer/utils/appWindowState'
import { isPodcastProgram } from '@renderer/api/podcast'
import { isPlayableUrl } from './playableUrl'
import { invoke } from '@tauri-apps/api/core'
import { crossfadeManager } from './crossfade'
import AudioManager from './audioManager'
import { resolveMediaControl } from './mediaControlPolicy'
import {
  ensureNativePlayback,
  isNativePlaybackActive,
  lastAudioDeviceChangeAtMs,
  lastSystemWakeAtMs,
  nativeLoad,
  nativePause,
  nativeSeek,
  resetNativePlaybackEngine,
  waitForNativePlaybackReady
} from './nativePlayback'

const controlAudio = ControlAudioStore()
const localUserStore = LocalUserDetailStore()
const globalPlayStatus = useGlobalPlayStatusStore()
const { Audio } = storeToRefs(controlAudio)
const { list, userInfo } = storeToRefs(localUserStore)

const songInfo = ref<Omit<SongList, 'songmid'> & { songmid: null | number | string }>({
  songmid: null,
  hash: '',
  name: '欢迎使用树夏Music 🎉',
  singer: '可以配置音源插件来播放你的歌曲',
  albumName: '',
  albumId: '0',
  source: '',
  interval: '00:00',
  img: '',
  lrc: null,
  types: [],
  _types: {},
  typeUrl: {}
})

let pendingRestorePosition = 0
let pendingRestoreSongId: number | string | null = null
let launchFirstManualPlayPending = false
let currentPlaybackErrorHandler: ((e: Event) => void) | null = null
let currentPlaybackPlayingHandler: ((e: Event) => void) | null = null
let pendingPlaybackErrorRequestId = 0
let currentPlayRequestId: number = 0
// 单飞守卫：同一次 playSong（以 requestId 标识）内，多个失败信号（起播拒绝 /
// mpv error / 加载异常 / 失速看门狗）只允许跑一轮恢复，杜绝并发自愈互相竞速。
let recoveryInFlightRequestId = 0

const AUTO_NEXT_DELAY_MS = 0
// 对齐安卓/落雪：播放失败后的自动跳歌延迟 5s，避免整列表烂源时瞬间刷一整轮请求
const AUTO_NEXT_ON_FAILURE_DELAY_MS = 5000
let pendingAutoNextTimer: ReturnType<typeof setTimeout> | null = null
let pendingAutoNextToken = 0

// ==================== 插件限流状态 ====================
// 当插件调用 stopRequests 时，主进程会通过 IPC 通知渲染进程。
// 限流期间：换源循环提前退出，tryAutoNext 静默放弃，不再堆 notice。
// 以 pluginId 为键，切换插件后旧插件的限流不影响新插件。
const _throttledPlugins = new Set<string>()
const _throttleTimers = new Map<string, ReturnType<typeof setTimeout>>()
const _disabledPlugins = new Set<string>()
let _unsubscribeThrottle: (() => void) | null = null
let _unsubscribeDisabled: (() => void) | null = null

// 预加载 URL 缓存：key = `${source}:${songmid}`，playSong 消费后立即删除
const _prefetchedUrlCache = new Map<string, string>()
// 预取 URL 缓存正常靠"消费即删"回收，但极端情况下（大量跳歌、预取从未被消费）
// 可能只增不减；加一个上限做 FIFO 淘汰，防止长会话里 blob/URL 键值常驻。
const _PREFETCH_URL_CACHE_MAX = 30

type PlaybackTimingSample = {
  songId: string
  source: string
  path: string
  outcome: string
  marks: Record<string, number>
}

const PLAYBACK_TIMING_STORAGE_KEY = 'shuxia_playback_timings_v1'
const PLAYBACK_TIMING_LIMIT = 40

const recordPlaybackTiming = (sample: PlaybackTimingSample) => {
  if (!import.meta.env.DEV || typeof localStorage === 'undefined') return
  try {
    const previous = JSON.parse(localStorage.getItem(PLAYBACK_TIMING_STORAGE_KEY) || '[]')
    const samples = Array.isArray(previous) ? previous : []
    samples.push({ ...sample, at: new Date().toISOString() })
    localStorage.setItem(
      PLAYBACK_TIMING_STORAGE_KEY,
      JSON.stringify(samples.slice(-PLAYBACK_TIMING_LIMIT))
    )
  } catch {}
}

function _isThrottled(): boolean {
  const pluginId = localUserStore.userSource.pluginId
  return pluginId != null && (_throttledPlugins.has(pluginId) || _disabledPlugins.has(pluginId))
}

// ==================== 单曲级硬失败跳过（结合落雪：不整源拉黑） ====================
// 落雪换源只在"本次这首歌的回退链"里跳过已试过的源，从不跨歌把整个源封死。
// 这里对齐该思路：鉴权/版权/额度这类确定性失败，往往是「这首歌在这个源上没有」，
// 而不是「这个源废了」。所以按 源+歌曲 维度短暂记忆（120s），只跳过"这首歌的这个源"，
// 该源上的其它歌曲照常可用——避免一首版权歌把整个音源一竿子打死。
const HARD_SOURCE_BLOCK_MS = 120_000
const _hardBlockedSources = new Map<string, number>()

const HARD_FAILURE_PATTERN =
  /鉴权|授权|未登录|登录失效|token|cookie|额度|次数限制|上限|封禁|403|401|vip|付费|无版权|版权/i

function _isHardFailure(err: unknown): boolean {
  if (!err) return false
  const text = String((err as any)?.message || err)
  return HARD_FAILURE_PATTERN.test(text)
}

// 维度 = 源 + 歌曲身份：只记"这首歌在这个源上确定性失败"，不牵连该源的其它歌曲。
function _getHardBlockKey(source: string, song: SongList): string {
  return `${source}::${_getSongIdentity(song)}`
}

function _blockSource(source: string, song: SongList) {
  if (!source) return
  _hardBlockedSources.set(_getHardBlockKey(source, song), Date.now() + HARD_SOURCE_BLOCK_MS)
}

function _isSourceHardBlocked(source: string, song: SongList): boolean {
  if (!source) return false
  const key = _getHardBlockKey(source, song)
  const until = _hardBlockedSources.get(key)
  if (until == null) return false
  if (Date.now() >= until) {
    _hardBlockedSources.delete(key)
    return false
  }
  return true
}

// [已注释] 并行竞速 — 暂时改用顺序回退，见 tryUrlSequential
// const raceFirstValidUrl = ( ... ) => { ... }

// [已注释] 并行竞速获取可播放 URL — 暂时改用顺序回退，见 tryUrlSequential
// const findFastestUrl = async (song: SongList): Promise<{ url: string; source: string } | null> => { ... }

// ==================== 候选搜索去重缓存 ====================
// key: `${source}_${keyword}`，避免同一首歌反复请求 SDK search
const _otherSourceCache = new Map<string, SongList[]>()
const _OTHER_CACHE_MAX = 20
function _getOtherSourceCacheKey(song: SongList): string {
  return `strict-v2_${song.source}_${song.name}_${song.singer}`
}

// ==================== 持久化缓存辅助 ====================
/** 生成 SQLite URL 缓存的 Key（与主进程 service.ts 保持一致） */
function _getSongIdentity(song: Partial<SongList> | any): string {
  return String(song?.songmid || song?.hash || `${song?.name || ''}_${song?.singer || ''}`)
}

const getPlaybackQueueKey = (song: Partial<SongList> | any): string =>
  `${_getSongIdentity(song)}::${song?.source || ''}`

const getCurrentPlaybackQueueKey = (): string =>
  `${String(userInfo.value.lastPlaySongId || '')}::${userInfo.value.lastPlaySongSource || ''}`

const PLAYBACK_HISTORY_MAX = 200
const playbackHistory = ref<string[]>([])
let navigatingPlaybackHistory = false

const rememberPlayedSong = (fromKey: string, toKey: string) => {
  if (navigatingPlaybackHistory) return
  if (!fromKey || fromKey === '::' || !toKey || fromKey === toKey) return
  const last = playbackHistory.value[playbackHistory.value.length - 1]
  if (last === fromKey) return
  playbackHistory.value.push(fromKey)
  if (playbackHistory.value.length > PLAYBACK_HISTORY_MAX) {
    playbackHistory.value.splice(0, playbackHistory.value.length - PLAYBACK_HISTORY_MAX)
  }
}

const popPlaybackHistorySong = (): SongList | null => {
  while (playbackHistory.value.length > 0) {
    const prevKey = playbackHistory.value.pop()
    if (!prevKey) continue
    const song = list.value.find((item) => getPlaybackQueueKey(item) === prevKey)
    if (song && getPlaybackQueueKey(song) !== getCurrentPlaybackQueueKey()) {
      return song
    }
  }
  return null
}

function _getCacheKey(song: SongList, quality: string): string {
  const songMid = _getSongIdentity(song)
  return `${song.source}_${songMid}_${quality}`
}

const isLocalStreamProxyUrl = (url: string): boolean =>
  /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\/stream\//i.test(url)

const isRemoteCleartextHttpUrl = (url: string): boolean =>
  /^http:\/\//i.test(url) && !/^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\//i.test(url)

const applyPlayableUrl = async (
  url: string,
  startAtOverride?: number,
  fadeOptions?: { fadeIn?: boolean; fadeInDurationMs?: number }
): Promise<string> => {
  // mpv loadfile 对任何字符串都返回 success，坏地址（例如只带 host 的 CDN
  // 根地址）会变成"加载成功但没声音"。在这里判死，让上层继续降级/换源。
  if (!isPlayableUrl(url)) {
    throw new Error(`不可播放的地址: ${url}`)
  }
  await ensureNativePlayback()
  // 续播位置优先级：显式续播点（中途换源/刷新时的当前进度）> 历史恢复点 > 0。
  // 中途链接失效走自愈时，若还从 0 重放，用户听感就是"又从头开始"。
  const startTime =
    typeof startAtOverride === 'number' && startAtOverride > 0
      ? startAtOverride
      : pendingRestorePosition > 0
        ? pendingRestorePosition
        : 0
  const loaded = await nativeLoad(url, {
    autoplay: false,
    startTime,
    volume: Audio.value.volume,
    fadeIn: Boolean(fadeOptions?.fadeIn),
    fadeInDurationMs: fadeOptions?.fadeInDurationMs,
    headers: (songInfo.value as any)?.__nativeMedia?.headers,
    referrer: (songInfo.value as any)?.__nativeMedia?.referrer || (songInfo.value as any)?.__nativeMedia?.referer,
    userAgent: (songInfo.value as any)?.__nativeMedia?.userAgent || (songInfo.value as any)?.__nativeMedia?.user_agent
  })
  if (loaded) {
    // URL 真正加载成功后不再自动消费恢复进度：保留 pendingRestorePosition，
    // 让 handlePlay 的首次播放 seek 兜底生效（对齐安卓 pendingRestorePositionMs）。
    // 仅当 pending 属于别的歌时才清掉。
    if (
      pendingRestoreSongId != null &&
      String(pendingRestoreSongId) !== String(userInfo.value.lastPlaySongId)
    ) {
      pendingRestorePosition = 0
      pendingRestoreSongId = null
    }
  } else {
    pendingRestorePosition = 0
    pendingRestoreSongId = null
    throw new Error('mpv 加载失败')
  }
  if (Audio.value.audio) {
    const a = Audio.value.audio
    try { a.pause() } catch {}
    try {
      a.removeAttribute('src')
      a.load()
    } catch {}
  }
  userInfo.value.cachedAudioUrl = url
  return url
}

const ensureWebViewPlayableUrl = async (url: string): Promise<string> => {
  return url
}

/** 从持久化缓存查询 URL */
async function _getCachedUrl(song: SongList, quality: string): Promise<string | null> {
  try {
    const key = _getCacheKey(song, quality)
    const cached = await window.api.musicUrlCache.get(key)
    if (typeof cached === 'string' && isLocalStreamProxyUrl(cached)) return null
    // 坏地址自愈：历史版本把 CDN 根地址（无路径）写进了缓存，mpv 会
    // "加载成功"但不出声。读到这种条目直接作废并让调用方重新取链。
    if (typeof cached === 'string' && cached && !isPlayableUrl(cached)) {
      await _invalidateCachedUrl(song, quality)
      return null
    }
    return cached
  } catch {
    return null
  }
}

/** 将 URL 写入持久化缓存 */
async function _setCachedUrl(song: SongList, quality: string, url: string): Promise<void> {
  try {
    // Official podcast URLs are short-lived signed links; caching them causes
    // repeated 403 -> skip loops. Keep them out of the durable URL cache.
    if (
      isLocalStreamProxyUrl(url) ||
      !isPlayableUrl(url) ||
      (song as any)?._servicePluginId ||
      isPodcastProgram(song)
    ) {
      return
    }
    const key = _getCacheKey(song, quality)
    await window.api.musicUrlCache.set(key, url)
  } catch {}
}

async function _invalidateCachedUrl(song: SongList, quality?: string): Promise<void> {
  try {
    const key = _getCacheKey(song, quality || _getQuality(song))
    await window.api.musicUrlCache.invalidate(key)
  } catch {}
}

/** 从 userInfo 中获取当前音质（与 playlistManager.getSongRealUrl 逻辑一致） */
function _getQuality(song: SongList): string {
  return getPreferredPlaybackQuality(song.source, userInfo.value)
}

// ==================== 顺序回退策略 ====================
/**
 * 顺序回退获取可播放 URL：
 * 1. 当前源 getSongRealUrl
 * 2. 失败 → 搜索候选源
 * 3. 按顺序逐个尝试候选源 getSongRealUrl
 * 4. 全部失败返回 null
 */
const tryUrlSequential = async (
  song: SongList,
  options: { failedUrls?: Set<string>; skipCurrent?: boolean; bypassUrlCache?: boolean } = {}
): Promise<{ url: string; song: SongList } | null> => {
  const isAllowedUrl = (url: unknown): url is string =>
    typeof url === 'string' && !!url && !url.includes('error') && !options.failedUrls?.has(url)

  // 限流期间只试主源
  if (_isThrottled()) {
    if (options.skipCurrent) return null
    try {
      const url = await getSongRealUrl(toRaw(song), { bypassUrlCache: options.bypassUrlCache })
      if (isAllowedUrl(url)) {
        return { url, song }
      }
      if (url && typeof url === 'string') {
        options.failedUrls?.add(url)
        await _invalidateCachedUrl(song)
      }
    } catch {}
    return null
  }

  // 1. 当前源（只跳过"这首歌在这个源上"已确定失败的组合，不跳过整个源）
  if (!options.skipCurrent && !_isSourceHardBlocked(String(song.source || ''), song)) {
    try {
      const url = await getSongRealUrl(toRaw(song), { bypassUrlCache: options.bypassUrlCache })
      if (isAllowedUrl(url)) {
        return { url, song }
      }
      if (url && typeof url === 'string') {
        options.failedUrls?.add(url)
        await _invalidateCachedUrl(song)
        if (_isHardFailure(url)) _blockSource(String(song.source || ''), song)
      }
    } catch (err) {
      if (_isHardFailure(err)) _blockSource(String(song.source || ''), song)
    }
  }

  // 官方播客只走官方取链，失败后不要搜音乐候选源，否则会把节目当歌乱跳。
  if (isPodcastProgram(song)) return null

  if (_isThrottled()) return null

  // 2. 搜索候选
  const cacheKey = _getOtherSourceCacheKey(song)
  let candidates = _otherSourceCache.get(cacheKey)
  if (!candidates) {
    try {
      candidates = await getCandidateSongs(song, userInfo.value, {
        silent: true,
        lightweight: true,
        sourceTimeoutMs: 2500
      })
      if (candidates && candidates.length > 0) {
        _otherSourceCache.set(cacheKey, candidates)
        if (_otherSourceCache.size > _OTHER_CACHE_MAX) {
          const firstKey = _otherSourceCache.keys().next().value
          if (firstKey !== undefined) _otherSourceCache.delete(firstKey)
        }
      }
    } catch {
      return null
    }
  }
  if (!candidates || candidates.length === 0) return null

  // 3. 逐个尝试候选源（顺序回退），被硬失败拉黑的源直接跳过
  const quality = _getQuality(song)
  for (const item of candidates) {
    if (_isThrottled()) return null
    if (_isSourceHardBlocked(String(item.source || ''), item)) continue
    if (!isSameSongCandidate(item, song)) continue
    try {
      const url = await getSongRealUrl(toRaw(item), { bypassUrlCache: options.bypassUrlCache })
      if (isAllowedUrl(url) && (await verifyPlayableUrl(url))) {
        return { url, song: item }
      }
      if (url && typeof url === 'string') {
        options.failedUrls?.add(url)
        await _invalidateCachedUrl(item, quality)
        if (_isHardFailure(url)) _blockSource(String(item.source || ''), item)
      }
    } catch (err) {
      if (_isHardFailure(err)) _blockSource(String(item.source || ''), item)
    }
  }

  return null
}

const setUrl = controlAudio.setUrl
const start = controlAudio.start
const stop = controlAudio.stop
const setCurrentTime = controlAudio.setCurrentTime

/* ------------------------------------------------------------------ */
/*  失速看门狗（stall watchdog）                                       */
/*                                                                    */
/*  verifyPlayableUrl 只做形状检查，不做网络探测（见 audioHelpers：   */
/*  再起一个 mpv 探测会在插件 CDN 上卡死）。于是「格式合法但已过期/   */
/*  403」的直链能通过检查、被 mpv load 成功、状态报 playing，却没有    */
/*  真实音频推进——表现就是「响一下/完全不响后停住」，且无报错、不触  */
/*  发 start() 的 reject 回退。这里在起播后盯住 mpv 真实播放位置：     */
/*  若引擎自称在播、未暂停，但真实 current_time 不前进，则判定死链，   */
/*  作废缓存并重走解析/降级链；同一首只自动恢复一次，再失速交给自动   */
/*  下一首，避免死循环。                                               */
/* ------------------------------------------------------------------ */
type MpvState = {
  // Rust 端 MpvSnapshot 用 serde(rename_all = "camelCase") 序列化，invoke 回来的
  // 键是驼峰（backendReady/currentTime/...）。历史上这里只读了下划线键，导致
  // backend_ready 永远 undefined、看门狗第一道 guard 直接 return——整套失速自愈
  // 从未真正触发。这里同时兼容两种命名，哪种有值用哪种。
  backend_ready?: boolean
  backendReady?: boolean
  url?: string | null
  paused?: boolean
  current_time?: number
  currentTime?: number
  // 在线缓冲信号：缓冲中 current_time 不前进属正常，不能判成死链。
  paused_for_cache?: boolean
  pausedForCache?: boolean
  core_idle?: boolean
  coreIdle?: boolean
}

const mpvBackendReady = (s: MpvState | null | undefined): boolean =>
  s?.backendReady === true || s?.backend_ready === true
const mpvCurrentTime = (s: MpvState | null | undefined): number =>
  Number(s?.currentTime ?? s?.current_time ?? 0)
// 仅真实网络缓冲(paused_for_cache)属于正常等待；若 core_idle 却未在缓冲，可能是死链/无音轨僵死，需继续采样验证。
const mpvBuffering = (s: MpvState | null | undefined): boolean =>
  s?.pausedForCache === true || s?.paused_for_cache === true
const mpvCoreIdle = (s: MpvState | null | undefined): boolean =>
  s?.coreIdle === true || s?.core_idle === true
const STALL_GRACE_MS = 6000 // 起播后留足缓冲时间再采样
const STALL_SAMPLE_GAP_MS = 1500 // 两次采样间隔
const STALL_MIN_PROGRESS = 0.3 // 间隔内真实进度推进不足视为失速
let stallWatchdogTimer: number | null = null
let stallWatchdogUrl: string | null = null
let stallWatchdogSongKey: string | null = null
let stallRecoveredKey: string | null = null // 每首歌只自动恢复一次

const songPlaybackKey = (song: SongList | null | undefined): string => {
  if (!song) return ''
  return `${(song as any).source || ''}:${(song as any).songmid || ''}`
}

const disarmStallWatchdog = () => {
  if (stallWatchdogTimer !== null) {
    window.clearTimeout(stallWatchdogTimer)
    stallWatchdogTimer = null
  }
  stallWatchdogUrl = null
  stallWatchdogSongKey = null
}

const armStallWatchdog = (song: SongList, url: string) => {
  // 只在 native(mpv) 播放时布防；<audio> 路径有自身 stalled/ended/error 事件。
  if (!isNativePlaybackActive()) return
  if (!url) return
  disarmStallWatchdog()
  const songKey = songPlaybackKey(song)
  stallWatchdogUrl = url
  stallWatchdogSongKey = songKey
  stallWatchdogTimer = window.setTimeout(() => {
    void runStallCheck(song, url, songKey)
  }, STALL_GRACE_MS)
}

const runStallCheck = async (song: SongList, url: string, songKey: string) => {
  stallWatchdogTimer = null
  if (!playbackInstalled) return
  // 这些 guard 让过期的定时器触发也无害：用户已暂停 / 已切歌 / URL 已变即放行。
  if (!Audio.value.isPlay) return
  if (stallWatchdogSongKey !== songKey || stallWatchdogUrl !== url) return
  if (songPlaybackKey(songInfo.value as any) !== songKey) return
  try {
    const s1 = (await invoke('mpv_get_state')) as MpvState
    if (!s1 || !mpvBackendReady(s1) || s1.paused === true) return
    // 正在网络缓冲：进度本就不前进，不能判死链，交给下一次自然起播或 end-file。
    if (mpvBuffering(s1)) return
    const t1 = mpvCurrentTime(s1)
    await new Promise((resolve) => setTimeout(resolve, STALL_SAMPLE_GAP_MS))
    // 等待后重新确认仍是同一首、同一链接、仍在播。
    if (!Audio.value.isPlay) return
    if (stallWatchdogSongKey !== songKey || stallWatchdogUrl !== url) return
    if (songPlaybackKey(songInfo.value as any) !== songKey) return
    const s2 = (await invoke('mpv_get_state')) as MpvState
    if (!s2 || s2.paused === true) return
    // 第二次采样若在缓冲，同样不判死链。
    if (mpvBuffering(s2)) return
    const t2 = mpvCurrentTime(s2)
    const idleStuck = mpvCoreIdle(s1) && mpvCoreIdle(s2) && t2 - t1 < STALL_MIN_PROGRESS
    if (!idleStuck && t2 - t1 >= STALL_MIN_PROGRESS) {
      // 进度正常推进：清掉本首的「已恢复」标记，允许将来再次自愈。
      if (stallRecoveredKey === songKey) stallRecoveredKey = null
      return
    }
    // 引擎自称在播却不前进（或无缓冲持续 core-idle）→ 死链或引擎僵死。
    if (stallRecoveredKey === songKey) {
      // 已自动恢复过一次仍失速，不再死循环，交给自动下一首。
      mediaDiagLog('stall-watchdog', `still stalled after recovery, auto-next: ${songKey}`)
      disarmStallWatchdog()
      tryAutoNext('播放失速，自动切下一首')
      return
    }
    stallRecoveredKey = songKey
    disarmStallWatchdog()
    mediaDiagLog('stall-watchdog', `no real progress (${t1}->${t2}, idleStuck=${idleStuck}), re-resolving: ${songKey}`)
    if (idleStuck) {
      await resetNativePlaybackEngine()
    }
    const resumeAt = Math.max(t2 || 0, Number(pendingRestorePosition || 0))
    try {
      await _invalidateCachedUrl(song, _getQuality(song))
    } catch {}
    void playSong(toRaw(song), {
      immediate: true,
      shouldAutoStart: () => true,
      bypassUrlCache: true,
      resumeTimeOverride: resumeAt > 1 ? resumeAt : undefined
    })
  } catch {
    // 查询失败不处理，避免误伤
  }
}

const cancelPendingAutoNext = () => {
  pendingAutoNextToken++
  if (pendingAutoNextTimer !== null) {
    clearTimeout(pendingAutoNextTimer)
    pendingAutoNextTimer = null
  }
}

const applyCurrentSongInfo = (song: SongList) => {
  const currentSong = {
    ...song,
    lrc: song.lrc ?? null,
    types: song.types || [],
    _types: song._types || {},
    typeUrl: song.typeUrl || {}
  } as SongList

  songInfo.value = currentSong
  // Keep the renderer's canonical playback state in lockstep with the source
  // that actually produced the audio URL. This avoids stale list entries making
  // download/quality UI read the previous provider after automatic fallback.
  globalPlayStatus.updatePlayerInfo(currentSong)
  userInfo.value.lastPlaySongId =
    currentSong.songmid || currentSong.hash || `${currentSong.name}_${currentSong.singer}`
  userInfo.value.lastPlaySongSource = currentSong.source
}

// 原始身份锚点：自动换源会把队列项整体换成另一音源的播放实例（QQ→酷我），
// 这里把"用户选中/收藏的那首歌"的身份盖在新项上（_originalIdentity），
// 随 list 一起持久化。重启后 playSong 读它恢复收藏锚点；列表心形也按它判定，
// 收藏状态与展示身份不随音源漂移。多次换源时保留最早的原始身份。
const stampOriginalIdentity = (previousSong: SongList, nextSong: SongList) => {
  const origin = (previousSong as any)._originalIdentity || {
    source: previousSong.source,
    songmid: (previousSong as any).songmid,
    hash: (previousSong as any).hash,
    name: previousSong.name,
    singer: previousSong.singer,
    albumName: (previousSong as any).albumName,
    albumId: (previousSong as any).albumId,
    img: (previousSong as any).img
  }
  ;(nextSong as any)._originalIdentity = origin
}

const replaceCurrentSongInList = (previousSong: SongList, nextSong: SongList) => {
  // 换源替换前先把原始身份盖到新项上，收藏判定/展示始终锚定原曲。
  stampOriginalIdentity(previousSong, nextSong)
  const previousIdentity = _getSongIdentity(previousSong)
  const index = list.value.findIndex(
    (item) => _getSongIdentity(item) === previousIdentity && item.source === previousSong.source
  )
  if (index !== -1) {
    const next = [...list.value]
    next.splice(index, 1, nextSong)
    list.value = next
    return
  }
  const nextIdentity = _getSongIdentity(nextSong)
  const existingIndex = list.value.findIndex(
    (item) => _getSongIdentity(item) === nextIdentity && item.source === nextSong.source
  )
  if (existingIndex === -1) {
    list.value = [nextSong, ...list.value]
  }
}

const PluginErrorMsgs = [
  '插件都不配就想播放，想的倒挺美呢',
  '插件插件老弟我需要插件',
  '我肚子饿啦，请给我安装一个插件吧',
  '插件呢？插件呢？插件呢？',
  '哥哥~ 你需要安装一个插件来播放歌曲哦~'
]

/**
 * 异步取一起听 store —— 用动态 import 避免循环依赖
 *
 * ListenTogether store 内部也动态 import 本文件;静态 import 会导致循环。
 * 顶层声明后,handlePlay/handlePause/playSong 等都能在房间内分流到 lt.* 命令。
 *
 * 同时缓存一份同步引用 `cachedLtStore`,供 seekTo 等同步路径使用 ——
 * 第一次成功取到后即缓存,后续调用立即可用。
 */
let cachedLtStore: any = null
const getListenTogetherStore = async () => {
  if (cachedLtStore) return cachedLtStore
  const { useListenTogetherStore } = await import('@renderer/store')
  cachedLtStore = useListenTogetherStore()
  return cachedLtStore
}

const findCurrentResumeTarget = (): SongList | null => {
  const lastId = userInfo.value.lastPlaySongId
  const lastSource = userInfo.value.lastPlaySongSource
  if (lastId != null) {
    const matched = list.value.find(
      (s) =>
        String(_getSongIdentity(s)) === String(lastId) && (!lastSource || s.source === lastSource)
    )
    if (matched) return matched
  }
  if (songInfo.value?.songmid != null) {
    return songInfo.value as unknown as SongList
  }
  return list.value[0] || null
}

const replayCurrentSongFromProgress = async (): Promise<boolean> => {
  const target = findCurrentResumeTarget()
  if (!target) return false
  const resumeAt = Math.max(
    0,
    Number(pendingRestorePosition || Audio.value.currentTime || userInfo.value.currentTime || 0)
  )
  if (resumeAt > 0) {
    userInfo.value.lastPlaySongId =
      target.songmid || target.hash || `${target.name}_${target.singer}`
    userInfo.value.lastPlaySongSource = target.source
    userInfo.value.currentTime = resumeAt
  }
  const useFirstManualFadeIn = launchFirstManualPlayPending
  launchFirstManualPlayPending = false
  await playSong(toRaw(target), {
    immediate: true,
    shouldAutoStart: () => true,
    bypassUrlCache: true,
    resumeTimeOverride: resumeAt > 0 ? resumeAt : undefined,
    fadeIn: useFirstManualFadeIn,
    fadeInDurationMs: useFirstManualFadeIn ? 1000 : undefined
  })
  return true
}

const handlePlay = async () => {
  cancelPendingAutoNext()
  /* 一起听:在房间且有控制权 → 发命令给服务端,不本地播放;
   * 服务端 SYNC 回来后 ensureRoomSongLoadedAndSynced/applySnapshot 驱动本地 audio。
   * 无控制权 → 提示并 return,避免与远端状态打架。 */
  const lt = await getListenTogetherStore()
  if (lt.isInRoom) {
    if (lt.canControl) {
      lt.play()
    } else {
      MessagePlugin.warning('当前在一起听房间中,无播放控制权')
    }
    return
  }
  if (!Audio.value.url) {
    if (list.value.length > 0) {
      await replayCurrentSongFromProgress()
    } else {
      MessagePlugin.warning('播放列表为空，请先添加歌曲')
    }
    return
  }

  // 久置/后台后，检查 native mpv 引擎是否仍处于可播状态；若已脱离、idle/stopped/error 或异常，
  // 直接重新走 playSong 刷新直链并（必要时）重启 mpv，避免"点了没反应/换源全死"。
  const isUsingNative = isNativePlaybackActive() || !Audio.value.audio?.getAttribute('src')
  if (isUsingNative) {
    let needsReload = !isNativePlaybackActive()
    if (!needsReload) {
      try {
        const state = (await invoke('mpv_get_state')) as MpvState & { phase?: string }
        if (
          !state ||
          !mpvBackendReady(state) ||
          !state.url ||
          state.phase === 'idle' ||
          state.phase === 'stopped' ||
          state.phase === 'error'
        ) {
          needsReload = true
        }
      } catch {
        needsReload = true
      }
    }
    if (needsReload) {
      try {
        if (await replayCurrentSongFromProgress()) return
      } catch (reloadError) {
        console.warn('[playback] 久置恢复播放失败:', reloadError)
      }
    }
  }

  try {
    if (
      pendingRestorePosition > 0 &&
      String(pendingRestoreSongId) === String(userInfo.value.lastPlaySongId)
    ) {
      if (Audio.value.audio && !isNativePlaybackActive()) {
        await waitForAudioReady(Audio.value.audio)
      }
      setCurrentTime(pendingRestorePosition)
      if (isNativePlaybackActive()) {
        await nativeSeek(pendingRestorePosition)
      } else if (Audio.value.audio) {
        Audio.value.audio.currentTime = pendingRestorePosition
      }
      pendingRestorePosition = 0
      pendingRestoreSongId = null
    }
    const startResult = start()
    const ok =
      startResult && typeof (startResult as any).then === 'function' ? await startResult : true
    if (ok === false) {
      if (await replayCurrentSongFromProgress()) return
      MessagePlugin.error('播放失败，请重试')
      return
    }
    userInfo.value.wasPlaying = true
    mediaSessionController.updatePlaybackState('playing')
  } catch (error) {
    try {
      if (await replayCurrentSongFromProgress()) return
    } catch {}
    MessagePlugin.error('播放失败，请重试')
  }
}

const handlePause = async () => {
  cancelPendingAutoNext()
  // 暂停即撤防：避免暂停期间看门狗把「静止」误判成失速。
  disarmStallWatchdog()
  /* 一起听:在房间且有控制权 → 发命令,不直接 stop 本地 */
  const lt = await getListenTogetherStore()
  if (lt.isInRoom) {
    if (lt.canControl) {
      lt.pause()
    }
    return
  }
  // 只以 isPlay 判断是否要停：之前还要求 url/audio 元素非空，native 模式下任一为空
  // 整条暂停分支就被跳过，系统状态也永远停在 playing——耳机按键失灵的根因之一。
  if (Audio.value.isPlay) {
    const stopResult = stop()
    if (stopResult && typeof (stopResult as any).then === 'function') {
      await stopResult
    }
  }
  userInfo.value.wasPlaying = false
  mediaDiagLog('handlePause', `isPlay=${Audio.value.isPlay} url=${Audio.value.url ? 1 : 0}`)
  // 无论走了哪个分支，都必须把"暂停"同步给系统（MediaRemote/耳机 AVRCP 都认这个状态）：
  // 不同步的话系统一直认为在播，只会给耳机发 pause，永远不会发 play。
  mediaSessionController.updatePlaybackState('paused')
  // 对齐安卓 persistPlaybackState(force=true)：手动暂停时立即把当前进度写盘，
  // 否则暂停听歌后重启会恢复到上一次 tick 的旧进度甚至 0。
  persistPlaybackPosition(true)
}

const togglePlayPause = async () => {
  /* 一起听:在房间且有控制权时,以"本地 audio 实际状态"判断按钮意图。
   *
   * 不能用 lt.current.isPlaying —— 那是服务端权威状态,在以下情形会与本地音频
   * 不一致,导致按一次暂停按钮变成发 play 命令,自己不暂停:
   *  - SYNC 应用失败(浏览器拒绝 play()/pause())
   *  - 网络抖动期间状态短暂落后
   *  - 漂移校准窗口
   * 用户的意图永远是"我看到的状态的反面",所以以本地 audio.paused 为准最靠谱。 */
  const lt = await getListenTogetherStore()
  if (lt.isInRoom) {
    if (!lt.canControl) {
      MessagePlugin.warning('当前在一起听房间中,无播放控制权')
      return
    }
    const a = Audio.value.audio
    const localPlaying = a ? !a.paused : Audio.value.isPlay
    if (localPlaying) {
      lt.pause()
    } else {
      lt.play()
    }
    return
  }
  const isActuallyPlaying = Audio.value.isPlay
  if (isActuallyPlaying) {
    await handlePause()
  } else {
    await handlePlay()
  }
}

const playSong = async (
  song: SongList,
  options: {
    immediate?: boolean
    shouldAutoStart?: () => boolean
    bypassUrlCache?: boolean
    resumeTimeOverride?: number
    fadeIn?: boolean
    fadeInDurationMs?: number
  } = {}
) => {
  // 用户若主动点了任何新歌，消费掉"启动后首次手动播放淡入"标记
  if (!options.bypassUrlCache) {
    launchFirstManualPlayPending = false
  }
  const playbackTimingStartedAt = performance.now()
  const playbackTimingMarks: Record<string, number> = { entry: 0 }
  let playbackTimingPath = 'network'
  let playbackTimingFlushed = false
  const markPlaybackTiming = (name: string) => {
    playbackTimingMarks[name] = Math.round(performance.now() - playbackTimingStartedAt)
  }
  const flushPlaybackTiming = (outcome: string) => {
    if (playbackTimingFlushed || currentPlayRequestId !== requestId) return
    playbackTimingFlushed = true
    recordPlaybackTiming({
      songId: String(song.songmid || song.hash || ''),
      source: String(song.source || ''),
      path: playbackTimingPath,
      outcome,
      marks: { ...playbackTimingMarks }
    })
  }
  cancelPendingAutoNext()
  // 新的起播请求：撤掉上一首遗留的失速看门狗，避免跨歌误判。
  disarmStallWatchdog()
  // 用户主动切歌，取消可能正在进行的无感过渡
  crossfadeManager.cancel()

  /* 一起听守卫与路由
   *
   * 三种情形:
   *  1. 房间内、有控制权(host/admin)、song != current.song
   *     → host 立即本地播放(不等 SYNC),同时 markLocalLoadingSong 防止 SYNC 回声
   *     触发再次加载。URL 取到后通过 lt.changeSong 携带广播给 member,member 直接
   *     setUrl 跳过自己的 getSongRealUrl(节省 ~1-2 秒)。
   *  2. 房间内、song == current.song
   *     → 这次调用源自 ensureRoomSongLoadedAndSynced 的远端同步,放行进入实际加载逻辑。
   *  3. 房间内、无控制权、song != current.song
   *     → 提示并 return,member 不能自己切歌。
   */
  let isHostInitiatedChange = false
  const lt = await getListenTogetherStore()
  if (lt.isInRoom) {
    const remoteSongmid = lt.current.song?.songmid
    const remoteSource = lt.current.song?.source
    const isApplyingRemoteSync =
      remoteSongmid !== undefined &&
      String(remoteSongmid) === String(song.songmid) &&
      remoteSource === song.source

    if (!isApplyingRemoteSync) {
      if (!lt.canControl) {
        /* member 点歌:提交审批 + 提示,不动本地 list/audio。
         * 服务端把请求加入 pending,广播 PENDING_UPDATE,管理员可在 PendingPanel 审批。 */
        lt.requestSong({
          songmid: String(song.songmid),
          source: song.source,
          name: song.name,
          singer: song.singer,
          cover: song.img,
          albumName: song.albumName,
          albumId: song.albumId !== undefined ? String(song.albumId) : undefined,
          hash: song.hash,
          types: song.types,
          lrc: song.lrc ?? null
        })
        MessagePlugin.success(`已提交点歌《${song.name || '?'}》,等待管理员审核`)
        return
      }
      /* 标记本地加载,防止后续 server SYNC 在 audio.src 暂时清空时被
       * ensureRoom 误判需要"重新加载"导致死循环 */
      lt.markLocalLoadingSong(song.source, String(song.songmid))
      isHostInitiatedChange = true
      /* 用户主动切歌:跳过 300ms 防抖等待,直接进入加载 ——
       * currentPlayRequestId 已经能处理连点(后续 playSong 会覆盖 requestId 让前面 return),
       * 这里的 sleep(300) 是早期为防误触加的,在房间内是 8s+ 体感延迟的主要来源之一。 */
      options.immediate = true
      /* 不 return —— host 直接走下面的本地加载播放流程 */
    }
  }

  /* 拿到有效 URL 后调用,把切歌意图 + URL 一起广播给 member ——
   * 让 member 跳过自己的 getSongRealUrl(节省 ~1-2 秒)。
   * 单次触发(broadcastedChange flag),candidates 换源场景下用最终成功的 URL。 */
  let broadcastedChange = false
  const broadcastChangeSongIfNeeded = (urlToBroadcast: string): void => {
    if (!isHostInitiatedChange || broadcastedChange) return
    if (!urlToBroadcast || urlToBroadcast.includes('error')) return
    broadcastedChange = true
    lt.changeSong({
      songmid: String(song.songmid),
      source: song.source,
      name: song.name,
      singer: song.singer,
      cover: song.img,
      albumName: song.albumName,
      albumId: song.albumId !== undefined ? String(song.albumId) : undefined,
      hash: song.hash,
      types: song.types,
      lrc: song.lrc ?? null,
      url: urlToBroadcast
    })
  }

  // 使用当前时间戳作为请求ID，解决快速切歌的竞态问题
  const requestId = Date.now()
  // songInfo 上不存在 requestId 属性，移除该行；requestId 仅通过闭包变量跟踪即可

  // 更好的方式：使用闭包变量跟踪是否是最新请求
  // 但是 playSong 是 async 的，我们需要在关键的 await 之后检查

  // 更新全局的 currentPlayRequestId
  currentPlayRequestId = requestId

  if (!options.immediate) {
    // 防抖：给一个短暂的缓冲期，避免连续快速点击导致并发请求错误
    await new Promise((resolve) => setTimeout(resolve, 300))
    if (currentPlayRequestId !== requestId) return
  }
  markPlaybackTiming('after-debounce')

  const failedUrls = new Set<string>()
  let urlToPlay = ''

  // ==================== 统一的有界恢复仲裁器 ====================
  // 历史上自愈散在多处（起播 catch、mpv error 处理器、加载 catch、外层 catch、
  // 失速看门狗），各自手写"刷新当前源 → 搜候选 → 逐个试 → 起播"，彼此竞速、
  // 还夹带重复/死代码。这里收口成唯一入口：所有失败信号都调用它。
  //  - 单飞：同一次 playSong（requestId）内多个失败信号只跑一轮恢复，杜绝并发竞速。
  //  - 有界：每轮最多 MAX_RECOVERY_ATTEMPTS 条 URL（当前源刷新 + 候选逐个），
  //    每条失败即加入 failedUrls，tryUrlSequential 下一轮自动跳过，天然收敛。
  //  - 复用既有策略：tryUrlSequential 内部已含硬失败拉黑、插件限流、播客禁换源。
  const MAX_RECOVERY_ATTEMPTS = 4
  const recoverPlayback = async (reason: string, resumeAt?: number): Promise<void> => {
    if (currentPlayRequestId !== requestId) return
    if (_isThrottled()) return
    if (recoveryInFlightRequestId === requestId) return
    recoveryInFlightRequestId = requestId
    let engineResetTried = false
    try {
      let attempt = 0
      while (attempt < MAX_RECOVERY_ATTEMPTS) {
        if (currentPlayRequestId !== requestId) return
        // 第一轮允许重试当前源（跳过可能过期的磁盘 URL 缓存）；之后只走候选源。
        const result = await tryUrlSequential(song, {
          failedUrls,
          skipCurrent: attempt > 0,
          bypassUrlCache: true
        })
        attempt++
        if (currentPlayRequestId !== requestId) return
        if (!result) break
        if (result.song.source !== song.source) {
          replaceCurrentSongInList(song, result.song)
          applyCurrentSongInfo(result.song)
          song = result.song
          MessagePlugin.success(`已自动切换到 ${result.song.source} 源播放`)
          mediaSessionController.updateMetadata(
            {
              title: song.name,
              artist: song.singer,
              album: song.albumName || '未知专辑',
              artworkUrl: song.img || defaultCoverImg
            },
            song
          )
        }
        const fadeOpts = options.fadeIn
          ? { fadeIn: true, fadeInDurationMs: options.fadeInDurationMs }
          : undefined
        let loaded = false
        try {
          await applyPlayableUrl(result.url, resumeAt, fadeOpts)
          loaded = true
        } catch {
          if (!engineResetTried) {
            engineResetTried = true
            if (await resetNativePlaybackEngine()) {
              try {
                await applyPlayableUrl(result.url, resumeAt, fadeOpts)
                loaded = true
              } catch {}
            }
          }
        }
        if (!loaded) {
          failedUrls.add(result.url)
          continue // 这条 URL 加载失败，换下一个候选
        }
        if (currentPlayRequestId !== requestId) return
        broadcastChangeSongIfNeeded(result.url)
        if (options.shouldAutoStart && !options.shouldAutoStart()) {
          mediaSessionController.updatePlaybackState('paused')
          return
        }
        let startedOk = false
        try {
          const started = start()
          const ok =
            started && typeof (started as any).then === 'function' ? await started : true
          if (ok !== false) startedOk = true
        } catch {}
        if (!startedOk && !engineResetTried) {
          engineResetTried = true
          if (await resetNativePlaybackEngine()) {
            try {
              await applyPlayableUrl(result.url, resumeAt)
              const started = start()
              const ok =
                started && typeof (started as any).then === 'function' ? await started : true
              if (ok !== false) startedOk = true
            } catch {}
          }
        }
        if (startedOk) {
          if (isNativePlaybackActive()) {
            const ready = await waitForNativePlaybackReady(5000)
            if (currentPlayRequestId !== requestId) return
            if (!ready.ok) {
              mediaDiagLog(
                'startup-ready',
                `recovery not ready (${ready.reason}): ${songPlaybackKey(song)}`
              )
              Audio.value.isPlay = false
              pendingPlaybackErrorRequestId = 0
              failedUrls.add(result.url)
              await _invalidateCachedUrl(song, _getQuality(song))
              continue
            }
            if (ready.reason === 'file-loaded') {
              void _setCachedUrl(song, _getQuality(song), result.url)
            }
          } else {
            void _setCachedUrl(song, _getQuality(song), result.url)
          }
          pendingPlaybackErrorRequestId = 0
          userInfo.value.wasPlaying = true
          mediaSessionController.updatePlaybackState('playing')
          armStallWatchdog(song, result.url)
          return // 恢复成功
        }
        failedUrls.add(result.url)
      }
      if (currentPlayRequestId !== requestId) return
      tryAutoNext(reason)
    } finally {
      if (recoveryInFlightRequestId === requestId) recoveryInFlightRequestId = 0
    }
  }

  let initialResumePosition = 0
  try {
    // 清理之前的监听器
    if (Audio.value.audio) {
      if (currentPlaybackErrorHandler) {
        Audio.value.audio.removeEventListener('error', currentPlaybackErrorHandler)
        currentPlaybackErrorHandler = null
      }
      if (currentPlaybackPlayingHandler) {
        Audio.value.audio.removeEventListener('playing', currentPlaybackPlayingHandler)
        currentPlaybackPlayingHandler = null
      }
    }

    const resumeOverride =
      typeof options.resumeTimeOverride === 'number' && options.resumeTimeOverride > 0
        ? options.resumeTimeOverride
        : 0
    const isHistoryPlay =
      song.songmid === userInfo.value.lastPlaySongId &&
      song.source === userInfo.value.lastPlaySongSource &&
      userInfo.value.currentTime !== undefined &&
      userInfo.value.currentTime > 0
    if (resumeOverride > 0) {
      pendingRestorePosition = resumeOverride
      pendingRestoreSongId = song.songmid
      userInfo.value.currentTime = 0
    } else if (isHistoryPlay && userInfo.value.currentTime !== undefined) {
      pendingRestorePosition = userInfo.value.currentTime
      pendingRestoreSongId = song.songmid
      userInfo.value.currentTime = 0
    } else {
      pendingRestorePosition = 0
      pendingRestoreSongId = null
    }
    initialResumePosition = pendingRestorePosition
    const previousQueueKey = getCurrentPlaybackQueueKey()
    rememberPlayedSong(previousQueueKey, getPlaybackQueueKey(song))
    if (Audio.value.isPlay) {
      Audio.value.isPlay = false
      if (isNativePlaybackActive()) {
        try { await nativePause({ fade: false }) } catch {}
      } else if (Audio.value.audio) {
        Audio.value.audio.pause()
        Audio.value.audio.volume = Audio.value.volume / 100
      }
    }

    // 如果切歌了，这里先不更新 UI，等真正开始获取 URL 了再说？
    // 不，UI 应该立即响应。
    // 收藏锚点 = 用户选中的这首歌。后续自动换源只会再次调 applyCurrentSongInfo 换播放实例，
    // 锚点保持不变：底栏星号与收藏增删始终跟随这里选中的身份，不随音源漂移。
    // 启动恢复时队列项可能是换源后的实例（带 _originalIdentity），用它把锚点还原到原曲，
    // 否则重启后收藏状态会漂到实际播放的那个音源。
    globalPlayStatus.setFavoriteAnchor((song as any)._originalIdentity || song)
    applyCurrentSongInfo(song)
    // 进度条立即归零，不等 URL 获取完成
    setCurrentTime(0)
    // 注意：SMTC 的 updateMetadata 会在音频准备好后再调用，避免切换时空隙

    // 检查预加载缓存（内存，来自 prefetchNextTrack）
    const _cacheKey = `${song.source}:${song.songmid}`
    const _cachedUrl = _prefetchedUrlCache.get(_cacheKey)
    if (_cachedUrl) {
      _prefetchedUrlCache.delete(_cacheKey)
      // Align Electron: only trust a cached URL after a quick playability probe.
      // Podcast official URLs expire quickly; a shape-only check would keep replaying 403 links.
      if (isPlayableUrl(_cachedUrl)) {
        urlToPlay = _cachedUrl
        playbackTimingPath = 'prefetch'
        markPlaybackTiming('url-resolved')
      } else {
        failedUrls.add(_cachedUrl)
      }
    }

    // 检查持久化缓存（SQLite），冷启动/恢复重试跳过过期直链，命中即零网络
    // Podcasts always refresh from the official API; never reuse durable URL cache.
    if (!urlToPlay && !options.bypassUrlCache && !isPodcastProgram(song)) {
      const quality = _getQuality(song)
      const sqliteCachedUrl = await _getCachedUrl(song, quality)
      if (
        sqliteCachedUrl &&
        typeof sqliteCachedUrl === 'string' &&
        !sqliteCachedUrl.includes('error') &&
        !failedUrls.has(sqliteCachedUrl) &&
        isPlayableUrl(sqliteCachedUrl)
      ) {
        urlToPlay = sqliteCachedUrl
        playbackTimingPath = 'url-cache'
        markPlaybackTiming('url-resolved')
      } else if (sqliteCachedUrl && typeof sqliteCachedUrl === 'string') {
        failedUrls.add(sqliteCachedUrl)
        await _invalidateCachedUrl(song, quality)
      }
    }

    if (!urlToPlay) {
      // 顺序回退：当前源 → 搜候选 → 逐个试 URL
      markPlaybackTiming('url-request-start')
      const result = await tryUrlSequential(song, {
        failedUrls,
        bypassUrlCache: options.bypassUrlCache
      })
      if (currentPlayRequestId !== requestId) return
      if (result) {
        urlToPlay = result.url
        playbackTimingPath = result.song.source !== song.source ? 'cross-source' : 'network'
        markPlaybackTiming('url-resolved')
        if (result.song.source !== song.source) {
          replaceCurrentSongInList(song, result.song)
          applyCurrentSongInfo(result.song)
          song = result.song
          MessagePlugin.success(`已自动切换到 ${result.song.source} 源播放`)
        }
      }
    }
    if (currentPlayRequestId !== requestId) return

    // URL 可用 → 统一播放逻辑（等真实起播后再写持久化 URL 缓存）
    if (urlToPlay && !urlToPlay.includes('error')) {
      urlToPlay = await applyPlayableUrl(
        urlToPlay,
        undefined,
        options.fadeIn
          ? { fadeIn: true, fadeInDurationMs: options.fadeInDurationMs }
          : undefined
      )
      if (currentPlayRequestId !== requestId) return
      markPlaybackTiming('src-set')
      try {
        if (Audio.value.audio && !isNativePlaybackActive()) {
          await waitForAudioReady(Audio.value.audio)
          markPlaybackTiming('audio-ready')
        } else if (isNativePlaybackActive()) {
          markPlaybackTiming('audio-ready')
        }
        if (currentPlayRequestId !== requestId) return
        /* 一起听:audio ready 之后再广播 */
        broadcastChangeSongIfNeeded(urlToPlay)
      } catch (e) {
        if (currentPlayRequestId !== requestId) return
        // 原源 URL 获取成功但加载/就绪失败 → 走统一恢复仲裁器。
        console.warn('Audio ready failed, trying auto switch...', e)
        failedUrls.add(urlToPlay)
        await recoverPlayback('加载失败')
      }
    } else {
      isLoadingSong.value = false
      tryAutoNext('自动换源失败：所有源均无法播放')
      flushPlaybackTiming('url-failed')
      return
    }

    if (currentPlayRequestId !== requestId) return

    // 音频已就绪后再更新 SMTC，避免切换时空隙
    mediaSessionController.updateMetadata({
      title: song.name,
      artist: song.singer,
      album: song.albumName || '未知专辑',
      artworkUrl: song.img || defaultCoverImg
    }, song)
    isLoadingSong.value = false
    if (options.shouldAutoStart && !options.shouldAutoStart()) {
      mediaSessionController.updatePlaybackState('paused')
      return
    }
    // 音频即将播放前尝试恢复 AudioContext，避免后台挂起导致无声
    if (Audio.value.audio && !isNativePlaybackActive()) {
      AudioManager.resumeContext(Audio.value.audio)
    }
    markPlaybackTiming('play-called')
    const playbackStart = start()
    const startedOk =
      playbackStart && typeof (playbackStart as any).then === 'function'
        ? await (playbackStart as Promise<any>)
        : true
    if (currentPlayRequestId !== requestId) return
    if (startedOk === false) {
      Audio.value.isPlay = false
      pendingPlaybackErrorRequestId = 0
      failedUrls.add(urlToPlay)
      await recoverPlayback(
        '起播失败',
        initialResumePosition > 0
          ? initialResumePosition
          : Math.max(0, Number(Audio.value.currentTime) || 0)
      )
      return
    }

    if (isNativePlaybackActive()) {
      const ready = await waitForNativePlaybackReady(5000)
      if (currentPlayRequestId !== requestId) return
      if (!ready.ok) {
        mediaDiagLog(
          'startup-ready',
          `not ready (${ready.reason}), recovering: ${songPlaybackKey(song)}`
        )
        Audio.value.isPlay = false
        pendingPlaybackErrorRequestId = 0
        failedUrls.add(urlToPlay)
        await _invalidateCachedUrl(song, _getQuality(song))
        await recoverPlayback(
          '起播加载失败',
          initialResumePosition > 0
            ? initialResumePosition
            : Math.max(0, Number(Audio.value.currentTime) || 0)
        )
        return
      }
      if (ready.reason === 'file-loaded') {
        void _setCachedUrl(song, _getQuality(song), urlToPlay)
      }
    } else {
      void _setCachedUrl(song, _getQuality(song), urlToPlay)
    }

    pendingPlaybackErrorRequestId = 0
    markPlaybackTiming('play-resolved')
    userInfo.value.wasPlaying = true
    mediaSessionController.updatePlaybackState('playing')
    // 起播后布防失速看门狗：mpv 自称 playing 却不推进真实进度时自愈/切下一首。
    armStallWatchdog(song, urlToPlay)
    // 启动后预取下一首：<audio> 模式写副槽做无感过渡；mpv 模式没有双槽，
    // 但同样需要把下一首直链提前解析好写进内存缓存，否则每次推进都要现场
    // 重解析一次在线直链，解析慢/失败就表现为"下一首迟迟不来"。
    void prefetchNextTrack()

    // 只有在确定是当前请求时，才挂载错误监听
    currentPlaybackPlayingHandler = () => {
      markPlaybackTiming('playing')
      flushPlaybackTiming('playing')
      isLoadingSong.value = false
      currentPlaybackPlayingHandler = null
      autoNextCount.value = 0
    }
    if (Audio.value.audio && !isNativePlaybackActive()) {
      Audio.value.audio.addEventListener('playing', currentPlaybackPlayingHandler, { once: true })
    }
    currentPlaybackErrorHandler = async () => {
        if (currentPlayRequestId === requestId) {
          markPlaybackTiming('play-error')
          flushPlaybackTiming('play-error')
        }
        // 如果触发了 error，也要检查是不是当前这首歌的 error
        // 其实 error listener 是一次性的，并且每次 playSong 开头都会清理
        // 所以理论上只要 playSong 没被新的打断，这个 listener 就是有效的。
        // 但如果快速切歌，旧的 playSong 可能还在运行，挂载了 listener，
        // 然后新的 playSong 运行，清理了 listener。
        //
        // 现在的逻辑是：只有 playSong 走到最后才会挂载 listener。
        // 由于我们加了 currentPlayRequestId check，旧的 playSong 即使没执行完，
        // 只要遇到 await 就会停止，不会走到最后挂载 listener。
        //
        // 唯一的问题是：如果旧的 playSong 已经挂载了 listener，然后新的 playSong 开始了，
        // 新的 playSong 会清理旧的 listener。
        // 所以这里不需要额外的 check，只要保证 playSong 中途退出即可。

        console.warn('Playback error, trying staged recovery...')
        currentPlaybackErrorHandler = null
        if (Audio.value.audio?.src) failedUrls.add(Audio.value.audio.src)
        if (urlToPlay) failedUrls.add(urlToPlay)
        // 中途链接失效：记住当前进度，刷新/换链后从断点续播而不是从 0 重放。
        const resumeAt = Math.max(0, Number(Audio.value.currentTime) || 0)

        if (_isThrottled()) return

        // 统一恢复：带断点续播位置进入有界恢复仲裁器（刷新当前源 → 候选逐个）。
        void recoverPlayback('播放错误', resumeAt)
    }
    if (Audio.value.audio && !isNativePlaybackActive()) {
      Audio.value.audio.addEventListener('error', currentPlaybackErrorHandler, { once: true })
    }
    if (pendingPlaybackErrorRequestId === requestId && currentPlaybackErrorHandler) {
      pendingPlaybackErrorRequestId = 0
      void currentPlaybackErrorHandler(new Event('error'))
    }
  } catch (error: any) {
    if (currentPlayRequestId !== requestId) return
    // mpv load/play 失败也必须进入同一条换源链；此前启动首首失败会直接落到暂停，
    // 因为 URL 加载异常发生在 start() 之前，绕过了后面的 play().catch。
    if (urlToPlay) failedUrls.add(urlToPlay)
    flushPlaybackTiming('failed')
    await recoverPlayback(
      '播放歌曲失败',
      initialResumePosition > 0
        ? initialResumePosition
        : Math.max(0, Number(Audio.value.currentTime) || 0)
    )
    isLoadingSong.value = false
  } finally {
    // 只有当前请求才能关闭 loading
    if (currentPlayRequestId === requestId) {
      isLoadingSong.value = false
    }
    /* 一起听:无论成功/失败/cancel,清掉本地加载标记。
     * 用 IfMatch 版避免误清:用户连续切歌时前一次 finally 不应清掉后一次刚标记的 key。
     * 若 broadcastedChange=false 说明 URL 全部解析失败,playSong 会走 tryAutoNext,
     * 此时不广播 changeSong —— 让 host 自己跳过的歌不污染房间状态。 */
    if (isHostInitiatedChange) {
      lt.clearLocalLoadingSongIfMatch(song.source, String(song.songmid))
    }
  }
}

let lastPlaybackErrorNotice = { text: '', at: 0 }

const isLongProgramSong = (song: Partial<SongList> | any): boolean => {
  if (isPodcastProgram(song)) return true
  const seconds = parseIntervalSeconds(String(song?.interval || ''))
  if (seconds < 20 * 60) return false
  if (song?.source === 'kw') return true
  const text = `${song?.name || ''} ${song?.albumName || ''}`
  return /播客|博客|节目|电台|有声|期|月刊|周刊|访谈|脱口秀/.test(text)
}

const buildPlaybackFailureMessage = (reason: string): string => {
  if (isLongProgramSong(songInfo.value)) {
    return `当前节目无法播放：播放地址可能已过期，或当前插件暂不支持解析该节目。原因：${reason}`
  }
  return `当前歌曲无法播放：${reason}`
}

const showPlaybackError = (text: string): void => {
  const now = Date.now()
  if (lastPlaybackErrorNotice.text === text && now - lastPlaybackErrorNotice.at < 1800) return
  lastPlaybackErrorNotice = { text, at: now }
  MessagePlugin.error(text)
}

const tryAutoNext = (reason: string) => {
  const failureMessage = buildPlaybackFailureMessage(reason)
  if (
    localUserStore.userSource.pluginId === undefined ||
    _isThrottled() ||
    reason.includes('频率') ||
    reason.includes('限制')
  ) {
    Audio.value.isPlay = false
    mediaSessionController.updatePlaybackState('paused')
    showPlaybackError(failureMessage)
    return
  }
  if (list.value.length <= 1 || playMode.value === PlayMode.SINGLE) {
    Audio.value.isPlay = false
    mediaSessionController.updatePlaybackState('paused')
    showPlaybackError(failureMessage)
    return
  }
  // 长音频/播客此前命中这里直接静默放弃，表现就是"中途断了就不播、也不跳"。
  // 换源（搜音乐候选）仍在 tryUrlSequential 里对播客禁用，不会把节目当歌乱跳；
  // 这里只是推进播放队列到下一项，对长节目同样应该继续走下去。
  const limit = getAutoNextLimit()
  showPlaybackError(`自动跳过当前歌曲：原因：${reason}`)
  // 对齐 Electron：允许有限次自动跳过，但不是无限连跳。
  // 前 2 次失败可继续尝试；达到 limit 或 10 次后停下。
  if ((autoNextCount.value >= limit || autoNextCount.value >= 10) && autoNextCount.value > 2) {
    Audio.value.isPlay = false
    mediaSessionController.updatePlaybackState('paused')
    showPlaybackError(
      `自动下一首失败：${autoNextCount.value}/${limit > 10 ? 10 : limit}次。原因：${reason}`
    )
    return
  }
  autoNextCount.value++
  // 对齐安卓 AUTO_NEXT_DELAY_MS = 5000：失败跳歌前留 5s，让用户看到提示，
  // 也避免整列表烂源时瞬间刷一整轮插件请求。
  const token = ++pendingAutoNextToken
  pendingAutoNextTimer = setTimeout(() => {
    if (token !== pendingAutoNextToken) return
    pendingAutoNextTimer = null
    void playNext()
  }, AUTO_NEXT_ON_FAILURE_DELAY_MS)
}

const playMode = ref(userInfo.value.playMode || PlayMode.SEQUENCE)
const isLoadingSong = ref(false)
const autoNextCount = ref(0)
const getAutoNextLimit = () => Math.max(1, Math.floor(list.value.length * 0.3))

const parseIntervalSeconds = (interval: string): number => {
  if (!interval) return 0
  const parts = interval.split(':')
  if (parts.length === 2) {
    return parseInt(parts[0]) * 60 + parseInt(parts[1])
  }
  return parseInt(interval) || 0
}

const shuffleOrder = ref<Array<number | string>>([])
const getCurrentSongIndex = (): number => {
  const currentKey = getCurrentPlaybackQueueKey()
  if (currentKey !== '::') {
    const index = list.value.findIndex((song) => getPlaybackQueueKey(song) === currentKey)
    if (index !== -1) return index
  }
  const currentId = String(userInfo.value.lastPlaySongId || '')
  if (!currentId) return -1
  return list.value.findIndex((song) => _getSongIdentity(song) === currentId)
}

const buildShuffleOrder = () => {
  const ids = list.value.map((s) => getPlaybackQueueKey(s))
  // Fisher-Yates
  for (let i = ids.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[ids[i], ids[j]] = [ids[j], ids[i]]
  }
  shuffleOrder.value = ids
}

const isShuffleOrderValid = () => {
  if (shuffleOrder.value.length !== list.value.length) return false
  const listIds = list.value.map((song) => getPlaybackQueueKey(song))
  const shuffleIds = new Set(shuffleOrder.value)
  return listIds.every((id) => shuffleIds.has(id))
}

const ensureShuffleOrder = (rebuild = false) => {
  if (list.value.length === 0) {
    shuffleOrder.value = []
    return
  }
  if (rebuild || !isShuffleOrderValid()) {
    buildShuffleOrder()
  }
}

watch(
  () => playMode.value,
  (mode) => {
    if (mode === PlayMode.RANDOM) {
      ensureShuffleOrder()
      return
    }
    shuffleOrder.value = []
  }
)

watch(
  () => list.value,
  () => {
    if (playMode.value === PlayMode.RANDOM) {
      ensureShuffleOrder(true)
    }
  },
  { deep: true }
)

const updatePlayMode = () => {
  const modes = [PlayMode.SEQUENCE, PlayMode.RANDOM, PlayMode.SINGLE]
  const currentIndex = modes.indexOf(playMode.value)
  const nextIndex = (Math.max(currentIndex, -1) + 1) % modes.length
  playMode.value = modes[nextIndex]
  userInfo.value.playMode = playMode.value
}

const resolveNextSong = async ({
  respectSingleMode,
  rebuildShuffleOnWrap
}: {
  respectSingleMode: boolean
  rebuildShuffleOnWrap: boolean
}): Promise<SongList | null> => {
  if (list.value.length === 0) return null
  if (respectSingleMode && playMode.value === PlayMode.SINGLE) return null

  if (playMode.value === PlayMode.RANDOM) {
    ensureShuffleOrder()
    const curKey = getCurrentPlaybackQueueKey()
    let idx = shuffleOrder.value.findIndex((id) => id === curKey)
    if (idx < 0) idx = -1
    let nextIdx = idx + 1
    if (nextIdx >= shuffleOrder.value.length) {
      if (rebuildShuffleOnWrap) {
        ensureShuffleOrder(true)
      }
      nextIdx = 0
    }
    const nextKey = shuffleOrder.value[nextIdx]
    return list.value.find((s) => getPlaybackQueueKey(s) === nextKey) || null
  }

  const currentIndex = getCurrentSongIndex()
  const nextIndex = currentIndex === -1 ? 0 : (currentIndex + 1) % list.value.length
  return list.value[nextIndex] || null
}

/**
 * 计算下一首歌曲（不推进播放，仅返回引用，供无感过渡预取 URL 使用）。
 * - SINGLE 模式下返回 null（单曲循环不过渡）
 * - RANDOM 模式使用 shuffleOrder，必要时重建
 * - SEQUENCE 模式按列表顺序循环
 * - 列表为空返回 null
 */
const getNextSong = async (): Promise<SongList | null> => {
  return resolveNextSong({
    respectSingleMode: true,
    rebuildShuffleOnWrap: false
  })
}

/**
 * 当前歌曲启动后，预加载下一首到副槽（双槽音频架构的无缝切换）。
 * - 单曲模式（SINGLE）不预加载
 * - 随机模式（RANDOM）取随机下一首
 * - URL 获取失败或异常时静默忽略，切歌时按正常流程重新加载
 */
/**
 * 预加载下一首到副槽：
 * - 先查持久化缓存，命中直接设副槽
 * - 未命中则原源取 URL
 * - 原源失败则候选源顺序回退
 * - 取到 URL 后用隐藏 Audio 校验可用性
 * - 写入内存缓存供 playSong 复用
 */
const prefetchNextTrack = async (): Promise<void> => {
  if (playMode.value === PlayMode.SINGLE) return
  if (list.value.length === 0) return
  try {
    const nextSong = await resolveNextSong({
      respectSingleMode: true,
      rebuildShuffleOnWrap: false
    })
    if (!nextSong) return

    // 1. 检查持久化缓存
    const quality = _getQuality(nextSong)
    // Official podcast links expire; prefetch them fresh instead of durable cache.
    if (!isPodcastProgram(nextSong)) {
      const cachedUrl = await _getCachedUrl(nextSong, quality)
      if (cachedUrl && typeof cachedUrl === 'string' && !cachedUrl.includes('error')) {
        const playableCachedUrl = await ensureWebViewPlayableUrl(cachedUrl)
        if (await verifyPlayableUrl(playableCachedUrl)) {
          _setPrefetchSlot(nextSong, playableCachedUrl)
          return
        }
      }
    }

    const result = await tryUrlSequential(nextSong)
    if (result) {
      void _setCachedUrl(result.song, _getQuality(result.song), result.url)
      const playableUrl = await ensureWebViewPlayableUrl(result.url)
      _setPrefetchSlot(result.song, playableUrl)
    }
  } catch {
    // 预加载失败静默忽略，切歌时重新正常加载
  }
}

/** 设置副槽并写入内存缓存 */
function _setPrefetchSlot(song: SongList, url: string): void {
  // 副槽是 <audio> 双槽无感过渡用的；mpv 模式没有副槽，写了反而会让隐藏
  // audio 元素去真实加载一个直链，白白多一次网络请求甚至触发 error 事件。
  // mpv 模式只需把 URL 放进内存/持久缓存供 playSong 复用。
  if (!isNativePlaybackActive()) {
    controlAudio.setSecondaryUrl(url)
  }
  const key = `${song.source}:${song.songmid}`
  _prefetchedUrlCache.set(key, url)
  if (_prefetchedUrlCache.size > _PREFETCH_URL_CACHE_MAX) {
    const firstKey = _prefetchedUrlCache.keys().next().value
    if (firstKey !== undefined) _prefetchedUrlCache.delete(firstKey)
  }
  // Durable URL cache skips podcasts inside _setCachedUrl; music still benefits.
  const quality = _getQuality(song)
  void _setCachedUrl(song, quality, url)
}

const playPrevious = async () => {
  cancelPendingAutoNext()
  crossfadeManager.cancel()
  const lt = await getListenTogetherStore()
  if (lt.isInRoom) {
    /* 一起听:有控制权 → 发 ctl:prev 让 server 单点裁决推进队列;
     * member 无控制权 → 提示。和 playNext 对称。 */
    if (lt.canControl) {
      lt.previous()
    } else {
      MessagePlugin.warning('当前在一起听房间中,无播放控制权')
    }
    return
  }
  if (list.value.length === 0) return
  try {
    let prevSong: SongList | null = null
    if (playMode.value === PlayMode.RANDOM) {
      prevSong = popPlaybackHistorySong()
    }
    if (!prevSong) {
      const currentIndex = getCurrentSongIndex()
      const prevIndex = currentIndex <= 0 ? list.value.length - 1 : currentIndex - 1
      prevSong = list.value[prevIndex] || null
    }
    if (!prevSong) return
    navigatingPlaybackHistory = true
    try {
      await playSong(prevSong, { immediate: true })
    } finally {
      navigatingPlaybackHistory = false
    }
  } catch {
    MessagePlugin.error('播放上一首失败')
  }
}

const playNext = async () => {
  cancelPendingAutoNext()
  crossfadeManager.cancel()
  const lt = await getListenTogetherStore()
  if (lt.isInRoom) {
    if (lt.canControl) {
      lt.skip()
    } else {
      MessagePlugin.warning('当前在一起听房间中，无播放控制权')
    }
    return
  }
  if (list.value.length === 0) return
  try {
    const nextSong = await resolveNextSong({
      respectSingleMode: false,
      rebuildShuffleOnWrap: true
    })
    if (nextSong) {
      await playSong(nextSong, { immediate: true })
    }
  } catch {
    MessagePlugin.error('播放下一首失败')
  }
}

const playNextAutoNow = async () => {
  // 若无感过渡正在完成最后的推进，避免重复推进
  if (crossfadeManager.isFinalizingCurrentAdvance()) return
  const lt = await getListenTogetherStore()
  if (lt.isInRoom) {
    /* 一起听:歌曲自然结束(autoNext)走 onSongEnded —— 服务端按 (songmid, source, seq)
     * 幂等去重,避免多客户端同时报 ended 重复推进。用户主动 next 仍走 lt.skip()。 */
    if (lt.canControl) {
      lt.onSongEnded()
    }
    return
  }
  if (list.value.length === 0) return
  try {
    if (playMode.value === PlayMode.SINGLE && userInfo.value.lastPlaySongId) {
      const currentSong = list.value.find((song) => song.songmid === userInfo.value.lastPlaySongId)
      if (currentSong) {
        setCurrentTime(0)
        if (isNativePlaybackActive()) {
          await nativeSeek(0)
        } else if (Audio.value.audio) {
          Audio.value.audio.currentTime = 0
        }
        const startResult = start()
        if (startResult && typeof (startResult as any).then === 'function') {
          await startResult
        }
        return
      }
    }
    const nextSong = await resolveNextSong({
      respectSingleMode: true,
      rebuildShuffleOnWrap: true
    })
    if (nextSong) {
      await playSong(nextSong, { immediate: true })
    }
  } catch {
    MessagePlugin.error('播放下一首失败')
  }
}

const playNextAuto = () => {
  cancelPendingAutoNext()
  if (list.value.length === 0) return

  /* 一起听场景:不需要 1500ms 的 crossfade 缓冲(房间内不预加载下一首),
   * 缩短到 100ms 提高切歌响应速度 —— 否则歌曲结束后会有 1.5s 的"假装在播"沉默。 */
  const lt = cachedLtStore
  const delay = lt?.isInRoom ? 100 : AUTO_NEXT_DELAY_MS

  const token = pendingAutoNextToken
  pendingAutoNextTimer = setTimeout(() => {
    if (token !== pendingAutoNextToken) return
    pendingAutoNextTimer = null
    void playNextAutoNow()
  }, delay)
}

const setVolume = (v: number) => controlAudio.setVolume(v)
const seekTo = (time: number) => {
  cancelPendingAutoNext()
  /* 一起听:用同步缓存的 store 引用判断;若有控制权则发命令,等 SYNC 回来再 seek 本地。
   * 第一次进房的极短窗口内 cachedLtStore 可能尚未填充 —— 此时按非房间逻辑直接 seek
   * 是安全的(此刻一定不在房间)。 */
  if (cachedLtStore?.isInRoom) {
    if (cachedLtStore.canControl) {
      cachedLtStore.seek(time)
    }
    return
  }
  setCurrentTime(time)
  if (isNativePlaybackActive()) {
    void nativeSeek(time)
  } else if (Audio.value.audio) {
    Audio.value.audio.currentTime = time
  }
  // 对齐安卓：seek 后立即把新进度写盘，避免 seek 后立刻退出时恢复到旧位置
  persistPlaybackPosition(true)
}

let playbackInstalled = false
let savePositionTimer: number | null = null
let preheatedSongId: string | number | null | undefined
let unsubPlaybackPositionPlay: (() => void) | null = null
let unsubPlaybackPositionPause: (() => void) | null = null
// 媒体键双路投递去重状态（Rust 链路与 Media Session 链路的同指令合并）
let lastMediaKeyEvent: { name: string; at: number } = { name: '', at: 0 }
// 音频设备插拔(耳机拔/插、蓝牙连断)后抑制"系统自动恢复播放"的窗口时长。
// 见 onGlobalCtrl：窗口内系统来源的 play 忽略、pause 只当暂停、toggle 不得恢复播放。
const DEVICE_AUTO_RESUME_SUPPRESS_MS = 10000
// 真实系统唤醒(合盖开盖、锁屏解锁、休眠唤醒)后抑制"系统自动恢复播放"的窗口时长。
// macOS 唤醒后若 Now Playing 会话仍标记为 playing，会替 App 发 play 指令尝试恢复播放。
const SYSTEM_WAKE_SUPPRESS_MS = 8000
// 兜底窗口：有些耳机(插在 USB 声卡上的有线耳机等)摘戴时默认输出设备并不变化，
// 拿不到 devicechange。这类情况下 macOS 的自动暂停/自动恢复是一对紧邻的系统指令
// （实测间隔 1.3~2.6s），所以"刚被系统暂停过"之后的一小段时间内同样抑制恢复。
const AUTO_RESUME_PAIR_MS = 8000
// 最近一次"系统来源且真的暂停了播放"的时间戳（见 onGlobalCtrl 的 pause 分支）
let lastSystemPauseAt = 0
const onGlobalCtrl = (e: any) => {
  const name = e?.detail?.name
  const val = e?.detail?.val
  // 媒体键双路去重：同一次耳机/键盘媒体指令可能同时被两条链路各投递一次——
  // Rust MPRemoteCommandCenter 一条，WKWebView 的 Media Session（页面 action handler）一条，
  // 两者间隔几十 ms 内到齐。play/pause 若被触发两次会互相抵消，按键就像失灵。
  // 只有带 source=media 标记（Rust emit 与 Media Session 回调）的事件参与去重，
  // 键盘 Space 等页面内控制不受影响。
  if (e?.detail?.source === 'media') {
    const now = performance.now()
    if (name === lastMediaKeyEvent.name && now - lastMediaKeyEvent.at < 250) {
      mediaDiagLog('ctrl', `${name} deduped(media double-path)`)
      return
    }
    lastMediaKeyEvent = { name, at: now }
  }
  // 耳机/音频设备插拔窗口：macOS 在输出设备变化时会替 App 发一条系统媒体指令
  // （拔耳机发 pause、插回发 play/pause，部分耳机还会发 toggle）。前端照单全收就会
  // 出现"摘下暂停、戴上又自动播"。决策集中到 mediaControlPolicy，避免不同命令各自
  // 漏掉同一条抑制规则。
  const systemSourced = e?.detail?.source === 'media'
  const nowMs = Date.now()
  const decision = resolveMediaControl({
    name: name as 'play' | 'pause' | 'toggle',
    systemSourced,
    isPlaying: Boolean(Audio.value.isPlay),
    nowMs,
    lastDeviceChangeAtMs: lastAudioDeviceChangeAtMs(),
    lastSystemWakeAtMs: lastSystemWakeAtMs(),
    lastSystemPauseAtMs: lastSystemPauseAt,
    deviceSuppressMs: DEVICE_AUTO_RESUME_SUPPRESS_MS,
    wakeSuppressMs: SYSTEM_WAKE_SUPPRESS_MS,
    autoResumePairMs: AUTO_RESUME_PAIR_MS
  })
  switch (name) {
    case 'play':
    case 'pause':
    case 'toggle':
      if (decision.action === 'ignore') {
        mediaDiagLog('ctrl', `${name} ignored(${decision.reason || 'system control'})`)
        break
      }
      if (decision.action === 'pause') {
        if (Audio.value.isPlay) {
          if (systemSourced) lastSystemPauseAt = nowMs
          void handlePause()
        } else {
          mediaDiagLog('ctrl', `${name} ignored: already paused`)
        }
        break
      }
      void togglePlayPause()
      break
    case 'playPrev':
      void playPrevious()
      break
    case 'playNext':
      void playNext()
      mediaDiagLog('ctrl', 'playNext dispatched')
      break
    case 'autoNext':
      void playNextAuto()
      break
    case 'volumeDelta':
      {
        const next = Math.max(0, Math.min(100, (Audio.value.volume || 0) + (Number(val) || 0)))
        setVolume(next)
      }
      break
    case 'seekDelta':
      {
        const a = Audio.value.audio
        const cur = Audio.value.currentTime || a?.currentTime || 0
        const dur = Audio.value.duration || a?.duration || 0
        const target = Math.max(0, Math.min(dur, cur + (Number(val) || 0)))
        seekTo(target)
      }
      break
    case 'seekAbsolute':
      {
        const dur = Audio.value.duration || Audio.value.audio?.duration || 0
        const target = Math.max(0, Math.min(dur || Number(val) || 0, Number(val) || 0))
        seekTo(target)
      }
      break
    case 'setPlayMode':
      {
        const v = String(val || '')
        if (v === 'sequence') {
          playMode.value = PlayMode.SEQUENCE
          userInfo.value.playMode = playMode.value
        } else if (v === 'random') {
          playMode.value = PlayMode.RANDOM
          userInfo.value.playMode = playMode.value
        } else if (v === 'toggleSingle') {
          playMode.value = playMode.value === PlayMode.SINGLE ? PlayMode.SEQUENCE : PlayMode.SINGLE
          userInfo.value.playMode = playMode.value
        }
      }
      break
  }
}

// 模块顶层注册，确保在 Provider.vue 挂载前就能响应状态栏/托盘控制事件
window.addEventListener('global-music-control', onGlobalCtrl)

const initPlayback = async () => {
  if (playbackInstalled) return
  // 关键顺序修复：必须先从小 localStorage 读回歌单和上次播放状态。
  // Provider 是父组件（App.vue: `<Provider><router-view/></Provider>`），
  // Vue 中子组件 mounted 早于父组件，所以 welcome 路由的 initPlayback 会先跑，
  // 那时 userInfo.value 还是 {}、list.value 还是 []，恢复分支条件不成立，
  // 整段"按上次状态恢复"会被静默跳过 —— 这是重启后不恢复歌曲/进度的真正原因。
  if (!localUserStore.initialization) {
    try {
      localUserStore.init()
    } catch (error) {
      console.warn('[playback] 恢复本地播放状态失败:', error)
    }
  }
  playbackInstalled = true
  void ensureNativePlayback()

  if (playMode.value === PlayMode.RANDOM) {
    ensureShuffleOrder(true)
  }

  initPlaylistEventListeners(localUserStore, playSong)

  // 注册插件限流监听（绑定到生命周期，避免重复注册）
  _unsubscribeThrottle = window.api.pluginNotice.onPluginThrottle(
    ({ pluginId, reason, duration }) => {
      _throttledPlugins.add(pluginId)
      MessagePlugin.warning(
        `插件请求受限：${reason}${duration ? `，${Math.ceil(duration / 1000)}秒后自动恢复` : '，已暂停换源'}`
      )
      const old = _throttleTimers.get(pluginId)
      if (old !== undefined) clearTimeout(old)
      if (duration && duration > 0) {
        _throttleTimers.set(
          pluginId,
          setTimeout(() => {
            _throttledPlugins.delete(pluginId)
            _throttleTimers.delete(pluginId)
          }, duration)
        )
      } else {
        _throttleTimers.delete(pluginId)
      }
    }
  )

  // 注册插件禁用监听：插件因崩溃次数过多被禁用，本轮播放不再继续尝试该插件
  _unsubscribeDisabled = window.api.pluginNotice.onPluginDisabled(({ pluginId }) => {
    _disabledPlugins.add(pluginId)
    // 清理限流定时器（已禁用的插件不需要再恢复）
    const t = _throttleTimers.get(pluginId)
    if (t !== undefined) {
      clearTimeout(t)
      _throttleTimers.delete(pluginId)
    }
  })

  // 初始化无感过渡管理器：注入 getNextSong 回调，订阅 slotSwap 重置自动下一首计数
  crossfadeManager.init(getNextSong)
  controlAudio.subscribe('error', () => {
    if (!isNativePlaybackActive()) return
    if (typeof currentPlaybackErrorHandler === 'function') {
      void currentPlaybackErrorHandler(new Event('error'))
    } else if (currentPlayRequestId > 0) {
      // MPV 可以在 play() 完成前发出异步错误；暂存到当前请求，待其恢复处理器注册后补处理。
      pendingPlaybackErrorRequestId = currentPlayRequestId
    }
  })
  controlAudio.subscribe('play', () => {
    if (!isNativePlaybackActive()) return
    isLoadingSong.value = false
    autoNextCount.value = 0
  })
  controlAudio.subscribe('slotSwap', () => {
    autoNextCount.value = 0
    // 关键：翻转槽位后，playSong 挂在旧 primary 上的 DOM error/playing 监听器仍然存在。
    // 翻转后 completeCrossfade 会对旧 primary 执行 removeAttribute('src') + load()，
    // 这会异步触发 'error' 事件，带着旧歌闭包跑 auto-switch，结果把上一首 URL 又写回了新 primary。
    // 所以这里同步清理这些过期的监听器。翻转后旧 primary === 新 secondary。
    const oldPrimary = controlAudio.getSecondaryEl()
    if (oldPrimary) {
      if (currentPlaybackErrorHandler) {
        try {
          oldPrimary.removeEventListener('error', currentPlaybackErrorHandler)
        } catch {}
        currentPlaybackErrorHandler = null
      }
      if (currentPlaybackPlayingHandler) {
        try {
          oldPrimary.removeEventListener('playing', currentPlaybackPlayingHandler)
        } catch {}
        currentPlaybackPlayingHandler = null
      }
    }
  })

  if (userInfo.value.lastPlaySongId && list.value.length > 0) {
    const lastPlaySongId = String(userInfo.value.lastPlaySongId)
    const lastPlayedSong = list.value.find(
      (song) =>
        _getSongIdentity(song) === lastPlaySongId &&
        (userInfo.value.lastPlaySongSource ? song.source === userInfo.value.lastPlaySongSource : true)
    )
    if (lastPlayedSong) {
      const restoreTime = Math.max(0, Number(userInfo.value.currentTime || 0))
      const shouldAutoStart = Boolean(usePlaySetting().autoPlayOnLaunch)

      // 收藏锚点与 UI 元数据立即就位
      globalPlayStatus.setFavoriteAnchor((lastPlayedSong as any)._originalIdentity || lastPlayedSong)
      applyCurrentSongInfo(lastPlayedSong)
      Audio.value.isPlay = false
      mediaSessionController.updatePlaybackState('paused')
      mediaSessionController.updateMetadata(
        {
          title: lastPlayedSong.name,
          artist: lastPlayedSong.singer,
          album: lastPlayedSong.albumName || '未知专辑',
          artworkUrl: lastPlayedSong.img || defaultCoverImg
        },
        lastPlayedSong
      )

      if (restoreTime > 0) {
        pendingRestorePosition = restoreTime
        pendingRestoreSongId = lastPlaySongId
        Audio.value.currentTime = restoreTime
      } else {
        pendingRestorePosition = 0
        pendingRestoreSongId = null
        Audio.value.currentTime = 0
      }

      if (shouldAutoStart) {
        // 先确保插件体系完成冷启动初始化（最多等待 2.5s 兜底），避免首播撞上 worker 未就绪
        await Promise.race([
          window.electron?.ipcRenderer?.invoke?.('service-plugin-initialize-system').catch(() => {}),
          new Promise((resolve) => setTimeout(resolve, 2500))
        ])

        const startupPlayOpts = {
          immediate: true,
          shouldAutoStart: () => true,
          // 冷启动跨重启跳过磁盘 URL 缓存，直接取新鲜可用直链并等真实 file-loaded 确认
          bypassUrlCache: true,
          resumeTimeOverride: restoreTime > 0 ? restoreTime : undefined,
          // 打开 APP 自动起播时从 0 柔和淡入到目标音量，避免突兀响起
          fadeIn: true,
          fadeInDurationMs: 1350
        }
        try {
          await playSong(toRaw(lastPlayedSong), startupPlayOpts)
        } catch (firstError) {
          console.warn('[playback] 启动恢复自动播放失败，1.5s 后重试:', firstError)
          await new Promise((resolve) => setTimeout(resolve, 1500))
          try {
            await playSong(toRaw(lastPlayedSong), startupPlayOpts)
          } catch (retryError) {
            console.error('[playback] 启动恢复自动播放重试仍失败:', retryError)
            Audio.value.isPlay = false
            mediaSessionController.updatePlaybackState('paused')
          }
        }
      } else {
        launchFirstManualPlayPending = true
      }
    }
  }
  startPlaybackPositionTracking()
}

const clearPlaybackPositionTimer = () => {
  if (savePositionTimer !== null) {
    window.clearTimeout(savePositionTimer)
    savePositionTimer = null
  }
}

const getPlaybackPositionDelay = () => {
  if (!Audio.value.isPlay) return 8000
  const audio = Audio.value.audio
  // native 模式下 DOM 元素没有 duration，要用 store 里 mpv 上报的时长，
  // 否则快进到结尾时不会缩短落盘间隔，进度会丢最后一段。
  const duration = Audio.value.duration > 0
    ? Audio.value.duration
    : audio && audio.duration > 0
      ? audio.duration
      : 0
  const played = isNativePlaybackActive() ? Audio.value.currentTime : audio?.currentTime || Audio.value.currentTime
  const remain = duration > 0 ? duration - played : Number.POSITIVE_INFINITY
  if (remain > 0 && remain < 20) return 1000
  if (!isAppWindowVisible()) return 30000
  return 8000
}

const persistPlaybackPosition = (force = false) => {
  // 对齐安卓：只有存在已恢复的播放目标时才写进度，避免启动前把进度刷成 0
  if (!userInfo.value.lastPlaySongId) return
  if (!force && !Audio.value.isPlay) return
  // native(mpv) 模式下双槽 <audio> 只是空壳，currentTime 恒为 0。以前优先取它，
  // 于是每个 tick 都把 userInfo.currentTime 刷成 0，重启必然从那首歌开头播。
  // native 时只认 store 里由 mpv 时钟维护的 Audio.currentTime。
  const audio = Audio.value.audio
  const storeTime = Audio.value.currentTime
  const domTime = audio && typeof audio.currentTime === 'number' ? audio.currentTime : Number.NaN
  const current = isNativePlaybackActive()
    ? storeTime
    : Number.isFinite(domTime)
      ? domTime
      : storeTime
  if (typeof current !== 'number' || !Number.isFinite(current)) return
  userInfo.value.currentTime = current
}

const tickPlaybackPosition = () => {
  savePositionTimer = null
  if (!playbackInstalled) return
  // 反向自愈：前端 isPlay=false 但 mpv 实际在播（启动恢复期 sidecar 未预热时
  // nativePlay 的 IPC 偶发失败，mpv 照播、isPlay 留在 false，系统状态就永远停在
  // paused，耳机按键直接变死键）。每个 8s tick 查一次真实引擎状态，
  // 连续两个 tick（约 16s）确认在播才收敛，避免与进行中的切歌竞争。
  if (!Audio.value.isPlay) {
    void (async () => {
      if (!Audio.value.url) return
      // 注意：不能用 isNativePlaybackActive() 当判据——它依赖 nativePlayback
      // 自己的 currentUrl，而 load 的 IPC 失败时 currentUrl 恰好被清空，
      // 引擎状态以 mpv_get_state 为准。
      try {
        const state = (await invoke('mpv_get_state')) as {
          backend_ready?: boolean
          url?: string | null
          paused?: boolean
          current_time?: number
        }
        const enginePlaying =
          !!state &&
          state.backend_ready === true &&
          state.paused === false &&
          !!state.url &&
          Number(state.current_time || 0) > 0.5
        if (!enginePlaying) {
          enginePlayingTicks = 0
          return
        }
        enginePlayingTicks += 1
        if (enginePlayingTicks < 2) return
        enginePlayingTicks = 0
        mediaDiagLog('self-heal', 'engine playing while isPlay=false, syncing to playing')
        // 引擎已经在播，不需要再发 play；直接把前端状态收敛过去
        // （currentUrl 可能为空，nativePlay 会在入口 guard 里空转）。
        try {
          Audio.value.currentTime = Number(state.current_time || 0)
        } catch {}
        Audio.value.isPlay = true
        try {
          // publish 是 store 运行时附带的方法，类型未声明，安全调用
          const pub = (Audio.value as any).publish
          if (typeof pub === 'function') pub.call(Audio.value, 'play')
        } catch {}
        mediaSessionController.updatePlaybackState('playing')
      } catch {
        // 查询失败不计数，等下个 tick
      }
    })()
  }
  if (Audio.value.isPlay) {
    persistPlaybackPosition()
    const audio = Audio.value.audio
    if (audio && audio.duration > 0) {
      const remain = audio.duration - audio.currentTime
      if (remain > 0 && remain < 12 && userInfo.value.lastPlaySongId !== preheatedSongId) {
        preheatedSongId = userInfo.value.lastPlaySongId
        if (!isNativePlaybackActive()) {
          void prefetchNextTrack()
        }
      }
    }
  }
  schedulePlaybackPositionTick()
}

const schedulePlaybackPositionTick = () => {
  if (!playbackInstalled || savePositionTimer !== null) return
  savePositionTimer = window.setTimeout(tickPlaybackPosition, getPlaybackPositionDelay())
}

// 反向自愈的连续确认计数（见 tickPlaybackPosition）
let enginePlayingTicks = 0

const restartPlaybackPositionTracking = () => {
  clearPlaybackPositionTimer()
  schedulePlaybackPositionTick()
}

const startPlaybackPositionTracking = () => {
  if (unsubPlaybackPositionPlay || unsubPlaybackPositionPause) return
  unsubPlaybackPositionPlay = controlAudio.subscribe('play', restartPlaybackPositionTracking)
  unsubPlaybackPositionPause = controlAudio.subscribe('pause', restartPlaybackPositionTracking)
  window.addEventListener('shuxia-window-state-change', restartPlaybackPositionTracking)
  window.addEventListener('shuxia-wake', restartPlaybackPositionTracking)
  // 关到托盘 / 隐藏窗口不触发 pagehide，进度只能靠 tick。这里监听 App.vue 的
  // 关窗请求，先强制落盘（对齐安卓退出时 persistPlaybackState(force=true)）。
  window.addEventListener('shuxia-persist-playback-state', persistPlaybackStateForClose)
  restartPlaybackPositionTracking()
}

const persistPlaybackStateForClose = () => {
  persistPlaybackPosition(true)
  try {
    localStorage.setItem('userInfo', JSON.stringify(userInfo.value))
    localStorage.setItem('songList', JSON.stringify(list.value))
  } catch {}
}

/**
 * macOS 申请/授予麦克风权限会重开音频会话，可能打断正在播放的 mpv。
 * 权限流程结束后如果"本来应该在播放"却没在播，就按最后一次 URL + 进度恢复，
 * 解决"启动响一下 → 被掐掉 → 要手动点播放才能继续"。
 */
const resumePlaybackAfterAudioSessionChange = async () => {
  if (!playbackInstalled) return
  if (Audio.value.isPlay) return
  if (!userInfo.value.wasPlaying && !usePlaySetting().autoPlayOnLaunch) return
  const url = typeof userInfo.value.cachedAudioUrl === 'string' ? userInfo.value.cachedAudioUrl : ''
  const position = Number(userInfo.value.currentTime || 0)
  try {
    if (url && !url.includes('error')) {
      const loaded = await nativeLoad(url, {
        autoplay: true,
        startTime: position > 0 ? position : 0,
        volume: Audio.value.volume,
        headers: (songInfo.value as any)?.__nativeMedia?.headers,
        referrer: (songInfo.value as any)?.__nativeMedia?.referrer || (songInfo.value as any)?.__nativeMedia?.referer,
        userAgent: (songInfo.value as any)?.__nativeMedia?.userAgent || (songInfo.value as any)?.__nativeMedia?.user_agent
      })
      if (loaded) {
        Audio.value.isPlay = true
        mediaSessionController.updatePlaybackState('playing')
        return
      }
    }
    const startResult = start()
    if (startResult && typeof (startResult as any).then === 'function') await startResult
    Audio.value.isPlay = true
    mediaSessionController.updatePlaybackState('playing')
  } catch {}
}

const stopPlaybackPositionTracking = () => {
  clearPlaybackPositionTimer()
  unsubPlaybackPositionPlay?.()
  unsubPlaybackPositionPlay = null
  unsubPlaybackPositionPause?.()
  unsubPlaybackPositionPause = null
  window.removeEventListener('shuxia-window-state-change', restartPlaybackPositionTracking)
  window.removeEventListener('shuxia-wake', restartPlaybackPositionTracking)
  window.removeEventListener('shuxia-persist-playback-state', persistPlaybackStateForClose)
}

const uninstallPlayback = () => {
  if (!playbackInstalled) return
  playbackInstalled = false

  userInfo.value.wasPlaying = false
  cancelPendingAutoNext()
  disarmStallWatchdog()
  destroyPlaylistEventListeners()
  crossfadeManager.destroy()
  window.removeEventListener('global-music-control', onGlobalCtrl)
  stopPlaybackPositionTracking()
  _unsubscribeThrottle?.()
  _unsubscribeThrottle = null
  _unsubscribeDisabled?.()
  _unsubscribeDisabled = null
  _throttleTimers.forEach(clearTimeout)
  _throttleTimers.clear()
  _throttledPlugins.clear()
  _disabledPlugins.clear()
}

export {
  songInfo,
  playMode,
  isLoadingSong,
  initPlayback,
  uninstallPlayback,
  playSong,
  playNext,
  playNextAuto,
  playPrevious,
  updatePlayMode,
  togglePlayPause,
  handlePlay,
  handlePause,
  setVolume,
  seekTo,
  onGlobalCtrl,
  getNextSong
}
