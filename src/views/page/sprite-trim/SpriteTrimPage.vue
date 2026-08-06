<script setup lang="ts">
// SpriteTrimPage：精灵图去除空白独立功能页
// 功能：上传精灵图（含多角色/帧的网格图），按列数切分 → 逐帧 trim 透明边距 → 紧凑重组为更小的精灵图
// 同时兼容"单图模式"（cols=1 时即整图 trim）
import { ref, inject, watch, onMounted, onUnmounted } from 'vue'
import { loadImage } from '../../../utils/export'
import {
  trimFrame,
  urlToImageData,
  imageDataToDataURL,
  type TrimResult,
} from '../../../utils/spriteBounds'
import { saveAs } from 'file-saver'
import JSZip from 'jszip'
import UploadZone from '../../components/UploadZone.vue'
import HelpBtn from '../../components/HelpBtn.vue'

const t = inject<(key: string) => string>('t', (key) => key)
const emit = defineEmits<{
  (e: 'status', msg: string): void
  (e: 'toast', text: string, type?: 'info' | 'success' | 'warning' | 'error'): void
  (e: 'loading', open: boolean, text?: string): void
}>()

// ============ 类型 ============

// 单帧 trim 结果（用于内部重组）
interface FrameTrimInfo {
  data: ImageData             // trim 后的图像数据
  bounds: { x: number; y: number; w: number; h: number }  // trim 后边界
  sourceBounds: { x: number; y: number; w: number; h: number }  // 原图中的位置
}

// 单帧裁剪信息：切分后每帧的原始图 + 用户可调整的裁剪框
interface FrameCrop {
  url: string                 // 该帧原始 dataURL（切分后、未裁剪）
  w: number                   // 帧原始宽
  h: number                   // 帧原始高
  cropBox: {                  // 裁剪框（相对该帧坐标）
    x: number                 // 左上 x
    y: number                 // 左上 y
    w: number                 // 宽
    h: number                 // 高
  }
}

// 排列画布上的单帧：包含裁剪+trim 后的 dataURL + 在画布上的位置
interface ArrangeFrame {
  url: string                 // 裁剪+trim 后的 dataURL
  w: number                   // 帧宽
  h: number                   // 帧高
  x: number                   // 在画布上的 x 坐标
  y: number                   // 在画布上的 y 坐标
}

// 待处理图片项
interface TrimItem {
  id: number
  name: string               // 原始文件名
  originalUrl: string        // 原图 dataURL
  trimmedUrl: string         // 处理后 dataURL
  originalW: number          // 原图宽
  originalH: number          // 原图高
  trimmedW: number           // 处理后宽
  trimmedH: number           // 处理后高
  cols: number               // 列数（精灵图模式）
  rows: number               // 行数（0=自动按 cellW=cellH 推算）
  frameCount: number         // 总帧数
  status: 'pending' | 'done' | 'skipped' | 'error'
  savedBytes: number         // 节省字节数（粗略估算）
  // 帧裁剪状态：切分后的每帧 + 可拖拽裁剪框
  frames: FrameCrop[]        // 切分后的每帧（精灵图模式才有）
  userEdited: boolean        // 用户是否手动调整过行列（true 时重新识别跳过该项）
}

// ============ 状态 ============

const items = ref<TrimItem[]>([])
let nextId = 1

// 放大预览状态：点击缩略图时弹出全屏 modal 显示原图/处理图对比
const previewItem = ref<TrimItem | null>(null)

// 手动裁剪全屏编辑器：当前正在编辑的角色（每个角色独立打开全屏 modal）
const cropItem = ref<TrimItem | null>(null)

// 排列画布编辑器：裁剪后进入，让用户拖动帧图自由排列
const arrangeItem = ref<TrimItem | null>(null)
// 排列画布上的所有帧
const arrangeFrames = ref<ArrangeFrame[]>([])
// 排列画布尺寸
const arrangeCanvasW = ref(512)
const arrangeCanvasH = ref(512)
// 排列画布缩放（用于显示，1=100%）
const arrangeZoom = ref(1)
// 排列画布拖拽状态
const arrangeDrag = ref<{
  frameIdx: number
  startMouseX: number
  startMouseY: number
  startFrameX: number
  startFrameY: number
} | null>(null)

// 打开预览
function openPreview(item: TrimItem) {
  previewItem.value = item
}

// 关闭预览
function closePreview() {
  previewItem.value = null
}

// 打开手动裁剪全屏编辑器：若没有 frames 先切分
async function toggleCrop(item: TrimItem) {
  if (!item.frames.length) {
    // 按 cols/rows 切分每帧，保存到 item.frames
    emit('loading', true, t('loading') || '加载中')
    try {
      const sliced = await sliceToFrames(item)
      if (!sliced.frames.length) {
        emit('toast', '切分失败：未生成任何帧，请检查行列设置', 'error')
        return
      }
      item.frames = sliced.frames.map((f) => {
        // 默认 cropBox 留 10% 边距，让裁剪框明显小于帧，立即可见
        const marginX = Math.floor(f.width * 0.1)
        const marginY = Math.floor(f.height * 0.1)
        return {
          url: imageDataToDataURL(f),
          w: f.width,
          h: f.height,
          cropBox: {
            x: marginX,
            y: marginY,
            w: f.width - marginX * 2,
            h: f.height - marginY * 2,
          },
        }
      })
    } catch (e) {
      emit('toast', `切分失败: ${(e as Error).message}`, 'error')
      return
    } finally {
      emit('loading', false)
    }
  }
  if (!item.frames.length) {
    emit('toast', '无可用帧，请检查行列设置', 'warning')
    return
  }
  cropItem.value = item
}

// 关闭手动裁剪全屏编辑器
function closeCrop() {
  cropItem.value = null
}

// ============ 帧裁剪功能：给每帧添加可拖拽裁剪框 ============

// 当前正在拖拽的裁剪框手柄
// type: 'move'（整体移动）| 'nw'/'n'/'ne'/'e'/'se'/'s'/'sw'/'w'（8 个方向调整大小）
interface DragHandle {
  itemId: number
  frameIdx: number
  type: 'move' | 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w'
  startMouseX: number   // 拖拽起始鼠标 X
  startMouseY: number
  startBox: { x: number; y: number; w: number; h: number }  // 拖拽起始时的 cropBox
}
const dragHandle = ref<DragHandle | null>(null)

// 开始拖拽裁剪框手柄
function startDragHandle(item: TrimItem, frameIdx: number, type: DragHandle['type'], e: MouseEvent) {
  e.preventDefault()
  e.stopPropagation()
  const frame = item.frames[frameIdx]
  if (!frame) return
  dragHandle.value = {
    itemId: item.id,
    frameIdx,
    type,
    startMouseX: e.clientX,
    startMouseY: e.clientY,
    startBox: { ...frame.cropBox },
  }
}

// 鼠标移动：更新正在拖拽的裁剪框（全局监听，避免鼠标移出 cell 就卡住）
function onFrameCropMouseMoveGlobal(e: MouseEvent) {
  const dh = dragHandle.value
  if (!dh) return
  const item = cropItem.value
  if (!item || dh.itemId !== item.id) return
  const frame = item.frames[dh.frameIdx]
  if (!frame) return
  const dx = e.clientX - dh.startMouseX
  const dy = e.clientY - dh.startMouseY
  const start = dh.startBox
  let { x, y, w, h } = start
  const minSize = 4  // 最小裁剪框尺寸
  if (dh.type === 'move') {
    // 整体移动
    x = Math.max(0, Math.min(frame.w - w, start.x + dx))
    y = Math.max(0, Math.min(frame.h - h, start.y + dy))
  } else {
    // 调整大小：根据手柄方向修改对应边
    if (dh.type.includes('w')) {
      // 左边移动
      const newX = Math.max(0, Math.min(start.x + start.w - minSize, start.x + dx))
      w = start.w + (start.x - newX)
      x = newX
    }
    if (dh.type.includes('e')) {
      // 右边移动
      w = Math.max(minSize, Math.min(frame.w - start.x, start.w + dx))
    }
    if (dh.type.includes('n')) {
      // 上边移动
      const newY = Math.max(0, Math.min(start.y + start.h - minSize, start.y + dy))
      h = start.h + (start.y - newY)
      y = newY
    }
    if (dh.type.includes('s')) {
      // 下边移动
      h = Math.max(minSize, Math.min(frame.h - start.y, start.h + dy))
    }
  }
  frame.cropBox = { x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(h) }
}

// 全局鼠标释放
function onFrameCropMouseUp() {
  dragHandle.value = null
}

// 重置某帧的裁剪框（默认留 10% 边距，让裁剪框可见）
function resetFrameCrop(item: TrimItem, frameIdx: number) {
  const frame = item.frames[frameIdx]
  if (!frame) return
  const marginX = Math.floor(frame.w * 0.1)
  const marginY = Math.floor(frame.h * 0.1)
  frame.cropBox = {
    x: marginX,
    y: marginY,
    w: frame.w - marginX * 2,
    h: frame.h - marginY * 2,
  }
}

// 重置所有帧的裁剪框
function resetAllFrameCrop(item: TrimItem) {
  item.frames.forEach((_, i) => resetFrameCrop(item, i))
}

// 应用帧裁剪：按每帧的 cropBox 裁剪 + trim，然后进入排列画布让用户自由排列
async function applyFrameCrop(item: TrimItem) {
  if (!item.frames.length) return
  emit('loading', true, t('processing') || '处理中')
  try {
    // 加载每帧原图，按 cropBox 裁剪
    const croppedFrames: ImageData[] = []
    for (const frame of item.frames) {
      const imgData = await urlToImageData(frame.url)
      const { x, y, w, h } = frame.cropBox
      // 限制裁剪范围在帧内
      const cw = Math.max(1, Math.min(w, frame.w - x))
      const ch = Math.max(1, Math.min(h, frame.h - y))
      const cropped = new ImageData(cw, ch)
      for (let row = 0; row < ch; row++) {
        const srcStart = ((y + row) * imgData.width + x) * 4
        const dstStart = row * cw * 4
        for (let i = 0; i < cw * 4; i++) {
          cropped.data[dstStart + i] = imgData.data[srcStart + i]
        }
      }
      croppedFrames.push(cropped)
    }
    // 背景预处理 + trim
    const processedFrames = croppedFrames.map(f => preprocessBackground(f))
    const trims = trimAllFrames(processedFrames)
    // 生成排列画布上的帧：每帧裁剪+trim 后的 dataURL + 初始位置（按网格排列）
    const frames: ArrangeFrame[] = trims
      .filter(tr => tr.bounds.w > 1 || tr.bounds.h > 1)
      .map(tr => ({
        url: imageDataToDataURL(tr.data),
        w: tr.bounds.w,
        h: tr.bounds.h,
        x: 0,
        y: 0,
      }))
    // 计算合适的画布尺寸：所有帧面积总和的平方根 × 2 作为边长，最小 256
    const totalArea = frames.reduce((s, f) => s + f.w * f.h, 0)
    const side = Math.max(256, Math.ceil(Math.sqrt(totalArea)) * 2)
    arrangeCanvasW.value = side
    arrangeCanvasH.value = side
    arrangeZoom.value = 1
    // 初始位置：按行列网格居中排列在画布上
    const cols = Math.max(1, Math.ceil(Math.sqrt(frames.length)))
    const cellW = Math.ceil(side / cols)
    const cellH = Math.ceil(side / Math.ceil(frames.length / cols))
    frames.forEach((f, i) => {
      const col = i % cols
      const row = Math.floor(i / cols)
      f.x = col * cellW + Math.floor((cellW - f.w) / 2)
      f.y = row * cellH + Math.floor((cellH - f.h) / 2)
    })
    arrangeFrames.value = frames
    arrangeItem.value = item
    emit('status', `${item.name}: 帧裁剪完成，请在画布上排列`)
    emit('toast', `${item.name} 帧裁剪完成，请拖动帧图排列`, 'success')
    closeCrop()
  } catch (e) {
    emit('toast', `帧裁剪失败: ${(e as Error).message}`, 'error')
  } finally {
    emit('loading', false)
  }
}

// 关闭排列画布
function closeArrange() {
  arrangeItem.value = null
  arrangeFrames.value = []
}

// 开始拖拽排列画布上的帧
function startArrangeDrag(frameIdx: number, e: MouseEvent) {
  e.preventDefault()
  e.stopPropagation()
  const frame = arrangeFrames.value[frameIdx]
  if (!frame) return
  arrangeDrag.value = {
    frameIdx,
    startMouseX: e.clientX,
    startMouseY: e.clientY,
    startFrameX: frame.x,
    startFrameY: frame.y,
  }
}

// 全局鼠标移动：拖拽排列画布帧
function onArrangeMouseMoveGlobal(e: MouseEvent) {
  const ad = arrangeDrag.value
  if (!ad) return
  const frame = arrangeFrames.value[ad.frameIdx]
  if (!frame) return
  const dx = Math.round((e.clientX - ad.startMouseX) / arrangeZoom.value)
  const dy = Math.round((e.clientY - ad.startMouseY) / arrangeZoom.value)
  frame.x = ad.startFrameX + dx
  frame.y = ad.startFrameY + dy
}

// 全局鼠标释放：结束拖拽
function onArrangeMouseUpGlobal() {
  arrangeDrag.value = null
}

// 排列画布自动排列：按网格紧凑排列
function autoArrangeFrames() {
  const frames = arrangeFrames.value
  if (!frames.length) return
  // 按 h 降序，类似贪心装箱
  const sorted = [...frames].sort((a, b) => b.h - a.h)
  // 简单网格：列数 = sqrt(n)
  const cols = Math.max(1, Math.ceil(Math.sqrt(frames.length)))
  const cellW = Math.ceil(arrangeCanvasW.value / cols)
  const rows = Math.ceil(frames.length / cols)
  const cellH = Math.ceil(arrangeCanvasH.value / rows)
  sorted.forEach((f, i) => {
    const col = i % cols
    const row = Math.floor(i / cols)
    f.x = col * cellW + Math.floor((cellW - f.w) / 2)
    f.y = row * cellH + Math.floor((cellH - f.h) / 2)
  })
}

// 排列画布导出为 PNG
async function exportArrangePng() {
  if (!arrangeItem.value) return
  const canvas = document.createElement('canvas')
  canvas.width = arrangeCanvasW.value
  canvas.height = arrangeCanvasH.value
  const ctx = canvas.getContext('2d')!
  // 透明背景，依次绘制每帧
  for (const f of arrangeFrames.value) {
    const img = await loadImage(f.url)
    ctx.drawImage(img, f.x, f.y, f.w, f.h)
  }
  canvas.toBlob((blob) => {
    if (blob) saveAs(blob, `${arrangeItem.value!.name}-arranged.png`)
  }, 'image/png')
}

// ESC 键关闭预览/手动裁剪/排列画布
function onKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape') {
    if (arrangeItem.value) {
      closeArrange()
    } else if (cropItem.value) {
      closeCrop()
    } else if (previewItem.value) {
      closePreview()
    }
  }
}

// 全局鼠标释放：释放帧裁剪框/排列帧拖拽
function onGlobalMouseUpAll() {
  if (dragHandle.value) onFrameCropMouseUp()
  if (arrangeDrag.value) onArrangeMouseUpGlobal()
}

// 全局鼠标移动：拖拽裁剪框/排列帧时全程跟随
function onGlobalMouseMoveAll(e: MouseEvent) {
  if (dragHandle.value) onFrameCropMouseMoveGlobal(e)
  if (arrangeDrag.value) onArrangeMouseMoveGlobal(e)
}

onMounted(() => {
  window.addEventListener('keydown', onKeydown)
  window.addEventListener('mouseup', onGlobalMouseUpAll)
  window.addEventListener('mousemove', onGlobalMouseMoveAll)
})
onUnmounted(() => {
  window.removeEventListener('keydown', onKeydown)
  window.removeEventListener('mouseup', onGlobalMouseUpAll)
  window.removeEventListener('mousemove', onGlobalMouseMoveAll)
})

// 处理选项
const skipTransparent = ref(true)   // 跳过全透明帧
const padding = ref(0)              // 每帧保留的边距像素（0=紧贴内容）
const defaultCols = ref(1)          // 默认列数：1=单图模式（不切分），仅作 autoDetect 失败时回退
const autoDetect = ref(true)        // 是否自动识别行列（默认开启，扫描透明行列作为帧间隙）
const alignMode = ref<'top' | 'center' | 'bottom'>('center')  // 帧内对齐方式
// 背景模式：transparent=透明背景（默认），auto=自动检测纯色背景，custom=手动指定背景色
const bgMode = ref<'transparent' | 'auto' | 'custom'>('transparent')
const customBgColor = ref<[number, number, number]>([255, 255, 255])  // 手动背景色（默认白）
const bgTolerance = ref(30)         // 背景色容差（0-100，越大越宽容）

// ============ 上传处理 ============

// 自动识别精灵图的列数和行数
// 算法：
//   1. 先用"完全透明列/行"作为帧间隙（与 SpriteNormalizerPage 一致）
//   2. 若透明检测失败（返回 1），改用"与四角背景色距离 > 阈值"作为内容
async function detectGrid(img: HTMLImageElement): Promise<{ cols: number; rows: number }> {
  const w = img.naturalWidth, h = img.naturalHeight
  if (w < 8 || h < 8) return { cols: 1, rows: 1 }
  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!
  ctx.drawImage(img, 0, 0)
  const imgData = ctx.getImageData(0, 0, w, h)
  const data = imgData.data

  // 第 1 步：透明背景检测
  // 某列是否完全透明（所有像素 alpha=0）
  const colTransparent: boolean[] = []
  let hasAnyTransparent = false
  for (let x = 0; x < w; x++) {
    let allClear = true
    for (let y = 0; y < h; y++) {
      if (data[(y * w + x) * 4 + 3] > 0) { allClear = false; break }
    }
    if (!allClear) hasAnyTransparent = true
    colTransparent.push(allClear)
  }
  // 某行是否完全透明
  const rowTransparent: boolean[] = []
  for (let y = 0; y < h; y++) {
    let allClear = true
    for (let x = 0; x < w; x++) {
      if (data[(y * w + x) * 4 + 3] > 0) { allClear = false; break }
    }
    if (!allClear) hasAnyTransparent = true
    rowTransparent.push(allClear)
  }

  // 统计内容段数量 + 段宽度，验证一致性
  function countSegments(isTransparent: boolean[]): number {
    let contentSegments = 0
    let inContent = false
    let segWidths: number[] = []
    let curW = 0
    for (let i = 0; i < isTransparent.length; i++) {
      if (!isTransparent[i]) {
        if (!inContent) { inContent = true; curW = 0 }
        curW++
      } else {
        if (inContent) { inContent = false; contentSegments++; segWidths.push(curW) }
      }
    }
    if (inContent) { contentSegments++; segWidths.push(curW) }
    if (contentSegments <= 1) return 1  // 无透明间隙或仅 1 段：单图
    if (segWidths.length > 1) {
      const avg = segWidths.reduce((a, b) => a + b, 0) / segWidths.length
      const variance = segWidths.reduce((s, v) => s + (v - avg) ** 2, 0) / segWidths.length
      if (variance > avg * 0.3) return 1  // 宽度方差过大：不可靠
    }
    return contentSegments
  }

  // 若图片有透明像素，用透明检测
  if (hasAnyTransparent) {
    const cols = countSegments(colTransparent)
    const rows = countSegments(rowTransparent)
    if (cols > 1 || rows > 1) return { cols, rows }
  }

  // 第 2 步：透明检测失败 → 回退到背景色检测
  // 取四角 5×5 平均色作为背景色
  const corners = [[0, 0], [w - 1, 0], [0, h - 1], [w - 1, h - 1]]
  let bgR = 0, bgG = 0, bgB = 0, count = 0
  for (const [cx, cy] of corners) {
    for (let dy = -2; dy <= 2; dy++) {
      for (let dx = -2; dx <= 2; dx++) {
        const x = Math.max(0, Math.min(w - 1, cx + dx))
        const y = Math.max(0, Math.min(h - 1, cy + dy))
        const idx = (y * w + x) * 4
        bgR += data[idx]; bgG += data[idx + 1]; bgB += data[idx + 2]
        count++
      }
    }
  }
  bgR = Math.round(bgR / count); bgG = Math.round(bgG / count); bgB = Math.round(bgB / count)
  const maxDist = 60  // 与背景色距离阈值
  function isContent(x: number, y: number): boolean {
    const idx = (y * w + x) * 4
    const dr = data[idx] - bgR
    const dg = data[idx + 1] - bgG
    const db = data[idx + 2] - bgB
    return Math.sqrt(dr * dr + dg * dg + db * db) > maxDist
  }
  // 统计每列/行的内容像素数
  const colContent: number[] = new Array(w).fill(0)
  const rowContent: number[] = new Array(h).fill(0)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (isContent(x, y)) {
        colContent[x]++
        rowContent[y]++
      }
    }
  }
  // 内容数 < 最大值 × 5% → 视为间隙
  const maxColContent = Math.max(...colContent)
  const maxRowContent = Math.max(...rowContent)
  const colIsGap = colContent.map(c => c < maxColContent * 0.05)
  const rowIsGap = rowContent.map(c => c < maxRowContent * 0.05)
  // 统计内容段
  function countSegmentsByGap(isGap: boolean[]): number {
    let segs = 0
    let inContent = false
    let segWidths: number[] = []
    let curW = 0
    for (let i = 0; i < isGap.length; i++) {
      if (!isGap[i]) {
        if (!inContent) { inContent = true; curW = 0 }
        curW++
      } else {
        if (inContent) { inContent = false; segs++; segWidths.push(curW) }
      }
    }
    if (inContent) { segs++; segWidths.push(curW) }
    if (segs <= 1) return 1
    if (segWidths.length > 1) {
      const avg = segWidths.reduce((a, b) => a + b, 0) / segWidths.length
      const variance = segWidths.reduce((s, v) => s + (v - avg) ** 2, 0) / segWidths.length
      if (variance > avg * 0.5) return 1
    }
    return Math.max(1, segs)
  }
  const cols = countSegmentsByGap(colIsGap)
  const rows = countSegmentsByGap(rowIsGap)
  return { cols, rows }
}

async function handleFiles(files: FileList) {
  const list = Array.from(files)
  if (!list.length) return
  const newItems: TrimItem[] = []
  for (const file of list) {
    if (!file.type.startsWith('image/')) continue
    try {
      const url = URL.createObjectURL(file)
      const img = await loadImage(url)
      // 转 dataURL 便于后续处理
      const canvas = document.createElement('canvas')
      canvas.width = img.naturalWidth
      canvas.height = img.naturalHeight
      canvas.getContext('2d')!.drawImage(img, 0, 0)
      const dataUrl = canvas.toDataURL('image/png')
      URL.revokeObjectURL(url)
      // 自动识别行列（默认开启）
      let cols = defaultCols.value
      let rows = 0
      if (autoDetect.value) {
        try {
          const grid = await detectGrid(img)
          cols = grid.cols
          rows = grid.rows
          emit('toast', `${file.name} 自动识别: ${cols} 列 × ${rows} 行`, 'info')
        } catch (e) {
          emit('toast', `${file.name} 自动识别失败: ${(e as Error).message}，已回退到 ${cols} 列`, 'warning')
        }
      }
      const name = file.name.replace(/\.[^.]+$/, '')
      newItems.push({
        id: nextId++,
        name,
        originalUrl: dataUrl,
        trimmedUrl: '',
        originalW: img.naturalWidth,
        originalH: img.naturalHeight,
        trimmedW: 0,
        trimmedH: 0,
        cols,
        rows,
        frameCount: 0,
        status: 'pending',
        savedBytes: 0,
        frames: [],
        userEdited: false,
      } as TrimItem)
    } catch (e) {
      emit('toast', `${file.name} 加载失败`, 'error')
    }
  }
  items.value.push(...newItems)
  if (newItems.length) {
    emit('status', `已添加 ${newItems.length} 张图片`)
  }
}

// 重新识别所有图片的行列（跳过用户已手动调整过的）
async function redetectAll() {
  if (!items.value.length) return
  emit('loading', true, '重新识别行列')
  try {
    for (const item of items.value) {
      if (item.userEdited) {
        emit('toast', `${item.name}: 跳过（用户已手动调整）`, 'info')
        continue
      }
      try {
        const img = await loadImage(item.originalUrl)
        const grid = await detectGrid(img)
        item.cols = grid.cols
        item.rows = grid.rows
        emit('toast', `${item.name}: ${grid.cols} 列 × ${grid.rows} 行`, 'info')
      } catch (e) {
        emit('toast', `${item.name} 识别失败: ${(e as Error).message}`, 'warning')
      }
    }
  } finally {
    emit('loading', false)
  }
}

// ============ 核心：切分 + 逐帧 trim + 紧凑重组 ============

// 切分精灵图为 ImageData 数组
// 支持三种模式：
//   1. cols=1 且 rows=0/1：单图模式（不切分）
//   2. cols>1 且 rows=0：仅指定列数，行数按 cellW=cellH（正方形单元格）推算
//   3. cols>1 且 rows>0：完全指定网格（支持矩形单元格 cellW != cellH）
async function sliceToFrames(item: TrimItem): Promise<{ frames: ImageData[]; rows: number; cellW: number; cellH: number }> {
  const imgData = await urlToImageData(item.originalUrl)
  const w = item.originalW, h = item.originalH
  const cols = Math.max(1, item.cols)
  const cellW = Math.floor(w / cols)
  // 行数：用户指定时用用户值；否则按正方形单元格推算
  const rows = item.rows > 0
    ? item.rows
    : Math.ceil(h / Math.max(1, cellW))
  // 行高：用户指定行数时按 h/rows 算；否则等于 cellW（正方形）
  const cellH = item.rows > 0
    ? Math.floor(h / rows)
    : cellW
  const frames: ImageData[] = []
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const x = c * cellW
      const y = r * cellH
      if (x >= w || y >= h) continue
      const fw = Math.min(cellW, w - x)
      const fh = Math.min(cellH, h - y)
      const frameData = new ImageData(fw, fh)
      // 复制像素
      for (let row = 0; row < fh; row++) {
        const srcStart = ((y + row) * w + x) * 4
        const dstStart = row * fw * 4
        for (let i = 0; i < fw * 4; i++) {
          frameData.data[dstStart + i] = imgData.data[srcStart + i]
        }
      }
      frames.push(frameData)
    }
  }
  return { frames, rows, cellW, cellH }
}

// 对所有帧执行 trim，返回 trim 结果数组
function trimAllFrames(frames: ImageData[]): FrameTrimInfo[] {
  const results: FrameTrimInfo[] = []
  for (const frame of frames) {
    const trimRes: TrimResult = trimFrame(frame)
    // 全透明帧处理
    if (trimRes.bounds.w <= 1 && trimRes.bounds.h <= 1) {
      results.push({
        data: trimRes.data,
        bounds: trimRes.bounds,
        sourceBounds: trimRes.bounds,
      })
    } else {
      results.push({
        data: trimRes.data,
        bounds: trimRes.bounds,
        sourceBounds: trimRes.bounds,
      })
    }
  }
  return results
}

// 计算重组后每个格子的尺寸
// 模式 A（默认）：每行/每列的格子尺寸 = 该行/列中最大 trim 尺寸（紧凑无空白）
// 模式 B（统一格子）：所有格子尺寸 = 全局最大 trim 尺寸（保留相对位置但有空白）
// 默认采用 A，能彻底消除帧间空白
function computeCellSize(trims: FrameTrimInfo[], cols: number): {
  cellW: number; cellH: number;  // 全局最大（用于画布尺寸估算）
  rowHeights: number[];           // 每行的格子高度
  colWidths: number[];            // 每列的格子宽度
} {
  const rows = Math.ceil(trims.length / cols)
  const rowHeights = new Array(rows).fill(1)
  const colWidths = new Array(cols).fill(1)
  let maxW = 1, maxH = 1
  trims.forEach((t, i) => {
    if (t.bounds.w <= 1 && t.bounds.h <= 1) return
    const col = i % cols
    const row = Math.floor(i / cols)
    if (t.bounds.w > colWidths[col]) colWidths[col] = t.bounds.w
    if (t.bounds.h > rowHeights[row]) rowHeights[row] = t.bounds.h
    if (t.bounds.w > maxW) maxW = t.bounds.w
    if (t.bounds.h > maxH) maxH = t.bounds.h
  })
  // 加 padding
  for (let i = 0; i < rowHeights.length; i++) rowHeights[i] += padding.value * 2
  for (let i = 0; i < colWidths.length; i++) colWidths[i] += padding.value * 2
  return {
    cellW: maxW + padding.value * 2,
    cellH: maxH + padding.value * 2,
    rowHeights,
    colWidths,
  }
}

// 重组为紧凑精灵图：每行高度=该行最大trim高度，每列宽度=该列最大trim宽度
// 这样帧间完全没有空白（除了用户指定的 padding）
function reassembleSprite(
  trims: FrameTrimInfo[],
  cols: number,
  cellInfo: { rowHeights: number[]; colWidths: number[] },
  align: 'top' | 'center' | 'bottom',
): ImageData {
  const { rowHeights, colWidths } = cellInfo
  // 计算每行/每列的起始偏移
  const rowOffsets: number[] = [0]
  for (let i = 0; i < rowHeights.length - 1; i++) {
    rowOffsets.push(rowOffsets[i] + rowHeights[i])
  }
  const colOffsets: number[] = [0]
  for (let i = 0; i < colWidths.length - 1; i++) {
    colOffsets.push(colOffsets[i] + colWidths[i])
  }
  const totalW = colWidths.reduce((a, b) => a + b, 0)
  const totalH = rowHeights.reduce((a, b) => a + b, 0)
  const canvas = new ImageData(Math.max(1, totalW), Math.max(1, totalH))
  trims.forEach((trim, i) => {
    if (trim.bounds.w <= 1 && trim.bounds.h <= 1) return
    const col = i % cols
    const row = Math.floor(i / cols)
    const cellW = colWidths[col]
    const cellH = rowHeights[row]
    // 帧在格内的位置（按 align 对齐）
    const offsetX = colOffsets[col] + Math.floor((cellW - trim.bounds.w) / 2)
    let offsetY: number
    if (align === 'top') {
      offsetY = rowOffsets[row] + padding.value
    } else if (align === 'bottom') {
      offsetY = rowOffsets[row] + cellH - trim.bounds.h - padding.value
    } else {
      offsetY = rowOffsets[row] + Math.floor((cellH - trim.bounds.h) / 2)
    }
    // 复制 trim 后的像素到画布
    const src = trim.data
    for (let y = 0; y < trim.bounds.h; y++) {
      for (let x = 0; x < trim.bounds.w; x++) {
        const dx = offsetX + x
        const dy = offsetY + y
        if (dx < 0 || dx >= totalW || dy < 0 || dy >= totalH) continue
        const srcIdx = (y * trim.bounds.w + x) * 4
        const dstIdx = (dy * totalW + dx) * 4
        canvas.data[dstIdx] = src.data[srcIdx]
        canvas.data[dstIdx + 1] = src.data[srcIdx + 1]
        canvas.data[dstIdx + 2] = src.data[srcIdx + 2]
        canvas.data[dstIdx + 3] = src.data[srcIdx + 3]
      }
    }
  })
  return canvas
}

// ============ 背景色处理 ============

// 自动采样背景色：取图片四角周围 5x5 像素的平均色作为背景色
function autoSampleBgColor(imgData: ImageData): [number, number, number] {
  const { width, height, data } = imgData
  const corners = [
    [0, 0],
    [width - 1, 0],
    [0, height - 1],
    [width - 1, height - 1],
  ]
  let r = 0, g = 0, b = 0, count = 0
  for (const [cx, cy] of corners) {
    for (let dy = -2; dy <= 2; dy++) {
      for (let dx = -2; dx <= 2; dx++) {
        const x = Math.max(0, Math.min(width - 1, cx + dx))
        const y = Math.max(0, Math.min(height - 1, cy + dy))
        const idx = (y * width + x) * 4
        r += data[idx]
        g += data[idx + 1]
        b += data[idx + 2]
        count++
      }
    }
  }
  return [Math.round(r / count), Math.round(g / count), Math.round(b / count)]
}

// 移除背景色：把与 bgColor 颜色距离 ≤ tolerance 的像素设为透明
// 这样无论背景是白色、黑色、绿色或其他纯色，都能让 trim 识别出真正的"内容边界"
function removeBgColor(imgData: ImageData, bgColor: [number, number, number], tolerance: number): ImageData {
  const { width, height, data } = imgData
  const out = new ImageData(width, height)
  // tolerance 0-100 → 实际 RGB 距离阈值 0-441（sqrt(3)*255）
  const maxDist = (tolerance / 100) * 441
  for (let i = 0; i < data.length; i += 4) {
    const dr = data[i] - bgColor[0]
    const dg = data[i + 1] - bgColor[1]
    const db = data[i + 2] - bgColor[2]
    const dist = Math.sqrt(dr * dr + dg * dg + db * db)
    if (dist <= maxDist) {
      // 背景色像素：alpha 设为 0
      out.data[i] = 0
      out.data[i + 1] = 0
      out.data[i + 2] = 0
      out.data[i + 3] = 0
    } else {
      // 内容像素：保留原色和 alpha
      out.data[i] = data[i]
      out.data[i + 1] = data[i + 1]
      out.data[i + 2] = data[i + 2]
      out.data[i + 3] = data[i + 3]
    }
  }
  return out
}

// 预处理：根据 bgMode 把背景变透明，让后续 trim 能识别内容边界
function preprocessBackground(imgData: ImageData): ImageData {
  if (bgMode.value === 'transparent') return imgData
  const bgColor = bgMode.value === 'auto'
    ? autoSampleBgColor(imgData)
    : customBgColor.value
  return removeBgColor(imgData, bgColor, bgTolerance.value)
}

// 手动选色 input[type=color] 回调
function onCustomColorPick(e: Event) {
  const val = (e.target as HTMLInputElement).value  // #rrggbb
  const r = parseInt(val.slice(1, 3), 16)
  const g = parseInt(val.slice(3, 5), 16)
  const b = parseInt(val.slice(5, 7), 16)
  customBgColor.value = [r, g, b]
}

// ============ 处理单张 ============

async function trimOne(item: TrimItem) {
  try {
    // 单图模式（cols=1）：直接 trim 整图
    if (item.cols <= 1) {
      const original = await urlToImageData(item.originalUrl)
      // 背景预处理：把纯色背景变透明，让 trim 能识别真正内容边界
      const sourceData = preprocessBackground(original)
      let trimSource = sourceData
      if (padding.value > 0) {
        trimSource = padImageData(sourceData, padding.value)
      }
      const result = trimFrame(trimSource)
      if (result.bounds.w <= 1 && result.bounds.h <= 1) {
        if (skipTransparent.value) {
          item.status = 'skipped'
          emit('toast', `${item.name} 全透明，已跳过`, 'info')
          return
        }
      }
      const origPixels = item.originalW * item.originalH
      const trimPixels = result.bounds.w * result.bounds.h
      item.savedBytes = Math.max(0, (origPixels - trimPixels) * 4)
      item.trimmedUrl = imageDataToDataURL(result.data)
      item.trimmedW = result.bounds.w
      item.trimmedH = result.bounds.h
      item.frameCount = 1
      item.rows = 1
      item.status = 'done'
      emit('status', `${item.name}: ${original.width}×${original.height} → ${result.bounds.w}×${result.bounds.h}`)
      return
    }

    // 精灵图模式：切分 → 背景预处理 → 逐帧 trim → 紧凑重组
    const sliced = await sliceToFrames(item)
    // 对每帧做背景预处理（让纯色背景变透明）
    const processedFrames = sliced.frames.map(f => preprocessBackground(f))
    const trims = trimAllFrames(processedFrames)

    // 检查是否全部透明
    const allTransparent = trims.every(t => t.bounds.w <= 1 && t.bounds.h <= 1)
    if (allTransparent) {
      if (skipTransparent.value) {
        item.status = 'skipped'
        emit('toast', `${item.name} 全透明，已跳过`, 'info')
        return
      }
    }

    const cellInfo = computeCellSize(trims, item.cols)
    const reassembled = reassembleSprite(trims, item.cols, cellInfo, alignMode.value)

    const origPixels = item.originalW * item.originalH
    const trimPixels = reassembled.width * reassembled.height
    item.savedBytes = Math.max(0, (origPixels - trimPixels) * 4)
    item.trimmedUrl = imageDataToDataURL(reassembled)
    item.trimmedW = reassembled.width
    item.trimmedH = reassembled.height
    item.frameCount = processedFrames.length
    item.rows = sliced.rows
    item.status = 'done'
    // 保存每帧原始数据，供帧裁剪功能使用（cropBox 默认留 10% 边距便于看见裁剪框）
    item.frames = sliced.frames.map((f) => {
      const marginX = Math.floor(f.width * 0.1)
      const marginY = Math.floor(f.height * 0.1)
      return {
          url: imageDataToDataURL(f),
          w: f.width,
          h: f.height,
          cropBox: {
            x: marginX,
            y: marginY,
            w: f.width - marginX * 2,
            h: f.height - marginY * 2,
          },
        }
      })
    emit('status', `${item.name}: ${item.originalW}×${item.originalH} → ${reassembled.width}×${reassembled.height} (${processedFrames.length} 帧)`)
  } catch (e) {
    item.status = 'error'
    emit('toast', `${item.name} 处理失败: ${(e as Error).message}`, 'error')
  }
}

// 给 ImageData 四周加 padding 透明边距
function padImageData(imgData: ImageData, pad: number): ImageData {
  const w = imgData.width, h = imgData.height
  const newW = w + pad * 2, newH = h + pad * 2
  const out = new ImageData(newW, newH)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const srcIdx = (y * w + x) * 4
      const dstIdx = ((y + pad) * newW + (x + pad)) * 4
      out.data[dstIdx] = imgData.data[srcIdx]
      out.data[dstIdx + 1] = imgData.data[srcIdx + 1]
      out.data[dstIdx + 2] = imgData.data[srcIdx + 2]
      out.data[dstIdx + 3] = imgData.data[srcIdx + 3]
    }
  }
  return out
}

// ============ 批量处理 ============

async function trimAll() {
  if (!items.value.length) {
    emit('toast', t('trimNoCharacters') || '请先上传图片', 'warning')
    return
  }
  emit('loading', true, t('processing'))
  let done = 0, skipped = 0
  try {
    // 不跳过已处理项：允许调整参数后重新处理（trimOne 每次都从原图重新加载）
    for (const item of items.value) {
      // 重置状态为 pending，让 trimOne 重新处理
      const before: TrimItem['status'] = item.status
      if (before === 'done' || before === 'skipped' || before === 'error') {
        item.status = 'pending'
      }
      await trimOne(item)
      // trimOne 会修改 item.status，重新读取后判断
      const after: TrimItem['status'] = item.status
      if (after === 'done') done++
      else if (after === 'skipped') skipped++
    }
    emit('toast', `${t('trimDone') || '已去除空白'} (处理 ${done}, 跳过 ${skipped})`, 'success')
  } finally {
    emit('loading', false)
  }
}

// ============ 下载 ============

function downloadOne(item: TrimItem) {
  if (!item.trimmedUrl) {
    emit('toast', '请先处理该图片', 'warning')
    return
  }
  saveAs(item.trimmedUrl, `${item.name}_trim.png`)
}

async function downloadAll() {
  const done = items.value.filter(i => i.status === 'done' && i.trimmedUrl)
  if (!done.length) {
    emit('toast', '请先处理图片', 'warning')
    return
  }
  emit('loading', true, '打包中...')
  try {
    const zip = new JSZip()
    for (const item of done) {
      const base64 = item.trimmedUrl.split(',')[1]
      zip.file(`${item.name}_trim.png`, base64, { base64: true })
    }
    const blob = await zip.generateAsync({ type: 'blob' })
    saveAs(blob, `trimmed_${Date.now()}.zip`)
    emit('toast', `已打包 ${done.length} 张图片`, 'success')
  } catch (e) {
    emit('toast', '打包失败', 'error')
  } finally {
    emit('loading', false)
  }
}

// ============ 其他操作 ============

function clearAll() {
  items.value = []
  emit('status', t('ready'))
}

function removeItem(id: number) {
  items.value = items.value.filter(i => i.id !== id)
}

// 修改列数/行数后重置该项为待处理（需重新切分）
// 同时标记 userEdited=true，避免后续"重新识别"覆盖用户手动调整
function onGridChange(item: TrimItem) {
  item.userEdited = true
  if (item.status === 'done') {
    item.status = 'pending'
    item.trimmedUrl = ''
    item.trimmedW = 0
    item.trimmedH = 0
  }
}

// 统计
const stats = ref({ total: 0, done: 0, skipped: 0 })
function updateStats() {
  stats.value = {
    total: items.value.length,
    done: items.value.filter(i => i.status === 'done').length,
    skipped: items.value.filter(i => i.status === 'skipped').length,
  }
}
watch(items, updateStats, { deep: true })
</script>

<template>
  <div class="p-6 max-w-7xl mx-auto">
    <!-- 页头 -->
    <div class="flex items-center justify-between mb-6">
      <div>
        <h1 class="text-xl font-bold text-af-ink flex items-center gap-2">
          {{ t('trimFramesTitle') }}
          <HelpBtn :text="t('trimFramesHelp')" />
        </h1>
        <p class="text-xs text-af-muted mt-1">{{ t('trimFramesDesc') }}</p>
      </div>
      <div class="flex items-center gap-2">
        <button v-if="items.length" class="btn-secondary btn-sm" @click="clearAll">{{ t('clear') }}</button>
        <button v-if="items.length" class="btn-primary btn-sm" @click="trimAll">{{ t('trimFramesAll') }}</button>
        <button v-if="stats.done" class="btn-secondary btn-sm" @click="downloadAll">
          {{ t('downloadAll') }} ({{ stats.done }})
        </button>
      </div>
    </div>

    <!-- 上传区 -->
    <div class="bg-af-surface border border-af-rule rounded-lg p-4 mb-4">
      <UploadZone :multiple="true" accept="image/png,image/jpeg" :prompt="t('uploadImages')" :hint="t('uploadImagesHint')" @files="handleFiles" />
    </div>

    <!-- 使用说明 -->
    <div v-if="items.length" class="bg-af-warning/10 border border-af-warning/30 rounded-lg p-3 mb-4 text-xs text-af-ink leading-relaxed">
      <div class="font-semibold text-af-warning mb-1">使用说明</div>
      <div>· <b>背景模式</b>：透明背景（PNG 带 alpha）→ 选"透明"；纯色背景（白/黑/绿等）→ 选"自动识别"或"手动选色"。</div>
      <div>· <b>单图模式（列数=1）</b>：直接裁掉整图外围空白。适合单角色图。</div>
      <div>· <b>精灵图模式（列数&gt;1）</b>：按"列数×行数"切分 → 逐帧去背景 → 逐帧 trim → 紧凑重组。</div>
      <div>· 处理纯色背景精灵图时，<b>必须把"背景模式"切换为"自动识别"或"手动选色"</b>，否则不会有效果。</div>
    </div>

    <!-- 全局选项 -->
    <div v-if="items.length" class="bg-af-surface border border-af-rule rounded-lg p-3 mb-4 flex items-center gap-6 flex-wrap">
      <label class="flex items-center gap-2 text-sm">
        <span class="text-af-muted">背景模式</span>
        <select v-model="bgMode" class="form-input">
          <option value="transparent">透明背景</option>
          <option value="auto">自动识别背景色</option>
          <option value="custom">手动选色</option>
        </select>
      </label>
      <label v-if="bgMode === 'custom'" class="flex items-center gap-2 text-sm">
        <span class="text-af-muted">背景色</span>
        <input
          type="color"
          :value="`#${customBgColor[0].toString(16).padStart(2, '0')}${customBgColor[1].toString(16).padStart(2, '0')}${customBgColor[2].toString(16).padStart(2, '0')}`"
          @input="onCustomColorPick($event)"
          class="w-8 h-8 rounded cursor-pointer border border-af-rule"
        />
      </label>
      <label v-if="bgMode !== 'transparent'" class="flex items-center gap-2 text-sm">
        <span class="text-af-muted">容差</span>
        <input v-model.number="bgTolerance" type="range" min="0" max="100" class="w-24" />
        <span class="text-af-muted text-xs w-8">{{ bgTolerance }}</span>
      </label>
      <label class="flex items-center gap-2 text-sm">
        <input v-model="autoDetect" type="checkbox" class="rounded" />
        <span class="text-af-ink">自动识别行列</span>
      </label>
      <label v-if="!autoDetect" class="flex items-center gap-2 text-sm">
        <span class="text-af-muted">默认列数</span>
        <input v-model.number="defaultCols" type="number" min="1" max="32" class="form-input w-20" />
      </label>
      <button
        v-if="autoDetect && items.length"
        type="button"
        class="px-2 py-1 bg-white/10 text-af-ink rounded text-xs hover:bg-white/20 transition-colors"
        @click="redetectAll"
        title="用当前容差/背景模式重新识别所有图片的行列"
      >重新识别</button>
      <label class="flex items-center gap-2 text-sm">
        <span class="text-af-muted">帧内对齐</span>
        <select v-model="alignMode" class="form-input">
          <option value="top">顶部</option>
          <option value="center">居中</option>
          <option value="bottom">底部</option>
        </select>
      </label>
      <label class="flex items-center gap-2 text-sm">
        <input v-model="skipTransparent" type="checkbox" class="rounded" />
        <span class="text-af-ink">跳过全透明帧</span>
      </label>
      <label class="flex items-center gap-2 text-sm">
        <span class="text-af-muted">保留边距</span>
        <input v-model.number="padding" type="number" min="0" max="50" class="form-input w-20" />
        <span class="text-af-muted text-xs">px</span>
      </label>
    </div>

    <!-- 图片列表 -->
    <div v-if="items.length" class="grid grid-cols-1 md:grid-cols-2 gap-4">
      <div v-for="item in items" :key="item.id" class="bg-af-surface border border-af-rule rounded-lg p-3">
        <!-- 网格配置：列数 + 行数 -->
        <div class="flex items-center gap-2 mb-2 text-xs flex-wrap">
          <span class="text-af-muted">列数</span>
          <input
            v-model.number="item.cols"
            type="number"
            min="1"
            max="32"
            class="form-input w-16"
            @change="onGridChange(item)"
          />
          <span class="text-af-muted">行数</span>
          <input
            v-model.number="item.rows"
            type="number"
            min="0"
            max="32"
            placeholder="自动"
            class="form-input w-16"
            @change="onGridChange(item)"
          />
          <span class="text-af-muted text-[10px]">(0=自动按正方形)</span>
          <span class="text-af-muted">| 帧数: {{ item.frameCount || '?' }}</span>
        </div>

        <!-- 缩略图对比（点击放大预览） -->
        <div class="grid grid-cols-2 gap-2 mb-2">
          <div class="relative group cursor-zoom-in" @click="openPreview(item)">
            <img :src="item.originalUrl" class="w-full aspect-square object-contain bg-af-bg rounded border border-af-rule transition-opacity group-hover:opacity-90" />
            <div class="absolute top-1 left-1 text-[10px] bg-af-bg/80 text-af-muted px-1.5 py-0.5 rounded">{{ t('original') }}</div>
            <div class="absolute bottom-1 right-1 text-[10px] bg-af-bg/80 text-af-muted px-1.5 py-0.5 rounded">{{ item.originalW }}×{{ item.originalH }}</div>
            <!-- 放大镜提示 -->
            <div class="absolute inset-0 flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity pointer-events-none">
              <div class="w-8 h-8 rounded-full bg-black/60 flex items-center justify-center text-white text-sm">🔍</div>
            </div>
          </div>
          <div class="relative group cursor-zoom-in" @click="openPreview(item)">
            <img v-if="item.trimmedUrl" :src="item.trimmedUrl" class="w-full aspect-square object-contain bg-af-bg rounded border border-af-rule transition-opacity group-hover:opacity-90" />
            <div v-else class="w-full aspect-square flex items-center justify-center bg-af-bg rounded border border-af-rule text-af-muted text-xs">{{ t('pending') }}</div>
            <div class="absolute top-1 left-1 text-[10px] bg-af-bg/80 text-af-muted px-1.5 py-0.5 rounded">{{ t('after') }}</div>
            <div v-if="item.trimmedW" class="absolute bottom-1 right-1 text-[10px] bg-af-accent/80 text-white px-1.5 py-0.5 rounded">{{ item.trimmedW }}×{{ item.trimmedH }}</div>
            <!-- 放大镜提示 -->
            <div v-if="item.trimmedUrl" class="absolute inset-0 flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity pointer-events-none">
              <div class="w-8 h-8 rounded-full bg-black/60 flex items-center justify-center text-white text-sm">🔍</div>
            </div>
          </div>
        </div>

        <!-- 文件名和操作 -->
        <div class="flex items-center justify-between gap-2">
          <div class="flex-1 min-w-0">
            <div class="text-sm font-medium text-af-ink truncate">{{ item.name }}</div>
            <div class="text-xs text-af-muted">
              <span v-if="item.status === 'done'">已节省 {{ Math.round(item.savedBytes / 1024) }}KB</span>
              <span v-else-if="item.status === 'skipped'">已跳过（全透明）</span>
              <span v-else-if="item.status === 'error'">处理失败</span>
              <span v-else>待处理</span>
            </div>
          </div>
          <div class="flex items-center gap-1">
            <button class="btn-secondary btn-sm" @click="trimOne(item)">
              {{ item.status === 'done' ? '重新处理' : '处理' }}
            </button>
            <button
              class="btn-secondary btn-sm"
              @click="toggleCrop(item)"
              title="把每帧分割成单独图片，独立调整每帧裁剪区域"
            >手动裁剪</button>
            <button v-if="item.trimmedUrl" class="btn-secondary btn-sm" @click="downloadOne(item)">下载</button>
            <button class="btn-secondary btn-sm" @click="removeItem(item.id)">×</button>
          </div>
        </div>
      </div>
    </div>

    <!-- 空状态 -->
    <div v-else class="text-center py-16 text-af-muted">
      <div class="text-4xl mb-3">✂️</div>
      <div class="text-sm">{{ t('trimEmptyHint') || '上传图片以开始去除透明边距' }}</div>
    </div>

    <!-- 放大预览 Modal：点击缩略图弹出全屏对比 -->
    <Teleport to="body">
      <div
        v-if="previewItem"
        class="fixed inset-0 z-[1000] bg-black/80 flex flex-col"
        @click.self="closePreview"
      >
        <!-- 顶部栏：文件名 + 关闭按钮 -->
        <div class="flex items-center justify-between px-5 py-3 border-b border-white/10 shrink-0">
          <div class="flex items-center gap-3 text-white min-w-0">
            <span class="font-medium truncate">{{ previewItem.name }}</span>
            <span class="text-xs text-white/60">|</span>
            <span class="text-xs text-white/60">
              原图 {{ previewItem.originalW }}×{{ previewItem.originalH }}
              <template v-if="previewItem.trimmedUrl">
                → 处理后 {{ previewItem.trimmedW }}×{{ previewItem.trimmedH }}
                (节省 {{ Math.round(previewItem.savedBytes / 1024) }}KB)
              </template>
            </span>
          </div>
          <div class="flex items-center gap-2">
            <button
              v-if="previewItem.trimmedUrl"
              class="px-3 py-1.5 bg-af-accent text-black rounded-md text-sm font-medium hover:bg-af-accent2 transition-colors"
              @click="downloadOne(previewItem)"
            >
              下载
            </button>
            <button
              class="px-3 py-1.5 bg-white/10 text-white rounded-md text-sm hover:bg-white/20 transition-colors"
              @click="closePreview"
            >
              关闭 (ESC)
            </button>
          </div>
        </div>

        <!-- 主体：原图 / 处理图 并排放大显示 -->
        <div class="flex-1 overflow-auto p-5">
          <div class="grid grid-cols-2 gap-5 h-full min-h-[400px]">
            <!-- 原图 -->
            <div class="flex flex-col">
              <div class="text-xs text-white/60 mb-2 shrink-0">{{ t('original') }} · {{ previewItem.originalW }}×{{ previewItem.originalH }}</div>
              <div class="flex-1 flex items-center justify-center bg-white/5 rounded-lg border border-white/10 overflow-hidden p-3">
                <img
                  :src="previewItem.originalUrl"
                  class="max-w-full max-h-full object-contain"
                  style="image-rendering: pixelated"
                />
              </div>
            </div>
            <!-- 处理后 -->
            <div class="flex flex-col">
              <div class="text-xs text-white/60 mb-2 shrink-0">
                {{ t('after') }}
                <template v-if="previewItem.trimmedUrl">· {{ previewItem.trimmedW }}×{{ previewItem.trimmedH }}</template>
              </div>
              <div class="flex-1 flex items-center justify-center bg-white/5 rounded-lg border border-white/10 overflow-hidden p-3">
                <img
                  v-if="previewItem.trimmedUrl"
                  :src="previewItem.trimmedUrl"
                  class="max-w-full max-h-full object-contain"
                  style="image-rendering: pixelated"
                />
                <div v-else class="text-white/40 text-sm">{{ t('pending') }}</div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </Teleport>

    <!-- 手动裁剪全屏 Modal：把每帧分割成单独图片，每帧独立裁剪框 -->
    <Teleport to="body">
      <div
        v-if="cropItem"
        class="fixed inset-0 z-[1001] bg-black/85 flex flex-col"
        @click.self="closeCrop"
      >
        <!-- 顶部栏 -->
        <div class="flex items-center justify-between px-5 py-3 border-b border-white/10 shrink-0">
          <div class="flex items-center gap-3 text-white min-w-0">
            <span class="font-medium truncate">{{ cropItem.name }}</span>
            <span class="text-xs text-white/60">|</span>
            <span class="text-xs text-white/60">
              {{ cropItem.originalW }}×{{ cropItem.originalH }} ·
              共 {{ cropItem.frames.length }} 帧 ·
              {{ cropItem.cols }} 列 × {{ Math.ceil(cropItem.frames.length / cropItem.cols) }} 行
            </span>
          </div>
          <div class="flex items-center gap-2">
            <button
              class="px-3 py-1.5 bg-white/10 text-white rounded-md text-sm hover:bg-white/20 transition-colors"
              @click="resetAllFrameCrop(cropItem)"
              title="把所有帧裁剪框重置为整帧"
            >重置全部</button>
            <button
              class="px-3 py-1.5 bg-af-accent text-black rounded-md text-sm font-medium hover:bg-af-accent2 transition-colors"
              @click="applyFrameCrop(cropItem)"
            >应用帧裁剪</button>
            <button
              class="px-3 py-1.5 bg-white/10 text-white rounded-md text-sm hover:bg-white/20 transition-colors"
              @click="closeCrop"
            >关闭 (ESC)</button>
          </div>
        </div>

        <!-- 操作提示 -->
        <div class="px-5 py-2 text-xs text-white/70 shrink-0 border-b border-white/5">
          <span class="text-af-accent">· 拖拽</span>裁剪框中间移动位置
          <span class="text-af-accent ml-3">· 拖拽</span>8 个边角手柄调整大小
          <span class="text-af-accent ml-3">· 双击</span>裁剪框重置该帧
          <span class="text-af-accent ml-3">· 调整完点"应用帧裁剪"按裁剪框裁剪每帧并 trim 重组</span>
        </div>

        <!-- 主体：每帧独立卡片，各自带裁剪框 + 8 手柄；flex 布局自适应换行 -->
        <div class="flex-1 overflow-auto p-5">
          <div class="flex flex-wrap gap-4 justify-center">
            <div
              v-for="(frame, fIdx) in cropItem.frames"
              :key="'crop-frame-' + cropItem.id + '-' + fIdx"
              class="relative bg-white/5 rounded-lg border border-white/10 p-2 flex flex-col shrink-0"
              :style="{ width: (frame.w + 16) + 'px' }"
            >
              <!-- 帧序号 + 原始尺寸 + 裁剪框信息 -->
              <div class="flex items-center justify-between mb-2 text-xs shrink-0">
                <span class="text-white/70">#{{ fIdx + 1 }}</span>
                <span class="text-af-accent">{{ frame.cropBox.w }}×{{ frame.cropBox.h }}</span>
              </div>
              <!-- 帧图片容器（1:1 原始像素） -->
              <div
                class="relative select-none"
                :style="{
                  width: frame.w + 'px',
                  height: frame.h + 'px'
                }"
              >
                <!-- 帧原图（底层） -->
                <img
                  :src="frame.url"
                  class="absolute top-0 left-0 block"
                  :style="{
                    width: frame.w + 'px',
                    height: frame.h + 'px',
                    imageRendering: 'pixelated'
                  }"
                />
                  <!-- 暗化层：4 个 div 条覆盖裁剪框外部区域（替代 9999px boxShadow，避免渲染失败） -->
                  <div class="absolute bg-black/55 pointer-events-none" :style="{ top: '0', left: '0', right: '0', height: frame.cropBox.y + 'px' }"></div>
                  <div class="absolute bg-black/55 pointer-events-none" :style="{ top: (frame.cropBox.y + frame.cropBox.h) + 'px', left: '0', right: '0', bottom: '0' }"></div>
                  <div class="absolute bg-black/55 pointer-events-none" :style="{ top: frame.cropBox.y + 'px', left: '0', width: frame.cropBox.x + 'px', height: frame.cropBox.h + 'px' }"></div>
                  <div class="absolute bg-black/55 pointer-events-none" :style="{ top: frame.cropBox.y + 'px', left: (frame.cropBox.x + frame.cropBox.w) + 'px', right: '0', height: frame.cropBox.h + 'px' }"></div>
                  <!-- 裁剪框：绿色边框，内部挖洞图显示原图对应区域 -->
                  <!-- 注意：裁剪框本身不能 overflow-hidden，否则 8 个手柄会被裁掉 -->
                  <div
                    class="absolute border-2 border-af-accent cursor-move"
                    :style="{
                      left: frame.cropBox.x + 'px',
                      top: frame.cropBox.y + 'px',
                      width: frame.cropBox.w + 'px',
                      height: frame.cropBox.h + 'px'
                    }"
                    @mousedown="startDragHandle(cropItem, fIdx, 'move', $event)"
                    @dblclick.stop="resetFrameCrop(cropItem, fIdx)"
                    title="拖拽移动 · 双击重置"
                    >
                    <!-- 挖洞图独立容器：只裁挖洞图，不影响手柄 -->
                    <div class="absolute inset-0 overflow-hidden pointer-events-none">
                      <img
                        :src="frame.url"
                        class="absolute block"
                        :style="{
                          width: frame.w + 'px',
                          height: frame.h + 'px',
                          left: (-frame.cropBox.x) + 'px',
                          top: (-frame.cropBox.y) + 'px',
                          imageRendering: 'pixelated'
                        }"
                      />
                    </div>
                    <!-- 8 个手柄：4 角 + 4 边中点 -->
                    <!-- 左上 -->
                    <div
                      class="absolute -top-1.5 -left-1.5 w-3 h-3 bg-af-accent border border-white rounded-sm cursor-nwse-resize"
                      @mousedown.stop="startDragHandle(cropItem, fIdx, 'nw', $event)"
                    ></div>
                    <!-- 上中 -->
                    <div
                      class="absolute -top-1.5 left-1/2 -translate-x-1/2 w-3 h-3 bg-af-accent border border-white rounded-sm cursor-ns-resize"
                      @mousedown.stop="startDragHandle(cropItem, fIdx, 'n', $event)"
                    ></div>
                    <!-- 右上 -->
                    <div
                      class="absolute -top-1.5 -right-1.5 w-3 h-3 bg-af-accent border border-white rounded-sm cursor-nesw-resize"
                      @mousedown.stop="startDragHandle(cropItem, fIdx, 'ne', $event)"
                    ></div>
                    <!-- 右中 -->
                    <div
                      class="absolute top-1/2 -right-1.5 -translate-y-1/2 w-3 h-3 bg-af-accent border border-white rounded-sm cursor-ew-resize"
                      @mousedown.stop="startDragHandle(cropItem, fIdx, 'e', $event)"
                    ></div>
                    <!-- 右下 -->
                    <div
                      class="absolute -bottom-1.5 -right-1.5 w-3 h-3 bg-af-accent border border-white rounded-sm cursor-nwse-resize"
                      @mousedown.stop="startDragHandle(cropItem, fIdx, 'se', $event)"
                    ></div>
                    <!-- 下中 -->
                    <div
                      class="absolute -bottom-1.5 left-1/2 -translate-x-1/2 w-3 h-3 bg-af-accent border border-white rounded-sm cursor-ns-resize"
                      @mousedown.stop="startDragHandle(cropItem, fIdx, 's', $event)"
                    ></div>
                    <!-- 左下 -->
                    <div
                      class="absolute -bottom-1.5 -left-1.5 w-3 h-3 bg-af-accent border border-white rounded-sm cursor-nesw-resize"
                      @mousedown.stop="startDragHandle(cropItem, fIdx, 'sw', $event)"
                    ></div>
                    <!-- 左中 -->
                    <div
                      class="absolute top-1/2 -left-1.5 -translate-y-1/2 w-3 h-3 bg-af-accent border border-white rounded-sm cursor-ew-resize"
                      @mousedown.stop="startDragHandle(cropItem, fIdx, 'w', $event)"
                    ></div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
    </Teleport>

    <!-- 排列画布全屏 Modal：裁剪后让用户拖动帧图自由排列成新精灵图 -->
    <Teleport to="body">
      <div
        v-if="arrangeItem"
        class="fixed inset-0 z-[1002] bg-black/90 flex flex-col"
        @click.self="closeArrange"
      >
        <!-- 顶部栏 -->
        <div class="flex items-center justify-between px-5 py-3 border-b border-white/10 shrink-0">
          <div class="flex items-center gap-3 text-white min-w-0">
            <span class="font-medium truncate">{{ arrangeItem.name }}</span>
            <span class="text-xs text-white/60">|</span>
            <span class="text-xs text-white/60">
              共 {{ arrangeFrames.length }} 帧 · 画布 {{ arrangeCanvasW }}×{{ arrangeCanvasH }}
            </span>
          </div>
          <div class="flex items-center gap-2">
            <!-- 画布尺寸调整：数值变化实时生效 -->
            <div class="flex items-center gap-1 text-xs text-white/80">
              <span>宽</span>
              <input :value="arrangeCanvasW" type="number" min="64" step="32"
                @input="arrangeCanvasW = Math.max(64, Number(($event.target as HTMLInputElement).value) || 64)"
                class="w-16 px-1.5 py-1 bg-white/10 text-white rounded text-xs border border-white/20" />
              <span class="ml-1">高</span>
              <input :value="arrangeCanvasH" type="number" min="64" step="32"
                @input="arrangeCanvasH = Math.max(64, Number(($event.target as HTMLInputElement).value) || 64)"
                class="w-16 px-1.5 py-1 bg-white/10 text-white rounded text-xs border border-white/20" />
            </div>
            <!-- 缩放 -->
            <div class="flex items-center gap-1 text-xs text-white/80">
              <span>缩放</span>
              <input v-model.number="arrangeZoom" type="range" min="0.25" max="2" step="0.25"
                class="w-24 accent-af-accent" />
              <span class="w-8">{{ Math.round(arrangeZoom * 100) }}%</span>
            </div>
            <!-- 自动排列 -->
            <button
              class="px-3 py-1.5 bg-white/10 text-white rounded-md text-sm hover:bg-white/20 transition-colors"
              @click="autoArrangeFrames"
              title="按网格紧凑排列所有帧"
            >自动排列</button>
            <!-- 导出 -->
            <button
              class="px-3 py-1.5 bg-af-accent text-black rounded-md text-sm font-medium hover:bg-af-accent2 transition-colors"
              @click="exportArrangePng"
            >导出 PNG</button>
            <!-- 关闭 -->
            <button
              class="px-3 py-1.5 bg-white/10 text-white rounded-md text-sm hover:bg-white/20 transition-colors"
              @click="closeArrange"
            >关闭 (ESC)</button>
          </div>
        </div>

        <!-- 操作提示 -->
        <div class="px-5 py-2 text-xs text-white/70 shrink-0 border-b border-white/5">
          <span class="text-af-accent">· 拖拽</span>帧图移动位置
          <span class="text-af-accent ml-3">· 调整</span>画布尺寸/缩放查看
          <span class="text-af-accent ml-3">· 点击</span>"自动排列"重置为网格
          <span class="text-af-accent ml-3">· 点击</span>"导出 PNG"下载排列后的精灵图
        </div>

        <!-- 主体：画布区域 -->
        <div class="flex-1 overflow-auto p-5 flex items-start justify-center">
          <!-- 画布：透明背景棋盘格，帧图叠加在上面 -->
          <div
            class="relative bg-[conic-gradient(#222_0%_25%,#1a1a1a_0%_50%,#222_0%_75%,#1a1a1a_0%_100%)] bg-[length:20px_20px] border border-white/20 shadow-2xl"
            :style="{
              width: (arrangeCanvasW * arrangeZoom) + 'px',
              height: (arrangeCanvasH * arrangeZoom) + 'px'
            }"
          >
            <!-- 每帧：虚线边框作为帧间分隔线，hover 时高亮 -->
            <div
              v-for="(f, idx) in arrangeFrames"
              :key="'arr-' + idx"
              class="absolute cursor-move select-none hover:outline hover:outline-2 hover:outline-af-accent"
              :style="{
                left: (f.x * arrangeZoom) + 'px',
                top: (f.y * arrangeZoom) + 'px',
                width: (f.w * arrangeZoom) + 'px',
                height: (f.h * arrangeZoom) + 'px',
                outline: '1px dashed rgba(0, 212, 170, 0.5)',
                outlineOffset: '-1px'
              }"
              @mousedown="startArrangeDrag(idx, $event)"
              :title="`帧 #${idx + 1} · ${f.w}×${f.h} · (${f.x},${f.y})`"
            >
              <img
                :src="f.url"
                class="block w-full h-full pointer-events-none"
                :style="{ imageRendering: arrangeZoom >= 1 ? 'pixelated' : 'auto' }"
                draggable="false"
              />
            </div>
          </div>
        </div>
      </div>
    </Teleport>

  </div>
</template>
