<script setup lang="ts">
// 自由画布工具栏控制器组件
// 仅渲染工具栏 UI（工具按钮、容差/笔刷滑块、画笔颜色、加载/错误状态、应用/重置按钮）
// 不渲染画布，画布操作通过 emit 事件传给父组件 FrameEditor 在自己的 canvas 上执行
// 父组件负责加载 opencv.js 并通过 cvReady prop 通知加载状态

import { ref, computed, watch } from 'vue'

// ---------- 组件属性与事件 ----------
// cvReady：opencv.js 是否就绪（由父组件传入）
// cvLoading：是否正在加载 opencv.js
// cvError：opencv.js 加载错误信息
// vertical：是否使用垂直布局（true=工具栏纵向排列，适用于右侧侧边栏场景）
const props = defineProps<{
  cvReady: boolean
  cvLoading?: boolean
  cvError?: string
  vertical?: boolean
}>()

// 工具类型联合
// magic-wand/quick-select/object-select：选区工具（点击式，产生蒙版）
// eraser：橡皮擦（直接擦除 alpha，不产生蒙版）
// free-select：自由选取（画笔式选区，产生蒙版）
// paint-brush：画笔（直接在画布上绘制颜色）
type ToolName = 'magic-wand' | 'quick-select' | 'object-select' | 'eraser' | 'free-select' | 'paint-brush'

const emit = defineEmits<{
  // 工具切换：父组件据此切换鼠标事件处理逻辑
  (e: 'tool-change', tool: ToolName): void
  // 参数变化：父组件据此更新容差/笔刷大小/画笔颜色
  (e: 'params-change', params: { tolerance: number; brushSize: number; paintColor: string }): void
  // 应用：父组件把当前画布状态存入 opencvMattingCache
  (e: 'apply'): void
  // 重置：父组件清空蒙版与缓存
  (e: 'reset'): void
  // 删除选区：父组件把选中像素 alpha 设为 0（替代 Del 键，避免 Alt+Del 被系统拦截）
  (e: 'delete-selection'): void
  // 重试加载：父组件重新加载 opencv.js
  (e: 'retry-load'): void
}>()

// ---------- 工具状态（组件内部维护，通过 emit 同步到父组件）----------
const currentTool = ref<ToolName>('magic-wand')           // 当前选中工具
const tolerance = ref(30)                                  // 容差（魔棒 / 快速选择）
const brushSize = ref(20)                                  // 笔刷大小（橡皮擦 / 自由选取 / 画笔）
const paintColor = ref('#ff0000')                          // 画笔颜色（仅 paint-brush 工具使用）

// ---------- 工具列表（图标 + 文字 + 说明，用于渲染工具栏）----------
// 三个选区工具的区别（PS 风格）：
//   魔棒：点击选取容差范围内相连的颜色区域（点击式，按颜色相似性选取）
//   快速选择：拖动画笔，经过的区域持续扩展选区（拖动式，按颜色相似性持续生长）
//   对象选择：点击选取整个连通的不透明对象（按 alpha 连通性选取，不受颜色影响）
const tools: { key: ToolName; label: string; icon: string; desc: string }[] = [
  {
    key: 'magic-wand', label: '魔棒', desc: '点击选取容差范围内相连的颜色区域（点击式，按颜色相似性选取，PS 魔棒）',
    icon: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 19l9-9"/><path d="M14 5l5 5"/><path d="M19 2l.5 1.5L21 4l-1.5.5L19 6l-.5-1.5L17 4l1.5-.5z"/></svg>',
  },
  {
    key: 'quick-select', label: '快速选择', desc: '拖动画笔，经过区域持续扩展选区（拖动式，PS 快速选择）',
    icon: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 19l9-9"/><path d="M14 5l5 5"/><path d="M19 14v4"/><path d="M17 16h4"/></svg>',
  },
  {
    key: 'object-select', label: '对象选择', desc: '点击选取整个连通的不透明对象（按 alpha 连通性选取，不受颜色影响，PS 对象选择）',
    icon: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="2.5" fill="currentColor" stroke="none"/></svg>',
  },
  {
    key: 'eraser', label: '橡皮擦', desc: '直接擦除画布像素（拖动式连续擦除）',
    icon: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 14l6-6 7 7-6 6H6z"/><path d="M9 9l7 7"/><path d="M3 21h18"/></svg>',
  },
  {
    key: 'free-select', label: '自由选取', desc: '画笔式选区，拖动绘制选区范围',
    icon: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 4l6 6-9 9-3-3z"/><path d="M8 16c-2 0-3 1-3 3 0 1 1 1 1 1 2 0 3-1 3-3"/></svg>',
  },
  {
    key: 'paint-brush', label: '画笔', desc: '在画布上绘制指定颜色',
    icon: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 11l3 3L22 4"/><path d="M3 21c0-3 2-5 5-5s5 2 5 5"/><path d="M12 14l-3 3"/></svg>',
  },
]

// 是否显示容差滑块（魔棒 / 快速选择；对象选择用固定大容差不显示）
const showTolerance = computed(() => currentTool.value === 'magic-wand' || currentTool.value === 'quick-select')
// 是否显示笔刷大小滑块（橡皮擦 / 自由选取 / 画笔 / 快速选择-控制采样间隔）
const showBrushSize = computed(() => currentTool.value === 'eraser' || currentTool.value === 'free-select' || currentTool.value === 'paint-brush' || currentTool.value === 'quick-select')
// 是否显示画笔颜色（仅画笔）
const showPaintColor = computed(() => currentTool.value === 'paint-brush')
// 笔刷大小范围：统一 1-50px，不再按工具区分
const brushRange = computed(() => ({ min: 1, max: 50 }))

// ---------- 工具切换：emit tool-change 事件 ----------
function selectTool(t: ToolName) {
  currentTool.value = t
  // 钳制笔刷大小到合法范围（1-50）
  clampBrushSize()
  emit('tool-change', t)
  emit('params-change', { tolerance: tolerance.value, brushSize: brushSize.value, paintColor: paintColor.value })
}

// ---------- 钳制笔刷大小到 1-50 ----------
function clampBrushSize() {
  const { min, max } = brushRange.value
  let v = Math.round(Number(brushSize.value))
  if (isNaN(v)) v = min
  brushSize.value = Math.max(min, Math.min(max, v))
}

// ---------- 监听参数变化，emit 到父组件 ----------
watch([tolerance, brushSize, paintColor], () => {
  emit('params-change', { tolerance: tolerance.value, brushSize: brushSize.value, paintColor: paintColor.value })
})

// ---------- 应用 / 重置 / 删除选区 / 重试 ----------
function onApply() {
  emit('apply')
}
function onReset() {
  emit('reset')
}
// 删除选区：等同于 Del 键，但通过按钮触发，避免 Alt+Del 在 Windows 被系统拦截
function onDeleteSelection() {
  emit('delete-selection')
}
function onRetryLoad() {
  emit('retry-load')
}
</script>

<template>
  <div class="flex flex-col gap-3">
    <!-- 自由画布工具状态提示 -->
    <!-- 加载中（仅手动重试加载 opencv.js 时显示） -->
    <div v-if="!cvReady && cvLoading" class="flex items-center gap-2 px-3 py-2 rounded-md bg-af-surface border border-af-rule text-af-muted text-sm">
      <span class="inline-block w-3 h-3 border-2 border-af-accent border-t-transparent rounded-full animate-spin"></span>
      <span>加载中...</span>
    </div>
    <!-- 加载失败 + 重试按钮 -->
    <div v-if="!cvReady && cvError" class="flex items-center gap-3 px-3 py-2 rounded-md bg-af-surface border border-af-rule">
      <span class="text-sm text-red-500">{{ cvError }}</span>
      <button class="btn-secondary btn-sm" @click="onRetryLoad">重试</button>
    </div>

    <!-- 工具按钮区：vertical 时纵向排列，否则横向 flex-wrap -->
    <div :class="props.vertical ? 'cv-toolbar-vertical' : 'cv-toolbar-horizontal'">
      <!-- 6 个工具按钮（图标 + 文字）-->
      <button
        v-for="t in tools"
        :key="t.key"
        class="cv-tool-btn"
        :class="[currentTool === t.key ? 'active' : '', props.vertical ? 'cv-tool-btn-v' : '']"
        :disabled="!cvReady"
        :title="t.desc"
        @click="selectTool(t.key)"
      >
        <span class="inline-flex items-center justify-center w-4 h-4" v-html="t.icon"></span>
        <span>{{ t.label }}</span>
      </button>

      <span :class="props.vertical ? 'cv-divider-h' : 'cv-divider'"></span>

      <!-- 容差滑块（魔棒 / 快速选择）-->
      <div v-if="showTolerance" class="cv-slider" :class="props.vertical ? 'cv-slider-v' : ''">
        <label class="cv-slider-label">容差</label>
        <input v-model.number="tolerance" type="range" min="0" max="100" class="cv-range" :disabled="!cvReady" />
        <span class="cv-slider-value">{{ tolerance }}</span>
      </div>

      <!-- 笔刷大小数值输入（橡皮擦 / 自由选取 / 画笔），范围 1-50px -->
      <div v-if="showBrushSize" class="cv-slider" :class="props.vertical ? 'cv-slider-v' : ''">
        <label class="cv-slider-label">笔刷</label>
        <input
          v-model.number="brushSize"
          type="number"
          :min="brushRange.min"
          :max="brushRange.max"
          class="cv-number-input"
          :disabled="!cvReady"
          @change="clampBrushSize"
        />
        <span class="cv-slider-value">px</span>
      </div>

      <!-- 画笔颜色选择器（仅画笔工具）-->
      <div v-if="showPaintColor" class="cv-slider" :class="props.vertical ? 'cv-slider-v' : ''">
        <label class="cv-slider-label">颜色</label>
        <input v-model="paintColor" type="color" class="cv-color-picker" :disabled="!cvReady" />
        <span class="cv-slider-value font-mono">{{ paintColor }}</span>
      </div>

      <span :class="props.vertical ? 'cv-divider-h' : 'cv-divider'"></span>

      <!-- 删除选区按钮（替代 Del 键，避免 Alt+Del 在 Windows 被系统拦截） -->
      <button class="btn-secondary btn-sm cv-action-btn" :disabled="!cvReady" @click="onDeleteSelection" title="删除选区内容（等同 Del 键）">删除选区</button>
      <!-- 重置按钮 -->
      <button class="btn-secondary btn-sm cv-action-btn" :disabled="!cvReady" @click="onReset">重置</button>
      <!-- 应用按钮 -->
      <button class="btn-primary btn-sm cv-action-btn" :disabled="!cvReady" @click="onApply">应用</button>
    </div>

    <!-- 快捷键提示：vertical 时纵向排列，便于侧边栏阅读 -->
    <div class="cv-hints" :class="props.vertical ? 'cv-hints-v' : ''">
      <span><b>Shift</b>+点击：增加选区</span>
      <span><b>Alt</b>+点击：减少选区</span>
      <span><b>Ctrl</b>+点击：吸管取色（同步画笔颜色）</span>
      <span><b>Del</b>：删除选区内容</span>
      <span><b>Ctrl+Z</b>：撤销</span>
      <span>滚轮缩放 · 右键拖动平移</span>
      <span>橡皮擦/画笔：直接绘制，无需应用</span>
    </div>
  </div>
</template>

<style scoped>
/* 工具按钮：图标 + 文字，带 hover/active 状态 */
.cv-tool-btn {
  @apply inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-xs font-medium
         bg-af-surface-hover text-af-ink border border-af-rule
         hover:border-af-accent hover:text-af-accent transition-all
         disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:border-af-rule disabled:hover:text-af-ink;
}
/* 垂直布局下工具按钮：撑满宽度，左对齐 */
.cv-tool-btn-v {
  @apply w-full justify-start px-3 py-2;
}
/* 当前选中工具高亮 */
.cv-tool-btn.active {
  @apply bg-af-accent-soft text-af-accent border-af-accent;
}
/* 水平布局工具栏（默认） */
.cv-toolbar-horizontal {
  @apply flex flex-wrap items-center gap-2 p-2.5 rounded-lg bg-af-surface border border-af-rule;
}
/* 垂直布局工具栏（侧边栏场景） */
.cv-toolbar-vertical {
  @apply flex flex-col items-stretch gap-2 p-2.5 rounded-lg bg-af-surface border border-af-rule;
}
/* 工具栏分隔线（水平） */
.cv-divider {
  @apply w-px h-6 bg-af-rule mx-0.5;
}
/* 工具栏分隔线（垂直布局下用水平线） */
.cv-divider-h {
  @apply w-full h-px bg-af-rule my-1;
}
/* 滑块容器（水平） */
.cv-slider {
  @apply inline-flex items-center gap-2;
}
/* 滑块容器（垂直布局下撑满宽度） */
.cv-slider-v {
  @apply w-full flex-wrap;
}
.cv-slider-label {
  @apply text-xs font-medium text-af-muted whitespace-nowrap;
}
.cv-range {
  @apply accent-af-accent h-1;
  width: 120px;
}
/* 垂直布局下滑块撑满 */
.cv-slider-v .cv-range {
  width: 100%;
  flex: 1;
}
/* 笔刷大小数值输入框 */
.cv-number-input {
  @apply w-16 px-2 py-1 text-xs font-mono text-center
         bg-af-bg border border-af-rule rounded-md
         text-af-ink
         focus:border-af-accent focus:outline-none
         disabled:opacity-50 disabled:cursor-not-allowed;
}
.cv-color-picker {
  @apply w-8 h-8 p-0 border-none rounded cursor-pointer bg-transparent;
}
.cv-slider-value {
  @apply w-12 text-right font-mono text-xs text-af-ink;
}
/* 操作按钮（删除选区/重置/应用）：垂直布局下撑满宽度 */
.cv-action-btn {
  @apply w-auto;
}
.cv-toolbar-vertical .cv-action-btn {
  @apply w-full;
}
/* 快捷键提示栏（水平） */
.cv-hints {
  @apply flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-af-muted px-1;
}
/* 快捷键提示栏（垂直）：纵向排列 */
.cv-hints-v {
  @apply flex-col items-start gap-1;
}
.cv-hints b {
  @apply text-af-ink font-semibold;
}
</style>
