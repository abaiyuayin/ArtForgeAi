<script setup lang="ts">
// FreeCanvasEditor：自由画布内嵌编辑器组件（非模态框）
// 直接内嵌在 FreeCanvasPage 页面上，上传图片后立即可用
// 复用 FrameEditor 中已验证的 opencv 模式算法（floodFill / grabCut / 橡皮擦 / 画笔 / marching ants）
// 与 FrameEditor 的差异：去除帧数组/水印/抠图参数模式切换，只保留自由画布工具
import { ref, computed, onMounted, onUnmounted, nextTick } from 'vue'
import OpenCVMatting from '../../../components/OpenCVMatting.vue'

// 全局声明：OpenCV.js 加载完成后挂载到 window.cv（保留兼容，实际算法已用纯 JS 实现）
declare global {
  interface Window { cv: any }
}

// 事件：toast 提示、状态栏、加载遮罩
const emit = defineEmits<{
  (e: 'toast', text: string, type?: 'info' | 'success' | 'warning' | 'error'): void
  (e: 'status', msg: string): void
  (e: 'loading', open: boolean, text?: string): void
  (e: 'update', dataUrl: string): void  // 编辑结果更新（用于父组件保存/下载）
}>()

// ============ 类型定义 ============
// 工具类型联合：与 FrameEditor 保持一致
type OpenCVTool = 'magic-wand' | 'quick-select' | 'object-select' | 'eraser' | 'free-select' | 'paint-brush'
// 选区合并模式：替换 / 增加 / 减少
type MergeMode = 'replace' | 'add' | 'subtract'

// ============ 画布状态 ============
// 画布元素引用
const canvasRef = ref<HTMLCanvasElement | null>(null)
// 滚动容器引用（用于右键拖动平移）
const canvasWrapRef = ref<HTMLDivElement | null>(null)

// 原始图像数据（不可变基底，每次渲染时复制）
const originalImage = ref<ImageData | null>(null)
// 缩放比例（Alt+滚轮控制）
const zoom = ref(1)
// 是否正在右键拖动平移
const panning = ref(false)
// 右键拖动起点（记录 scrollLeft/scrollTop）
let panStartX = 0, panStartY = 0, panScrollLeft = 0, panScrollTop = 0

// ============ OpenCV 工具状态 ============
const cvReady = ref(true)  // 纯 JS 实现，默认就绪
const cvLoading = ref(false)
const cvError = ref('')
let cvScript: HTMLScriptElement | null = null

const opencvTool = ref<OpenCVTool>('magic-wand')
const opencvTolerance = ref(30)
const opencvBrushSize = ref(20)
const opencvPaintColor = ref('#ff0000')
const opencvCvKey = ref(0)  // 强制 OpenCVMatting 重新挂载
const opencvProcessing = ref(false)  // 选区算法执行中（遮罩等待框）

// OpenCV 蒙版与缓存（非响应式，避免频繁触发渲染）
let opencvMask: ImageData | null = null
let opencvMattingCache: ImageData | null = null  // 应用后的结果缓存
let opencvIsDrawing = false
let opencvLastPoint: { x: number; y: number } | null = null
let opencvPendingPoint: { x: number; y: number } | null = null
let opencvStrokeMode: MergeMode = 'replace'
let opencvQuickSelectLastPoint: { x: number; y: number } | null = null

// 撤销栈
interface OpenCVUndoSnapshot {
  mask: ImageData | null
  cache: ImageData | null
  original: ImageData
}
const opencvUndoStack: OpenCVUndoSnapshot[] = []
const OPENCV_MAX_UNDO = 30

// 常量
const DILATE_KERNEL_SIZE = 5
// 加大后的虚线尺寸：6 像素白 + 6 像素黑，周期 12（原来 4+4=8 太细）
const ANTS_DASH_SIZE = 6
// 边缘像素绘制尺寸：2x2 方块（原来 1x1 太细，放大后更醒目）
const ANTS_PIXEL_SIZE = 2

// Marching Ants 动画状态
let antsAnimationId: number | null = null
let antsAnimationStartTime = 0
let cachedRenderResult: ImageData | null = null
let cachedSelectionEdges: { x: number; y: number }[] | null = null

// ============ 计算属性 ============
// 自定义鼠标光标：橡皮擦/画笔工具显示对应像素大小的空心圆圈
const brushCursorStyle = computed(() => {
  if (opencvTool.value !== 'eraser' && opencvTool.value !== 'paint-brush') return ''
  const brushSize = opencvBrushSize.value
  if (brushSize <= 0) return ''
  // CSS 像素大小 = 画布像素 * 缩放比例
  const cssSize = Math.max(8, Math.min(128, Math.round(brushSize * zoom.value)))
  const svgSize = cssSize + 2
  const cx = svgSize / 2
  const r = cssSize / 2
  // 双层描边圆圈：白色外圈 + 黑色内圈，任何背景都可见
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${svgSize}" height="${svgSize}" viewBox="0 0 ${svgSize} ${svgSize}">
    <circle cx="${cx}" cy="${cx}" r="${r}" fill="none" stroke="white" stroke-width="2"/>
    <circle cx="${cx}" cy="${cx}" r="${r}" fill="none" stroke="black" stroke-width="1"/>
  </svg>`
  const encoded = encodeURIComponent(svg).replace(/'/g, '%27').replace(/"/g, '%22')
  return `url("data:image/svg+xml,${encoded}") ${cx} ${cx}, crosshair`
})

// canvas 样式：保持 fit 模式（max-w/max-h 100%），用 transform: scale 做视觉缩放
// 这样滚轮缩放只是视觉变换，不影响 fit 布局
const canvasStyle = computed(() => {
  const c = canvasRef.value
  if (!c) return { cursor: brushCursorStyle.value || undefined }
  return {
    maxWidth: '100%',
    maxHeight: '100%',
    width: 'auto',
    height: 'auto',
    objectFit: 'contain' as const,
    transform: `scale(${zoom.value})`,
    transformOrigin: 'center center',
    cursor: brushCursorStyle.value || undefined,
  } as Record<string, string>
})

// ============ 方法 ============
// 加载图片到画布（由父组件调用）
async function loadImage(dataUrl: string) {
  const img = new Image()
  img.onload = async () => {
    const c = canvasRef.value
    if (!c) return
    c.width = img.naturalWidth
    c.height = img.naturalHeight
    const ctx = c.getContext('2d')!
    ctx.drawImage(img, 0, 0)
    // 保存原始图像数据作为基底
    originalImage.value = ctx.getImageData(0, 0, c.width, c.height)
    // 重置 OpenCV 状态
    opencvMask = null
    opencvMattingCache = null
    opencvUndoStack.length = 0
    cachedRenderResult = null
    cachedSelectionEdges = null
    stopAntsAnimation()
    // 重置缩放
    zoom.value = 1
    await nextTick()
    renderToCanvas()
    emit('status', `已加载图片：${c.width}×${c.height}`)
  }
  img.src = dataUrl
}

// 获取工作图像：已应用的缓存优先，否则用原图
function getWorkingImage(): ImageData | null {
  return opencvMattingCache || originalImage.value
}

// 初始化蒙版：与画布同尺寸，全 0
function ensureMask() {
  const orig = originalImage.value
  if (!orig) return
  if (!opencvMask || opencvMask.width !== orig.width || opencvMask.height !== orig.height) {
    opencvMask = new ImageData(orig.width, orig.height)
  }
}

// 推入撤销快照
function pushUndo() {
  const orig = originalImage.value
  if (!orig) return
  const snap: OpenCVUndoSnapshot = {
    mask: opencvMask ? new ImageData(new Uint8ClampedArray(opencvMask.data), opencvMask.width, opencvMask.height) : null,
    cache: opencvMattingCache ? new ImageData(new Uint8ClampedArray(opencvMattingCache.data), opencvMattingCache.width, opencvMattingCache.height) : null,
    original: new ImageData(new Uint8ClampedArray(orig.data), orig.width, orig.height),
  }
  opencvUndoStack.push(snap)
  if (opencvUndoStack.length > OPENCV_MAX_UNDO) opencvUndoStack.shift()
}

// 撤销
function undo() {
  const snap = opencvUndoStack.pop()
  if (!snap) {
    emit('toast', '没有可撤销的操作', 'info')
    return
  }
  opencvMask = snap.mask
  opencvMattingCache = snap.cache
  originalImage.value = snap.original
  renderToCanvas()
  emit('toast', '已撤销', 'info')
  emitUpdate()
}

// 解析合并模式（Shift=增加，Alt=减少，无=替换）
function resolveMode(shift: boolean, alt: boolean): MergeMode {
  const tool = opencvTool.value
  if (tool === 'free-select') return alt ? 'subtract' : 'add'
  if (shift) return 'add'
  if (alt) return 'subtract'
  return 'replace'
}

// 合并新选区到旧 mask
function mergeSelection(newMask: Uint8Array, mode: MergeMode) {
  if (!opencvMask) return
  const data = opencvMask.data
  const len = opencvMask.width * opencvMask.height
  for (let i = 0; i < len; i++) {
    const idx = i * 4
    const cur = data[idx] > 0
    const nv = newMask[i] > 0
    let result: number
    if (mode === 'replace') result = nv ? 255 : 0
    else if (mode === 'add') result = cur || nv ? 255 : 0
    else result = cur && !nv ? 255 : 0
    data[idx] = result
  }
}

// 魔棒/快速选择：4 连通 floodFill（纯 JS 实现）
function floodFillSelect(cx: number, cy: number, dilate: boolean): Uint8Array | null {
  const src = getWorkingImage()
  if (!src) return null
  const w = src.width, h = src.height
  if (cx < 0 || cx >= w || cy < 0 || cy >= h) return null
  const data = src.data
  const out = new Uint8Array(w * h)
  const seedIdx = (cy * w + cx) * 4
  const sr = data[seedIdx], sg = data[seedIdx + 1], sb = data[seedIdx + 2], sa = data[seedIdx + 3]
  const tolScaled = opencvTolerance.value * 2.55
  const stack: number[] = [cx, cy]
  out[cy * w + cx] = 255
  while (stack.length) {
    const y = stack.pop()!
    const x = stack.pop()!
    // 4 连通邻居：左/右/上/下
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
  if (dilate) return dilateMask(out, w, h, DILATE_KERNEL_SIZE)
  return out
}

// 膨胀掩码（纯 JS 实现 5x5 膨胀）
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

// 对象选择：4 连通 BFS 选中所有不透明连通像素
function grabCutSelect(cx: number, cy: number): Uint8Array | null {
  const src = getWorkingImage()
  if (!src) return null
  const w = src.width, h = src.height
  if (cx < 0 || cx >= w || cy < 0 || cy >= h) return null
  const data = src.data
  const out = new Uint8Array(w * h)
  const seedIdx = (cy * w + cx) * 4
  if (data[seedIdx + 3] < 128) return out  // 点击透明区域，返回空选区
  const ALPHA_THRESHOLD = 128
  const stack: number[] = [cx, cy]
  out[cy * w + cx] = 255
  while (stack.length) {
    const y = stack.pop()!
    const x = stack.pop()!
    if (x > 0) {
      const idx = y * w + (x - 1)
      if (!out[idx] && data[idx * 4 + 3] >= ALPHA_THRESHOLD) { out[idx] = 255; stack.push(x - 1, y) }
    }
    if (x < w - 1) {
      const idx = y * w + (x + 1)
      if (!out[idx] && data[idx * 4 + 3] >= ALPHA_THRESHOLD) { out[idx] = 255; stack.push(x + 1, y) }
    }
    if (y > 0) {
      const idx = (y - 1) * w + x
      if (!out[idx] && data[idx * 4 + 3] >= ALPHA_THRESHOLD) { out[idx] = 255; stack.push(x, y - 1) }
    }
    if (y < h - 1) {
      const idx = (y + 1) * w + x
      if (!out[idx] && data[idx * 4 + 3] >= ALPHA_THRESHOLD) { out[idx] = 255; stack.push(x, y + 1) }
    }
  }
  return out
}

// 在蒙版上盖圆（自由选取工具用）
function stampCircle(cx: number, cy: number, radius: number, value: number) {
  if (!opencvMask) return
  const data = opencvMask.data
  const w = opencvMask.width, h = opencvMask.height
  const r2 = radius * radius
  const x0 = Math.max(0, Math.floor(cx - radius))
  const x1 = Math.min(w - 1, Math.ceil(cx + radius))
  const y0 = Math.max(0, Math.floor(cy - radius))
  const y1 = Math.min(h - 1, Math.ceil(cy + radius))
  for (let py = y0; py <= y1; py++) {
    for (let px = x0; px <= x1; px++) {
      const dx = px - cx, dy = py - cy
      if (dx * dx + dy * dy <= r2) data[(py * w + px) * 4] = value
    }
  }
}

function stampLine(x0: number, y0: number, x1: number, y1: number, radius: number, value: number) {
  const dist = Math.hypot(x1 - x0, y1 - y0)
  const steps = Math.max(1, Math.ceil(dist))
  for (let i = 0; i <= steps; i++) {
    const t = i / steps
    stampCircle(x0 + (x1 - x0) * t, y0 + (y1 - y0) * t, radius, value)
  }
}

// 橡皮擦：擦除圆形区域 alpha
function eraseStamp(cx: number, cy: number, radius: number) {
  const orig = originalImage.value
  if (!orig) return
  const base = opencvMattingCache || orig
  const newBase = new ImageData(new Uint8ClampedArray(base.data), base.width, base.height)
  const data = newBase.data
  const w = newBase.width, h = newBase.height
  const r2 = radius * radius
  const x0 = Math.max(0, Math.floor(cx - radius))
  const x1 = Math.min(w - 1, Math.ceil(cx + radius))
  const y0 = Math.max(0, Math.floor(cy - radius))
  const y1 = Math.min(h - 1, Math.ceil(cy + radius))
  for (let py = y0; py <= y1; py++) {
    for (let px = x0; px <= x1; px++) {
      const dx = px - cx, dy = py - cy
      if (dx * dx + dy * dy <= r2) data[(py * w + px) * 4 + 3] = 0
    }
  }
  if (opencvMattingCache) opencvMattingCache = newBase
  else originalImage.value = newBase
}

function eraseLine(x0: number, y0: number, x1: number, y1: number, radius: number) {
  const dist = Math.hypot(x1 - x0, y1 - y0)
  const steps = Math.max(1, Math.ceil(dist))
  for (let i = 0; i <= steps; i++) {
    const t = i / steps
    eraseStamp(x0 + (x1 - x0) * t, y0 + (y1 - y0) * t, radius)
  }
}

// 画笔：在画布上绘制颜色
function paintStamp(cx: number, cy: number, radius: number, color: string) {
  const orig = originalImage.value
  if (!orig) return
  const r = parseInt(color.slice(1, 3), 16)
  const g = parseInt(color.slice(3, 5), 16)
  const b = parseInt(color.slice(5, 7), 16)
  const base = opencvMattingCache || orig
  const newBase = new ImageData(new Uint8ClampedArray(base.data), base.width, base.height)
  const data = newBase.data
  const w = newBase.width, h = newBase.height
  const r2 = radius * radius
  const x0 = Math.max(0, Math.floor(cx - radius))
  const x1 = Math.min(w - 1, Math.ceil(cx + radius))
  const y0 = Math.max(0, Math.floor(cy - radius))
  const y1 = Math.min(h - 1, Math.ceil(cy + radius))
  for (let py = y0; py <= y1; py++) {
    for (let px = x0; px <= x1; px++) {
      const dx = px - cx, dy = py - cy
      if (dx * dx + dy * dy <= r2) {
        const idx = (py * w + px) * 4
        data[idx] = r; data[idx + 1] = g; data[idx + 2] = b; data[idx + 3] = 255
      }
    }
  }
  if (opencvMattingCache) opencvMattingCache = newBase
  else originalImage.value = newBase
}

function paintLine(x0: number, y0: number, x1: number, y1: number, radius: number, color: string) {
  const dist = Math.hypot(x1 - x0, y1 - y0)
  const steps = Math.max(1, Math.ceil(dist))
  for (let i = 0; i <= steps; i++) {
    const t = i / steps
    paintStamp(x0 + (x1 - x0) * t, y0 + (y1 - y0) * t, radius, color)
  }
}

// 删除选区内容（Del/X 键）
function deleteSelection() {
  const orig = originalImage.value
  if (!orig || !opencvMask) return
  pushUndo()
  const base = opencvMattingCache || orig
  const newBase = new ImageData(new Uint8ClampedArray(base.data), base.width, base.height)
  const data = newBase.data
  const maskData = opencvMask.data
  const len = newBase.width * newBase.height
  for (let i = 0; i < len; i++) {
    if (maskData[i * 4] === 255) data[i * 4 + 3] = 0
  }
  if (opencvMattingCache) opencvMattingCache = newBase
  else originalImage.value = newBase
  opencvMask = new ImageData(orig.width, orig.height)
  renderToCanvas()
  emit('status', '已删除选区内容')
  emitUpdate()
}

// 应用选区（点击"应用"按钮）：把 mask 烘焙到工作图像
function applySelection() {
  const orig = originalImage.value
  if (!orig) return
  if (!opencvMask) {
    emit('toast', '没有选区可应用', 'info')
    return
  }
  pushUndo()
  const base = opencvMattingCache || orig
  const result = new ImageData(new Uint8ClampedArray(base.data), base.width, base.height)
  const data = result.data
  const maskData = opencvMask.data
  const len = result.width * result.height
  for (let i = 0; i < len; i++) {
    if (maskData[i * 4] === 255) data[i * 4 + 3] = 0
  }
  opencvMattingCache = result
  opencvMask = new ImageData(orig.width, orig.height)
  renderToCanvas()
  emit('toast', '已应用选区抠图', 'success')
  emitUpdate()
}

// 重置：恢复到原图
function resetAll() {
  const orig = originalImage.value
  if (!orig) return
  pushUndo()
  opencvMattingCache = null
  opencvMask = new ImageData(orig.width, orig.height)
  renderToCanvas()
  emit('status', '已重置')
  emitUpdate()
}

// ============ Marching Ants 动画 ============
// 收集选区边缘像素（mask 中选中且至少有一个相邻未选中的像素）
function collectSelectionEdges(): { x: number; y: number }[] {
  if (!opencvMask) return []
  const w = opencvMask.width, h = opencvMask.height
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
      if (!top || !bottom || !left || !right) edges.push({ x, y })
    }
  }
  return edges
}

// 绘制动画虚线（黑白短线条交替，加大后用 2x2 像素方块）
function drawAnimatedAnts(ctx: CanvasRenderingContext2D, edges: { x: number; y: number }[]) {
  if (edges.length === 0) return
  const elapsed = (performance.now() - antsAnimationStartTime) / 1000
  const period = ANTS_DASH_SIZE * 2  // 周期 = 12（6 像素白 + 6 像素黑）
  const offset = Math.floor(elapsed * 16) % period
  for (const e of edges) {
    const phase = (e.x + e.y + offset) % period
    if (phase < ANTS_DASH_SIZE) ctx.fillStyle = '#ffffff'
    else ctx.fillStyle = '#000000'
    // 用 2x2 方块绘制，让虚线更醒目
    ctx.fillRect(e.x, e.y, ANTS_PIXEL_SIZE, ANTS_PIXEL_SIZE)
  }
}

function startAntsAnimation() {
  if (antsAnimationId !== null) return
  if (!opencvMask) return
  if (!cachedSelectionEdges || cachedSelectionEdges.length === 0) return
  antsAnimationStartTime = performance.now()
  const animate = () => {
    const c = canvasRef.value
    if (!c || !opencvMask) {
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

function stopAntsAnimation() {
  if (antsAnimationId !== null) {
    cancelAnimationFrame(antsAnimationId)
    antsAnimationId = null
  }
  cachedSelectionEdges = null
}

// ============ 渲染 ============
function renderToCanvas(): ImageData | null {
  const c = canvasRef.value
  const orig = originalImage.value
  if (!c || !orig) return null
  const ctx = c.getContext('2d')!
  // 基底：缓存优先，否则原图
  const base = opencvMattingCache || orig
  const result = new ImageData(new Uint8ClampedArray(base.data), base.width, base.height)
  ctx.putImageData(result, 0, 0)
  cachedRenderResult = result
  // 刷新选区边缘缓存
  if (opencvMask) cachedSelectionEdges = collectSelectionEdges()
  else cachedSelectionEdges = null
  // 启动/停止动画
  if (opencvMask && cachedSelectionEdges && cachedSelectionEdges.length > 0) startAntsAnimation()
  else stopAntsAnimation()
  return result
}

// 通知父组件更新（用于下载/保存）
function emitUpdate() {
  const c = canvasRef.value
  if (!c) return
  // 先停止动画，确保 toDataURL 不含虚线
  const wasRunning = antsAnimationId !== null
  stopAntsAnimation()
  const url = c.toDataURL('image/png')
  emit('update', url)
  // 重新启动动画
  if (wasRunning) {
    cachedSelectionEdges = collectSelectionEdges()
    if (cachedSelectionEdges && cachedSelectionEdges.length > 0) startAntsAnimation()
  }
}

// ============ 坐标转换 ============
function canvasPos(e: MouseEvent): { x: number; y: number } {
  const c = canvasRef.value
  if (!c) return { x: 0, y: 0 }
  const rect = c.getBoundingClientRect()
  const scaleX = c.width / rect.width
  const scaleY = c.height / rect.height
  const rawX = (e.clientX - rect.left) * scaleX
  const rawY = (e.clientY - rect.top) * scaleY
  return {
    x: Math.max(0, Math.min(c.width - 1, rawX)),
    y: Math.max(0, Math.min(c.height - 1, rawY)),
  }
}

// ============ 鼠标事件 ============
function onMouseDown(e: MouseEvent) {
  // 右键：拖动平移
  if (e.button === 2) {
    e.preventDefault()
    panning.value = true
    const wrap = canvasWrapRef.value
    if (!wrap) return
    panStartX = e.clientX
    panStartY = e.clientY
    panScrollLeft = wrap.scrollLeft
    panScrollTop = wrap.scrollTop
    const onMove = (ev: MouseEvent) => {
      if (!panning.value) return
      wrap.scrollLeft = panScrollLeft - (ev.clientX - panStartX)
      wrap.scrollTop = panScrollTop - (ev.clientY - panStartY)
    }
    const onUp = () => {
      panning.value = false
      document.removeEventListener('mousemove', onMove)
      document.removeEventListener('mouseup', onUp)
    }
    document.addEventListener('mousemove', onMove)
    document.addEventListener('mouseup', onUp)
    return
  }
  // 左键：工具操作
  if (e.button !== 0) return
  e.preventDefault()
  const tool = opencvTool.value
  if (tool === 'free-select' || tool === 'magic-wand' || tool === 'quick-select' || tool === 'object-select') {
    ensureMask()
  }
  const pos = canvasPos(e)
  pushUndo()
  opencvStrokeMode = resolveMode(e.shiftKey, e.altKey)
  opencvIsDrawing = true
  if (tool === 'free-select') {
    const value = opencvStrokeMode === 'subtract' ? 0 : 255
    const radius = Math.max(1, Math.floor(opencvBrushSize.value / 2))
    stampCircle(pos.x, pos.y, radius, value)
    opencvLastPoint = pos
    renderToCanvas()
  } else if (tool === 'eraser') {
    const radius = Math.max(1, Math.floor(opencvBrushSize.value / 2))
    eraseStamp(pos.x, pos.y, radius)
    opencvLastPoint = pos
    renderToCanvas()
  } else if (tool === 'paint-brush') {
    const radius = Math.max(1, Math.floor(opencvBrushSize.value / 2))
    paintStamp(pos.x, pos.y, radius, opencvPaintColor.value)
    opencvLastPoint = pos
    renderToCanvas()
  } else if (tool === 'quick-select') {
    const newMask = floodFillSelect(Math.floor(pos.x), Math.floor(pos.y), true)
    if (newMask) {
      let hasSel = false
      for (let i = 0; i < newMask.length; i++) { if (newMask[i] > 0) { hasSel = true; break } }
      if (hasSel) {
        mergeSelection(newMask, opencvStrokeMode)
        renderToCanvas()
      }
    }
    opencvQuickSelectLastPoint = pos
  } else {
    opencvPendingPoint = pos
  }
  window.addEventListener('mousemove', onMouseMove)
  window.addEventListener('mouseup', onMouseUp)
}

function onMouseMove(e: MouseEvent) {
  if (!opencvIsDrawing) return
  const pos = canvasPos(e)
  const tool = opencvTool.value
  if (tool === 'free-select') {
    const value = opencvStrokeMode === 'subtract' ? 0 : 255
    const radius = Math.max(1, Math.floor(opencvBrushSize.value / 2))
    if (opencvLastPoint) stampLine(opencvLastPoint.x, opencvLastPoint.y, pos.x, pos.y, radius, value)
    else stampCircle(pos.x, pos.y, radius, value)
    opencvLastPoint = pos
    renderToCanvas()
  } else if (tool === 'eraser') {
    const radius = Math.max(1, Math.floor(opencvBrushSize.value / 2))
    if (opencvLastPoint) eraseLine(opencvLastPoint.x, opencvLastPoint.y, pos.x, pos.y, radius)
    else eraseStamp(pos.x, pos.y, radius)
    opencvLastPoint = pos
    renderToCanvas()
  } else if (tool === 'paint-brush') {
    const radius = Math.max(1, Math.floor(opencvBrushSize.value / 2))
    if (opencvLastPoint) paintLine(opencvLastPoint.x, opencvLastPoint.y, pos.x, pos.y, radius, opencvPaintColor.value)
    else paintStamp(pos.x, pos.y, radius, opencvPaintColor.value)
    opencvLastPoint = pos
    renderToCanvas()
  } else if (tool === 'quick-select') {
    const minDist = Math.max(4, opencvBrushSize.value / 2)
    if (!opencvQuickSelectLastPoint ||
        Math.hypot(pos.x - opencvQuickSelectLastPoint.x, pos.y - opencvQuickSelectLastPoint.y) >= minDist) {
      const newMask = floodFillSelect(Math.floor(pos.x), Math.floor(pos.y), true)
      if (newMask) {
        const mode = opencvStrokeMode === 'subtract' ? 'subtract' : 'add'
        mergeSelection(newMask, mode)
        renderToCanvas()
      }
      opencvQuickSelectLastPoint = pos
    }
  }
}

function onMouseUp(e: MouseEvent) {
  if (!opencvIsDrawing) {
    window.removeEventListener('mousemove', onMouseMove)
    window.removeEventListener('mouseup', onMouseUp)
    return
  }
  opencvIsDrawing = false
  window.removeEventListener('mousemove', onMouseMove)
  window.removeEventListener('mouseup', onMouseUp)
  const tool = opencvTool.value
  if (tool === 'quick-select') {
    opencvQuickSelectLastPoint = null
  } else if (tool === 'magic-wand' || tool === 'object-select') {
    const pos = opencvPendingPoint || canvasPos(e)
    opencvProcessing.value = true
    setTimeout(() => {
      try {
        let newMask: Uint8Array | null = null
        if (tool === 'magic-wand') newMask = floodFillSelect(Math.floor(pos.x), Math.floor(pos.y), false)
        else newMask = grabCutSelect(Math.floor(pos.x), Math.floor(pos.y))
        if (newMask) {
          let hasSelection = false
          for (let i = 0; i < newMask.length; i++) {
            if (newMask[i] > 0) { hasSelection = true; break }
          }
          if (hasSelection) {
            mergeSelection(newMask, opencvStrokeMode)
            renderToCanvas()
            emit('status', '选区已更新')
          } else {
            opencvUndoStack.pop()
            emit('toast', '未选中任何区域，请尝试增大容差或更换点击位置', 'info')
          }
        } else {
          opencvUndoStack.pop()
          emit('toast', '选区工具无法获取图像数据', 'warning')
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
  emitUpdate()
}

// 滚轮缩放（纯滚轮，无需 Alt）
// 使用 transform: scale 做视觉缩放，不影响 fit 布局
// 最小值 1：不能缩到比 fit 模式还小（fit 模式下 zoom=1 已是容器内完整显示）
// 最大值 10：放大上限
function onWheel(e: WheelEvent) {
  e.preventDefault()
  const oldZoom = zoom.value
  const factor = e.deltaY > 0 ? 0.9 : 1.1
  const newZoom = Math.max(1, Math.min(10, oldZoom * factor))
  zoom.value = newZoom
}

// ============ 键盘事件 ============
// 关键修复：移除 !e.altKey 判断
// 之前 Alt+点击减少选区后，Alt 键可能还处于按下状态，按 Del 时 !e.altKey 为 false
// 导致删除失效。现在 Del/Backspace 在任何情况下都触发删除
// 仅保留 Del/Backspace，移除 X 键
function onKeydown(e: KeyboardEvent) {
  // Ctrl+Z 撤销
  if ((e.ctrlKey || e.metaKey) && e.key === 'z' && !e.shiftKey) {
    e.preventDefault()
    undo()
    return
  }
  // Del / Backspace：删除选区内容（不判断 altKey，避免 Alt 减选区后无法删除）
  if (e.key === 'Delete' || e.key === 'Backspace') {
    e.preventDefault()
    deleteSelection()
  }
}

// ============ OpenCVMatting 事件回调 ============
function onToolChange(tool: OpenCVTool) { opencvTool.value = tool }
function onParamsChange(p: { tolerance: number; brushSize: number; paintColor: string }) {
  opencvTolerance.value = p.tolerance
  opencvBrushSize.value = p.brushSize
  opencvPaintColor.value = p.paintColor
}
function onRetryLoad() { /* 保留，纯 JS 实现无需加载 */ }

// ============ 生命周期 ============
onMounted(() => {
  window.addEventListener('keydown', onKeydown)
})
onUnmounted(() => {
  window.removeEventListener('keydown', onKeydown)
  window.removeEventListener('mousemove', onMouseMove)
  window.removeEventListener('mouseup', onMouseUp)
  stopAntsAnimation()
  if (cvScript) {
    cvScript.onload = null
    cvScript.onerror = null
    cvScript.remove()
    cvScript = null
  }
})

// 暴露方法给父组件
defineExpose({
  loadImage,
  getDataUrl: () => {
    const c = canvasRef.value
    return c ? c.toDataURL('image/png') : ''
  },
  undo,
  applySelection,
  resetAll,
  deleteSelection,
})
</script>

<template>
  <div class="flex flex-1 min-h-0 gap-3">
    <!-- 左侧画布区 -->
    <div class="flex-1 min-w-0 flex flex-col">
      <div ref="canvasWrapRef" class="flex-1 bg-af-bg relative overflow-hidden flex items-center justify-center"
           :class="panning ? 'cursor-grabbing' : ''">
        <!-- canvas 显示模式由 canvasStyle 控制：fit 模式或固定像素模式 -->
        <canvas ref="canvasRef"
                class="image-pixelated block"
                :class="panning ? 'cursor-grabbing' : 'cursor-crosshair'"
                :style="canvasStyle"
                @mousedown="onMouseDown"
                @contextmenu.prevent
                @wheel="onWheel"
        />
        <!-- 处理中遮罩 -->
        <div v-if="opencvProcessing" class="absolute inset-0 bg-black/50 flex items-center justify-center z-10">
          <div class="text-af-ink text-sm bg-af-surface px-4 py-2 rounded-md">处理中...</div>
        </div>
      </div>
      <!-- 缩放控制 -->
      <div class="flex items-center gap-2 mt-2 px-1">
        <button class="btn-secondary btn-sm" @click="zoom = Math.max(1, zoom / 1.2)" title="缩小">−</button>
        <span class="text-xs text-af-muted w-12 text-center">{{ Math.round(zoom * 100) }}%</span>
        <button class="btn-secondary btn-sm" @click="zoom = Math.min(10, zoom * 1.2)" title="放大">+</button>
        <button class="btn-secondary btn-sm" @click="zoom = 1" title="重置">1:1</button>
        <span class="text-[11px] text-af-muted ml-2">滚轮缩放 · 右键拖动平移</span>
      </div>
    </div>

    <!-- 右侧工具栏：OpenCVMatting（vertical 模式纵向排列，适配侧边栏） -->
    <div class="w-[220px] shrink-0 bg-af-surface border border-af-rule rounded-lg p-2.5 overflow-y-auto">
      <div class="panel-title mb-2 px-1">工具</div>
      <OpenCVMatting
        :key="opencvCvKey"
        :cv-ready="cvReady"
        :cv-loading="cvLoading"
        :cv-error="cvError"
        :vertical="true"
        @tool-change="onToolChange"
        @params-change="onParamsChange"
        @apply="applySelection"
        @reset="resetAll"
        @delete-selection="deleteSelection"
        @retry-load="onRetryLoad"
      />
    </div>
  </div>
</template>

<style scoped>
/* 局部样式，优先使用 Tailwind */
</style>
