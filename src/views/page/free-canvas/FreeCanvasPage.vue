<script setup lang="ts">
// FreeCanvasPage：自由画布独立功能页面
// 用户需求：在图片处理与视频转音频之间新增独立功能页面
// 交互流程：上传图片 → 直接在页面上看到画布 + 工具栏 → 编辑 → 下载/覆盖原图/保存资源库
// 不使用模态框，画布和工具栏直接内嵌在页面上
import { ref, computed, inject } from 'vue'
import { downloadUrl } from '../../../utils/export'
import { fileToDataUrl, useLibrarySaver } from '../../../composables/useLibrary'
import UploadZone from '../../components/UploadZone.vue'
import HelpBtn from '../../components/HelpBtn.vue'
import FreeCanvasEditor from './components/FreeCanvasEditor.vue'  // 自由画布内嵌编辑器

// 翻译函数：从父组件注入，无则返回 key 本身
const t = inject<(key: string) => string>('t', (key) => key)
// 事件：状态栏消息、toast 提示、loading 遮罩、资源选择器
const emit = defineEmits<{
  (e: 'status', msg: string): void
  (e: 'toast', text: string, type?: 'info' | 'success' | 'warning' | 'error'): void
  (e: 'loading', open: boolean, text?: string): void
  (e: 'pick-asset', type: string, callback: (asset: any) => void, keepOpen?: boolean): void
}>()

function setStatus(msg: string) { emit('status', msg) }
function openAssetPicker(type: string, callback: (asset: any) => void, keepOpen = false) {
  emit('pick-asset', type, callback, keepOpen)
}

// 资源库保存函数
const { saveToLibrary } = useLibrarySaver()

// ============ 状态 ============
// 原始图片 URL（用户上传的）
const originalUrl = ref('')
// 当前编辑结果 URL（由 FreeCanvasEditor 通过 update 事件回传）
const currentUrl = ref('')
// FreeCanvasEditor 组件实例引用
const editorRef = ref<InstanceType<typeof FreeCanvasEditor> | null>(null)
// 覆盖原图确认弹框
const overwriteConfirmOpen = ref(false)

// ============ 计算属性 ============
// 是否已上传图片
const hasImage = computed(() => !!originalUrl.value)
// 是否有编辑（currentUrl 与 originalUrl 不同）
const hasEdits = computed(() => {
  if (!originalUrl.value) return false
  return currentUrl.value !== '' && currentUrl.value !== originalUrl.value
})

// ============ 方法 ============
// 上传图片（仅接受图片类型）
async function loadImage(files: FileList) {
  const file = files[0]
  if (!file) return
  if (!file.type.startsWith('image/')) {
    emit('toast', '请选择图片文件', 'warning')
    return
  }
  emit('loading', true, '正在加载图片...')
  try {
    const dataUrl = await fileToDataUrl(file)
    originalUrl.value = dataUrl
    currentUrl.value = dataUrl
    setStatus(`已加载图片：${file.name}`)
    // 等待下一帧让组件挂载，再调用 loadImage
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
    editorRef.value?.loadImage(dataUrl)
  } catch (e) {
    emit('toast', '图片加载失败：' + (e as Error).message, 'error')
  } finally {
    emit('loading', false)
  }
}

// 从资源库导入图片
function importFromLibrary() {
  openAssetPicker('image', async (asset) => {
    const dataUrl = asset.dataUrl
    originalUrl.value = dataUrl
    currentUrl.value = dataUrl
    setStatus(t('assetImported'))
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
    editorRef.value?.loadImage(dataUrl)
  })
}

// 重新上传（直接打开文件选择器，无需刷新）
function reupload() {
  const input = document.createElement('input')
  input.type = 'file'
  input.accept = 'image/*'
  input.onchange = () => {
    if (input.files && input.files.length) loadImage(input.files)
  }
  input.click()
}

// 编辑器更新回调
function onEditorUpdate(dataUrl: string) {
  currentUrl.value = dataUrl
}

// 下载当前编辑结果
function downloadResult() {
  const url = currentUrl.value || originalUrl.value
  if (!url) {
    emit('toast', '没有可下载的图片', 'warning')
    return
  }
  downloadUrl(url, 'free_canvas_result.png')
}

// 显示"覆盖原图"确认弹框
function showOverwriteConfirm() {
  if (!hasEdits.value) {
    emit('toast', '没有编辑内容可覆盖', 'info')
    return
  }
  overwriteConfirmOpen.value = true
}

// 执行覆盖原图：将当前编辑结果设为新的原图
function doOverwrite() {
  overwriteConfirmOpen.value = false
  if (!currentUrl.value) return
  originalUrl.value = currentUrl.value
  emit('toast', t('freeCanvasOverwritten'), 'success')
  setStatus(t('freeCanvasOverwritten'))
}

// 取消覆盖原图
function cancelOverwrite() {
  overwriteConfirmOpen.value = false
}

// 保存到资源库
function saveToLib() {
  const url = currentUrl.value || originalUrl.value
  if (!url) {
    emit('toast', '没有可保存的图片', 'warning')
    return
  }
  saveToLibrary(url, 'output')
}

// 撤销
function undo() {
  editorRef.value?.undo()
}

// FrameEditor 加载遮罩透传
function onLoading(open: boolean, text?: string) {
  emit('loading', open, text)
}
</script>

<template>
  <div class="flex flex-col flex-1 overflow-hidden">
    <!-- 页面标题区 -->
    <div class="px-5 pt-3.5 pb-2.5 shrink-0 border-b border-af-rule flex items-center justify-between">
      <div>
        <h2 class="text-xl font-bold text-af-ink">{{ t('imageFreeCanvasTab') }}</h2>
        <p class="text-xs text-af-muted mt-1">{{ t('freeCanvasDesc') }}</p>
      </div>
      <div class="flex items-center gap-2">
        <button v-if="hasImage" class="btn-secondary btn-sm" @click="reupload">{{ t('reupload') }}</button>
        <button v-if="hasImage" class="btn-secondary btn-sm" @click="undo" title="撤销 (Ctrl+Z)">撤销</button>
        <button v-if="hasImage" class="btn-secondary btn-sm" :disabled="!hasEdits" @click="showOverwriteConfirm">{{ t('freeCanvasOverwrite') }}</button>
        <button v-if="hasImage" class="btn-secondary btn-sm" @click="downloadResult">{{ t('cropDownload') }}</button>
        <button v-if="hasImage" class="btn-secondary btn-sm" @click="saveToLib">{{ t('saveToLibrary') }}</button>
        <HelpBtn :text='`<p><b>使用步骤</b></p><p>1. 上传图片或从资源库导入</p><p>2. 直接在页面上使用右侧工具栏编辑（魔棒/快速选择/对象选择/橡皮擦/画笔/自由选取）</p><p>3. 编辑后可下载结果、覆盖原图或保存到资源库</p><p><b>快捷键</b></p><p>Del：删除选区内容</p><p>Ctrl+Z：撤销</p><p>滚轮：缩放</p><p>右键拖动：平移画布</p><p>Shift+点击：增加选区</p><p>Alt+点击：减少选区</p>`' />
      </div>
    </div>

    <!-- 主内容区 -->
    <div class="flex-1 p-3 min-h-0">
      <!-- 未上传图片：显示上传区 -->
      <div v-if="!hasImage" class="h-full flex items-center justify-center">
        <div class="w-[80%] max-w-[600px] h-[400px]">
          <UploadZone accept="image/*" :prompt="t('freeCanvasUpload')" class="w-full h-full" @files="loadImage($event)" />
          <div class="text-center mt-3">
            <button class="btn-secondary btn-sm" @click="importFromLibrary">{{ t('importFromLibrary') }}</button>
          </div>
        </div>
      </div>

      <!-- 已上传图片：显示内嵌编辑器 -->
      <div v-else class="h-full flex">
        <FreeCanvasEditor ref="editorRef" @toast="(text, type) => emit('toast', text, type)" @status="setStatus" @loading="onLoading" @update="onEditorUpdate" />
      </div>
    </div>

    <!-- 覆盖原图确认弹框（网站同风格，替代浏览器原生 confirm） -->
    <Teleport to="body">
      <div v-if="overwriteConfirmOpen" class="fixed inset-0 bg-black/75 z-[210] flex items-center justify-center" @click.self="cancelOverwrite">
        <div class="bg-af-surface border border-af-rule rounded-lg p-5 w-[420px] max-w-[92vw]">
          <div class="flex items-center justify-between mb-3.5">
            <div class="text-base font-bold">{{ t('freeCanvasOverwrite') }}</div>
            <button class="w-9 h-9 rounded-md text-af-muted hover:text-af-ink hover:bg-af-surface-hover text-2xl flex items-center justify-center" @click="cancelOverwrite">&times;</button>
          </div>
          <div class="text-[13px] leading-relaxed text-af-muted mb-5">{{ t('freeCanvasOverwriteConfirm') }}</div>
          <div class="flex justify-end gap-2">
            <button class="btn-secondary" @click="cancelOverwrite">{{ t('cancel') }}</button>
            <button class="btn-primary" @click="doOverwrite">{{ t('ok') }}</button>
          </div>
        </div>
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
/* 页面级局部样式，优先使用 Tailwind */
</style>
