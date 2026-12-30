<template>
  <img :src="src" />
</template>

<script setup>
import { ref, watch } from 'vue'

const props = defineProps({ path: String })
const src = ref()

watch(() => props.path, async (path, _, onCleanup) => {
  src.value = undefined
  const token = localStorage.getItem('token')
  if (!token || typeof path !== 'string') return

  const [root, ...parts] = path.replace(/\\/g, '/').split('/')
  if (root !== 'uploads' || !parts.length || parts.some(part => !part || part.startsWith('.'))) return

  const controller = new AbortController()
  let url
  onCleanup(() => {
    controller.abort()
    if (url) URL.revokeObjectURL(url)
  })
  try {
    const response = await fetch(`/api/uploads/${parts.map(encodeURIComponent).join('/')}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: controller.signal,
      redirect: 'error'
    })
    if (!response.ok) return
    const image = await response.blob()
    if (controller.signal.aborted) return
    url = URL.createObjectURL(image)
    src.value = url
  } catch (error) {
    if (!controller.signal.aborted) console.warn('加载巡检图片失败', error)
  }
}, { immediate: true })
</script>
