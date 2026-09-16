<script setup lang="ts">// VideoToFramesPage：从 WorkspaceView.vue 抽取的独立页面组件
import { ref, reactive, computed, nextTick, watch, inject, onMounted, onUnmounted } from 'vue'
import { loadImage, generateExportPreview, downloadExport } from '../../utils/export'
import { dataUrlToFile, useLibrarySaver } from '../../composables/useLibrary'
import { computeCropDisplayMetrics, fitCropToOutput, clampCrop, estimateFrameCount } from '../../utils/videoCrop'
// 精灵图透明边缘检测与裁剪（去除空白功能）
import { trimSpriteSheetByCells } from '../../utils/spriteBounds'

import UploadZone from '../components/UploadZone.vue'

import HelpBtn from '../components/HelpBtn.vue'

import FrameEditor from '../components/FrameEditor.vue'
import SpriteEditorModal from '../components/SpriteEditorModal.vue'
import ZoomableImage from '../components/ZoomableImage.vue'

const t = inject<(key: string) => string>('t', (key) => key)
const videoStepLabels = computed(() => [t('videoStep1'), t('videoStep2'), t('videoStep3')])
const emit = defineEmits<{
  (e: 'status', msg: string): void
  (e: 'toast', text: string, type?: 'info' | 'success' | 'warning' | 'error'): void
  (e: 'loading', open: boolean, text?: string): void
  (e: 'pick-asset', type: string, callback: (asset: any) => void, keepOpen?: boolean): void
}>()

// 简化版状态/提示/确认：从父组件注入或使用 emit
function setStatus(msg: string) { emit('status', msg) }
function toast(text: string, type: any = 'success') { emit('toast', text, type) }
function loading(open: boolean, text: string = '') { emit('loading', open, text) }
function openAssetPicker(type: string, callback: (asset: any) => void, keepOpen = false) {
  emit('pick-asset', type, callback, keepOpen)
}

// 资源库保存函数
const { saveFileToLibrary } = useLibrarySaver()

const video = reactive({

  step: 1, file: null as File | null, url: '', duration: 0, width: 0, height: 0, nativeFps: 30, fps: 15, outW: 512, outH: 512,

  error: '', // 视频加载错误提示，如编码格式不受浏览器支持

  frames: [] as { url: string; selected: boolean; similarGroup: number; originalUrl?: string; isCopy?: boolean; mode?: 'crop' | 'resize'; resizeW?: number; resizeH?: number }[],

  previewFps: 12, playing: false, progress: 0, showCrop: true,

  crop: { x: 0, y: 0, w: 100, h: 100 },

  rangeStart: 0, rangeEnd: 0, lockAspect: true,

  export: { format: 'sprite', cols: 4, rows: 0, preset: 'custom', w: 512, h: 512, lockAspect: true, compression: 'none', delay: 100, name: 'artforge_export', preview: '', sizeEstimate: '' }

})

const sourceVideo = ref<HTMLVideoElement | null>(null)

const videoFileInput = ref<HTMLInputElement | null>(null) // 隐藏的视频文件输入框引用

const videoCropContainer = ref<HTMLDivElement | null>(null)

const videoPreviewCanvas = ref<HTMLCanvasElement | null>(null) // 裁剪后视频实时预览画布引用（同时作为右侧视频预览面板的画布）

const videoCropPreviewPlaying = ref(false) // 裁剪视频实时预览是否正在播放

let videoPreviewRaf: number | null = null // 视频预览动画帧请求 ID

const videoAnimCanvas = ref<HTMLCanvasElement | null>(null)

const exportPreviewVideo = ref<HTMLVideoElement | null>(null) // 导出结果视频预览元素引用

const frameEditorRef = ref<InstanceType<typeof FrameEditor> | null>(null) // 帧编辑器组件引用

let cropResizing = false

let videoAnimRaf: number | null = null

// 当前预览帧索引（响应式，供模板显示帧数与单步导航）
const videoAnimFrame = ref(0)

// 预览所使用的帧列表（选中帧优先，无选中则用全部帧）
const previewFrames = computed(() => {
  const selected = video.frames.filter(f => f.selected)
  return selected.length ? selected : video.frames
})



// 裁剪框在页面上显示时的缩放与偏移（因为视频可能被缩放显示）

const cropMetrics = reactive({ scale: 1, offsetX: 0, offsetY: 0 })



const videoCropStyle = computed(() => ({

  left: cropMetrics.offsetX + video.crop.x * cropMetrics.scale + 'px',

  top: cropMetrics.offsetY + video.crop.y * cropMetrics.scale + 'px',

  width: video.crop.w * cropMetrics.scale + 'px',

  height: video.crop.h * cropMetrics.scale + 'px'

}))



const similarColors = ['#ff4d4d','#ffd000','#28c76f','#1f8bff','#ff7a00','#a04bff','#ff3d9a','#00c2a8','#ffe14d','#7c5cff']



// 相似帧配色样式（加强版）：实色边框 + 外发光 + 顶部色条，区分更明显

function similarFrameStyle(group: number): Record<string, string> {

  if (group === -1 || group === undefined) return {}

  const color = similarColors[group % similarColors.length]

  return {

    borderColor: color,

    borderWidth: '2px',

    borderStyle: 'solid',

    boxShadow: '0 0 0 2px ' + color,

  }

}



// 根据视频元素的实际显示尺寸更新裁剪框的显示缩放与偏移

function updateCropMetrics() {

  const container = videoCropContainer.value

  const v = sourceVideo.value

  if (!container || !v) return

  const metrics = computeCropDisplayMetrics(

    container.getBoundingClientRect(),

    v.getBoundingClientRect(),

    video.width || v.videoWidth,

    video.height || v.videoHeight

  )

  cropMetrics.scale = metrics.scale

  cropMetrics.offsetX = metrics.offsetX

  cropMetrics.offsetY = metrics.offsetY

}



function onVideoMeta() {

  const v = sourceVideo.value; if (!v) return

  // 部分编码格式在 loadedmetadata 阶段拿不到宽高，需等待首帧解码完成（loadeddata），这里先不报错

  if (!v.videoWidth || !v.videoHeight || !isFinite(v.duration)) return

  setVideoMeta(v)

}



// 首帧解码完成后补全视频信息，解决部分格式 loadedmetadata 时宽高为 0 的问题

function onVideoData() {

  const v = sourceVideo.value; if (!v) return

  // 上传/换源后自动循环播放源视频；浏览器自动播放策略要求静音，模板已加 muted
  v.muted = true
  v.loop = true
  v.play().catch(() => { /* 自动播放被拒时保持首帧静置，不影响后续手动播放 */ })

  if (v.videoWidth && v.videoHeight && (!video.width || !video.height)) {

    setVideoMeta(v)

    return

  }

  // 若首帧已加载但宽高仍不可用，先尝试再等一帧（部分高规格编码解码有延迟）

  if (!v.videoWidth || !v.videoHeight) {

    if (!video.error) {

      requestAnimationFrame(() => {

        const v2 = sourceVideo.value

        if (v2 && v2.videoWidth && v2.videoHeight && (!video.width || !video.height)) {

          setVideoMeta(v2)

        } else if (v2 && (!v2.videoWidth || !v2.videoHeight)) {

          const mimeType = video.file?.type || 'video/mp4'

          video.error = `无法读取视频画面（${mimeType}）。当前浏览器不支持该视频编码，常见原因是 H.265/HEVC 缺少解码器。建议用转码工具转换为 H.264 编码的 MP4 后重试。`

          video.width = 0; video.height = 0

        }

      })

    }

    return

  }

  updateCropMetrics()

}



// 将视频元素的有效元数据写入状态

function setVideoMeta(v: HTMLVideoElement) {

  video.error = '' // 元数据正常，清空错误提示

  video.duration = v.duration; video.width = v.videoWidth; video.height = v.videoHeight

  let detectedFps = 30

  const videoTracks = (v as HTMLVideoElement & { videoTracks?: { frameRate?: number }[] }).videoTracks

  if (videoTracks) {

    for (let i = 0; i < videoTracks.length; i++) {

      if (videoTracks[i]?.frameRate) { detectedFps = videoTracks[i].frameRate || 30; break }

    }

  }

  video.nativeFps = detectedFps

  video.crop = { x: 0, y: 0, w: v.videoWidth, h: v.videoHeight }

  video.outW = v.videoWidth

  video.outH = v.videoHeight

  video.rangeEnd = v.duration

  video.showCrop = true

  // 打开视频后自动循环播放裁剪后的视频预览
  nextTick(() => { updateCropMetrics(); drawVideoCropFrame(); startCropVideoPreview() })

}



// 视频元素触发 error 事件时给出可读的错误提示

function onVideoError() {

  const v = sourceVideo.value; if (!v) return

  const code = v.error?.code

  const mimeType = video.file?.type || 'video/mp4'

  const baseHint = `（${mimeType}）。建议转换为 H.264 编码的 MP4 后重试。`

  const messages: Record<number, string> = {

    1: '视频加载被中止' + baseHint,

    2: '网络错误导致视频加载失败' + baseHint,

    3: '视频解码失败，当前浏览器不支持该编码格式' + baseHint,

    4: '视频格式不受支持' + baseHint,

  }

  video.error = messages[code || 0] || `视频加载失败，请检查视频格式或编码是否受浏览器支持${baseHint}`

}



function startCropResize(_e: MouseEvent, dir: string) {

  cropResizing = true

  const onMove = (ev: MouseEvent) => {

    if (!cropResizing) return

    const container = videoCropContainer.value; if (!container) return

    const rect = container.getBoundingClientRect()

    const mx = (ev.clientX - rect.left - cropMetrics.offsetX) / cropMetrics.scale

    const my = (ev.clientY - rect.top - cropMetrics.offsetY) / cropMetrics.scale

    const vw = video.width || 640, vh = video.height || 360

    if (dir.includes('e')) { video.crop.w = Math.max(10, Math.min(mx, vw) - video.crop.x) }

    if (dir.includes('w')) {

      const newX = Math.max(0, Math.min(mx, video.crop.x + video.crop.w - 10))

      video.crop.w = video.crop.x + video.crop.w - newX

      video.crop.x = newX

    }

    if (dir.includes('s')) { video.crop.h = Math.max(10, Math.min(my, vh) - video.crop.y) }

    if (dir.includes('n')) {

      const newY = Math.max(0, Math.min(my, video.crop.y + video.crop.h - 10))

      video.crop.h = video.crop.y + video.crop.h - newY

      video.crop.y = newY

    }

    video.crop = clampCrop(video.crop, vw, vh)

  }

  const onUp = () => { cropResizing = false; drawVideoCropFrame(); window.removeEventListener('mousemove', onMove); window.removeEventListener('mouseup', onUp) }

  window.addEventListener('mousemove', onMove); window.addEventListener('mouseup', onUp)

}



function updateCropFromInputs() {

  video.showCrop = true

  video.crop = clampCrop(video.crop, video.width, video.height)

  drawVideoCropFrame()

}



// 重新上传视频：点击时不立刻清空状态，仅弹出文件选择框

function reuploadVideo() {

  // 不立刻清空页面状态，仅弹出文件选择框；用户真正选择新文件后再在 loadVideo 中重置

  nextTick(() => videoFileInput.value?.click())

}



// 关闭视频：清除当前视频文件信息并释放资源

function closeVideo() {

  stopCropVideoPreview() // 停止视频预览

  if (video.url) URL.revokeObjectURL(video.url) // 释放对象 URL 占用的内存

  resetFrameEditor() // 关闭视频时清空帧编辑状态

  video.file = null; video.url = ''; video.frames = []; video.duration = 0

  video.width = 0; video.height = 0; video.rangeStart = 0; video.rangeEnd = 0

  video.step = 1; video.progress = 0; video.nativeFps = 30; video.error = ''

  video.crop = { x: 0, y: 0, w: 100, h: 100 }

  video.outW = 0; video.outH = 0; video.showCrop = false

}



// 开始视频预览（打开视频后自动调用，循环播放裁剪后的画面）

function startCropVideoPreview() {

  const v = sourceVideo.value // 获取源视频元素

  if (!v) return // 未加载视频则返回

  if (v.currentTime < video.rangeStart || v.currentTime > video.rangeEnd) {

    v.currentTime = video.rangeStart // 若当前时间不在范围内则跳回起始时间

  }

  v.play().catch(() => {}) // 尝试播放视频

  videoCropPreviewPlaying.value = true // 标记为播放状态

  renderCropVideoPreview() // 启动渲染循环

}



// 停止裁剪视频实时预览

function stopCropVideoPreview() {

  videoCropPreviewPlaying.value = false // 标记为暂停状态

  if (videoPreviewRaf) { cancelAnimationFrame(videoPreviewRaf); videoPreviewRaf = null } // 取消动画帧

  const v = sourceVideo.value // 获取源视频元素

  if (v && !v.paused) v.pause() // 若视频正在播放则暂停

}



// 绘制单帧裁剪视频实时预览（无论播放/暂停都可用）

function drawVideoCropFrame() {

  const v = sourceVideo.value // 获取源视频元素

  const c = videoPreviewCanvas.value // 获取预览画布

  if (!v || !c) return // 任一元素不存在则返回

  const ctx = c.getContext('2d') // 获取 2D 上下文

  if (!ctx) return // 获取失败则返回

  c.width = video.outW || video.crop.w || c.clientWidth || 320 // 设置画布宽度

  c.height = video.outH || video.crop.h || c.clientHeight || 180 // 设置画布高度

  ctx.fillStyle = '#14141c' // 设置背景色

  ctx.fillRect(0, 0, c.width, c.height) // 填充背景

  try {

    const fit = fitCropToOutput(video.crop.w, video.crop.h, c.width, c.height) // 计算适配输出尺寸

    ctx.drawImage(v, video.crop.x, video.crop.y, video.crop.w, video.crop.h, fit.x, fit.y, fit.w, fit.h) // 绘制裁剪后的视频帧

  } catch { /* 跨域或视频未就绪时忽略 */ }

}



// 当时间范围变化后刷新裁剪视频实时预览（输入框失焦或滑块释放时触发）

function refreshVideoCropPreview() {

  const v = sourceVideo.value

  if (!v) return

  // 先把输入值规范化为数字，防止空字符串导致后续比较报错

  let start = num(video.rangeStart), end = num(video.rangeEnd)

  // 确保时间范围合法

  if (start < 0) start = 0

  if (end > video.duration) end = video.duration

  if (start > end) start = end

  video.rangeStart = start

  video.rangeEnd = end

  // 每次修改开始/结束时间后，都跳回起始时间并重新播放预览
  // 这样用户能立即看到新范围内的画面，无需手动操作
  v.currentTime = video.rangeStart
  // 无论之前是否在播放，都重新开始播放
  videoCropPreviewPlaying.value = true
  v.play().catch(() => {
    // 播放失败时回退到单帧绘制
    videoCropPreviewPlaying.value = false
    drawVideoCropFrame()
  })

}



// 渲染裁剪视频实时预览帧（RAF 循环）

function renderCropVideoPreview() {

  if (!videoCropPreviewPlaying.value) return // 未在播放状态则停止渲染

  const v = sourceVideo.value

  if (!v) return

  if (v.currentTime >= video.rangeEnd) {

    v.currentTime = video.rangeStart // 到达结束时间则跳回起始时间实现循环

    v.play().catch(() => {}) // 重新播放

  }

  drawVideoCropFrame()

  videoPreviewRaf = requestAnimationFrame(renderCropVideoPreview) // 请求下一帧继续渲染

}



async function loadVideo(files: FileList) {

  const file = files[0]; if (!file) return

  stopCropVideoPreview() // 加载新视频前停止旧预览

  if (video.url) URL.revokeObjectURL(video.url) // 释放旧视频 URL 占用的内存

  video.file = null; video.url = ''; video.frames = []; video.duration = 0

  video.width = 0; video.height = 0; video.rangeStart = 0; video.rangeEnd = 0

  video.step = 1; video.progress = 0; video.nativeFps = 30; video.error = ''

  video.crop = { x: 0, y: 0, w: 100, h: 100 }

  video.outW = 0; video.outH = 0; video.showCrop = false

  // 预检测浏览器是否能播放该文件类型（H.265/HEVC 在多数 Chrome/Edge 中返回空字符串）
  const mimeType = file.type || 'video/mp4'
  const playable = checkVideoPlayable(mimeType)
  if (!playable) {
    video.error = `当前浏览器不支持该视频格式（${mimeType}）。建议用转码工具转换为 H.264 编码的 MP4 后重试。`
    return
  }

  await nextTick()

  video.file = file; video.url = URL.createObjectURL(file)

  await nextTick()

  const v = sourceVideo.value; if (!v) return

  v.onloadedmetadata = () => { stopCropVideoPreview(); onVideoMeta() }

  // 视频加载成功后自动保存第一帧缩略图到资源库
  saveFileToLibrary(file, video.url)

}



// 检测浏览器是否能播放指定 MIME 类型的视频

function checkVideoPlayable(mimeType: string): boolean {

  const testVideo = document.createElement('video')

  const result = testVideo.canPlayType(mimeType)

  return result === 'probably' || result === 'maybe'

}



// 处理重新上传的视频文件

function handleVideoFileChange(e: Event) {

  const input = e.target as HTMLInputElement

  const file = input.files?.[0]

  if (file) {
    const dt = new DataTransfer(); dt.items.add(file)
    loadVideo(dt.files)
  }

  input.value = '' // 允许重复选择同一文件

}



// 从资源库导入视频到视频转序列帧模块

function importVideoFromLibrary() {

  openAssetPicker('video', async (asset) => {

    try {

      const file = await dataUrlToFile(asset.dataUrl, asset.name, 'video/mp4')

      const dt = new DataTransfer(); dt.items.add(file)
      await loadVideo(dt.files)

      setStatus(t('assetImported'));

    } catch (err) {

      setStatus(t('assetImportFailed') + ': ' + (err as Error).message);

    }

  })

}



async function extractVideoFrames() {

  // 若视频加载失败或分辨率异常，禁止提取帧

  if (video.error || !video.width || !video.height) {

    toast(video.error || '视频尚未正确加载，无法提取帧', 'warning');

    return

  }

  resetFrameEditor() // 提取新帧前清空旧帧编辑状态，避免残留影响新视频

  video.progress = 0; setStatus(t('extractingFrames'))

  const total = estimateFrameCount(video.rangeStart, video.rangeEnd, video.fps)

  const v = sourceVideo.value!; video.frames = []

  // 输出尺寸直接等于裁剪区域的像素尺寸，避免按固定输出尺寸居中留黑边导致导出后画面“变样”

  const outW = Math.max(1, Math.round(video.crop.w))

  const outH = Math.max(1, Math.round(video.crop.h))

  video.outW = outW; video.outH = outH

  for (let i = 0; i < total; i++) {

    v.currentTime = video.rangeStart + i / video.fps

    await new Promise(r => v.addEventListener('seeked', r, { once: true }))

    const c = document.createElement('canvas'); c.width = outW; c.height = outH

    const ctx = c.getContext('2d')!

    // 将裁剪区域 1:1 铺满输出画布（无黑边、无拉伸）

    ctx.drawImage(v, video.crop.x, video.crop.y, video.crop.w, video.crop.h, 0, 0, outW, outH)

    video.frames.push({ url: c.toDataURL('image/png'), selected: true, similarGroup: -1, originalUrl: c.toDataURL('image/png') })

    video.progress = Math.round(((i + 1) / total) * 100)

  }

  // 同步导出尺寸到裁剪区域尺寸，导出时不会因尺寸不一致而拉伸或变形

  video.export.w = outW; video.export.h = outH

  video.step = 2; video.progress = 0; setStatus(t('extractDone'))

}



async function detectSimilarFrames() {

  loading(true, t('loading'));

  const compareSize = 16

  const frameData: Uint8Array[] = []

  // Load all frames into canvas for pixel comparison

  for (const f of video.frames) {

    const img = await loadImage(f.url)

    const c = document.createElement('canvas'); c.width = compareSize; c.height = compareSize

    const ctx = c.getContext('2d')!; ctx.drawImage(img, 0, 0, compareSize, compareSize)

    frameData.push(new Uint8Array(ctx.getImageData(0, 0, compareSize, compareSize).data))

  }

  let groupId = 0

  const assigned = new Set<number>()

  for (let i = 0; i < video.frames.length; i++) {

    if (assigned.has(i)) continue

    const group: number[] = [i]

    for (let j = i + 1; j < video.frames.length; j++) {

      if (assigned.has(j)) continue

      let same = 0, total = compareSize * compareSize * 4

      for (let k = 0; k < total; k += 4) {

        if (Math.abs(frameData[i][k] - frameData[j][k]) < 5 &&

            Math.abs(frameData[i][k+1] - frameData[j][k+1]) < 5 &&

            Math.abs(frameData[i][k+2] - frameData[j][k+2]) < 5) same++

      }

      if (same / (total / 4) >= 0.95) group.push(j)

    }

    group.forEach(idx => { video.frames[idx].similarGroup = groupId; assigned.add(idx) })

    if (group.length > 1) groupId++

    else video.frames[i].similarGroup = -1

  }

  loading(false);
  setStatus(t('detectDone'));

}



function selectAllFrames() { video.frames.forEach(f => f.selected = true) }

function deselectAllFrames() { video.frames.forEach(f => f.selected = false) }

// 隔帧选取：按每隔一帧的规律自动选取所有帧（第0、2、4...帧）
function selectEveryOtherFrame() {
  video.frames.forEach((f, i) => { f.selected = (i % 2 === 0) })
}

// 删除未选帧的二次确认弹框状态
const showDeleteUnselectedConfirm = ref(false)

// 确认删除：保留已选帧，移除未选帧
function confirmDeleteUnselected() {
  video.frames = video.frames.filter(f => f.selected)
  showDeleteUnselectedConfirm.value = false
  emit('status', t('deleted'))
}



function toggleVideoPreview() {

  if (video.playing) { stopVideoPreview(); return }

  if (!previewFrames.value.length) return

  video.playing = true; setStatus(t('playing'))

  videoAnimFrame.value = 0

  const canvas = videoAnimCanvas.value

  if (!canvas) { video.playing = false; return }

  const ctx = canvas.getContext('2d')!

  const img = new Image()

  // 使用 requestAnimationFrame 驱动，每帧等待图片加载完成后再排下一帧

  const render = () => {

    if (!video.playing) return

    // 每次重新读取预览帧列表，确保播放中切换选中状态后立即生效（修复选中/取消后动画不刷新的问题）
    const frames = previewFrames.value

    if (!frames.length) { stopVideoPreview(); return }

    // 帧数变少时重置索引，避免越界
    if (videoAnimFrame.value >= frames.length) videoAnimFrame.value = 0

    const frame = frames[videoAnimFrame.value % frames.length]

    videoAnimFrame.value = (videoAnimFrame.value + 1) % frames.length

    img.onload = () => {

      if (!video.playing) return

      canvas.width = img.naturalWidth; canvas.height = img.naturalHeight

      ctx.drawImage(img, 0, 0)

      videoAnimRaf = setTimeout(render, 1000 / video.previewFps) as any

    }

    img.onerror = () => {

      if (!video.playing) return

      videoAnimRaf = setTimeout(render, 1000 / video.previewFps) as any

    }

    img.src = frame.url

  }

  render()

}



function stopVideoPreview() {

  video.playing = false; setStatus(t('paused'))

  if (videoAnimRaf) { clearTimeout(videoAnimRaf); videoAnimRaf = null }

}

// 绘制单帧到预览画布（用于帧改动后自动刷新与单步导航）
async function drawSinglePreviewFrame(idx: number) {
  const frames = previewFrames.value
  if (!frames.length) return
  const canvas = videoAnimCanvas.value
  if (!canvas) return
  const safeIdx = Math.max(0, Math.min(idx, frames.length - 1))
  videoAnimFrame.value = safeIdx
  const img = await loadImage(frames[safeIdx].url)
  const ctx = canvas.getContext('2d')!
  canvas.width = img.naturalWidth
  canvas.height = img.naturalHeight
  ctx.drawImage(img, 0, 0)
}

// 单步导航：跳到第一帧
function previewFirstFrame() {
  if (video.playing) stopVideoPreview()
  drawSinglePreviewFrame(0)
}

// 单步导航：上一帧
function previewPrevFrame() {
  if (video.playing) stopVideoPreview()
  const total = previewFrames.value.length
  if (!total) return
  drawSinglePreviewFrame((videoAnimFrame.value - 1 + total) % total)
}

// 单步导航：下一帧
function previewNextFrame() {
  if (video.playing) stopVideoPreview()
  const total = previewFrames.value.length
  if (!total) return
  drawSinglePreviewFrame((videoAnimFrame.value + 1) % total)
}

// 单步导航：跳到最后帧
function previewLastFrame() {
  if (video.playing) stopVideoPreview()
  drawSinglePreviewFrame(previewFrames.value.length - 1)
}

// 监听帧列表变化：帧改动或选中状态变化后自动刷新预览画布
watch(() => [
  video.frames.length,
  video.frames.map(f => f.url).join('|'),
  video.frames.map(f => f.selected ? '1' : '0').join('')
], () => {
  if (video.step !== 2) return
  if (video.playing) return // 播放中由渲染循环自动刷新，无需手动绘制
  if (!previewFrames.value.length) return
  // 帧数变少时确保索引不越界
  const total = previewFrames.value.length
  if (videoAnimFrame.value >= total) videoAnimFrame.value = total - 1
  drawSinglePreviewFrame(videoAnimFrame.value)
})



// 生成视频导出预览：使用 export.ts 中的通用预览生成

// 确认导出：从帧处理界面进入导出结果页并自动生成/播放导出预览

async function confirmVideoExport() {

  const selected = video.frames.filter(f => f.selected)

  if (!selected.length) {

    toast(t('selectFramesFirst'), 'warning')

    return

  }

  setStatus(`已选择 ${selected.length} / ${video.frames.length} 帧，准备导出`)

  video.step = 3 // 切换到导出步骤

  await nextTick() // 等待导出界面渲染完成

  await generateVideoExportPreview() // 生成导出预览

  // 若导出格式为视频，则自动循环播放预览视频

  if (video.export.format === 'video') {

    const el = exportPreviewVideo.value

    if (el) { el.loop = true; el.play().catch(() => {}) }

  }

}



async function generateVideoExportPreview() {

  const frames = video.frames.filter(f => f.selected)

  if (!frames.length) return

  loading(true, t('loading'));

  try {

    const result = await generateExportPreview(

      video.export.format as any,

      frames,

      { w: video.export.w, h: video.export.h, cols: video.export.cols, compression: video.export.compression as any, delay: video.export.delay }

    )

    video.export.preview = result.url

    video.export.sizeEstimate = result.info || ''

    setStatus(t('exportPreviewDone'));

  } catch (e) {

    setStatus('预览生成失败');

  } finally {

    loading(false);
  }

}



// 下载视频导出结果：根据所选格式调用 downloadExport

async function downloadVideoExport() {

  const frames = video.frames.filter(f => f.selected)

  if (!frames.length) return

  loading(true, t('downloading'));

  try {

    await downloadExport(

      video.export.format as any,

      frames,

      { w: video.export.w, h: video.export.h, cols: video.export.cols, compression: video.export.compression as any, delay: video.export.delay },

      video.export.name

    )

  } catch (e) {

    setStatus('下载失败');

  } finally {

    loading(false);
  }

}

// 下载精灵图子选项：PNG / ZIP(PNG+JSON) / JSON 元数据

async function downloadVideoSprite(fmt: 'sprite' | 'sprite-zip' | 'sprite-json') {

  const frames = video.frames.filter(f => f.selected)

  if (!frames.length) return

  loading(true, t('downloading'));

  try {

    await downloadExport(

      fmt,

      frames,

      { w: video.export.w, h: video.export.h, cols: video.export.cols, compression: video.export.compression as any, delay: video.export.delay },

      video.export.name

    )

  } catch (e) {

    setStatus('下载失败');

  } finally {

    loading(false);
  }

}



function applyExportPreset() {

  // 关键：新增 'original' 选项，将导出尺寸还原为视频原始尺寸
  // 用于用户修改尺寸后想恢复原始尺寸时点击
  if (video.export.preset === 'original') {
    // 优先使用视频原始宽高（video.width/height 在加载时已记录）
    if (video.width && video.height) {
      video.export.w = video.width
      video.export.h = video.height
    } else if (video.outW && video.outH) {
      video.export.w = video.outW
      video.export.h = video.outH
    }
    return
  }

  const presets: Record<string, [number, number]> = { '64x64': [64,64], '128x128': [128,128], '256x455': [256,455], '512x512': [512,512], '512x910': [512,910] }

  const p = presets[video.export.preset]

  if (p) { video.export.w = p[0]; video.export.h = p[1] }

}



// 切换导出格式后自动重新生成预览

watch(() => video.export.format, () => {

  if (video.frames.length && video.step === 3) { generateVideoExportPreview() }

})

// 切换压缩等级后立即刷新导出预览

watch(() => video.export.compression, () => {

  if (video.frames.length && video.step === 3) { generateVideoExportPreview() }

})

// 修改导出尺寸、预设后也立即刷新预览

watch(() => [video.export.preset, video.export.w, video.export.h], () => {

  if (video.frames.length && video.step === 3) { generateVideoExportPreview() }

})

// 修改精灵图/序列帧 ZIP 列数后立即刷新导出预览

watch(() => video.export.cols, () => {

  if (video.frames.length && video.step === 3 && (video.export.format === 'sprite' || video.export.format === 'zip')) { generateVideoExportPreview() }

})



function wheelNumber(e: WheelEvent, path: string, min: number, max: number) {

  e.preventDefault()

  const val = num(path === 'video.fps' ? video.fps : path === 'video.rangeStart' ? video.rangeStart : video.rangeEnd)

  const newVal = Math.max(min, Math.min(max, val + (e.deltaY > 0 ? -0.1 : 0.1)))

  if (path === 'video.fps') video.fps = Math.max(1, Math.round(newVal))

  else if (path === 'video.rangeStart') video.rangeStart = newVal

  else video.rangeEnd = newVal

}



// 当锁定宽高比时，同步视频提取输出尺寸的另一边

function syncVideoOutSize(changed: 'width' | 'height') {

  if (!video.lockAspect || !video.crop.w || !video.crop.h) return

  const ratio = video.crop.w / video.crop.h

  if (changed === 'width') {

    video.outH = Math.round(video.outW / ratio)

  } else {

    video.outW = Math.round(video.outH * ratio)

  }

}




// 将值规范化为数字
function num(v: any): number { return typeof v === 'number' && !isNaN(v) ? v : Number(v) || 0 }

// 将数字格式化为固定小数位字符串
function fmtFixed(v: any, digits = 2): string { return num(v).toFixed(digits) }

// 估计提取帧数
const videoEstFrames = computed(() => estimateFrameCount(video.rangeStart, video.rangeEnd, video.fps))

// 帧点击连选状态
const lastFrameClickIndex = ref(-1)

// 输入框聚焦时全选内容
function selectOnFocus(e: FocusEvent) {
  const t = e.target as HTMLInputElement
  t.select()
}

// 导出文件名输入框快捷键：支持 Ctrl+A 全选，阻止全局快捷键拦截
function handleExportNameKeydown(e: KeyboardEvent, _source: 'video' | 'gif') {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
    e.preventDefault()
    e.stopPropagation()
    const input = e.target as HTMLInputElement
    input.select()
  }
}

// 帧缩略图点击：Ctrl=复制帧、Alt=删除帧、Shift=连续选中、普通点击=打开编辑器
function handleFrameClick(i: number, _source: 'video' | 'gif', e: MouseEvent) {
  const frames = video.frames
  // Ctrl+点击：复制当前帧插入到下一帧
  if (e.ctrlKey || e.metaKey) {
    e.preventDefault()
    pushFrameHistory() // 保存历史以便 Ctrl+Z 撤销
    const cur = frames[i]
    frames.splice(i + 1, 0, { ...cur, selected: false, similarGroup: -1, originalUrl: cur.originalUrl || cur.url, isCopy: true })
    toast(t('frameCopied') || '已复制帧', 'success')
    return
  }
  // Alt+点击：删除当前帧
  if (e.altKey) {
    e.preventDefault()
    pushFrameHistory() // 保存历史以便 Ctrl+Z 撤销
    frames.splice(i, 1)
    toast(t('frameDeleted') || '已删除帧', 'success')
    return
  }
  if (e.shiftKey && lastFrameClickIndex.value >= 0) {
    const start = Math.min(lastFrameClickIndex.value, i)
    const end = Math.max(lastFrameClickIndex.value, i)
    // shift：范围内全部选中（不 toggle，避免取消混乱）
    for (let idx = start; idx <= end; idx++) frames[idx].selected = true
    lastFrameClickIndex.value = i
    return
  }
  // 普通点击：resize 模式不打开编辑器，crop 模式打开
  if (frames[i].mode !== 'resize') {
    openFrameEditor(i, _source)
  }
}

// 切换帧的裁剪/修改模式
function toggleFrameMode(i: number, _source?: string) {
  const f = video.frames[i] as any
  if (f.mode === 'resize') {
    f.mode = 'crop'
    f.resizeW = undefined; f.resizeH = undefined
  } else {
    const img = new Image()
    img.onload = () => { f.resizeW = img.naturalWidth; f.resizeH = img.naturalHeight }
    img.src = f.url
    f.mode = 'resize'
  }
}

// 修改模式：按指定宽高缩放帧图片
async function resizeFrame(i: number, _source?: string) {
  const f = video.frames[i] as any
  const w = Number(f.resizeW) || 1, h = Number(f.resizeH) || 1
  if (w <= 0 || h <= 0) { toast('宽高必须大于 0', 'warning'); return }
  loading(true, '缩放中...')
  try {
    const img = await loadImage(f.url)
    const c = document.createElement('canvas'); c.width = w; c.height = h
    c.getContext('2d')!.drawImage(img, 0, 0, w, h)
    f.url = c.toDataURL('image/png')
    f.resizeW = w; f.resizeH = h
    toast(`帧 #${i+1} 已缩放为 ${w}x${h}`, 'success')
  } catch (e: any) {
    toast('缩放失败: ' + (e.message || ''), 'error')
  } finally {
    loading(false)
  }
}

// 当前已选帧数量
const selectedCount = computed(() => video.frames.filter(f => f.selected).length)

// 帧复选框点击：Shift=连续选中/取消（根据当前帧状态决定）、普通=toggle
// 普通点击让 v-model 自然 toggle，Shift 范围操作 preventDefault 由代码控制
function onFrameCheckboxClick(i: number, e: MouseEvent) {
  const frames = video.frames
  const shift = e.shiftKey
  if (shift && lastFrameClickIndex.value >= 0 && lastFrameClickIndex.value !== i) {
    e.preventDefault() // 范围操作阻止 v-model toggle，由代码控制
    const start = Math.min(lastFrameClickIndex.value, i)
    const end = Math.max(lastFrameClickIndex.value, i)
    // 根据当前帧状态决定是选中还是取消（Shift 既能连续选中也能连续取消）
    const shouldSelect = !frames[i].selected
    for (let idx = start; idx <= end; idx++) frames[idx].selected = shouldSelect
  }
  // 普通点击：不 preventDefault，让 v-model 自然 toggle，保证即时视觉反馈
  lastFrameClickIndex.value = i
}

// 打开帧编辑器
function openFrameEditor(i: number, _source: 'video' | 'gif' = 'video') {
  frameEditorRef.value?.openFrameEditor(i)
}

// 重置帧编辑器状态
function resetFrameEditor() {
  frameEditorRef.value?.resetFrameEditor()
}

// ============ Ctrl+Z 撤销功能 ============
// 帧操作历史栈：每次帧列表变化前保存快照（深拷贝）
const frameHistory = ref<typeof video.frames[]>([])
const MAX_HISTORY = 30 // 最大历史记录数，避免内存爆炸

// 保存当前帧列表快照到历史栈（在执行破坏性操作前调用）
function pushFrameHistory() {
  // 深拷贝当前帧（含 url 等字段）
  const snapshot = video.frames.map(f => ({ ...f }))
  frameHistory.value.push(snapshot)
  // 超出上限则移除最早记录
  if (frameHistory.value.length > MAX_HISTORY) frameHistory.value.shift()
}

// ===== 帧拖拽排序（HTML5 Drag & Drop）=====
// 当前正在拖拽的帧索引
const dragIndex = ref(-1)
// 拖拽悬停的目标帧索引（用于视觉反馈）
const dragOverIndex = ref(-1)

// 开始拖拽：记录起始索引
function onFrameDragStart(e: DragEvent, i: number) {
  dragIndex.value = i
  if (e.dataTransfer) {
    e.dataTransfer.effectAllowed = 'move'
    e.dataTransfer.setData('text/plain', String(i))
  }
}

// 拖拽经过帧卡片：阻止默认行为以允许放置，并记录悬停索引
function onFrameDragOver(e: DragEvent, i: number) {
  e.preventDefault()
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'
  dragOverIndex.value = i
}

// 放置：将拖拽的帧移动到目标位置
function onFrameDrop(e: DragEvent, targetIndex: number, frames: any[]) {
  e.preventDefault()
  const fromIndex = dragIndex.value
  if (fromIndex < 0 || fromIndex === targetIndex) return
  // 保存历史以便 Ctrl+Z 撤销
  pushFrameHistory()
  // 从原位置移除并插入到目标位置
  const [moved] = frames.splice(fromIndex, 1)
  frames.splice(targetIndex, 0, moved)
  dragIndex.value = -1
  dragOverIndex.value = -1
}

// 拖拽结束：重置状态
function onFrameDragEnd() {
  dragIndex.value = -1
  dragOverIndex.value = -1
}

// 撤销：恢复到上一个快照
function undoFrameAction() {
  if (frameHistory.value.length === 0) return
  const prev = frameHistory.value.pop()!
  video.frames = prev
  toast(t('undoSuccess') || '已撤销', 'success')
}

// 全屏放大预览：点击放大按钮后弹出全屏 Modal 显示精灵图
const fullscreenPreviewUrl = ref('')
function openFullscreenPreview(url: string) {
  fullscreenPreviewUrl.value = url
}
function closeFullscreenPreview() {
  fullscreenPreviewUrl.value = ''
}

// 精灵图预览编辑模态框 cv 状态（cvReady 默认 true，纯 JS 实现无需加载 opencv.js）
const cvReady = ref(true)
const cvLoading = ref(false)
const cvError = ref('')
// 保存预览编辑结果：更新 video.export.preview
function updateFullscreenPreview(newUrl: string) {
  fullscreenPreviewUrl.value = newUrl
  video.export.preview = newUrl
}

// 去除空白：对精灵图按帧 trim（切分网格 → 每帧去除透明边缘 → 重新排列）
// 比整体 trim 效果更强：能去除帧与帧之间的空白
async function trimSpritePreview(previewUrl: string, target: { preview: string; cols?: number }) {
  if (!previewUrl) return
  loading(true, '正在去除空白...')
  try {
    const img = await loadImage(previewUrl)
    const canvas = document.createElement('canvas')
    canvas.width = img.naturalWidth
    canvas.height = img.naturalHeight
    const ctx = canvas.getContext('2d')!
    ctx.drawImage(img, 0, 0)
    const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height)
    // 从 target 获取列数，cols 默认 4，行数自动推断
    const cols = (target as any).cols || 4
    const rows = (target as any).rows || 0
    // 按帧 trim 并重新排列（保持帧在原 cell 中的相对位置，避免错位）
    const trimmed = trimSpriteSheetByCells(imageData, cols, rows)
    const trimCanvas = document.createElement('canvas')
    trimCanvas.width = trimmed.width
    trimCanvas.height = trimmed.height
    trimCanvas.getContext('2d')!.putImageData(trimmed, 0, 0)
    target.preview = trimCanvas.toDataURL('image/png')
    // 反馈处理结果（含尺寸对比）
    const oldSize = `${img.naturalWidth}×${img.naturalHeight}`
    const newSize = `${trimmed.width}×${trimmed.height}`
    if (oldSize === newSize) {
      toast(`去除空白完成：${newSize}（无透明边缘可去除）`, 'info')
    } else {
      toast(`去除空白完成：${oldSize} → ${newSize}`, 'success')
    }
  } catch (e) {
    toast('去除空白失败：' + (e as Error).message, 'error')
  } finally {
    loading(false)
  }
}

// ============ 导出动画预览（步骤 3 右侧）：直观查看帧序列动效 ============
const videoExportAnimCanvas = ref<HTMLCanvasElement | null>(null)
const videoExportPlaying = ref(false)
const videoExportAnimFrame = ref(0)
let videoExportAnimTimer: ReturnType<typeof setTimeout> | null = null

// 播放序列：优先播放选中帧，无选中则播放全部
const videoExportFrames = computed(() => {
  const selected = video.frames.filter(f => f.selected)
  return selected.length ? selected : video.frames
})

// 按 DPR 适配画布尺寸，返回已缩放的 2D 上下文
function setupVideoExportCanvas(c: HTMLCanvasElement) {
  const rect = c.getBoundingClientRect()
  const dpr = window.devicePixelRatio || 1
  c.width = Math.max(1, Math.floor(rect.width * dpr))
  c.height = Math.max(1, Math.floor(rect.height * dpr))
  const ctx = c.getContext('2d')!
  ctx.scale(dpr, dpr)
  return { ctx, rect }
}

function drawVideoExportAnimFrame() {
  const c = videoExportAnimCanvas.value
  if (!c) return
  const frames = videoExportFrames.value
  if (!frames.length) return
  const { ctx, rect } = setupVideoExportCanvas(c)
  ctx.fillStyle = '#0e0e14'
  ctx.fillRect(0, 0, rect.width, rect.height)
  const url = frames[videoExportAnimFrame.value % frames.length].url
  const img = new Image()
  img.onload = () => {
    const scale = Math.min(rect.width / img.width, rect.height / img.height)
    const w = img.width * scale, h = img.height * scale
    ctx.drawImage(img, (rect.width - w) / 2, (rect.height - h) / 2, w, h)
  }
  img.src = url
}

function playVideoExportAnimLoop() {
  if (!videoExportPlaying.value || video.step !== 3) { videoExportPlaying.value = false; return }
  const frames = videoExportFrames.value
  if (!frames.length) { videoExportPlaying.value = false; return }
  drawVideoExportAnimFrame()
  videoExportAnimFrame.value = (videoExportAnimFrame.value + 1) % frames.length
  // GIF 格式按导出的帧延时播放，其余格式沿用帧列表预览速度
  const fps = video.export.format === 'gif'
    ? Math.max(1, Math.round(1000 / Math.max(20, video.export.delay)))
    : (video.previewFps || 10)
  videoExportAnimTimer = setTimeout(playVideoExportAnimLoop, 1000 / fps)
}

function toggleVideoExportAnim() {
  if (videoExportPlaying.value) {
    stopVideoExportAnim()
  } else {
    if (!videoExportFrames.value.length) return
    videoExportPlaying.value = true
    videoExportAnimFrame.value = 0
    playVideoExportAnimLoop()
  }
}

function stopVideoExportAnim() {
  videoExportPlaying.value = false
  if (videoExportAnimTimer) { clearTimeout(videoExportAnimTimer); videoExportAnimTimer = null }
}

// 进入导出步骤自动播放动画预览，离开时停止
watch(() => video.step, (s) => {
  if (s === 3) {
    nextTick(() => {
      if (videoExportFrames.value.length) {
        videoExportPlaying.value = true
        videoExportAnimFrame.value = 0
        playVideoExportAnimLoop()
      } else {
        drawVideoExportAnimFrame()
      }
    })
  } else {
    stopVideoExportAnim()
  }
})

// 全局键盘事件处理（仅当步骤为 2 即帧列表可见时生效）
function onKeydown(e: KeyboardEvent) {
  // ESC 关闭全屏放大预览
  if (e.key === 'Escape' && fullscreenPreviewUrl.value) {
    closeFullscreenPreview()
    return
  }
  // Ctrl+Z 或 Cmd+Z 撤销
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z' && video.step === 2) {
    // 避免在输入框聚焦时触发（让输入框原生撤销生效）
    const tag = (e.target as HTMLElement)?.tagName
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return
    e.preventDefault()
    undoFrameAction()
  }
}

onMounted(() => window.addEventListener('keydown', onKeydown))
onUnmounted(() => { window.removeEventListener('keydown', onKeydown); stopVideoExportAnim() })
</script>

<template>
<div class="space-y-3">
<div class="steps-bar">

                    <button v-for="n in 3" :key="n" class="step-pill" :class="video.step === n ? 'active' : ''" @click="video.step = n"><span class="step-num">{{ n }}</span><span>{{ videoStepLabels[n-1] }}</span></button>

                  </div>

                  <div v-if="video.step === 1" class="space-y-3">

                    <UploadZone v-if="!video.file" accept="video/mp4,video/webm,video/quicktime" :prompt="t('uploadVideo')" :hint="t('uploadVideoHint')" @files="loadVideo($event)" />

                    <button v-if="!video.file" class="btn-secondary btn-sm mt-2" @click="importVideoFromLibrary">{{ t('importFromLibrary') }}</button>

                    <input ref="videoFileInput" type="file" accept="video/mp4,video/webm,video/quicktime" class="hidden" @change.stop="handleVideoFileChange">

                    <div v-if="video.file" class="space-y-3">

                      <div class="flex gap-3 flex-wrap">

                        <div class="flex-1 min-w-[260px] relative">

                          <div class="panel-title"><span>{{ t('sourceVideo') }}</span><HelpBtn :text="t('videoCropHelp')" /></div>

                          <div class="bg-black rounded-lg overflow-hidden flex items-center justify-center h-[360px] relative" ref="videoCropContainer">

                            <video v-if="!video.error" ref="sourceVideo" :src="video.url" class="max-w-full max-h-full object-contain block" preload="auto" muted loop :crossorigin="video.url.startsWith('blob:') ? undefined : 'anonymous'" @loadedmetadata="onVideoMeta" @loadeddata="onVideoData" @error="onVideoError"></video>

                            <!-- 视频加载失败提示：通常是编码格式不受浏览器支持 -->

                            <div v-if="video.error" class="absolute inset-0 flex flex-col items-center justify-center p-6 text-center bg-black/80 text-white z-10">

                              <div class="text-red-400 font-medium mb-2">视频加载失败</div>

                              <div class="text-sm text-af-muted max-w-[280px]">{{ video.error }}</div>

                              <div class="text-xs text-af-muted/80 mt-2 max-w-[280px]">建议使用谷歌或谷歌内核浏览器打开网站重试。</div>

                            </div>

                            <div v-if="video.showCrop && !video.error" class="absolute border-2 border-af-accent pointer-events-none" :style="videoCropStyle">

                              <div class="absolute -top-1.5 -left-1.5 w-3 h-3 bg-af-accent cursor-nw-resize pointer-events-auto" @mousedown.stop="startCropResize($event, 'nw')"></div>

                              <div class="absolute -top-1.5 -right-1.5 w-3 h-3 bg-af-accent cursor-ne-resize pointer-events-auto" @mousedown.stop="startCropResize($event, 'ne')"></div>

                              <div class="absolute -bottom-1.5 -left-1.5 w-3 h-3 bg-af-accent cursor-sw-resize pointer-events-auto" @mousedown.stop="startCropResize($event, 'sw')"></div>

                              <div class="absolute -bottom-1.5 -right-1.5 w-3 h-3 bg-af-accent cursor-se-resize pointer-events-auto" @mousedown.stop="startCropResize($event, 'se')"></div>

                            </div>

                          </div>

                        </div>

                        <div class="flex-1 min-w-[260px]">

                          <div class="panel-title"><span>{{ t('videoPreview') }}</span><HelpBtn :text="t('cropVideoPreviewHelp')" /></div>

                          <div class="bg-af-surface border border-af-rule rounded-lg overflow-hidden flex items-center justify-center h-[360px]"><canvas ref="videoPreviewCanvas" class="max-w-full max-h-full object-contain"></canvas></div>

                        </div>

                      </div>

                      <div class="bg-af-bg border border-af-rule rounded-lg p-3.5">

                        <div class="panel-title">{{ t('videoInfo') }}</div>

                        <div class="form-row"><div class="form-group"><label class="form-label">{{ t('filename') }}</label><input :value="video.file?.name || ''" readonly class="form-input" /></div><div class="form-group"><label class="form-label">{{ t('duration') }}</label><input :value="video.duration.toFixed(2)+'s'" readonly class="form-input" /></div><div class="form-group"><label class="form-label">{{ t('resolution') }}</label><input :value="video.width+'x'+video.height" readonly class="form-input" /></div><div class="form-group"><label class="form-label">{{ t('nativeFps') }}</label><input :value="video.nativeFps.toFixed(1)" readonly class="form-input" /></div></div>

                        <div class="flex gap-2 mt-3"><button type="button" class="btn-secondary" @click="reuploadVideo">{{ t('reuploadVideo') }}</button><button type="button" class="btn-secondary" @click="closeVideo">{{ t('closeVideo') }}</button></div>

                        <div class="form-row mt-2">

                          <div class="form-group"><label class="form-label">{{ t('cropX') }}</label><input v-model.number="video.crop.x" type="number" min="0" class="form-input" @input="updateCropFromInputs" /></div>

                          <div class="form-group"><label class="form-label">{{ t('cropY') }}</label><input v-model.number="video.crop.y" type="number" min="0" class="form-input" @input="updateCropFromInputs" /></div>

                          <div class="form-group"><label class="form-label">{{ t('cropW') }}</label><input v-model.number="video.crop.w" type="number" min="1" class="form-input" @input="updateCropFromInputs" /></div>

                          <div class="form-group"><label class="form-label">{{ t('cropH') }}</label><input v-model.number="video.crop.h" type="number" min="1" class="form-input" @input="updateCropFromInputs" /></div>

                        </div>

                      </div>

                      <!-- 裁剪视频预览面板已移除，其实时画面合并到上方右侧的「视频预览」面板 -->

                      <div class="bg-af-bg border border-af-rule rounded-lg p-3.5">

                        <div class="panel-title"><span>{{ t('extractSettings') }}</span><HelpBtn :text="t('extractHelp')" /></div>

                        <div class="form-row">

                          <div class="form-group"><label class="form-label">{{ t('extractFps') }}</label><input v-model.number="video.fps" type="number" min="1" max="60" class="form-input" @wheel="wheelNumber($event, 'video.fps', 1, 60)" /></div>

                          <div class="form-group"><label class="form-label">{{ t('outputWidth') }}</label><input v-model.number="video.outW" type="number" min="1" max="2048" class="form-input" @input="syncVideoOutSize('width')" /></div>

                          <div class="form-group"><label class="form-label">{{ t('outputHeight') }}</label><input v-model.number="video.outH" type="number" min="1" max="2048" class="form-input" @input="syncVideoOutSize('height')" /></div>

                          <label class="flex items-center gap-1.5 text-xs text-af-muted self-end pb-2"><input v-model="video.lockAspect" type="checkbox"> {{ t('lockAspect') }}</label>

                          <div class="form-group"><label class="form-label">{{ t('estFrames') }}</label><input :value="videoEstFrames" readonly class="form-input" /></div>

                        </div>

                        <div class="form-row mt-2">

                          <div class="form-group"><label class="form-label">{{ t('rangeStart') }}</label><input v-model.number="video.rangeStart" type="number" min="0" :max="video.duration" step="0.1" class="form-input" @wheel="wheelNumber($event, 'video.rangeStart', 0, video.duration)" @blur="refreshVideoCropPreview" /></div>

                          <div class="form-group"><label class="form-label">{{ t('rangeEnd') }}</label><input v-model.number="video.rangeEnd" type="number" min="0" :max="video.duration" step="0.1" class="form-input" @wheel="wheelNumber($event, 'video.rangeEnd', 0, video.duration)" @blur="refreshVideoCropPreview" /></div>

                          <div class="form-group"><label class="form-label">{{ t('selectedDuration') }}</label><input :value="fmtFixed(num(video.rangeEnd) - num(video.rangeStart))+'s'" readonly class="form-input" /></div>

                        </div>

                        <div class="form-row mt-2">

                          <div class="form-group"><label class="form-label">{{ t('rangeStart') }} {{ fmtFixed(video.rangeStart) }}s</label><div class="slider-wrap"><input v-model.number="video.rangeStart" type="range" min="0" :max="video.duration" step="0.1" class="flex-1 accent-af-accent h-1" @change="refreshVideoCropPreview"></div></div>

                          <div class="form-group"><label class="form-label">{{ t('rangeEnd') }} {{ fmtFixed(video.rangeEnd) }}s</label><div class="slider-wrap"><input v-model.number="video.rangeEnd" type="range" min="0" :max="video.duration" step="0.1" class="flex-1 accent-af-accent h-1" @change="refreshVideoCropPreview"></div></div>

                        </div>

                        <div v-if="video.progress > 0" class="h-1 bg-af-bg rounded overflow-hidden mt-3"><div class="h-full rounded bg-gradient-to-r from-af-accent to-af-accent2 transition-all" :style="{ width: video.progress + '%' }"></div></div>

                        <div class="flex gap-2 mt-3"><button class="btn-primary" :disabled="!!video.error || !video.width || !video.height" @click="extractVideoFrames">{{ t('extractFrames') }}</button></div>

                      </div>

                    </div>

                  </div>

                  <div v-if="video.step === 2" class="space-y-3">

                    <div class="bg-af-bg border border-af-rule rounded-lg p-3.5 flex gap-2 flex-wrap items-center">

                      <button class="btn-secondary" @click="detectSimilarFrames">{{ t('detectSimilar') }}</button>

                      <button class="btn-secondary" @click="selectEveryOtherFrame">{{ t('selectEveryOther') }}</button>

                      <button class="btn-secondary" @click="selectAllFrames">{{ t('selectAll') }}</button>

                      <button class="btn-secondary" @click="deselectAllFrames">{{ t('deselectAll') }}</button>

                      <button class="btn-secondary" @click="showDeleteUnselectedConfirm = true">{{ t('deleteUnselected') }}</button>

                      <div class="flex-1"></div>

                      <span class="text-xs text-af-muted">{{ t('frameClickHint') }}</span>

                    </div>

                    <div class="flex gap-3 flex-wrap">

                      <!-- 左侧：帧网格，7 列 -->

                      <div class="flex-1 min-w-[260px] space-y-2.5">

                        <div class="flex items-center justify-between text-xs text-af-muted px-1">
                          <span>{{ t('totalFrames') }}: {{ video.frames.length }}</span>
                          <span class="text-af-accent font-medium">{{ t('selectedFrames') }}: {{ selectedCount }}</span>
                        </div>
                        <div class="grid grid-cols-7 gap-2.5"><div v-for="(f,i) in video.frames" :key="i" draggable="true" @dragstart="onFrameDragStart($event, i)" @dragover="onFrameDragOver($event, i)" @drop="onFrameDrop($event, i, video.frames)" @dragend="onFrameDragEnd" class="bg-af-surface border rounded-md overflow-hidden cursor-pointer relative transition-all hover:border-af-accent" :class="[f.selected ? 'border-af-accent' : 'border-af-rule', dragIndex === i ? 'opacity-50' : '', dragOverIndex === i && dragIndex !== -1 && dragIndex !== i ? 'ring-2 ring-af-accent scale-105' : '']" :style="similarFrameStyle(f.similarGroup)" @click="handleFrameClick(i, 'video', $event)"><input type="checkbox" v-model="f.selected" class="absolute top-2 left-2 w-7 h-7 z-10 accent-af-accent cursor-pointer" @click.stop="onFrameCheckboxClick(i, $event)"><div v-if="f.similarGroup !== -1" class="absolute top-0 left-0 right-0 h-1.5 z-10" :style="{ background: similarColors[f.similarGroup % similarColors.length] }"></div><div v-if="(f as any).isCopy" class="absolute top-1.5 right-1.5 z-10 px-1.5 py-0.5 text-[10px] rounded bg-amber-500/90 text-white font-bold">复制</div><img :src="f.url" class="w-full object-contain bg-[#0e0e14]"><div class="px-2 py-1 text-[11px] text-af-muted flex justify-between"><span>#{{ i+1 }}</span><span v-if="f.similarGroup !== -1" class="text-xs font-bold" :style="{ color: similarColors[f.similarGroup % similarColors.length] }">G{{ f.similarGroup }}</span></div><div class="px-2 py-1.5 border-t border-af-rule bg-af-surface-hover/30 flex flex-col gap-1" @click.stop><div class="flex items-center gap-1"><button class="text-[10px] px-1.5 py-0.5 rounded" :class="f.mode === 'resize' ? 'bg-af-accent-soft text-af-accent' : 'bg-af-surface border border-af-rule text-af-muted'" @click.stop="toggleFrameMode(i, 'video')">{{ f.mode === 'resize' ? '修改' : '裁剪' }}</button></div><div v-if="f.mode === 'resize'" class="flex items-center gap-0.5 mt-0.5"><input v-model.number="f.resizeW" type="number" min="1" class="w-10 text-[10px] px-1 py-0.5 rounded border border-af-rule bg-af-surface text-af-ink" placeholder="W" @click.stop><span class="text-[10px] text-af-muted">x</span><input v-model.number="f.resizeH" type="number" min="1" class="w-10 text-[10px] px-1 py-0.5 rounded border border-af-rule bg-af-surface text-af-ink" placeholder="H" @click.stop><button class="text-[10px] px-1.5 py-0.5 rounded bg-af-accent text-white" @click.stop="resizeFrame(i, 'video')">调整</button></div></div></div></div>

                      </div>

                      <!-- 右侧：预览画布（取消垂直居中）+ 播放/导出按钮紧随 FPS 滚动条下方，预览区域放大为两倍 -->

                      <div class="w-80 shrink-0 self-start flex flex-col gap-2.5">

                        <div class="bg-af-surface border border-af-rule rounded-lg overflow-hidden relative min-h-[400px]"><canvas ref="videoAnimCanvas" class="max-w-full max-h-full"></canvas></div>

                        <!-- 当前播放帧数显示 -->
                        <div v-if="previewFrames.length" class="text-center text-sm text-af-muted py-1">
                          {{ t('frameLabel') }} {{ videoAnimFrame + 1 }} / {{ previewFrames.length }}
                        </div>

                        <!-- 单帧导航按钮组 -->
                        <div v-if="previewFrames.length" class="grid grid-cols-4 gap-1.5">
                          <button class="btn-secondary btn-sm" :title="t('firstFrame')" @click="previewFirstFrame">⏮</button>
                          <button class="btn-secondary btn-sm" :title="t('prevFrame')" @click="previewPrevFrame">◀</button>
                          <button class="btn-secondary btn-sm" :title="t('nextFrame')" @click="previewNextFrame">▶</button>
                          <button class="btn-secondary btn-sm" :title="t('lastFrame')" @click="previewLastFrame">⏭</button>
                        </div>

                        <div class="form-group !mb-0 py-2">

                          <label class="form-label text-sm">{{ t('previewFps') }}</label>

                          <div class="slider-wrap items-center h-10">

                            <input v-model.number="video.previewFps" type="range" min="1" max="60" class="flex-1 accent-af-accent h-2.5">

                            <span class="slider-value text-base font-semibold w-10">{{ video.previewFps }}</span>

                          </div>

                        </div>

                        <button class="btn-primary btn-sm w-full" @click="toggleVideoPreview">{{ video.playing ? t('pause') : t('play') }}</button>

                        <button class="btn-primary w-full" @click="confirmVideoExport">{{ t('confirmExport') }}</button>

                      </div>

                    </div>

                  </div>

                  <div v-if="video.step === 3" class="space-y-3">

                    <div class="flex gap-3 flex-wrap items-start">

                    <!-- 左侧：导出选项 -->
                    <div class="flex-1 min-w-[300px] bg-af-bg border border-af-rule rounded-lg p-3.5">

                      <div class="panel-title"><span>{{ t('exportOptions') }}</span><HelpBtn :text="t('exportHelp')" /></div>

                      <div class="form-row">

                        <div class="form-group"><label class="form-label">{{ t('exportFormat') }}</label><select v-model="video.export.format" class="form-select"><option value="video">{{ t('videoWebm') }}</option><option value="gif">GIF</option><option value="zip">{{ t('framesZip') }}</option><option value="sprite">{{ t('sprite') }}</option></select></div>

                        <div v-if="video.export.format === 'sprite' || video.export.format === 'zip'" class="form-group"><label class="form-label">{{ t('spriteCols') }}</label><input v-model.number="video.export.cols" type="number" min="1" class="form-input" /></div>
                        <div v-if="video.export.format === 'sprite' || video.export.format === 'zip'" class="form-group flex items-center gap-2 self-end"><span class="text-[11px] text-af-muted">行数自动</span></div>

                      </div>

                      <div class="panel-title mt-2">{{ t('exportSize') }}</div>

                      <div class="form-row">

                        <div class="form-group"><label class="form-label">{{ t('preset') }}</label><select v-model="video.export.preset" class="form-select" @change="applyExportPreset"><option value="custom">{{ t('custom') }}</option><option value="original">原尺寸</option><option value="64x64">64x64</option><option value="128x128">128x128</option><option value="256x455">256x455</option><option value="512x512">512x512</option><option value="512x910">512x910</option></select></div>

                        <div class="form-group"><label class="form-label">{{ t('width') }}</label><input v-model.number="video.export.w" type="number" min="1" class="form-input" /></div>

                        <div class="form-group"><label class="form-label">{{ t('height') }}</label><input v-model.number="video.export.h" type="number" min="1" class="form-input" /></div>

                        <label class="flex items-center gap-1.5 text-xs text-af-muted self-end pb-2"><input v-model="video.export.lockAspect" type="checkbox" checked> {{ t('lockAspect') }}</label>

                      </div>

                      <div class="form-row">

                        <div class="form-group"><label class="form-label">{{ t('compression') }}</label><select v-model="video.export.compression" class="form-select"><option value="none">{{ t('compressionNone') }}</option><option value="low">{{ t('compressionLow') }}</option><option value="medium">{{ t('compressionMed') }}</option><option value="high">{{ t('compressionHigh') }}</option></select></div>

                        <div v-if="video.export.format === 'gif'" class="form-group"><label class="form-label">{{ t('gifDelay') }}</label><input v-model.number="video.export.delay" type="number" min="20" class="form-input" /></div>

                        <div class="form-group"><label class="form-label">{{ t('filename') }}</label><input v-model="video.export.name" class="form-input" @focus="selectOnFocus($event)" @keydown="handleExportNameKeydown($event, 'video')"></div>

                      </div>

                      <div v-if="video.export.sizeEstimate" class="text-xs text-af-muted mt-2">{{ t('estSize') }}: {{ video.export.sizeEstimate }}</div>

                      <div class="flex gap-2 mt-3 flex-wrap">

                        <button class="btn-primary" @click="generateVideoExportPreview">{{ t('generatePreview') }}</button>

                        <template v-if="video.export.format === 'sprite' && video.export.preview">

                          <button class="btn-secondary" @click="downloadVideoSprite('sprite')">{{ t('downloadPng') }}</button>

                          <button class="btn-secondary" @click="downloadVideoSprite('sprite-zip')">{{ t('spriteZip') }}</button>

                          <button class="btn-secondary" @click="downloadVideoSprite('sprite-json')">{{ t('downloadJson') }}</button>

                        </template>

                        <button v-else-if="video.export.preview" class="btn-secondary" @click="downloadVideoExport">{{ t('download') }}</button>

                      </div>

                    </div>

                    <!-- 右侧：导出预览（动画 + 静态精灵图） -->
                    <div class="w-96 shrink-0 self-start bg-af-bg border border-af-rule rounded-lg p-3.5">

                      <div class="panel-title flex items-center justify-between">
                        <span>{{ t('exportPreview') }}</span>
                        <!-- 精灵图预览操作按钮：仅当存在图片预览时显示 -->
                        <div v-if="video.export.preview && video.export.format === 'sprite'" class="flex gap-2">
                          <button class="btn-secondary btn-sm" @click="openFullscreenPreview(video.export.preview)" title="放大预览">🔍 放大预览</button>
                          <!-- 去除空白功能已隐藏（按需恢复：删除下面 v-if="false" 即可） -->
                          <button v-if="false" class="btn-secondary btn-sm" @click="trimSpritePreview(video.export.preview, video.export)" title="去除空白">{{ t('trimFrames') }}</button>
                        </div>
                      </div>

                      <div class="preview-box min-h-[320px] flex flex-col gap-3">

                        <video v-if="video.export.preview && video.export.format === 'video'" ref="exportPreviewVideo" :src="video.export.preview" class="max-w-full max-h-full object-contain" controls autoplay loop muted></video>

                        <!-- 序列帧格式：右侧动画预览 + 静态精灵图 -->
                        <template v-else-if="(video.export.format === 'sprite' || video.export.format === 'gif' || video.export.format === 'zip') && video.frames.length">
                          <div>
                            <div class="flex items-center justify-between mb-1.5">
                              <span class="text-xs text-af-muted">{{ t('animPreview') }}</span>
                              <button class="btn-secondary btn-sm" @click="toggleVideoExportAnim">{{ videoExportPlaying ? '⏸ ' + t('pause') : '▶ ' + t('play') }}</button>
                            </div>
                            <div class="bg-af-bg rounded border border-af-rule overflow-hidden">
                              <canvas ref="videoExportAnimCanvas" class="block w-full" style="aspect-ratio: 1 / 1; image-rendering: pixelated;"></canvas>
                            </div>
                          </div>
                          <ZoomableImage v-if="video.export.preview" :src="video.export.preview" />
                        </template>

                        <ZoomableImage v-else-if="video.export.preview" :src="video.export.preview" />

                        <span v-else class="text-af-muted text-sm">{{ t('exportPreviewHint') }}</span>

                      </div>

                    </div>

                    </div>

                  </div>

                  <!-- 帧编辑器 -->
                  <FrameEditor ref="frameEditorRef" v-model="video.frames" @toast="toast" @loading="loading" @status="setStatus" />

                  <!-- 删除未选帧二次确认弹框 -->
                  <Teleport to="body">
                    <div v-if="showDeleteUnselectedConfirm" class="fixed inset-0 bg-black/60 z-[110] flex items-center justify-center" @click.self="showDeleteUnselectedConfirm = false">
                      <div class="bg-af-surface border border-af-rule rounded-lg p-6 max-w-sm w-[90vw]">
                        <div class="text-sm text-af-ink mb-4 leading-relaxed">{{ t('deleteUnselectedConfirm') }}</div>
                        <div class="flex gap-2 justify-end">
                          <button class="btn-secondary btn-sm" @click="showDeleteUnselectedConfirm = false">{{ t('cancel') }}</button>
                          <button class="btn-danger btn-sm" @click="confirmDeleteUnselected">{{ t('confirmDelete') }}</button>
                        </div>
                      </div>
                    </div>
                  </Teleport>

                  <!-- 全屏放大预览 Modal（含自由画布编辑功能）：点击放大按钮或 ESC 关闭 -->
                  <SpriteEditorModal
                    :url="fullscreenPreviewUrl"
                    :cv-ready="cvReady"
                    :cv-loading="cvLoading"
                    :cv-error="cvError"
                    @close="closeFullscreenPreview"
                    @update="updateFullscreenPreview"
                  />
</div>
</template>
<style scoped>
/* 页面级局部样式，优先使用 Tailwind */
</style>