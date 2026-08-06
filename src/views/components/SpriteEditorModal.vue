<script setup lang="ts">
// SpriteEditorModal：精灵图预览模态框
// 功能：
//   1. 全屏放大预览精灵图（preview 模式）
//   2. 自由画布编辑（edit 模式）：复用 FreeCanvasEditor 组件
//      避免重复实现魔棒/快速选择/对象选择/橡皮擦/画笔/自由选取/marching ants 等算法
//   3. 编辑完成后可保存修改（emit update 事件）或取消
import { ref, watch, nextTick, onMounted, onUnmounted } from 'vue'
import FreeCanvasEditor from '../page/free-canvas/components/FreeCanvasEditor.vue'

const props = defineProps<{
  /** 预览图 URL（空字符串时关闭模态框） */
  url: string
  /** opencv.js 是否就绪（保留兼容，FreeCanvasEditor 内部用纯 JS 实现，无需 cv） */
  cvReady?: boolean
  /** opencv.js 是否加载中 */
  cvLoading?: boolean
  /** opencv.js 加载错误信息 */
  cvError?: string
}>()

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'update', newUrl: string): void
  (e: 'retry-load'): void
}>()

// ============ 模式 ============
type Mode = 'preview' | 'edit'
const mode = ref<Mode>('preview')

// ============ FreeCanvasEditor 引用 ============
const editorRef = ref<InstanceType<typeof FreeCanvasEditor> | null>(null)

// ============ 监听 URL 变化，重置状态 ============
watch(() => props.url, async (newUrl) => {
  if (newUrl) {
    mode.value = 'preview'
    await nextTick()
    // 进入编辑模式时再加载图片，避免预览模式重复加载
  }
})

// ============ 切换模式 ============
async function enterEditMode() {
  mode.value = 'edit'
  // 等待 FreeCanvasEditor 渲染完成
  await nextTick()
  // 调用 FreeCanvasEditor 的 loadImage 方法加载图片
  if (editorRef.value && props.url) {
    await editorRef.value.loadImage(props.url)
  }
}

function exitEditMode() {
  mode.value = 'preview'
  // 退出不保存，重新进入时 FreeCanvasEditor 会重新加载
}

// ============ 保存 ============
// 调用 FreeCanvasEditor 的 getDataUrl 获取编辑结果
function saveEdit() {
  if (!editorRef.value) return
  const newUrl = editorRef.value.getDataUrl()
  if (newUrl) {
    emit('update', newUrl)
  }
  mode.value = 'preview'
}

// ============ FreeCanvasEditor 事件回调 ============
// 编辑结果更新（用于实时保存场景，这里仅转发 update 事件）
function onEditorUpdate(_dataUrl: string) {
  // 不立即 emit，等用户点击"保存修改"再统一保存
  // 这里保留 hook 以便未来扩展（如自动保存）
}

// 转发 toast/status/loading（模态框场景下可忽略，避免污染父组件状态）
function onEditorToast(_text: string, _type?: 'info' | 'success' | 'warning' | 'error') {
  // 静默处理或可改为 console.log
}
function onEditorStatus(_msg: string) { /* 静默 */ }
function onEditorLoading(_open: boolean, _text?: string) { /* 静默 */ }

// ============ 键盘事件：Esc 关闭 ============
function onKeydown(e: KeyboardEvent) {
  // 仅在预览模式响应 Esc 关闭（编辑模式由 FreeCanvasEditor 处理 Del/Ctrl+Z）
  if (e.key === 'Escape' && mode.value === 'preview') {
    emit('close')
  }
}

onMounted(() => {
  window.addEventListener('keydown', onKeydown)
})

onUnmounted(() => {
  window.removeEventListener('keydown', onKeydown)
})
</script>

<template>
  <Teleport to="body">
    <div
      v-if="url"
      class="fixed inset-0 z-[1000] bg-black/85 flex flex-col"
    >
      <!-- 顶部工具栏 -->
      <div class="flex items-center justify-between px-5 py-3 bg-black/50 border-b border-white/10">
        <div class="flex items-center gap-3">
          <!-- 自由画布编辑入口已隐藏（按需恢复：删除下面两行 v-if="false" 即可）；保留放大预览 -->
          <button
            v-if="false"
            class="btn-primary btn-sm"
            @click="enterEditMode"
          >自由画布编辑</button>
          <button
            v-if="false"
            class="btn-secondary btn-sm"
            @click="exitEditMode"
          >退出编辑</button>
          <span class="text-white/70 text-sm">{{ mode === 'preview' ? '预览模式' : '编辑模式' }}</span>
        </div>
        <button class="text-white text-2xl hover:text-af-accent" @click="$emit('close')">✕</button>
      </div>

      <!-- 主区域 -->
      <div class="flex-1 flex flex-col items-center justify-center p-5 overflow-hidden">
        <!-- 预览模式：直接显示原图 -->
        <img
          v-if="mode === 'preview'"
          :src="url"
          class="max-w-[95vw] max-h-[90vh] object-contain image-pixelated"
        />

        <!-- 编辑模式：复用 FreeCanvasEditor 组件 -->
        <div v-else class="flex flex-col gap-3 w-full h-full">
          <FreeCanvasEditor
            ref="editorRef"
            @toast="onEditorToast"
            @status="onEditorStatus"
            @loading="onEditorLoading"
            @update="onEditorUpdate"
          />

          <!-- 底部操作栏 -->
          <div class="flex items-center justify-between gap-3 px-1">
            <div class="flex items-center gap-2 text-white/60 text-xs">
              <span>滚轮缩放 · 右键拖动平移 · Shift增加选区 · Alt+点击减少选区 · Del删除选区 · Ctrl+Z撤销</span>
            </div>
            <div class="flex items-center gap-2">
              <button class="btn-secondary btn-sm" @click="exitEditMode">取消</button>
              <button class="btn-primary btn-sm" @click="saveEdit">保存修改</button>
            </div>
          </div>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.image-pixelated {
  image-rendering: pixelated;
  image-rendering: crisp-edges;
}
</style>
