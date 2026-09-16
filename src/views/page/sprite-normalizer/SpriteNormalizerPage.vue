<script setup lang="ts">
// SpriteNormalizerPage：精灵图裁剪与预览页面
// 核心功能：
//   1. 上传精灵图（可批量上传多角色），按列数切分为独立帧
//   2. 去除空白（trim 外圈透明边缘，不改变帧画布尺寸）
//   3. 单帧裁剪（每帧叠加绿色虚线裁剪框，8方向手柄单边独立裁剪）
//      支持同步模式：拖动一帧裁剪框，当前角色所有帧同步更新
//   4. 裁剪后预览对比（原图 vs 裁剪后）
//   5. 导出（单角色 PNG / ZIP 打包）
import { ref, reactive, inject, onMounted, onUnmounted, watch, nextTick } from 'vue'
import { loadImage } from '../../../utils/export'
import {
  urlToImageData,
  imageDataToDataURL,
  trimAndAlignFrames,
  detectSpriteGrid,
  findMainBodyBox,
} from '../../../utils/spriteBounds'
import UploadZone from '../../components/UploadZone.vue'
import HelpBtn from '../../components/HelpBtn.vue'

const t = inject<(key: string) => string>('t', (key) => key)
const emit = defineEmits<{
  (e: 'status', msg: string): void
  (e: 'toast', text: string, type?: 'info' | 'success' | 'warning' | 'error'): void
  (e: 'loading', open: boolean, text?: string): void
}>()

function setStatus(msg: string) { emit('status', msg) }
function toast(text: string, type: any = 'success') { emit('toast', text, type) }
function loading(open: boolean, text: string = '') { emit('loading', open, text) }

// ============ 状态 ============

// 角色（每个角色一张精灵图）列表
interface CharacterSprite {
  id: number
  name: string
  url: string              // 原始精灵图 URL（保留用于预览对比的"原图"）
  width: number
  height: number
  cols: number             // 列数
  rows: number             // 行数
  frames: { url: string; width: number; height: number }[]  // 切分后的帧（会被 trim/裁剪修改）
  // 原始切分后的帧（用于预览对比"裁剪前"），加载时一次性保存，不被后续修改
  originalFrames: { url: string; width: number; height: number }[]
  // 切割精灵结果（自动识别帧网格 + 主体裁剪后的独立帧）
  cutFrames: { url: string; width: number; height: number }[]
  cutOpen: boolean         // 切割结果面板是否展开
  // 帧边距（上下左右扩展像素，默认 0；基于 padBase 重建 char.frames）
  padTop: number
  padBottom: number
  padLeft: number
  padRight: number
  // 未加边距时的帧基准（切分/去空白/裁剪后刷新，供 applyFramePadding 幂等重建）
  padBase: { url: string; width: number; height: number }[]
}

const characters = ref<CharacterSprite[]>([])
let nextId = 1

// 当前步骤：1=上传切分+裁剪 2=预览对比 3=导出
const step = ref(1)

// ============ 步骤 1：上传与切分 ============

// 处理上传：每个文件作为一个角色精灵图
async function handleFiles(files: FileList) {
  const list = Array.from(files)
  if (!list.length) return
  loading(true, t('loading'))
  try {
    for (const file of list) {
      const url = URL.createObjectURL(file)
      const img = await loadImage(url)
      // 自动识别行列网格：扫描透明间隙，紧密排列时按内容接缝推断
      let detectedCols = 1
      let detectedRows = 0
      try {
        const grid = detectSpriteGrid(await urlToImageData(url))
        detectedCols = grid.cols
        detectedRows = grid.rows
      } catch { /* 识别失败静默回退 */ }
      const char: CharacterSprite = {
        id: nextId++,
        name: file.name.replace(/\.[^.]+$/, ''),
        url,
        width: img.naturalWidth,
        height: img.naturalHeight,
        cols: detectedCols,
        rows: detectedRows,
        frames: [],
        originalFrames: [],
        cutFrames: [],
        cutOpen: false,
        padTop: 0,
        padBottom: 0,
        padLeft: 0,
        padRight: 0,
        padBase: [],
      }
      try {
        await sliceCharacter(char)
        // 切分后保存一份原始帧副本（用于预览对比"裁剪前"）
        char.originalFrames = char.frames.map(f => ({ ...f }))
      } catch (e) {
        console.error('[normalizer] sliceCharacter failed:', e)
        char.frames = [{ url: char.url, width: char.width, height: char.height }]
        char.originalFrames = [{ ...char.frames[0] }]
      }
      characters.value.push(char)
    }
    setStatus(t('normalizerUploaded') + ` (${characters.value.length})`)
  } catch (e) {
    toast(t('normalizerUploadFail'), 'error')
  } finally {
    loading(false)
  }
}

// ============ 背景色处理 ============
// 自动采样背景色：取图片四角周围 5x5 像素的平均色
function autoSampleBgColor(imgData: ImageData): [number, number, number] {
  const { width, height, data } = imgData
  const corners = [[0, 0], [width - 1, 0], [0, height - 1], [width - 1, height - 1]]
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
function removeBgColor(imgData: ImageData, bgColor: [number, number, number], tolerance: number): ImageData {
  const { width, height, data } = imgData
  const out = new ImageData(width, height)
  const maxDist = (tolerance / 100) * 441
  for (let i = 0; i < data.length; i += 4) {
    const dr = data[i] - bgColor[0]
    const dg = data[i + 1] - bgColor[1]
    const db = data[i + 2] - bgColor[2]
    const dist = Math.sqrt(dr * dr + dg * dg + db * db)
    if (dist <= maxDist) {
      out.data[i] = 0
      out.data[i + 1] = 0
      out.data[i + 2] = 0
      out.data[i + 3] = 0
    } else {
      out.data[i] = data[i]
      out.data[i + 1] = data[i + 1]
      out.data[i + 2] = data[i + 2]
      out.data[i + 3] = data[i + 3]
    }
  }
  return out
}

// 背景模式：transparent=透明背景，auto=自动检测纯色背景，custom=手动指定背景色
const bgMode = ref<'transparent' | 'auto' | 'custom'>('transparent')
const customBgColor = ref<[number, number, number]>([255, 255, 255])
const bgTolerance = ref(30)

// 预处理：根据 bgMode 把背景变透明
function preprocessBackground(imgData: ImageData): ImageData {
  if (bgMode.value === 'transparent') return imgData
  const bgColor = bgMode.value === 'auto'
    ? autoSampleBgColor(imgData)
    : customBgColor.value
  return removeBgColor(imgData, bgColor, bgTolerance.value)
}

// 手动选色 input[type=color] 回调
function onCustomColorPick(e: Event) {
  const val = (e.target as HTMLInputElement).value
  const r = parseInt(val.slice(1, 3), 16)
  const g = parseInt(val.slice(3, 5), 16)
  const b = parseInt(val.slice(5, 7), 16)
  customBgColor.value = [r, g, b]
}

// 按列数/行数把一张精灵图切分为独立帧（纯函数，不修改任何角色状态）
// 返回每帧的 { url, width, height } 列表。优先用透明间隙检测真实边界，
// 不可靠时回退到均匀网格切分。供 sliceCharacter（写入状态）与 cutCharacterToFrames（识别主体裁剪）复用。
async function sliceImageToFrames(
  url: string,
  cols: number,
  rowsHint: number
): Promise<{ url: string; width: number; height: number }[]> {
  const img = await loadImage(url)
  const cols2 = Math.max(1, Math.floor(cols) || 1)
  if (img.naturalWidth === 0 || img.naturalHeight === 0 || cols2 < 1) {
    return [{ url, width: Math.max(1, img.naturalWidth), height: Math.max(1, img.naturalHeight) }]
  }
  const cellW = Math.max(1, Math.floor(img.naturalWidth / cols2))
  const rows = rowsHint > 0
    ? Math.max(1, Math.floor(rowsHint))
    : Math.max(1, Math.ceil(img.naturalHeight / cellW))
  const cellH = rowsHint > 0
    ? Math.max(1, Math.floor(img.naturalHeight / rows))
    : cellW

  // 导入时只做均匀网格切分：不做透明间隙检测裁剪，也不去除空白
  // 每帧保留原图对应格子的完整内容（连同透明边距），即"单纯导入"
  const xs = Array.from({ length: cols2 + 1 }, (_, i) => Math.min(img.naturalWidth, i * cellW))
  const ys = Array.from({ length: rows + 1 }, (_, i) => Math.min(img.naturalHeight, i * cellH))

  const frames: { url: string; width: number; height: number }[] = []
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols2; c++) {
      const x = xs[c]
      const y = ys[r]
      const fw = xs[c + 1] - x
      const fh = ys[r + 1] - y
      if (fw <= 0 || fh <= 0) continue
      const canvas = document.createElement('canvas')
      canvas.width = fw
      canvas.height = fh
      const ctx = canvas.getContext('2d')!
      ctx.drawImage(img, x, y, fw, fh, 0, 0, fw, fh)
      frames.push({
        url: canvas.toDataURL('image/png'),
        width: fw,
        height: fh,
      })
    }
  }
  return frames
}

// 按列数切分角色精灵图为独立帧（写入角色状态，供预览/裁剪/去除空白使用）
async function sliceCharacter(char: CharacterSprite) {
  const cols = Math.max(1, Math.floor(char.cols) || 1)
  if (char.url) {
    char.frames = await sliceImageToFrames(char.url, cols, char.rows)
  }
  char.cols = cols
  char.rows = char.rows > 0
    ? Math.max(1, Math.floor(char.rows))
    : cols
  char.originalFrames = char.frames.map(f => ({ ...f }))
  // 重新切分后刷新边距基准并保留已设边距
  char.padBase = []
  await applyFramePadding(char)
}

// 修改某角色列数/行数后重新切分
async function onGridChange(char: CharacterSprite) {
  loading(true, t('loading'))
  try {
    await sliceCharacter(char)
    // 重新切分后更新原始帧副本
    char.originalFrames = char.frames.map(f => ({ ...f }))
    setStatus(t('normalizerResliced'))
  } finally {
    loading(false)
  }
}

// 按上/下/左/右边距扩展每帧画布（基于 padBase 重建，幂等不叠加）
// 例：右=10 → 每帧右侧加 10px；默认为 0 时恢复为 padBase（未加边距基准）
async function applyFramePadding(char: CharacterSprite) {
  const pl = Math.max(0, char.padLeft | 0)
  const pr = Math.max(0, char.padRight | 0)
  const pt = Math.max(0, char.padTop | 0)
  const pb = Math.max(0, char.padBottom | 0)
  // 首次或外部改动（切分/去空白/裁剪）后 padBase 已清空，以当前帧为基准
  if (!char.padBase || !char.padBase.length) {
    char.padBase = char.frames.map(f => ({ ...f }))
  }
  if (!pl && !pr && !pt && !pb) {
    char.frames = char.padBase.map(f => ({ ...f }))
    clearStitchedCache()
    return
  }
  const out: { url: string; width: number; height: number }[] = []
  for (const f of char.padBase) {
    const img = await loadImage(f.url)
    const w = f.width + pl + pr
    const h = f.height + pt + pb
    const canvas = document.createElement('canvas')
    canvas.width = w
    canvas.height = h
    const ctx = canvas.getContext('2d')!
    ctx.imageSmoothingEnabled = false
    ctx.drawImage(img, 0, 0, f.width, f.height, pl, pt, f.width, f.height)
    out.push({ url: canvas.toDataURL('image/png'), width: w, height: h })
  }
  char.frames = out
  clearStitchedCache()
}

// 删除角色
function removeCharacter(id: number) {
  const idx = characters.value.findIndex(c => c.id === id)
  if (idx >= 0) characters.value.splice(idx, 1)
}

// 去除某角色所有帧的透明边距（trim）
// 只裁外圈连续透明边，去空白后按脚底齐平对齐（各自尺寸，不缩放内容）
async function trimCharacterFrames(char: CharacterSprite) {
  loading(true, t('processing'))
  try {
    // 收集预处理后的 ImageData
    const processedList: ImageData[] = []
    for (let i = 0; i < char.frames.length; i++) {
      const f = char.frames[i]
      const original = await urlToImageData(f.url)
      processedList.push(preprocessBackground(original))
    }
    // 去透明边 + 脚底齐平（各自尺寸，不缩放内容）
    // useMainBody=false：用简单 alpha>0 包围盒，保留半透明边缘（武器光效/渐变）不被误删
    const aligned = trimAndAlignFrames(processedList, { align: 'bottom', useMainBody: false })
    for (let i = 0; i < aligned.length; i++) {
      char.frames[i] = {
        url: imageDataToDataURL(aligned[i].data),
        width: aligned[i].width,
        height: aligned[i].height,
      }
    }
    // 去空白后刷新边距基准并保留已设边距
    char.padBase = []
    await applyFramePadding(char)
    clearStitchedCache()
    toast(`${t('trimDone') || '已去除空白'} (${char.frames.length}帧)`, 'success')
  } catch (e) {
    toast(t('trimFailed') || '去除空白失败', 'error')
  } finally {
    loading(false)
  }
}

// 批量去除空白（每个角色独立处理，保持角色内每帧大小一致）
async function trimAllCharacters() {
  if (!characters.value.length) {
    toast(t('trimNoCharacters') || '请先上传精灵图', 'warning')
    return
  }
  loading(true, t('processing'))
  let totalFrames = 0
  try {
    for (let ci = 0; ci < characters.value.length; ci++) {
      const char = characters.value[ci]
      // 收集预处理后的 ImageData
      const processedList: ImageData[] = []
      for (let i = 0; i < char.frames.length; i++) {
        totalFrames++
        const f = char.frames[i]
        const original = await urlToImageData(f.url)
        processedList.push(preprocessBackground(original))
      }
      // 去透明边 + 脚底齐平（各自尺寸，不缩放内容，保留半透明边缘）
      const aligned = trimAndAlignFrames(processedList, { align: 'bottom', useMainBody: false })
      for (let i = 0; i < aligned.length; i++) {
        char.frames[i] = {
          url: imageDataToDataURL(aligned[i].data),
          width: aligned[i].width,
          height: aligned[i].height,
        }
      }
      // 去空白后刷新边距基准并保留已设边距
      char.padBase = []
      await applyFramePadding(char)
    }
    clearStitchedCache()
    toast(`${t('trimDone') || '已去除空白'} (${totalFrames}帧)`, 'success')
  } catch (e) {
    toast(t('trimFailed') || '去除空白失败', 'error')
  } finally {
    loading(false)
  }
}

// ============ 单帧裁剪模式（每个帧图独立裁剪框）============
// 在每个帧图上叠加拖拽裁剪框（8方向手柄），应用后按裁剪框裁剪每帧
// 每个角色独立的裁剪模式开关（位于该角色"去除空白"按钮后面）
const frameCropState = reactive<Record<string, {
  enabled: boolean                     // 该角色是否开启单帧裁剪
}>>({})
// 每帧的裁剪框数据，key = `${ci}-${fi}`
const frameCropData = reactive<Record<string, {
  cropBox: { x: number; y: number; w: number; h: number }
}>>({})

// 帧图容器元素引用，用于拖拽时计算显示缩放
const frameCropRefs = reactive<Record<string, HTMLElement>>({})

// 获取或初始化某角色的裁剪模式开关
function getFrameCropEnabled(ci: number): boolean {
  if (!frameCropState[ci]) frameCropState[ci] = { enabled: false }
  return frameCropState[ci].enabled
}

// 切换某角色的单帧裁剪开关
function toggleFrameCrop(ci: number) {
  if (!frameCropState[ci]) frameCropState[ci] = { enabled: false }
  frameCropState[ci].enabled = !frameCropState[ci].enabled
}

// 获取或初始化某帧的裁剪框数据（默认裁剪框 = 整个帧图）
function getFrameCropBox(ci: number, fi: number, frame: { width: number; height: number }) {
  const key = `${ci}-${fi}`
  if (!frameCropData[key]) {
    frameCropData[key] = {
      cropBox: { x: 0, y: 0, w: frame.width, h: frame.height },
    }
  }
  return frameCropData[key]
}

// 计算裁剪框在帧图容器中的显示百分比
function getFrameCropBoxStyle(ci: number, fi: number, frame: { width: number; height: number }) {
  const cb = getFrameCropBox(ci, fi, frame).cropBox
  return {
    left: (cb.x / frame.width * 100) + '%',
    top: (cb.y / frame.height * 100) + '%',
    width: (cb.w / frame.width * 100) + '%',
    height: (cb.h / frame.height * 100) + '%',
  }
}

// 单独调整的帧索引集合（key = `${ci}-${fi}`），单独模式下只拖该帧
const singleAdjustFrames = reactive<Record<string, boolean>>({})

// 拖拽裁剪框：dir = move/nw/n/ne/e/se/s/sw/w
// 同步模式：拖动一帧时，当前角色所有帧的裁剪框按百分比同步移动/缩放
// 单独模式：该帧在 singleAdjustFrames 中标记，只调整该帧
function startFrameCropDrag(e: MouseEvent, dir: string, ci: number, fi: number, frame: { width: number; height: number }) {
  e.preventDefault()
  e.stopPropagation()
  const container = frameCropRefs[`${ci}-${fi}`]
  if (!container) return
  const data = getFrameCropBox(ci, fi, frame)
  const rect = container.getBoundingClientRect()
  // 显示尺寸 → 原图像素的缩放比
  const scaleX = frame.width / rect.width
  const scaleY = frame.height / rect.height
  const startMX = e.clientX
  const startMY = e.clientY
  const startBox = { ...data.cropBox }
  // 该帧是否单独调整
  const isSingle = !!singleAdjustFrames[`${ci}-${fi}`]
  const char = characters.value[ci]
  // 同步模式：记录所有帧的起始裁剪框
  const startBoxes: Record<string, { box: { x: number; y: number; w: number; h: number }; frame: { width: number; height: number } }> = {}
  if (!isSingle && char) {
    char.frames.forEach((f, idx) => {
      const d = getFrameCropBox(ci, idx, f)
      startBoxes[`${ci}-${idx}`] = { box: { ...d.cropBox }, frame: { width: f.width, height: f.height } }
    })
  }

  // 计算某帧的新裁剪框（按百分比同步）
  // ev 是当前 mousemove 事件，f 是该帧的尺寸
  // 百分比基于拖拽起始帧（startBox/frame）计算，再映射到各帧尺寸
  function computeNewBox(ev: MouseEvent, f: { width: number; height: number }) {
    // 把 dx/dy 转为当前帧的百分比
    const dx = (ev.clientX - startMX) * scaleX
    const dy = (ev.clientY - startMY) * scaleY
    // 起始框在当前帧的百分比
    const pctX = startBox.x / frame.width
    const pctY = startBox.y / frame.height
    const pctW = startBox.w / frame.width
    const pctH = startBox.h / frame.height
    let nb: { x: number; y: number; w: number; h: number }
    if (dir === 'move') {
      // 移动：按百分比同步到当前帧
      const newPctX = pctX + dx / frame.width
      const newPctY = pctY + dy / frame.height
      let newX = Math.round(newPctX * f.width)
      let newY = Math.round(newPctY * f.height)
      const targetW = Math.round(pctW * f.width)
      const targetH = Math.round(pctH * f.height)
      newX = Math.max(0, Math.min(newX, f.width - targetW))
      newY = Math.max(0, Math.min(newY, f.height - targetH))
      nb = { x: newX, y: newY, w: targetW, h: targetH }
    } else {
      // 8方向手柄：按百分比同步缩放
      let pctNewX = pctX, pctNewY = pctY, pctNewW = pctW, pctNewH = pctH
      const dxPct = dx / frame.width
      const dyPct = dy / frame.height
      if (dir.includes('e')) { pctNewW = pctW + dxPct }
      if (dir.includes('w')) { pctNewX = pctX + dxPct; pctNewW = pctW - dxPct }
      if (dir.includes('s')) { pctNewH = pctH + dyPct }
      if (dir.includes('n')) { pctNewY = pctY + dyPct; pctNewH = pctH - dyPct }
      // 最小 10% 尺寸
      if (pctNewW < 0.1) { pctNewW = 0.1; if (dir.includes('w')) pctNewX = pctX + pctW - 0.1 }
      if (pctNewH < 0.1) { pctNewH = 0.1; if (dir.includes('n')) pctNewY = pctY + pctH - 0.1 }
      // 边界限制
      if (pctNewX < 0) { pctNewW = pctNewW + pctNewX; pctNewX = 0 }
      if (pctNewY < 0) { pctNewH = pctNewH + pctNewY; pctNewY = 0 }
      if (pctNewX + pctNewW > 1) { pctNewW = 1 - pctNewX }
      if (pctNewY + pctNewH > 1) { pctNewH = 1 - pctNewY }
      pctNewW = Math.max(0.1, pctNewW)
      pctNewH = Math.max(0.1, pctNewH)
      nb = {
        x: Math.round(pctNewX * f.width),
        y: Math.round(pctNewY * f.height),
        w: Math.max(10, Math.round(pctNewW * f.width)),
        h: Math.max(10, Math.round(pctNewH * f.height)),
      }
    }
    return nb
  }

  const onMove = (moveEv: MouseEvent) => {
    if (isSingle) {
      // 单独模式：只更新当前帧
      data.cropBox = computeNewBox(moveEv, frame)
    } else if (char) {
      // 同步模式：更新当前角色所有帧（跳过单独调整的帧）
      char.frames.forEach((f, idx) => {
        // 单独调整的帧不参与同步
        if (singleAdjustFrames[`${ci}-${idx}`]) return
        const d = getFrameCropBox(ci, idx, f)
        if (startBoxes[`${ci}-${idx}`]) {
          d.cropBox = computeNewBox(moveEv, f)
        }
      })
    }
  }
  const onUp = () => {
    window.removeEventListener('mousemove', onMove)
    window.removeEventListener('mouseup', onUp)
  }
  window.addEventListener('mousemove', onMove)
  window.addEventListener('mouseup', onUp)
}

// 切换某帧的单独调整模式
function toggleSingleAdjust(ci: number, fi: number) {
  const key = `${ci}-${fi}`
  singleAdjustFrames[key] = !singleAdjustFrames[key]
}

// 判断某帧是否单独调整模式
function isSingleAdjust(ci: number, fi: number): boolean {
  return !!singleAdjustFrames[`${ci}-${fi}`]
}

// 重置某帧裁剪框
function resetFrameCropBox(ci: number, fi: number, frame: { width: number; height: number }) {
  getFrameCropBox(ci, fi, frame).cropBox = { x: 0, y: 0, w: frame.width, h: frame.height }
}

// 重置某角色所有帧裁剪框
function resetAllFrameCrop(ci: number, char: CharacterSprite) {
  char.frames.forEach((f, fi) => {
    getFrameCropBox(ci, fi, f).cropBox = { x: 0, y: 0, w: f.width, h: f.height }
  })
}

// 应用单帧裁剪：按裁剪框裁剪每帧图（crop，不 resize）
async function applyFrameCrop(ci: number, char: CharacterSprite) {
  loading(true, '应用裁剪')
  try {
    let count = 0
    for (let fi = 0; fi < char.frames.length; fi++) {
      const key = `${ci}-${fi}`
      const data = frameCropData[key]
      const f = char.frames[fi]
      if (!data) continue
      const cb = data.cropBox
      // 裁剪框 = 整个帧图则跳过
      if (cb.x === 0 && cb.y === 0 && cb.w === f.width && cb.h === f.height) continue
      const imgData = await urlToImageData(f.url)
      const cx = Math.max(0, Math.min(cb.x, f.width - 1))
      const cy = Math.max(0, Math.min(cb.y, f.height - 1))
      const cw = Math.max(1, Math.min(cb.w, f.width - cx))
      const ch = Math.max(1, Math.min(cb.h, f.height - cy))
      const tmp = document.createElement('canvas')
      tmp.width = imgData.width
      tmp.height = imgData.height
      tmp.getContext('2d')!.putImageData(imgData, 0, 0)
      const out = document.createElement('canvas')
      out.width = cw
      out.height = ch
      const ctx = out.getContext('2d')!
      ctx.imageSmoothingEnabled = false
      ctx.drawImage(tmp, cx, cy, cw, ch, 0, 0, cw, ch)
      char.frames[fi] = { url: out.toDataURL('image/png'), width: cw, height: ch }
      // 重置该帧裁剪框为新帧图
      frameCropData[key] = { cropBox: { x: 0, y: 0, w: cw, h: ch } }
      count++
    }
    if (count > 0) {
      // 裁剪后刷新边距基准并保留已设边距
      char.padBase = []
      await applyFramePadding(char)
      clearStitchedCache()
      toast(`已裁剪 ${char.name} 的 ${count} 帧`, 'success')
    } else {
      toast('没有需要裁剪的帧', 'info')
    }
    // 应用后关闭开关
    if (frameCropState[ci]) frameCropState[ci].enabled = false
  } catch (e) {
    toast('裁剪失败: ' + (e as Error).message, 'error')
  } finally {
    loading(false)
  }
}

// ============ 单帧全屏预览 ============
// 点击帧图放大全屏预览，支持上下帧切换
const framePreviewOpen = ref(false)           // 单帧预览是否打开
const framePreviewCi = ref(0)                  // 当前预览的角色索引
const framePreviewFi = ref(0)                  // 当前预览的帧索引

// 打开单帧预览
function openFramePreview(ci: number, fi: number) {
  framePreviewCi.value = ci
  framePreviewFi.value = fi
  framePreviewOpen.value = true
}

// 上一帧
function prevFramePreview() {
  const char = characters.value[framePreviewCi.value]
  if (!char || !char.frames.length) return
  framePreviewFi.value = (framePreviewFi.value - 1 + char.frames.length) % char.frames.length
}

// 下一帧
function nextFramePreview() {
  const char = characters.value[framePreviewCi.value]
  if (!char || !char.frames.length) return
  framePreviewFi.value = (framePreviewFi.value + 1) % char.frames.length
}

// 关闭单帧预览
function closeFramePreview() {
  framePreviewOpen.value = false
}

// ============ 原图 vs 裁剪后对比预览 ============
// 全屏显示角色原图和裁剪后帧图
const comparePreviewOpen = ref(false)          // 对比预览是否打开
const comparePreviewCi = ref(0)                // 对比预览的角色索引

// 打开对比预览
async function openComparePreview(ci: number) {
  comparePreviewCi.value = ci
  comparePreviewOpen.value = true
  // 拼接处理后的帧图
  await stitchCompareFrames(ci)
}

// 拼接后的帧图 URL（按行列网格拼接）
const compareStitchedUrl = ref('')

// 把处理后帧图按行列网格拼接成一张图
async function stitchCompareFrames(ci: number) {
  const char = characters.value[ci]
  if (!char || !char.frames.length) {
    compareStitchedUrl.value = ''
    return
  }
  const cols = char.cols || 1
  const rows = Math.ceil(char.frames.length / cols)
  // 统一单元尺寸（取所有帧的最大宽高，保证网格对齐）
  let maxW = 0, maxH = 0
  for (const f of char.frames) {
    if (f.width > maxW) maxW = f.width
    if (f.height > maxH) maxH = f.height
  }
  const canvas = document.createElement('canvas')
  canvas.width = maxW * cols
  canvas.height = maxH * rows
  const ctx = canvas.getContext('2d')!
  ctx.imageSmoothingEnabled = false
  for (let i = 0; i < char.frames.length; i++) {
    const f = char.frames[i]
    const r = Math.floor(i / cols)
    const c = i % cols
    const img = await loadImage(f.url)
    // 居中绘制
    const dx = c * maxW + Math.floor((maxW - f.width) / 2)
    const dy = r * maxH + Math.floor((maxH - f.height) / 2)
    ctx.drawImage(img, 0, 0, f.width, f.height, dx, dy, f.width, f.height)
  }
  compareStitchedUrl.value = canvas.toDataURL('image/png')
}

// 关闭对比预览
function closeComparePreview() {
  comparePreviewOpen.value = false
}

// 拼接缓存 Map：key = char.id，value = dataURL
const stitchedCache = reactive<Record<number, string>>({})
// 清空拼接缓存（帧图变化时调用）
function clearStitchedCache() {
  Object.keys(stitchedCache).forEach(k => delete stitchedCache[Number(k)])
}

// 同步获取拼接后的 URL（从缓存取，无则返回空字符串并触发异步生成）
function getStitchedUrl(char: CharacterSprite): string {
  if (stitchedCache[char.id]) return stitchedCache[char.id]
  // 异步生成并缓存
  stitchCharFramesToCache(char)
  return ''
}

// 异步拼接帧图并写入缓存
async function stitchCharFramesToCache(char: CharacterSprite) {
  if (!char || !char.frames.length) return
  const cols = char.cols || 1
  let maxW = 0, maxH = 0
  for (const f of char.frames) {
    if (f.width > maxW) maxW = f.width
    if (f.height > maxH) maxH = f.height
  }
  const canvas = document.createElement('canvas')
  canvas.width = maxW * cols
  canvas.height = maxH * Math.ceil(char.frames.length / cols)
  const ctx = canvas.getContext('2d')!
  ctx.imageSmoothingEnabled = false
  for (let i = 0; i < char.frames.length; i++) {
    const f = char.frames[i]
    const r = Math.floor(i / cols)
    const c = i % cols
    const img = await loadImage(f.url)
    const dx = c * maxW + Math.floor((maxW - f.width) / 2)
    const dy = r * maxH + Math.floor((maxH - f.height) / 2)
    ctx.drawImage(img, 0, 0, f.width, f.height, dx, dy, f.width, f.height)
  }
  stitchedCache[char.id] = canvas.toDataURL('image/png')
}

// ============ 步骤2裁剪预览的全屏对比 ============
// 复用 compareStitchedUrl，打开时按 ci 拼接该角色处理后帧图
const step2PreviewOpen = ref(false)           // 步骤2全屏对比是否打开
const step2PreviewCi = ref(0)                  // 步骤2全屏对比的角色索引

// 打开步骤2全屏对比
async function openStep2Preview(ci: number) {
  step2PreviewCi.value = ci
  step2PreviewOpen.value = true
  await stitchCompareFrames(ci)
}

// 关闭步骤2全屏对比
function closeStep2Preview() {
  step2PreviewOpen.value = false
}

// 键盘事件：单帧预览时左右切换，ESC 关闭
function onPreviewKeydown(e: KeyboardEvent) {
  if (framePreviewOpen.value) {
    if (e.key === 'ArrowLeft') { e.preventDefault(); prevFramePreview() }
    else if (e.key === 'ArrowRight') { e.preventDefault(); nextFramePreview() }
    else if (e.key === 'Escape') { e.preventDefault(); closeFramePreview() }
  } else if (comparePreviewOpen.value) {
    if (e.key === 'Escape') { e.preventDefault(); closeComparePreview() }
  } else if (step2PreviewOpen.value) {
    if (e.key === 'Escape') { e.preventDefault(); closeStep2Preview() }
  } else if (recombinedOpen.value) {
    if (e.key === 'Escape') { e.preventDefault(); closeRecombined() }
  }
}

onMounted(() => {
  window.addEventListener('keydown', onPreviewKeydown)
})
onUnmounted(() => {
  window.removeEventListener('keydown', onPreviewKeydown)
})

// （已删除旧单帧裁剪函数 getFrameAdjust / getFrameAdjustBoxStyle）

// （已删除旧单帧裁剪函数 startFrameCropDrag / resetFrameAdjustCrop / resetAllFrameAdjust / applyFrameAdjust）

// ============ 步骤 2：预览对比 ============
// 进入预览步骤前，先把当前 frames 状态保存到 croppedFrames（用于对比"裁剪前 vs 裁剪后"）
// originalFrames 是切分时的原始帧，croppedFrames 是 trim/裁剪后的帧
function enterPreviewStep() {
  // 预览步骤直接读取 characters[i].originalFrames 和 characters[i].frames 做对比
  // 无需额外保存，进入步骤 2 即可
  step.value = 2
}

// ============ 步骤 3：导出 ============
// 合成角色精灵图（按 cols × rows 网格排列帧图）
async function composeSpriteSheet(char: CharacterSprite, useOriginal: boolean = false): Promise<string> {
  const frames = useOriginal ? char.originalFrames : char.frames
  const cols = Math.max(1, char.cols)
  // 计算单元格尺寸：取所有帧的最大宽高（保证不同尺寸帧也能对齐）
  let cellW = 0, cellH = 0
  for (const f of frames) {
    if (f.width > cellW) cellW = f.width
    if (f.height > cellH) cellH = f.height
  }
  const rows = Math.ceil(frames.length / cols)
  const c = document.createElement('canvas')
  c.width = cols * cellW
  c.height = rows * cellH
  const ctx = c.getContext('2d')!
  ctx.imageSmoothingEnabled = false
  for (let i = 0; i < frames.length; i++) {
    const img = await loadImage(frames[i].url)
    const dx = (i % cols) * cellW
    const dy = Math.floor(i / cols) * cellH
    ctx.drawImage(img, dx, dy)
  }
  return c.toDataURL('image/png')
}

// 下载单角色裁剪后精灵图
async function downloadCharacter(char: CharacterSprite) {
  loading(true, t('downloading'))
  try {
    const dataUrl = await composeSpriteSheet(char, false)
    const a = document.createElement('a')
    a.href = dataUrl
    a.download = char.name + '_cropped.png'
    a.click()
    setStatus(t('normalizerDownloaded'))
  } catch (e) {
    toast('下载失败: ' + (e as Error).message, 'error')
  } finally {
    loading(false)
  }
}

// 下载所有角色裁剪后精灵图（ZIP）
async function downloadAll() {
  if (!characters.value.length) return
  loading(true, t('downloading'))
  try {
    const JSZip = (await import('jszip')).default
    const zip = new JSZip()
    for (const char of characters.value) {
      const dataUrl = await composeSpriteSheet(char, false)
      const blob = await (await fetch(dataUrl)).blob()
      zip.file(char.name + '_cropped.png', blob)
    }
    const blob = await zip.generateAsync({ type: 'blob' })
    const { saveAs } = await import('file-saver')
    saveAs(blob, 'cropped_sprites.zip')
    setStatus(t('normalizerDownloaded'))
  } catch (e) {
    toast('打包下载失败: ' + (e as Error).message, 'error')
  } finally {
    loading(false)
  }
}

// ============ 步骤3导出：右方动画预览窗口 ============
// 播放当前选中角色裁剪后的帧序列（char.frames）
const animCharIndex = ref(0)                       // 当前预览的角色索引
const animCanvas = ref<HTMLCanvasElement | null>(null)
const animPlaying = ref(false)
const animFrame = ref(0)
let animTimer: ReturnType<typeof setTimeout> | null = null

function currentAnimFrames(): { url: string; width: number; height: number }[] {
  const char = characters.value[animCharIndex.value]
  return char ? char.frames : []
}

function drawAnimFrame() {
  const c = animCanvas.value
  if (!c) return
  const frames = currentAnimFrames()
  if (!frames.length) return
  const ctx = c.getContext('2d')
  if (!ctx) return
  const rect = c.getBoundingClientRect()
  const dpr = window.devicePixelRatio || 1
  const w = Math.max(1, Math.floor(rect.width * dpr))
  const h = Math.max(1, Math.floor(rect.height * dpr))
  if (c.width !== w || c.height !== h) { c.width = w; c.height = h }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.imageSmoothingEnabled = false
  ctx.clearRect(0, 0, rect.width, rect.height)
  const f = frames[animFrame.value % frames.length]
  const img = new Image()
  img.onload = () => {
    const fw = f.width || 1, fh = f.height || 1
    const scale = Math.min(rect.width / fw, rect.height / fh)
    const dw = fw * scale, dh = fh * scale
    ctx.drawImage(img, (rect.width - dw) / 2, (rect.height - dh) / 2, dw, dh)
  }
  img.src = f.url
}

function playAnimLoop() {
  if (!animPlaying.value) return
  const frames = currentAnimFrames()
  if (!frames.length) { animPlaying.value = false; return }
  drawAnimFrame()
  animFrame.value = (animFrame.value + 1) % frames.length
  animTimer = setTimeout(playAnimLoop, 1000 / 10)  // 10fps 播放
}

function toggleAnim() {
  if (animPlaying.value) {
    animPlaying.value = false
    if (animTimer) { clearTimeout(animTimer); animTimer = null }
  } else {
    if (!currentAnimFrames().length) return
    animPlaying.value = true
    animFrame.value = 0
    playAnimLoop()
  }
}

function stopAnim() {
  animPlaying.value = false
  if (animTimer) { clearTimeout(animTimer); animTimer = null }
}

function onAnimCharChange() {
  animFrame.value = 0
  stopAnim()
  nextTick(() => drawAnimFrame())
}

// 进入导出步骤自动播放；切走时停止
watch(() => step.value, (s) => {
  if (s === 3) {
    nextTick(() => {
      if (currentAnimFrames().length) {
        animPlaying.value = true
        animFrame.value = 0
        playAnimLoop()
      } else {
        drawAnimFrame()
      }
    })
  } else {
    stopAnim()
  }
})

// ============ 重组：把处理后的帧图拼回一张新精灵图 ============
const recombinedOpen = ref(false)      // 重组预览是否打开
const recombinedUrl = ref('')          // 重组后的精灵图 dataURL
const recombinedName = ref('')         // 角色名（用于下载文件名）
const recombinedDims = ref('')         // 尺寸文本（用于预览展示）

// 重组当前角色的处理后帧图：按 cols 网格、统一单元格（取所有帧最大宽高）拼成一张新精灵图
async function recombineCharacter(ci: number) {
  const char = characters.value[ci]
  if (!char || !char.frames.length) {
    toast('该角色没有可重组的帧', 'info')
    return
  }
  loading(true, '重组中')
  try {
    const dataUrl = await composeSpriteSheet(char, false)
    // 计算新精灵图尺寸
    let cellW = 0, cellH = 0
    for (const f of char.frames) {
      if (f.width > cellW) cellW = f.width
      if (f.height > cellH) cellH = f.height
    }
    const cols = Math.max(1, char.cols)
    const rows = Math.ceil(char.frames.length / cols)
    recombinedUrl.value = dataUrl
    recombinedName.value = char.name
    recombinedDims.value = `${cols * cellW} × ${rows * cellH} · ${char.frames.length} 帧`
    recombinedOpen.value = true
  } catch (e) {
    toast('重组失败: ' + (e as Error).message, 'error')
  } finally {
    loading(false)
  }
}

// 下载重组后的精灵图
function downloadRecombined() {
  if (!recombinedUrl.value) return
  const a = document.createElement('a')
  a.href = recombinedUrl.value
  a.download = (recombinedName.value || 'sprite') + '_recombined.png'
  a.click()
}

// 关闭重组预览
function closeRecombined() {
  recombinedOpen.value = false
}

// ============ 切割精灵：对原图自动识别帧网格，切出每帧主体 ============
// 流程：
//   1) 加载原始精灵图（char.url），无视用户手动填的列数/行数
//   2) detectSpriteGrid 自动识别列×行（透明间隙 / 网格线打分）
//   3) 按识别出的网格逐帧切分
//   4) 每帧做 findMainBodyBox 主体识别（腐蚀+密度过滤去噪点）→ tight 裁剪
//   5) 结果存入 char.cutFrames，在角色卡片下方展示所有单帧
async function cutCharacterToFrames(ci: number) {
  const char = characters.value[ci]
  if (!char || !char.url) {
    toast('该角色没有可切割的精灵图', 'info')
    return
  }
  loading(true, '自动识别帧网格并切割中')
  try {
    // 第一步：加载原图
    const img = await loadImage(char.url)
    if (img.naturalWidth === 0 || img.naturalHeight === 0) {
      toast('图片加载失败', 'error')
      return
    }

    // 第二步：自动识别帧网格（不用用户手动输入的列数！）
    const canvas = document.createElement('canvas')
    canvas.width = img.naturalWidth
    canvas.height = img.naturalHeight
    const ctx = canvas.getContext('2d')!
    ctx.drawImage(img, 0, 0)
    const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height)

    const grid = detectSpriteGrid(imgData)
    const autoCols = grid.cols
    const autoRows = grid.rows

    // 第三步：按自动识别的网格切分原图为独立帧
    const cellW = Math.floor(img.naturalWidth / autoCols)
    const cellH = Math.floor(img.naturalHeight / autoRows)
    const rawFrames: { data: ImageData; x: number; y: number; w: number; h: number }[] = []

    for (let r = 0; r < autoRows; r++) {
      for (let c = 0; c < autoCols; c++) {
        const sx = Math.round(c * cellW)
        const sy = Math.round(r * cellH)
        const sw = Math.min(cellW, img.naturalWidth - sx)
        const sh = Math.min(cellH, img.naturalHeight - sy)
        if (sw <= 0 || sh <= 0) continue

        // 提取该帧的 ImageData
        const fCanvas = document.createElement('canvas')
        fCanvas.width = sw
        fCanvas.height = sh
        const fCtx = fCanvas.getContext('2d')!
        fCtx.drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh)
        const fData = fCtx.getImageData(0, 0, sw, sh)
        rawFrames.push({ data: fData, x: sx, y: sy, w: sw, h: sh })
      }
    }

    // 第四步：每帧做主体识别 + tight 裁剪
    const cutResult: { url: string; width: number; height: number }[] = []
    for (const rf of rawFrames) {
      const box = findMainBodyBox(rf.data)
      if (!box || box.w <= 0 || box.h <= 0) {
        // 全透明帧：输出 1x1 透明占位
        const p = document.createElement('canvas')
        p.width = 1; p.height = 1
        cutResult.push({ url: p.toDataURL('image/png'), width: 1, height: 1 })
        continue
      }

      // 从原始大图上裁剪出主体区域（避免二次压缩）
      const out = document.createElement('canvas')
      out.width = box.w
      out.height = box.h
      const oCtx = out.getContext('2d')!
      oCtx.drawImage(img, rf.x + box.x, rf.y + box.y, box.w, box.h, 0, 0, box.w, box.h)
      cutResult.push({ url: out.toDataURL('image/png'), width: box.w, height: box.h })
    }

    // 第五步：存结果并展开面板
    char.cutFrames = cutResult
    char.cutOpen = true
    toast(`自动识别 ${autoCols}×${autoRows}=${rawFrames.length} 帧，已切割出 ${cutResult.length} 帧主体`, 'success')
    setStatus(`切割 ${char.name}：${autoCols}列 × ${autoRows}行 = ${cutResult.length} 帧`)
  } catch (e) {
    toast('切割失败: ' + (e as Error).message, 'error')
  } finally {
    loading(false)
  }
}

function closeCutFrames(ci: number) {
  const char = characters.value[ci]
  if (char) char.cutOpen = false
}

// ESC 关闭预览/退回上一步
function onKeydown(e: KeyboardEvent) {
  if (e.key !== 'Escape') return
  if (step.value > 1) step.value = step.value - 1
}
onMounted(() => {
  window.addEventListener('keydown', onKeydown)
})
onUnmounted(() => {
  window.removeEventListener('keydown', onKeydown)
  stopAnim()
})
</script>

<template>
  <div class="flex flex-col flex-1 overflow-auto p-5">
    <!-- 步骤指示器 -->
    <div class="flex items-center gap-2 mb-4 text-sm">
      <span v-for="(label, i) in ['上传切分', '裁剪预览', '导出']" :key="i"
        role="button" tabindex="0"
        class="px-3 py-1 rounded-full cursor-pointer select-none transition-colors hover:opacity-80"
        :class="step >= i + 1 ? 'bg-af-accent text-black' : 'bg-af-surface text-af-muted'"
        @click="step = i + 1" @keydown.enter="step = i + 1">
        {{ i + 1 }}. {{ label }}
      </span>
    </div>

    <!-- 步骤 1：上传与切分 + 单帧裁剪 -->
    <section v-if="step === 1" class="space-y-4">
      <div class="bg-af-surface border border-af-rule rounded-lg p-4">
        <div class="panel-title">{{ t('normalizerUploadTitle') }}<HelpBtn :text="t('normalizerUploadHelp')" /></div>
        <UploadZone :multiple="true" accept="image/png,image/jpeg" :prompt="t('uploadImages')" :hint="t('uploadImagesHint')" @files="handleFiles" />
      </div>

      <!-- 独立功能区：批量去除空白 + 单帧裁剪开关 -->
      <div v-if="characters.length" class="bg-af-surface border border-af-rule rounded-lg p-4">
        <div class="flex items-center justify-between gap-3 flex-wrap mb-2">
          <div class="flex-1 min-w-[200px]">
            <div class="panel-title !mb-1">{{ t('trimFramesTitle') }}<HelpBtn :text="t('trimFramesHelp')" /></div>
            <div class="text-xs text-af-muted">{{ t('trimFramesDesc') }}</div>
          </div>
          <div class="flex items-center gap-3">
            <button class="btn-primary btn-sm" @click="trimAllCharacters">{{ t('trimFramesAll') }}</button>
          </div>
        </div>
        <!-- 背景模式选择 -->
        <div class="flex items-center gap-3 flex-wrap text-xs">
          <label class="flex items-center gap-1.5">
            <span class="text-af-muted">背景模式</span>
            <select v-model="bgMode" class="form-input py-1 text-xs">
              <option value="transparent">透明背景</option>
              <option value="auto">自动识别背景色</option>
              <option value="custom">手动选色</option>
            </select>
          </label>
          <label v-if="bgMode === 'custom'" class="flex items-center gap-1.5">
            <span class="text-af-muted">背景色</span>
            <input
              type="color"
              :value="`#${customBgColor[0].toString(16).padStart(2, '0')}${customBgColor[1].toString(16).padStart(2, '0')}${customBgColor[2].toString(16).padStart(2, '0')}`"
              @input="onCustomColorPick($event)"
              class="w-7 h-7 rounded cursor-pointer border border-af-rule"
            />
          </label>
          <label v-if="bgMode !== 'transparent'" class="flex items-center gap-1.5">
            <span class="text-af-muted">容差</span>
            <input v-model.number="bgTolerance" type="range" min="0" max="100" class="w-20" />
            <span class="text-af-muted w-6">{{ bgTolerance }}</span>
          </label>
          <span v-if="bgMode === 'transparent'" class="text-af-muted text-[11px]">提示：纯色背景（白/黑等）请切换为"自动识别"或"手动选色"</span>
        </div>
      </div>

      <!-- 已上传角色列表 -->
      <div v-for="(char, ci) in characters" :key="char.id" class="bg-af-surface border border-af-rule rounded-lg p-3">
        <div class="flex items-center gap-3 mb-2">
          <img :src="char.url" class="w-16 h-16 object-contain bg-af-bg rounded border border-af-rule" />
          <div class="flex-1">
            <div class="text-sm font-medium text-af-ink">{{ char.name }}</div>
            <div class="text-xs text-af-muted">{{ char.width }}×{{ char.height }} · {{ char.frames.length }} {{ t('normalizerFrames') }}</div>
          </div>
          <div class="flex items-center gap-2">
            <label class="text-xs text-af-muted">{{ t('normalizerCols') }}</label>
            <input v-model.number="char.cols" type="number" min="1" class="form-input w-20" @blur="onGridChange(char)" />
            <label class="text-xs text-af-muted">{{ t('normalizerRows') || '行数' }}</label>
            <input v-model.number="char.rows" type="number" min="0" class="form-input w-20" @blur="onGridChange(char)" />
            <span class="text-[10px] text-af-muted">(0=自动)</span>
          </div>
          <button class="btn-secondary btn-sm" @click="trimCharacterFrames(char)">{{ t('trimFrames') }}</button>
          <!-- 裁剪模式开关：开启后每个帧图叠加裁剪框 -->
          <label class="flex items-center gap-1.5 cursor-pointer select-none text-xs text-af-muted" title="开启后每个帧图叠加绿色虚线裁剪框（拖拽8方向手柄单边裁剪、拖拽框体移动裁剪区）">
            <span>裁剪模式</span>
            <button
              type="button"
              class="relative inline-flex h-5 w-9 items-center rounded-full transition-colors"
              :class="getFrameCropEnabled(ci) ? 'bg-af-accent' : 'bg-af-rule'"
              @click="toggleFrameCrop(ci)"
            >
              <span
                class="inline-block h-4 w-4 transform rounded-full bg-white transition-transform"
                :class="getFrameCropEnabled(ci) ? 'translate-x-4' : 'translate-x-0.5'"
              ></span>
            </button>
          </label>
          <button class="btn-secondary btn-sm" @click="removeCharacter(char.id)">{{ t('remove') }}</button>
          <button class="btn-secondary btn-sm" @click="cutCharacterToFrames(ci)" title="对原图自动识别帧网格（无视手动列数），切出每帧主体，在下方展示所有单帧">✂️ 切割精灵</button>
          <button class="btn-secondary btn-sm" @click="recombineCharacter(ci)" title="把处理后的帧图按网格拼回一张新精灵图">🔗 重组精灵图</button>
          <button class="btn-primary btn-sm ml-auto" @click="openComparePreview(ci)" title="全屏预览原图与裁剪后对比">🔍 预览对比</button>
        </div>

        <!-- 帧边距控制：上/下/左/右（px），默认 0；基于 originalFrames 重建每帧画布 -->
        <div class="flex items-center gap-2 flex-wrap mb-2">
          <span class="text-xs text-af-muted font-medium">帧边距(px)</span>
          <label class="flex items-center gap-1 text-[11px] text-af-muted">上<input v-model.number="char.padTop" type="number" min="0" class="form-input w-14 px-1 py-0.5" @blur="applyFramePadding(char)" /></label>
          <label class="flex items-center gap-1 text-[11px] text-af-muted">下<input v-model.number="char.padBottom" type="number" min="0" class="form-input w-14 px-1 py-0.5" @blur="applyFramePadding(char)" /></label>
          <label class="flex items-center gap-1 text-[11px] text-af-muted">左<input v-model.number="char.padLeft" type="number" min="0" class="form-input w-14 px-1 py-0.5" @blur="applyFramePadding(char)" /></label>
          <label class="flex items-center gap-1 text-[11px] text-af-muted">右<input v-model.number="char.padRight" type="number" min="0" class="form-input w-14 px-1 py-0.5" @blur="applyFramePadding(char)" /></label>
          <button class="btn-secondary btn-xs" @click="applyFramePadding(char)">应用</button>
        </div>

        <!-- 帧网格（裁剪模式开启时叠加裁剪框） -->
        <div class="grid gap-0" :style="{ gridTemplateColumns: 'repeat(' + char.cols + ', minmax(0, 1fr))' }">
          <div
            v-for="(f, i) in char.frames"
            :key="i"
            :ref="(el: any) => { if (el) frameCropRefs[ci + '-' + i] = el as HTMLElement }"
            class="bg-af-bg group flex flex-col border border-af-rule rounded"
          >
            <!-- 帧图容器：按图片实际比例显示（不用 aspect-square + object-contain，否则裁剪坐标会错位） -->
            <div
              class="relative bg-af-bg"
              :class="[
                getFrameCropEnabled(ci) ? '' : 'cursor-zoom-in overflow-hidden'
              ]"
              @click="getFrameCropEnabled(ci) ? null : openFramePreview(ci, i)"
            >
              <img
                :src="f.url"
                class="block w-full h-auto"
                :style="{ imageRendering: 'pixelated' }"
              />
              <div class="absolute top-0.5 left-0.5 text-[9px] bg-af-bg/80 text-af-muted px-1 rounded pointer-events-none">#{{ i + 1 }}</div>
              <div class="absolute bottom-0.5 left-0.5 text-[9px] bg-af-bg/80 text-af-muted px-1 rounded pointer-events-none">{{ f.width }}×{{ f.height }}</div>
              <!-- 放大预览提示（裁剪模式关闭时显示） -->
              <div v-if="!getFrameCropEnabled(ci)" class="absolute top-0.5 right-0.5 text-[9px] bg-af-bg/80 text-af-muted px-1 rounded pointer-events-none opacity-0 group-hover:opacity-100 transition-opacity">🔍</div>
              <!-- 单独调整模式标识 -->
              <div v-if="isSingleAdjust(ci, i)" class="absolute top-0.5 right-0.5 text-[9px] bg-af-accent text-white px-1 rounded pointer-events-none">单独</div>
              <!-- 单帧裁剪框（裁剪模式开启时显示） -->
              <template v-if="getFrameCropEnabled(ci)">
                <!-- 暗化层（4 块） -->
                <div class="absolute bg-black/40 pointer-events-none" :style="{ top: '0', left: '0', right: '0', height: getFrameCropBoxStyle(ci, i, f).top }"></div>
                <div class="absolute bg-black/40 pointer-events-none" :style="{ top: `calc(${getFrameCropBoxStyle(ci, i, f).top} + ${getFrameCropBoxStyle(ci, i, f).height})`, left: '0', right: '0', bottom: '0' }"></div>
                <div class="absolute bg-black/40 pointer-events-none" :style="{ top: getFrameCropBoxStyle(ci, i, f).top, left: '0', width: getFrameCropBoxStyle(ci, i, f).left, height: getFrameCropBoxStyle(ci, i, f).height }"></div>
                <div class="absolute bg-black/40 pointer-events-none" :style="{ top: getFrameCropBoxStyle(ci, i, f).top, left: `calc(${getFrameCropBoxStyle(ci, i, f).left} + ${getFrameCropBoxStyle(ci, i, f).width})`, right: '0', height: getFrameCropBoxStyle(ci, i, f).height }"></div>
                <!-- 裁剪框 -->
                <div
                  class="absolute border-2 border-dashed border-af-accent cursor-move"
                  :style="getFrameCropBoxStyle(ci, i, f)"
                  @mousedown="startFrameCropDrag($event, 'move', ci, i, f)"
                  @dblclick.stop="resetFrameCropBox(ci, i, f)"
                  title="拖拽框体移动 · 拖拽手柄单边裁剪 · 双击重置"
                >
                  <div class="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 text-[10px] font-mono text-white bg-af-accent/80 px-1.5 py-0.5 rounded pointer-events-none whitespace-nowrap">
                    {{ getFrameCropBox(ci, i, f).cropBox.w }}×{{ getFrameCropBox(ci, i, f).cropBox.h }}
                  </div>
                  <!-- 8 方向手柄 -->
                  <div class="absolute -top-1.5 -left-1.5 w-3 h-3 bg-af-accent border border-white rounded-sm cursor-nwse-resize shadow" @mousedown.stop="startFrameCropDrag($event, 'nw', ci, i, f)"></div>
                  <div class="absolute -top-1.5 left-1/2 -translate-x-1/2 w-3 h-3 bg-af-accent border border-white rounded-sm cursor-ns-resize shadow" @mousedown.stop="startFrameCropDrag($event, 'n', ci, i, f)"></div>
                  <div class="absolute -top-1.5 -right-1.5 w-3 h-3 bg-af-accent border border-white rounded-sm cursor-nesw-resize shadow" @mousedown.stop="startFrameCropDrag($event, 'ne', ci, i, f)"></div>
                  <div class="absolute top-1/2 -right-1.5 -translate-y-1/2 w-3 h-3 bg-af-accent border border-white rounded-sm cursor-ew-resize shadow" @mousedown.stop="startFrameCropDrag($event, 'e', ci, i, f)"></div>
                  <div class="absolute -bottom-1.5 -right-1.5 w-3 h-3 bg-af-accent border border-white rounded-sm cursor-nwse-resize shadow" @mousedown.stop="startFrameCropDrag($event, 'se', ci, i, f)"></div>
                  <div class="absolute -bottom-1.5 left-1/2 -translate-x-1/2 w-3 h-3 bg-af-accent border border-white rounded-sm cursor-ns-resize shadow" @mousedown.stop="startFrameCropDrag($event, 's', ci, i, f)"></div>
                  <div class="absolute -bottom-1.5 -left-1.5 w-3 h-3 bg-af-accent border border-white rounded-sm cursor-nesw-resize shadow" @mousedown.stop="startFrameCropDrag($event, 'sw', ci, i, f)"></div>
                  <div class="absolute top-1/2 -left-1.5 -translate-y-1/2 w-3 h-3 bg-af-accent border border-white rounded-sm cursor-ew-resize shadow" @mousedown.stop="startFrameCropDrag($event, 'w', ci, i, f)"></div>
                </div>
              </template>
            </div>
            <!-- 单独调整按钮（裁剪模式开启时显示） -->
            <button
              v-if="getFrameCropEnabled(ci)"
              class="mt-1 text-[10px] py-0.5 rounded transition-colors"
              :class="isSingleAdjust(ci, i) ? 'bg-af-accent text-white' : 'bg-af-surface text-af-muted hover:text-af-accent'"
              @click="toggleSingleAdjust(ci, i)"
              :title="isSingleAdjust(ci, i) ? '关闭单独调整（恢复同步）' : '开启单独调整（仅裁剪此帧）'"
            >
              {{ isSingleAdjust(ci, i) ? '取消单独' : '单独调整' }}
            </button>
          </div>
        </div>

        <!-- 单帧裁剪操作栏（裁剪模式开启时显示） -->
        <div v-if="getFrameCropEnabled(ci) && char.frames.length" class="flex items-center justify-between gap-2 mt-2 flex-wrap">
          <span class="text-xs text-af-muted">默认拖一帧全体同步 · 点帧下"单独调整"仅裁剪该帧 · 双击重置</span>
          <div class="flex items-center gap-2">
            <button class="btn-secondary btn-sm text-xs" @click="resetAllFrameCrop(ci, char)">重置全部裁剪框</button>
            <button class="btn-primary btn-sm text-xs" @click="applyFrameCrop(ci, char)">应用裁剪</button>
          </div>
        </div>

        <!-- 切割精灵结果：展示所有自动识别并裁剪出的单帧（位于单个角色卡片内） -->
        <div v-if="char.cutOpen && char.cutFrames.length" class="mt-3 border border-af-accent/40 rounded-lg p-3 bg-af-bg/50">
          <div class="flex items-center justify-between mb-2">
            <div class="text-sm font-medium text-af-accent">✂️ 切割结果（自动识别帧网格 · 主体裁剪）</div>
            <div class="flex items-center gap-2">
              <span class="text-xs text-af-muted">{{ char.cutFrames.length }} 帧</span>
              <button class="btn-secondary btn-xs" @click="closeCutFrames(ci)">收起</button>
            </div>
          </div>
          <div class="grid gap-1.5" :style="{ gridTemplateColumns: 'repeat(auto-fill, minmax(80px, 1fr))' }">
            <div
              v-for="(cf, fi) in char.cutFrames"
              :key="fi"
              class="bg-af-surface border border-af-rule rounded overflow-hidden flex flex-col"
            >
              <div class="relative flex-1 flex items-center justify-center bg-[#1a1a2e] min-h-[60px]">
                <img :src="cf.url" class="max-w-full max-h-full block" :style="{ imageRendering: 'pixelated' }" />
              </div>
              <div class="text-[9px] text-af-muted text-center py-0.5 border-t border-af-rule">
                #{{ fi + 1 }} · {{ cf.width }}×{{ cf.height }}
              </div>
            </div>
          </div>
        </div>

      </div>

      <!-- 下一步按钮 -->
      <div v-if="characters.length" class="flex justify-end">
        <button class="btn-primary" @click="enterPreviewStep">下一步：预览对比</button>
      </div>
    </section>

    <!-- 步骤 2：裁剪后预览对比 -->
    <section v-if="step === 2" class="space-y-4">
      <div class="bg-af-surface border border-af-rule rounded-lg p-4">
        <div class="flex items-center justify-between mb-3">
          <div class="panel-title">裁剪前后对比<HelpBtn text="<p>左侧为切分时的<b>原始帧</b>，右侧为 trim/裁剪后的<b>结果帧</b>。</p><p>若两侧相同说明未执行 trim 或单帧裁剪。</p>" /></div>
          <button class="btn-secondary btn-sm" @click="step = 1">返回裁剪</button>
        </div>

        <!-- 每个角色的对比卡片 -->
        <div v-for="(char, ci2) in characters" :key="char.id" class="mb-4 p-3 bg-af-bg rounded border border-af-rule">
          <div class="flex items-center gap-3 mb-2">
            <img :src="char.url" class="w-12 h-12 object-contain bg-af-surface rounded border border-af-rule" />
            <div class="flex-1">
              <div class="text-sm font-medium text-af-ink">{{ char.name }}</div>
              <div class="text-xs text-af-muted">{{ char.cols }}列 × {{ char.rows }}行 · 共 {{ char.frames.length }}帧</div>
            </div>
            <button class="btn-primary btn-sm" @click="openStep2Preview(ci2)" title="全屏左右对比原图与处理后拼接图">🔍 全屏对比</button>
          </div>
          <!-- 左右对比：左=原始帧，右=裁剪后帧 -->
          <div class="grid grid-cols-2 gap-3">
            <!-- 左：原始帧 -->
            <div>
              <div class="text-xs text-af-muted mb-1.5 text-center">裁剪前（原始切分）</div>
              <div class="grid gap-1" :style="{ gridTemplateColumns: 'repeat(' + char.cols + ', minmax(0, 1fr))' }">
                <div v-for="(f, i) in char.originalFrames" :key="'o'+i" class="relative aspect-square bg-af-surface rounded border border-af-rule overflow-hidden">
                  <img :src="f.url" class="w-full h-full object-contain" style="image-rendering: pixelated;" />
                  <div class="absolute top-0.5 left-0.5 text-[9px] bg-af-bg/80 text-af-muted px-1 rounded pointer-events-none">#{{ i + 1 }}</div>
                  <div class="absolute bottom-0.5 left-0.5 text-[9px] bg-af-bg/80 text-af-muted px-1 rounded pointer-events-none">{{ f.width }}×{{ f.height }}</div>
                </div>
              </div>
            </div>
            <!-- 右：裁剪后帧 -->
            <div>
              <div class="text-xs text-af-accent mb-1.5 text-center">裁剪后（trim+单帧裁剪）</div>
              <div class="grid gap-1" :style="{ gridTemplateColumns: 'repeat(' + char.cols + ', minmax(0, 1fr))' }">
                <div v-for="(f, i) in char.frames" :key="'c'+i" class="relative aspect-square bg-af-surface rounded border border-af-accent/40 overflow-hidden">
                  <img :src="f.url" class="w-full h-full object-contain" style="image-rendering: pixelated;" />
                  <div class="absolute top-0.5 left-0.5 text-[9px] bg-af-bg/80 text-af-accent px-1 rounded pointer-events-none">#{{ i + 1 }}</div>
                  <div class="absolute bottom-0.5 left-0.5 text-[9px] bg-af-bg/80 text-af-accent px-1 rounded pointer-events-none">{{ f.width }}×{{ f.height }}</div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      <div class="flex justify-end">
        <button class="btn-primary" @click="step = 3">下一步：导出</button>
      </div>
    </section>

    <!-- 步骤 3：导出 -->
    <section v-if="step === 3" class="bg-af-surface border border-af-rule rounded-lg p-4 space-y-4">
      <div class="flex items-center justify-between mb-2">
        <div class="panel-title">{{ t('exportOptions') }}</div>
        <button class="btn-secondary btn-sm" @click="step = 2">返回预览</button>
      </div>

      <div class="flex gap-4 items-start">
        <!-- 左：导出选项与对比 -->
        <div class="flex-1 min-w-[300px] space-y-4">
          <!-- 原图 vs 处理后拼接 对比展示 -->
          <div v-if="characters.length" class="space-y-3">
            <div v-for="(char, ci3) in characters" :key="char.id" class="p-3 bg-af-bg rounded border border-af-rule">
              <div class="flex items-center gap-3 mb-2">
                <div class="flex-1">
                  <div class="text-sm font-medium text-af-ink">{{ char.name }}</div>
                  <div class="text-xs text-af-muted">{{ char.cols }}列 × {{ char.rows }}行 · 共 {{ char.frames.length }}帧</div>
                </div>
                <button class="btn-primary btn-sm" @click="openStep2Preview(ci3)" title="全屏左右对比">🔍 全屏对比</button>
              </div>
              <!-- 左右对比 -->
              <div class="grid grid-cols-2 gap-3">
                <div>
                  <div class="text-xs text-af-muted mb-1.5 text-center">原始精灵图</div>
                  <div class="flex justify-center bg-af-surface rounded border border-af-rule p-2">
                    <img :src="char.url" class="max-w-full max-h-48 object-contain" style="image-rendering: pixelated;" />
                  </div>
                </div>
                <div>
                  <div class="text-xs text-af-accent mb-1.5 text-center">处理后拼接</div>
                  <div class="flex justify-center bg-af-surface rounded border border-af-accent/40 p-2">
                    <img :src="getStitchedUrl(char)" class="max-w-full max-h-48 object-contain" style="image-rendering: pixelated;" />
                  </div>
                </div>
              </div>
            </div>
          </div>

          <div class="text-xs text-af-muted">导出裁剪后的精灵图（按原列数重新合成为单张 PNG）</div>
          <div class="flex gap-2 flex-wrap">
            <button v-for="char in characters" :key="char.id" class="btn-secondary btn-sm" @click="downloadCharacter(char)">
              {{ char.name }} PNG
            </button>
            <button class="btn-primary" @click="downloadAll">{{ t('normalizerDownloadAll') }}</button>
          </div>
        </div>

        <!-- 右：动画预览窗口 -->
        <div class="w-96 shrink-0 self-start bg-af-bg border border-af-rule rounded-lg p-3 space-y-3">
          <div class="flex items-center justify-between">
            <span class="text-sm font-medium text-af-ink">{{ t('animPreview') }}</span>
            <button class="btn-secondary btn-sm" @click="toggleAnim">{{ animPlaying ? '⏸ ' + t('pause') : '▶ ' + t('play') }}</button>
          </div>
          <div v-if="characters.length > 1" class="flex items-center gap-2">
            <span class="text-xs text-af-muted shrink-0">角色</span>
            <select v-model.number="animCharIndex" @change="onAnimCharChange" class="flex-1 bg-af-surface border border-af-rule rounded px-2 py-1 text-sm text-af-ink">
              <option v-for="(char, i) in characters" :key="char.id" :value="i">{{ char.name }}</option>
            </select>
          </div>
          <div class="bg-af-surface rounded border border-af-rule p-2 flex items-center justify-center" style="aspect-ratio: 1 / 1;">
            <canvas ref="animCanvas" class="block w-full h-full" style="image-rendering: pixelated;"></canvas>
          </div>
          <div v-if="!currentAnimFrames().length" class="text-xs text-af-muted text-center">暂无帧可预览</div>
        </div>
      </div>
    </section>
  </div>

  <!-- 单帧全屏预览模态框 -->
  <div
    v-if="framePreviewOpen"
    class="fixed inset-0 z-50 bg-black/90 flex flex-col items-center justify-center"
    @click.self="closeFramePreview"
  >
    <!-- 顶部信息栏 -->
    <div class="absolute top-0 left-0 right-0 flex items-center justify-between px-4 py-3 bg-black/60">
      <div class="text-white text-sm">
        {{ characters[framePreviewCi]?.name }} · 第 {{ framePreviewFi + 1 }}/{{ characters[framePreviewCi]?.frames.length }} 帧
      </div>
      <button class="text-white hover:text-af-accent text-xl" @click="closeFramePreview">✕</button>
    </div>

    <!-- 上一帧按钮 -->
    <button
      class="absolute left-4 top-1/2 -translate-y-1/2 text-white text-4xl hover:text-af-accent w-12 h-12 flex items-center justify-center rounded-full bg-white/10 hover:bg-white/20"
      @click="prevFramePreview"
      title="上一帧（←）"
    >‹</button>

    <!-- 帧图 -->
    <img
      v-if="characters[framePreviewCi]?.frames[framePreviewFi]"
      :src="characters[framePreviewCi].frames[framePreviewFi].url"
      class="max-w-[80vw] max-h-[80vh] object-contain"
      style="image-rendering: pixelated;"
    />

    <!-- 下一帧按钮 -->
    <button
      class="absolute right-4 top-1/2 -translate-y-1/2 text-white text-4xl hover:text-af-accent w-12 h-12 flex items-center justify-center rounded-full bg-white/10 hover:bg-white/20"
      @click="nextFramePreview"
      title="下一帧（→）"
    >›</button>

    <!-- 底部尺寸信息 -->
    <div class="absolute bottom-0 left-0 right-0 text-center py-2 bg-black/60 text-white/80 text-xs">
      {{ characters[framePreviewCi]?.frames[framePreviewFi]?.width }}×{{ characters[framePreviewCi]?.frames[framePreviewFi]?.height }} · ← → 切换 · ESC 关闭
    </div>
  </div>

  <!-- 原图 vs 裁剪后对比预览模态框（左右布局） -->
  <div
    v-if="comparePreviewOpen"
    class="fixed inset-0 z-50 bg-black/90 flex flex-col"
    @click.self="closeComparePreview"
  >
    <!-- 顶部信息栏 -->
    <div class="flex items-center justify-between px-4 py-3 bg-black/60">
      <div class="text-white text-sm">
        {{ characters[comparePreviewCi]?.name }} · 原图 vs 裁剪后对比
      </div>
      <button class="text-white hover:text-af-accent text-xl" @click="closeComparePreview">✕</button>
    </div>

    <!-- 左右对比内容 -->
    <div class="flex-1 flex items-stretch justify-center gap-4 p-4 overflow-auto">
      <!-- 左：原始精灵图 -->
      <div class="flex-1 flex flex-col items-center justify-center min-w-0">
        <div class="text-white/70 text-xs mb-2">原始精灵图（{{ characters[comparePreviewCi]?.width }}×{{ characters[comparePreviewCi]?.height }}）</div>
        <img
          :src="characters[comparePreviewCi]?.url"
          class="max-w-full max-h-[80vh] object-contain bg-white/5 rounded border border-white/10"
          style="image-rendering: pixelated;"
        />
      </div>

      <!-- 右：处理后帧图拼接 -->
      <div class="flex-1 flex flex-col items-center justify-center min-w-0">
        <div class="text-af-accent text-xs mb-2">处理后帧图拼接（{{ characters[comparePreviewCi]?.frames.length }} 帧）</div>
        <img
          v-if="compareStitchedUrl"
          :src="compareStitchedUrl"
          class="max-w-full max-h-[80vh] object-contain bg-white/5 rounded border border-af-accent/30"
          style="image-rendering: pixelated;"
        />
        <div v-else class="text-white/50 text-xs">拼接中...</div>
      </div>
    </div>
  </div>

  <!-- 步骤2裁剪预览的全屏左右对比模态框 -->
  <div
    v-if="step2PreviewOpen"
    class="fixed inset-0 z-50 bg-black/90 flex flex-col"
    @click.self="closeStep2Preview"
  >
    <!-- 顶部信息栏 -->
    <div class="flex items-center justify-between px-4 py-3 bg-black/60">
      <div class="text-white text-sm">
        {{ characters[step2PreviewCi]?.name }} · 原图 vs 处理后拼接对比
      </div>
      <button class="text-white hover:text-af-accent text-xl" @click="closeStep2Preview">✕</button>
    </div>

    <!-- 左右对比内容 -->
    <div class="flex-1 flex items-stretch justify-center gap-4 p-4 overflow-auto">
      <!-- 左：原始精灵图 -->
      <div class="flex-1 flex flex-col items-center justify-center min-w-0">
        <div class="text-white/70 text-xs mb-2">原始精灵图（{{ characters[step2PreviewCi]?.width }}×{{ characters[step2PreviewCi]?.height }}）</div>
        <img
          :src="characters[step2PreviewCi]?.url"
          class="max-w-full max-h-[80vh] object-contain bg-white/5 rounded border border-white/10"
          style="image-rendering: pixelated;"
        />
      </div>

      <!-- 右：处理后帧图拼接 -->
      <div class="flex-1 flex flex-col items-center justify-center min-w-0">
        <div class="text-af-accent text-xs mb-2">处理后帧图拼接（{{ characters[step2PreviewCi]?.frames.length }} 帧）</div>
        <img
          v-if="compareStitchedUrl"
          :src="compareStitchedUrl"
          class="max-w-full max-h-[80vh] object-contain bg-white/5 rounded border border-af-accent/30"
          style="image-rendering: pixelated;"
        />
        <div v-else class="text-white/50 text-xs">拼接中...</div>
      </div>
    </div>
  </div>

  <!-- 重组精灵图预览模态框 -->
  <div
    v-if="recombinedOpen"
    class="fixed inset-0 z-50 bg-black/90 flex flex-col"
    @click.self="closeRecombined"
  >
    <!-- 顶部信息栏 -->
    <div class="flex items-center justify-between px-4 py-3 bg-black/60">
      <div class="text-white text-sm">
        {{ recombinedName }} · 重组精灵图
      </div>
      <button class="text-white hover:text-af-accent text-xl" @click="closeRecombined">✕</button>
    </div>

    <!-- 重组结果 + 下载 -->
    <div class="flex-1 flex flex-col items-center justify-center gap-4 p-4 overflow-auto">
      <div class="text-af-accent text-xs">{{ recombinedDims }} · 处理后帧图拼回网格</div>
      <img
        v-if="recombinedUrl"
        :src="recombinedUrl"
        class="max-w-full max-h-[75vh] object-contain bg-white/5 rounded border border-af-accent/30"
        style="image-rendering: pixelated;"
      />
      <div class="flex items-center gap-3">
        <button class="btn-primary btn-sm" @click="downloadRecombined">⬇ 下载新精灵图</button>
        <button class="btn-secondary btn-sm" @click="closeRecombined">关闭</button>
      </div>
    </div>
  </div>
</template>
