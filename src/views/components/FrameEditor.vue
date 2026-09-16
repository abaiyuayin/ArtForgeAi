<script setup lang="ts">
// 帧编辑器共享组件：对序列帧进行抠图、调色与手动擦除
// 核心设计：抠图和水印是可叠加的流水线，不是互斥操作
// 流水线顺序：原始图 → 抠图参数 → 水印区域擦除 → 最终结果
// OpenCV 模式：工具直接作用在本组件画布上，不再使用独立画布组件

import { ref, reactive, computed, nextTick, watch, inject, onMounted, onUnmounted } from 'vue'

import { applyMattingParams, type MattingParams } from '../../utils/matting'

import { loadImage, downloadUrl } from '../../utils/export'

// OpenCV.js 工具栏控制器组件：仅渲染工具/参数 UI，画布操作通过事件回调到本组件
import OpenCVMatting from './OpenCVMatting.vue'

// 全局声明：OpenCV.js 加载完成后挂载到 window.cv
declare global {
  interface Window { cv: any }
}

// 帧项结构
// mattingParams / erasedRegions：每帧持久化的处理参数，用于跨会话恢复流水线状态
interface ErasedRegion { x: number; y: number; w: number; h: number }
interface FrameItem {
  url: string
  selected: boolean
  similarGroup: number
  originalUrl?: string
  mattingParams?: MattingParams | null  // 该帧已应用的抠图参数（null=未抠图）
  erasedRegions?: ErasedRegion[]          // 该帧已应用的水印擦除区域
}

const props = defineProps<{ modelValue: FrameItem[] }>()

const emit = defineEmits<{
  (e: 'update:modelValue', frames: FrameItem[]): void
  (e: 'toast', text: string, type?: 'info' | 'success' | 'warning' | 'error'): void
  (e: 'loading', open: boolean, text?: string): void
  (e: 'status', msg: string): void
}>()

const t = inject<(key: string) => string>('t', (key) => key)

// 当前帧数组（只读，更新时通过 emit）
const frames = computed(() => props.modelValue)

const frameEditorOpen = ref(false)
const frameEditorIndex = ref(0)
const frameEditorImage = ref('')
const frameEditorDirty = ref(false)
const frameEditorZoom = ref(1)
const frameEditorCanvas = ref<HTMLCanvasElement | null>(null)
// 画布滚动容器引用：用于右键拖动平移时修改 scrollLeft/scrollTop
const frameEditorCanvasWrap = ref<HTMLDivElement | null>(null)
// 右键拖动平移状态：放大画布后按住右键可拖动画布
const panning = ref(false)
let panStartX = 0, panStartY = 0, panScrollLeft = 0, panScrollTop = 0

// frameEditorOriginal：当前帧的基底图像数据（不可变，每次渲染时复制）
// 保存后会更新为画布状态（已包含所有效果），作为新的基底
const frameEditorOriginal = ref<ImageData | null>(null)
const frameEditorOriginalUrl = ref('')

const DEFAULT_FRAME_EDITOR_PARAMS: MattingParams = {
  mode: 'flood', key: '#00ff00', tolerance: 50, feather: 0, edge: 0, clusters: 4,
  brightness: 0, contrast: 0, saturation: 0, despill: 0, colorSpread: 0,
}

const frameEditorParams = reactive<MattingParams>({ ...DEFAULT_FRAME_EDITOR_PARAMS })

// 流水线状态追踪
// hasMatting：用户是否已启用抠图（调整过参数或选择了抠图模式）
// lastMattingMode：切换到水印模式前保留的抠图模式，用于在水印模式下仍应用抠图
const hasMatting = ref(false)
// 抠图模式联合类型：已移除 AI 模式（rembg-web / transformers-rmbg / gl-chromakey）
type MattingMode = 'flood' | 'global' | 'smart' | 'opencv'
const lastMattingMode = ref<MattingMode>('flood')

const frameEditorSize = computed(() => {
  const orig = frameEditorOriginal.value
  if (!orig) return '-'
  return orig.width + 'x' + orig.height
})

const frameEditorMax = computed(() => frames.value.length)

// 自定义鼠标光标：橡皮擦/画笔工具显示对应像素大小的空心圆圈
// 关键设计：
//   1. 仅在自由画布模式下，且工具为 eraser 或 paint-brush 时启用
//   2. 圆圈直径 = opencvBrushSize * frameEditorZoom（CSS 像素，匹配画布缩放）
//   3. 双层描边（白色外圈 + 黑色内圈），确保在任何背景上可见
//   4. 浏览器光标大小限制为 128x128，超过部分会被裁剪
//   5. SVG 用 data URL 编码为 cursor
const brushCursorStyle = computed(() => {
  // 非自由画布模式：返回空字符串（用默认光标）
  if (frameEditorParams.mode !== 'opencv') return ''
  // 非橡皮擦/画笔工具：返回空字符串
  if (opencvTool.value !== 'eraser' && opencvTool.value !== 'paint-brush') return ''
  const brushSize = opencvBrushSize.value
  if (brushSize <= 0) return ''
  // CSS 像素大小 = 画布像素 * 缩放比例
  // 最小 8 像素（太小看不到），最大 128 像素（浏览器限制）
  const cssSize = Math.max(8, Math.min(128, Math.round(brushSize * frameEditorZoom.value)))
  // SVG 直径（加 2 像素余量，避免边缘裁剪）
  const svgSize = cssSize + 2
  const cx = svgSize / 2
  const r = cssSize / 2
  // 双层描边圆圈：白色外圈（2px）+ 黑色内圈（1px），任何背景都可见
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${svgSize}" height="${svgSize}" viewBox="0 0 ${svgSize} ${svgSize}">
    <circle cx="${cx}" cy="${cx}" r="${r}" fill="none" stroke="white" stroke-width="2"/>
    <circle cx="${cx}" cy="${cx}" r="${r}" fill="none" stroke="black" stroke-width="1"/>
  </svg>`
  // URL 编码 SVG（避免特殊字符转义问题）
  // 关键：用 encodeURIComponent + unescape 组合，兼容所有浏览器
  const encoded = encodeURIComponent(svg).replace(/'/g, '%27').replace(/"/g, '%22')
  // 光标热点：(cx, cx) - 圆圈中心
  return `url("data:image/svg+xml,${encoded}") ${cx} ${cx}, crosshair`
})

// 手动框选工具状态
const frameEditorTool = ref<'none' | 'manual'>('none')
const frameEditorSelecting = ref(false)
const frameEditorSelStart = reactive({ x: 0, y: 0 })
const frameEditorSelEnd = reactive({ x: 0, y: 0 })
const frameEditorErasedRegions = ref<{ x: number; y: number; w: number; h: number }[]>([])

// 保存反馈状态：点击保存后短暂高亮按钮
const savedFlash = ref(false)

// 撤销栈：记录编辑器完整状态快照，Ctrl+Z 时弹出恢复
interface EditorSnapshot {
  original: ImageData
  params: MattingParams
  erasedRegions: { x: number; y: number; w: number; h: number }[]
  hasMatting: boolean
  lastMattingMode: MattingMode
}
const undoStack = ref<EditorSnapshot[]>([])
const MAX_UNDO = 30 // 最多保留 30 步历史

// 推入撤销快照：在每次修改性操作前调用
function pushUndoSnapshot() {
  const orig = frameEditorOriginal.value
  if (!orig) return
  undoStack.value.push({
    original: new ImageData(new Uint8ClampedArray(orig.data), orig.width, orig.height),
    params: { ...frameEditorParams },
    erasedRegions: frameEditorErasedRegions.value.map(r => ({ ...r })),
    hasMatting: hasMatting.value,
    lastMattingMode: lastMattingMode.value,
  })
  // 超出上限时丢弃最早的记录
  if (undoStack.value.length > MAX_UNDO) undoStack.value.shift()
}

// 撤销：弹出最近一次快照并恢复
function undo() {
  const snap = undoStack.value.pop()
  if (!snap) {
    emit('toast', t('noUndoHistory'), 'info')
    return
  }
  frameEditorOriginal.value = snap.original
  Object.assign(frameEditorParams, snap.params)
  frameEditorErasedRegions.value = snap.erasedRegions.map(r => ({ ...r }))
  hasMatting.value = snap.hasMatting
  lastMattingMode.value = snap.lastMattingMode
  updateFrameEditorPreview()
  frameEditorDirty.value = true
  emit('toast', t('undoDone'), 'info')
}

// ============ OpenCV.js 加载与状态 ============
// 自由画布工具状态：所有算法已用纯 JS 实现，不再依赖 OpenCV.js 加载
// cvReady 默认 true，工具立即可用；cvLoading/cvError 保留用于手动重试加载场景
const cvReady = ref(true)         // 工具是否就绪（纯 JS 实现，默认就绪）
const cvLoading = ref(false)      // 是否正在加载 opencv.js（保留，手动重试时用）
const cvError = ref('')           // 加载错误信息（保留）
let cvScript: HTMLScriptElement | null = null  // 已注入的 script 标签引用
const CV_LOAD_TIMEOUT = 60000     // OpenCV.js 初始化超时阈值（毫秒）

// OpenCV 工具类型联合
// magic-wand/quick-select/object-select：选区工具（点击式，产生蒙版）
// eraser：橡皮擦（直接擦除 alpha，不产生蒙版）
// free-select：自由选取（画笔式选区，产生蒙版，原 brush）
// paint-brush：画笔（直接在画布上绘制颜色）
type OpenCVTool = 'magic-wand' | 'quick-select' | 'object-select' | 'eraser' | 'free-select' | 'paint-brush'
// 选区合并模式：替换 / 增加 / 减少
type MergeMode = 'replace' | 'add' | 'subtract'

// OpenCV 工具状态：由 OpenCVMatting 工具栏 emit 事件更新
const opencvTool = ref<OpenCVTool>('magic-wand')   // 当前选中工具
const opencvTolerance = ref(30)                    // 容差（魔棒 / 快速选择）
const opencvBrushSize = ref(20)                    // 笔刷大小（橡皮擦 / 自由选取 / 画笔）
const opencvPaintColor = ref('#ff0000')            // 画笔颜色（仅 paint-brush 工具使用）
// OpenCVMatting 组件的 key：每次进入自由画布模式时自增，强制组件重新挂载
// 关键修复：之前 OpenCVMatting 内部 currentTool 状态不会随父组件 opencvTool 重置而同步
//   导致切换回自由画布时，UI 显示魔棒但实际执行的是上次的工具（如橡皮擦）
const opencvCvKey = ref(0)

// OpenCV 处理中状态：选区工具执行算法时显示遮罩等待框，防止用户重复操作
const opencvProcessing = ref(false)

// OpenCV 选区蒙版（ImageData，R 通道 255=选中 0=未选，与帧图同尺寸）
// 仅在 opencv 模式下存在；离开 opencv 模式时置 null
let opencvMask: ImageData | null = null

// OpenCV 选区是否含内容（是否有任一像素 R 通道 = 255）
// 用途：画笔/橡皮擦在有选区时只作用于选区内；无选区时保持全图绘制
// 在 mergeOpenCVSelection（免费统计）/ ensureOpenCVMask / clearOpenCV* / deleteOpenCVSelection 中维护
let opencvMaskHasContent = false

// OpenCV 抠图结果缓存：用户点击"应用"后，结果存入此缓存
// 后处理（去溢色等）在缓存基础上叠加；切换帧/模式/还原时清空
let opencvMattingCache: ImageData | null = null

// OpenCV 进入快照：进入 opencv 模式时的画布状态（含已应用的抠图/调色效果，但不含橡皮擦/选区操作）
// 用于 applyFrameEditorToAll 计算"仅橡皮擦/选区删除的像素"，避免把抠图删除的背景误标记为删除
// 之前用 originalUrl（原始图）对比，导致抠图删除的背景也被标记，应用到其他帧时误删角色中心
let opencvEntrySnapshot: ImageData | null = null

// OpenCV 交互状态（非响应式，避免频繁触发渲染）
let opencvIsDrawing = false                                // 是否正在按下拖动
let opencvLastPoint: { x: number; y: number } | null = null     // 上一笔点（画笔/橡皮连续画线）
let opencvPendingPoint: { x: number; y: number } | null = null  // 待处理点击点（点击工具在 mouseup 执行）
let opencvStrokeMode: MergeMode = 'replace'                // 当前笔触/操作的合并模式
// 快速选择拖动式：记录上次 floodFill 采样点，用于节流（避免拖动时频繁调用算法卡顿）
let opencvQuickSelectLastPoint: { x: number; y: number } | null = null

// OpenCV 撤销栈：独立的，保存 mask 与 original 副本（original 指当前工作图像）
interface OpenCVUndoSnapshot {
  mask: ImageData | null
  cache: ImageData | null
  original: ImageData
}
const opencvUndoStack: OpenCVUndoSnapshot[] = []
const OPENCV_MAX_UNDO = 30  // OpenCV 撤销栈最大长度

// 自由画布常量（纯 JS 实现，不依赖 OpenCV imgproc 算法）
const DILATE_KERNEL_SIZE = 5    // 快速选择膨胀核大小（5x5，纯 JS 实现）

/**
 * 加载 OpenCV.js：懒加载，进入 opencv 模式时调用
 * 加载完成后挂载到 window.cv，cvReady 置 true
 */
function loadCv() {
  // 若已就绪直接返回
  if (window.cv && typeof window.cv.Mat === 'function') {
    cvReady.value = true
    return
  }
  if (cvLoading.value) return  // 防止重复加载
  cvLoading.value = true
  cvError.value = ''
  // 重试时清理旧 script 标签
  if (cvScript) {
    cvScript.onload = null
    cvScript.onerror = null
    cvScript.remove()
    cvScript = null
  }
  const script = document.createElement('script')
  script.src = import.meta.env.BASE_URL + 'libs/opencv.js'
  script.async = true
  cvScript = script

  // 检测 cv 是否就绪（兼容 cv 为 Promise 或带 onRuntimeInitialized 的模块）
  const tryReady = (): boolean => {
    if (window.cv && typeof window.cv.Mat === 'function') {
      cvReady.value = true
      cvLoading.value = false
      return true
    }
    // 部分构建把 cv 导出为 Promise
    if (window.cv && typeof window.cv.then === 'function') {
      window.cv.then(() => {
        cvReady.value = true
        cvLoading.value = false
      })
      cvLoading.value = false
      return true
    }
    return false
  }

  script.onload = () => {
    // 立即尝试一次
    if (tryReady()) return
    // 轮询等待 WASM 运行时初始化完成
    const start = Date.now()
    const timer = setInterval(() => {
      if (tryReady()) {
        clearInterval(timer)
      } else if (Date.now() - start > CV_LOAD_TIMEOUT) {
        clearInterval(timer)
        cvError.value = 'OpenCV.js 初始化超时'
        cvLoading.value = false
      }
    }, 100)
  }
  script.onerror = () => {
    cvError.value = 'OpenCV.js 加载失败，请检查网络或文件后重试'
    cvLoading.value = false
  }
  document.head.appendChild(script)
}

/**
 * 获取 OpenCV 工作图像：已应用的缓存优先，否则用原图
 * 用于工具算法（魔棒/对象选择）读取像素，以及 Del/Apply 修改 alpha
 */
function getOpenCVWorkingImage(): ImageData | null {
  return opencvMattingCache || frameEditorOriginal.value
}

/**
 * 初始化 OpenCV 蒙版：与帧图同尺寸，全 0（未选）
 * 进入 opencv 模式或清空选区时调用
 */
function ensureOpenCVMask() {
  const orig = frameEditorOriginal.value
  if (!orig) return
  if (!opencvMask || opencvMask.width !== orig.width || opencvMask.height !== orig.height) {
    opencvMask = new ImageData(orig.width, orig.height)
    opencvMaskHasContent = false
  }
}

/**
 * 扫描蒙版是否含内容（是否有任一像素 R 通道 = 255）
 * 仅用于撤销/恢复等低频场景，高频路径（merge 合并时）已免费统计
 */
function scanOpenCVMaskContent(mask: ImageData | null): boolean {
  if (!mask) return false
  const data = mask.data
  for (let i = 0; i < mask.width * mask.height; i++) {
    if (data[i * 4] === 255) return true
  }
  return false
}

/**
 * 推入 OpenCV 撤销快照：保存当前 mask / cache / original 副本
 * 在每次 OpenCV 修改性操作前调用
 */
function pushOpenCVUndo() {
  const orig = frameEditorOriginal.value
  if (!orig) return
  const snap: OpenCVUndoSnapshot = {
    mask: opencvMask ? new ImageData(new Uint8ClampedArray(opencvMask.data), opencvMask.width, opencvMask.height) : null,
    cache: opencvMattingCache ? new ImageData(new Uint8ClampedArray(opencvMattingCache.data), opencvMattingCache.width, opencvMattingCache.height) : null,
    original: new ImageData(new Uint8ClampedArray(orig.data), orig.width, orig.height),
  }
  opencvUndoStack.push(snap)
  // 超出上限丢弃最早记录
  if (opencvUndoStack.length > OPENCV_MAX_UNDO) opencvUndoStack.shift()
}

/**
 * OpenCV 撤销：弹出最近一次快照并恢复
 */
function undoOpenCV() {
  const snap = opencvUndoStack.pop()
  if (!snap) {
    emit('toast', '没有可撤销的 OpenCV 操作', 'info')
    return
  }
  opencvMask = snap.mask
  opencvMattingCache = snap.cache
  frameEditorOriginal.value = snap.original
  // 恢复快照后重新统计选区是否有内容（撤销可能恢复/清空选区）
  opencvMaskHasContent = scanOpenCVMaskContent(opencvMask)
  updateFrameEditorPreview()
  frameEditorDirty.value = true
  emit('toast', '已撤销 OpenCV 操作', 'info')
}

/**
 * 清空 OpenCV 抠图缓存：切换帧、切换模式或还原时调用
 * 注意：不清空 opencvEntrySnapshot，它记录进入 opencv 模式时的快照，
 *   切换到水印模式后仍需用它计算删除蒙版（applyFrameEditorToAll）
 *   opencvEntrySnapshot 在 openFrameEditor/resetFrameEditor 中单独清空
 */
function clearOpenCVMattingCache() {
  opencvMattingCache = null
  opencvMask = null
  opencvMaskHasContent = false
  opencvUndoStack.length = 0
  // 清空 mask 后停止 marching ants 动画（避免 RAF 继续运行但无内容可绘制）
  stopAntsAnimation()
}

/**
 * 仅清空 OpenCV 选区蒙版（保留工作图），停止蚂蚁线动画
 * 用于 Ctrl+D 清空选区 / 关闭帧编辑器时清空选区（需求：每次关闭都清空选区）
 * 非 opencv 模式（无 mask）或无选区内容时无副作用
 */
function clearOpenCVSelection() {
  if (!opencvMask) return
  // 无选区内容时无需操作（避免无意义的撤销快照与 dirty 标记）
  if (!opencvMaskHasContent) return
  const orig = frameEditorOriginal.value
  if (!orig) return
  pushOpenCVUndo()
  opencvMask = new ImageData(orig.width, orig.height)
  opencvMaskHasContent = false
  stopAntsAnimation()
  updateFrameEditorPreview()
  frameEditorDirty.value = true
}

/**
 * 解析本次操作的合并模式（依据工具与修饰键）
 * Shift=增加(OR)、Alt=减少(AND NOT)、无修饰=替换
 * 自由选取默认增加、橡皮擦/画笔直接绘制（不使用合并模式）
 */
function resolveOpenCVMode(shift: boolean, alt: boolean): MergeMode {
  const tool = opencvTool.value
  // 自由选取：默认增加，Alt 减
  if (tool === 'free-select') return alt ? 'subtract' : 'add'
  // 点击工具：Shift=增加、Alt=减少、无=替换
  if (shift) return 'add'
  if (alt) return 'subtract'
  return 'replace'
}

/**
 * 合并新选区到旧 mask（依据模式）
 * @param newMask 新选区数组（255=选中 0=未选）
 * @param mode 合并模式
 */
function mergeOpenCVSelection(newMask: Uint8Array, mode: MergeMode) {
  if (!opencvMask) return
  const data = opencvMask.data
  const len = opencvMask.width * opencvMask.height
  // 合并的同时统计选区是否含内容（供画笔/橡皮擦判断是否限制在选区内）
  let hasContent = false
  for (let i = 0; i < len; i++) {
    const idx = i * 4
    const cur = data[idx] > 0
    const nv = newMask[i] > 0
    let result: number
    if (mode === 'replace') result = nv ? 255 : 0
    else if (mode === 'add') result = cur || nv ? 255 : 0
    else result = cur && !nv ? 255 : 0
    data[idx] = result
    if (result === 255) hasContent = true
  }
  opencvMaskHasContent = hasContent
}

/**
 * 魔棒 / 快速选择：纯 JS 实现的 4 连通 floodFill 扩散选区
 * 关键设计（PS 风格魔棒）：
 *   1. 使用 RGBA 颜色距离（欧氏距离平方）而非灰度
 *   2. 使用 4 连通（只扩散上下左右，不斜向扩散，符合 PS 魔棒行为）
 *   3. 容差 0-100 映射到颜色距离阈值（PS 风格容差 *2.55*3 后平方）
 *   4. 不依赖 OpenCV.js 的 floodFill（精简版 opencv.js 无此算法）
 *   5. 用栈实现迭代式 BFS，避免大图递归爆栈
 * @param cx 点击点 x（原图坐标）
 * @param cy 点击点 y（原图坐标）
 * @param dilate 是否膨胀扩展边缘（快速选择）
 * @returns 选区数组（255=选中 0=未选），失败返回 null
 */
function opencvFloodFillSelect(cx: number, cy: number, dilate: boolean): Uint8Array | null {
  const src = getOpenCVWorkingImage()
  if (!src) return null
  const w = src.width
  const h = src.height
  if (cx < 0 || cx >= w || cy < 0 || cy >= h) return null
  const data = src.data
  const out = new Uint8Array(w * h)
  // 起点 RGBA
  const seedIdx = (cy * w + cx) * 4
  const sr = data[seedIdx], sg = data[seedIdx + 1], sb = data[seedIdx + 2], sa = data[seedIdx + 3]
  // 容差 0-100：PS 风格，各通道差独立判断（|dr| <= tolScaled 且 |dg| <= tolScaled ...）
  // 关键修复：之前用平方和（dr²+dg²+db²+da² <= tolSq），与 PS 魔棒行为不一致
  //   - 平方和方式：单通道差异大但其他通道差异小时也能通过，导致选区扩散过度或不足
  //   - PS 方式：各通道差独立判断，更直观，容差 30 = 各通道差 30 以内
  // tolScaled = tol * 2.55（0-100 映射到 0-255，与 PS 容差范围一致）
  const tol = opencvTolerance.value
  const tolScaled = tol * 2.55
  // 用栈实现 4 连通 flood fill（避免递归爆栈）
  const stack: number[] = [cx, cy]
  out[cy * w + cx] = 255
  while (stack.length) {
    const y = stack.pop()!
    const x = stack.pop()!
    // 4 连通邻居：左、右、上、下
    // 左
    if (x > 0) {
      const idx = y * w + (x - 1)
      if (!out[idx]) {
        const pidx = idx * 4
        if (Math.abs(data[pidx] - sr) <= tolScaled &&
            Math.abs(data[pidx + 1] - sg) <= tolScaled &&
            Math.abs(data[pidx + 2] - sb) <= tolScaled &&
            Math.abs(data[pidx + 3] - sa) <= tolScaled) {
          out[idx] = 255
          stack.push(x - 1, y)
        }
      }
    }
    // 右
    if (x < w - 1) {
      const idx = y * w + (x + 1)
      if (!out[idx]) {
        const pidx = idx * 4
        if (Math.abs(data[pidx] - sr) <= tolScaled &&
            Math.abs(data[pidx + 1] - sg) <= tolScaled &&
            Math.abs(data[pidx + 2] - sb) <= tolScaled &&
            Math.abs(data[pidx + 3] - sa) <= tolScaled) {
          out[idx] = 255
          stack.push(x + 1, y)
        }
      }
    }
    // 上
    if (y > 0) {
      const idx = (y - 1) * w + x
      if (!out[idx]) {
        const pidx = idx * 4
        if (Math.abs(data[pidx] - sr) <= tolScaled &&
            Math.abs(data[pidx + 1] - sg) <= tolScaled &&
            Math.abs(data[pidx + 2] - sb) <= tolScaled &&
            Math.abs(data[pidx + 3] - sa) <= tolScaled) {
          out[idx] = 255
          stack.push(x, y - 1)
        }
      }
    }
    // 下
    if (y < h - 1) {
      const idx = (y + 1) * w + x
      if (!out[idx]) {
        const pidx = idx * 4
        if (Math.abs(data[pidx] - sr) <= tolScaled &&
            Math.abs(data[pidx + 1] - sg) <= tolScaled &&
            Math.abs(data[pidx + 2] - sb) <= tolScaled &&
            Math.abs(data[pidx + 3] - sa) <= tolScaled) {
          out[idx] = 255
          stack.push(x, y + 1)
        }
      }
    }
  }
  // 快速选择：膨胀扩展选区边缘（纯 JS 实现 5x5 膨胀）
  if (dilate) {
    return dilateMask(out, w, h, DILATE_KERNEL_SIZE)
  }
  return out
}

/**
 * 纯 JS 膨胀：对二值掩码做 kernelSize×kernelSize 的方形膨胀
 * 膨胀 = 任一邻居为 255 则当前像素为 255（扩展选区边缘）
 */
function dilateMask(mask: Uint8Array, w: number, h: number, kernelSize: number): Uint8Array {
  const out = new Uint8Array(w * h)
  const half = Math.floor(kernelSize / 2)
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - half)
    const y1 = Math.min(h - 1, y + half)
    for (let x = 0; x < w; x++) {
      const x0 = Math.max(0, x - half)
      const x1 = Math.min(w - 1, x + half)
      let isSet = false
      for (let yy = y0; yy <= y1 && !isSet; yy++) {
        for (let xx = x0; xx <= x1 && !isSet; xx++) {
          if (mask[yy * w + xx] > 0) isSet = true
        }
      }
      out[y * w + x] = isSet ? 255 : 0
    }
  }
  return out
}

/**
 * 对象选择：纯 JS 实现的连通分量算法（Connected Component Labeling）
 * 与魔棒/快速选择的根本区别：
 *   - 魔棒/快速选择：基于颜色相似性 floodFill，只选颜色接近的连通区域
 *   - 对象选择：基于 alpha 连通性，选中与点击点连通的整个不透明对象，不受颜色变化影响
 *
 * 算法：
 *   1. 从点击点开始 4 连通 BFS，遍历所有"不透明"像素（alpha >= 128）
 *   2. 这样能选中整个角色/物体，即使角色内部有多种颜色
 *   3. 适合选中"整个对象"的场景（PS 对象选择工具的简化版）
 *
 * @param cx 点击点 x（原图坐标）
 * @param cy 点击点 y（原图坐标）
 * @returns 选区数组（255=选中 0=未选），失败返回 null
 */
function opencvGrabCutSelect(cx: number, cy: number): Uint8Array | null {
  const src = getOpenCVWorkingImage()
  if (!src) return null
  const w = src.width
  const h = src.height
  if (cx < 0 || cx >= w || cy < 0 || cy >= h) return null
  const data = src.data
  const out = new Uint8Array(w * h)
  // 起点必须不透明才有意义（点击透明区域无法选中对象）
  const seedIdx = (cy * w + cx) * 4
  if (data[seedIdx + 3] < 128) {
    // 点击点透明：返回空选区（PS 对象选择点击空白处无反应）
    return out
  }
  // 4 连通 BFS：遍历所有与起点连通的不透明像素（alpha >= 128）
  // 与魔棒不同：不看颜色相似性，只看 alpha 连通性，选中整个对象
  const ALPHA_THRESHOLD = 128
  const stack: number[] = [cx, cy]
  out[cy * w + cx] = 255
  while (stack.length) {
    const y = stack.pop()!
    const x = stack.pop()!
    // 4 连通邻居：左、右、上、下
    // 左
    if (x > 0) {
      const idx = y * w + (x - 1)
      if (!out[idx] && data[idx * 4 + 3] >= ALPHA_THRESHOLD) {
        out[idx] = 255
        stack.push(x - 1, y)
      }
    }
    // 右
    if (x < w - 1) {
      const idx = y * w + (x + 1)
      if (!out[idx] && data[idx * 4 + 3] >= ALPHA_THRESHOLD) {
        out[idx] = 255
        stack.push(x + 1, y)
      }
    }
    // 上
    if (y > 0) {
      const idx = (y - 1) * w + x
      if (!out[idx] && data[idx * 4 + 3] >= ALPHA_THRESHOLD) {
        out[idx] = 255
        stack.push(x, y - 1)
      }
    }
    // 下
    if (y < h - 1) {
      const idx = (y + 1) * w + x
      if (!out[idx] && data[idx * 4 + 3] >= ALPHA_THRESHOLD) {
        out[idx] = 255
        stack.push(x, y + 1)
      }
    }
  }
  return out
}

/**
 * 自由选取 / 蒙版画笔：在蒙版上盖一个实心圆
 * @param cx 圆心 x
 * @param cy 圆心 y
 * @param radius 半径
 * @param value 写入值（255=选中 0=取消选中）
 */
function opencvStampCircle(cx: number, cy: number, radius: number, value: number) {
  if (!opencvMask) return
  const data = opencvMask.data
  const w = opencvMask.width
  const h = opencvMask.height
  const r2 = radius * radius
  const x0 = Math.max(0, Math.floor(cx - radius))
  const x1 = Math.min(w - 1, Math.ceil(cx + radius))
  const y0 = Math.max(0, Math.floor(cy - radius))
  const y1 = Math.min(h - 1, Math.ceil(cy + radius))
  for (let py = y0; py <= y1; py++) {
    for (let px = x0; px <= x1; px++) {
      const dx = px - cx
      const dy = py - cy
      if (dx * dx + dy * dy <= r2) {
        data[(py * w + px) * 4] = value
        // 产生选中像素即标记选区有内容（画笔/橡皮擦据此限制在选区内）
        // 注：Alt 减少（value=0）时不重置标志，避免每次盖圆都全图扫描；清空请用 Ctrl+D
        if (value === 255) opencvMaskHasContent = true
      }
    }
  }
}

/**
 * 自由选取 / 蒙版画笔：在两点间连续盖圆，形成连续笔触
 */
function opencvStampLine(x0: number, y0: number, x1: number, y1: number, radius: number, value: number) {
  const dist = Math.hypot(x1 - x0, y1 - y0)
  const steps = Math.max(1, Math.ceil(dist))
  for (let i = 0; i <= steps; i++) {
    const t = i / steps
    opencvStampCircle(x0 + (x1 - x0) * t, y0 + (y1 - y0) * t, radius, value)
  }
}

/**
 * 橡皮擦：直接擦除画布像素的 alpha（设为 0）
 * 关键：橡皮擦直接修改工作图像（opencvMattingCache 或 frameEditorOriginal），不操作蒙版
 * 用户期望"橡皮擦"直接擦掉像素，而非仅修改选区
 * @param cx 圆心 x
 * @param cy 圆心 y
 * @param radius 半径
 */
function opencvEraseStamp(cx: number, cy: number, radius: number) {
  const orig = frameEditorOriginal.value
  if (!orig) return
  // 确定工作图像：已应用的缓存或原图
  const base = opencvMattingCache || orig
  // 创建新的工作图像副本（修改 alpha）
  const newBase = new ImageData(new Uint8ClampedArray(base.data), base.width, base.height)
  const data = newBase.data
  const w = newBase.width
  const h = newBase.height
  // 存在非空选区时，橡皮擦仅作用于选区内像素（R 通道=255）
  // 关键修复：之前橡皮擦直接全图擦除，无视选区，导致能在选区之外操作
  const mask = (opencvMaskHasContent && opencvMask && opencvMask.width === w && opencvMask.height === h)
    ? opencvMask.data
    : null
  const r2 = radius * radius
  const x0 = Math.max(0, Math.floor(cx - radius))
  const x1 = Math.min(w - 1, Math.ceil(cx + radius))
  const y0 = Math.max(0, Math.floor(cy - radius))
  const y1 = Math.min(h - 1, Math.ceil(cy + radius))
  // 圆形区域内像素 alpha 设为 0（擦除），选区外跳过
  for (let py = y0; py <= y1; py++) {
    for (let px = x0; px <= x1; px++) {
      const dx = px - cx
      const dy = py - cy
      if (dx * dx + dy * dy <= r2) {
        if (mask && mask[(py * w + px) * 4] !== 255) continue  // 选区外不擦除
        data[(py * w + px) * 4 + 3] = 0  // alpha 设为 0
      }
    }
  }
  // 更新工作图像：缓存已存在则更新缓存，否则更新原图
  if (opencvMattingCache) {
    opencvMattingCache = newBase
  } else {
    frameEditorOriginal.value = newBase
  }
  hasMatting.value = true
}

/**
 * 橡皮擦：在两点间连续擦除，形成连续擦除笔触
 */
function opencvEraseLine(x0: number, y0: number, x1: number, y1: number, radius: number) {
  const dist = Math.hypot(x1 - x0, y1 - y0)
  const steps = Math.max(1, Math.ceil(dist))
  // 注意：每步都基于当前工作图像擦除，无需中间 getImageData
  for (let i = 0; i <= steps; i++) {
    const t = i / steps
    // 仅在最后一步执行实际擦除（合并圆形区域），避免每步都复制 ImageData
    // 简化实现：每步都擦除一个小圆，覆盖连续路径
    if (i === steps) {
      opencvEraseStamp(x0 + (x1 - x0) * t, y0 + (y1 - y0) * t, radius)
    } else {
      // 中间步骤：直接在当前 base 上擦除（每次复制 ImageData 开销大，但保证连续性）
      opencvEraseStamp(x0 + (x1 - x0) * t, y0 + (y1 - y0) * t, radius)
    }
  }
}

/**
 * 画笔：直接在画布上绘制颜色
 * 关键：画笔直接修改工作图像（opencvMattingCache 或 frameEditorOriginal），绘制指定颜色
 * 用户期望"画笔"能在画布上画图（如修补边缘、绘制内容）
 * @param cx 圆心 x
 * @param cy 圆心 y
 * @param radius 半径
 * @param color 颜色（十六进制 #rrggbb）
 */
function opencvPaintStamp(cx: number, cy: number, radius: number, color: string) {
  const orig = frameEditorOriginal.value
  if (!orig) return
  // 解析颜色
  const r = parseInt(color.slice(1, 3), 16)
  const g = parseInt(color.slice(3, 5), 16)
  const b = parseInt(color.slice(5, 7), 16)
  // 确定工作图像：已应用的缓存或原图
  const base = opencvMattingCache || orig
  // 创建新的工作图像副本（绘制颜色）
  const newBase = new ImageData(new Uint8ClampedArray(base.data), base.width, base.height)
  const data = newBase.data
  const w = newBase.width
  const h = newBase.height
  // 存在非空选区时，画笔仅作用于选区内像素（R 通道=255）
  // 关键修复：之前画笔直接全图绘制，无视选区，导致能在选区之外操作
  const mask = (opencvMaskHasContent && opencvMask && opencvMask.width === w && opencvMask.height === h)
    ? opencvMask.data
    : null
  const r2 = radius * radius
  const x0 = Math.max(0, Math.floor(cx - radius))
  const x1 = Math.min(w - 1, Math.ceil(cx + radius))
  const y0 = Math.max(0, Math.floor(cy - radius))
  const y1 = Math.min(h - 1, Math.ceil(cy + radius))
  // 圆形区域内像素绘制颜色（alpha 设为 255），选区外跳过
  for (let py = y0; py <= y1; py++) {
    for (let px = x0; px <= x1; px++) {
      const dx = px - cx
      const dy = py - cy
      if (dx * dx + dy * dy <= r2) {
        if (mask && mask[(py * w + px) * 4] !== 255) continue  // 选区外不绘制
        const idx = (py * w + px) * 4
        data[idx] = r
        data[idx + 1] = g
        data[idx + 2] = b
        data[idx + 3] = 255
      }
    }
  }
  // 更新工作图像
  if (opencvMattingCache) {
    opencvMattingCache = newBase
  } else {
    frameEditorOriginal.value = newBase
  }
  hasMatting.value = true
}

/**
 * 画笔：在两点间连续绘制，形成连续笔触
 */
function opencvPaintLine(x0: number, y0: number, x1: number, y1: number, radius: number, color: string) {
  const dist = Math.hypot(x1 - x0, y1 - y0)
  const steps = Math.max(1, Math.ceil(dist))
  for (let i = 0; i <= steps; i++) {
    const t = i / steps
    opencvPaintStamp(x0 + (x1 - x0) * t, y0 + (y1 - y0) * t, radius, color)
  }
}

/**
 * 删除 OpenCV 选区内容（Del 键）：把选中像素 alpha 设为 0
 * 修改当前工作图像（opencvMattingCache 或 frameEditorOriginal）
 */
function deleteOpenCVSelection() {
  const orig = frameEditorOriginal.value
  if (!orig || !opencvMask) return
  pushOpenCVUndo()
  // 确定工作图像：已应用的缓存或原图
  const base = opencvMattingCache || orig
  // 创建新的工作图像副本（修改 alpha）
  const newBase = new ImageData(new Uint8ClampedArray(base.data), base.width, base.height)
  const data = newBase.data
  const maskData = opencvMask.data
  const len = newBase.width * newBase.height
  for (let i = 0; i < len; i++) {
    if (maskData[i * 4] === 255) {
      data[i * 4 + 3] = 0  // 选中像素 alpha 设为 0
    }
  }
  // 更新工作图像：缓存已存在则更新缓存，否则更新原图
  if (opencvMattingCache) {
    opencvMattingCache = newBase
  } else {
    frameEditorOriginal.value = newBase
  }
  // 清空蒙版
  opencvMask = new ImageData(orig.width, orig.height)
  opencvMaskHasContent = false
  hasMatting.value = true
  updateFrameEditorPreview()
  frameEditorDirty.value = true
  emit('status', '已删除选区内容')
}

/**
 * 持久化自由画布操作结果到帧数据（更新 url/original/帧 mattingParams）
 * 不重置 opencv 状态，用户可在 opencv 模式内继续操作
 * @param resetState 是否重置 hasMatting/lastMattingMode（离开 opencv 模式时 true，模式内应用时 false）
 */
function persistOpenCVToFrame(resetState: boolean) {
  const c = frameEditorCanvas.value
  if (!c || frameEditorIndex.value < 0 || !opencvMattingCache) return
  const url = c.toDataURL('image/png')
  const updated = [...frames.value]
  // 保留 originalUrl（若不存在则用编辑前的原图 URL）
  if (!updated[frameEditorIndex.value].originalUrl) {
    updated[frameEditorIndex.value] = { ...updated[frameEditorIndex.value], originalUrl: frameEditorOriginalUrl.value }
  }
  // 烘焙模式：把当前画布状态作为新的基底，mattingParams 标记为 opencv（保留自由画布操作的记录）
  const params = buildEffectiveMattingParams()
  updated[frameEditorIndex.value] = {
    ...updated[frameEditorIndex.value],
    url,
    mattingParams: params ? { ...params, mode: 'opencv' as MattingMode } : { ...DEFAULT_FRAME_EDITOR_PARAMS, mode: 'opencv' as MattingMode },
    erasedRegions: frameEditorErasedRegions.value.map(r => ({ ...r })),
  }
  emit('update:modelValue', updated)
  // 更新基底为当前画布像素（含所有效果），下次编辑在已处理图上操作
  frameEditorOriginal.value = c.getContext('2d')!.getImageData(0, 0, c.width, c.height)
  frameEditorImage.value = url
  frameEditorDirty.value = false
  if (resetState) {
    // 离开 opencv 模式时：抠图效果已固化到基底，不需要重新应用
    // lastMattingMode 重置为 flood，避免 watermark 模式回退到 opencv 时无 cache
    hasMatting.value = false
    lastMattingMode.value = 'flood'
  }
}

/**
 * 烘焙自由画布操作结果到帧（静默保存，不弹 toast）
 * 关键场景：离开自由画布模式时，把橡皮擦/画笔等操作结果持久化到帧数据
 */
function bakeOpenCVResultToFrame() {
  persistOpenCVToFrame(true)
  emit('status', '自由画布操作已保存')
}

/**
 * 应用 OpenCV 抠图结果（点击"应用"按钮）：
 * 把当前画布状态（含 OpenCV 处理结果）存入 opencvMattingCache
 * 同时烘焙到帧（持久化保存，用户点"应用"即视为保存）
 */
function onOpenCVApply() {
  const orig = frameEditorOriginal.value
  if (!orig) return
  pushOpenCVUndo()
  // 确定基底：已应用的缓存或原图
  const base = opencvMattingCache || orig
  // 创建结果：基底 + 蒙版应用（mask=255 的像素 alpha=0）
  const result = new ImageData(new Uint8ClampedArray(base.data), base.width, base.height)
  if (opencvMask) {
    const data = result.data
    const maskData = opencvMask.data
    const len = result.width * result.height
    for (let i = 0; i < len; i++) {
      if (maskData[i * 4] === 255) {
        data[i * 4 + 3] = 0
      }
    }
  }
  // 存入缓存，作为后续渲染与操作的基底
  opencvMattingCache = result
  // 清空蒙版（保留空蒙版以便继续操作）
  opencvMask = new ImageData(orig.width, orig.height)
  opencvMaskHasContent = false
  hasMatting.value = true
  updateFrameEditorPreview()
  frameEditorDirty.value = true
  // 关键修复：把应用结果烘焙到帧（持久化保存），用户点"应用"即视为保存
  // 之前只存入 opencvMattingCache，切换模式或关闭编辑器时会丢失
  // 不重置 opencv 状态（resetState=false），用户可在 opencv 模式内继续操作
  persistOpenCVToFrame(false)
  emit('toast', 'OpenCV 抠图已应用并保存', 'success')
}

/**
 * 重置 OpenCV 状态（点击"重置"按钮）：
 * 清空蒙版与缓存，恢复到原图状态
 */
function onOpenCVReset() {
  const orig = frameEditorOriginal.value
  if (!orig) return
  pushOpenCVUndo()
  opencvMattingCache = null
  opencvMask = new ImageData(orig.width, orig.height)
  opencvMaskHasContent = false
  hasMatting.value = false
  updateFrameEditorPreview()
  frameEditorDirty.value = true
  emit('status', '已重置 OpenCV 状态')
}

// ============ OpenCV 鼠标事件处理 ============
// 在 opencv 模式下，canvas 鼠标事件改由 OpenCV 工具处理
// 魔棒/快速选择/对象选择在 mouseup 执行一次，橡皮擦/画笔连续画线

/** 自由画布模式下 canvas 鼠标按下（纯 JS 实现，无需等待 opencv.js 加载） */
function onOpenCVCanvasMouseDown(e: MouseEvent) {
  if (e.button !== 0) return  // 仅响应左键
  e.preventDefault()
  // Ctrl/Cmd+点击：触发吸管（OpenCV 模式下也需要吸取颜色到画笔）
  // 关键修复：之前 OpenCV 模式下无法用吸管改画笔颜色，画笔颜色固定为初始值
  if (e.ctrlKey || e.metaKey) {
    frameEditorEyedropper(e)
    return
  }
  const tool = opencvTool.value
  // 橡皮擦 / 画笔 / 自由选取 / 选区工具：都需要初始化蒙版
  // 修复：之前选区工具（magic-wand/quick-select/object-select）未初始化 mask，
  // 导致 mergeOpenCVSelection 静默失败，用户看不到选区
  if (tool === 'free-select' || tool === 'magic-wand' || tool === 'quick-select' || tool === 'object-select') {
    ensureOpenCVMask()
  }
  const pos = frameEditorCanvasPos(e)
  // 操作前推入撤销快照
  pushOpenCVUndo()
  // 解析合并模式（仅选区工具使用）
  opencvStrokeMode = resolveOpenCVMode(e.shiftKey, e.altKey)
  opencvIsDrawing = true
  if (tool === 'free-select') {
    // 自由选取：在蒙版上盖圆（加入选区）
    const value = opencvStrokeMode === 'subtract' ? 0 : 255
    const radius = Math.max(1, Math.floor(opencvBrushSize.value / 2))
    opencvStampCircle(pos.x, pos.y, radius, value)
    opencvLastPoint = pos
    updateFrameEditorPreview()
  } else if (tool === 'eraser') {
    // 橡皮擦：直接擦除画布像素 alpha
    const radius = Math.max(1, Math.floor(opencvBrushSize.value / 2))
    opencvEraseStamp(pos.x, pos.y, radius)
    opencvLastPoint = pos
    updateFrameEditorPreview()
    frameEditorDirty.value = true
  } else if (tool === 'paint-brush') {
    // 画笔：直接在画布上绘制颜色
    const radius = Math.max(1, Math.floor(opencvBrushSize.value / 2))
    opencvPaintStamp(pos.x, pos.y, radius, opencvPaintColor.value)
    opencvLastPoint = pos
    updateFrameEditorPreview()
    frameEditorDirty.value = true
  } else if (tool === 'quick-select') {
    // 快速选择（PS 风格拖动式）：mousedown 立即执行一次 floodFill 选取
    // 拖动时在 mousemove 持续扩展选区，实现"画过即选"的快速选择体验
    const newMask = opencvFloodFillSelect(Math.floor(pos.x), Math.floor(pos.y), true)
    if (newMask) {
      let hasSel = false
      for (let i = 0; i < newMask.length; i++) { if (newMask[i] > 0) { hasSel = true; break } }
      if (hasSel) {
        mergeOpenCVSelection(newMask, opencvStrokeMode)
        updateFrameEditorPreview()
        frameEditorDirty.value = true
      }
    }
    opencvQuickSelectLastPoint = pos
  } else {
    // 魔棒 / 对象选择：点击式，记录待处理点，mouseup 时执行一次（带等待框）
    opencvPendingPoint = pos
  }
  // 挂载 window 级监听，鼠标移出画布也能继续拖拽
  window.addEventListener('mousemove', onOpenCVWindowMouseMove)
  window.addEventListener('mouseup', onOpenCVWindowMouseUp)
}

/** OpenCV 模式下 window 级 mousemove：画笔/橡皮/自由选取连续画线 */
function onOpenCVWindowMouseMove(e: MouseEvent) {
  if (!opencvIsDrawing) return
  const pos = frameEditorCanvasPos(e)
  const tool = opencvTool.value
  if (tool === 'free-select') {
    // 自由选取：在蒙版上连续盖圆
    const value = opencvStrokeMode === 'subtract' ? 0 : 255
    const radius = Math.max(1, Math.floor(opencvBrushSize.value / 2))
    if (opencvLastPoint) {
      opencvStampLine(opencvLastPoint.x, opencvLastPoint.y, pos.x, pos.y, radius, value)
    } else {
      opencvStampCircle(pos.x, pos.y, radius, value)
    }
    opencvLastPoint = pos
    updateFrameEditorPreview()
  } else if (tool === 'eraser') {
    // 橡皮擦：连续擦除
    const radius = Math.max(1, Math.floor(opencvBrushSize.value / 2))
    if (opencvLastPoint) {
      opencvEraseLine(opencvLastPoint.x, opencvLastPoint.y, pos.x, pos.y, radius)
    } else {
      opencvEraseStamp(pos.x, pos.y, radius)
    }
    opencvLastPoint = pos
    updateFrameEditorPreview()
    frameEditorDirty.value = true
  } else if (tool === 'paint-brush') {
    // 画笔：连续绘制
    const radius = Math.max(1, Math.floor(opencvBrushSize.value / 2))
    if (opencvLastPoint) {
      opencvPaintLine(opencvLastPoint.x, opencvLastPoint.y, pos.x, pos.y, radius, opencvPaintColor.value)
    } else {
      opencvPaintStamp(pos.x, pos.y, radius, opencvPaintColor.value)
    }
    opencvLastPoint = pos
    updateFrameEditorPreview()
    frameEditorDirty.value = true
  } else if (tool === 'quick-select') {
    // 快速选择拖动式：距离上次采样点足够远时执行 floodFill 并合并选区（节流防卡顿）
    // PS 快速选择行为：拖动经过的区域持续扩展选区
    const minDist = Math.max(4, opencvBrushSize.value / 2)
    if (!opencvQuickSelectLastPoint ||
        Math.hypot(pos.x - opencvQuickSelectLastPoint.x, pos.y - opencvQuickSelectLastPoint.y) >= minDist) {
      const newMask = opencvFloodFillSelect(Math.floor(pos.x), Math.floor(pos.y), true)
      if (newMask) {
        // 拖动时强制用 add 模式合并（持续扩展选区），Alt 键时用 subtract
        const mode = opencvStrokeMode === 'subtract' ? 'subtract' : 'add'
        mergeOpenCVSelection(newMask, mode)
        updateFrameEditorPreview()
        frameEditorDirty.value = true
      }
      opencvQuickSelectLastPoint = pos
    }
  }
  // 魔棒 / 对象选择为点击式，移动中不执行，等待 mouseup
}

/** OpenCV 模式下 window 级 mouseup：结束操作，点击工具在此执行一次（带等待框） */
function onOpenCVWindowMouseUp(e: MouseEvent) {
  if (!opencvIsDrawing) {
    window.removeEventListener('mousemove', onOpenCVWindowMouseMove)
    window.removeEventListener('mouseup', onOpenCVWindowMouseUp)
    return
  }
  opencvIsDrawing = false
  // 移除 window 级监听
  window.removeEventListener('mousemove', onOpenCVWindowMouseMove)
  window.removeEventListener('mouseup', onOpenCVWindowMouseUp)
  const tool = opencvTool.value
  // 快速选择已在 mousedown/mousemove 完成 floodFill，mouseup 只需重置状态
  if (tool === 'quick-select') {
    opencvQuickSelectLastPoint = null
  } else if (tool === 'magic-wand' || tool === 'object-select') {
    const pos = opencvPendingPoint || frameEditorCanvasPos(e)
    // 显示等待框：选区工具算法耗时较长，防止用户重复操作
    opencvProcessing.value = true
    // 用 setTimeout(0) 让出主线程，让等待框先渲染
    setTimeout(() => {
      try {
        let newMask: Uint8Array | null = null
        if (tool === 'magic-wand') newMask = opencvFloodFillSelect(Math.floor(pos.x), Math.floor(pos.y), false)
        else newMask = opencvGrabCutSelect(Math.floor(pos.x), Math.floor(pos.y))
        if (newMask) {
          // 检查选区是否有内容（避免空选区误导用户）
          let hasSelection = false
          for (let i = 0; i < newMask.length; i++) {
            if (newMask[i] > 0) { hasSelection = true; break }
          }
          if (hasSelection) {
            mergeOpenCVSelection(newMask, opencvStrokeMode)
            updateFrameEditorPreview()
            frameEditorDirty.value = true
            emit('status', '选区已更新')
          } else {
            // 选区为空：弹出刚才的空撤销快照
            opencvUndoStack.pop()
            emit('toast', '未选中任何区域，请尝试增大容差或更换点击位置', 'info')
          }
        } else {
          // 执行失败：弹出刚才的空撤销快照
          opencvUndoStack.pop()
          emit('toast', '选区工具无法获取图像数据，请确保已加载帧图', 'warning')
        }
      } catch (err) {
        emit('toast', '选区算法执行失败：' + (err as Error).message, 'error')
        opencvUndoStack.pop()
      } finally {
        opencvProcessing.value = false
      }
    }, 30)
  }
  opencvLastPoint = null
  opencvPendingPoint = null
  opencvQuickSelectLastPoint = null
}

/**
 * 渲染流水线核心：将基底图 → 抠图 → 水印擦除 → 输出到 canvas
 * 不调用 toDataURL，供 drawFrameEditorSelection 复用
 * OpenCV 模式：以 opencvMattingCache（或原图）为基底，叠加半透明红色蒙版显示选区
 */
function renderToCanvas(): ImageData | null {
  const c = frameEditorCanvas.value
  const orig = frameEditorOriginal.value
  if (!c || !orig) return null
  const ctx = c.getContext('2d')!

  // 第一步：抠图 + 后处理（去溢色/色彩增幅）
  // 关键：即使未启用抠图（hasMatting=false），只要后处理参数有值，也要应用后处理
  let result: ImageData
  const hasPostProcess = (frameEditorParams.despill || 0) > 0
    || (frameEditorParams.colorSpread || 0) > 0

  // 优先级1：OpenCV 模式或存在 OpenCV 缓存：以 opencvMattingCache（或原图）为基底
  // 应用后处理（watermark 模式跳过抠图算法），保留 OpenCV 处理结果
  if (frameEditorParams.mode === 'opencv' || opencvMattingCache) {
    const base = opencvMattingCache || orig
    if (hasPostProcess) {
      // 有后处理参数：应用后处理（watermark 模式只应用后处理，不抠图）
      const postParams = { ...frameEditorParams, mode: 'watermark' as const }
      result = applyMattingParams(base, postParams)
    } else {
      // 无后处理：直接复制基底
      result = new ImageData(new Uint8ClampedArray(base.data), base.width, base.height)
    }
  } else if (hasMatting.value || hasPostProcess) {
    // 优先级2：常规抠图或后处理
    // 构建有效参数：水印模式下用 lastMattingMode 替换 mode
    const effectiveParams = { ...frameEditorParams }
    if (frameEditorParams.mode === 'watermark') {
      effectiveParams.mode = lastMattingMode.value
    }
    // 未启用抠图时，用 watermark 模式跳过抠图算法，只应用后处理
    if (!hasMatting.value) {
      effectiveParams.mode = 'watermark'
    }
    result = applyMattingParams(orig, effectiveParams)
  } else {
    // 优先级3：未启用抠图且无后处理：复制原始数据
    result = new ImageData(new Uint8ClampedArray(orig.data), orig.width, orig.height)
  }

  // 第二步：水印区域擦除（叠加在抠图结果上）
  if (frameEditorErasedRegions.value.length > 0) {
    const data = result.data
    for (const r of frameEditorErasedRegions.value) {
      for (let py = r.y; py < Math.min(r.y + r.h, result.height); py++) {
        for (let px = r.x; px < Math.min(r.x + r.w, result.width); px++) {
          const idx = (py * result.width + px) * 4
          data[idx + 3] = 0
        }
      }
    }
  }

  // 注意：选区不再以红色蒙版形式叠加到 result 中（避免与红色背景帧图冲突）
  // 改为在 putImageData 之后单独绘制白色/黑色虚线边缘（动画版 marching ants）
  // 选区内部不再有半透明覆盖，保持原始像素显示，便于用户观察选区内容

  ctx.putImageData(result, 0, 0)
  // 缓存渲染结果（不含选区虚线）用于动画循环复用，避免每帧重算流水线
  cachedRenderResult = result
  // 刷新选区边缘缓存（mask 可能变化，需要重新收集）
  // 关键：每次 renderToCanvas 都重新扫描，避免动画运行时边缘与新 mask 不一致
  if (frameEditorParams.mode === 'opencv' && opencvMask) {
    cachedSelectionEdges = collectSelectionEdges()
  } else {
    cachedSelectionEdges = null
  }
  // 启动/停止 marching ants 动画
  // 仅在 opencv 模式且存在选区蒙版时启动，否则停止
  if (frameEditorParams.mode === 'opencv' && opencvMask && cachedSelectionEdges && cachedSelectionEdges.length > 0) {
    startAntsAnimation()
  } else {
    stopAntsAnimation()
  }
  return result
}

// ============ 选区 Marching Ants 动画 ============
// 用户要求：白色短线条 + 黑色短线条交叠显示，黑白线条不断循环运动
// 关键设计：
//   1. 缓存渲染结果 ImageData（不含选区虚线）—— 避免每帧重算流水线
//   2. requestAnimationFrame 循环：putImageData（基底）+ drawAnimatedAnts（虚线）
//   3. 双层虚线：白色层 + 黑色层，黑色偏移半个周期，形成黑白交替"蚂蚁线"
//   4. lineDashOffset 随时间递增，让虚线沿边缘流动
//   5. 离开 opencv 模式 / 关闭编辑器 / 清空 mask 时停止动画
// 虚线模式：[实线 6px, 空白 6px]，周期 = 12px（加大后更醒目）
const ANTS_DASH_SIZE = 6
// 边缘像素绘制尺寸：2x2 方块（原来 1x1 太细，放大后更醒目）
const ANTS_PIXEL_SIZE = 2

// 动画状态（非响应式，避免触发 Vue 渲染）
let antsAnimationId: number | null = null
let antsAnimationStartTime = 0
// 缓存的渲染结果（不含选区虚线），由 renderToCanvas 写入，由动画循环读取
let cachedRenderResult: ImageData | null = null
// 缓存的选区边缘像素列表（避免每帧重复扫描 mask）
let cachedSelectionEdges: { x: number; y: number }[] | null = null

/**
 * 收集选区边缘像素（mask 中选中且至少有一个相邻未选中的像素）
 * 用一次扫描生成边缘列表，供动画每帧复用，避免性能瓶颈
 */
function collectSelectionEdges(): { x: number; y: number }[] {
  if (!opencvMask) return []
  const w = opencvMask.width
  const h = opencvMask.height
  const md = opencvMask.data
  const edges: { x: number; y: number }[] = []
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = y * w + x
      if (md[p * 4] === 0) continue
      const top = y > 0 ? md[(p - w) * 4] : 0
      const bottom = y < h - 1 ? md[(p + w) * 4] : 0
      const left = x > 0 ? md[(p - 1) * 4] : 0
      const right = x < w - 1 ? md[(p + 1) * 4] : 0
      if (!top || !bottom || !left || !right) {
        edges.push({ x, y })
      }
    }
  }
  return edges
}

/**
 * 启动 marching ants 动画
 * 若已在运行则不重启（避免重复 RAF）
 * 注：cachedSelectionEdges 由 renderToCanvas 预先填充，本函数直接使用
 */
function startAntsAnimation() {
  // 已在运行则不重启
  if (antsAnimationId !== null) return
  // 必须在 opencv 模式且有选区边缘才动画
  if (frameEditorParams.mode !== 'opencv' || !opencvMask) return
  if (!cachedSelectionEdges || cachedSelectionEdges.length === 0) return
  antsAnimationStartTime = performance.now()
  const animate = () => {
    const c = frameEditorCanvas.value
    // 退出条件：编辑器关闭 / 模式切换 / mask 清空
    if (!c || !frameEditorOpen.value || frameEditorParams.mode !== 'opencv' || !opencvMask) {
      stopAntsAnimation()
      return
    }
    const ctx = c.getContext('2d')
    if (!ctx || !cachedRenderResult || !cachedSelectionEdges) {
      stopAntsAnimation()
      return
    }
    // 重绘基底 + 动画虚线
    ctx.putImageData(cachedRenderResult, 0, 0)
    drawAnimatedAnts(ctx, cachedSelectionEdges)
    antsAnimationId = requestAnimationFrame(animate)
  }
  antsAnimationId = requestAnimationFrame(animate)
}

/**
 * 停止 marching ants 动画
 * 清理 RAF 句柄，但保留 cachedRenderResult（下次启动可复用）
 */
function stopAntsAnimation() {
  if (antsAnimationId !== null) {
    cancelAnimationFrame(antsAnimationId)
    antsAnimationId = null
  }
  // 清空边缘缓存（mask 可能已变化，下次启动时重新收集）
  cachedSelectionEdges = null
}

/**
 * 绘制动画虚线（每帧调用）
 * 经典 marching ants 效果：黑白短线条交替显示，整体沿边缘流动
 * 关键设计（用户明确要求）：
 *   1. 白色短线条和黑色短线条交替出现（不是双层描边，是沿同一路径黑白交替）
 *   2. 黑白线条随时间循环运动（产生"蚂蚁线"流动效果）
 * 实现原理：
 *   - 每个边缘像素根据 (x + y + offset) % period 决定画白还是画黑
 *   - offset 随时间递增，让黑白分界点沿边缘流动
 *   - 相邻边缘像素因 (x+y) 相近，会形成连续的黑白短线条段
 *   - 周期 period = 8（4 像素白 + 4 像素黑），形成短线条效果
 * @param ctx 画布上下文
 * @param edges 选区边缘像素列表（由 collectSelectionEdges 生成）
 */
function drawAnimatedAnts(ctx: CanvasRenderingContext2D, edges: { x: number; y: number }[]) {
  if (edges.length === 0) return
  // 时间偏移：每秒移动 16 像素，让"蚂蚁线"明显流动
  const elapsed = (performance.now() - antsAnimationStartTime) / 1000
  const period = ANTS_DASH_SIZE * 2  // 周期 = 12（6 像素白 + 6 像素黑）
  // offset 随时间递增，取模 period 保证循环
  // 用 Math.floor 让每个像素的相位是离散的（避免边缘像素之间颜色渐变）
  const offset = Math.floor(elapsed * 16) % period

  // 单次遍历，根据相位决定画白还是画黑（交替显示）
  // 用 fillRect 直接画 ANTS_PIXEL_SIZE×ANTS_PIXEL_SIZE 方块，比 stroke + setLineDash 更可靠
  // （setLineDash 对 1x1 矩形几乎无效，无法形成可见的短线条）
  for (const e of edges) {
    // (x + y + offset) % period 决定该像素属于白色段还是黑色段
    // 用 (e.x + e.y) 让斜对角方向的相邻边缘像素保持连续相位
    const phase = (e.x + e.y + offset) % period
    if (phase < ANTS_DASH_SIZE) {
      // 白色段（前 6 像素）
      ctx.fillStyle = '#ffffff'
    } else {
      // 黑色段（后 6 像素）
      ctx.fillStyle = '#000000'
    }
    // 画 2x2 像素方块（加大后更醒目）
    ctx.fillRect(e.x, e.y, ANTS_PIXEL_SIZE, ANTS_PIXEL_SIZE)
  }
}

/**
 * 更新预览：渲染流水线并生成 dataURL
 * 动画模式下，每次 updateFrameEditorPreview 会缓存渲染结果并重启动画
 */
function updateFrameEditorPreview() {
  const result = renderToCanvas()
  if (!result) return
  const c = frameEditorCanvas.value!
  // toDataURL 在 renderToCanvas 之后立即调用，此时 canvas 已 putImageData
  // RAF 尚未触发，因此 dataURL 不含动画虚线，下载/复制操作获得纯净图像
  frameEditorImage.value = c.toDataURL('image/png')
}

// 打开帧编辑器
// 烘焙模式：基底用 url（已处理图），第二次打开在第一次结果上操作
// 抠图参数回显到参数面板（供基于上次结果继续抠），但不自动重新应用
function openFrameEditor(i: number) {
  // 打开前清理可能残留的 window 级监听与拖拽状态（Bug 修复：防止上次关闭遗留的监听干扰本次交互）
  cleanupFrameEditorInputs()
  frameEditorIndex.value = i
  Object.assign(frameEditorParams, DEFAULT_FRAME_EDITOR_PARAMS)
  frameEditorErasedRegions.value = []
  frameEditorTool.value = 'none'
  frameEditorZoom.value = 1
  frameEditorDirty.value = false
  hasMatting.value = false
  lastMattingMode.value = 'flood'
  undoStack.value = [] // 切换帧时清空撤销栈
  // 切换帧时清空 OpenCV 抠图缓存（每帧需独立运行 OpenCV）
  clearOpenCVMattingCache()
  opencvEntrySnapshot = null // 切换帧时清空进入快照（不同帧的快照不能混用）

  // 烘焙模式：用 url（已处理图）作为基底，第二次打开在第一次结果上操作
  // originalUrl 保留用于"还原"功能
  const currentFrame = frames.value[i]
  frameEditorOriginalUrl.value = currentFrame?.originalUrl || currentFrame?.url || ''
  frameEditorImage.value = currentFrame?.url || ''

  // 恢复上次保存的抠图参数（仅回显到参数面板，不自动重新应用）
  // 基底仍是上面的 url（上次抠图结果），用户改动参数时才在其上继续抠
  const savedParams = currentFrame?.mattingParams
  if (savedParams) {
    const restored = { ...savedParams }
    // OpenCV 流程保存时 mode 被写成 'opencv'，其效果已烘焙进 url；
    // 若照原样恢复，渲染会走 opencv 分支（直接复制基底、不跑抠图算法），导致调参无反应
    if (restored.mode === 'opencv') restored.mode = 'flood'
    Object.assign(frameEditorParams, restored)
    // 上一行已把 opencv 归并为 flood，故此处只需排除 watermark
    if (restored.mode && restored.mode !== 'watermark') {
      lastMattingMode.value = restored.mode as MattingMode
    }
    // 恢复参数会触发 watch 把 hasMatting 置 true，这里压回 false：
    // 保持"效果已烘焙"语义，避免打开即用同样参数重复抠一遍而误伤主体
    hasMatting.value = false
  }

  // 只恢复水印擦除区域（手动擦除是叠加操作，不冲突）
  if (currentFrame?.erasedRegions && currentFrame.erasedRegions.length > 0) {
    frameEditorErasedRegions.value = currentFrame.erasedRegions.map(r => ({ ...r }))
  }

  frameEditorOpen.value = true
  nextTick(() => loadFrameEditorImage(frameEditorImage.value))
}

// 完全重置帧编辑器状态
function resetFrameEditor() {
  frameEditorOpen.value = false
  frameEditorIndex.value = 0
  frameEditorImage.value = ''
  frameEditorOriginalUrl.value = ''
  frameEditorOriginal.value = null
  Object.assign(frameEditorParams, DEFAULT_FRAME_EDITOR_PARAMS)
  frameEditorErasedRegions.value = []
  frameEditorTool.value = 'none'
  frameEditorSelecting.value = false
  frameEditorSelStart.x = 0; frameEditorSelStart.y = 0
  frameEditorSelEnd.x = 0; frameEditorSelEnd.y = 0
  frameEditorZoom.value = 1
  frameEditorDirty.value = false
  hasMatting.value = false
  lastMattingMode.value = 'flood'
  undoStack.value = [] // 重置时清空撤销栈
  clearOpenCVMattingCache() // 重置时清空 OpenCV 抠图缓存
  opencvEntrySnapshot = null // 重置时清空进入快照
}

async function loadFrameEditorImage(url: string) {
  if (!url) return
  const img = await loadImage(url)
  const c = frameEditorCanvas.value
  if (!c) return
  c.width = img.naturalWidth
  c.height = img.naturalHeight
  const ctx = c.getContext('2d')!
  ctx.drawImage(img, 0, 0)
  frameEditorOriginal.value = ctx.getImageData(0, 0, c.width, c.height)
  // 自动适配缩放：较大较高的帧图缩小到能完整显示在画布容器内，避免滚动条
  // 关键修复：之前 zoom 固定为 1，高帧图需要滚动才能看到底部
  await nextTick()
  autoFitFrameEditorZoom()
  updateFrameEditorPreview()
}

/**
 * 自动计算合适的缩放比例，让帧图完整显示在画布容器内（无需滚动条）
 * 仅缩小不放大（fit ≤ 1），用户可手动放大到更大
 * 与 CSS max-height: 60vh 保持一致，预留空间给上方工具栏和下方提示
 */
function autoFitFrameEditorZoom() {
  const c = frameEditorCanvas.value
  const wrap = frameEditorCanvasWrap.value
  if (!c || !wrap) return
  // 容器可用宽度（减去边框 2px）
  const availW = Math.max(50, wrap.clientWidth - 4)
  // 容器可用高度：与 CSS max-height 一致（60vh），减去边框
  const availH = Math.max(50, window.innerHeight * 0.6 - 4)
  const fitW = availW / c.width
  const fitH = availH / c.height
  const fit = Math.min(fitW, fitH)
  // 仅缩小不放大；范围 0.1 - 1
  frameEditorZoom.value = Math.max(0.1, Math.min(1, fit))
}

// 构建当前帧的有效抠图参数快照（水印模式下用 lastMattingMode 替换 mode）
// 关键：即使未启用抠图（hasMatting=false），只要有后处理参数，也返回有效参数
function buildEffectiveMattingParams(): MattingParams | null {
  const p = { ...frameEditorParams }
  if (p.mode === 'watermark') p.mode = lastMattingMode.value
  // 检查是否有任何后处理参数
  const hasPostProcess = (p.despill || 0) > 0
    || (p.colorSpread || 0) > 0
  if (!hasMatting.value && !hasPostProcess) return null
  // 未启用抠图但有后处理：用 watermark 模式跳过抠图算法
  if (!hasMatting.value) {
    p.mode = 'watermark'
  }
  return p
}

function saveFrameEditor() {
  const c = frameEditorCanvas.value
  if (!c || frameEditorIndex.value < 0) return
  const url = c.toDataURL('image/png')
  const updated = [...frames.value]

  // 保留 originalUrl：若不存在则用编辑前的原图 URL
  if (!updated[frameEditorIndex.value].originalUrl) {
    updated[frameEditorIndex.value] = { ...updated[frameEditorIndex.value], originalUrl: frameEditorOriginalUrl.value }
  }
  // 持久化当前帧的处理参数，供下次打开或"应用至全部"时恢复
  updated[frameEditorIndex.value] = {
    ...updated[frameEditorIndex.value],
    url,
    // 未改动参数时 buildEffectiveMattingParams 返回 null，用已保存参数兜底，避免历史参数丢失
    mattingParams: buildEffectiveMattingParams() || updated[frameEditorIndex.value].mattingParams,
    erasedRegions: frameEditorErasedRegions.value.map(r => ({ ...r })),
  }
  emit('update:modelValue', updated)

  // 烘焙模式：当前画布像素（已包含所有效果）作为新的基底
  // 下次编辑时在已处理图上操作，不会重复应用抠图
  frameEditorOriginal.value = c.getContext('2d')!.getImageData(0, 0, c.width, c.height)
  frameEditorImage.value = url
  frameEditorDirty.value = false

  // 保存成功视觉反馈
  savedFlash.value = true
  setTimeout(() => { savedFlash.value = false }, 1500)
  emit('toast', t('frameSaved'), 'success')
  emit('status', t('frameSaved'))
}

/**
 * 应用至所有选中帧：将当前帧的完整处理流水线（抠图参数 + 水印区域）应用到所有选中帧
 * 关键：使用当前帧已持久化的 mattingParams / erasedRegions，而非仅当前会话状态
 * 这样即使先抠图保存、再打开去水印，两次"应用至全部"也能叠加效果
 * 对每帧从其原始图开始，依次执行：抠图 → 水印擦除
 *
 * 选中规则：若有选中帧则只处理选中帧；若无选中则处理所有帧（除当前编辑帧）
 */
async function applyFrameEditorToAll() {
  emit('loading', true, t('processing'))

  const currentFrames = frames.value
  // 选中的帧索引；若无选中则应用到所有帧（除当前编辑帧），符合"应用至所有帧"的字面语义
  let selectedIndexes = currentFrames.map((f, i) => f.selected ? i : -1).filter(i => i >= 0)
  // 过滤掉当前编辑帧自身（避免重复处理）
  selectedIndexes = selectedIndexes.filter(i => i !== frameEditorIndex.value)
  if (!selectedIndexes.length) {
    // 没有选中其它帧：应用到所有帧（除当前编辑帧）
    selectedIndexes = currentFrames.map((_, i) => i).filter(i => i !== frameEditorIndex.value)
  }

  const updated = [...currentFrames]

  // 先保存当前帧的画布状态和处理参数到 updated 数组
  const editorCanvas = frameEditorCanvas.value
  if (editorCanvas && frameEditorIndex.value >= 0) {
    const currentUrl = editorCanvas.toDataURL('image/png')
    if (!updated[frameEditorIndex.value].originalUrl) {
      updated[frameEditorIndex.value] = { ...updated[frameEditorIndex.value], originalUrl: frameEditorOriginalUrl.value }
    }
    // 关键：buildEffectiveMattingParams() 在 hasMatting=false 时返回 null，
    // 不能用 null 覆盖帧已保存的 mattingParams，否则后续 fallback 取不到历史参数
    const effectiveParams = buildEffectiveMattingParams() || updated[frameEditorIndex.value].mattingParams
    updated[frameEditorIndex.value] = {
      ...updated[frameEditorIndex.value],
      url: currentUrl,
      mattingParams: effectiveParams,
      erasedRegions: frameEditorErasedRegions.value.map(r => ({ ...r })),
    }
  }

  // 取当前帧的完整流水线快照（抠图参数 + 水印区域）
  // 优先用 buildEffectiveMattingParams（当前编辑器状态），回退到帧已持久化的 mattingParams
  const currentSnapshot = updated[frameEditorIndex.value]
  let mattingParams = buildEffectiveMattingParams() || currentSnapshot?.mattingParams
  if (mattingParams) {
    mattingParams = { ...mattingParams }
  }
  const regions = currentSnapshot?.erasedRegions ? currentSnapshot.erasedRegions.map(r => ({ ...r })) : []

  // OpenCV 模式特殊处理：计算当前帧的"删除蒙版"，再应用到目标帧
  // OpenCV 工具（魔棒/画笔/橡皮等）的修改是像素位置相关的，无法用参数重建
  // 解决方案：对比"进入 opencv 模式时的快照"与"处理后画布"的 alpha 通道，
  //           找出仅被橡皮擦/选区删除的像素位置，将相同位置的像素在目标帧中也设为透明
  // 关键修复：之前用 originalUrl（原始图，未抠图）对比，导致抠图删除的背景也被标记为删除，
  //           应用到其他帧时误删角色中心。现在用 opencvEntrySnapshot（含抠图效果但不含橡皮擦操作）
  //           作为对比基准，只同步橡皮擦/选区的操作
  let opencvDeleteMask: Uint8Array | null = null  // 1=该位置像素需删除，0=保留
  let opencvMaskW = 0, opencvMaskH = 0
  if (mattingParams && mattingParams.mode === 'opencv' && editorCanvas) {
    // 获取当前帧处理后的画布像素（含抠图 + 橡皮擦/选区操作）
    const processedData = editorCanvas.getContext('2d')!.getImageData(0, 0, editorCanvas.width, editorCanvas.height)
    // 用进入 opencv 模式时的快照作为对比基准（含抠图效果，不含橡皮擦/选区操作）
    // 对比快照与当前画布，只标记橡皮擦/选区删除的像素，不会误标记抠图删除的背景
    if (opencvEntrySnapshot &&
        opencvEntrySnapshot.width === processedData.width &&
        opencvEntrySnapshot.height === processedData.height) {
      opencvMaskW = processedData.width
      opencvMaskH = processedData.height
      opencvDeleteMask = new Uint8Array(opencvMaskW * opencvMaskH)
      const entryPixels = opencvEntrySnapshot.data
      const procPixels = processedData.data
      for (let p = 0; p < opencvMaskW * opencvMaskH; p++) {
        const j = p * 4
        // 快照不透明但处理后变透明 → 该位置被橡皮擦/选区删除
        if (entryPixels[j + 3] > 0 && procPixels[j + 3] === 0) {
          opencvDeleteMask[p] = 1
        }
      }
    }
  }

  // 对所有目标帧应用完整流水线
  for (const i of selectedIndexes) {
    // 烘焙模式：用 url（已处理图）作为基底，效果可叠加
    // 若帧未处理过（无 originalUrl），则用 url（原图）
    const baseUrl = updated[i].url
    const img = await loadImage(baseUrl)
    const c = document.createElement('canvas')
    c.width = img.naturalWidth
    c.height = img.naturalHeight
    const ctx = c.getContext('2d')!
    ctx.drawImage(img, 0, 0)
    const orig = ctx.getImageData(0, 0, c.width, c.height)

    // 第一步：抠图（若当前帧已启用抠图）
    let result: ImageData
    if (mattingParams) {
      // OpenCV 模式：应用删除蒙版（将当前帧中被 OpenCV 删除的像素位置在目标帧中也设为透明）
      // 关键修复：目标帧的主体位置可能与当前帧不同，无条件同步会误删目标帧主体中心
      //   改进：只删除目标帧中"不透明且与当前帧进入 OpenCV 模式时该位置颜色相似"的像素
      //   这样可以避免误删目标帧的主体（主体颜色与当前帧边缘残留颜色不同）
      if (mattingParams.mode === 'opencv') {
        result = new ImageData(new Uint8ClampedArray(orig.data), orig.width, orig.height)
        if (opencvDeleteMask && orig.width === opencvMaskW && orig.height === opencvMaskH
            && opencvEntrySnapshot) {
          const data = result.data
          const entryPixels = opencvEntrySnapshot.data
          // 颜色相似度阈值：RGB 距离小于 60 视为相同内容（如同为绿幕背景或同为边缘残留）
          const COLOR_DIST_THRESHOLD = 60
          for (let p = 0; p < opencvDeleteMask.length; p++) {
            if (!opencvDeleteMask[p]) continue
            const j = p * 4
            // 只删除目标帧中不透明的像素（透明像素无需删除）
            if (data[j + 3] === 0) continue
            // 颜色相似性检查：目标帧该位置颜色与当前帧进入 OpenCV 模式时该位置颜色对比
            // 若颜色差异大（如目标帧该位置是主体，当前帧该位置是背景），不删除，避免误删主体
            const er = entryPixels[j], eg = entryPixels[j + 1], eb = entryPixels[j + 2]
            const tr = data[j], tg = data[j + 1], tb = data[j + 2]
            const colorDist = Math.sqrt((er - tr) ** 2 + (eg - tg) ** 2 + (eb - tb) ** 2)
            if (colorDist < COLOR_DIST_THRESHOLD) {
              data[j + 3] = 0  // 颜色相似 → 相同内容，同步删除
            }
          }
        }
      } else {
        result = applyMattingParams(orig, mattingParams)
      }
    } else {
      result = new ImageData(new Uint8ClampedArray(orig.data), orig.width, orig.height)
    }

    // 第二步：水印区域擦除
    if (regions.length > 0) {
      const data = result.data
      for (const r of regions) {
        for (let py = r.y; py < Math.min(r.y + r.h, result.height); py++) {
          for (let px = r.x; px < Math.min(r.x + r.w, result.width); px++) {
            const idx = (py * result.width + px) * 4
            data[idx + 3] = 0
          }
        }
      }
    }

    ctx.putImageData(result, 0, 0)

    // 保留 originalUrl（首次处理时记录原始图URL），并同步当前帧的处理参数到目标帧
    const prevOriginalUrl = updated[i].originalUrl || baseUrl
    updated[i] = {
      ...updated[i],
      originalUrl: prevOriginalUrl,
      url: c.toDataURL('image/png'),
      mattingParams: mattingParams ? { ...mattingParams } : null,
      erasedRegions: regions.map(r => ({ ...r })),
    }
  }

  // 一次性 emit 更新
  emit('update:modelValue', updated)

  // 同步编辑器内部状态
  frameEditorDirty.value = false
  savedFlash.value = true
  setTimeout(() => { savedFlash.value = false }, 1500)

  emit('loading', false)
  emit('toast', t('allFramesApplied'), 'success')
  emit('status', t('allFramesApplied'))
}

/**
 * 清理帧编辑器所有 window 级输入监听与拖拽/绘制状态
 * 在关闭 / 卸载 / 重开时调用，防止残留监听与状态干扰重开后的 UI 交互
 * 关键修复：之前关闭时若存在未正常结束的拖拽（平移/框选/OpenCV 工具），
 *   window 监听残留会导致重开帧编辑器后控件交互异常（如模式下拉框点击无反应），切窗后因焦点重置才恢复
 */
function cleanupFrameEditorInputs() {
  // 移除平移拖拽监听
  window.removeEventListener('mousemove', onPanMouseMove)
  window.removeEventListener('mouseup', onPanMouseUp)
  // 移除手动框选监听
  window.removeEventListener('mousemove', onWindowMouseMove)
  window.removeEventListener('mouseup', onWindowMouseUp)
  // 移除 OpenCV 工具监听
  window.removeEventListener('mousemove', onOpenCVWindowMouseMove)
  window.removeEventListener('mouseup', onOpenCVWindowMouseUp)
  // 复位所有拖拽/绘制状态
  panning.value = false
  frameEditorSelecting.value = false
  opencvIsDrawing = false
  opencvLastPoint = null
  opencvPendingPoint = null
  opencvQuickSelectLastPoint = null
}

async function closeFrameEditor() {
  if (frameEditorDirty.value) {
    const ok = window.confirm(t('unsavedChanges'))
    if (!ok) return
  }
  // 关闭时清理所有 window 级监听与拖拽状态（修复残留监听导致重开后 UI 交互异常）
  cleanupFrameEditorInputs()
  // 关闭时清空选区（需求：每次关闭帧编辑器都清空选区）
  clearOpenCVSelection()
  // 关闭时停止 marching ants 动画
  stopAntsAnimation()
  frameEditorOpen.value = false
}

async function restoreFrameEditor() {
  if (!frameEditorOriginalUrl.value || frameEditorIndex.value < 0) return
  const updated = [...frames.value]
  // 还原时清空该帧的处理参数元数据
  updated[frameEditorIndex.value] = {
    ...updated[frameEditorIndex.value],
    url: frameEditorOriginalUrl.value,
    mattingParams: null,
    erasedRegions: [],
  }
  emit('update:modelValue', updated)
  frameEditorImage.value = frameEditorOriginalUrl.value
  // 还原时清空水印区域和抠图状态
  frameEditorErasedRegions.value = []
  hasMatting.value = false
  Object.assign(frameEditorParams, DEFAULT_FRAME_EDITOR_PARAMS)
  clearOpenCVMattingCache() // 还原时清空 OpenCV 抠图缓存
  opencvEntrySnapshot = null // 还原时清空进入快照
  const img = await loadImage(frameEditorOriginalUrl.value)
  const c = frameEditorCanvas.value
  if (!c) return
  c.width = img.naturalWidth
  c.height = img.naturalHeight
  const ctx = c.getContext('2d')!
  ctx.drawImage(img, 0, 0)
  frameEditorOriginal.value = ctx.getImageData(0, 0, c.width, c.height)
  updateFrameEditorPreview()
  emit('status', t('frameRestored'))
}

async function restoreAllFrames() {
  emit('loading', true, t('processing'))
  // 还原所有帧至原图，并清空处理参数元数据
  const updated = frames.value.map(f => f.originalUrl
    ? { ...f, url: f.originalUrl, mattingParams: null, erasedRegions: [] }
    : { ...f, mattingParams: null, erasedRegions: [] }
  )
  emit('update:modelValue', updated)
  emit('loading', false)
  emit('status', t('allFramesRestored'))
  // 直接还原编辑器内部状态，不调用 restoreFrameEditor（它会用旧 props 重新 emit，覆盖上面的正确更新）
  if (frameEditorOpen.value && frameEditorIndex.value >= 0 && frameEditorIndex.value < updated.length) {
    const restoredFrame = updated[frameEditorIndex.value]
    // 使用还原后的帧 URL 更新编辑器画布
    frameEditorImage.value = restoredFrame.url
    frameEditorErasedRegions.value = []
    hasMatting.value = false
    Object.assign(frameEditorParams, DEFAULT_FRAME_EDITOR_PARAMS)
    clearOpenCVMattingCache() // 还原所有帧时清空 OpenCV 抠图缓存
    opencvEntrySnapshot = null // 还原所有帧时清空进入快照
    frameEditorDirty.value = false
    try {
      const img = await loadImage(restoredFrame.url)
      const c = frameEditorCanvas.value
      if (c) {
        c.width = img.naturalWidth
        c.height = img.naturalHeight
        const ctx = c.getContext('2d')!
        ctx.drawImage(img, 0, 0)
        frameEditorOriginal.value = ctx.getImageData(0, 0, c.width, c.height)
        updateFrameEditorPreview()
      }
    } catch { /* 忽略图片加载错误 */ }
  }
}

function onFrameEditorWheel(e: WheelEvent, key?: 'tolerance' | 'feather' | 'edge' | 'despill' | 'colorSpread') {
  if (key) {
    const delta = e.deltaY > 0 ? -1 : 1
    if (key === 'tolerance') frameEditorParams.tolerance = Math.max(0, Math.min(120, frameEditorParams.tolerance + delta))
    else if (key === 'feather') frameEditorParams.feather = Math.max(0, Math.min(20, frameEditorParams.feather + delta))
    else if (key === 'edge') frameEditorParams.edge = Math.max(-10, Math.min(10, frameEditorParams.edge + delta))
    else if (key === 'despill') frameEditorParams.despill = Math.max(0, Math.min(10, frameEditorParams.despill + delta))
    else if (key === 'colorSpread') frameEditorParams.colorSpread = Math.max(0, Math.min(100, frameEditorParams.colorSpread + delta))
    return
  }
  // 画布滚轮缩放（纯滚轮，无需 Alt）
  // 最小 1（不能小于 fit 模式），最大 10
  e.preventDefault()
  const oldZoom = frameEditorZoom.value
  const factor = e.deltaY > 0 ? 0.9 : 1.1
  const newZoom = Math.max(1, Math.min(10, oldZoom * factor))
  frameEditorZoom.value = newZoom
}

function frameEditorEyedropper(e: MouseEvent) {
  const c = frameEditorCanvas.value
  if (!c || !frameEditorOriginal.value) return
  const r = c.getBoundingClientRect()
  const x = Math.floor((e.clientX - r.left) * (c.width / r.width))
  const y = Math.floor((e.clientY - r.top) * (c.height / r.height))
  // 读取当前画布像素（而非 frameEditorOriginal），这样在 OpenCV 模式下能取到已处理后的颜色
  const ctx = c.getContext('2d')!
  const px = ctx.getImageData(x, y, 1, 1).data
  const hex = '#' + [px[0], px[1], px[2]].map(v => v.toString(16).padStart(2, '0')).join('')
  // 抠图 key 色同步更新
  frameEditorParams.key = hex
  // 画笔颜色同步更新（OpenCV 模式下画笔用 opencvPaintColor）
  // 关键修复：之前吸管只改 key 色，不改画笔颜色，导致画笔颜色无法用吸管修改
  opencvPaintColor.value = hex
  emit('status', '已吸取颜色：' + hex)
}

function frameEditorPrev() {
  // 仅当用户编辑过当前帧时才保存，避免误触发保存提示
  if (frameEditorIndex.value > 0) { if (frameEditorDirty.value) saveFrameEditor(); openFrameEditor(frameEditorIndex.value - 1) }
}

function frameEditorNext() {
  if (frameEditorIndex.value < frameEditorMax.value - 1) { if (frameEditorDirty.value) saveFrameEditor(); openFrameEditor(frameEditorIndex.value + 1) }
}

function copyFrameDataUrl() {
  if (frameEditorImage.value) {
    navigator.clipboard.writeText(frameEditorImage.value).catch(() => {})
    emit('status', 'Data URL copied')
  }
}

/**
 * 模式切换：不再重置抠图参数，只切换工具
 * 水印模式下保留之前的抠图参数，通过 lastMattingMode 确保抠图效果不丢失
 * 自由画布模式：初始化空蒙版（所有算法已用纯 JS 实现，无需加载 opencv.js）
 */
function onFrameEditorModeChange() {
  // 推入撤销快照，记录模式切换前的状态
  pushUndoSnapshot()
  frameEditorDirty.value = true
  const newMode = frameEditorParams.mode
  // 离开自由画布模式时，自动烘焙自由画布操作结果到帧（避免橡皮擦/画笔修改丢失）
  // 关键修复：之前切换模式会 clearOpenCVMattingCache，导致自由画布的橡皮擦/画笔操作全部丢失
  //   现在在清空缓存前，把当前画布状态（含自由画布操作）烘焙到 frameEditorOriginal 并更新帧 url
  if (newMode !== 'opencv' && opencvMattingCache) {
    bakeOpenCVResultToFrame()
  }
  // 切换模式时清空 OpenCV 抠图缓存，避免不同模式缓存互相干扰
  if (newMode !== 'opencv') {
    clearOpenCVMattingCache()
  }
  if (newMode === 'opencv') {
    // 进入自由画布模式：重置工具为魔棒（避免上次工具状态残留，UI 与实际不一致）
    opencvTool.value = 'magic-wand'
    // 强制 OpenCVMatting 组件重新挂载，重置内部 currentTool 状态
    opencvCvKey.value++
    // 重新应用当前抠图参数生成基底，确保继承抠图效果
    // 关键修复：之前读取画布像素，但 watch 是 async，画布可能还未更新为最新渲染结果
    //   导致读取到的是旧状态（如原图），切换后丢失抠图效果
    //   现在直接用 lastMattingMode 构建有效参数，重新应用抠图生成基底，不依赖画布像素时机
    const orig = frameEditorOriginal.value
    if (orig) {
      // 构建切换前的有效抠图参数（用 lastMattingMode 替换 mode，因为 frameEditorParams.mode 已变为 opencv）
      const prevParams: MattingParams = { ...frameEditorParams, mode: lastMattingMode.value }
      let base: ImageData
      if (hasMatting.value || (frameEditorParams.despill || 0) > 0 || (frameEditorParams.colorSpread || 0) > 0) {
        // 已启用抠图或有后处理：重新应用抠图参数生成基底
        base = applyMattingParams(orig, prevParams)
        // 应用水印区域擦除（叠加在抠图结果上）
        if (frameEditorErasedRegions.value.length > 0) {
          const data = base.data
          for (const r of frameEditorErasedRegions.value) {
            for (let py = r.y; py < Math.min(r.y + r.h, base.height); py++) {
              for (let px = r.x; px < Math.min(r.x + r.w, base.width); px++) {
                const idx = (py * base.width + px) * 4
                data[idx + 3] = 0
              }
            }
          }
        }
      } else {
        // 未启用抠图：直接用原图作为基底
        base = new ImageData(new Uint8ClampedArray(orig.data), orig.width, orig.height)
      }
      opencvMattingCache = base
      // 保存进入快照（深拷贝）：用于 applyFrameEditorToAll 计算"仅橡皮擦/选区删除的像素"
      opencvEntrySnapshot = new ImageData(new Uint8ClampedArray(base.data), base.width, base.height)
    }
    // 初始化空蒙版（纯 JS 实现，无需加载 opencv.js）
    ensureOpenCVMask()
    frameEditorTool.value = 'none'
    hasMatting.value = true
  } else if (newMode === 'watermark') {
    // 切换到水印模式：不修改抠图参数，只切换为手动框选工具
    frameEditorTool.value = 'manual'
  } else {
    // 切换到抠图模式：标记已启用抠图，记录模式
    frameEditorTool.value = 'none'
    hasMatting.value = true
    lastMattingMode.value = newMode as MattingMode
  }
  updateFrameEditorPreview()
}

/**
 * 将鼠标坐标转换为画布内部坐标，并 clamp 到画布边界内
 * 确保鼠标移出画布时仍能框选边缘区域
 */
function frameEditorCanvasPos(e: MouseEvent) {
  const c = frameEditorCanvas.value; if (!c) return { x: 0, y: 0 }
  const rect = c.getBoundingClientRect()
  const scaleX = c.width / rect.width
  const scaleY = c.height / rect.height
  const rawX = (e.clientX - rect.left) * scaleX
  const rawY = (e.clientY - rect.top) * scaleY
  // clamp 到画布有效像素范围 [0, width-1] / [0, height-1]
  // 关键修复：之前用 c.width/c.height 作为上限，导致坐标可能等于 width/height（越界），
  // opencvFloodFillSelect 的边界检查 cx >= w 会返回 null，选区工具静默失败
  return {
    x: Math.max(0, Math.min(rawX, c.width - 1)),
    y: Math.max(0, Math.min(rawY, c.height - 1))
  }
}

/**
 * 鼠标按下：右键=拖动平移画布；左键=框选（手动模式）或吸管（吸管模式）或 OpenCV 工具（opencv 模式）
 */
function frameEditorCanvasMouseDown(e: MouseEvent) {
  // 右键：启动画布平移拖拽（放大后拖动画布查看不同区域）
  if (e.button === 2) {
    e.preventDefault()
    const wrap = frameEditorCanvasWrap.value
    if (!wrap) return
    panning.value = true
    panStartX = e.clientX; panStartY = e.clientY
    panScrollLeft = wrap.scrollLeft; panScrollTop = wrap.scrollTop
    window.addEventListener('mousemove', onPanMouseMove)
    window.addEventListener('mouseup', onPanMouseUp)
    return
  }
  // OpenCV 模式：使用 OpenCV 工具处理
  if (frameEditorParams.mode === 'opencv') {
    onOpenCVCanvasMouseDown(e)
    return
  }
  if (frameEditorTool.value !== 'manual') { frameEditorEyedropper(e); return }
  const pos = frameEditorCanvasPos(e)
  frameEditorSelStart.x = pos.x; frameEditorSelStart.y = pos.y
  frameEditorSelEnd.x = pos.x; frameEditorSelEnd.y = pos.y
  frameEditorSelecting.value = true
  // 挂载 window 级监听，鼠标移出画布也能继续拖拽
  window.addEventListener('mousemove', onWindowMouseMove)
  window.addEventListener('mouseup', onWindowMouseUp)
}

/** 右键平移拖拽中：移动滚动条 */
function onPanMouseMove(e: MouseEvent) {
  if (!panning.value) return
  const wrap = frameEditorCanvasWrap.value
  if (!wrap) return
  // 鼠标移动方向反向即为画布滚动方向（自然拖拽手感）
  wrap.scrollLeft = panScrollLeft - (e.clientX - panStartX)
  wrap.scrollTop = panScrollTop - (e.clientY - panStartY)
}

/** 右键平移结束 */
function onPanMouseUp() {
  panning.value = false
  window.removeEventListener('mousemove', onPanMouseMove)
  window.removeEventListener('mouseup', onPanMouseUp)
}

/** window 级 mousemove：框选拖拽中 */
function onWindowMouseMove(e: MouseEvent) {
  if (!frameEditorSelecting.value) return
  const pos = frameEditorCanvasPos(e)
  frameEditorSelEnd.x = pos.x; frameEditorSelEnd.y = pos.y
  drawFrameEditorSelection()
}

/** window 级 mouseup：结束框选 */
function onWindowMouseUp() {
  if (!frameEditorSelecting.value) return
  frameEditorSelecting.value = false
  window.removeEventListener('mousemove', onWindowMouseMove)
  window.removeEventListener('mouseup', onWindowMouseUp)
  applyManualSelection()
}

/**
 * 绘制框选预览：先渲染流水线结果，再叠加选框
 */
function drawFrameEditorSelection() {
  const c = frameEditorCanvas.value
  if (!c) return
  // 先渲染当前流水线状态（抠图 + 已有水印区域）
  renderToCanvas()
  // 再叠加当前选框
  const ctx = c.getContext('2d')!
  const x = Math.min(frameEditorSelStart.x, frameEditorSelEnd.x)
  const y = Math.min(frameEditorSelStart.y, frameEditorSelEnd.y)
  const w = Math.abs(frameEditorSelEnd.x - frameEditorSelStart.x)
  const h = Math.abs(frameEditorSelEnd.y - frameEditorSelStart.y)
  if (w < 1 || h < 1) return
  ctx.save()
  ctx.strokeStyle = '#00d4aa'
  ctx.fillStyle = 'rgba(0, 212, 170, 0.15)'
  ctx.lineWidth = 1
  ctx.setLineDash([4, 4])
  ctx.strokeRect(x, y, w, h)
  ctx.fillRect(x, y, w, h)
  ctx.restore()
}

/**
 * 应用手动框选：将选区添加到水印区域列表，重新渲染流水线
 * 不直接修改 frameEditorOriginal，保持基底数据不变
 */
function applyManualSelection() {
  const orig = frameEditorOriginal.value
  if (!orig) return
  const x = Math.floor(Math.min(frameEditorSelStart.x, frameEditorSelEnd.x))
  const y = Math.floor(Math.min(frameEditorSelStart.y, frameEditorSelEnd.y))
  const w = Math.floor(Math.abs(frameEditorSelEnd.x - frameEditorSelStart.x))
  const h = Math.floor(Math.abs(frameEditorSelEnd.y - frameEditorSelStart.y))
  if (w < 2 || h < 2) return
  // 推入撤销快照，记录添加水印区域前的状态
  pushUndoSnapshot()
  // 添加到水印区域列表，由流水线统一处理
  frameEditorErasedRegions.value.push({ x, y, w, h })
  // 重新渲染流水线（抠图 + 所有水印区域）
  updateFrameEditorPreview()
  frameEditorDirty.value = true
}

// Ctrl+Z 键盘监听：OpenCV 模式下撤销 OpenCV 操作栈，其他模式撤销常规编辑栈
// Ctrl+D：清空选区（OpenCV 模式下）
// Del 键：OpenCV 模式下删除选区内容
function onKeydown(e: KeyboardEvent) {
  if (!frameEditorOpen.value) return
  if ((e.ctrlKey || e.metaKey) && e.key === 'z' && !e.shiftKey) {
    e.preventDefault()
    // OpenCV 模式下撤销 OpenCV 操作栈
    if (frameEditorParams.mode === 'opencv') {
      undoOpenCV()
    } else {
      undo()
    }
    return
  }
  // Ctrl+D：清空选区（需求：增加 Ctrl+D 清空选区快捷键）
  // 非 opencv 模式无选区，无副作用；preventDefault 防止浏览器默认"收藏"行为
  if ((e.ctrlKey || e.metaKey) && (e.key === 'd' || e.key === 'D')) {
    e.preventDefault()
    if (frameEditorParams.mode === 'opencv') {
      clearOpenCVSelection()
    }
    return
  }
  // OpenCV 模式下删除选区内容
  // 关键修复：移除 !e.altKey 判断
  // 之前 Alt+点击减少选区后，Alt 键可能还处于按下状态，按 Del 时 !e.altKey 为 false
  // 导致删除失效。现在 Del/Backspace 在任何情况下都触发删除
  // 仅保留 Del/Backspace，移除 X 键
  if (frameEditorParams.mode === 'opencv' &&
      (e.key === 'Delete' || e.key === 'Backspace')) {
    e.preventDefault()
    deleteOpenCVSelection()
  }
}

onMounted(() => {
  window.addEventListener('keydown', onKeydown)
})
onUnmounted(() => {
  window.removeEventListener('keydown', onKeydown)
  // 清理所有 window 级拖拽/绘制监听（平移/框选/OpenCV 工具），复位拖拽状态
  cleanupFrameEditorInputs()
  // 停止 marching ants 动画（避免组件卸载后 RAF 仍在运行）
  stopAntsAnimation()
  // 清理 OpenCV script 标签
  if (cvScript) {
    cvScript.onload = null
    cvScript.onerror = null
    cvScript.remove()
    cvScript = null
  }
})

// 监听参数变化：用户调整抠图参数时标记已启用抠图
watch(frameEditorParams, () => {
  if (frameEditorParams.mode !== 'watermark' && frameEditorParams.mode !== 'opencv') {
    hasMatting.value = true
    lastMattingMode.value = frameEditorParams.mode as MattingMode
  }
}, { deep: true, flush: 'sync' })

// 监听参数变化：重新渲染预览
watch(frameEditorParams, updateFrameEditorPreview, { deep: true })

// 暴露打开/重置方法给父组件
defineExpose({ openFrameEditor, resetFrameEditor })
</script>

<template>
  <Teleport to="body">
    <div v-if="frameEditorOpen" class="fixed inset-0 bg-black/75 z-[100] flex items-center justify-center" @click.self="closeFrameEditor">
      <div class="bg-af-surface border border-af-rule rounded-lg p-5 max-w-[96vw] max-h-[96vh] flex flex-col overflow-auto">
        <div class="w-full flex items-center justify-between mb-3.5">
          <div class="text-base font-bold">{{ t('frameEditor') }} #{{ frameEditorIndex + 1 }}</div>
          <button class="w-11 h-11 rounded-md text-af-muted hover:text-af-ink hover:bg-af-surface-hover text-2xl flex items-center justify-center" @click="closeFrameEditor">&times;</button>
        </div>
        <div class="flex items-center gap-4 mb-3">
          <button class="btn-secondary btn-sm" :disabled="frameEditorIndex <= 0" @click="frameEditorPrev">&larr; {{ t('previous') }}</button>
          <span class="text-xs text-af-muted">{{ t('frameSize') }}: {{ frameEditorSize }}</span>
          <button class="btn-secondary btn-sm" :disabled="frameEditorIndex >= frameEditorMax - 1" @click="frameEditorNext">{{ t('next') }} &rarr;</button>
          <span class="text-[11px] text-af-muted ml-2 px-2 py-0.5 rounded bg-af-bg border border-af-rule">{{ t('undoHint') }}</span>
        </div>
        <div class="flex gap-3 flex-wrap">
          <div class="flex-1 min-w-[260px] flex flex-col items-center">
            <div class="flex items-center gap-3 mb-3">
              <label class="text-xs text-af-muted">{{ t('zoom') }}:</label>
              <input v-model.number="frameEditorZoom" type="range" min="1" max="10" step="0.1" class="flex-1 accent-af-accent h-1" style="width:200px">
              <span class="slider-value">{{ frameEditorZoom.toFixed(1) }}x</span>
            </div>
            <div ref="frameEditorCanvasWrap" class="overflow-hidden border border-af-rule rounded-lg relative flex items-center justify-center" style="width:100%; max-width:100%; max-height:60vh;">
              <canvas ref="frameEditorCanvas" class="image-pixelated block" :class="panning ? 'cursor-grabbing' : (frameEditorTool === 'manual' ? 'cursor-crosshair' : (frameEditorParams.mode === 'opencv' ? 'cursor-crosshair' : 'cursor-default'))" :style="{ maxWidth: '100%', maxHeight: '100%', width: 'auto', height: 'auto', objectFit: 'contain', transform: `scale(${frameEditorZoom})`, transformOrigin: 'center center', cursor: brushCursorStyle || undefined }" @mousedown="frameEditorCanvasMouseDown" @contextmenu.prevent @wheel="onFrameEditorWheel" />
            </div>
            <div class="text-[11px] text-af-muted mt-2">{{ frameEditorTool === 'manual' ? t('watermarkSelectHint') : (frameEditorParams.mode === 'opencv' ? 'OpenCV 工具：左键操作 · Shift 增加 · Alt 减少 · Del 删除 · Ctrl+Z 撤销 · 滚轮缩放' : (t('eyedropperHint') + ' · 滚轮缩放')) }}</div>
          </div>
          <div class="w-[230px] shrink-0 bg-af-bg border border-af-rule rounded-lg p-3.5 overflow-y-auto" style="max-height: 85vh;">
            <div class="panel-title">{{ t('mattingMode') }}</div>
            <select v-model="frameEditorParams.mode" class="form-select mb-3 py-2.5" @change="onFrameEditorModeChange">
              <option value="flood">{{ t('mattingFlood') }}</option>
              <option value="global">{{ t('mattingGlobal') }}</option>
              <option value="smart">{{ t('mattingSmart') }}</option>
              <option value="watermark">{{ t('watermark') }}</option>
              <option value="opencv">{{ t('freeCanvas') }}</option>
            </select>
            <!-- 自由画布区块：仅在 opencv 模式下显示，工具栏控制器模式 -->
            <div v-if="frameEditorParams.mode === 'opencv'" class="mb-3 p-2.5 rounded-md border border-af-rule bg-af-bg">
              <div class="text-[11px] text-af-muted mb-2 leading-relaxed">
                {{ t('freeCanvasDesc') }}<br>
                快捷键：Shift 增加选区 · Alt 减少选区 · X/Del 删除选区 · Ctrl+Z 撤销
              </div>
              <OpenCVMatting
                :key="opencvCvKey"
                :cv-ready="cvReady"
                :cv-loading="cvLoading"
                :cv-error="cvError"
                @tool-change="opencvTool = $event"
                @params-change="opencvTolerance = $event.tolerance; opencvBrushSize = $event.brushSize; opencvPaintColor = $event.paintColor"
                @apply="onOpenCVApply"
                @reset="onOpenCVReset"
                @delete-selection="deleteOpenCVSelection"
                @retry-load="loadCv"
              />
            </div>
            <div class="text-[11px] text-af-muted mt-2">{{ frameEditorTool === 'manual' ? t('watermarkSelectHint') : (frameEditorParams.mode === 'opencv' ? 'OpenCV 工具：左键操作 · Shift 增加 · Alt 减少 · X/Del 删除 · Ctrl+Z 撤销 · Alt+滚轮缩放' : t('eyedropperHint')) }}</div>
            <!-- 抠图参数：OpenCV 模式下隐藏（OpenCV 使用独立工具，不需要 key 色/容差/羽化/边缘等参数） -->
            <!-- OpenCV 模式下也不再显示亮度/对比度/饱和度（用户反馈无用，自由画布工具已足够） -->
            <template v-if="frameEditorParams.mode !== 'opencv'">
              <div class="form-group"><label class="form-label">{{ t('keyColor') }}</label><div class="flex items-center gap-2"><input v-model="frameEditorParams.key" type="color" class="w-10 h-10 rounded-md border-0 cursor-pointer bg-transparent" @pointerdown="pushUndoSnapshot"><span class="font-mono text-[12px] text-af-muted">{{ frameEditorParams.key }}</span></div></div>
              <div class="form-group"><label class="form-label">{{ t('tolerance') }} {{ frameEditorParams.tolerance }}</label><input v-model.number="frameEditorParams.tolerance" type="range" min="0" max="120" class="w-full accent-af-accent h-1" @pointerdown="pushUndoSnapshot" @wheel.prevent="onFrameEditorWheel($event, 'tolerance')"></div>
              <div class="form-group"><label class="form-label">{{ t('feather') }} {{ frameEditorParams.feather }}</label><input v-model.number="frameEditorParams.feather" type="range" min="0" max="20" class="w-full accent-af-accent h-1" @pointerdown="pushUndoSnapshot" @wheel.prevent="onFrameEditorWheel($event, 'feather')"></div>
              <div class="form-group"><label class="form-label">{{ t('edgeErosion') }} {{ frameEditorParams.edge }}</label><input v-model.number="frameEditorParams.edge" type="range" min="-10" max="10" class="w-full accent-af-accent h-1" @pointerdown="pushUndoSnapshot" @wheel.prevent="onFrameEditorWheel($event, 'edge')"></div>
              <div class="form-group"><label class="form-label">{{ t('despill') }} {{ frameEditorParams.despill }}</label><input v-model.number="frameEditorParams.despill" type="range" min="0" max="10" class="w-full accent-af-accent h-1" @pointerdown="pushUndoSnapshot" @wheel.prevent="onFrameEditorWheel($event, 'despill')"></div>
              <div class="form-group"><label class="form-label">{{ t('colorSpread') }} {{ frameEditorParams.colorSpread }}</label><input v-model.number="frameEditorParams.colorSpread" type="range" min="0" max="100" class="w-full accent-af-accent h-1" @pointerdown="pushUndoSnapshot" @wheel.prevent="onFrameEditorWheel($event, 'colorSpread')"></div>
              <div v-if="frameEditorParams.mode === 'smart'" class="form-group"><label class="form-label">{{ t('clusters') }}</label><input v-model.number="frameEditorParams.clusters" type="number" min="2" max="16" class="form-input"></div>
              <div class="form-group"><label class="form-label">{{ t('brightness') }} {{ frameEditorParams.brightness }}</label><input v-model.number="frameEditorParams.brightness" type="range" min="-100" max="100" class="w-full accent-af-accent h-1" @pointerdown="pushUndoSnapshot"></div>
              <div class="form-group"><label class="form-label">{{ t('contrast') }} {{ frameEditorParams.contrast }}</label><input v-model.number="frameEditorParams.contrast" type="range" min="-100" max="100" class="w-full accent-af-accent h-1" @pointerdown="pushUndoSnapshot"></div>
              <div class="form-group"><label class="form-label">{{ t('saturation') }} {{ frameEditorParams.saturation }}</label><input v-model.number="frameEditorParams.saturation" type="range" min="-100" max="100" class="w-full accent-af-accent h-1" @pointerdown="pushUndoSnapshot"></div>
            </template>
            <!-- OpenCV 模式下不显示任何参数（用户反馈无用，工具栏已包含所有操作） -->
            <div class="flex flex-col gap-2 mt-3">
              <button class="btn-primary btn-sm" :class="savedFlash ? 'saved-flash' : ''" @click="saveFrameEditor">{{ savedFlash ? '✓ ' + t('frameSaved') : t('saveFrame') }}</button>
              <button class="btn-secondary btn-sm" @click="applyFrameEditorToAll">{{ t('applyToAll') }}</button>
              <button class="btn-secondary btn-sm" @click="copyFrameDataUrl">{{ t('copyDataUrl') }}</button>
              <button class="btn-secondary btn-sm" @click="downloadUrl(frameEditorImage, 'frame_'+(frameEditorIndex+1)+'.png')">{{ t('download') }}</button>
              <button class="btn-secondary btn-sm" @click="restoreFrameEditor">{{ t('restoreFrame') }}</button>
              <button class="btn-secondary btn-sm" @click="restoreAllFrames">{{ t('restoreAllFrames') }}</button>
              <button class="btn-secondary btn-sm" @click="closeFrameEditor">{{ t('close') }}</button>
            </div>
          </div>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.btn-primary { @apply inline-flex items-center justify-center gap-1.5 px-3.5 py-1.5 rounded-md text-sm font-medium bg-af-accent text-black border border-af-accent hover:brightness-110 transition-all disabled:opacity-60; }
.btn-secondary { @apply inline-flex items-center justify-center gap-1.5 px-3.5 py-1.5 rounded-md text-sm font-medium bg-af-surface-hover text-af-ink border border-af-rule hover:border-af-muted transition-all; }
.btn-sm { @apply px-2.5 py-1 text-xs; }
.form-group { @apply mb-3 flex-1 min-w-[120px]; }
.form-label { @apply block text-xs font-medium text-af-muted mb-1.5; }
.form-input { @apply w-full bg-af-bg border border-af-rule rounded-md py-1.5 px-2.5 text-af-ink text-sm outline-none focus:border-af-accent; }
.form-select { @apply w-full bg-af-bg border border-af-rule rounded-md py-1.5 px-2.5 text-af-ink text-sm outline-none focus:border-af-accent cursor-pointer; }
.panel-title { @apply text-[13px] font-semibold mb-2.5 text-af-ink flex items-center gap-2; }
.slider-value { @apply w-12 text-right font-mono text-[13px] text-af-ink; }
.image-pixelated { image-rendering: pixelated; }
/* 保存成功按钮高亮动画 */
.saved-flash {
  background: #28c76f !important;
  border-color: #28c76f !important;
  color: #fff !important;
  transition: all 0.2s ease;
}
</style>
