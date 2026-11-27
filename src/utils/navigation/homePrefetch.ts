/**
 * 主页板块空闲预热：应用启动/进入主页稳定后，把「发现」「播客」的首屏首批数据
 * 在后台写入 sessionCache。各页面视图已有 SWR（命中缓存立即渲染、后台刷新），
 * 预热后第一次点板块就有内容。
 *
 * 内存口径：只缓存元数据（歌单/分类/封面 URL 列表），不保留任何 DOM；
 * 单次预热 3~4 个小请求，失败静默（视图首次进入时仍走原网络路径，行为不变）。
 */
import { storeToRefs } from 'pinia'
import { LocalUserDetailStore } from '@renderer/store/LocalUserDetail'
import { SESSION_TTL_MS, getSessionCache, setSessionCache } from '@renderer/utils/cache/sessionCache'
import { isAppWindowVisible } from '@renderer/utils/appWindowState'
import { onWelcomeOverlayDone } from '@renderer/utils/navigation/welcomeTransition'
import { podcastApi } from '@renderer/api/podcast'

const PREFETCH_DELAY_MS = 500
let scheduled = false

// —— 与 find.vue 保持同步 ——
const DISCOVER_LIMIT = 30
const mapDiscoverItem = (item: any) => ({
  id: item.id,
  title: item.name,
  description: item.desc || '精选歌单',
  cover: item.img || '/default-cover.png',
  playCount: item.play_count,
  author: item.author,
  total: item.total,
  time: item.time,
  source: item.source
})

// —— 与 podcast.vue 保持同步（列数锁死 5、每页 3 行）——
const PODCAST_PAGE_SIZE = 5 * 3
const plainCategory = (category?: { id: number; rawId?: string; name: string; subCategories?: { id: string; name: string }[] } | null) => {
  if (!category) return null
  return {
    id: category.id,
    rawId: category.rawId || '',
    name: category.name,
    subCategories: (category.subCategories || []).map((item) => ({
      id: item.id,
      name: item.name
    }))
  }
}

async function prefetchDiscover(): Promise<void> {
  try {
    const { userSource } = storeToRefs(LocalUserDetailStore())
    const source = userSource.value.source || 'wy'
    const api = (window as any).api?.music?.requestSdk

    const tagsKey = `discover:tags:${source}`
    if (!getSessionCache(tagsKey)) {
      const res = await api?.('getPlaylistTags', { source })
      if (source !== (userSource.value.source || 'wy')) return
      setSessionCache(
        tagsKey,
        { tags: res?.tags || [], hotTag: res?.hotTag || [] },
        SESSION_TTL_MS,
        true
      )
    }

    const listKey = `discover:playlists:${source}::hot`
    if (!getSessionCache(listKey)) {
      const res = await api?.('getCategoryPlaylists', {
        source,
        sortId: 'hot',
        tagId: '',
        page: 1,
        limit: DISCOVER_LIMIT
      })
      if (source !== (userSource.value.source || 'wy')) return
      const rawList = Array.isArray(res?.list) ? res.list : []
      const list = rawList.map(mapDiscoverItem)
      const total = Number(res?.total || 0)
      setSessionCache(
        listKey,
        {
          list,
          page: 2,
          total,
          noMore: list.length >= total || list.length === 0,
          // 新鲜度标记：发现页据此判定「不用再发请求」，预热内容就不会被后台刷新换掉（不闪）。
          fetchedAt: Date.now()
        },
        SESSION_TTL_MS,
        true
      )
    }
  } catch (e) {
    console.warn('发现页预热失败（忽略，进入页面仍走正常加载）:', e)
  }
}

async function prefetchPodcast(): Promise<void> {
  try {
    const categories = (await podcastApi.getCategories(true)) || []
    const first = Array.isArray(categories) ? categories[0] : null
    if (!first) return
    // 分类树也写进缓存：播客页按 SWR 先渲染缓存树再后台刷新，
    // 预热后第一次点播客就能直接出分类和首屏节目，不用等分类树网络往返。
    setSessionCache('podcast:categories', categories, SESSION_TTL_MS, true)
    const pageKey = `podcast:page:${first.rawId || first.name}::1:${PODCAST_PAGE_SIZE}`
    if (getSessionCache(pageKey)) return
    const res = await podcastApi.getCategoryPage({
      category: plainCategory(first),
      secondName: undefined,
      page: 1,
      pageSize: PODCAST_PAGE_SIZE
    })
    if (res) {
      // fetchedAt：播客页据此判定缓存是否新鲜，避免进页面又被后台刷新换一次内容。
      setSessionCache(pageKey, { ...res, fetchedAt: Date.now() }, SESSION_TTL_MS, true)
    }
  } catch (e) {
    console.warn('播客页预热失败（忽略，进入页面仍走正常加载）:', e)
  }
}

/** 进入主页后调用：等待启动遮罩彻底淡出再预热，避免抢占融化帧。 */
export function scheduleHomePrefetch(): void {
  if (scheduled) return
  scheduled = true
  onWelcomeOverlayDone(() => {
    window.setTimeout(() => {
      if (!isAppWindowVisible()) return
      void prefetchDiscover()
      void prefetchPodcast()
    }, PREFETCH_DELAY_MS)
  })
}
