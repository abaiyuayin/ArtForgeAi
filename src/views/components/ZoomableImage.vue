<script setup lang="ts">
// ZoomableImage：精灵图预览缩放/拖动组件
// 滚轮放大缩小，左键按住拖动平移，双击复位；父级 preview-box 负责裁剪溢出
import { ref } from 'vue'

defineProps<{ src: string; maxH?: string }>()

const scale = ref(1)
const offsetX = ref(0)
const offsetY = ref(0)
const dragging = ref(false)
let lastX = 0
let lastY = 0

// 滚轮缩放：向上放大、向下缩小，限制在 0.25 ~ 8 倍
function onWheel(e: WheelEvent) {
  e.preventDefault()
  const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12
  scale.value = Math.min(8, Math.max(0.25, scale.value * factor))
}

// 左键按下开始拖动（仅左键，右键不处理）
function onDown(e: MouseEvent) {
  if (e.button !== 0) return
  dragging.value = true
  lastX = e.clientX
  lastY = e.clientY
  e.preventDefault()
}

// 拖动时累加位移
function onMove(e: MouseEvent) {
  if (!dragging.value) return
  offsetX.value += e.clientX - lastX
  offsetY.value += e.clientY - lastY
  lastX = e.clientX
  lastY = e.clientY
}

function stop() {
  dragging.value = false
}

// 双击复位缩放与位移
function reset() {
  scale.value = 1
  offsetX.value = 0
  offsetY.value = 0
}
</script>

<template>
  <div
    class="relative w-full overflow-hidden cursor-grab select-none"
    :class="{ 'cursor-grabbing': dragging }"
    @wheel="onWheel"
    @mousedown="onDown"
    @mousemove="onMove"
    @mouseup="stop"
    @mouseleave="stop"
    @dblclick="reset"
  >
    <img
      :src="src"
      alt="预览"
      draggable="false"
      class="max-w-full object-contain mx-auto block pointer-events-none"
      :class="maxH || 'max-h-[60vh]'"
      :style="{
        transform: `translate(${offsetX}px, ${offsetY}px) scale(${scale})`,
        transformOrigin: 'center center',
        transition: dragging ? 'none' : 'transform .05s'
      }"
    />
  </div>
</template>
