<template>
  <div class="welcome-placeholder" aria-hidden="true"></div>
</template>

<script setup lang="ts">
import { onMounted, onUnmounted } from 'vue'
import { useRouter } from 'vue-router'
import { markWelcomeOverlayDone } from '@renderer/utils/navigation/welcomeTransition'

const router = useRouter()
let fallbackTimer: number | null = null

// 真正视觉启动遮罩已提升至 App.vue 顶层 StartupSplashOverlay；
// 本路由仅作为冷启动瞬间的纯黑占位，若意外未由遮罩切走则短延迟后兜底进主页。
onMounted(() => {
  fallbackTimer = window.setTimeout(() => {
    fallbackTimer = null
    if (router.currentRoute.value.path === '/' || router.currentRoute.value.name === 'welcome') {
      markWelcomeOverlayDone()
      void router.replace('/home/find').catch(() => {})
    }
  }, 1600)
})

onUnmounted(() => {
  if (fallbackTimer !== null) {
    window.clearTimeout(fallbackTimer)
    fallbackTimer = null
  }
})
</script>

<style scoped>
.welcome-placeholder {
  width: 100vw;
  height: 100vh;
  background: #000000;
}
</style>
